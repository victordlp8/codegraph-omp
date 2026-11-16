import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { getCodeGraphDbPath } from "./activation";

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

export class GraphDb {
  readonly #db: Database;
  #closed = false;

  constructor(db: Database) {
    this.#db = db;
  }

  getSchemaVersion(): number | null {
    try {
      const row = this.#db
        .query("SELECT MAX(version) AS v FROM schema_versions")
        .get() as { v: number | null } | null;
      return row?.v ?? null;
    } catch {
      return null;
    }
  }

  isActive(): boolean {
    try {
      const row = this.#db.query("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number } | null;
      return (row?.cnt ?? 0) > 0;
    } catch {
      return false;
    }
  }

  getLatestIndexedAt(): number {
    try {
      const row = this.#db
        .query("SELECT COALESCE(MAX(indexed_at), 0) AS latest FROM files")
        .get() as { latest: number } | null;
      return row?.latest ?? 0;
    } catch {
      return 0;
    }
  }

  getAllFileMtimes(limit = 5000): Array<{ path: string; modifiedAt: number }> {
    try {
      const rows = this.#db
        .query("SELECT path, modified_at FROM files LIMIT ?")
        .all(limit) as Array<{ path: string; modified_at: number }>;
      return rows.map((r) => ({ path: r.path, modifiedAt: r.modified_at }));
    } catch {
      return [];
    }
  }

  getFileRecord(relPath: string): FileRecordRow | null {
    try {
      const row = this.#db
        .query(
          "SELECT path, content_hash, language, modified_at, indexed_at, node_count, generated FROM files WHERE path = ?",
        )
        .get(relPath) as RawFileRow | null;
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
      const rows = this.#db
        .query(
          `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
           FROM nodes
           WHERE file_path = ?
           ORDER BY start_line ASC
           LIMIT ?`,
        )
        .all(relPath, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getNodesInRange(relPath: string, startLine: number, endLine: number, limit = 16): GraphNodeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
           FROM nodes
           WHERE file_path = ? AND end_line >= ? AND start_line <= ?
           ORDER BY start_line ASC
           LIMIT ?`,
        )
        .all(relPath, startLine, endLine, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getExportedNodesInFile(relPath: string, limit = 20): GraphNodeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
           FROM nodes
           WHERE file_path = ? AND is_exported = 1
           ORDER BY start_line ASC
           LIMIT ?`,
        )
        .all(relPath, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getDefinitionsByName(symbolName: string, limit = 4): GraphNodeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, signature, is_exported
           FROM nodes
           WHERE name = ?
           ORDER BY is_exported DESC, start_line ASC
           LIMIT ?`,
        )
        .all(symbolName, limit) as RawNodeRow[];
      return rows.map(mapNode);
    } catch {
      return [];
    }
  }

  getExternalCallers(nodeId: string, ownerFilePath: string, limit = 12): GraphEdgeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT n.id AS node_id, n.name, n.kind, e.kind AS edge_kind, n.file_path,
                  COALESCE(e.line, n.start_line) AS line, e.provenance
           FROM edges e
           JOIN nodes n ON n.id = e.source
           WHERE e.target = ? AND e.kind != 'contains' AND n.file_path != ?
           ORDER BY n.file_path ASC, line ASC
           LIMIT ?`,
        )
        .all(nodeId, ownerFilePath, limit) as RawEdgeRow[];
      return rows.map(mapEdge);
    } catch {
      return [];
    }
  }

  getAllCallers(nodeId: string, limit = 12): GraphEdgeRow[] {
    try {
      const rows = this.#db
        .query(
          `SELECT n.id AS node_id, n.name, n.kind, e.kind AS edge_kind, n.file_path,
                  COALESCE(e.line, n.start_line) AS line, e.provenance
           FROM edges e
           JOIN nodes n ON n.id = e.source
           WHERE e.target = ? AND e.kind != 'contains'
           ORDER BY n.file_path ASC, line ASC
           LIMIT ?`,
        )
        .all(nodeId, limit) as RawEdgeRow[];
      return rows.map(mapEdge);
    } catch {
      return [];
    }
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
