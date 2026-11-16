import type { GuardrailMode } from "./config";
import type { GraphDb, GraphEdgeRow } from "./db";
import { normalizeRepoRelativePath } from "./formatters";
import type { SessionLedger } from "./ledger";

const GUARDRAIL_KINDS: Readonly<Record<string, true>> = {
  function: true,
  method: true,
  class: true,
  interface: true,
  type: true,
};

export interface HashlineTarget {
  relPath: string;
  startLine: number;
  endLine: number;
  isBlockReplace: boolean;
}

export interface GuardrailEvaluation {
  block: boolean;
  reason?: string;
  additionalContext?: string;
}

export interface EvaluateGuardrailOptions {
  db: GraphDb;
  cwd: string;
  toolName: string;
  input: Record<string, unknown>;
  mode: GuardrailMode;
  ledger: SessionLedger;
  maxCallers: number;
}

export function parseHashlineTargets(cwd: string, payload: string): HashlineTarget[] {
  const targets: HashlineTarget[] = [];
  let currentRel: string | null = null;

  for (const rawLine of payload.split(/\r?\n/)) {
    const fileHeader = rawLine.match(/^\[([^\]#]+)#([0-9A-Fa-f]{4})\]\s*$/);
    if (fileHeader && fileHeader[1]) {
      currentRel = normalizeRepoRelativePath(cwd, fileHeader[1]);
      continue;
    }

    if (!currentRel) continue;

    const rangeOp = rawLine.match(/^PUT\s+(\d+)\.=(\d+):/);
    if (rangeOp && rangeOp[1] && rangeOp[2]) {
      const start = Number(rangeOp[1]);
      const end = Number(rangeOp[2]);
      targets.push({
        relPath: currentRel,
        startLine: Math.min(start, end),
        endLine: Math.max(start, end),
        isBlockReplace: false,
      });
      continue;
    }

    const blockOp = rawLine.match(/^PUT\s+(\d+)\*:/);
    if (blockOp && blockOp[1]) {
      const line = Number(blockOp[1]);
      targets.push({
        relPath: currentRel,
        startLine: line,
        endLine: line,
        isBlockReplace: true,
      });
      continue;
    }

    const gapOrCut = rawLine.match(/^(?:PUT\s+[<>](\d+)\*?:|CUT\s+(\d+)(?:\.=(\d+)|\*))/);
    if (gapOrCut) {
      const n = Number(gapOrCut[1] ?? gapOrCut[2]);
      const m = gapOrCut[3] ? Number(gapOrCut[3]) : n;
      if (Number.isFinite(n) && Number.isFinite(m)) {
        targets.push({
          relPath: currentRel,
          startLine: Math.min(n, m),
          endLine: Math.max(n, m),
          isBlockReplace: rawLine.includes("*:"),
        });
      }
    }
  }

  return targets;
}

function formatCallerSummary(callers: readonly GraphEdgeRow[], maxCallers: number): string {
  const preview = callers
    .slice(0, maxCallers)
    .map((c) => `${c.name}@${c.filePath}:${c.line}${c.provenance === "heuristic" ? "[dyn]" : ""}`)
    .join(", ");
  const extra = callers.length > maxCallers ? ` (+${callers.length - maxCallers} more)` : "";
  return `${preview}${extra}`;
}

function collectAstEditPaths(cwd: string, input: Record<string, unknown>): string[] {
  const rawPaths: string[] = [];
  if (typeof input.path === "string") rawPaths.push(input.path);
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string") rawPaths.push(p);
    }
  }
  const rels: string[] = [];
  for (const raw of rawPaths) {
    const rel = normalizeRepoRelativePath(cwd, raw);
    if (rel) rels.push(rel);
  }
  return Array.from(new Set(rels));
}

export function evaluateEditGuardrail(options: EvaluateGuardrailOptions): GuardrailEvaluation {
  const { db, cwd, toolName, input, mode, ledger, maxCallers } = options;

  if (toolName === "ast_edit") {
    const rels = collectAstEditPaths(cwd, input);
    for (const relPath of rels) {
      const exported = db.getExportedNodesInFile(relPath, 20);
      for (const node of exported) {
        if (!Object.hasOwn(GUARDRAIL_KINDS, node.kind)) continue;
        if (ledger.isSymbolUnlocked(node.id, node.name)) continue;

        const extCallers = db.getExternalCallers(node.id, relPath, maxCallers + 5);
        const uninspected = extCallers.filter((c) => !ledger.hasInspectedFile(c.filePath));
        if (uninspected.length === 0) continue;

        const summary = formatCallerSummary(uninspected, maxCallers);
        const msg = `[CodeGraph Impact Guardrail] Exported ${node.kind} ${node.name} in ${relPath} has ${uninspected.length} uninspected external caller(s): ${summary}. Inspect caller file(s) with read or query codegraph_callers/codegraph_impact.`;
        if (mode === "strict") {
          return { block: true, reason: msg };
        }
        return { block: false, additionalContext: msg };
      }
    }
    return { block: false };
  }

  if (toolName !== "edit") {
    return { block: false };
  }

  const rawPatch = typeof input.input === "string" ? input.input : "";
  const targets = parseHashlineTargets(cwd, rawPatch);
  if (targets.length === 0) return { block: false };

  for (const target of targets) {
    const nodes = db.getNodesInRange(target.relPath, target.startLine, target.endLine, 8);
    for (const node of nodes) {
      if (!Object.hasOwn(GUARDRAIL_KINDS, node.kind)) continue;
      if (ledger.isSymbolUnlocked(node.id, node.name)) continue;

      const extCallers = db.getExternalCallers(node.id, target.relPath, maxCallers + 5);
      const uninspected = extCallers.filter((c) => !ledger.hasInspectedFile(c.filePath));
      if (uninspected.length === 0) continue;

      const touchesSignature = target.isBlockReplace || target.startLine <= node.startLine + 1;
      const summary = formatCallerSummary(uninspected, maxCallers);
      const msg = `[CodeGraph Impact Guardrail] ${node.kind} ${node.name} (${target.relPath}:${node.startLine}) has ${uninspected.length} uninspected external caller(s): ${summary}. Inspect caller file(s) with read or query codegraph_callers/codegraph_impact.`;

      if (mode === "strict" && touchesSignature) {
        return { block: true, reason: msg };
      }
      return { block: false, additionalContext: msg };
    }
  }

  return { block: false };
}
