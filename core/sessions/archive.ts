import { randomBytes } from 'node:crypto'
import {
  conversationSchema, formatRef, parseRef, participantRefSchema, participantSchema, plainText, publicChangeSchema,
  type Block, type Change, type Conversation, type Participant, type Ref,
} from '../domain.ts'
import { currentMessageSQL, editedContent, latestEditSQL } from '../storage/message-context.ts'
import type { Store } from '../storage/store.ts'
import type { SessionMessage, StreamSeed } from './model.ts'

export type Room = {
  conversation: Conversation
  connector: string
  account: Ref
  legacy: boolean
  hasMessages: boolean
}

function decode(data: unknown): unknown {
  if (typeof data !== 'string') return
  try { return JSON.parse(data) } catch { return }
}

function labelKey(connector: string, account: string, ref: string) {
  return JSON.stringify([connector, account, ref])
}

export function contacts(store: Store, refs?: readonly string[]) {
  const where = refs ? ' WHERE ref IN (SELECT value FROM json_each(?))' : ''
  const args = refs ? [JSON.stringify(refs)] : []
  const people = new Map<string, Participant>()
  for (const row of store.rawDb.prepare('SELECT ref, data FROM participants' + where).iterate(...args)) {
    const p = participantSchema.safeParse(decode(row.data))
    if (p.success && p.data.ref === row.ref) people.set(p.data.ref, p.data)
  }
  const labels = new Map<string, string>()
  const scoped = new Set<string>()
  for (const row of store.rawDb.prepare('SELECT connector, session_owner, ref, label FROM account_labels' + where).iterate(...args)) {
    const ref = String(row.ref)
    scoped.add(ref)
    labels.set(labelKey(String(row.connector), String(row.session_owner), ref), String(row.label).trim())
  }
  function name(room: Room, ref: string) {
    if (scoped.has(ref)) return labels.get(labelKey(room.connector, room.account, ref))
    return ref === room.conversation.ref ? room.conversation.title.trim() : people.get(ref)?.displayName.trim()
  }
  return { people, name }
}

export function directory(store: Store, owner: string, streams?: readonly string[]) {
  const rooms: Room[] = []
  const privateArchive = store.privateArchive()
  // SourceRunner registers room labels. Direct imports may have only receipts, or neither in a public archive.
  const rows = store.rawDb.prepare(`
    WITH aliases AS MATERIALIZED (
      SELECT alias, canonical FROM stream_alias
      ${streams ? 'WHERE canonical IN (SELECT value FROM json_each($streams))' : ''}
    ), registered AS MATERIALIZED (
      SELECT a.canonical, l.connector, l.session_owner
      FROM account_labels l JOIN aliases a ON a.alias=l.ref
    ), sources AS (
      SELECT * FROM registered
      UNION
      SELECT a.canonical, r.connector, r.session_owner
      FROM aliases a CROSS JOIN events e ON e.stream=a.alias
      JOIN message_receipts r ON r.event=e.id
      WHERE a.canonical NOT IN (SELECT canonical FROM registered) AND e.kind IN ('message.created','source.observed')
    )
    SELECT c.ref, c.data, s.connector, s.session_owner,
      EXISTS(SELECT 1 FROM stream_alias a JOIN events e ON e.stream=a.alias
        WHERE a.canonical=c.ref AND e.kind IN ('message.created','source.observed')) AS has_messages
    FROM aliases self JOIN conversations c ON c.ref=self.alias AND self.canonical=self.alias
    LEFT JOIN sources s ON s.canonical=c.ref
    ORDER BY c.ref, s.connector, s.session_owner`).iterate(streams ? { streams: JSON.stringify(streams) } : {})
  for (const row of rows) {
    const result = conversationSchema.safeParse(decode(row.data))
    if (!result.success || result.data.ref !== row.ref) continue
    const conversation = result.data
    if (conversation.kind !== 'dm' && conversation.kind !== 'group') continue
    const { platform, tenant } = parseRef(conversation.ref)
    const legacy = row.connector === null
    if (legacy && privateArchive) continue
    const connector = String(row.connector ?? platform)
    const account = legacy
      ? formatRef({ platform, tenant, kind: 'participant', nativeId: owner })
      : participantRefSchema.safeParse(row.session_owner).data
    if (!account) continue
    const member = parseRef(account)
    if (member.platform !== platform || member.tenant !== tenant) continue
    rooms.push({ conversation, connector, account, legacy, hasMessages: Boolean(row.has_messages) })
  }
  return rooms
}

// Everything the sender delivered is shown: a merged forward's quoted messages, and the notice standing in for
// content Core cannot read. Only a reply's quote of a parent that has its own row is left out.
function visibleBlocks(blocks: Block[], shownParent: string | undefined): Block[] {
  return blocks.flatMap((block): Block[] => {
    if (block.type === 'quote' && block.ref === shownParent) return []
    if (block.type === 'card') return [{ ...block, body: visibleBlocks(block.body, shownParent) }]
    return [block]
  })
}

/** The reply's parent, when the session shows it as a row of its own. */
function shownParent(store: Store, room: Room, change: Change) {
  if (!change.replyTo) return
  const parent = store.archive.current(change.replyTo, { connector: room.connector, sessionOwner: room.account })
  return parent?.stream === room.conversation.ref && parent.authorKind === 'human' ? change.replyTo : undefined
}

// Each alias seeks its own newest visible rows on stream_messages before the global merge.
// Include every inbound row sent or edited at the owner's timestamp: some sources only give whole seconds.
// A numeric cursor breaks timestamp ties in source order, including 99 -> 100 in a busy conversation.
const newest = `e.occurred_at DESC,
  CASE WHEN json_valid(e.data->>'cursor') THEN CAST(json_extract(e.data->>'cursor','$[1]') AS INTEGER) END DESC, e.id DESC`
export function* recent<R extends Room>(
  store: Store, owner: string, rooms: readonly R[], mode: 'preview' | 'peer' | 'timeline' | 'batch', limit = 1, unansweredSince?: string,
) {
  if (!rooms.length) return
  const requests = rooms.map(({ conversation: { ref, kind }, connector, account, legacy }) => ({
    stream: ref, kind, connector, account, legacy, prefix: ref.slice(0, ref.indexOf('/conversation/') + 1),
    local: account === owner || parseRef(account).nativeId === owner,
  }))
  const rows = store.rawDb.prepare(`
    WITH foreign_events AS (
      SELECT logical_event_key, source_id FROM event_mailbox WHERE owner < $owner
      UNION ALL SELECT logical_event_key, source_id FROM event_mailbox WHERE owner > $owner
    )
    SELECT q.key AS idx, json_remove(e.data,'$.raw') AS data, receipt.own, (${latestEditSQL}) AS edit
    FROM json_each($requests) q
    CROSS JOIN stream_alias a ON a.canonical=q.value->>'stream'
    CROSS JOIN events e ON e.rowid IN (
      SELECT e.rowid FROM events e
      LEFT JOIN message_receipts r ON r.event=e.id AND r.connector=q.value->>'connector'
        AND r.session_owner=q.value->>'account'
      WHERE e.stream=a.alias AND e.kind='message.created' AND ${currentMessageSQL}
        AND (r.event IS NOT NULL OR ((q.value->>'legacy') AND NOT EXISTS(SELECT 1 FROM message_receipts WHERE event=e.id)))
        AND (((q.value->>'local') AND (e.id, q.value->>'connector') NOT IN foreign_events)
          OR EXISTS(SELECT 1 FROM event_mailbox m WHERE m.owner=$owner AND m.source_id=q.value->>'connector'
            AND m.account_id IN ('default',q.value->>'account') AND m.logical_event_key=e.id
            AND m.stream_ref IN (a.canonical,a.alias)
            AND (m.account_id<>'default' OR q.value->>'local' OR NOT EXISTS(
              SELECT 1 FROM message_receipts other WHERE other.event=e.id
                AND other.connector=r.connector AND other.session_owner<>r.session_owner))))
        AND json_valid(e.data) AND e.data->>'authorKind'='human'
        AND e.data->>'id'=e.id AND e.data->>'stream'=a.alias AND e.data->>'kind'=e.kind
        AND coalesce(e.data->>'conversationKind',q.value->>'kind')=q.value->>'kind'
        AND instr(e.data->>'author', (q.value->>'prefix') || 'participant/')=1
        AND instr(e.id, (q.value->>'prefix') || 'message/')=1
        AND (NOT $inbound OR (coalesce(r.own,e.data->>'isSelf')=0 AND e.data->>'author'<>q.value->>'account'))
        AND NOT EXISTS(SELECT 1 FROM participants p WHERE p.ref=e.data->>'author'
          AND json_valid(p.data) AND p.data->>'kind' IN ('bot','agent'))
        AND (EXISTS(SELECT 1 FROM json_each(e.data,'$.content.blocks')) OR EXISTS(${latestEditSQL}))
        AND ($since IS NULL OR e.occurred_at >= $since OR e.id IN (SELECT x.data->>'target' FROM events x
          WHERE x.stream=a.alias AND x.kind='message.edited' AND x.occurred_at >= $since))
      ORDER BY ${newest} LIMIT $limit
    )
    LEFT JOIN message_receipts receipt ON receipt.event=e.id AND receipt.connector=q.value->>'connector'
      AND receipt.session_owner=q.value->>'account'
    WHERE instr(a.alias, (q.value->>'prefix') || 'conversation/')=1
    ORDER BY ${newest} LIMIT $total`).iterate({
      owner, requests: JSON.stringify(requests), inbound: Number(mode === 'peer' || unansweredSince !== undefined), limit, total: mode === 'timeline' ? limit : -1,
      since: unansweredSince ?? null,
    })
  for (const row of rows) {
    const room = rooms[Number(row.idx)]
    if (!room) continue
    const result = publicChangeSchema.safeParse(decode(row.data))
    if (!result.success) continue
    const edit = editedContent(row.edit)
    const change: Change = edit ? { ...result.data, content: edit } : result.data
    if (!change.content) continue
    const author = parseRef(change.author)
    const isSelf = Boolean(row.own ?? change.isSelf) || change.author === room.account || author.nativeId === owner
    if ((mode === 'peer' || unansweredSince !== undefined) && isSelf) continue
    const blocks = visibleBlocks(change.content.blocks, shownParent(store, room, change))
    const parts = blocks.flatMap(block => block.type === 'text' || block.type === 'system' ? [] : [block.type])
    const message: Omit<SessionMessage, 'name'> = {
      id: change.id, stream: room.conversation.ref, author: change.author, isSelf,
      text: plainText({ blocks }), ...(parts.length > 0 && { parts }),
      at: Date.parse(change.occurredAt),
    }
    yield { room, message, change }
  }
}

// A live edit can target a message older than the source's history window. It cannot be displayed or
// scored as an original message. Bind the reply to that uncertainty, without reading the missing text.
export function unresolvedEdit(store: Store, seed: StreamSeed, since: number) {
  const owner = seed.key[0]
  const member = participantRefSchema.safeParse(seed.key[2]).data
  if (!member || !owner || seed.kind === 'connection') return
  const readers = seed.readers ?? [seed.source.id]
  return store.rawDb.prepare(`
    SELECT x.id FROM json_each($streams) s JOIN stream_alias a ON a.canonical=s.value
    JOIN events x ON x.stream=a.alias AND x.kind='message.edited' AND x.occurred_at >= $since
    WHERE x.data->>'author' <> $member AND x.data->>'authorKind'='human'
      AND NOT EXISTS (SELECT 1 FROM events original JOIN message_receipts r ON r.event=original.id
        WHERE original.id=x.data->>'target' AND original.stream=x.stream AND original.kind='message.created'
          AND r.connector IN (SELECT value FROM json_each($readers)) AND r.session_owner=$member)
      AND (EXISTS (SELECT 1 FROM event_mailbox m WHERE m.logical_event_key=x.id AND m.owner=$owner
        AND m.account_id IN ($member,'default') AND m.source_id IN (SELECT value FROM json_each($readers)))
        OR ($local AND NOT EXISTS (SELECT 1 FROM event_mailbox m WHERE m.logical_event_key=x.id)))
    ORDER BY x.rowid DESC LIMIT 1`).get({
      streams: JSON.stringify(seed.streams), readers: JSON.stringify(readers), owner, member,
      local: Number(member === owner || parseRef(member).nativeId === owner), since: new Date(since).toISOString(),
    })?.id
}

// Same-ID withdrawals do not insert an event, so SourceRunner may have nothing to publish.
// Track committed writes on this connection only, and recheck all scopes after an external commit.
export function observeArchive(store: Store) {
  const db = store.rawDb
  const table = 'session_dirty_' + randomBytes(8).toString('hex')
  const watches = [
    ['events', 'stream'], ['message_withdrawals', 'stream'],
    ['message_receipts', 'event'], ['event_mailbox', 'stream_ref'],
  ] as const
  const triggers: { name: string; sql: string }[] = []
  for (const [source, column] of watches) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const name = table + '_' + source + '_' + op
      const rows = op === 'UPDATE' ? ['OLD', 'NEW'] : [op === 'DELETE' ? 'OLD' : 'NEW']
      const write = rows.map(row => {
        const ref = row + '.' + column
        const stream = column === 'event' ? '(SELECT stream FROM events WHERE id=' + ref + ')' : ref
        return `INSERT INTO ${table} VALUES (${stream}) ON CONFLICT DO NOTHING;`
      }).join('\n')
      const action = source === 'event_mailbox' && op === 'UPDATE'
        ? 'UPDATE OF owner, source_id, account_id, logical_event_key, stream_ref' : op
      triggers.push({ name, sql: `CREATE TEMP TRIGGER ${name} AFTER ${action} ON main.${source} BEGIN ${write} END;` })
    }
  }
  db.exec(`CREATE TEMP TABLE ${table}(stream TEXT PRIMARY KEY); ${triggers.map(t => t.sql).join('\n')}`)
  const version = db.prepare('PRAGMA main.data_version')
  const pending = db.prepare(`SELECT 1 FROM ${table} LIMIT 1`)
  const canonical = db.prepare(`SELECT DISTINCT a.canonical FROM ${table} d JOIN stream_alias a ON a.alias=d.stream`)
  const clear = db.prepare(`DELETE FROM ${table}`)
  let last: unknown
  return {
    changed: () => version.get()?.data_version !== last || !!pending.get(),
    read<T>(snapshot: (streams?: ReadonlySet<string>) => T): T {
      const current = version.get()?.data_version
      const dirty = pending.get()
      const streams = current === last ? new Set(dirty ? canonical.all().map(r => String(r.canonical)) : []) : undefined
      const result = snapshot(streams)
      if (dirty) clear.run()
      last = current
      return result
    },
    close() {
      db.exec(triggers.map(t => 'DROP TRIGGER temp.' + t.name + ';').join('\n') + 'DROP TABLE temp.' + table)
    },
  }
}
