import type { DatabaseSync } from 'node:sqlite'
import { SearchFtsIndex } from '../perception/indexing/cjk-fts.ts'

export interface ErasureReport {
  events: number
  derivedRows: number
  episodes: number
  situations: number
  loops: number
}

export interface SourceErasureDeps {
  owner: string
  member?: string
  /** The id its items, matters and per-item state are filed under. */
  sourceId?: string
  /** An installed app whose sources delivered. Its clue records carry the app's own scope. */
  appId?: string
  loops?: {
    eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number
    eraseBySource?(owner: string, sourceId: string): number
  }
  /** Drafts that answer these messages, and the copies of them kept with what was sent. */
  outbound?: { eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number }
  /** Facts learned from the conversations being forgotten. */
  facts?: { eraseBySourceRefs(owner: string, sourceRefs: readonly string[]): number }
}

const BATCH = 400

/** Derived rows that name their message without a foreign key. */
const NAMED_BY_MESSAGE = [
  ['observe_decisions', 'anchor'], ['shadow_drafts', 'inbound_event_id'], ['ambient_observations', 'event_id'],
  ['perception_judgments', 'event_id'], ['session_missed_replies', 'event'],
  ['timers', "payload_json->>'$.basis'"], ['outbox_schedule_queue', "payload_json->>'$.alert.message'"],
  ['attention_ledger', "payload_json->>'$.ref'"],
] as const

/**
 * Forgets everything a connector contributed: events no other connector also received, every row
 * that references them by foreign key (found from the schema, so new derived tables are covered),
 * perception episodes built from them, situations left with no evidence, and loops they opened.
 * Events another connected source also delivered stay, since that source still vouches for them.
 * A declared source has no connector: it delivers items, filed under `sourceId`.
 */
export function eraseSourceEvents(db: DatabaseSync, connector: string | null, deps: SourceErasureDeps): ErasureReport {
  const report: ErasureReport = { events: 0, derivedRows: 0, episodes: 0, situations: 0, loops: 0 }
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT source_erasure' : 'BEGIN IMMEDIATE')
  try {
    const member = deps.member ?? null
    const ids = db.prepare(`DELETE FROM message_receipts
      WHERE connector=? AND (? IS NULL OR session_owner=?) RETURNING event`)
      .all(connector, member, member)
    const stillShared = db.prepare('SELECT 1 FROM message_receipts WHERE event=? LIMIT 1')
    const forgotten = [...new Set(ids.map(row => String(row.event)))].filter(id => !stillShared.get(id))
    // An edit inherits the account receipts of the original message. Keep all
    // revisions while another account can still read that original.
    const revisions = db.prepare(`SELECT e.id FROM events e JOIN events original ON original.id=e.data->>'target'
      WHERE e.kind IN ('message.edited','message.recalled') AND e.stream=original.stream
        AND original.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM message_receipts WHERE event=e.id)`).all(JSON.stringify(forgotten))
    for (const row of revisions) forgotten.push(String(row.id))
    for (const table of ['reading_archives', 'reading_poll_replay']) {
      if (!hasTable(db, table)) continue
      report.derivedRows += Number(db.prepare(`DELETE FROM ${table}
        WHERE owner=? AND source=? AND (? IS NULL OR member=?)`).run(deps.owner, connector, member, member).changes)
    }
    if (hasTable(db, 'reading_items')) {
      const sessions = db.prepare(`SELECT DISTINCT session FROM reading_items
        WHERE owner=? AND source=? AND (? IS NULL OR member=?)`).all(deps.owner, connector, member, member)
      report.derivedRows += Number(db.prepare(`DELETE FROM reading_items
        WHERE owner=? AND source=? AND (? IS NULL OR member=?)`).run(deps.owner, connector, member, member).changes)
      for (const table of ['reading_depth', 'reading_depth_changes']) {
        if (!sessions.length || !hasTable(db, table)) continue
        report.derivedRows += Number(db.prepare(`DELETE FROM ${table} WHERE owner=?
          AND session IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM reading_items i WHERE i.owner=${table}.owner AND i.session=${table}.session)`)
          .run(deps.owner, JSON.stringify(sessions.map(row => row.session))).changes)
      }
      if (forgotten.length) {
        const targets = JSON.stringify(forgotten)
        // Candidate positions are meaningful: removing A must never silently promote B to A.
        report.derivedRows += Number(db.prepare(`UPDATE reading_items SET candidates=NULL WHERE owner=?
          AND EXISTS(SELECT 1 FROM json_each(candidates) c
            WHERE c.value->>'event' IN (SELECT value FROM json_each(?)))`).run(deps.owner, targets).changes)
        report.derivedRows += Number(db.prepare(`DELETE FROM reading_findings WHERE owner=? AND kind='link'
          AND target IN (SELECT value FROM json_each(?))`).run(deps.owner, targets).changes)
      }
    }
    if (hasTable(db, 'pending_inbound_projections')) {
      db.prepare('DELETE FROM pending_inbound_projections WHERE source=? AND (? IS NULL OR member=?)')
        .run(connector, member, member)
    }
    if (hasTable(db, 'event_mailbox')) {
      db.prepare('DELETE FROM event_mailbox WHERE owner=? AND source_id=? AND (? IS NULL OR account_id=?)')
        .run(deps.owner, connector, member, member)
    }
    if (hasTable(db, 'inbox_entries')) {
      report.derivedRows += Number(db.prepare(`DELETE FROM inbox_entries WHERE owner=? AND payload_json->>'$.receipt.connector'=?
        AND (? IS NULL OR payload_json->>'$.receipt.member'=?)`).run(deps.owner, connector, member, member).changes)
    }
    report.derivedRows += deps.outbound?.eraseBySourceRefs(deps.owner, forgotten) ?? 0
    const keys = new Set<string>()
    if (hasTable(db, 'account_checkpoints')) {
      for (const row of db.prepare(`DELETE FROM account_checkpoints WHERE connector=?
        AND (? IS NULL OR session_owner=?) RETURNING storage_key`).all(connector, member, member)) {
        keys.add(String(row.storage_key))
      }
    }
    if (!member && connector) keys.add(connector)
    for (const [table, column] of [['cursors', 'connector'], ['gaps', 'connector'], ['sync_cursors_v2', 'connector_id']] as const) {
      if (!hasTable(db, table)) continue
      const drop = db.prepare(`DELETE FROM ${table} WHERE ${column}=?`)
      for (const key of keys) report.derivedRows += Number(drop.run(key).changes)
    }
    let labelled: string[] = []
    if (hasTable(db, 'account_labels')) {
      labelled = db.prepare('DELETE FROM account_labels WHERE connector=? AND (? IS NULL OR session_owner=?) RETURNING ref')
        .all(connector, member, member).map(row => String(row.ref))
      report.derivedRows += labelled.length
    }

    const touchedStreams = new Set<string>()
    const referencing = eventReferences(db)
    for (let i = 0; i < forgotten.length; i += BATCH) {
      const chunk = forgotten.slice(i, i + BATCH)
      const marks = chunk.map(() => '?').join(',')
      for (const { table, column } of referencing) {
        report.derivedRows += Number(db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${marks})`).run(...chunk).changes ?? 0)
      }
      for (const [table, column] of NAMED_BY_MESSAGE) {
        if (hasTable(db, table)) report.derivedRows += Number(db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${marks})`).run(...chunk).changes)
      }
      if (hasTable(db, 'situation_episodes')) {
        report.episodes += eraseEpisodes(db, deps.owner, `EXISTS(SELECT 1 FROM json_each(event_refs_json) r
          WHERE r.value IN (SELECT value FROM json_each(?)))`, JSON.stringify(chunk))
      }
      if (hasTable(db, 'message_withdrawals')) db.prepare(`DELETE FROM message_withdrawals WHERE target IN (${marks})`).run(...chunk)
      report.derivedRows += deps.facts?.eraseBySourceRefs(deps.owner, chunk) ?? 0
      report.loops += deps.loops?.eraseBySourceRefs(deps.owner, chunk) ?? 0
      for (const row of db.prepare(`SELECT DISTINCT stream FROM events WHERE id IN (${marks})`).all(...chunk) as Array<{ stream: string }>) touchedStreams.add(row.stream)
      report.events += Number(db.prepare(`DELETE FROM events WHERE id IN (${marks})`).run(...chunk).changes ?? 0)
    }
    if (deps.sourceId) {
      report.loops += deps.loops?.eraseBySource?.(deps.owner, deps.sourceId) ?? 0
      for (const table of ['inbox_entries', 'source_items', 'source_item_states', 'inbox_cursors']) {
        if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE owner=? AND source_id=?`).run(deps.owner, deps.sourceId)
      }
    }
    if (deps.appId) {
      if (hasTable(db, 'situation_episodes')) report.episodes += eraseEpisodes(db, deps.owner, 'audience_scope=?', `system:app:${deps.appId}`)
      eraseAppNotices(db, deps.owner, deps.appId)
    }
    eraseUnlabelled(db, labelled)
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

/** Titles of rooms and names of people that no other connected account knows. */
function eraseUnlabelled(db: DatabaseSync, refs: readonly string[]) {
  const unknown = `IN (SELECT value FROM json_each(?) WHERE value NOT IN (SELECT ref FROM account_labels))`
  const list = JSON.stringify(refs)
  db.prepare(`DELETE FROM stream_alias WHERE canonical ${unknown}`).run(list)
  db.prepare(`DELETE FROM conversations WHERE ref ${unknown}`).run(list)
  db.prepare(`DELETE FROM participants WHERE ref ${unknown}`).run(list)
}

/** What the app told the owner, and the alerts still queued with those words. Core's own notices about its actions stay. */
function eraseAppNotices(db: DatabaseSync, owner: string, appId: string) {
  const notices = JSON.stringify(db.prepare("DELETE FROM app_notices WHERE owner=? AND app_id=? AND kind='app_notify' RETURNING notice_id")
    .all(owner, appId).map(row => row.notice_id))
  if (hasTable(db, 'outbox_schedule_queue')) {
    db.prepare("DELETE FROM outbox_schedule_queue WHERE owner=? AND payload_json->>'$.alert.notice' IN (SELECT value FROM json_each(?))").run(owner, notices)
  }
}

function eraseEpisodes(db: DatabaseSync, owner: string, where: string, value: string) {
  const episodes = db.prepare(`DELETE FROM situation_episodes WHERE owner=? AND ${where}
    RETURNING episode_id,stream_id,source_kind,situation_id`).all(owner, value)
  if (!episodes.length) return 0
  const dropEdges = db.prepare(`DELETE FROM situation_edges WHERE owner=?
    AND (source_episode_id=? OR src_node=? OR dst_node=?)`)
  const dropSearch = hasTable(db, 'search_fts') && db.prepare('DELETE FROM search_fts WHERE owner=? AND doc_id=?')
  const streams = new Set<string>()
  for (const episode of episodes) {
    const node = 'ep:' + episode.episode_id
    streams.add(String(episode.stream_id))
    dropEdges.run(owner, String(episode.episode_id), node, node)
    if (dropSearch) dropSearch.run(owner, node)
  }
  const retained = db.prepare('SELECT 1 FROM situation_episodes WHERE owner=? AND stream_id=? LIMIT 1')
  for (const stream of streams) {
    if (retained.get(owner, stream)) continue
    if (hasTable(db, 'clue_anchors')) db.prepare('DELETE FROM clue_anchors WHERE owner=? AND stream_id=?').run(owner, stream)
    if (!episodes.some(row => row.stream_id === stream && row.source_kind === 'artifact_event')) continue
    db.prepare('DELETE FROM artifacts_index WHERE owner=? AND artifact_key=?').run(owner, stream)
    const node = 'art:' + stream
    db.prepare('DELETE FROM situation_edges WHERE owner=? AND (src_node=? OR dst_node=?)').run(owner, node, node)
    if (dropSearch) dropSearch.run(owner, node)
  }
  // A merged clue can outlive the source that supplied its original title
  // and digest. Rebuild the searchable text from surviving evidence only.
  const index = dropSearch && new SearchFtsIndex(db)
  const remaining = db.prepare(`SELECT clean_digest FROM situation_episodes WHERE owner=?
    AND situation_id=? ORDER BY end_ts DESC,episode_id DESC LIMIT 20`)
  const refresh = db.prepare(`UPDATE situations SET synthesized_context=?,title=?,context_revision=context_revision+1
    WHERE owner=? AND situation_id=?`)
  for (const id of new Set(episodes.flatMap(row => typeof row.situation_id === 'string' ? [row.situation_id] : []))) {
    const surviving = remaining.all(owner, id).map(row => String(row.clean_digest))
    const title = (surviving[0] ?? '').replace(/^\[[^\]]+\]\s*/u, '').slice(0, 88)
    const context = surviving.reverse().join('\n→ ').slice(-1800)
    refresh.run(context, title, owner, id)
    if (index && context) index.upsert('sit:' + id, 'situation', owner, title, context)
    if (hasTable(db, 'situation_aliases')) {
      const aliases = db.prepare('SELECT alias_id FROM situation_aliases WHERE owner=? AND situation_id=?').all(owner, id)
      for (const alias of aliases) {
        refresh.run('', '', owner, String(alias.alias_id))
        if (index) index.remove('sit:' + alias.alias_id, owner)
      }
    }
  }
  return episodes.length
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
    if (hasTable(db, 'search_fts')) db.prepare('DELETE FROM search_fts WHERE owner=? AND doc_id=?').run(owner, node)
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
