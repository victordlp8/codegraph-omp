import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluateActivation, isSupportedCodeFile } from "../src/activation";
import { DEFAULT_CONFIG } from "../src/config";
import { resolveCodeGraphCli } from "../src/sync";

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

describe("resolveCodeGraphCli", () => {
  test("returns missing when which returns null for auto", async () => {
    const res = await resolveCodeGraphCli({
      configuredBin: "auto",
      which: () => null,
    });
    expect(res.kind).toBe("missing");
  });

  test("returns available with parsed version when probe succeeds", async () => {
    const res = await resolveCodeGraphCli({
      configuredBin: "C:\\bin\\codegraph.cmd",
      exists: () => true,
      probeVersion: async (cmd: string) => ({ ok: true, version: "1.6.2", command: cmd }),
    });
    expect(res).toEqual({
      kind: "available",
      command: "C:\\bin\\codegraph.cmd",
      version: "1.6.2",
    });
  });

  test("returns missing when explicit configured path does not exist", async () => {
    const res = await resolveCodeGraphCli({
      configuredBin: "/nonexistent/codegraph",
      exists: () => false,
    });
    expect(res.kind).toBe("missing");
  });

  test("detects local codegraph CLI on PATH via Bun.which and Bun.spawn", async () => {
    const res = await resolveCodeGraphCli({ configuredBin: "auto" });
    if (Bun.which("codegraph")) {
      expect(res.kind).toBe("available");
      if (res.kind === "available") {
        expect(res.version).toMatch(/^\d+\.\d+/);
      }
    } else {
      expect(res.kind).toBe("missing");
    }
  });

  test("skips cold --version probe when eagerProbe is false", async () => {
    let probed = false;
    const res = await resolveCodeGraphCli({
      configuredBin: "C:\\bin\\codegraph.cmd",
      eagerProbe: false,
      exists: () => true,
      probeVersion: async (cmd: string) => {
        probed = true;
        return { ok: true, version: "1.6.2", command: cmd };
      },
    });
    expect(probed).toBe(false);
    expect(res).toEqual({
      kind: "available",
      command: "C:\\bin\\codegraph.cmd",
      version: null,
    });
  });
});

describe("isSupportedCodeFile & evaluateActivation", () => {
  test("treats docs and file-level config extensions as non-code for threshold counting", () => {
    expect(isSupportedCodeFile("src/index.ts")).toBe(true);
    expect(isSupportedCodeFile("app/main.py")).toBe(true);
    expect(isSupportedCodeFile("README.md")).toBe(false);
    expect(isSupportedCodeFile("config.yaml")).toBe(false);
    expect(isSupportedCodeFile("pom.xml")).toBe(false);
    expect(isSupportedCodeFile("package.json")).toBe(false);
  });

  test("disables cleanly when config.enabled is false or CLI is missing", () => {
    const cwd = makeTempDir("cg-act-");
    expect(
      evaluateActivation({
        cwd,
        config: { ...DEFAULT_CONFIG, enabled: false },
        cliAvailable: true,
      }),
    ).toEqual({ kind: "disabled", reason: "config-disabled" });

    expect(
      evaluateActivation({
        cwd,
        config: DEFAULT_CONFIG,
        cliAvailable: false,
      }),
    ).toEqual({ kind: "disabled", reason: "cli-missing" });
  });

  test("stays inactive on small or docs/config-only repos below autoInitThreshold", () => {
    const cwd = makeTempDir("cg-act-small-");
    mkdirSync(path.join(cwd, "node_modules", "pkg"), { recursive: true });
    for (let i = 0; i < 10; i++) {
      writeFileSync(path.join(cwd, `doc-${i}.md`), "# doc\n");
      writeFileSync(path.join(cwd, "node_modules", "pkg", `mod-${i}.ts`), "export const x = 1;\n");
    }
    writeFileSync(path.join(cwd, "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(cwd, "b.ts"), "export const b = 2;\n");

    const decision = evaluateActivation({
      cwd,
      config: DEFAULT_CONFIG,
      cliAvailable: true,
    });
    expect(decision).toEqual({
      kind: "inactive",
      reason: "below-threshold",
      sourceCount: 2,
    });
  });

  test("requests init when unindexed repo reaches autoInitThreshold", () => {
    const cwd = makeTempDir("cg-act-init-");
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(cwd, "src", `f${i}.ts`), `export const v${i} = ${i};\n`);
    }

    const decision = evaluateActivation({
      cwd,
      config: DEFAULT_CONFIG,
      cliAvailable: true,
    });
    expect(decision.kind).toBe("needs-init");
    if (decision.kind === "needs-init") {
      expect(decision.sourceCount).toBeGreaterThanOrEqual(5);
    }
  });

  test("returns inactive(no-nodes) when db exists with 0 nodes, and active when nodes > 0", () => {
    const cwd = makeTempDir("cg-act-db-");
    mkdirSync(path.join(cwd, ".codegraph"), { recursive: true });
    const dbPath = path.join(cwd, ".codegraph", "codegraph.db");
    writeFileSync(dbPath, "");

    expect(
      evaluateActivation({
        cwd,
        config: DEFAULT_CONFIG,
        cliAvailable: true,
        hasGraphNodes: () => false,
      }),
    ).toEqual({ kind: "inactive", reason: "no-nodes" });

    expect(
      evaluateActivation({
        cwd,
        config: DEFAULT_CONFIG,
        cliAvailable: true,
        hasGraphNodes: () => true,
      }),
    ).toEqual({ kind: "active", dbPath });
  });
});
