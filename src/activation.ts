import { existsSync, readdirSync, type Dirent } from "node:fs";
import * as path from "node:path";
import type { CodeGraphOmpConfig } from "./config";
import { getCodeGraphDbPath, openGraphDb } from "./db";
/**
 * Symbol-extracting source file extensions supported by CodeGraph v1.6.x.
 * Deliberately excludes file-level-only formats (.yml, .yaml, .xml, .twig)
 * so docs/config repositories stay cleanly below autoInitThreshold.
 */
export const SUPPORTED_CODE_EXTENSIONS: Readonly<Record<string, true>> = {
  ".ts": true,
  ".tsx": true,
  ".mts": true,
  ".cts": true,
  ".ets": true,
  ".js": true,
  ".mjs": true,
  ".cjs": true,
  ".xsjs": true,
  ".xsjslib": true,
  ".jsx": true,
  ".py": true,
  ".pyw": true,
  ".go": true,
  ".rs": true,
  ".java": true,
  ".c": true,
  ".h": true,
  ".cpp": true,
  ".cc": true,
  ".cxx": true,
  ".hpp": true,
  ".hxx": true,
  ".cs": true,
  ".cshtml": true,
  ".razor": true,
  ".php": true,
  ".module": true,
  ".install": true,
  ".theme": true,
  ".inc": true,
  ".rb": true,
  ".rake": true,
  ".swift": true,
  ".kt": true,
  ".kts": true,
  ".dart": true,
  ".liquid": true,
  ".svelte": true,
  ".vue": true,
  ".astro": true,
  ".r": true,
  ".pas": true,
  ".dpr": true,
  ".dpk": true,
  ".lpr": true,
  ".dfm": true,
  ".fmx": true,
  ".scala": true,
  ".sc": true,
  ".lua": true,
  ".luau": true,
  ".m": true,
  ".mm": true,
  ".sol": true,
  ".cfc": true,
  ".cfm": true,
  ".cfs": true,
  ".metal": true,
  ".cu": true,
  ".cuh": true,
  ".nix": true,
  ".cbl": true,
  ".cob": true,
  ".cobol": true,
  ".cpy": true,
  ".vb": true,
  ".erl": true,
  ".hrl": true,
  ".escript": true,
  ".tf": true,
  ".tfvars": true,
  ".tofu": true,
};

const SKIP_DIRS: Readonly<Record<string, true>> = {
  ".git": true,
  ".codegraph": true,
  ".codegraph-wsl": true,
  ".scratch": true,
  ".omp": true,
  ".next": true,
  ".nuxt": true,
  ".turbo": true,
  ".cache": true,
  ".venv": true,
  venv: true,
  node_modules: true,
  dist: true,
  build: true,
  out: true,
  target: true,
  coverage: true,
  __pycache__: true,
};

export type ActivationDecision =
  | { kind: "disabled"; reason: "config-disabled" | "cli-missing" }
  | { kind: "needs-init"; sourceCount: number }
  | { kind: "inactive"; reason: "below-threshold" | "no-nodes"; sourceCount?: number }
  | { kind: "active"; dbPath: string };

export interface ActivationOptions {
  cwd: string;
  config: CodeGraphOmpConfig;
  cliAvailable: boolean;
  hasGraphNodes?: (dbPath: string) => boolean;
}

export function isSupportedCodeFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext.length > 0 && Object.hasOwn(SUPPORTED_CODE_EXTENSIONS, ext);
}

/**
 * Bounded fast walk counting supported code files up to `limit` (stops early).
 */
export function countSupportedCodeFiles(rootDir: string, limit: number): number {
  let count = 0;
  const stack: string[] = [rootDir];
  let visitedDirs = 0;
  const maxDirs = 500;

  while (stack.length > 0 && count < limit && visitedDirs < maxDirs) {
    const dir = stack.pop();
    if (!dir) continue;
    visitedDirs++;

    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (Object.hasOwn(SKIP_DIRS, entry.name) || entry.name.startsWith(".codegraph-")) {
          continue;
        }
        stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && isSupportedCodeFile(entry.name)) {
        count++;
        if (count >= limit) return count;
      }
    }
  }
  return count;
}

function defaultHasGraphNodes(cwd: string): boolean {
  const db = openGraphDb(cwd);
  if (!db) return false;
  try {
    return db.isActive();
  } finally {
    db.close();
  }
}

export function evaluateActivation(options: ActivationOptions): ActivationDecision {
  if (!options.config.enabled) {
    return { kind: "disabled", reason: "config-disabled" };
  }
  if (!options.cliAvailable) {
    return { kind: "disabled", reason: "cli-missing" };
  }

  const dbPath = getCodeGraphDbPath(options.cwd);
  if (existsSync(dbPath)) {
    const hasNodes = options.hasGraphNodes ? options.hasGraphNodes(dbPath) : defaultHasGraphNodes(options.cwd);
    if (!hasNodes) {
      return { kind: "inactive", reason: "no-nodes" };
    }
    return { kind: "active", dbPath };
  }

  const sourceCount = countSupportedCodeFiles(options.cwd, options.config.autoInitThreshold);
  if (sourceCount < options.config.autoInitThreshold) {
    return { kind: "inactive", reason: "below-threshold", sourceCount };
  }

  return { kind: "needs-init", sourceCount };
}
