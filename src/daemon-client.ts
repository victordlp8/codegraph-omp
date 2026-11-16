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

export async function callDaemonTool(options: DaemonCallOptions): Promise<DaemonCallResult> {
  const socketPath = readDaemonSocketPath(options.projectRoot);
  if (!socketPath) {
    return { ok: false, reason: "no-daemon" };
  }

  const timeoutMs = options.timeoutMs ?? 8000;
  const { promise, resolve } = Promise.withResolvers<DaemonCallResult>();
  let settled = false;
  const finish = (res: DaemonCallResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    resolve(res);
  };

  let socket: net.Socket;
  try {
    socket = net.createConnection(socketPath);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  const timer = setTimeout(() => {
    finish({ ok: false, reason: `Daemon timed out after ${timeoutMs}ms` });
  }, timeoutMs);

  let buffer = "";
  let sawHello = false;
  let initDone = false;

  const sendJson = (payload: unknown) => {
    socket.write(JSON.stringify(payload) + "\n");
  };

  socket.setEncoding("utf8");
  socket.on("error", (err) => finish({ ok: false, reason: err.message }));
  socket.on("close", () => finish({ ok: false, reason: "Daemon closed connection early" }));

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
        sendJson({ jsonrpc: "2.0", method: "notifications/initialized" });
        sendJson({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: options.toolName, arguments: options.args },
        });
        continue;
      }

      if (msg.id === 2) {
        if ("error" in msg && msg.error) {
          finish({ ok: false, reason: JSON.stringify(msg.error) });
          return;
        }
        const extracted = extractMcpText(msg.result);
        finish({ ok: true, text: extracted.text, isError: extracted.isError });
        return;
      }
    }
  });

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
