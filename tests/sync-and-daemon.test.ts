import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import {
  callCodeGraphToolWithFallback,
  callDaemonTool,
  closeDaemonConnections,
  getDaemonSocketCandidates,
} from "../src/daemon-client";
import { openGraphDb } from "../src/db";
import { createSyncCoordinator, defaultCliRunner, hasWorkspaceChangesSinceSync, runPreRequestSync } from "../src/sync";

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

describe("runPreRequestSync & fast dirty check", () => {
  test("skips gracefully on small/docs repos below threshold", async () => {
    const dir = makeTempDir("cg-sync-small-");
    writeFileSync(path.join(dir, "README.md"), "# Only docs\n");

    let cliCalled = false;
    const outcome = await runPreRequestSync({
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: "codegraph",
      dirtySinceLastSync: false,
      runCli: async () => {
        cliCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(cliCalled).toBe(false);
    expect(outcome.kind).toBe("skipped");
  });

  test("runs blocking init on unindexed repo meeting threshold, then skips sync when clean, and syncs when modified", async () => {
    const dir = makeTempDir("cg-sync-real-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(dir, "src", `m${i}.ts`), `export const n${i} = ${i};\n`);
    }

    const cg = Bun.which("codegraph")!;
    expect(cg).toBeTruthy();

    // 1. Cold auto-init (blocking)
    const initRes = await runPreRequestSync({
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: cg,
      dirtySinceLastSync: false,
    });
    expect(initRes.kind).toBe("initialized");

    // 2. Clean repo -> fast fresh check (<5ms), no CLI invocation
    let cliSpawnedOnClean = false;
    const db = openGraphDb(dir)!;
    expect(db).not.toBeNull();
    const dirtyCheckClean = hasWorkspaceChangesSinceSync({
      cwd: dir,
      db,
      dirtyFlag: false,
    });
    db.close();
    expect(dirtyCheckClean.dirty).toBe(false);

    const freshRes = await runPreRequestSync({
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: cg,
      dirtySinceLastSync: false,
      runCli: async () => {
        cliSpawnedOnClean = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(cliSpawnedOnClean).toBe(false);
    expect(freshRes.kind).toBe("fresh");

    // 3. Modify a file on disk -> fast dirty check detects mtime bump and runs blocking sync
    writeFileSync(path.join(dir, "src", "m0.ts"), "export const n0 = 999;\nexport const extra = 1;\n");
    const bumped = new Date(Date.now() + 5000);
    utimesSync(path.join(dir, "src", "m0.ts"), bumped, bumped);
    const syncRes = await runPreRequestSync({
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: cg,
      dirtySinceLastSync: false,
    });
    expect(syncRes.kind).toBe("synced");

    // 4. Verify updated symbol is now in DB
    const dbAfter = openGraphDb(dir)!;
    expect(dbAfter.getDefinitionsByName("extra").length).toBe(1);
    dbAfter.close();
  });

  test("runs sync when dirtySinceLastSync flag is true and fails open on CLI error", async () => {
    const dir = makeTempDir("cg-sync-err-");
    mkdirSync(path.join(dir, ".codegraph"), { recursive: true });
    writeFileSync(path.join(dir, ".codegraph", "codegraph.db"), "stub");

    const outcome = await runPreRequestSync({
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: "codegraph",
      dirtySinceLastSync: true,
      hasGraphNodes: () => true,
      runCli: async () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    });

    expect(outcome.kind).toBe("failed");
  });

  test("SyncCoordinator coalesces post-edit sync with before_agent_start wait", async () => {
    const dir = makeTempDir("cg-sync-coord-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    for (let i = 0; i < 6; i++) {
      writeFileSync(path.join(dir, "src", `f${i}.ts`), `export const x${i} = ${i};\n`);
    }
    const cg = Bun.which("codegraph")!;
    expect(Bun.spawnSync([cg, "init", "-y"], { cwd: dir }).exitCode).toBe(0);

    const coord = createSyncCoordinator();
    const gate = Promise.withResolvers<void>();
    let syncCalls = 0;
    const opts = {
      cwd: dir,
      config: DEFAULT_CONFIG,
      cliCommand: cg,
      dirtySinceLastSync: true,
      runCli: async () => {
        syncCalls++;
        await gate.promise;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    coord.schedulePostEditSync(opts, undefined, 0);
    coord.schedulePostEditSync(opts, undefined, 0);
    const p1 = coord.awaitPreRequestSync(opts);
    const p2 = coord.awaitPreRequestSync(opts);
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.kind).toBe("synced");
    expect(b.kind).toBe("synced");
    expect(syncCalls).toBe(1);
    coord.dispose();
  });
});

describe("daemon-client & CLI fallback", () => {
  test("speaks CodeGraph hello + JSON-RPC MCP over socket/pipe and falls back to CLI when daemon absent", async () => {
    const dir = makeTempDir("cg-daemon-");
    mkdirSync(path.join(dir, ".codegraph"), { recursive: true });
    const pipePath = getDaemonSocketCandidates(dir)[0]!;

    let initCount = 0;
    const { promise: ready, resolve: markReady } = Promise.withResolvers<void>();
    const server = net.createServer((socket) => {
      socket.write(JSON.stringify({ protocol: 1, pid: process.pid, codegraph: "1.6.2", socketPath: pipePath }) + "\n");
      let buf = "";
      socket.on("data", (chunk) => {
        buf += String(chunk);
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id?: number; method?: string; params?: { name?: string } };
          if (req.method === "initialize") {
            initCount++;
            socket.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05" } }) + "\n");
          } else if (req.method === "tools/call") {
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: `daemon:${req.params?.name ?? ""}` }] },
              }) + "\n",
            );
          }
        }
      });
    });

    server.listen(pipePath, () => markReady());
    await ready;

    writeFileSync(
      path.join(dir, ".codegraph", "daemon.pid"),
      JSON.stringify({ pid: process.pid, version: "1.6.2", socketPath: pipePath, startedAt: Date.now() }),
    );

    try {
      const firstRes = await callDaemonTool({
        projectRoot: dir,
        toolName: "codegraph_explore",
        args: { query: "auth" },
        timeoutMs: 2000,
      });
      expect(firstRes).toEqual({
        ok: true,
        text: "daemon:codegraph_explore",
        isError: false,
      });

      const secondRes = await callDaemonTool({
        projectRoot: dir,
        toolName: "codegraph_impact",
        args: { symbol: "auth" },
        timeoutMs: 2000,
      });
      expect(secondRes).toEqual({
        ok: true,
        text: "daemon:codegraph_impact",
        isError: false,
      });
      expect(initCount).toBe(1);
    } finally {
      closeDaemonConnections();
      server.close();
    }

    // Without daemon.pid -> falls back to CLI runner
    rmSync(path.join(dir, ".codegraph", "daemon.pid"), { force: true });
    const fallbackRes = await callCodeGraphToolWithFallback({
      projectRoot: dir,
      toolName: "codegraph_explore",
      args: { query: "auth" },
      cliCommand: "codegraph",
      cliArgs: ["explore", "-p", dir, "auth"],
      runCli: async () => ({ exitCode: 0, stdout: "cli:explore-output", stderr: "" }),
    });
    expect(fallbackRes).toEqual({
      source: "cli",
      ok: true,
      text: "cli:explore-output",
    });
  });
});

describe("defaultCliRunner timeout", () => {
  // Integration test exercising real OS process-tree termination on timeout; fake timers cannot drive Bun.spawn/taskkill.
  test("returns promptly on timeout even when wrapper spawns a child holding stdio pipes", async () => {
    const dir = makeTempDir("cg-cli-timeout-");
    const isWin = process.platform === "win32";
    const scriptPath = path.join(dir, isWin ? "shim.cmd" : "shim.sh");
    if (isWin) {
      writeFileSync(scriptPath, "@echo off\r\nbun -e \"setTimeout(() => {}, 5000)\"\r\n");
    } else {
      writeFileSync(scriptPath, "#!/bin/sh\nbun -e \"setTimeout(() => {}, 5000)\"\n", { mode: 0o755 });
    }

    const start = performance.now();
    const res = await defaultCliRunner(scriptPath, [], dir, 250);
    const elapsedMs = performance.now() - start;

    expect(res.exitCode).toBe(124);
    expect(res.stderr).toContain("Timed out after 250ms");
    expect(elapsedMs).toBeLessThan(1500);
  });
});
