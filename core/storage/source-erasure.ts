import type { DatabaseSync } from 'node:sqlite'

export interface ErasureReport {
  events: number
  derivedRows: number
  episodes: number
  situations: number
  loops: number
}

export interface SourceErasureDeps {
  owner: string
  loops?: { eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number }
}

const BATCH = 400

/**
 * Forgets everything a connector contributed: events no other connector also received, every row
 * that references them by foreign key (found from the schema, so new derived tables are covered),
 * perception episodes built from them, situations left with no evidence, and loops they opened.
 * Events another connected source also delivered stay, since that source still vouches for them.
 */
export function eraseSourceEvents(db: DatabaseSync, connector: string, deps: SourceErasureDeps): ErasureReport {
  const report: ErasureReport = { events: 0, derivedRows: 0, episodes: 0, situations: 0, loops: 0 }
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT source_erasure' : 'BEGIN IMMEDIATE')
  try {
    const ids = (db.prepare(`SELECT DISTINCT event FROM message_receipts WHERE connector=?
        AND event NOT IN (SELECT event FROM message_receipts WHERE connector<>?)`).all(connector, connector) as Array<{ event: string }>)
      .map(r => r.event)
    db.prepare('DELETE FROM message_receipts WHERE connector=?').run(connector)
    for (const table of ['pending_inbound_projections']) {
      if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE source=?`).run(connector)
    }
    for (const table of ['cursors', 'gaps', 'account_checkpoints', 'account_labels']) {
      if (hasTable(db, table)) report.derivedRows += Number(db.prepare(`DELETE FROM ${table} WHERE connector=?`).run(connector).changes ?? 0)
    }

    const touchedStreams = new Set<string>()
    const referencing = eventReferences(db)
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH)
      const marks = chunk.map(() => '?').join(',')
      for (const { table, column } of referencing) {
        report.derivedRows += Number(db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${marks})`).run(...chunk).changes ?? 0)
      }
      if (hasTable(db, 'situation_episodes')) {
        const episodes = db.prepare(`SELECT DISTINCT e.episode_id FROM situation_episodes e, json_each(e.event_refs_json) r
            WHERE e.owner=? AND r.value IN (${marks})`).all(deps.owner, ...chunk) as Array<{ episode_id: string }>
        const drop = db.prepare('DELETE FROM situation_episodes WHERE episode_id=?')
        for (const ep of episodes) report.episodes += Number(drop.run(ep.episode_id).changes ?? 0)
      }
      report.loops += deps.loops?.eraseBySourceRefs(deps.owner, chunk) ?? 0
      for (const row of db.prepare(`SELECT DISTINCT stream FROM events WHERE id IN (${marks})`).all(...chunk) as Array<{ stream: string }>) touchedStreams.add(row.stream)
      report.events += Number(db.prepare(`DELETE FROM events WHERE id IN (${marks})`).run(...chunk).changes ?? 0)
    }
    report.derivedRows += eraseOrphanedBehaviourSignals(db, deps.owner, touchedStreams)
    report.situations = pruneEmptySituations(db, deps.owner)
    db.exec(nested ? 'RELEASE source_erasure' : 'COMMIT')
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO source_erasure; RELEASE source_erasure' : 'ROLLBACK')
    throw error
  }
  return report
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name))
}

/** Every (table, column) with a foreign key to events(id). */
function eventReferences(db: DatabaseSync): Array<{ table: string, column: string }> {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'`)
    .all() as Array<{ name: string }>).map(r => r.name)
  const out: Array<{ table: string, column: string }> = []
  for (const table of tables) {
    for (const fk of db.prepare(`SELECT "table" AS target, "from" AS column FROM pragma_foreign_key_list(?)`).all(table) as Array<{ target: string, column: string }>) {
      if (fk.target === 'events' && /^\w+$/u.test(table) && /^\w+$/u.test(fk.column)) out.push({ table, column: fk.column })
    }
  }
  return out
}

/** Situations with no remaining episode or artifact lose their edges, anchors and aliases too. */
function pruneEmptySituations(db: DatabaseSync, owner: string): number {
  if (!hasTable(db, 'situations')) return 0
  const empty = db.prepare(`SELECT situation_id FROM situations s WHERE owner=? AND lifecycle<>'collapsed'
      AND NOT EXISTS (SELECT 1 FROM situation_episodes e WHERE e.situation_id=s.situation_id)
      AND NOT EXISTS (SELECT 1 FROM artifacts_index a WHERE a.situation_id=s.situation_id)`).all(owner) as Array<{ situation_id: string }>
  for (const { situation_id: id } of empty) {
    const node = `sit:${id}`
    db.prepare('DELETE FROM situation_edges WHERE owner=? AND (src_node=? OR dst_node=?)').run(owner, node, node)
    if (hasTable(db, 'clue_anchors')) db.prepare('DELETE FROM clue_anchors WHERE owner=? AND node=?').run(owner, node)
    if (hasTable(db, 'situation_aliases')) db.prepare('DELETE FROM situation_aliases WHERE owner=? AND (situation_id=? OR alias_id=?)').run(owner, id, id)
    db.prepare('DELETE FROM situations WHERE situation_id=?').run(id)
  }
  return empty.length
}

/** Behaviour signals about conversations that only the erased source supplied go too (preferences derive from them). */
function eraseOrphanedBehaviourSignals(db: DatabaseSync, owner: string, streams: ReadonlySet<string>): number {
  if (streams.size === 0 || !hasTable(db, 'learning_signals')) return 0
  const orphaned = [...streams].filter(stream => !db.prepare('SELECT 1 FROM events WHERE stream=? LIMIT 1').get(stream))
  let erased = 0
  for (let i = 0; i < orphaned.length; i += BATCH) {
    const chunk = orphaned.slice(i, i + BATCH)
    erased += Number(db.prepare(`DELETE FROM learning_signals WHERE owner=? AND scope_key IN (${chunk.map(() => '?').join(',')})`).run(owner, ...chunk).changes ?? 0)
  }
  return erased
}
