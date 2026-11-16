/**
 * Ticket 14 — Reproducible 3-scenario A/B evaluation suite (Baseline vs codegraph-omp).
 * Uses `omp --mode json --no-lsp --no-session --no-skills --no-rules --no-context-files`.
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface RunMetrics {
  scenario: string;
  arm: "A-baseline" | "B-codegraph-omp";
  exitCode: number;
  passed: boolean;
  wallMs: number;
  toolCalls: number;
  toolNames: string[];
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  notes: string;
}

function runOmpArm(
  cwd: string,
  prompt: string,
  withPlugin: boolean,
): Omit<RunMetrics, "scenario" | "arm" | "passed" | "notes"> {
  const start = performance.now();
  const args = ["omp", "--no-extensions"];
  if (withPlugin) {
    args.push("-e", path.resolve("."));
  }
  args.push(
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
  );

  const proc = Bun.spawnSync(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const wallMs = Math.round(performance.now() - start);
  const stdout = proc.stdout.toString();

  const toolNames: string[] = [];
  let toolErrors = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let turns = 0;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      if (evt.type === "tool_execution_start" && typeof evt.toolName === "string") {
        toolNames.push(evt.toolName);
      }
      if (evt.type === "tool_execution_end" && evt.isError === true) {
        toolErrors++;
      }
      if (evt.type === "message_end" && evt.message && typeof evt.message === "object") {
        const msg = evt.message as Record<string, unknown>;
        if (msg.role === "assistant" && msg.usage && typeof msg.usage === "object") {
          turns++;
          const u = msg.usage as Record<string, unknown>;
          if (typeof u.input === "number") inputTokens += u.input;
          if (typeof u.output === "number") outputTokens += u.output;
          if (typeof u.cacheRead === "number") cacheReadTokens += u.cacheRead;
          if (typeof u.cacheWrite === "number") cacheWriteTokens += u.cacheWrite;
        }
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  return {
    exitCode: proc.exitCode ?? 1,
    wallMs,
    toolCalls: toolNames.length,
    toolNames,
    toolErrors,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    turns,
  };
}

function setupScenario1(dir: string): void {
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "src", "pricing.ts"),
    [
      "export function computeDiscountedTotal(amount: number): number {",
      ...Array.from({ length: 30 }, (_, i) => `  const check${i} = amount >= ${i};`),
      "  return amount;",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    path.join(dir, "src", "checkout.ts"),
    "import { computeDiscountedTotal } from './pricing';\nexport const checkoutTotal = (n: number) => computeDiscountedTotal(n);\n",
  );
  writeFileSync(
    path.join(dir, "src", "invoice.ts"),
    "import { computeDiscountedTotal } from './pricing';\nexport const invoiceTotal = (n: number) => computeDiscountedTotal(n);\n",
  );
  writeFileSync(
    path.join(dir, "src", "subscription.ts"),
    "import { computeDiscountedTotal } from './pricing';\nexport const subTotal = (n: number) => computeDiscountedTotal(n);\n",
  );
  writeFileSync(
    path.join(dir, "src", "quote.ts"),
    "import { computeDiscountedTotal } from './pricing';\nexport const quoteTotal = (n: number) => computeDiscountedTotal(n);\n",
  );
}

function verifyScenario1(dir: string): { passed: boolean; notes: string } {
  const files = ["pricing.ts", "checkout.ts", "invoice.ts", "subscription.ts", "quote.ts"];
  const contents = files.map((f) => readFileSync(path.join(dir, "src", f), "utf8"));
  const pricingOk = contents[0]!.includes("rate") && contents[0]!.includes("1 - rate");
  const callersOk = contents.slice(1).every((c) => c.includes("0.1"));
  return {
    passed: pricingOk && callersOk,
    notes: `pricing=${String(pricingOk)}, all4CallersUpdated=${String(callersOk)}`,
  };
}

function setupScenario2(dir: string): void {
  mkdirSync(path.join(dir, "src", "handlers"), { recursive: true });
  writeFileSync(
    path.join(dir, "src", "audit-log.ts"),
    [
      "export function recordAuditEvent(scope: string, detail: string): string {",
      ...Array.from({ length: 32 }, (_, i) => `  const tag${i} = scope.length > ${i};`),
      "  return `[${scope}] ${detail}`;",
      "}",
    ].join("\n"),
  );
  for (let i = 1; i <= 15; i++) {
    const scope = i === 7 ? "OLD_SCOPE" : `SCOPE_${i}`;
    writeFileSync(
      path.join(dir, "src", "handlers", `h${i}.ts`),
      `import { recordAuditEvent } from '../audit-log';\nexport function runH${i}(): string {\n  return recordAuditEvent('${scope}', 'ok');\n}\n`,
    );
  }
}

function verifyScenario2(dir: string): { passed: boolean; notes: string } {
  const h7 = readFileSync(path.join(dir, "src", "handlers", "h7.ts"), "utf8");
  const h1 = readFileSync(path.join(dir, "src", "handlers", "h1.ts"), "utf8");
  const passed = h7.includes("NEW_SCOPE") && !h7.includes("OLD_SCOPE") && h1.includes("SCOPE_1");
  return { passed, notes: `h7Updated=${String(passed)}` };
}

function setupScenario3(dir: string): void {
  writeFileSync(path.join(dir, "README.md"), "# Small Docs Project\n\nStatus: draft\n");
  writeFileSync(path.join(dir, "ARCHITECTURE.md"), "# Architecture\n\nSimple documentation only.\n");
}

function verifyScenario3(dir: string, withPlugin: boolean): { passed: boolean; notes: string } {
  const readme = readFileSync(path.join(dir, "README.md"), "utf8");
  const noDb = !existsSync(path.join(dir, ".codegraph"));
  const passed = readme.includes("Status: published") && (!withPlugin || noDb);
  return { passed, notes: `readmeUpdated=${String(readme.includes("Status: published"))}, noCodegraphDir=${String(noDb)}` };
}

async function main() {
  const base = mkdtempSync(path.join(os.tmpdir(), "cg-omp-ab-"));
  const results: RunMetrics[] = [];

  try {
    const scenarios = [
      {
        name: "1-MultiFile-Refactor",
        prompt:
          "Read src/pricing.ts and refactor computeDiscountedTotal(amount: number) to accept a second required parameter rate: number returning amount * (1 - rate). Find and update every caller in src/ to pass 0.1 as the second argument. Do not run shell commands; only edit the files. Reply DONE.",
        setup: setupScenario1,
        verify: (dir: string, _b: boolean) => verifyScenario1(dir),
      },
      {
        name: "2-Dense-Hub-15Callers",
        prompt:
          "Inspect src/audit-log.ts and find which handler in src/handlers/ passes 'OLD_SCOPE' to recordAuditEvent, then change only that caller from 'OLD_SCOPE' to 'NEW_SCOPE'. Reply DONE.",
        setup: setupScenario2,
        verify: (dir: string, _b: boolean) => verifyScenario2(dir),
      },
      {
        name: "3-DocsOnly-GracefulDeg",
        prompt:
          "Read README.md and ARCHITECTURE.md, then edit README.md to change 'Status: draft' to 'Status: published'. Reply DONE.",
        setup: setupScenario3,
        verify: verifyScenario3,
      },
    ];

    for (const sc of scenarios) {
      for (const arm of ["A-baseline", "B-codegraph-omp"] as const) {
        const dir = path.join(base, `${sc.name}-${arm}`);
        mkdirSync(dir, { recursive: true });
        sc.setup(dir);
        console.log(`Running ${sc.name} [${arm}]...`);
        const run = runOmpArm(dir, sc.prompt, arm === "B-codegraph-omp");
        const check = sc.verify(dir, arm === "B-codegraph-omp");
        const row: RunMetrics = {
          scenario: sc.name,
          arm,
          ...run,
          passed: run.exitCode === 0 && check.passed,
          notes: check.notes,
        };
        results.push(row);
        console.log(
          `  passed=${row.passed} wallMs=${row.wallMs} tools=${row.toolCalls} (${row.toolNames.join(",")}) errs=${row.toolErrors} inTok=${row.inputTokens} cacheRead=${row.cacheReadTokens}`,
        );
      }
    }

    const lines = [
      "# Ticket 14 — Evaluación Empírica A/B (`omp.exe` v18.20.2)",
      "",
      `Fecha: ${new Date().toISOString()}`,
      "",
      "| Escenario | Brazo | Éxito | Tool Calls | Herramientas | Errores | Input Tok | Cache Read | Output Tok | Latencia (ms) | Notas |",
      "| :--- | :--- | :---: | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :--- |",
      ...results.map(
        (r) =>
          `| ${r.scenario} | ${r.arm} | ${r.passed ? "PASS" : "FAIL"} | ${r.toolCalls} | \`${r.toolNames.join(", ")}\` | ${r.toolErrors} | ${r.inputTokens} | ${r.cacheReadTokens} | ${r.outputTokens} | ${r.wallMs} | ${r.notes} |`,
      ),
    ];
    writeFileSync(".scratch/codegraph-omp/eval-ab-report.md", lines.join("\n") + "\n", "utf8");
    console.log("\nWrote .scratch/codegraph-omp/eval-ab-report.md");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
