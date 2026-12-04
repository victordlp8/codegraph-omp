import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { evaluateActivation } from "./activation";
import type { CodeGraphOmpConfig } from "./config";
import { type GraphDb, type GraphDbStore, openGraphDb } from "./db";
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
  store?: GraphDbStore;
}

export type CliResolution =
  | { kind: "available"; command: string; version: string | null }
  | { kind: "missing"; reason: string };

export interface VersionProbeResult {
  ok: boolean;
  version: string | null;
  command: string;
  error?: string;
}

export interface ResolveCliOptions {
  configuredBin?: string;
  eagerProbe?: boolean;
  which?: (cmd: string) => string | null;
  exists?: (filePath: string) => boolean;
  probeVersion?: (command: string) => Promise<VersionProbeResult>;
}

async function killProcessTree(proc: { pid: number; kill: (signal?: number | NodeJS.Signals) => void }): Promise<void> {
  if (process.platform === "win32") {
    try {
      const killer = Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await killer.exited;
    } catch {
      // ignore taskkill spawn failure
    }
  } else {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // process group may already be gone
    }
  }
  try {
    proc.kill(9);
  } catch {
    // process already exited
  }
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
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });

  let timedOut = false;
  let settleTimer: Timer | undefined;
  const { promise: timeoutPromise, resolve: resolveTimeout } = Promise.withResolvers<CliExecResult>();

  const timer = setTimeout(() => {
    timedOut = true;
    void killProcessTree(proc).finally(() => {
      // Guarantee defaultCliRunner settles promptly even if an OS pipe handle remains open
      settleTimer = setTimeout(() => {
        resolveTimeout({ exitCode: 124, stdout: "", stderr: `Timed out after ${timeoutMs}ms` });
      }, 100);
      settleTimer.unref?.();
    });
  }, timeoutMs);

  try {
    const completionPromise = Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      new Response(proc.stderr).text().catch(() => ""),
      proc.exited,
    ]).then(([stdout, stderr, exitCode]): CliExecResult => {
      if (timedOut) {
        return { exitCode: 124, stdout, stderr: stderr || `Timed out after ${timeoutMs}ms` };
      }
      return { exitCode, stdout, stderr };
    });

    return await Promise.race([completionPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    clearTimeout(settleTimer);
  }
}

export async function probeCodeGraphVersion(
  command: string,
  runner: CliRunner = defaultCliRunner,
): Promise<VersionProbeResult> {
  try {
    const res = await runner(command, ["--version"], process.cwd(), 5000);
    if (res.exitCode !== 0) {
      return { ok: false, version: null, command, error: res.stderr.trim() || `Exited with code ${res.exitCode}` };
    }
    const trimmed = res.stdout.trim();
    const match = trimmed.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
    return { ok: true, version: match?.[1] ?? (trimmed || null), command };
  } catch (err) {
    return {
      ok: false,
      version: null,
      command,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function resolveCodeGraphCli(options: ResolveCliOptions = {}): Promise<CliResolution> {
  const configured = options.configuredBin?.trim() || "auto";
  const which = options.which ?? ((cmd: string) => Bun.which(cmd));
  const checkExists = options.exists ?? existsSync;

  let candidate: string | null = null;
  if (configured === "auto") {
    candidate = which("codegraph");
    if (!candidate) {
      return { kind: "missing", reason: "codegraph binary not found on PATH." };
    }
  } else {
    const resolvedPath = path.isAbsolute(configured) ? configured : (which(configured) ?? configured);
    if (!checkExists(resolvedPath)) {
      return { kind: "missing", reason: `Configured codegraph binary not found at '${configured}'.` };
    }
    candidate = resolvedPath;
  }

  if (options.eagerProbe === false) {
    return { kind: "available", command: candidate, version: null };
  }

  const probe = await (options.probeVersion ? options.probeVersion(candidate) : probeCodeGraphVersion(candidate));
  if (!probe.ok) {
    return {
      kind: "missing",
      reason: `Failed to execute '${candidate} --version': ${probe.error ?? "unknown error"}`,
    };
  }

  return {
    kind: "available",
    command: probe.command,
    version: probe.version,
  };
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
  const store = options.store;
  const hasGraphNodes =
    options.hasGraphNodes ?? (store ? () => store.hasActiveNodes(options.cwd) : undefined);

  const activation = evaluateActivation({
    cwd: options.cwd,
    config: options.config,
    cliAvailable: true,
    ...(hasGraphNodes ? { hasGraphNodes } : {}),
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
      store?.invalidate(options.cwd);
      return { kind: "initialized", durationMs };
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      return { kind: "failed", durationMs, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // activation.kind === "active"
  let dirtyCheck: DirtyCheckResult;
  if (store) {
    const entry = store.get(options.cwd);
    dirtyCheck = entry
      ? hasWorkspaceChangesSinceSync({
          cwd: options.cwd,
          db: entry.db,
          dirtyFlag: options.dirtySinceLastSync,
        })
      : options.dirtySinceLastSync
        ? { dirty: true, reason: "session-edit" }
        : { dirty: false, reason: "clean" };
  } else {
    const db = openGraphDb(options.cwd);
    if (!db) {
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
    store?.invalidate(options.cwd);
    return { kind: "synced", durationMs };
  } catch (err) {
    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    return { kind: "failed", durationMs, error: err instanceof Error ? err.message : String(err) };
  }
}

interface ScheduledTimer {
  timer: ReturnType<typeof setTimeout>;
  run: () => Promise<SyncOutcome>;
}

/**
 * Coalesces post-edit background syncs with Pre-Request Sync barriers so
 * concurrent edits trigger a single CLI sync and before_agent_start joins it.
 */
export class SyncCoordinator {
  readonly #inflight = new Map<string, Promise<SyncOutcome>>();
  readonly #timers = new Map<string, ScheduledTimer>();

  #launchSync(root: string, options: PreRequestSyncOptions): Promise<SyncOutcome> {
    const existing = this.#inflight.get(root);
    if (existing) return existing;

    const p = runPreRequestSync(options).finally(() => {
      if (this.#inflight.get(root) === p) {
        this.#inflight.delete(root);
      }
    });
    this.#inflight.set(root, p);
    return p;
  }

  schedulePostEditSync(
    options: PreRequestSyncOptions,
    onSynced?: (outcome: SyncOutcome) => void,
    debounceMs = 15,
  ): void {
    const root = path.resolve(options.cwd);
    const prev = this.#timers.get(root);
    if (prev) clearTimeout(prev.timer);

    const run = () =>
      this.#launchSync(root, { ...options, dirtySinceLastSync: true }).then((outcome) => {
        onSynced?.(outcome);
        return outcome;
      });

    const timer = setTimeout(() => {
      this.#timers.delete(root);
      void run();
    }, debounceMs);
    timer.unref?.();
    this.#timers.set(root, { timer, run });
  }

  async awaitPreRequestSync(options: PreRequestSyncOptions): Promise<SyncOutcome> {
    const root = path.resolve(options.cwd);
    const pendingTimer = this.#timers.get(root);
    if (pendingTimer) {
      clearTimeout(pendingTimer.timer);
      this.#timers.delete(root);
      return pendingTimer.run();
    }
    const inflight = this.#inflight.get(root);
    if (inflight) {
      return inflight;
    }
    return this.#launchSync(root, options);
  }

  dispose(cwd?: string): void {
    if (cwd) {
      const root = path.resolve(cwd);
      const pending = this.#timers.get(root);
      if (pending) {
        clearTimeout(pending.timer);
        this.#timers.delete(root);
      }
      return;
    }
    for (const pending of this.#timers.values()) {
      clearTimeout(pending.timer);
    }
    this.#timers.clear();
  }
}

export function createSyncCoordinator(): SyncCoordinator {
  return new SyncCoordinator();
}
