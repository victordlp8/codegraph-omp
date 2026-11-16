import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type GuardrailMode = "advisory" | "strict";

export interface CodeGraphOmpConfig {
  enabled: boolean;
  codegraphBin: string;
  autoInitThreshold: number;
  guardrailMode: GuardrailMode;
  maxCallers: number;
  maxCallees: number;
  maxTokens: number;
  minReadLines: number;
  syncTimeoutMs: number;
}

export interface ConfigLoadOptions {
  cwd?: string;
  agentDir?: string;
  env?: Record<string, string | undefined>;
}

export interface ConfigLoadResult {
  config: CodeGraphOmpConfig;
  warnings: string[];
}

export const DEFAULT_CONFIG: Readonly<CodeGraphOmpConfig> = {
  enabled: true,
  codegraphBin: "auto",
  autoInitThreshold: 5,
  guardrailMode: "advisory",
  maxCallers: 10,
  maxCallees: 8,
  maxTokens: 500,
  minReadLines: 30,
  syncTimeoutMs: 15_000,
};

function defaultAgentDir(env: Record<string, string | undefined>): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".omp", "agent");
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return undefined;
  }
  return value;
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return undefined;
}

function applyJsonLayer(
  raw: unknown,
  sourceLabel: string,
  target: CodeGraphOmpConfig,
  warnings: string[],
): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`Invalid config object in ${sourceLabel}; expected JSON object.`);
    return;
  }
  const obj = raw as Record<string, unknown>;

  if ("enabled" in obj) {
    if (typeof obj.enabled === "boolean") target.enabled = obj.enabled;
    else warnings.push(`Invalid 'enabled' in ${sourceLabel}; keeping ${String(target.enabled)}.`);
  }

  if ("codegraphBin" in obj) {
    if (typeof obj.codegraphBin === "string" && obj.codegraphBin.trim().length > 0) {
      target.codegraphBin = obj.codegraphBin.trim();
    } else {
      warnings.push(`Invalid 'codegraphBin' in ${sourceLabel}; keeping '${target.codegraphBin}'.`);
    }
  }

  if ("autoInitThreshold" in obj) {
    const parsed = parsePositiveInt(obj.autoInitThreshold);
    if (parsed !== undefined) target.autoInitThreshold = parsed;
    else warnings.push(`Invalid 'autoInitThreshold' in ${sourceLabel}; keeping ${target.autoInitThreshold}.`);
  }

  if ("guardrailMode" in obj) {
    if (obj.guardrailMode === "advisory" || obj.guardrailMode === "strict") {
      target.guardrailMode = obj.guardrailMode;
    } else {
      warnings.push(`Invalid 'guardrailMode' in ${sourceLabel}; keeping '${target.guardrailMode}'.`);
    }
  }

  if ("maxCallers" in obj) {
    const parsed = parsePositiveInt(obj.maxCallers);
    if (parsed !== undefined) target.maxCallers = parsed;
    else warnings.push(`Invalid 'maxCallers' in ${sourceLabel}; keeping ${target.maxCallers}.`);
  }

  if ("maxCallees" in obj) {
    const parsed = parsePositiveInt(obj.maxCallees);
    if (parsed !== undefined) target.maxCallees = parsed;
    else warnings.push(`Invalid 'maxCallees' in ${sourceLabel}; keeping ${target.maxCallees}.`);
  }

  if ("maxTokens" in obj) {
    const parsed = parsePositiveInt(obj.maxTokens);
    if (parsed !== undefined) target.maxTokens = parsed;
    else warnings.push(`Invalid 'maxTokens' in ${sourceLabel}; keeping ${target.maxTokens}.`);
  }

  if ("minReadLines" in obj) {
    const parsed = parsePositiveInt(obj.minReadLines);
    if (parsed !== undefined) target.minReadLines = parsed;
    else warnings.push(`Invalid 'minReadLines' in ${sourceLabel}; keeping ${target.minReadLines}.`);
  }

  if ("syncTimeoutMs" in obj) {
    const parsed = parsePositiveInt(obj.syncTimeoutMs);
    if (parsed !== undefined) target.syncTimeoutMs = parsed;
    else warnings.push(`Invalid 'syncTimeoutMs' in ${sourceLabel}; keeping ${target.syncTimeoutMs}.`);
  }
}

function readJsonLayer(
  filePath: string,
  target: CodeGraphOmpConfig,
  warnings: string[],
): void {
  if (!existsSync(filePath)) return;
  try {
    const text = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    applyJsonLayer(parsed, filePath, target, warnings);
  } catch (err) {
    warnings.push(`Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function applyEnvLayer(
  env: Record<string, string | undefined>,
  target: CodeGraphOmpConfig,
  warnings: string[],
): void {
  if (env.CODEGRAPH_OMP_ENABLED !== undefined) {
    const b = parseEnvBoolean(env.CODEGRAPH_OMP_ENABLED);
    if (b !== undefined) target.enabled = b;
    else warnings.push(`Invalid CODEGRAPH_OMP_ENABLED='${env.CODEGRAPH_OMP_ENABLED}'; keeping ${String(target.enabled)}.`);
  }

  if (env.CODEGRAPH_OMP_BIN !== undefined) {
    const bin = env.CODEGRAPH_OMP_BIN.trim();
    if (bin.length > 0) target.codegraphBin = bin;
    else warnings.push("Empty CODEGRAPH_OMP_BIN; keeping configured binary.");
  }

  if (env.CODEGRAPH_OMP_GUARDRAIL !== undefined) {
    const mode = env.CODEGRAPH_OMP_GUARDRAIL.trim().toLowerCase();
    if (mode === "advisory" || mode === "strict") target.guardrailMode = mode;
    else warnings.push(`Invalid CODEGRAPH_OMP_GUARDRAIL='${env.CODEGRAPH_OMP_GUARDRAIL}'; keeping '${target.guardrailMode}'.`);
  }

  const intVars: Array<[string, keyof Pick<CodeGraphOmpConfig, "autoInitThreshold" | "maxCallers" | "maxCallees" | "maxTokens" | "minReadLines" | "syncTimeoutMs">]> = [
    ["CODEGRAPH_OMP_AUTO_INIT_THRESHOLD", "autoInitThreshold"],
    ["CODEGRAPH_OMP_MAX_CALLERS", "maxCallers"],
    ["CODEGRAPH_OMP_MAX_CALLEES", "maxCallees"],
    ["CODEGRAPH_OMP_MAX_TOKENS", "maxTokens"],
    ["CODEGRAPH_OMP_MIN_READ_LINES", "minReadLines"],
    ["CODEGRAPH_OMP_SYNC_TIMEOUT_MS", "syncTimeoutMs"],
  ];

  for (const [envKey, prop] of intVars) {
    const raw = env[envKey];
    if (raw === undefined) continue;
    const num = Number(raw.trim());
    const parsed = parsePositiveInt(num);
    if (parsed !== undefined) {
      target[prop] = parsed;
    } else {
      warnings.push(`Invalid ${envKey}='${raw}'; keeping ${target[prop]}.`);
    }
  }
}

export function loadConfig(options: ConfigLoadOptions = {}): ConfigLoadResult {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const agentDir = options.agentDir ?? defaultAgentDir(env);

  const config: CodeGraphOmpConfig = { ...DEFAULT_CONFIG };
  const warnings: string[] = [];

  readJsonLayer(path.join(agentDir, "codegraph.json"), config, warnings);
  readJsonLayer(path.join(cwd, ".omp", "codegraph.json"), config, warnings);
  applyEnvLayer(env, config, warnings);

  return { config, warnings };
}
