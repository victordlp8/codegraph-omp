/**
 * Live OMP v18.20.2 integration smoke suite (Ticket 13).
 * Executes real `omp --plugin-dir <repoRoot> --mode json` against isolated temp workspaces:
 * 1. TS multi-file repo (auto-init, read->edit Hashline/EditStore, essential codegraph_callers, Strict unblock)
 * 2. Markdown-only repo (Graceful Degradation: no .codegraph/ created, clean edit)
 * 3. Missing codegraph binary via CODEGRAPH_OMP_BIN (fail-open exit 0)
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface JsonEventSummary {
  exitCode: number;
  toolNames: string[];
  toolErrors: string[];
  finalText: string;
}

function runOmpJson(
  cwd: string,
  prompt: string,
  extraEnv: Record<string, string> = {},
): JsonEventSummary {
  const pluginDir = path.resolve(".");
  const proc = Bun.spawnSync(
    [
      "omp",
      "-e",
      pluginDir,
      "--cwd",
      cwd,
      "--mode",
      "json",
      "--no-session",
      "--no-skills",
      "--no-rules",
      "--no-context-files",
      "--no-lsp",
      "--approval-mode",
      "yolo",
      "-p",
      prompt,
    ],
    {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const stdout = proc.stdout.toString();
  const toolNames: string[] = [];
  const toolErrors: string[] = [];
  let finalText = "";

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      if (evt.type === "tool_execution_start" && typeof evt.toolName === "string") {
        toolNames.push(evt.toolName);
      }
      if (evt.type === "tool_execution_end" && evt.isError === true) {
        toolErrors.push(`${String(evt.toolName)}:${JSON.stringify(evt.result ?? "")}`);
      }
      if (evt.type === "message_end" && evt.message && typeof evt.message === "object") {
        const msg = evt.message as Record<string, unknown>;
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
              finalText = part.text;
            }
          }
        }
      }
    } catch {
      // ignore non-json stdout
    }
  }

  return {
    exitCode: proc.exitCode ?? 1,
    toolNames,
    toolErrors,
    finalText,
  };
}

function assert(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(`Live OMP assertion failed: ${message}`);
  }
}

async function main() {
  const base = mkdtempSync(path.join(os.tmpdir(), "cg-omp-live-t13-"));
  try {
    // Case 1: TS repo (>=5 files) with Advisory read->edit + essential codegraph_callers + xd:// intact
    const tsRepo = path.join(base, "ts-repo");
    mkdirSync(path.join(tsRepo, "src"), { recursive: true });
    writeFileSync(
      path.join(tsRepo, "src", "calc.ts"),
      [
        "export function multiplyBonus(v: number): number {",
        ...Array.from({ length: 30 }, (_, i) => `  const step${i} = v + ${i};`),
        "  return v * 2;",
        "}",
      ].join("\n"),
    );
    for (let i = 1; i <= 4; i++) {
      writeFileSync(
        path.join(tsRepo, "src", `caller-${i}.ts`),
        `import { multiplyBonus } from './calc';\nexport const r${i} = multiplyBonus(${i});\n`,
      );
    }

    console.log("[1/3] Running live omp -e . on >=5-file TS repo...");
    const res1 = runOmpJson(
      tsRepo,
      "1) Call read on src/calc.ts. 2) Call edit on src/calc.ts to change 'return v * 2;' to 'return v * 3;'. 3) Call codegraph_callers with symbol 'multiplyBonus'. Reply DONE.",
    );
    console.log("  exit:", res1.exitCode, "tools:", res1.toolNames, "errors:", res1.toolErrors.length);
    assert(res1.exitCode === 0, `TS repo exit=${res1.exitCode}`);
    assert(existsSync(path.join(tsRepo, ".codegraph", "codegraph.db")), "Auto-init created .codegraph/codegraph.db");
    assert(res1.toolNames.includes("read") && res1.toolNames.includes("edit"), "read & edit executed");
    assert(res1.toolNames.includes("codegraph_callers"), "essential codegraph_callers executed top-level");
    assert(res1.toolErrors.length === 0, `Unexpected tool errors: ${res1.toolErrors.join("; ")}`);
    assert(readFileSync(path.join(tsRepo, "src", "calc.ts"), "utf8").includes("return v * 3;"), "EditStore Hashline edit applied");

    // Case 2: Small / Markdown-only repo -> Graceful Degradation (no .codegraph/ created, clean edit)
    const mdRepo = path.join(base, "md-repo");
    mkdirSync(mdRepo, { recursive: true });
    writeFileSync(path.join(mdRepo, "README.md"), "# Demo\n\nStatus: draft\n");
    console.log("[2/3] Running live omp -e . on Markdown-only repo...");
    const res2 = runOmpJson(
      mdRepo,
      "Read README.md and edit 'Status: draft' to 'Status: ready'. Reply DONE.",
    );
    console.log("  exit:", res2.exitCode, "tools:", res2.toolNames, "errors:", res2.toolErrors.length);
    assert(res2.exitCode === 0, `MD repo exit=${res2.exitCode}`);
    assert(!existsSync(path.join(mdRepo, ".codegraph")), "Must NOT create .codegraph in Markdown-only repo");
    assert(readFileSync(path.join(mdRepo, "README.md"), "utf8").includes("Status: ready"), "Markdown edit succeeded");

    // Case 3: Missing codegraph binary -> fail-open
    console.log("[3/3] Running live omp -e . with missing CODEGRAPH_OMP_BIN...");
    const res3 = runOmpJson(
      mdRepo,
      "Read README.md and reply with the exact word READY.",
      { CODEGRAPH_OMP_BIN: path.join(base, "nonexistent-codegraph") },
    );
    console.log("  exit:", res3.exitCode, "tools:", res3.toolNames, "errors:", res3.toolErrors.length);
    assert(res3.exitCode === 0, `Missing CLI fail-open exit=${res3.exitCode}`);
    assert(res3.toolErrors.length === 0, "Zero tool errors when CLI missing");

    console.log("ALL LIVE OMP v18.20.2 INTEGRATION CHECKS PASSED.");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
