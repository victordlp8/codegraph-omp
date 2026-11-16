import { existsSync } from "node:fs";
import * as path from "node:path";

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
  which?: (cmd: string) => string | null;
  exists?: (filePath: string) => boolean;
  probeVersion?: (command: string) => Promise<VersionProbeResult>;
}

async function defaultProbeVersion(command: string): Promise<VersionProbeResult> {
  try {
    // Always use Bun.spawn so Windows .cmd wrappers execute without child_process EINVAL.
    const proc = Bun.spawn([command, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return { ok: false, version: null, command, error: `Exited with code ${exitCode}` };
    }
    const trimmed = stdout.trim();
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
  const probeVersion = options.probeVersion ?? defaultProbeVersion;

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

  const probe = await probeVersion(candidate);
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
