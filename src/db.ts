import { Database, type Statement } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
export interface FileRecordRow {
  path: string;
  contentHash: string;
  language: string;
  modifiedAt: number;
  indexedAt: number;
  nodeCount: number;
  generated: boolean;
}

export interface GraphNodeRow {
  id: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  language: string;
  startLine: number;
  endLine: number;
  signature: string | null;
  isExported: boolean;
}

export interface GraphEdgeRow {
  nodeId: string;
  name: string;
  kind: string;
  edgeKind: string;
  filePath: string;
  line: number;
  provenance: string | null;
}

export interface BetweenFileEdgeRow {
  sourceName: string;
  sourceFile: string;
  sourceLine: number;
  targetName: string;
  targetFile: string;
  targetLine: number;
  edgeKind: string;
  provenance: string | null;
}

export interface ImpactDefinitionSummary {
  definition: GraphNodeRow;
  depths: Array<{ depth: number; callers: GraphEdgeRow[] }>;
  affectedFiles: string[];
  truncated: boolean;
}

interface RawFileRow {
  path: string;
  content_hash: string;
  language: string;
  modified_at: number;
  indexed_at: number;
  node_count: number;
  generated: number;
}

interface RawNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  signature: string | null;
  is_exported: number;
}

interface RawEdgeRow {
  node_id: string;
  name: string;
  kind: string;
  edge_kind: string;
  file_path: string;
  line: number;
  provenance: string | null;
}

interface RawBetweenRow {
  source_name: string;
  source_file: string;
  source_line: number;
  target_name: string;
  target_file: string;
  target_line: number;
  edge_kind: string;
  provenance: string | null;
}

function mapNode(row: RawNodeRow): GraphNodeRow {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language,
    startLine: row.start_line,
    endLine: row.end_line,
    signature: row.signature,
    isExported: row.is_exported === 1,
  };
}

function mapEdge(row: RawEdgeRow): GraphEdgeRow {
  return {
    nodeId: row.node_id,
    name: row.name,
    kind: row.kind,
    edgeKind: row.edge_kind,
    filePath: row.file_path,
    line: row.line,
    provenance: row.provenance,
  };
}

export function getCodeGraphDbPath(cwd: string): string {
  return path.join(cwd, ".codegraph", "codegraph.db");
}

export class GraphDb {
  readonly #db: Database;
  readonly #stmts = new Map<string, Statement>();
  #closed = false;

  constructor(db: Database) {
    this.#db = db;
  }

  #stmt(sql: string): Statement {
    let cached = this.#stmts.get(sql);
    if (!cached) {
      cached = this.#db.query(sql);
      this.#stmts.set(sql, cached);
    }
    return cached;
  }

  getSchemaVersion(): number | null {
    try {
      const row = this.#stmt("SELECT MAX(version) AS v FROM schema_versions").get() as { v: number | null } | null;
      return row?.v ?? null;
    } catch {
      return null;
    }
  }

  isActive(): boolean {
    try {
      const row = this.#stmt("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number } | null;
      return (row?.cnt ?? 0) > 0;
    } catch {
      return false;
    }
  }

  getLatestIndexedAt(): number {
    try {
      const row = this.#stmt("SELECT COALESCE(MAX(indexed_at), 0) AS latest FROM files").get() as {
        latest: number;
      } | null;
      return row?.latest ?? 0;
    } catch {
      return 0;
    }
  }

  getAllFileMtimes(limit = 5000): Array<{ path: string; modifiedAt: number }> {
    try {
      const rows = this.#stmt("SELECT path, modified_at FROM files LIMIT ?").all(limit) as Array<{
        path: string;
        modified_at: number;
      }>;
      return rows.map((r) => ({ path: r.path, modifiedAt: r.modified_at }));
    } catch {
      return [];
    }
  }

  getTrackedFilePaths(limit = 5000): string[] {
    try {
      const rows = this.#stmt("SELECT path FROM files LIMIT ?").all(limit) as Array<{ path: string }>;
      return rows.map((r) => r.path);
    } catch {
      return [];
    }
  }

  getFileRecord(relPath: string): FileRecordRow | null {
    try {
      const row = this.#stmt(
        "SELECT path, content_hash, language, modified_at, indexed_at, node_count, generated FROM files WHERE path = ?",
      ).get(relPath) as RawFileRow | null;
      if (!row) return null;
      return {
        path: row.path,
        contentHash: row.content_hash,
        language: row.language,
        modifiedAt: row.modified_at,
        indexedAt: row.indexed_at,
        nodeCount: row.node_count,
        generated: row.generated === 1,
      };
    } catch {
      return null;
    }
  }

  getNodesInFile(relPath: string, limit = 20): GraphNodeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
         FROM nodes
         WHERE file_path = ?
         ORDER BY start_line ASC
         LIMIT ?`,
      ).all(relPath, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getNodesInRange(relPath: string, startLine: number, endLine: number, limit = 16): GraphNodeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
         FROM nodes
         WHERE file_path = ? AND end_line >= ? AND start_line <= ?
         ORDER BY start_line ASC
         LIMIT ?`,
      ).all(relPath, startLine, endLine, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getExportedNodesInFile(relPath: string, limit = 20): GraphNodeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
         FROM nodes
         WHERE file_path = ? AND is_exported = 1
         ORDER BY start_line ASC
         LIMIT ?`,
      ).all(relPath, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getDefinitionsByName(symbolName: string, limit = 4): GraphNodeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
         FROM nodes
         WHERE name = ?
         ORDER BY is_exported DESC, start_line ASC
         LIMIT ?`,
      ).all(symbolName, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getExternalCallers(nodeId: string, ownerFilePath: string, limit = 12): GraphEdgeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT n.id AS node_id, n.name, n.kind, e.kind AS edge_kind, n.file_path,
                COALESCE(e.line, n.start_line) AS line, e.provenance
         FROM edges e
         JOIN nodes n ON n.id = e.source
         WHERE e.target = ? AND e.kind != 'contains' AND n.file_path != ?
         ORDER BY n.file_path ASC, line ASC
         LIMIT ?`,
      ).all(nodeId, ownerFilePath, limit) as RawEdgeRow[];
      return rows.map(mapEdge);
    } catch {
      return [];
    }
  }

  getAllCallers(nodeId: string, limit = 12): GraphEdgeRow[] {
    try {
      const rows = this.#stmt(
        `SELECT n.id AS node_id, n.name, n.kind, e.kind AS edge_kind, n.file_path,
                COALESCE(e.line, n.start_line) AS line, e.provenance
         FROM edges e
         JOIN nodes n ON n.id = e.source
         WHERE e.target = ? AND e.kind != 'contains'
         ORDER BY n.file_path ASC, line ASC
         LIMIT ?`,
      ).all(nodeId, limit) as RawEdgeRow[];
      return rows.map(mapEdge);
    } catch {
      return [];
    }
  }

  getImpactSummary(
    symbolName: string,
    fileFilter?: string,
    maxDepth = 3,
    maxPerHop = 40,
  ): ImpactDefinitionSummary[] {
    let defs = this.getDefinitionsByName(symbolName, 8);
    if (fileFilter) {
      const normalized = fileFilter.replace(/\\/g, "/");
      const filtered = defs.filter((d) => d.filePath.endsWith(normalized));
      if (filtered.length > 0) defs = filtered;
    }

    const summaries: ImpactDefinitionSummary[] = [];
    for (const def of defs.slice(0, 4)) {
      const visited = new Set<string>([def.id]);
      const affectedFiles = new Set<string>();
      const depths: Array<{ depth: number; callers: GraphEdgeRow[] }> = [];
      let frontier: string[] = [def.id];
      let truncated = false;

      for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
        const levelCallers: GraphEdgeRow[] = [];
        const nextFrontier: string[] = [];

        for (const targetId of frontier) {
          const incoming = this.getAllCallers(targetId, maxPerHop + 1);
          if (incoming.length > maxPerHop) truncated = true;
          for (const edge of incoming.slice(0, maxPerHop)) {
            if (visited.has(edge.nodeId)) continue;
            visited.add(edge.nodeId);
            affectedFiles.add(edge.filePath);
            levelCallers.push(edge);
            nextFrontier.push(edge.nodeId);
            if (levelCallers.length >= maxPerHop) {
              truncated = true;
              break;
            }
          }
          if (levelCallers.length >= maxPerHop) break;
        }

        if (levelCallers.length > 0) {
          depths.push({ depth, callers: levelCallers });
        }
        frontier = nextFrontier;
      }

      summaries.push({
        definition: def,
        depths,
        affectedFiles: Array.from(affectedFiles).sort(),
        truncated,
      });
    }

    return summaries;
  }

  getExternalCallees(nodeId: string, ownerFilePath: string, limit = 10): GraphEdgeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT n.id AS node_id, n.name, n.kind, e.kind AS edge_kind, n.file_path,
                  COALESCE(e.line, n.start_line) AS line, e.provenance
           FROM edges e
           JOIN nodes n ON n.id = e.target
           WHERE e.source = ? AND e.kind != 'contains' AND n.file_path != ?
           ORDER BY n.file_path ASC, line ASC
           LIMIT ?`,
        )
        .all(nodeId, ownerFilePath, limit) as RawEdgeRow[];
      return rows.map(mapEdge);
    } catch {
      return [];
    }
  }

  getBetweenFileEdges(filePaths: readonly string[], limit = 12): BetweenFileEdgeRow[] {
    const unique = Array.from(new Set(filePaths)).slice(0, 24);
    if (unique.length < 2) return [];
    const placeholders = unique.map(() => "?").join(", ");
    try {
      const rows = this.#db
        .query(
          `SELECT s.name AS source_name, s.file_path AS source_file, COALESCE(e.line, s.start_line) AS source_line,
                  t.name AS target_name, t.file_path AS target_file, t.start_line AS target_line,
                  e.kind AS edge_kind, e.provenance
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE e.kind != 'contains'
             AND s.file_path != t.file_path
             AND s.file_path IN (${placeholders})
             AND t.file_path IN (${placeholders})
           ORDER BY s.file_path ASC, source_line ASC
           LIMIT ?`,
        )
        .all(...unique, ...unique, limit) as RawBetweenRow[];
      return rows.map((r) => ({
        sourceName: r.source_name,
        sourceFile: r.source_file,
        sourceLine: r.source_line,
        targetName: r.target_name,
        targetFile: r.target_file,
        targetLine: r.target_line,
        edgeKind: r.edge_kind,
        provenance: r.provenance,
      }));
    } catch {
      return [];
    }
  }

  searchFallbackSymbols(terms: readonly string[], limit = 8): GraphNodeRow[] {
    const cleanTerms = terms
      .map((t) => t.toLowerCase().replace(/[^a-z0-9_]/g, ""))
      .filter((t) => t.length >= 2)
      .slice(0, 6);
    if (cleanTerms.length === 0) return [];

    try {
      const vocabPlaceholders = cleanTerms.map(() => "?").join(", ");
      const vocabRows = this.#db
        .query(
          `SELECT name FROM name_segment_vocab
           WHERE segment IN (${vocabPlaceholders})
           GROUP BY name
           ORDER BY COUNT(*) DESC
           LIMIT ?`,
        )
        .all(...cleanTerms, limit) as Array<{ name: string }>;

      if (vocabRows.length > 0) {
        const names = vocabRows.map((v) => v.name);
        const namePlaceholders = names.map(() => "?").join(", ");
        const nodeRows = this.#db
          .query(
            `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
             FROM nodes
             WHERE name IN (${namePlaceholders})
             ORDER BY is_exported DESC, start_line ASC
             LIMIT ?`,
          )
          .all(...names, limit) as RawNodeRow[];
        if (nodeRows.length > 0) return nodeRows.map(mapNode);
      }

      const ftsQuery = cleanTerms.map((t) => `"${t}"*`).join(" OR ");
      const ftsRows = this.#db
        .query(
          `SELECT n.id, n.kind, n.name, n.qualified_name, n.file_path, n.language, n.start_line, n.end_line, n.signature, n.is_exported
           FROM nodes_fts f
           JOIN nodes n ON n.rowid = f.rowid
           WHERE nodes_fts MATCH ?
           LIMIT ?`,
        )
        .all(ftsQuery, limit) as RawNodeRow[];
      return ftsRows.map(mapNode);
    } catch {
      return [];
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stmts.clear();
    this.#db.close();
  }
}

export function openGraphDb(cwd: string): GraphDb | null {
  const dbPath = getCodeGraphDbPath(cwd);
  if (!existsSync(dbPath)) return null;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    const wrapper = new GraphDb(db);
    const version = wrapper.getSchemaVersion();
    if (version === null) {
      wrapper.close();
      return null;
    }
    return wrapper;
  } catch {
    db?.close();
    return null;
  }
}

interface CachedDbEntry {
  db: GraphDb;
  stamp: string;
  active: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function readDbStamp(dbPath: string): string {
  try {
    const main = statSync(dbPath);
    let walPart = "";
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      try {
        const wal = statSync(walPath);
        walPart = `|${wal.mtimeMs}:${wal.size}`;
      } catch {
        walPart = "|wal-err";
      }
    }
    return `${main.mtimeMs}:${main.size}${walPart}`;
  } catch {
    return "";
  }
}

/**
 * Session-scoped SQLite handle cache that reopens only when .codegraph/codegraph.db
 * (or its WAL companion) changes on disk or is explicitly invalidated.
 */
export class GraphDbStore {
  readonly #entries = new Map<string, CachedDbEntry>();
  readonly #idleReleaseMs: number;

  constructor(idleReleaseMs = 500) {
    this.#idleReleaseMs = idleReleaseMs;
  }

  #closeEntry(entry: CachedDbEntry): void {
    clearTimeout(entry.idleTimer);
    entry.db.close();
  }

  #refreshTimer(root: string, entry: CachedDbEntry): void {
    clearTimeout(entry.idleTimer);
    if (this.#idleReleaseMs <= 0) return;
    const timer = setTimeout(() => {
      const cur = this.#entries.get(root);
      if (cur === entry) {
        this.#closeEntry(cur);
        this.#entries.delete(root);
      }
    }, this.#idleReleaseMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  get(cwd: string): { db: GraphDb; active: boolean } | null {
    const root = path.resolve(cwd);
    const dbPath = getCodeGraphDbPath(root);
    const stamp = readDbStamp(dbPath);
    if (!stamp) {
      this.invalidate(root);
      return null;
    }

    const cached = this.#entries.get(root);
    if (cached && cached.stamp === stamp) {
      this.#refreshTimer(root, cached);
      return { db: cached.db, active: cached.active };
    }

    if (cached) {
      this.#closeEntry(cached);
      this.#entries.delete(root);
    }

    const db = openGraphDb(root);
    if (!db) return null;
    const active = db.isActive();
    // Capture stamp after opening/querying so initial WAL creation does not look like an external write
    const settledStamp = readDbStamp(dbPath) || stamp;
    const entry: CachedDbEntry = { db, stamp: settledStamp, active };
    this.#refreshTimer(root, entry);
    this.#entries.set(root, entry);
    return { db, active };
  }

  withActive<T>(cwd: string, fn: (db: GraphDb) => T): T | null {
    const entry = this.get(cwd);
    if (!entry || !entry.active) return null;
    return fn(entry.db);
  }

  hasActiveNodes(cwd: string): boolean {
    return this.get(cwd)?.active ?? false;
  }

  invalidate(cwd: string): void {
    const root = path.resolve(cwd);
    const cached = this.#entries.get(root);
    if (cached) {
      this.#closeEntry(cached);
      this.#entries.delete(root);
    }
  }

  closeAll(): void {
    for (const cached of this.#entries.values()) {
      this.#closeEntry(cached);
    }
    this.#entries.clear();
  }
}

export function createGraphDbStore(): GraphDbStore {
  return new GraphDbStore();
}
