import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureCodeIntelSchema } from './migrations/041-vectorless-and-code-intel.ts'

export type CodeSymbolSource = 'wasm_ast' | 'fallback_ast' | 'ast' | 'scip'
export type CodeEdgeRelation = 'IMPORTS' | 'CALLS' | 'REFERENCES' | 'DEFINES' | 'IMPLEMENTS' | 'FILE_CHANGES_WITH'
export type CodeEdgeOrigin = 'wasm_ast' | 'fallback_ast' | 'ast' | 'git_cochange' | 'scip' | 'sourcegraph'

export interface CodeFileMetadata {
  workspaceRoot: string
  relPath: string
  language: string
  mtimeMs: number
  sizeBytes: number
  contentSha256: string
  lineCount: number
  indexedAt: number
}

export interface CodeFileRecord extends CodeFileMetadata {
  content: string
}

export interface CodeSymbolRecord {
  symbolId: string
  workspaceRoot: string
  relPath: string
  name: string
  qualifiedName: string
  kind: string
  language: string
  startLine: number
  endLine: number
  startCol: number
  endCol: number
  signature: string
  exported: boolean
  source: CodeSymbolSource
}

export interface CodeEdgeRecord {
  edgeId: string
  workspaceRoot: string
  sourceKind: 'file' | 'symbol'
  sourceId: string
  sourceFile: string
  targetKind: 'file' | 'symbol'
  targetId: string
  targetFile: string | null
  relation: CodeEdgeRelation
  weight: number
  line: number | null
  col: number | null
  origin: CodeEdgeOrigin
  metadata: Record<string, unknown>
}

export interface CodeIntelStats {
  workspaceRoot: string
  fileCount: number
  symbolCount: number
  edgeCount: number
  lastIndexedAt: number | null
}

function normalizeRoot(workspaceRoot: string): string {
  const resolved = resolve(workspaceRoot)
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }
  return resolved
}

function mapSymbolRow(r: Record<string, unknown>): CodeSymbolRecord {
  return {
    symbolId: String(r.symbol_id),
    workspaceRoot: String(r.workspace_root),
    relPath: String(r.rel_path),
    name: String(r.name),
    qualifiedName: String(r.qualified_name),
    kind: String(r.kind),
    language: String(r.language),
    startLine: Number(r.start_line),
    endLine: Number(r.end_line),
    startCol: Number(r.start_col ?? 0),
    endCol: Number(r.end_col ?? 0),
    signature: String(r.signature ?? ''),
    exported: Number(r.exported ?? 0) === 1,
    source: String(r.source) as CodeSymbolSource,
  }
}

function mapEdgeRow(r: Record<string, unknown>): CodeEdgeRecord {
  let metadata: Record<string, unknown> = {}
  try {
    metadata = JSON.parse(String(r.metadata_json ?? '{}')) as Record<string, unknown>
  } catch {
    metadata = {}
  }
  return {
    edgeId: String(r.edge_id),
    workspaceRoot: String(r.workspace_root),
    sourceKind: String(r.source_kind) as 'file' | 'symbol',
    sourceId: String(r.source_id),
    sourceFile: String(r.source_file),
    targetKind: String(r.target_kind) as 'file' | 'symbol',
    targetId: String(r.target_id),
    targetFile: r.target_file == null ? null : String(r.target_file),
    relation: String(r.relation) as CodeEdgeRelation,
    weight: Number(r.weight ?? 1.0),
    line: r.line == null ? null : Number(r.line),
    col: r.col == null ? null : Number(r.col),
    origin: String(r.origin) as CodeEdgeOrigin,
    metadata,
  }
}

/**
 * SQLite persistence port for vectorless code intelligence:
 * - FTS5 trigram file index (`code_files`, `code_files_fts`)
 * - AST / SCIP symbol table (`code_symbols`)
 * - Call, import, reference, SCIP, and Git co-change graph (`code_edges`)
 */
export class CodeIntelStore {
  private readonly db: DatabaseSync
  private readonly ownsDb: boolean

  constructor(dbOrPath: DatabaseSync | string = ':memory:') {
    if (typeof dbOrPath === 'string') {
      if (dbOrPath !== ':memory:') {
        mkdirSync(dirname(dbOrPath), { recursive: true, mode: 0o700 })
      }
      this.db = new DatabaseSync(dbOrPath)
      this.ownsDb = true
      if (dbOrPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;')
      }
    } else {
      this.db = dbOrPath
      this.ownsDb = false
    }
    ensureCodeIntelSchema(this.db)
  }

  private withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT code_intel_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE code_intel_tx' : 'COMMIT')
      return res
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO code_intel_tx; RELEASE code_intel_tx' : 'ROLLBACK')
      throw error
    }
  }

  listFileMetadata(workspaceRoot: string): CodeFileMetadata[] {
    const ws = normalizeRoot(workspaceRoot)
    const rows = this.db.prepare(`
      SELECT workspace_root, rel_path, language, mtime_ms, size_bytes, content_sha256, line_count, indexed_at
      FROM code_files
      WHERE workspace_root = ?
      ORDER BY rel_path ASC
    `).all(ws) as Array<Record<string, unknown>>
    return rows.map(r => ({
      workspaceRoot: String(r.workspace_root),
      relPath: String(r.rel_path),
      language: String(r.language),
      mtimeMs: Number(r.mtime_ms),
      sizeBytes: Number(r.size_bytes),
      contentSha256: String(r.content_sha256),
      lineCount: Number(r.line_count ?? 0),
      indexedAt: Number(r.indexed_at),
    }))
  }

  getFile(workspaceRoot: string, relPath: string): CodeFileRecord | null {
    const ws = normalizeRoot(workspaceRoot)
    const r = this.db.prepare(`
      SELECT * FROM code_files WHERE workspace_root = ? AND rel_path = ?
    `).get(ws, relPath) as Record<string, unknown> | undefined
    if (!r) return null
    return {
      workspaceRoot: String(r.workspace_root),
      relPath: String(r.rel_path),
      language: String(r.language),
      mtimeMs: Number(r.mtime_ms),
      sizeBytes: Number(r.size_bytes),
      contentSha256: String(r.content_sha256),
      lineCount: Number(r.line_count ?? 0),
      content: String(r.content ?? ''),
      indexedAt: Number(r.indexed_at),
    }
  }

  listFiles(workspaceRoot: string): CodeFileRecord[] {
    const ws = normalizeRoot(workspaceRoot)
    const rows = this.db.prepare(`
      SELECT * FROM code_files WHERE workspace_root = ? ORDER BY rel_path ASC
    `).all(ws) as Array<Record<string, unknown>>
    return rows.map(r => ({
      workspaceRoot: String(r.workspace_root),
      relPath: String(r.rel_path),
      language: String(r.language),
      mtimeMs: Number(r.mtime_ms),
      sizeBytes: Number(r.size_bytes),
      contentSha256: String(r.content_sha256),
      lineCount: Number(r.line_count ?? 0),
      content: String(r.content ?? ''),
      indexedAt: Number(r.indexed_at),
    }))
  }

  updateFileStat(workspaceRoot: string, relPath: string, mtimeMs: number, sizeBytes: number, indexedAt: number): void {
    const ws = normalizeRoot(workspaceRoot)
    this.db.prepare(`
      UPDATE code_files
      SET mtime_ms = ?, size_bytes = ?, indexed_at = ?
      WHERE workspace_root = ? AND rel_path = ?
    `).run(mtimeMs, sizeBytes, indexedAt, ws, relPath)
  }

  upsertFileAndFts(file: CodeFileRecord): void {
    const ws = normalizeRoot(file.workspaceRoot)
    this.withTx(() => {
      this.db.prepare(`
        INSERT INTO code_files (
          workspace_root, rel_path, language, mtime_ms, size_bytes,
          content_sha256, line_count, content, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_root, rel_path) DO UPDATE SET
          language = excluded.language,
          mtime_ms = excluded.mtime_ms,
          size_bytes = excluded.size_bytes,
          content_sha256 = excluded.content_sha256,
          line_count = excluded.line_count,
          content = excluded.content,
          indexed_at = excluded.indexed_at
      `).run(
        ws,
        file.relPath,
        file.language,
        file.mtimeMs,
        file.sizeBytes,
        file.contentSha256,
        file.lineCount,
        file.content,
        file.indexedAt,
      )
      this.db.prepare('DELETE FROM code_files_fts WHERE workspace_root = ? AND rel_path = ?').run(ws, file.relPath)
      this.db.prepare('INSERT INTO code_files_fts (workspace_root, rel_path, content) VALUES (?, ?, ?)').run(
        ws,
        file.relPath,
        file.content,
      )
    })
  }

  deleteFile(workspaceRoot: string, relPath: string): boolean {
    const ws = normalizeRoot(workspaceRoot)
    return this.withTx(() => {
      this.db.prepare('DELETE FROM code_files_fts WHERE workspace_root = ? AND rel_path = ?').run(ws, relPath)
      this.db.prepare('DELETE FROM code_symbols WHERE workspace_root = ? AND rel_path = ?').run(ws, relPath)
      this.db.prepare('DELETE FROM code_edges WHERE workspace_root = ? AND (source_file = ? OR target_file = ?)').run(ws, relPath, relPath)
      const res = this.db.prepare('DELETE FROM code_files WHERE workspace_root = ? AND rel_path = ?').run(ws, relPath)
      return Number(res.changes ?? 0) > 0
    })
  }

  searchFtsTrigram(
    workspaceRoot: string,
    query: string,
    opts: { pathPrefix?: string; limit?: number } = {},
  ): { engine: 'fts5_trigram' | 'sql_instr'; files: CodeFileRecord[] } {
    const ws = normalizeRoot(workspaceRoot)
    const trimmed = query.trim()
    if (!trimmed) return { engine: 'fts5_trigram', files: [] }
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const prefixClean = opts.pathPrefix?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

    const mapFiles = (rows: Array<Record<string, unknown>>): CodeFileRecord[] =>
      rows
        .map(r => ({
          workspaceRoot: String(r.workspace_root),
          relPath: String(r.rel_path),
          language: String(r.language),
          mtimeMs: Number(r.mtime_ms),
          sizeBytes: Number(r.size_bytes),
          contentSha256: String(r.content_sha256),
          lineCount: Number(r.line_count ?? 0),
          content: String(r.content ?? ''),
          indexedAt: Number(r.indexed_at),
        }))
        .filter(f => !prefixClean || f.relPath === prefixClean || f.relPath.startsWith(`${prefixClean}/`))

    if ([...trimmed].length >= 3) {
      const ftsExpr = `"${trimmed.replace(/"/g, '""')}"`
      try {
        const rows = this.db.prepare(`
          SELECT f.*
          FROM code_files_fts
          JOIN code_files f
            ON f.workspace_root = code_files_fts.workspace_root
           AND f.rel_path = code_files_fts.rel_path
          WHERE code_files_fts.workspace_root = ?
            AND code_files_fts MATCH ?
          ORDER BY bm25(code_files_fts) ASC, f.rel_path ASC
          LIMIT ?
        `).all(ws, ftsExpr, limit) as Array<Record<string, unknown>>
        return { engine: 'fts5_trigram', files: mapFiles(rows) }
      } catch {
        // Fallback cleanly to SQL substring scan when trigram phrase contains FTS syntax edge-cases
      }
    }

    const rows = this.db.prepare(`
      SELECT * FROM code_files
      WHERE workspace_root = ?
        AND instr(lower(content), lower(?)) > 0
      ORDER BY rel_path ASC
      LIMIT ?
    `).all(ws, trimmed, limit) as Array<Record<string, unknown>>
    return { engine: 'sql_instr', files: mapFiles(rows) }
  }

  replaceFileSymbolsAndEdges(
    workspaceRoot: string,
    relPath: string,
    symbols: readonly CodeSymbolRecord[],
    edges: readonly CodeEdgeRecord[],
    opts: { preserveOrigins?: readonly CodeEdgeOrigin[] } = {},
  ): void {
    const ws = normalizeRoot(workspaceRoot)
    const preserve = opts.preserveOrigins ?? ['git_cochange', 'scip', 'sourcegraph']
    this.withTx(() => {
      this.db.prepare("DELETE FROM code_symbols WHERE workspace_root = ? AND rel_path = ? AND source != 'scip'").run(ws, relPath)
      if (preserve.length > 0) {
        const ph = preserve.map(() => '?').join(', ')
        this.db.prepare(`
          DELETE FROM code_edges
          WHERE workspace_root = ? AND source_file = ? AND origin NOT IN (${ph})
        `).run(ws, relPath, ...preserve)
      } else {
        this.db.prepare('DELETE FROM code_edges WHERE workspace_root = ? AND source_file = ?').run(ws, relPath)
      }

      const insSym = this.db.prepare(`
        INSERT OR REPLACE INTO code_symbols (
          symbol_id, workspace_root, rel_path, name, qualified_name, kind, language,
          start_line, end_line, start_col, end_col, signature, exported, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const s of symbols) {
        insSym.run(
          s.symbolId,
          ws,
          s.relPath,
          s.name,
          s.qualifiedName,
          s.kind,
          s.language,
          s.startLine,
          s.endLine,
          s.startCol,
          s.endCol,
          s.signature,
          s.exported ? 1 : 0,
          s.source,
        )
      }

      const insEdge = this.db.prepare(`
        INSERT OR REPLACE INTO code_edges (
          edge_id, workspace_root, source_kind, source_id, source_file,
          target_kind, target_id, target_file, relation, weight, line, col, origin, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const e of edges) {
        insEdge.run(
          e.edgeId,
          ws,
          e.sourceKind,
          e.sourceId,
          e.sourceFile,
          e.targetKind,
          e.targetId,
          e.targetFile,
          e.relation,
          e.weight,
          e.line,
          e.col,
          e.origin,
          JSON.stringify(e.metadata ?? {}),
        )
      }
    })
  }

  upsertScipSymbolsAndEdges(
    workspaceRoot: string,
    symbols: readonly CodeSymbolRecord[],
    edges: readonly CodeEdgeRecord[],
  ): void {
    const ws = normalizeRoot(workspaceRoot)
    this.withTx(() => {
      this.db.prepare("DELETE FROM code_symbols WHERE workspace_root = ? AND source = 'scip'").run(ws)
      this.db.prepare("DELETE FROM code_edges WHERE workspace_root = ? AND origin = 'scip'").run(ws)

      const insSym = this.db.prepare(`
        INSERT OR REPLACE INTO code_symbols (
          symbol_id, workspace_root, rel_path, name, qualified_name, kind, language,
          start_line, end_line, start_col, end_col, signature, exported, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const s of symbols) {
        insSym.run(
          s.symbolId, ws, s.relPath, s.name, s.qualifiedName, s.kind, s.language,
          s.startLine, s.endLine, s.startCol, s.endCol, s.signature, s.exported ? 1 : 0, 'scip',
        )
      }

      const insEdge = this.db.prepare(`
        INSERT OR REPLACE INTO code_edges (
          edge_id, workspace_root, source_kind, source_id, source_file,
          target_kind, target_id, target_file, relation, weight, line, col, origin, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const e of edges) {
        insEdge.run(
          e.edgeId, ws, e.sourceKind, e.sourceId, e.sourceFile,
          e.targetKind, e.targetId, e.targetFile, e.relation, e.weight,
          e.line, e.col, 'scip', JSON.stringify(e.metadata ?? {}),
        )
      }
    })
  }

  replaceEdgesByOrigin(
    workspaceRoot: string,
    origin: CodeEdgeOrigin,
    edges: readonly CodeEdgeRecord[],
  ): void {
    const ws = normalizeRoot(workspaceRoot)
    this.withTx(() => {
      this.db.prepare('DELETE FROM code_edges WHERE workspace_root = ? AND origin = ?').run(ws, origin)
      const insEdge = this.db.prepare(`
        INSERT OR REPLACE INTO code_edges (
          edge_id, workspace_root, source_kind, source_id, source_file,
          target_kind, target_id, target_file, relation, weight, line, col, origin, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const e of edges) {
        insEdge.run(
          e.edgeId, ws, e.sourceKind, e.sourceId, e.sourceFile,
          e.targetKind, e.targetId, e.targetFile, e.relation, e.weight,
          e.line, e.col, origin, JSON.stringify(e.metadata ?? {}),
        )
      }
    })
  }

  findDefinitions(
    workspaceRoot: string,
    symbolName: string,
    opts: { relPath?: string; limit?: number } = {},
  ): CodeSymbolRecord[] {
    const ws = normalizeRoot(workspaceRoot)
    const clean = symbolName.trim()
    if (!clean) return []
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 40)))
    const rows = this.db.prepare(`
      SELECT * FROM code_symbols
      WHERE workspace_root = ?
        AND (name = ? OR qualified_name = ? OR qualified_name LIKE ?)
        AND (? IS NULL OR rel_path = ?)
      ORDER BY
        CASE WHEN source = 'scip' THEN 0 WHEN source = 'wasm_ast' THEN 1 ELSE 2 END,
        CASE WHEN qualified_name = ? THEN 0 WHEN name = ? THEN 1 ELSE 2 END,
        exported DESC,
        rel_path ASC,
        start_line ASC
      LIMIT ?
    `).all(
      ws,
      clean,
      clean,
      `%${clean}%`,
      opts.relPath ?? null,
      opts.relPath ?? null,
      clean,
      clean,
      limit,
    ) as Array<Record<string, unknown>>
    return rows.map(mapSymbolRow)
  }

  listSymbols(
    workspaceRoot: string,
    opts: { relPath?: string; limit?: number } = {},
  ): CodeSymbolRecord[] {
    const ws = normalizeRoot(workspaceRoot)
    const limit = Math.max(1, Math.min(5000, Math.floor(opts.limit ?? 1000)))
    const rows = this.db.prepare(`
      SELECT * FROM code_symbols
      WHERE workspace_root = ?
        AND (? IS NULL OR rel_path = ?)
      ORDER BY rel_path ASC, start_line ASC
      LIMIT ?
    `).all(ws, opts.relPath ?? null, opts.relPath ?? null, limit) as Array<Record<string, unknown>>
    return rows.map(mapSymbolRow)
  }

  findReferences(
    workspaceRoot: string,
    symbolName: string,
    opts: { limit?: number } = {},
  ): CodeEdgeRecord[] {
    const ws = normalizeRoot(workspaceRoot)
    const clean = symbolName.trim()
    if (!clean) return []
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)))
    const rows = this.db.prepare(`
      SELECT * FROM code_edges
      WHERE workspace_root = ?
        AND relation IN ('CALLS', 'REFERENCES', 'IMPORTS', 'IMPLEMENTS')
        AND (target_id = ? OR target_id LIKE ?)
      ORDER BY
        CASE WHEN origin = 'scip' THEN 0 WHEN origin = 'wasm_ast' THEN 1 ELSE 2 END,
        source_file ASC,
        COALESCE(line, 0) ASC
      LIMIT ?
    `).all(ws, clean, `%#${clean}`, limit) as Array<Record<string, unknown>>
    return rows.map(mapEdgeRow)
  }

  listEdges(
    workspaceRoot: string,
    opts: { sourceFile?: string; targetFile?: string; relation?: CodeEdgeRelation; origin?: CodeEdgeOrigin; limit?: number } = {},
  ): CodeEdgeRecord[] {
    const ws = normalizeRoot(workspaceRoot)
    const limit = Math.max(1, Math.min(5000, Math.floor(opts.limit ?? 2000)))
    const rows = this.db.prepare(`
      SELECT * FROM code_edges
      WHERE workspace_root = ?
        AND (? IS NULL OR source_file = ?)
        AND (? IS NULL OR target_file = ?)
        AND (? IS NULL OR relation = ?)
        AND (? IS NULL OR origin = ?)
      ORDER BY weight DESC, source_file ASC, COALESCE(line, 0) ASC
      LIMIT ?
    `).all(
      ws,
      opts.sourceFile ?? null,
      opts.sourceFile ?? null,
      opts.targetFile ?? null,
      opts.targetFile ?? null,
      opts.relation ?? null,
      opts.relation ?? null,
      opts.origin ?? null,
      opts.origin ?? null,
      limit,
    ) as Array<Record<string, unknown>>
    return rows.map(mapEdgeRow)
  }

  setMeta(workspaceRoot: string, key: string, value: string, nowMs = Date.now()): void {
    const ws = normalizeRoot(workspaceRoot)
    this.db.prepare(`
      INSERT INTO code_index_meta (workspace_root, meta_key, meta_value, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_root, meta_key) DO UPDATE SET
        meta_value = excluded.meta_value,
        updated_at = excluded.updated_at
    `).run(ws, key, value, Math.trunc(nowMs))
  }

  getMeta(workspaceRoot: string, key: string): string | null {
    const ws = normalizeRoot(workspaceRoot)
    const r = this.db.prepare(`
      SELECT meta_value FROM code_index_meta WHERE workspace_root = ? AND meta_key = ?
    `).get(ws, key) as { meta_value?: string } | undefined
    return r?.meta_value ?? null
  }

  getStats(workspaceRoot: string): CodeIntelStats {
    const ws = normalizeRoot(workspaceRoot)
    const f = this.db.prepare('SELECT COUNT(*) AS n, MAX(indexed_at) AS last FROM code_files WHERE workspace_root = ?').get(ws) as { n?: number; last?: number | null }
    const s = this.db.prepare('SELECT COUNT(*) AS n FROM code_symbols WHERE workspace_root = ?').get(ws) as { n?: number }
    const e = this.db.prepare('SELECT COUNT(*) AS n FROM code_edges WHERE workspace_root = ?').get(ws) as { n?: number }
    return {
      workspaceRoot: ws,
      fileCount: Number(f?.n ?? 0),
      symbolCount: Number(s?.n ?? 0),
      edgeCount: Number(e?.n ?? 0),
      lastIndexedAt: f?.last == null ? null : Number(f.last),
    }
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close()
    }
  }
}

export function createCodeIntelStore(dbOrPath: DatabaseSync | string = ':memory:'): CodeIntelStore {
  return new CodeIntelStore(dbOrPath)
}
