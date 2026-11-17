import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { SessionLedger } from "../src/ledger";
import { registerCodeGraphTools } from "../src/tools";
import { createOmpHarness } from "./harness";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionLedger", () => {
  test("deduplicates symbols until contentHash changes and resets cleanly", () => {
    const ledger = new SessionLedger();
    expect(ledger.shouldDeliverSymbol("n1", "h1")).toBe(true);
    ledger.recordSymbolDelivered("n1", "h1");
    expect(ledger.shouldDeliverSymbol("n1", "h1")).toBe(false);
    expect(ledger.shouldDeliverSymbol("n1", "h2")).toBe(true);

    ledger.markFileInspected("src/a.ts");
    ledger.markSymbolQueried("n1", "compute");
    expect(ledger.hasInspectedFile("src/a.ts")).toBe(true);
    expect(ledger.isSymbolUnlocked("n1", "compute")).toBe(true);

    ledger.reset();
    expect(ledger.hasInspectedFile("src/a.ts")).toBe(false);
    expect(ledger.isSymbolUnlocked("n1", "compute")).toBe(false);
    expect(ledger.shouldDeliverSymbol("n1", "h1")).toBe(true);
  });
});


describe("registerCodeGraphTools (essential)", () => {
  test("registers codegraph_explore, codegraph_impact, and codegraph_callers as loadMode: essential with approval: read", () => {
    const { api, tools } = createOmpHarness();
    const ledger = new SessionLedger();
    registerCodeGraphTools(api, {
      getConfig: () => DEFAULT_CONFIG,
      getCliCommand: () => "codegraph",
      ledger,
    });

    expect(Array.from(tools.keys())).toEqual([
      "codegraph_explore",
      "codegraph_impact",
      "codegraph_callers",
    ]);
    for (const tool of tools.values()) {
      expect(tool.loadMode).toBe("essential");
      expect(tool.approval).toBe("read");
    }
  });

  test("codegraph_callers queries bun:sqlite RO, unlocks symbol in SessionLedger, and degrades gracefully on unindexed repo", async () => {
    const { api, tools } = createOmpHarness();
    const ledger = new SessionLedger();
    registerCodeGraphTools(api, {
      getConfig: () => DEFAULT_CONFIG,
      getCliCommand: () => Bun.which("codegraph"),
      ledger,
    });

    const callersTool = tools.get("codegraph_callers")!;
    const emptyDir = makeTempDir("cg-tools-empty-");
    const emptyRes = await callersTool.execute("tc1", { symbol: "anything" }, undefined, undefined, {
      cwd: emptyDir,
    });
    expect(emptyRes.content[0]?.text).toContain("inactive");

    const codeDir = makeTempDir("cg-tools-real-");
    mkdirSync(path.join(codeDir, "src"), { recursive: true });
    writeFileSync(
      path.join(codeDir, "src", "math.ts"),
      "export function addScores(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    writeFileSync(
      path.join(codeDir, "src", "main.ts"),
      "import { addScores } from './math';\nexport function runTotal(): number {\n  return addScores(2, 3);\n}\n",
    );

    const cg = Bun.which("codegraph")!;
    const init = Bun.spawnSync([cg, "init", "-y"], { cwd: codeDir });
    expect(init.exitCode).toBe(0);

    const res = await callersTool.execute("tc2", { symbol: "addScores" }, undefined, undefined, {
      cwd: codeDir,
    });
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("addScores");
    expect(text).toContain("runTotal");
    expect(text).toContain("src/main.ts");
    expect(ledger.isSymbolUnlocked("unknown", "addScores")).toBe(true);
  });

  test("codegraph_explore delegates through fallback runner while codegraph_impact runs in-process over SQLite", async () => {
    const { api, tools } = createOmpHarness();
    const ledger = new SessionLedger();
    const calls: string[][] = [];

    const dir = makeTempDir("cg-tools-cli-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "a.ts"), "export function ping(): string { return 'pong'; }\n");
    writeFileSync(
      path.join(dir, "src", "b.ts"),
      "import { ping } from './a';\nexport function mid(): string { return ping(); }\n",
    );
    writeFileSync(
      path.join(dir, "src", "c.ts"),
      "import { mid } from './b';\nexport function top(): string { return mid(); }\n",
    );
    const cg = Bun.which("codegraph")!;
    expect(Bun.spawnSync([cg, "init", "-y"], { cwd: dir }).exitCode).toBe(0);

    registerCodeGraphTools(api, {
      getConfig: () => DEFAULT_CONFIG,
      getCliCommand: () => "codegraph",
      ledger,
      runCli: async (_cmd, args) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: `cli-ok:${args.join(" ")}`, stderr: "" };
      },
    });

    const exploreTool = tools.get("codegraph_explore")!;
    const exploreRes = await exploreTool.execute("tc3", { query: "ping flow" }, undefined, undefined, { cwd: dir });
    expect(exploreRes.content[0]?.text).toContain("cli-ok:explore");
    expect(calls.length).toBe(1);

    const impactTool = tools.get("codegraph_impact")!;
    const impactRes = await impactTool.execute(
      "tc4",
      { symbol: "ping", file: "src/a.ts" },
      undefined,
      undefined,
      { cwd: dir },
    );
    const impactText = impactRes.content[0]?.text ?? "";
    expect(impactText).toContain("depth 1:");
    expect(impactText).toContain("mid@src/b.ts");
    expect(impactText).toContain("depth 2:");
    expect(impactText).toContain("top@src/c.ts");
    expect((impactRes.details as { source?: string } | undefined)?.source).toBe("sqlite");
    expect(calls.length).toBe(1);
    expect(ledger.isSymbolUnlocked("unknown", "ping")).toBe(true);
  });
});
