import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { SessionLedger } from "../src/ledger";
import type { OmpExtensionAPI, OmpRegisteredTool } from "../src/omp-types";
import { registerCodeGraphTools } from "../src/tools";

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

function createFakeExtensionApi() {
  const tools: OmpRegisteredTool[] = [];
  const fakeZod = {
    object: (shape: Record<string, unknown>) => ({ kind: "object", shape }),
    string: () => ({
      kind: "string",
      describe: () => ({ kind: "string", optional: () => ({ kind: "string", isOptional: true }) }),
      optional: () => ({ kind: "string", isOptional: true, describe: () => ({ kind: "string", isOptional: true }) }),
    }),
    number: () => ({
      kind: "number",
      describe: () => ({ kind: "number", optional: () => ({ kind: "number", isOptional: true }) }),
      optional: () => ({ kind: "number", isOptional: true, describe: () => ({ kind: "number", isOptional: true }) }),
    }),
  };

  const api: OmpExtensionAPI = {
    zod: fakeZod as unknown as OmpExtensionAPI["zod"],
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    setLabel: () => {},
    on: () => {},
    registerTool: (tool) => {
      tools.push(tool);
    },
  };

  return { api, tools };
}

describe("registerCodeGraphTools (essential)", () => {
  test("registers codegraph_explore, codegraph_impact, and codegraph_callers as loadMode: essential with approval: read", () => {
    const { api, tools } = createFakeExtensionApi();
    const ledger = new SessionLedger();
    registerCodeGraphTools(api, {
      getConfig: () => DEFAULT_CONFIG,
      getCliCommand: () => "codegraph",
      ledger,
    });

    expect(tools.map((t) => t.name)).toEqual([
      "codegraph_explore",
      "codegraph_impact",
      "codegraph_callers",
    ]);
    for (const tool of tools) {
      expect(tool.loadMode).toBe("essential");
      expect(tool.approval).toBe("read");
    }
  });

  test("codegraph_callers queries bun:sqlite RO, unlocks symbol in SessionLedger, and degrades gracefully on unindexed repo", async () => {
    const { api, tools } = createFakeExtensionApi();
    const ledger = new SessionLedger();
    registerCodeGraphTools(api, {
      getConfig: () => DEFAULT_CONFIG,
      getCliCommand: () => Bun.which("codegraph"),
      ledger,
    });

    const callersTool = tools.find((t) => t.name === "codegraph_callers")!;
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

  test("codegraph_explore and codegraph_impact delegate through fallback runner and mark impact symbol in SessionLedger", async () => {
    const { api, tools } = createFakeExtensionApi();
    const ledger = new SessionLedger();
    const calls: string[][] = [];

    const dir = makeTempDir("cg-tools-cli-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "a.ts"), "export function ping(): string { return 'pong'; }\n");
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

    const exploreTool = tools.find((t) => t.name === "codegraph_explore")!;
    const exploreRes = await exploreTool.execute("tc3", { query: "ping flow" }, undefined, undefined, { cwd: dir });
    expect(exploreRes.content[0]?.text).toContain("cli-ok:explore");

    const impactTool = tools.find((t) => t.name === "codegraph_impact")!;
    const impactRes = await impactTool.execute(
      "tc4",
      { symbol: "ping", file: "src/a.ts" },
      undefined,
      undefined,
      { cwd: dir },
    );
    expect(impactRes.content[0]?.text).toContain("cli-ok:impact");
    expect(ledger.isSymbolUnlocked("unknown", "ping")).toBe(true);
  });
});
