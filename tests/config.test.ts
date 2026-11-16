import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "../src/config";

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

describe("loadConfig", () => {
  test("returns built-in defaults with zero config files or env overrides", () => {
    const cwd = makeTempDir("cg-cfg-cwd-");
    const agentDir = makeTempDir("cg-cfg-agent-");

    const result = loadConfig({ cwd, agentDir, env: {} });

    expect(result.warnings).toEqual([]);
    expect(result.config).toEqual(DEFAULT_CONFIG);
  });

  test("applies precedence env > project .omp/codegraph.json > global agentDir/codegraph.json > defaults", () => {
    const cwd = makeTempDir("cg-cfg-cwd-");
    const agentDir = makeTempDir("cg-cfg-agent-");

    writeFileSync(
      path.join(agentDir, "codegraph.json"),
      JSON.stringify({
        guardrailMode: "strict",
        maxCallers: 12,
        maxTokens: 400,
      }),
    );

    mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".omp", "codegraph.json"),
      JSON.stringify({
        maxCallers: 6,
        minReadLines: 45,
      }),
    );

    const result = loadConfig({
      cwd,
      agentDir,
      env: {
        CODEGRAPH_OMP_MAX_CALLERS: "14",
        CODEGRAPH_OMP_ENABLED: "false",
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.config.enabled).toBe(false); // from env
    expect(result.config.maxCallers).toBe(14); // env overrides project (6) and global (12)
    expect(result.config.minReadLines).toBe(45); // project overrides default (30)
    expect(result.config.maxTokens).toBe(400); // global overrides default (500)
    expect(result.config.guardrailMode).toBe("strict"); // global overrides default ("advisory")
  });

  test("warns and falls back gracefully on malformed JSON and invalid field values without throwing", () => {
    const cwd = makeTempDir("cg-cfg-cwd-");
    const agentDir = makeTempDir("cg-cfg-agent-");

    writeFileSync(path.join(agentDir, "codegraph.json"), "{ invalid json");

    mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".omp", "codegraph.json"),
      JSON.stringify({
        guardrailMode: "invalid-mode",
        maxTokens: -10,
        autoInitThreshold: 2.5,
        maxCallees: 9,
      }),
    );

    const result = loadConfig({
      cwd,
      agentDir,
      env: {
        CODEGRAPH_OMP_SYNC_TIMEOUT_MS: "not-a-number",
      },
    });

    expect(result.warnings.length).toBeGreaterThanOrEqual(4);
    expect(result.config.guardrailMode).toBe(DEFAULT_CONFIG.guardrailMode);
    expect(result.config.maxTokens).toBe(DEFAULT_CONFIG.maxTokens);
    expect(result.config.autoInitThreshold).toBe(DEFAULT_CONFIG.autoInitThreshold);
    expect(result.config.syncTimeoutMs).toBe(DEFAULT_CONFIG.syncTimeoutMs);
    expect(result.config.maxCallees).toBe(9); // valid field still applied
  });
});
