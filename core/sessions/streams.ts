import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SourceDeclaration } from '../connectors/declarative-source-schema.ts'
import type { SourceService } from '../connectors/source-service.ts'
import type { ScenarioManifest } from '../extensions/scenario-manifest.ts'
import { formatRef, parseRef, type Change } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import { sessionId, type SessionMessage, type StreamSeed } from './model.ts'
import { contacts, directory, recent, type Room } from './archive.ts'

const DECLARED_STREAM_PREFIX = 'declared:'

function hasDeclaredSourceTables(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='declared_sources'").get())
}

function safeScenarioId(platform: string): string {
  const normalized = platform.toLowerCase().replace(/[^a-z0-9._-]/gu, '-')
  return /^[a-z0-9]/u.test(normalized) ? normalized : `src-${normalized || 'generic'}`
}

/**
 * F4 Generalized Session Projection:
 * Any declared / MCP / generic source declaring `sessionProjection` (or enabled in `declared_sources`)
 * produces first-class sidebar sessions without hardcoding `work` or `github`!
 */
function declaredSourceSeeds(store: Store, owner: string): StreamSeed[] {
  if (!hasDeclaredSourceTables(store.rawDb)) return []
  const rows = store.rawDb.prepare(`
    SELECT source_id, declaration_json, updated_at_ms
    FROM declared_sources
    WHERE owner = ? AND enabled = 1
    ORDER BY created_at_ms ASC, source_id ASC
  `).all(owner) as Array<{ source_id: string; declaration_json: string; updated_at_ms: number }>

  const seeds: StreamSeed[] = []
  const hasItems = Boolean(store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_items'").get())

  for (const row of rows) {
    let decl: SourceDeclaration
    try { decl = JSON.parse(String(row.declaration_json)) as SourceDeclaration } catch { continue }
    const projection = decl.sessionProjection
    if (!projection) continue

    const scenario = safeScenarioId(decl.platform)
    const unit = projection.unit
    if (unit === 'per-connection' || unit === 'singleton') {
      const latest = hasItems
        ? store.rawDb.prepare(`
            SELECT title, body, occurred_at_ms FROM source_items
            WHERE owner = ? AND source_id = ?
            ORDER BY occurred_at_ms DESC, item_id DESC LIMIT 1
          `).get(owner, decl.id) as { title?: string; body?: string; occurred_at_ms?: number } | undefined
        : undefined
      const streamToken = `${DECLARED_STREAM_PREFIX}${decl.id}`
      seeds.push({
        scenario,
        kind: 'connection',
        key: [owner, decl.id, unit, decl.id],
        source: { id: decl.id, label: decl.name },
        title: decl.name,
        ...(latest?.title ? { subtitle: String(latest.body || latest.title).slice(0, 160) } : {}),
        surface: projection.surface,
        streams: [streamToken],
        authors: [],
        updatedAt: Number(latest?.occurred_at_ms ?? row.updated_at_ms ?? 0),
      })
    } else if (hasItems) {
      const byCounterpart = unit === 'per-counterpart-per-source'
      const groups = (byCounterpart
        ? store.rawDb.prepare(`
            SELECT COALESCE(counterpart_ref, session_key) AS group_key,
                   MAX(occurred_at_ms) AS latest_at, COUNT(*) AS item_count
            FROM source_items
            WHERE owner = ? AND source_id = ?
            GROUP BY COALESCE(counterpart_ref, session_key)
            ORDER BY latest_at DESC
            LIMIT 100
          `).all(owner, decl.id)
        : store.rawDb.prepare(`
            SELECT session_key AS group_key, MAX(occurred_at_ms) AS latest_at, COUNT(*) AS item_count
            FROM source_items
            WHERE owner = ? AND source_id = ?
            GROUP BY session_key
            ORDER BY latest_at DESC
            LIMIT 100
          `).all(owner, decl.id)) as Array<{ group_key: string; latest_at: number; item_count: number }>
      for (const grp of groups) {
        const latest = (byCounterpart
          ? store.rawDb.prepare(`
              SELECT title, body, counterpart_ref FROM source_items
              WHERE owner = ? AND source_id = ? AND COALESCE(counterpart_ref, session_key) = ?
              ORDER BY occurred_at_ms DESC, item_id DESC LIMIT 1
            `).get(owner, decl.id, grp.group_key)
          : store.rawDb.prepare(`
              SELECT title, body, counterpart_ref FROM source_items
              WHERE owner = ? AND source_id = ? AND session_key = ?
              ORDER BY occurred_at_ms DESC, item_id DESC LIMIT 1
            `).get(owner, decl.id, grp.group_key)) as { title?: string; body?: string; counterpart_ref?: string } | undefined
        const streamToken = byCounterpart
          ? `${DECLARED_STREAM_PREFIX}${decl.id}@counterpart:${grp.group_key}`
          : `${DECLARED_STREAM_PREFIX}${decl.id}:${grp.group_key}`
        const kind = byCounterpart && latest?.counterpart_ref ? 'person' : 'connection'
        seeds.push({
          scenario,
          kind,
          key: [owner, decl.id, unit, grp.group_key],
          source: { id: decl.id, label: decl.name },
          title: byCounterpart && latest?.counterpart_ref
            ? `${decl.name} · ${latest.counterpart_ref}`.slice(0, 120)
            : (latest?.title ? `${decl.name} · ${latest.title}`.slice(0, 120) : `${decl.name} · ${grp.group_key}`),
          ...(latest?.body ? { subtitle: String(latest.body).slice(0, 160) } : {}),
          surface: projection.surface,
          streams: [streamToken],
          authors: latest?.counterpart_ref ? [String(latest.counterpart_ref)] : [],
          updatedAt: Number(grp.latest_at ?? row.updated_at_ms ?? 0),
        })
      }
    }
  }
  return seeds
}

function declaredSessionChanges(store: Store, owner: string, seed: StreamSeed, limit: number): { message: SessionMessage; change: Change }[] | null {
  const token = seed.streams[0]
  if (!token?.startsWith(DECLARED_STREAM_PREFIX)) return null
  if (!Boolean(store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_items'").get())) {
    return []
  }
  const rest = token.slice(DECLARED_STREAM_PREFIX.length)
  const cpMarker = '@counterpart:'
  const cpIdx = rest.indexOf(cpMarker)
  let rows: Array<Record<string, unknown>>
  let sourceId: string
  let sessionKey: string | null = null
  if (cpIdx >= 0) {
    sourceId = rest.slice(0, cpIdx)
    const groupKey = rest.slice(cpIdx + cpMarker.length)
    sessionKey = groupKey
    rows = store.rawDb.prepare(`
      SELECT * FROM source_items
      WHERE owner = ? AND source_id = ? AND COALESCE(counterpart_ref, session_key) = ?
      ORDER BY occurred_at_ms DESC, item_id DESC
      LIMIT ?
    `).all(owner, sourceId, groupKey, limit) as Array<Record<string, unknown>>
  } else {
    const sep = rest.indexOf(':')
    sourceId = sep >= 0 ? rest.slice(0, sep) : rest
    sessionKey = sep >= 0 ? rest.slice(sep + 1) : null
    rows = store.rawDb.prepare(`
      SELECT * FROM source_items
      WHERE owner = ? AND source_id = ? AND (? IS NULL OR session_key = ?)
      ORDER BY occurred_at_ms DESC, item_id DESC
      LIMIT ?
    `).all(owner, sourceId, sessionKey, sessionKey, limit) as Array<Record<string, unknown>>
  }

  const platform = seed.scenario.replace(/[^a-z0-9_-]/gu, '_') || 'source'
  return rows.reverse().map(r => {
    const itemId = String(r.item_id)
    const status = String(r.status)
    const title = String(r.title)
    const body = r.body != null ? String(r.body) : ''
    const ref = String(r.ref)
    const occurredAtMs = Number(r.occurred_at_ms)
    const text = body ? `[${status}] ${title}\n${body}` : `[${status}] ${title}`
    const authorId = r.counterpart_ref != null ? String(r.counterpart_ref) : sourceId
    const msgRef = formatRef({ platform, tenant: sourceId, kind: 'message', nativeId: itemId })
    const streamRef = formatRef({ platform, tenant: sourceId, kind: 'conversation', nativeId: sessionKey ?? sourceId })
    const authorRef = formatRef({ platform, tenant: sourceId, kind: 'participant', nativeId: authorId })
    const change: Change = {
      id: msgRef,
      stream: streamRef,
      kind: 'message.created',
      author: authorRef,
      authorKind: 'bot',
      isSelf: false,
      occurredAt: new Date(occurredAtMs).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
    }
    const message: SessionMessage = {
      id: msgRef,
      stream: streamRef,
      author: authorRef,
      name: authorId,
      text,
      isSelf: false,
      at: occurredAtMs,
      reference: ref,
    }
    return { message, change }
  })
}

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
  const platforms = registry.get('work')?.archivePlatforms
  const forge = registry.manifest('github')
  const review = forge?.sessions.find(s => s.kind === 'connection')
  // F4: Collect generalized pack manifests that declare connection/stream sessions beyond work/github.
  const customConnectionPacks = registry.list()
    .map(p => p.manifest)
    .filter((m): m is ScenarioManifest => Boolean(m && m.id !== 'work' && m.id !== 'github' && m.sessions.some(s => s.kind === 'connection')))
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
    } else if (work && (platforms?.has(platform) || source?.kind === 'im') &&
        (work.sources.reads.includes('im.*') || work.sources.reads.includes(connector))) {
      const label = source?.displayName || platforms?.get(platform) || connector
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
    } else {
      // F4: Generalized non-IM / non-GitHub connector session projection (calendar, mail, custom packs).
      const matchedPack = customConnectionPacks.find(m => m.sources.reads.includes(connector))
      const sessionDef = matchedPack?.sessions.find(s => s.kind === 'connection')
      const scenario = matchedPack?.id ?? safeScenarioId(platform)
      const surface = sessionDef?.surface ?? 'builtin:feed'
      const label = source?.displayName || matchedPack?.name || connector
      const login = parseRef(account).nativeId.toLowerCase()
      seed = {
        scenario, kind: 'connection', key: [owner, connector, tenant, login], readers: [connector],
        source: { id: connector, label }, title: conversation.title || label, surface,
        streams: [], authors: [], updatedAt: 0,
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
  // F4: Append first-class sessions declared by any MCP / generic / declarative / built-in source.
  const hasGithubConnection = [...seeds.values()].some(s => s.scenario === 'github' && s.kind === 'connection')
  for (const seed of declaredSourceSeeds(store, owner)) {
    if (seed.scenario === 'github' && seed.kind === 'connection' && hasGithubConnection) continue
    const id = sessionId(seed)
    if (!seeds.has(id)) seeds.set(id, seed)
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
      // F4: Generalized connection timeline matching (supports github, calendar, mail, and any custom pack).
      if (seed.kind === 'connection') return tenant === seed.key[2] && parseRef(room.account).nativeId.toLowerCase() === seed.key[3]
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
  const declared = declaredSessionChanges(store, owner, seed, count)
  if (declared !== null) {
    return unansweredSince === undefined
      ? declared
      : declared.filter(({ message }) => message.at >= unansweredSince)
  }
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
  const standardSeeds: StreamSeed[] = []
  for (const seed of pending.keys()) {
    const declared = declaredSessionChanges(store, owner, seed, detailLimit)
    if (declared !== null) {
      const target = pending.get(seed)!
      for (const { message } of declared) target.hash.update(JSON.stringify(message))
    } else {
      standardSeeds.push(seed)
    }
  }
  for (const { room, message } of timelines(store, owner, standardSeeds, detailLimit)) {
    pending.get(room.seed)?.hash.update(JSON.stringify(message))
  }
  for (const { id, hash } of pending.values()) next.set(id, hash.digest('hex'))
  return next
}
