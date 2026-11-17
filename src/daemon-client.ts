import * as crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { type CliRunner, defaultCliRunner } from "./sync";

const POSIX_SOCKET_PATH_LIMIT = 100;

export type DaemonCallResult =
  | { ok: true; text: string; isError: boolean }
  | { ok: false; reason: string };

export interface DaemonCallOptions {
  projectRoot: string;
  toolName: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ToolWithFallbackOptions {
  projectRoot: string;
  toolName: string;
  args: Record<string, unknown>;
  cliCommand: string;
  cliArgs: readonly string[];
  timeoutMs?: number;
  runCli?: CliRunner;
}

export type ToolWithFallbackResult =
  | { source: "daemon" | "cli"; ok: true; text: string }
  | { source: "none"; ok: false; error: string };

function projectHash(projectRoot: string): string {
  return crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
}

export function getDaemonSocketCandidates(projectRoot: string): string[] {
  const hash = projectHash(projectRoot);
  if (process.platform === "win32") {
    return [`\\\\.\\pipe\\codegraph-${hash}`];
  }
  const inProject = path.join(projectRoot, ".codegraph", "daemon.sock");
  const tmpSock = path.join(os.tmpdir(), `codegraph-${hash}.sock`);
  return inProject.length <= POSIX_SOCKET_PATH_LIMIT ? [inProject, tmpSock] : [tmpSock];
}

function readDaemonSocketPath(projectRoot: string): string | null {
  const pidPath = path.join(projectRoot, ".codegraph", "daemon.pid");
  if (!existsSync(pidPath)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(pidPath, "utf8"));
    if (raw && typeof raw === "object" && "socketPath" in raw && typeof raw.socketPath === "string") {
      return raw.socketPath;
    }
    return getDaemonSocketCandidates(projectRoot)[0] ?? null;
  } catch {
    return null;
  }
}

function extractMcpText(resultObj: unknown): { text: string; isError: boolean } {
  if (!resultObj || typeof resultObj !== "object") {
    return { text: String(resultObj ?? ""), isError: false };
  }
  const rec = resultObj as Record<string, unknown>;
  const isError = rec.isError === true;
  if (Array.isArray(rec.content)) {
    const texts: string[] = [];
    for (const part of rec.content) {
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
    if (texts.length > 0) return { text: texts.join("\n"), isError };
  }
  return { text: JSON.stringify(resultObj), isError };
}

interface PendingCall {
  resolve: (res: DaemonCallResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PooledDaemonConnection {
  socketPath: string;
  socket: net.Socket;
  nextId: number;
  pending: Map<number, PendingCall>;
  ready: Promise<void>;
  closed: boolean;
  close: (reason?: string) => void;
}

const DAEMON_POOL = new Map<string, PooledDaemonConnection>();

function getOrConnectDaemon(socketPath: string, timeoutMs: number): PooledDaemonConnection | { error: string } {
  const existing = DAEMON_POOL.get(socketPath);
  if (existing && !existing.closed) {
    return existing;
  }

  let socket: net.Socket;
  try {
    socket = net.createConnection(socketPath);
    socket.unref?.();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  const pending = new Map<number, PendingCall>();
  let buffer = "";
  let sawHello = false;
  let initDone = false;

  const { promise: ready, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
  let readySettled = false;

  const conn: PooledDaemonConnection = {
    socketPath,
    socket,
    nextId: 2,
    pending,
    ready,
    closed: false,
    close(reason = "Daemon closed connection early") {
      if (conn.closed) return;
      conn.closed = true;
      if (DAEMON_POOL.get(socketPath) === conn) {
        DAEMON_POOL.delete(socketPath);
      }
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(reason));
      }
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.resolve({ ok: false, reason });
      }
      socket.destroy();
    },
  };

  const initTimer = setTimeout(() => {
    conn.close(`Daemon handshake timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  initTimer.unref?.();

  const sendJson = (payload: unknown) => {
    socket.write(JSON.stringify(payload) + "\n");
  };

  socket.setEncoding("utf8");
  socket.on("error", (err) => conn.close(err.message));
  socket.on("close", () => conn.close("Daemon closed connection early"));
  socket.on("data", (chunk) => {
    buffer += String(chunk);
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const msg = parsed as Record<string, unknown>;

      if (!sawHello && msg.protocol === 1) {
        sawHello = true;
        sendJson({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "codegraph-omp", version: "0.1.0" },
          },
        });
        continue;
      }

      if (msg.id === 1 && !initDone) {
        initDone = true;
        clearTimeout(initTimer);
        sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
        continue;
      }

      const id = typeof msg.id === "number" ? msg.id : -1;
      const waiter = pending.get(id);
      if (!waiter) continue;
      pending.delete(id);
      clearTimeout(waiter.timer);

      if ("error" in msg && msg.error) {
        waiter.resolve({ ok: false, reason: JSON.stringify(msg.error) });
      } else {
        const extracted = extractMcpText(msg.result);
        waiter.resolve({ ok: true, text: extracted.text, isError: extracted.isError });
      }
    }
  });

  DAEMON_POOL.set(socketPath, conn);
  return conn;
}

export function closeDaemonConnections(): void {
  for (const conn of DAEMON_POOL.values()) {
    conn.close("Session shutdown");
  }
  DAEMON_POOL.clear();
}

export async function callDaemonTool(options: DaemonCallOptions): Promise<DaemonCallResult> {
  const socketPath = readDaemonSocketPath(options.projectRoot);
  if (!socketPath) {
    return { ok: false, reason: "no-daemon" };
  }

  const timeoutMs = options.timeoutMs ?? 8000;
  const connOrErr = getOrConnectDaemon(socketPath, timeoutMs);
  if ("error" in connOrErr) {
    return { ok: false, reason: connOrErr.error };
  }
  const conn = connOrErr;

  try {
    await conn.ready;
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  if (conn.closed) {
    return { ok: false, reason: "Daemon closed connection early" };
  }

  const id = conn.nextId++;
  const { promise, resolve } = Promise.withResolvers<DaemonCallResult>();
  const timer = setTimeout(() => {
    conn.pending.delete(id);
    resolve({ ok: false, reason: `Daemon timed out after ${timeoutMs}ms` });
  }, timeoutMs);
  timer.unref?.();

  conn.pending.set(id, { resolve, timer });
  try {
    conn.socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: options.toolName, arguments: options.args },
      }) + "\n",
    );
  } catch (err) {
    conn.pending.delete(id);
    clearTimeout(timer);
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  return promise;
}

export async function callCodeGraphToolWithFallback(
  options: ToolWithFallbackOptions,
): Promise<ToolWithFallbackResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const daemonRes = await callDaemonTool({
    projectRoot: options.projectRoot,
    toolName: options.toolName,
    args: options.args,
    timeoutMs: Math.min(timeoutMs, 8000),
  });

  if (daemonRes.ok && !daemonRes.isError) {
    return { source: "daemon", ok: true, text: daemonRes.text };
  }

  const runner = options.runCli ?? defaultCliRunner;
  try {
    const cliRes = await runner(options.cliCommand, options.cliArgs, options.projectRoot, timeoutMs);
    if (cliRes.exitCode === 0) {
      return { source: "cli", ok: true, text: cliRes.stdout.trim() };
    }
    return {
      source: "none",
      ok: false,
      error: cliRes.stderr.trim() || `codegraph exited with ${cliRes.exitCode}`,
    };
  } catch (err) {
    return {
      source: "none",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
