import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { evaluateActivation } from "./activation";
import type { CodeGraphOmpConfig } from "./config";
import { type GraphDb, openGraphDb } from "./db";

export interface CliExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<CliExecResult>;

export type SyncOutcome =
  | { kind: "skipped"; reason: string }
  | { kind: "fresh"; durationMs: number }
  | { kind: "initialized"; durationMs: number }
  | { kind: "synced"; durationMs: number }
  | { kind: "failed"; durationMs: number; error: string };

export interface DirtyCheckOptions {
  cwd: string;
  db: GraphDb;
  dirtyFlag: boolean;
}

export interface DirtyCheckResult {
  dirty: boolean;
  reason: string;
}

export interface PreRequestSyncOptions {
  cwd: string;
  config: CodeGraphOmpConfig;
  cliCommand: string;
  dirtySinceLastSync: boolean;
  hasGraphNodes?: (dbPath: string) => boolean;
  runCli?: CliRunner;
}

export async function defaultCliRunner(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<CliExecResult> {
  const proc = Bun.spawn([command, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // process already exited
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { exitCode: 124, stdout, stderr: stderr || `Timed out after ${timeoutMs}ms` };
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export function hasWorkspaceChangesSinceSync(options: DirtyCheckOptions): DirtyCheckResult {
  if (options.dirtyFlag) {
    return { dirty: true, reason: "session-edit" };
  }

  const latestIndexedAt = options.db.getLatestIndexedAt();
  if (latestIndexedAt <= 0) {
    return { dirty: true, reason: "no-indexed-timestamp" };
  }

  const gitIndex = path.join(options.cwd, ".git", "index");
  if (existsSync(gitIndex)) {
    try {
      if (statSync(gitIndex).mtimeMs > latestIndexedAt + 1) {
        return { dirty: true, reason: "git-index-updated" };
      }
    } catch {
      return { dirty: true, reason: "git-stat-error" };
    }
  }

  const tracked = options.db.getAllFileMtimes();
  for (const file of tracked) {
    const abs = path.join(options.cwd, file.path);
    try {
      const st = statSync(abs);
      if (st.mtimeMs > file.modifiedAt + 1) {
        return { dirty: true, reason: `modified:${file.path}` };
      }
    } catch {
      return { dirty: true, reason: `missing:${file.path}` };
    }
  }

  return { dirty: false, reason: "clean" };
}

export async function runPreRequestSync(options: PreRequestSyncOptions): Promise<SyncOutcome> {
  const start = performance.now();
  const activation = evaluateActivation({
    cwd: options.cwd,
    config: options.config,
    cliAvailable: true,
    ...(options.hasGraphNodes ? { hasGraphNodes: options.hasGraphNodes } : {}),
  });

  if (activation.kind === "disabled" || activation.kind === "inactive") {
    return { kind: "skipped", reason: activation.reason };
  }

  const runner = options.runCli ?? defaultCliRunner;

  if (activation.kind === "needs-init") {
    try {
      const res = await runner(options.cliCommand, ["init", "-y"], options.cwd, options.config.syncTimeoutMs);
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      if (res.exitCode !== 0) {
        return { kind: "failed", durationMs, error: res.stderr.trim() || `codegraph init exited ${res.exitCode}` };
      }
      return { kind: "initialized", durationMs };
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      return { kind: "failed", durationMs, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // activation.kind === "active"
  const db = openGraphDb(options.cwd);
  let dirtyCheck: DirtyCheckResult;
  if (!db) {
    // Allow synthetic/custom DB checks in tests when hasGraphNodes is injected, or force sync if flag set
    dirtyCheck = options.dirtySinceLastSync
      ? { dirty: true, reason: "session-edit" }
      : { dirty: false, reason: "clean" };
  } else {
    try {
      dirtyCheck = hasWorkspaceChangesSinceSync({
        cwd: options.cwd,
        db,
        dirtyFlag: options.dirtySinceLastSync,
      });
    } finally {
      db.close();
    }
  }

  if (!dirtyCheck.dirty) {
    return {
      kind: "fresh",
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    };
  }

  try {
    const res = await runner(options.cliCommand, ["sync", "-q"], options.cwd, options.config.syncTimeoutMs);
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    if (res.exitCode !== 0) {
      return { kind: "failed", durationMs, error: res.stderr.trim() || `codegraph sync exited ${res.exitCode}` };
    }
    return { kind: "synced", durationMs };
  } catch (err) {
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    return { kind: "failed", durationMs, error: err instanceof Error ? err.message : String(err) };
  }
}
