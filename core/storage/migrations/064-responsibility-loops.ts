import type { DatabaseSync } from 'node:sqlite'
import { ensureOpenLoopsUnifiedColumns } from './040-single-track-convergence.ts'
import type { Migration } from './runner.ts'

/**
 * Responsibilities (obligations established by reading a system of record) move from their own
 * `personal_obligations` table into `open_loops`, so there is one loop ledger. They keep their own
 * facts (phase, revision, ticket, read id, obligation) in metadata and are read through the
 * `responsibility_loops` view, which has the old table's columns. Migration 040 had copied them once
 * as `pob:` loops that never updated; those stale copies are replaced.
 */
export const RESPONSIBILITY_ORIGIN = 'responsibility'
/** Responsibility loops surface only through the personal ledger (evidence visibility, snoozes, owner rules). */
export const NOT_RESPONSIBILITY_SQL = "origin_source <> 'responsibility'"

export function responsibilityLoopId(id: string): string {
  return 'resp:' + id
}

export interface ResponsibilityLoopFacts {
  id: string
  owner: string
  project: string
  capability: string
  entity: string
  type: string
  phase: string
  revision: number
  ticket: number
  /** Observation time as recorded (ISO text); ordering and the done-today window compare it as text. */
  changed: string
  readId: number
  /** Obligation JSON. */
  data: string
}

function parseObligation(data: string): unknown {
  try { return JSON.parse(data) as unknown } catch { return data }
}

/** Generic loop columns derived from a responsibility's phase and obligation. */
export function responsibilityLoopColumns(phase: string, data: string, entity: string, atMs: number) {
  const obligation = parseObligation(data)
  const fields = obligation && typeof obligation === 'object' ? obligation as { conclusion?: unknown, dueAt?: unknown } : {}
  const state = phase === 'pending_me' || phase === 'waiting_other' || phase === 'done' ? phase : 'ignored'
  const due = typeof fields.dueAt === 'number' ? fields.dueAt : typeof fields.dueAt === 'string' ? Date.parse(fields.dueAt) : Number.NaN
  return {
    state,
    direction: phase === 'waiting_other' ? 'waiting_on' : 'i_owe',
    title: typeof fields.conclusion === 'string' && fields.conclusion.trim() ? fields.conclusion : entity,
    dueAt: Number.isFinite(due) ? due : null,
    closedAt: state === 'done' || state === 'ignored' ? atMs : null,
  } as const
}

export function responsibilityMetadata(f: Omit<ResponsibilityLoopFacts, 'id' | 'owner' | 'project' | 'entity'>): string {
  return JSON.stringify({
    phase: f.phase, revision: f.revision, ticket: f.ticket, changed: f.changed, readId: f.readId,
    capability: f.capability, entityType: f.type, obligation: parseObligation(f.data),
  })
}

export function changedMs(changed: string, fallback: number): number {
  const ms = Date.parse(changed)
  return Number.isFinite(ms) ? ms : fallback
}

const VIEW_SQL = `
  CREATE VIEW IF NOT EXISTS responsibility_loops AS
  SELECT origin_id AS id, owner, project,
    json_extract(metadata_json, '$.capability') AS capability,
    entity_key AS entity,
    json_extract(metadata_json, '$.entityType') AS type,
    json_extract(metadata_json, '$.phase') AS phase,
    json_extract(metadata_json, '$.revision') AS revision,
    json_extract(metadata_json, '$.ticket') AS ticket,
    json_extract(metadata_json, '$.changed') AS changed,
    json_extract(metadata_json, '$.readId') AS read_id,
    json_extract(metadata_json, '$.obligation') AS data,
    loop_id
  FROM open_loops WHERE origin_source = 'responsibility';
  CREATE UNIQUE INDEX IF NOT EXISTS idx_open_loops_responsibility_id ON open_loops(origin_id) WHERE origin_source = 'responsibility';
  CREATE INDEX IF NOT EXISTS idx_open_loops_responsibility_scope ON open_loops(owner, project, entity_key) WHERE origin_source = 'responsibility';
`

function tableSql(db: DatabaseSync, name: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql?: string } | undefined
  return row?.sql ?? null
}

function copyResponsibilities(db: DatabaseSync, nowMs: number): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO open_loops (loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title,
      due_at, sla_due_at, entity_key, project, opened_at, updated_at, closed_at, origin_source, origin_id, metadata_json)
    VALUES (?, ?, NULL, ?, ?, ?, 'responsibility', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'responsibility', ?, ?)
  `)
  for (const row of db.prepare('SELECT * FROM personal_obligations ORDER BY id').all()) {
    const f: ResponsibilityLoopFacts = {
      id: String(row.id), owner: String(row.owner), project: String(row.project), capability: String(row.capability),
      entity: String(row.entity), type: String(row.type), phase: String(row.phase), revision: Number(row.revision),
      ticket: Number(row.ticket), changed: String(row.changed), readId: Number(row.read_id), data: String(row.data),
    }
    const at = changedMs(f.changed, nowMs)
    const c = responsibilityLoopColumns(f.phase, f.data, f.entity, at)
    insert.run(responsibilityLoopId(f.id), f.owner, 'responsibility:' + f.id, c.state, c.state, c.direction, c.title,
      c.dueAt, c.dueAt, f.entity, f.project, at, at, c.closedAt, f.id, responsibilityMetadata(f))
  }
}

/** SQLite's 12-step rebuild: same table minus the foreign keys into `personal_obligations`. */
function rebuildObligationActions(db: DatabaseSync): string[] {
  const sql = tableSql(db, 'obligation_actions')
  if (!sql || !/REFERENCES\s+personal_obligations\s*\(/iu.test(sql)) return []
  const columns = [...sql.matchAll(/(\w+)\s+TEXT[^,]*?REFERENCES\s+personal_obligations\s*\(\s*id\s*\)/giu)].map(m => m[1]!)
  const rebuilt = sql
    .replace(/\s+REFERENCES\s+personal_obligations\s*\(\s*id\s*\)/giu, '')
    .replace(/^CREATE TABLE\s+["`]?obligation_actions["`]?/iu, 'CREATE TABLE obligation_actions_064')
  const dependents = (db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name='obligation_actions'
      AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all() as Array<{ sql: string }>).map(r => r.sql)
  db.exec(rebuilt)
  db.exec('INSERT INTO obligation_actions_064 SELECT * FROM obligation_actions')
  db.exec('DROP TABLE obligation_actions')
  db.exec('ALTER TABLE obligation_actions_064 RENAME TO obligation_actions')
  for (const statement of dependents) db.exec(statement)
  return columns
}

/** What the dropped foreign keys enforced, against the responsibility loops now. */
function guardActions(db: DatabaseSync, columns: readonly string[]): void {
  for (const column of columns) {
    const missing = `NEW.${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM open_loops WHERE origin_source = 'responsibility' AND origin_id = NEW.${column})`
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS obligation_actions_${column}_insert BEFORE INSERT ON obligation_actions WHEN ${missing}
      BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END;
      CREATE TRIGGER IF NOT EXISTS obligation_actions_${column}_update BEFORE UPDATE OF ${column} ON obligation_actions WHEN ${missing}
      BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END;
      CREATE TRIGGER IF NOT EXISTS responsibility_loop_${column}_delete BEFORE DELETE ON open_loops
      WHEN OLD.origin_source = 'responsibility' AND EXISTS (SELECT 1 FROM obligation_actions WHERE ${column} = OLD.origin_id)
      BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END;
    `)
  }
}

function migrateResponsibilityLoops(db: DatabaseSync, nowMs = Date.now()): void {
  ensureOpenLoopsUnifiedColumns(db)
  db.exec(VIEW_SQL)
  if (tableSql(db, 'personal_obligations')) {
    copyResponsibilities(db, nowMs)
    if (tableSql(db, 'entity_links')) {
      db.exec("DELETE FROM entity_links WHERE loop_id IN (SELECT loop_id FROM open_loops WHERE origin_source = 'personal_obligations')")
    }
    db.exec("DELETE FROM open_loops WHERE origin_source = 'personal_obligations'")
  }
  guardActions(db, rebuildObligationActions(db))
  db.exec('DROP INDEX IF EXISTS personal_obligations_scope')
  db.exec('DROP TABLE IF EXISTS personal_obligations')
}

export const responsibilityLoopsMigration: Migration = {
  id: '064-responsibility-loops',
  dependsOn: ['063-preferences'],
  disableForeignKeys: true,
  sql: '',
  run: db => migrateResponsibilityLoops(db),
}
