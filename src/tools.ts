import * as path from "node:path";
import type { CodeGraphOmpConfig } from "./config";
import { callCodeGraphToolWithFallback } from "./daemon-client";
import { type GraphDb, type GraphDbStore, openGraphDb } from "./db";
import { formatEdgeList } from "./formatters";
import type { SessionLedger } from "./ledger";
import type { OmpExtensionAPI, OmpToolExecResult } from "./omp-types";
import type { CliRunner } from "./sync";

export interface RegisterToolsDeps {
  getConfig: () => CodeGraphOmpConfig;
  getCliCommand: () => string | null;
  ledger: SessionLedger;
  store?: GraphDbStore;
  runCli?: CliRunner;
}
function readOptionalString(params: Record<string, unknown>, key: string): string | undefined {
  const val = params[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalNumber(params: Record<string, unknown>, key: string): number | undefined {
  const val = params[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function inactiveResult(root: string, reason: string): OmpToolExecResult {
  return {
    content: [
      {
        type: "text",
        text: `CodeGraph is inactive for ${root} (${reason}). Use grep/glob/read directly.`,
      },
    ],
    details: { active: false, reason, projectPath: root },
  };
}

function withActiveDb<T>(
  root: string,
  store: GraphDbStore | undefined,
  fn: (db: GraphDb) => T,
): { foundDb: boolean; active: boolean; value?: T } {
  if (store) {
    const entry = store.get(root);
    if (!entry) return { foundDb: false, active: false };
    if (!entry.active) return { foundDb: true, active: false };
    return { foundDb: true, active: true, value: fn(entry.db) };
  }
  const db = openGraphDb(root);
  if (!db) return { foundDb: false, active: false };
  try {
    if (!db.isActive()) return { foundDb: true, active: false };
    return { foundDb: true, active: true, value: fn(db) };
  } finally {
    db.close();
  }
}

export function registerCodeGraphTools(pi: OmpExtensionAPI, deps: RegisterToolsDeps): void {
  const z = pi.zod;

  pi.registerTool({
    name: "codegraph_explore",
    label: "CodeGraph Explore",
    description:
      "Query the CodeGraph AST knowledge graph for cross-file call flows, symbol definitions, and dynamic edges.",
    loadMode: "essential",
    approval: "read",
    parameters: z.object({
      query: z.string().describe("Natural-language flow question or symbol name(s)"),
      projectPath: z.string().optional().describe("Optional project root path"),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const root = path.resolve(readOptionalString(params, "projectPath") ?? ctx.cwd);
      const query = readOptionalString(params, "query");
      if (!query) {
        return {
          content: [{ type: "text", text: "codegraph_explore requires a non-empty query." }],
          isError: true,
        };
      }

      const check = withActiveDb(root, deps.store, () => true);
      if (!check.active) {
        return inactiveResult(root, check.foundDb ? "no indexed symbols" : "index missing");
      }

      const cli = deps.getCliCommand();
      if (!cli) {
        return inactiveResult(root, "codegraph CLI missing");
      }

      const res = await callCodeGraphToolWithFallback({
        projectRoot: root,
        toolName: "codegraph_explore",
        args: { query, projectPath: root },
        cliCommand: cli,
        cliArgs: ["explore", "-p", root, query],
        timeoutMs: deps.getConfig().syncTimeoutMs,
        ...(deps.runCli ? { runCli: deps.runCli } : {}),
      });

      if (!res.ok) {
        return {
          content: [{ type: "text", text: `codegraph_explore failed: ${res.error}` }],
          details: { projectPath: root, source: res.source },
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: res.text || "No matching symbols or flows found." }],
        details: { projectPath: root, source: res.source },
      };
    },
  });

  pi.registerTool({
    name: "codegraph_impact",
    label: "CodeGraph Impact",
    description:
      "Analyze transitive callers and affected files before changing a symbol's signature or contract.",
    loadMode: "essential",
    approval: "read",
    parameters: z.object({
      symbol: z.string().describe("Symbol name to analyze"),
      file: z.string().optional().describe("Optional file path or suffix to disambiguate"),
      projectPath: z.string().optional().describe("Optional project root path"),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const root = path.resolve(readOptionalString(params, "projectPath") ?? ctx.cwd);
      const symbol = readOptionalString(params, "symbol");
      if (!symbol) {
        return {
          content: [{ type: "text", text: "codegraph_impact requires a non-empty symbol." }],
          isError: true,
        };
      }
      const file = readOptionalString(params, "file");

      const maxCallers = deps.getConfig().maxCallers;
      const lookup = withActiveDb(root, deps.store, (db) => {
        const summaries = db.getImpactSummary(symbol, file, 3, maxCallers + 15);
        for (const entry of summaries) {
          deps.ledger.markSymbolQueried(entry.definition.id, entry.definition.name);
        }
        deps.ledger.markSymbolQueried("", symbol);
        return summaries;
      });

      if (!lookup.active || !lookup.value) {
        return inactiveResult(root, lookup.foundDb ? "no indexed symbols" : "index missing");
      }

      const summaries = lookup.value;
      if (summaries.length === 0) {
        return {
          content: [{ type: "text", text: `No indexed impact targets found for '${symbol}'.` }],
          details: { projectPath: root, definitions: 0, affectedFiles: 0, source: "sqlite" },
        };
      }

      const allAffectedFiles = new Set<string>();
      const lines: string[] = [];
      for (const s of summaries) {
        const sig = s.definition.signature ? ` (${s.definition.signature})` : "";
        lines.push(`${s.definition.kind} ${s.definition.name} — ${s.definition.filePath}:${s.definition.startLine}${sig}`);
        for (const f of s.affectedFiles) allAffectedFiles.add(f);
        if (s.depths.length === 0) {
          lines.push("  callers: none");
          continue;
        }
        lines.push(
          `  affected files (${s.affectedFiles.length}): ${s.affectedFiles.slice(0, 8).join(", ")}${s.affectedFiles.length > 8 ? " (+more)" : ""}`,
        );
        for (const hop of s.depths) {
          lines.push(`  depth ${hop.depth}: ${formatEdgeList(hop.callers, maxCallers)}`);
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          projectPath: root,
          definitions: summaries.length,
          affectedFiles: allAffectedFiles.size,
          source: "sqlite",
        },
      };
    },
  });

  pi.registerTool({
    name: "codegraph_callers",
    label: "CodeGraph Callers",
    description:
      "Fast read-only SQLite lookup of canonical definitions and incoming AST/dynamic callers for a symbol.",
    loadMode: "essential",
    approval: "read",
    parameters: z.object({
      symbol: z.string().describe("Exact symbol name to inspect"),
      file: z.string().optional().describe("Optional file path suffix to filter definitions"),
      limit: z.number().optional().describe("Maximum callers to show per definition"),
      projectPath: z.string().optional().describe("Optional project root path"),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const root = path.resolve(readOptionalString(params, "projectPath") ?? ctx.cwd);
      const symbol = readOptionalString(params, "symbol");
      if (!symbol) {
        return {
          content: [{ type: "text", text: "codegraph_callers requires a non-empty symbol." }],
          isError: true,
        };
      }
      const fileFilter = readOptionalString(params, "file")?.replace(/\\/g, "/");
      const maxCallers = Math.max(1, Math.min(25, readOptionalNumber(params, "limit") ?? deps.getConfig().maxCallers));

      const lookup = withActiveDb(root, deps.store, (db) => {
        let defs = db.getDefinitionsByName(symbol, 8);
        if (fileFilter) {
          const filtered = defs.filter((d) => d.filePath.endsWith(fileFilter));
          if (filtered.length > 0) defs = filtered;
        }
        if (defs.length === 0) {
          deps.ledger.markSymbolQueried("", symbol);
          return { definitions: 0, text: `No indexed definitions found for '${symbol}'.` };
        }

        const lines: string[] = [];
        for (const def of defs.slice(0, 4)) {
          deps.ledger.markSymbolQueried(def.id, def.name);
          const callers = db.getAllCallers(def.id, maxCallers + 1);
          const sig = def.signature ? ` (${def.signature})` : "";
          lines.push(`${def.kind} ${def.name} — ${def.filePath}:${def.startLine}${sig}`);
          if (callers.length === 0) {
            lines.push("  callers: none");
          } else {
            lines.push(`  callers: ${formatEdgeList(callers, maxCallers)}`);
          }
        }
        deps.ledger.markSymbolQueried("", symbol);
        return { definitions: defs.length, text: lines.join("\n") };
      });

      if (!lookup.active || !lookup.value) {
        return inactiveResult(root, lookup.foundDb ? "no indexed symbols" : "index missing");
      }

      return {
        content: [{ type: "text", text: lookup.value.text }],
        details: {
          projectPath: root,
          definitions: lookup.value.definitions,
          ...(lookup.value.definitions > 0 ? { source: "sqlite" } : {}),
        },
      };
    },
  });
}
