import { createHash } from 'node:crypto'
import type { SourceService } from '../connectors/source-service.ts'
import type { ScenarioManifest } from '../extensions/scenario-manifest.ts'
import { parseRef, type Change } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { sessionId, type SessionMessage, type StreamSeed } from './model.ts'
import { contacts, directory, recent, type Room } from './archive.ts'

const platforms = new Map([
  ['feishu', 'Feishu'], ['slack', 'Slack'], ['telegram', 'Telegram'],
  ['dingtalk', 'DingTalk'], ['wechat', 'WeChat'], ['wecom', 'WeCom'],
])

type Account = { id: string; label: string; login: string }

function connection(owner: string, account: Account, pack: ScenarioManifest, surface: string, tenant = 'github.com'): StreamSeed {
  const { id, label, login } = account
  return {
    scenario: pack.id, kind: 'connection', key: [owner, id, tenant, login],
    source: { id, label }, title: label, surface, streams: [], authors: [], updatedAt: 0,
  }
}

function latestByRoom(store: Store, owner: string, rooms: Room[], mode: 'preview' | 'peer') {
  const result = new Map<Room, Omit<SessionMessage, 'name'>>()
  for (const { room, message } of recent(store, owner, rooms, mode)) {
    if (!result.has(room)) result.set(room, message)
  }
  return result
}

function members(room: Room, owner: string, last?: Pick<SessionMessage, 'author' | 'isSelf'>) {
  const { platform, tenant } = parseRef(room.conversation.ref)
  return new Set<string>(room.conversation.members?.filter(ref => {
    const part = parseRef(ref)
    return part.platform === platform && part.tenant === tenant && part.nativeId !== owner && ref !== owner
      && ref !== room.account && !(last?.isSelf && ref === last.author)
  }))
}

export function sessionStreams(store: Store, owner: string, sources?: Pick<SourceService, 'installed'>) {
  const available = sources?.installed() ?? []
  const archives = new Map(available.flatMap(c => c.archiveAs ? [[c.connectorId, c.archiveAs] as const] : []))
  const github = available.flatMap(c => c.platform === 'github' && c.phase === 'connected'
    ? [{ id: c.connectorId, label: c.account.label, login: c.account.id }] : [])
  return streamSeeds(store, owner, github, archives)
}

export function streamSeeds(
  store: Store,
  owner: string,
  githubConnections: readonly Account[] = [],
  archives: ReadonlyMap<string, string> = new Map(),
): StreamSeed[] {
  if (!owner) return []
  const registry = store.context.packRegistry
  const work = registry.manifest('work')
  const forge = registry.manifest('github')
  const review = forge?.sessions.find(s => s.kind === 'connection')
  if (!work && !review) return []
  const rooms = directory(store, owner)
  const { people, name } = contacts(store)
  const sources = new Map(registry.list().flatMap(pack =>
    pack.connectors?.map(entry => [entry.id, entry] as const) ?? []))
  const github = new Map(githubConnections.map(connection => [connection.id, connection]))
  const seeds = new Map<string, StreamSeed>()
  const latest = latestByRoom(store, owner, rooms, 'preview')
  const missing = rooms.filter(room => {
    const last = latest.get(room)
    if (!last?.isSelf) return false
    return room.conversation.kind === 'dm'
      ? members(room, owner, last).size !== 1
      : parseRef(room.conversation.ref).platform !== 'github'
  })
  const incoming = latestByRoom(store, owner, missing, 'peer')

  // The preview query uses the same (time, id) ordering as the transcript.
  for (const room of new Set([...latest.keys(), ...rooms])) {
    const { connector, account, conversation } = room
    const stream = conversation.ref
    const { platform, tenant, nativeId } = parseRef(stream)
    const last = latest.get(room)
    if (!last && (room.hasMessages || (account !== owner && parseRef(account).nativeId !== owner))) continue
    const source = sources.get(connector)
    let seed: StreamSeed
    if (platform === 'github') {
      if (conversation.kind !== 'group' || !forge || !review || !forge.sources.reads.includes(connector)) continue
      const login = parseRef(account).nativeId.toLowerCase()
      const connected = github.get(connector)
      if (connected && connected.login !== login) continue
      seed = connection(owner, connected ?? { id: connector, label: forge.name, login }, forge, review.surface, tenant)
    } else {
      if (!work || (!platforms.has(platform) && source?.kind !== 'im') ||
          !(work.sources.reads.includes('im.*') || work.sources.reads.includes(connector))) continue
      const label = source?.displayName || platforms.get(platform) || connector
      if (!last && conversation.members?.length && conversation.members.every(ref =>
        ref === account || (people.get(ref)?.kind ?? 'human') !== 'human')) continue
      const peers = members(room, owner, last)
      const author = last?.isSelf ? incoming.get(room)?.author : last?.author
      let peer: string | undefined
      if (conversation.kind === 'dm') {
        peer = author ?? (peers.size === 1 ? peers.values().next().value : undefined)
        if (!peer || (people.get(peer)?.kind ?? 'human') !== 'human') continue
      } else {
        for (const ref of peers) {
          if (people.get(ref)?.kind !== 'human') peers.delete(ref)
        }
        if (author) peers.add(author)
      }
      const title = (peer && name(room, peer)) || name(room, stream) || (peer ? parseRef(peer).nativeId : nativeId)
      const kind = peer ? 'person' : 'group'
      const definition = work.sessions.find(s => s.kind === kind)
      if (!definition) continue
      seed = {
        scenario: work.id, kind, key: [owner, archives.get(connector) ?? connector, account, peer ?? stream], readers: [connector],
        source: { id: connector, label }, title, surface: definition.surface,
        streams: [], authors: peer ? [peer] : [...peers], updatedAt: 0,
        ...(kind === 'group' && conversation.members && { memberCount: conversation.members.length }),
      }
    }
    const id = sessionId(seed)
    const current = seeds.get(id)
    if (current) {
      if (!current.streams.includes(stream)) current.streams.push(stream)
      if (current.readers && !current.readers.includes(connector)) current.readers.push(connector)
      continue
    }
    seed.streams.push(stream)
    if (last) {
      seed.updatedAt = last.at
      seed.subtitle = last.text.slice(0, 160)
    }
    seeds.set(id, seed)
  }
  const present = new Set<string>()
  for (const seed of seeds.values()) {
    if (seed.kind !== 'connection') continue
    seed.streams = [...new Set(seed.streams)]
    present.add(seed.source.id)
  }
  for (const source of github.values()) {
    if (present.has(source.id)) continue
    if (!forge || !review || !forge.sources.reads.includes(source.id)) continue
    const seed = connection(owner, source, forge, review.surface)
    seeds.set(sessionId(seed), seed)
  }
  return [...seeds.values()]
}

const detailLimit = 60

// Seek each alias once, then merge and de-duplicate independently for each session.
function* timelines(store: Store, owner: string, seeds: StreamSeed[], limit: number, unansweredSince?: string) {
  if (!seeds.length) return
  const streams = Map.groupBy(directory(store, owner, seeds.flatMap(s => s.streams)), room => String(room.conversation.ref))
  let maxReaders = 1
  const rooms = seeds.flatMap(seed => {
    const readers = seed.readers ?? [seed.source.id]
    if (seed.key[0] !== owner || !readers.includes(seed.source.id)) return []
    maxReaders = Math.max(maxReaders, readers.length)
    const seen = new Set<string>()
    return seed.streams.flatMap(stream => streams.get(stream) ?? []).filter(room => {
      if (!readers.includes(room.connector)) return false
      const { platform, tenant } = parseRef(room.conversation.ref)
      if (seed.kind === 'connection') return platform === 'github' && tenant === seed.key[2] && parseRef(room.account).nativeId.toLowerCase() === seed.key[3]
      return platform !== 'github' && room.account === seed.key[2]
    }).map(room => ({ ...room, seed, seen }))
  })
  const mode = seeds.length === 1 ? 'timeline' : 'batch'
  for (const item of recent(store, owner, rooms, mode, limit * maxReaders, unansweredSince)) {
    const { seen } = item.room
    if (seen.size >= limit || seen.has(item.message.id)) continue
    seen.add(item.message.id)
    yield item
  }
}

/** The session's messages, oldest first, each with the change it shows (an edited message's newest content).
 * With unansweredSince (epoch ms), only incoming messages sent or edited at or after that time. */
export function sessionChanges(
  store: Store, seed: StreamSeed, limit = detailLimit, unansweredSince?: number,
): { message: SessionMessage; change: Change }[] {
  const [owner] = seed.key
  const count = Math.floor(limit)
  if (!owner || !seed.streams.length || !Number.isSafeInteger(count) || count < 1) return []
  const timeline = [...timelines(store, owner, [seed], count,
    unansweredSince === undefined ? undefined : new Date(unansweredSince).toISOString())]
  if (!timeline.length) return []
  const { name } = contacts(store, timeline.map(({ message }) => message.author))
  return timeline.reverse().map(({ room, message, change }) => ({
    message: { ...message, name: name(room, message.author) || parseRef(message.author).nativeId }, change,
  }))
}

export function sessionMessages(store: Store, seed: StreamSeed, limit = detailLimit): SessionMessage[] {
  return sessionChanges(store, seed, limit).map(({ message }) => message)
}

export function sessionMessageDigests(
  store: Store, owner: string, seeds: readonly StreamSeed[],
  previous: ReadonlyMap<string, string>, changed?: ReadonlySet<string>,
) {
  const next = new Map<string, string>()
  const pending = new Map<StreamSeed, { id: string; hash: ReturnType<typeof createHash> }>()
  for (const seed of seeds) {
    const id = sessionId(seed)
    const saved = previous.get(id)
    if (saved && changed && !seed.streams.some(stream => changed.has(stream))) next.set(id, saved)
    else pending.set(seed, { id, hash: createHash('sha256') })
  }
  for (const { room, message } of timelines(store, owner, [...pending.keys()], detailLimit)) {
    pending.get(room.seed)?.hash.update(JSON.stringify(message))
  }
  for (const { id, hash } of pending.values()) next.set(id, hash.digest('hex'))
  return next
}
