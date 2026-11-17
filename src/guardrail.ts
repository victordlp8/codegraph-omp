import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { GuardrailMode } from "./config";
import type { GraphDb } from "./db";
import { formatEdgeList, normalizeRepoPattern, normalizeRepoRelativePath } from "./formatters";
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

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function parseDiffHunkTargets(relPath: string, diffText: string): HashlineTarget[] {
  const targets: HashlineTarget[] = [];
  for (const line of diffText.split(/\r?\n/)) {
    const m = line.match(/^@@\s*-(\d+)(?:,(\d+))?/);
    if (!m || !m[1]) continue;
    const start = Number(m[1]);
    const span = m[2] !== undefined ? Math.max(Number(m[2]), 1) : 1;
    if (Number.isFinite(start) && start > 0) {
      targets.push({
        relPath,
        startLine: start,
        endLine: start + span - 1,
        isBlockReplace: false,
      });
    }
  }
  return targets;
}

export function parseReplaceTargets(
  cwd: string,
  input: Record<string, unknown>,
): { relPath: string | null; targets: HashlineTarget[]; hasEditShape: boolean } {
  const rawPath =
    typeof input.path === "string" ? input.path : typeof input._path === "string" ? input._path : null;
  const relPath = rawPath ? normalizeRepoRelativePath(cwd, rawPath) : null;

  const searchSnippets: Array<{ needle: string; replaceAll: boolean }> = [];
  const diffChunks: string[] = [];

  const topOld =
    typeof input.old_string === "string"
      ? input.old_string
      : typeof input.oldText === "string"
        ? input.oldText
        : null;
  if (topOld) {
    searchSnippets.push({ needle: topOld, replaceAll: input.replace_all === true });
  }

  let hasEditsArray = false;
  if (Array.isArray(input.edits) && input.edits.length > 0) {
    hasEditsArray = true;
    for (const entry of input.edits) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const oldStr =
        typeof rec.old_string === "string"
          ? rec.old_string
          : typeof rec.oldText === "string"
            ? rec.oldText
            : null;
      if (oldStr) {
        searchSnippets.push({ needle: oldStr, replaceAll: rec.replace_all === true });
      }
      if (typeof rec.diff === "string" && rec.diff.length > 0) {
        diffChunks.push(rec.diff);
      }
    }
  }

  const hasEditShape =
    searchSnippets.length > 0 ||
    diffChunks.length > 0 ||
    hasEditsArray ||
    typeof input.new_string === "string" ||
    typeof input.newText === "string";

  if (!relPath || !hasEditShape) {
    return { relPath, targets: [], hasEditShape };
  }

  const targets: HashlineTarget[] = [];
  for (const diff of diffChunks) {
    targets.push(...parseDiffHunkTargets(relPath, diff));
  }

  if (searchSnippets.length > 0) {
    const absPath = path.resolve(cwd, relPath);
    if (existsSync(absPath)) {
      try {
        const content = readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
        for (const snippet of searchSnippets) {
          const needle = snippet.needle.replace(/\r\n/g, "\n");
          if (!needle) continue;
          let from = 0;
          let matches = 0;
          while (matches < 20) {
            const idx = content.indexOf(needle, from);
            if (idx === -1) break;
            const startLine = countNewlines(content.slice(0, idx)) + 1;
            const endLine = startLine + countNewlines(needle);
            targets.push({ relPath, startLine, endLine, isBlockReplace: false });
            matches++;
            if (!snippet.replaceAll) break;
            from = idx + Math.max(1, needle.length);
          }
        }
      } catch {
        // Unreadable file fails open to exported-symbol fallback below
      }
    }
  }

  return { relPath, targets, hasEditShape };
}


const GLOB_META_RE = /[*?[{]/;

function collectAstEditPaths(cwd: string, db: GraphDb, input: Record<string, unknown>): string[] {
  const rawPaths: string[] = [];
  if (typeof input.path === "string") rawPaths.push(input.path);
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) {
      if (typeof p === "string") rawPaths.push(p);
    }
  }

  const positives: string[] = [];
  const negatives: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("!")) {
      const excl = normalizeRepoPattern(cwd, trimmed.slice(1));
      if (excl) negatives.push(excl);
    } else {
      const pat = normalizeRepoPattern(cwd, trimmed);
      if (pat) positives.push(pat);
    }
  }

  if (positives.length === 0) return [];

  // Fast path when every entry is already an exact indexed file path and no exclusions exist.
  if (
    negatives.length === 0 &&
    positives.every((p) => p !== "." && !GLOB_META_RE.test(p) && db.getFileRecord(p) !== null)
  ) {
    return Array.from(new Set(positives));
  }

  const tracked = db.getTrackedFilePaths(5000);
  if (tracked.length === 0) {
    return Array.from(new Set(positives.filter((p) => p !== "." && !GLOB_META_RE.test(p))));
  }

  const excludeGlobs = negatives.map((neg) => ({
    raw: neg,
    glob: GLOB_META_RE.test(neg) ? new Bun.Glob(neg) : null,
  }));
  const isExcluded = (relPath: string): boolean =>
    excludeGlobs.some((ex) =>
      ex.glob ? ex.glob.match(relPath) : relPath === ex.raw || relPath.startsWith(`${ex.raw}/`),
    );

  const matched = new Set<string>();
  for (const pos of positives) {
    if (matched.size >= 100) break;
    if (pos === ".") {
      for (const rel of tracked) {
        if (!isExcluded(rel)) matched.add(rel);
        if (matched.size >= 100) break;
      }
      continue;
    }
    if (GLOB_META_RE.test(pos)) {
      const glob = new Bun.Glob(pos);
      const matchGlob = !pos.includes("/");
      for (const rel of tracked) {
        const hit = glob.match(rel) || (matchGlob && glob.match(path.posix.basename(rel)));
        if (hit && !isExcluded(rel)) matched.add(rel);
        if (matched.size >= 100) break;
      }
      continue;
    }
    const prefix = `${pos.replace(/\/+$/, "")}/`;
    for (const rel of tracked) {
      if ((rel === pos || rel.startsWith(prefix)) && !isExcluded(rel)) matched.add(rel);
      if (matched.size >= 100) break;
    }
  }

  return Array.from(matched);
}

function guardExportedSymbols(
  db: GraphDb,
  relPaths: readonly string[],
  mode: GuardrailMode,
  ledger: SessionLedger,
  maxCallers: number,
): GuardrailEvaluation {
  for (const relPath of relPaths) {
    const exported = db.getExportedNodesInFile(relPath, 20);
    for (const node of exported) {
      if (!Object.hasOwn(GUARDRAIL_KINDS, node.kind)) continue;
      if (ledger.isSymbolUnlocked(node.id, node.name)) continue;

      const extCallers = db.getExternalCallers(node.id, relPath, maxCallers + 5);
      const uninspected = extCallers.filter((c) => !ledger.hasInspectedFile(c.filePath));
      if (uninspected.length === 0) continue;

      const summary = formatEdgeList(uninspected, maxCallers, true);
      const msg = `[CodeGraph Impact Guardrail] Exported ${node.kind} ${node.name} in ${relPath} has ${uninspected.length} uninspected external caller(s): ${summary}. Inspect caller file(s) with read or query codegraph_callers/codegraph_impact.`;
      if (mode === "strict") {
        return { block: true, reason: msg };
      }
      return { block: false, additionalContext: msg };
    }
  }
  return { block: false };
}

function guardLineTargets(
  db: GraphDb,
  targets: readonly HashlineTarget[],
  mode: GuardrailMode,
  ledger: SessionLedger,
  maxCallers: number,
): GuardrailEvaluation {
  for (const target of targets) {
    const nodes = db.getNodesInRange(target.relPath, target.startLine, target.endLine, 8);
    for (const node of nodes) {
      if (!Object.hasOwn(GUARDRAIL_KINDS, node.kind)) continue;
      if (ledger.isSymbolUnlocked(node.id, node.name)) continue;

      const extCallers = db.getExternalCallers(node.id, target.relPath, maxCallers + 5);
      const uninspected = extCallers.filter((c) => !ledger.hasInspectedFile(c.filePath));
      if (uninspected.length === 0) continue;

      const touchesSignature = target.isBlockReplace || target.startLine <= node.startLine + 1;
      const summary = formatEdgeList(uninspected, maxCallers, true);
      const msg = `[CodeGraph Impact Guardrail] ${node.kind} ${node.name} (${target.relPath}:${node.startLine}) has ${uninspected.length} uninspected external caller(s): ${summary}. Inspect caller file(s) with read or query codegraph_callers/codegraph_impact.`;

      if (mode === "strict" && touchesSignature) {
        return { block: true, reason: msg };
      }
      return { block: false, additionalContext: msg };
    }
  }
  return { block: false };
}

export function evaluateEditGuardrail(options: EvaluateGuardrailOptions): GuardrailEvaluation {
  const { db, cwd, toolName, input, mode, ledger, maxCallers } = options;

  if (toolName === "ast_edit") {
    const rels = collectAstEditPaths(cwd, db, input);
    return guardExportedSymbols(db, rels, mode, ledger, maxCallers);
  }

  if (toolName !== "edit") {
    return { block: false };
  }

  const rawPatch =
    typeof input.input === "string"
      ? input.input
      : typeof input._input === "string"
        ? input._input
        : "";
  const hashlineTargets = rawPatch ? parseHashlineTargets(cwd, rawPatch) : [];
  if (hashlineTargets.length > 0) {
    return guardLineTargets(db, hashlineTargets, mode, ledger, maxCallers);
  }

  const replace = parseReplaceTargets(cwd, input);
  if (replace.targets.length > 0) {
    return guardLineTargets(db, replace.targets, mode, ledger, maxCallers);
  }
  if (replace.relPath && replace.hasEditShape) {
    return guardExportedSymbols(db, [replace.relPath], mode, ledger, maxCallers);
  }

  return { block: false };
}
