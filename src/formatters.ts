import * as path from "node:path";
import { isSupportedCodeFile } from "./activation";
import type { CodeGraphOmpConfig } from "./config";
import type { GraphDb, GraphEdgeRow } from "./db";
import type { SessionLedger } from "./ledger";

const GENERIC_IDENTIFIERS: Readonly<Record<string, true>> = {
  get: true,
  set: true,
  run: true,
  init: true,
  name: true,
  data: true,
  test: true,
  main: true,
  type: true,
  item: true,
  list: true,
  read: true,
  save: true,
  load: true,
};

export interface ReadAugmentationOptions {
  db: GraphDb;
  relPath: string;
  lineCount: number;
  config: CodeGraphOmpConfig;
  ledger: SessionLedger;
}

export interface GrepAugmentationOptions {
  db: GraphDb;
  pattern: string;
  config: CodeGraphOmpConfig;
}

export interface FindAugmentationOptions {
  db: GraphDb;
  input: Record<string, unknown>;
  details: unknown;
  isError: boolean;
  config: CodeGraphOmpConfig;
}

export function normalizeRepoRelativePath(cwd: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || /^[a-z]+:\/\//i.test(trimmed)) return null;
  const drivePrefix = /^[A-Za-z]:/.test(trimmed) ? trimmed.slice(0, 2) : "";
  const body = drivePrefix ? trimmed.slice(2) : trimmed;
  const stripped = drivePrefix + body.replace(/:(?:\d|raw|img|conflicts).*$/i, "");
  if (!stripped) return null;
  const abs = path.isAbsolute(stripped) ? path.resolve(stripped) : path.resolve(cwd, stripped);
  const rel = path.relative(path.resolve(cwd), abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel;
}

export function normalizeRepoPattern(cwd: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || (/^[a-z]+:\/\//i.test(trimmed) && !/^[A-Za-z]:/.test(trimmed))) return null;
  const normalizedInput = trimmed.replace(/\\/g, "/");
  if (normalizedInput === "." || normalizedInput === "./") return ".";
  if (/[*?[{]/.test(normalizedInput)) {
    const absResolved = path.isAbsolute(normalizedInput)
      ? path.relative(path.resolve(cwd), path.resolve(normalizedInput)).replace(/\\/g, "/")
      : normalizedInput.replace(/^\.\//, "");
    const clean = absResolved.replace(/\/+$/, "");
    if (!clean || clean.startsWith("..") || path.isAbsolute(clean)) return null;
    return clean;
  }
  const absRoot = path.resolve(cwd);
  const absTarget = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd, trimmed);
  if (absTarget === absRoot) return ".";
  return normalizeRepoRelativePath(cwd, trimmed);
}

export function countLinesFast(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

export function formatEdgeList(
  edges: readonly GraphEdgeRow[],
  maxItems: number,
  countOverflow = false,
): string {
  if (edges.length === 0) return "";
  const shown = edges
    .slice(0, maxItems)
    .map((c) => `${c.name}@${c.filePath}:${c.line}${c.provenance === "heuristic" ? "[dyn]" : ""}`)
    .join(", ");
  if (edges.length <= maxItems) return shown;
  const suffix = countOverflow ? `+${edges.length - maxItems} more` : "+more";
  return `${shown} (${suffix})`;
}

function capChars(text: string, maxTokens: number): string {
  const limit = Math.max(120, maxTokens * 4);
  if (text.length <= limit) return text;
  return text.slice(0, limit - 3) + "...";
}

export function formatReadAugmentation(options: ReadAugmentationOptions): string | null {
  const { db, relPath, lineCount, config, ledger } = options;
  if (!isSupportedCodeFile(relPath)) return null;
  if (lineCount < config.minReadLines) return null;

  const file = db.getFileRecord(relPath);
  if (!file || file.nodeCount === 0) return null;

  const nodes = db.getNodesInFile(relPath, 16);
  if (nodes.length === 0) return null;

  const maxChars = config.maxTokens * 4;
  const lines: string[] = [];
  let currentLength = 32 + relPath.length;

  for (const node of nodes) {
    if (!ledger.shouldDeliverSymbol(node.id, file.contentHash)) continue;

    const callers = db.getExternalCallers(node.id, relPath, config.maxCallers + 1);
    const callees = db.getExternalCallees(node.id, relPath, config.maxCallees + 1);
    if (callers.length === 0 && callees.length === 0) continue;

    const callerText = formatEdgeList(callers, config.maxCallers);
    const calleeText = formatEdgeList(callees, config.maxCallees);
    const parts: string[] = [`${node.kind} ${node.name} (L${node.startLine}-${node.endLine})`];
    if (callerText) parts.push(`callers: ${callerText}`);
    if (calleeText) parts.push(`calls: ${calleeText}`);
    const entry = `- ${parts.join(" | ")}`;

    if (lines.length > 0 && currentLength + entry.length + 1 > maxChars) break;
    ledger.recordSymbolDelivered(node.id, file.contentHash);
    lines.push(entry);
    currentLength += entry.length + 1;
  }

  if (lines.length === 0) return null;
  return capChars(`[CodeGraph structure for ${relPath}]\n${lines.join("\n")}`, config.maxTokens);
}

export function formatGrepAugmentation(options: GrepAugmentationOptions): string | null {
  const { db, pattern, config } = options;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(pattern) || pattern.length < 4) return null;
  if (Object.hasOwn(GENERIC_IDENTIFIERS, pattern.toLowerCase())) return null;

  const defs = db.getDefinitionsByName(pattern, 4);
  if (defs.length === 0 || defs.length > 3) return null;

  const lines: string[] = [`[CodeGraph symbol disambiguation for '${pattern}']`];
  for (const def of defs) {
    const callers = db.getAllCallers(def.id, config.maxCallers + 1);
    const shownCallers = formatEdgeList(callers, config.maxCallers);
    const sig = def.signature ? ` (${def.signature})` : "";
    const callerPart = shownCallers ? ` | AST callers: ${shownCallers}` : "";
    lines.push(`- def: ${def.kind} ${def.name} at ${def.filePath}:${def.startLine}${sig}${callerPart}`);
  }

  return capChars(lines.join("\n"), config.maxTokens);
}

interface ParsedFindHit {
  rel: string;
  ranges: Array<{ start: number; end: number }>;
}

function parseFindDetails(details: unknown): { hits: ParsedFindHit[]; coverage: string | undefined } {
  if (!details || typeof details !== "object") return { hits: [], coverage: undefined };
  const rec = details as Record<string, unknown>;
  const coverage = typeof rec.coverage === "string" ? rec.coverage : undefined;
  const hits: ParsedFindHit[] = [];

  if (Array.isArray(rec.hits)) {
    for (const rawHit of rec.hits) {
      if (!rawHit || typeof rawHit !== "object") continue;
      const h = rawHit as Record<string, unknown>;
      if (typeof h.rel !== "string") continue;
      const rel = h.rel.replace(/\\/g, "/");
      const ranges: Array<{ start: number; end: number }> = [];
      if (Array.isArray(h.ranges)) {
        for (const r of h.ranges) {
          if (r && typeof r === "object") {
            const rr = r as Record<string, unknown>;
            if (typeof rr.start === "number" && typeof rr.end === "number") {
              ranges.push({ start: rr.start, end: rr.end });
            }
          }
        }
      }
      hits.push({ rel, ranges });
    }
  }

  return { hits, coverage };
}

function extractTermsFromFindInput(input: Record<string, unknown>): string[] {
  const terms: string[] = [];
  if (Array.isArray(input.grep_keywords)) {
    for (const kw of input.grep_keywords) {
      if (typeof kw === "string" && kw.trim().length >= 2) terms.push(kw.trim());
    }
  }
  if (typeof input.query === "string") {
    for (const word of input.query.split(/\s+/)) {
      const cleaned = word.replace(/[^A-Za-z0-9_]/g, "");
      if (cleaned.length >= 3) terms.push(cleaned);
    }
  }
  return Array.from(new Set(terms)).slice(0, 6);
}

export function formatFindAugmentation(options: FindAugmentationOptions): string | null {
  const { db, input, details, isError, config } = options;
  const parsed = parseFindDetails(details);

  if (isError || parsed.coverage === "unavailable" || (parsed.coverage === "partial" && parsed.hits.length === 0)) {
    const terms = extractTermsFromFindInput(input);
    const fallbackNodes = db.searchFallbackSymbols(terms, 8);
    if (fallbackNodes.length === 0) return null;
    const lines = [
      "[CodeGraph fallback candidates (find judge unavailable/incomplete)]",
      ...fallbackNodes.map(
        (n) => `- ${n.kind} ${n.name} at ${n.filePath}:${n.startLine}${n.signature ? ` (${n.signature})` : ""}`,
      ),
    ];
    return capChars(lines.join("\n"), config.maxTokens);
  }

  const codeHits = parsed.hits.filter((h) => isSupportedCodeFile(h.rel));
  if (codeHits.length === 0) return null;

  const lines: string[] = [];
  const codePaths = codeHits.map((h) => h.rel);
  const betweenEdges = db.getBetweenFileEdges(codePaths, 8);
  for (const edge of betweenEdges) {
    const dyn = edge.provenance === "heuristic" ? "[dyn] " : "";
    lines.push(
      `- flow: ${edge.sourceName}@${edge.sourceFile}:${edge.sourceLine} -> ${dyn}${edge.targetName}@${edge.targetFile}:${edge.targetLine}`,
    );
  }

  // Also recover external callers of symbols inside the @judge hits (since PASSAGE_CRITERIA.no excludes callers)
  let callerEntries = 0;
  let rangeQueries = 0;
  let callerLookups = 0;
  const MAX_RANGE_QUERIES = 10;
  const MAX_CALLER_LOOKUPS = 16;
  const seenNodeIds = new Set<string>();
  for (const hit of codeHits.slice(0, 5)) {
    if (callerEntries >= 4 || rangeQueries >= MAX_RANGE_QUERIES || callerLookups >= MAX_CALLER_LOOKUPS) break;
    const ranges = hit.ranges.length > 0 ? hit.ranges.slice(0, 4) : [undefined];
    for (const range of ranges) {
      if (callerEntries >= 4 || rangeQueries >= MAX_RANGE_QUERIES || callerLookups >= MAX_CALLER_LOOKUPS) break;
      rangeQueries++;
      const nodes = range
        ? db.getNodesInRange(hit.rel, range.start, range.end, 3)
        : db.getNodesInFile(hit.rel, 3);
      for (const node of nodes) {
        if (callerEntries >= 4 || callerLookups >= MAX_CALLER_LOOKUPS) break;
        if (seenNodeIds.has(node.id)) continue;
        seenNodeIds.add(node.id);
        callerLookups++;
        const callers = db.getExternalCallers(node.id, hit.rel, Math.min(4, config.maxCallers) + 1);
        if (callers.length === 0) continue;
        const callerStr = formatEdgeList(callers, Math.min(4, config.maxCallers));
        lines.push(`- callers of ${node.name} (${hit.rel}:${node.startLine}): ${callerStr}`);
        callerEntries++;
      }
    }
  }

  if (lines.length === 0) return null;
  return capChars(`[CodeGraph relationships for find hits]\n${lines.join("\n")}`, config.maxTokens);
}
