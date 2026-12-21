import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import {
  formatRef, instantSchema, matchesSourceMessage, sha256Hex, WatchCursorExpired,
  type Change, type Conversation, type Participant, type Ref, type UserSessionConnector,
} from '../../core/sdk/index.ts'
import { position, sameTarget, type Destination, type Platform, type Read, type Row, type Scope } from './protocol.ts'

export function localRefs(platform: Platform, { tenant, accountId }: Scope) {
  const ref = (kind: Parameters<typeof formatRef>[0]['kind'], nativeId: string) =>
    formatRef({ platform, tenant, kind, nativeId })
  return {
    owner: ref('participant', accountId),
    person: (id: string) => ref('participant', id),
    stream: (room: string) => ref('conversation', JSON.stringify([accountId, room])),
    message: (room: string, id: string) => ref('message', JSON.stringify([accountId, room, id])),
    media: (room: string, id: string, media: string) => ref('entity', JSON.stringify([accountId, room, id, media])),
  }
}

type ArchiveOptions = {
  refs: ReturnType<typeof localRefs>
  read: Read
  scope: Scope
  since: () => string
  current: () => void
  grantVersion: string
  stop: AbortSignal
  mode: 'reader' | 'pad' | 'desktop'
}
type Archive = Pick<UserSessionConnector, 'streams' | 'resolve' | 'conversation' | 'participant' | 'backfill' |
  'watch' | 'historyHead' | 'verifyHistoryWindow' | 'confirmMessages'>
type Entry = { target: Destination, conversation: Conversation }
const page = z.tuple([position, z.string().length(64)])
const cursor = z.tuple([z.string(), position, z.string()])

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error('Inconsistent local IM archive.')
}

export async function createArchive({ refs, read, scope, since, current, grantVersion, stop, mode }: ArchiveOptions) {
  const bindings = new Map<Ref, Destination>()
  let rooms = new Map<Ref, Entry>()
  let people = new Map<Ref, Participant>()
  stop.addEventListener('abort', () => {
    bindings.clear()
    rooms.clear()
    people.clear()
  }, { once: true })

  async function refresh(signal?: AbortSignal) {
    const directory = await read({ scope, op: 'directory' }, signal)
    const contacts = new Map<Ref, Participant>()
    for (const contact of directory.contacts) {
      const ref = refs.person(contact.id)
      requireMatch(!contacts.has(ref) && (ref !== refs.owner || contact.kind === 'human'))
      contacts.set(ref, { ref, displayName: contact.name, kind: contact.kind })
    }
    requireMatch(contacts.has(refs.owner))
    const entries = new Map<Ref, Entry>()
    for (const room of directory.rooms) {
      const ref = refs.stream(room.roomId)
      const memberIds = room.kind === 'dm' ? [room.peerId] : room.memberIds
      const members = memberIds.map(refs.person)
      requireMatch(!entries.has(ref) && new Set(members).size === members.length &&
        members.every(member => member !== refs.owner && contacts.has(member)))
      const target: Destination = room.kind === 'dm' ? room : { roomId: room.roomId, kind: 'group' }
      const previous = bindings.get(ref)
      requireMatch(!previous || sameTarget(previous, target))
      const title = room.kind === 'dm' ? contacts.get(refs.person(room.peerId))?.displayName : room.title
      requireMatch(title)
      entries.set(ref, { target, conversation: { ref, kind: room.kind, title, members: [refs.owner, ...members] } })
    }
    current()
    for (const [ref, { target }] of entries) bindings.set(ref, target)
    people = contacts
    rooms = entries
  }
  await refresh()

  function entry(stream: Ref) {
    const room = rooms.get(stream)
    requireMatch(room && mode !== 'desktop')
    return room
  }

  function project(stream: Ref, row: Row): Change {
    const { target, conversation } = entry(stream)
    const author = refs.person(row.sender)
    const id = refs.message(row.room, row.id)
    requireMatch(row.room === target.roomId && row.kind === target.kind && conversation.members?.includes(author))
    const blocks: NonNullable<Change['content']>['blocks'] = []
    if (row.text) {
      const mentions = new Set(row.mentionIds?.map(refs.person))
      requireMatch([...mentions].every(id => conversation.members?.includes(id)))
      blocks.push({
        type: 'text', spans: [
          { type: 'text', text: row.text },
          ...[...mentions].map(ref => ({ type: 'mention' as const, ref, label: '' })),
        ],
      })
    }
    for (const media of row.media ?? []) {
      const ref = refs.media(row.room, row.id, media.id)
      blocks.push(media.type === 'image'
        ? { type: 'image', ref, ...(media.alt ? { alt: media.alt } : {}) }
        : { type: 'file', ref, name: media.name })
    }
    return {
      id, kind: 'message.created', stream, conversationKind: target.kind, author, isSelf: author === refs.owner,
      authorKind: people.get(author)?.kind ?? 'human', occurredAt: new Date(row.timestamp).toISOString(),
      cursor: JSON.stringify([row.room, row.position, id]), content: { blocks },
      ...(row.replyTo ? { replyTo: refs.message(row.room, row.replyTo) } : {}),
    }
  }

  const authorized = (stream: Ref, owner: Ref, grant: string) =>
    mode !== 'desktop' && rooms.has(stream) && owner === refs.owner && grant === grantVersion

  async function head(stream: Ref, owner: Ref, grant: string) {
    if (!authorized(stream, owner, grant)) return null
    const { roomId } = entry(stream).target
    const result = await read({ scope, op: 'head', roomId })
    return result.roomId === roomId ? result.position : null
  }

  async function windowRows(stream: Ref, first: number, last: number) {
    const { roomId } = entry(stream).target
    const result = await read({ scope, op: 'window', roomId, first, last })
    requireMatch(result.roomId === roomId && result.rows.length === last - first + 1 &&
      new Set(result.rows.map(row => row.id)).size === result.rows.length)
    return result.rows.map((row, index) => {
      requireMatch(row.position === first + index)
      return project(stream, row)
    })
  }

  function nextPage(stream: Ref, from: string, to: string, after: number) {
    return JSON.stringify([after, sha256Hex(JSON.stringify([grantVersion, stream, from, to, after]))])
  }

  const archive: Archive = {
    async streams(token) {
      current()
      requireMatch(token === undefined)
      if (mode === 'desktop') return { items: [], gaps: [] }
      await refresh()
      return { items: [...rooms.keys()], gaps: [] }
    },
    async resolve(alias) { current(); return rooms.has(alias) ? alias : null },
    async conversation(ref) { current(); return structuredClone(rooms.get(ref)?.conversation ?? null) },
    async participant(ref) { current(); return structuredClone(people.get(ref) ?? null) },
    async backfill(stream, start, end, token) {
      const { roomId } = entry(stream).target
      const from = instantSchema.safeParse(start).data
      const to = instantSchema.safeParse(end).data
      requireMatch(from && to && from <= to)
      let after = 0
      if (token !== undefined) {
        try {
          requireMatch(token.length <= 96)
          after = page.parse(JSON.parse(token))[0]
          requireMatch(token === nextPage(stream, from, to, after))
        } catch { throw new WatchCursorExpired('Invalid local IM history cursor.') }
      }
      const result = await read({ scope, op: 'history', roomId, from, to, after })
      requireMatch(result.roomId === roomId && (!result.more || result.rows.length > 0))
      const seen = new Set<string>()
      const items = result.rows.map(row => {
        requireMatch(row.position > after && !seen.has(row.id))
        after = row.position
        seen.add(row.id)
        const item = project(stream, row)
        requireMatch(item.occurredAt >= from && item.occurredAt <= to)
        return item
      })
      for (const gap of result.gaps) requireMatch(from <= gap.from && gap.from <= gap.to && gap.to <= to)
      return { items, gaps: result.gaps, ...(result.more ? { next: nextPage(stream, from, to, after) } : {}) }
    },
    async *watch(_cursor, signal) {
      if (mode !== 'pad') return
      const abort = signal ? AbortSignal.any([stop, signal]) : stop
      let after: number | undefined
      try {
        while (!abort.aborted) {
          const batch = after === undefined
            ? await read({ scope, op: 'events', since: since() }, abort)
            : await read({ scope, op: 'events', after }, abort)
          requireMatch(after === undefined || batch.sequence > after || (!batch.rows.length && batch.sequence === after))
          if (batch.rows.some(row => !rooms.get(refs.stream(row.room))?.conversation.members?.includes(refs.person(row.sender)))) {
            await refresh(abort)
          }
          const items = batch.rows.map(row => project(refs.stream(row.room), row))
          for (const item of items) {
            if (abort.aborted) return
            current()
            yield item
          }
          after = batch.sequence
          if (!items.length) await delay(1000, undefined, { signal: abort })
        }
      } catch { if (!abort.aborted) throw new Error('Local IM live feed unavailable.') }
    },
    historyHead: head,
    async verifyHistoryWindow(stream, owner, grant, first, last, matches) {
      if (!authorized(stream, owner, grant) || !position.safeParse(first).success ||
          !position.safeParse(last).success || last < first) return false
      try {
        const seen = new Set<Ref>()
        for (let start = first; start <= last; start += 100) {
          const batch = await windowRows(stream, start, Math.min(last, start + 99))
          for (const row of batch) {
            if (seen.has(row.id) || !matches(row)) return false
            seen.add(row.id)
          }
        }
        return await head(stream, owner, grant) === last
      } catch { return false }
    },
    async confirmMessages(owner, rows) {
      const visible = new Set<Ref>()
      if (owner !== refs.owner || mode === 'desktop') return visible
      try {
        const byStream = new Map<Ref, Map<number, Change>>()
        for (const row of rows) {
          const { roomId } = entry(row.stream).target
          requireMatch(row.cursor && row.cursor.length <= 2048)
          const [room, index, id] = cursor.parse(JSON.parse(row.cursor))
          requireMatch(room === roomId && id === row.id && row.kind === 'message.created')
          const group = byStream.get(row.stream) ?? new Map<number, Change>()
          requireMatch(!group.has(index))
          group.set(index, row)
          byStream.set(row.stream, group)
        }
        for (const [stream, group] of byStream) {
          const indices = [...group.keys()].sort((a, b) => a - b)
          for (const first of indices) {
            if (!group.has(first)) continue
            let last = first
            while (last - first < 99 && group.has(last + 1)) last++
            const batch = await windowRows(stream, first, last)
            for (const [offset, row] of batch.entries()) {
              const prior = group.get(first + offset)
              group.delete(first + offset)
              if (prior && row.cursor === prior.cursor && row.replyTo === prior.replyTo &&
                  row.conversationKind === prior.conversationKind && row.thread === prior.thread &&
                  matchesSourceMessage(prior, row)) visible.add(prior.id)
            }
          }
        }
        current()
        return visible
      } catch { return new Set() }
    },
  }
  return { archive, target: (stream: Ref) => rooms.get(stream)?.target, refresh }
}
