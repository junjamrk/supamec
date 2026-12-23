import { isDeepStrictEqual } from 'node:util'
import { publicChangeSchema, refSchema, type Change, type Ref } from '../domain.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { line, type ChatLine, type ChatScope } from '../derive/chat-intake-types.ts'
import { sourcePerceptionSchema } from '../perception/source-events.ts'
import type { UserSessionConnector } from '../ports.ts'
import { availableMessageSQL, isResentEdit } from '../storage/message-context.ts'
import type { Store } from '../storage/store.ts'
import type { ReadingWork } from './work.ts'

// Capture only the host's explicit mounts. Market connectors are added later
// and remain subject to SourceService's account and installation checks.
export function mountedArtifacts(connectors: Record<string, UserSessionConnector>) {
  const mounts = new Map(Object.entries(connectors).filter(([, client]) => client.projectPerception))
  return (name: string, client: UserSessionConnector) => mounts.get(name) === client
}

export function readable(client: UserSessionConnector | undefined): client is UserSessionConnector {
  return !!client && (!!client.projectPerception || !!(client.confirmMessages && client.conversation))
}

type Sensitivity = ChatScope['sensitivity']
export function readingSensitivity(client: UserSessionConnector, configured: Sensitivity): Sensitivity {
  // Match projectSourceChange's override for a private semantic archive.
  return client.projectPerception && client.archiveAccess === 'private' ? 'l4' : configured
}

export function projected(lane: ChatLane, row: Change) {
  if (row.kind !== 'source.observed' || row.stream !== lane.scope.stream) return
  const result = sourcePerceptionSchema.safeParse(lane.client.projectPerception?.(publicChangeSchema.parse(row)))
  if (result.success && result.data.kind !== 'presence') return result.data
}

export function artifactEvidence(lane: ChatLane, row: Change) {
  const event = projected(lane, row)
  if (event?.kind === 'artifact') return { kind: 'artifact' as const, stream: event.artifactKey, eventId: row.id }
}

export function artifactSensitivity(store: Store, lane: ChatLane, ids: Iterable<Ref>): Sensitivity {
  let level = readingSensitivity(lane.client, lane.scope.sensitivity)
  if (!lane.client.projectPerception || level === 'l4') return level
  for (const id of ids) {
    const row = store.archive.forProjection(id, lane.scope)
    if (row?.kind !== 'source.observed') continue
    const event = projected(lane, row)
    if (!event || event.audienceScope === 'local_private' || event.sensitivity === 'l4') return 'l4'
    if (event.sensitivity !== 'normal') level = 'unknown'
  }
  return level
}

export function readingLine(lane: ChatLane, row: Change): ChatLine | null {
  if (row.kind === 'source.observed') {
    const event = projected(lane, row)
    if (!event) return null
    // Never submit raw system blocks, custom attributes or unmapped input.
    const text = event.kind === 'artifact'
      ? [event.title, event.state, event.summary].filter(Boolean).join('\n')
      : [event.title, event.text].join('\n')
    return { id: row.id, at: row.occurredAt, own: row.isSelf, author: row.author, mentions: [], text }
  }
  if (lane.client.projectPerception && !lane.client.readsConversation) return null
  return line(row.kind === 'message.edited' ? { ...row, kind: 'message.created' } : row,
    { includeBots: true, includeCards: true })
}

// Edits carry their own event ID but inherit the original account receipt.
// Require the newest non-recalled revision, its exact author and its current text.
function currentEdit(store: Store, lane: ChatLane, id: Ref) {
  const raw = store.rawDb.prepare(`SELECT e.data FROM events e
    WHERE e.id=? AND e.kind='message.edited' AND e.id=(
      SELECT x.id FROM events x WHERE x.stream=e.stream AND x.kind='message.edited'
        AND x.data->>'target'=e.data->>'target' ORDER BY x.occurred_at DESC,x.rowid DESC LIMIT 1)`).get(id)
  if (!raw) return null
  const edit = publicChangeSchema.parse(JSON.parse(String(raw.data)))
  if (!edit.target || !edit.content) return null
  const original = store.archive.current(edit.target, lane.scope)
  if (!original || original.stream !== lane.scope.stream || original.author !== edit.author ||
    !isDeepStrictEqual(original.content, edit.content)) return null
  return { ...edit, stream: original.stream, isSelf: original.isSelf }
}

export function readingEvidence(store: Store, lane: ChatLane, id: Ref): Change | null {
  const original = lane.client.projectPerception
    ? store.archive.forProjection(id, lane.scope)
    : store.archive.forAccount(id, lane.scope)
  if (original) return original.stream === lane.scope.stream ? original : null
  return currentEdit(store, lane, id)
}

export function replaceRevision(store: Store, work: ReadingWork, lane: ChatLane, version: string, target: Ref, id: Ref) {
  const current = currentEdit(store, lane, id)
  const older = store.rawDb.prepare(`SELECT w.event FROM reading_items w JOIN events e ON e.id=w.event
    WHERE w.scope=? AND w.version=? AND w.rules IS NULL AND e.kind='message.edited'
    AND e.data->>'target'=?`).all(lane.key, version, target)
  for (const previous of older) {
    const event = refSchema.parse(previous.event)
    if (!currentEdit(store, lane, event)) work.exclude({ scope: lane.key, version }, event, 'withdrawn')
  }
  return current?.target === target ? current : null
}

// Slack accepts at most 64 rows per visibility check. Only split connector
// lookups, never the paid reading window or a semantic archive's time range.
const confirmationPageSize = 64

function sameEvidence(row: Change, item: Change, stream: Ref) {
  return row.id === item.id && row.stream === stream && item.stream === row.stream && item.kind === row.kind &&
    item.rev === row.rev && item.author === row.author && item.authorKind === row.authorKind &&
    item.isSelf === row.isSelf && item.occurredAt === row.occurredAt && item.target === row.target &&
    item.thread === row.thread && item.replyTo === row.replyTo && item.forwardedFrom === row.forwardedFrom &&
    isDeepStrictEqual(item.content, row.content)
}

type Original = (target: Ref) => Change | null

// Some history APIs return the current revision alongside the original message.
// Query just the creation instant, never the gap between the original and its edit.
async function editAtCreation(lane: ChatLane, row: Change, original: Change | null, recheck: () => Promise<void>,
  mode: 'native' | 'redelivery') {
  if (!original || original.kind !== 'message.created' || original.id !== row.target ||
    original.stream !== lane.scope.stream || original.author !== row.author || original.authorKind !== row.authorKind ||
    original.isSelf !== row.isSelf || !isDeepStrictEqual(original.content, row.content)) return null
  if (mode === 'redelivery') {
    // These fields are inherited from the re-delivered source message. The
    // synthetic ID and receipt time never exist at the source.
    if (row.thread !== original.thread || row.replyTo !== original.replyTo ||
      row.forwardedFrom !== original.forwardedFrom) return null
    if (lane.client.confirmMessages) {
      const allowed = await lane.client.confirmMessages(lane.scope.sessionOwner, [original])
      return allowed.has(original.id) ? row : null
    }
    if (!lane.client.projectPerception || !lane.client.readsConversation) return null
  }
  const at = Date.parse(original.occurredAt)
  const from = new Date(at - 1).toISOString()
  const to = new Date(at + 1).toISOString()
  let foundOriginal = false
  let match: Change | undefined
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    if (cursor) await recheck()
    const page = await lane.client.backfill(original.stream, from, to, cursor)
    if (page.gaps.length) return null
    for (const item of page.items) {
      if (item.id === original.id) {
        if (foundOriginal || !sameEvidence(original, item, lane.scope.stream)) return null
        foundOriginal = true
      }
      if (item.target !== original.id) continue
      if (mode === 'redelivery' || match || item.kind !== 'message.edited') return null
      match = item
    }
    cursor = page.next
    if (cursor && seen.has(cursor)) return null
    if (cursor) seen.add(cursor)
  } while (cursor)
  if (!foundOriginal) return null
  return mode === 'redelivery' ? row : match ?? null
}

// Ordinary chat keeps its connector-specific authorization. A semantic source
// without confirmMessages, or an edit with a distinct ID, must return the exact
// revision again. ChatWorker rechecks the same grant on both sides of this read.
export async function confirmReading(lane: ChatLane, rows: readonly Change[], recheck: () => Promise<void>, original?: Original) {
  const { client, scope } = lane
  const ordinary = rows.filter(row => row.kind !== 'message.edited')
  const visible = new Set<Ref>()
  if (client.confirmMessages) {
    for (let start = 0; start < ordinary.length; start += confirmationPageSize) {
      if (start) await recheck()
      const page = ordinary.slice(start, start + confirmationPageSize)
      const allowed = page.length > 1 && client.confirmReadingMessages
        ? await client.confirmReadingMessages(scope.sessionOwner, page, recheck)
        : await client.confirmMessages(scope.sessionOwner, page)
      // A response cannot authorize another page or bypass the separate edit check.
      for (const row of page) if (allowed.has(row.id)) visible.add(row.id)
    }
  }
  const lookup = client.readingEdits
  let requestedPage = !!client.confirmMessages && ordinary.length > 0
  const history = !client.confirmMessages && client.projectPerception ? ordinary : []
  for (const row of rows) {
    if (row.kind !== 'message.edited' || row.stream !== scope.stream) continue
    const local = isResentEdit(row)
    if (!local && !lookup) {
      history.push(row)
      continue
    }
    if (!row.target || !row.rev || !row.content) continue
    if (requestedPage) await recheck()
    requestedPage = true
    const current = !local && lookup?.kind === 'target'
      ? await lookup.read({ owner: scope.sessionOwner, stream: scope.stream, target: row.target, thread: row.thread, rev: row.rev })
      : await editAtCreation(lane, row, original?.(row.target) ?? null, recheck, local ? 'redelivery' : 'native')
    if (current && sameEvidence(row, current, scope.stream)) visible.add(row.id)
  }
  if (!history.length) return visible
  if (requestedPage) await recheck()
  const requested = new Map(history.map(row => [row.id, row]))
  const times = history.map(row => Date.parse(row.occurredAt))
  const from = new Date(Math.min(...times) - 1).toISOString()
  const to = new Date(Math.max(...times) + 1).toISOString()
  const pages = new Set<string>()
  let cursor: string | undefined
  do {
    if (cursor) await recheck()
    const page = await client.backfill(scope.stream, from, to, cursor)
    for (const item of page.items) {
      const row = requested.get(item.id)
      if (row && sameEvidence(row, item, scope.stream)) {
        visible.add(row.id)
        requested.delete(row.id)
      }
    }
    cursor = page.next
    if (!cursor || pages.has(cursor)) break
    pages.add(cursor)
  } while (requested.size)
  return visible
}

// Bootstrap pending history in the same chat queue. Re-registering a stream
// must never re-judge a receipt or turn an edit into a new original message.
export function seedArtifacts(store: Store, lane: ChatLane, version: string, now: number) {
  const { key, scope, client } = lane
  const pending = store.rawDb.prepare(`SELECT e.id FROM events e JOIN stream_alias a ON a.alias=e.stream
    JOIN message_receipts r ON r.event=CASE WHEN e.kind='message.edited' THEN e.data->>'target' ELSE e.id END
    WHERE a.canonical=? AND r.connector=? AND r.session_owner=? AND e.occurred_at<=?
      AND ((e.kind='source.observed' AND ?) OR (e.kind='message.created' AND ?) OR e.kind='message.edited')
      AND ${availableMessageSQL}
      AND NOT EXISTS (SELECT 1 FROM chat_work w WHERE w.scope=? AND w.version=? AND w.event=e.id)`)
    .all(scope.stream, scope.connector, scope.sessionOwner, new Date(now).toISOString(),
      Number(!!client.projectPerception), Number(!!client.readsConversation), key, version)
  for (const candidate of pending) {
    const row = readingEvidence(store, lane, refSchema.parse(candidate.id))
    const item = row && readingLine(lane, row)
    if (item) store.chats.put(key, version, item.id, now, item.at, item.position ?? 0)
  }
}
