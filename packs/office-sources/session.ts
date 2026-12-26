import {
  matchesSourceMessage, plainText, sha256Hex, WatchCursorExpired,
  type Change, type Probe, type Ref, type SentRecord, type UserSessionConnector, type WriteResult,
} from '../../core/sdk/index.ts'

type Reader = Omit<UserSessionConnector, 'write' | 'reconcile'>
type ReadBack = () => Promise<Change | undefined>
type Delivery = (target: Ref, text: string, key: string, signal: AbortSignal, canWrite?: () => boolean) => Promise<ReadBack | null>
/** A claimed message is posted within seconds, unless the Mac slept in between. */
const sendWindowMs = 3_600_000
type Attempt = {
  target: Ref
  hash: string
  grant: string
  owner: Ref
  result: Promise<WriteResult>
  readBack?: ReadBack
}

function publicRow({ raw: _raw, ...row }: Change): Change { return row }

async function confirmFromHistory(reader: Reader, owner: Ref, rows: readonly Change[]): Promise<Set<Ref>> {
  const stream = rows[0]?.stream
  if (!stream || rows.some(row => row.stream !== stream)) return new Set()
  const session = await reader.me()
  if (session.owner !== owner) return new Set()
  const times = rows.map(row => row.occurredAt).sort()
  const expected = new Map(rows.map(row => [row.id, row]))
  const visible = new Set<Ref>()
  let page: string | undefined
  const seen = new Set<string>()
  do {
    const batch = await reader.backfill(stream, times[0]!, times.at(-1)!, page)
    if (batch.gaps.length) return new Set()
    for (const current of batch.items) {
      const prior = expected.get(current.id)
      if (prior && matchesSourceMessage(prior, current)) visible.add(prior.id)
    }
    page = batch.next
    if (page && seen.has(page)) return new Set()
    if (page) seen.add(page)
  } while (page && visible.size < expected.size)
  const current = await reader.me()
  return current.owner === owner && current.grantVersion === session.grantVersion ? visible : new Set()
}

export function officeSession({ reader, active, deliver, events }: {
  reader: Reader
  active: () => boolean
  deliver?: Delivery
  events?: Reader['watch']
}): UserSessionConnector {
  const attempts = new Map<string, Attempt>()
  const stop = new AbortController()

  function check() {
    if (stop.signal.aborted || !active()) throw new Error('Source account disconnected')
  }

  async function me() {
    check()
    const account = await reader.me()
    check()
    return account
  }

  async function current(entry: Attempt) {
    const account = await me()
    return account.owner === entry.owner && account.grantVersion === entry.grant
  }

  async function inspect(entry: Attempt): Promise<WriteResult> {
    try {
      if (!entry.readBack || !await current(entry)) return { state: 'unknown' }
      const row = await entry.readBack()
      if (delivered(row, entry.target, entry.owner, entry.hash) && await current(entry)) {
        return { state: 'confirmed', receipt: row.id, evidence: { kind: 'read_back', reference: row.id, version: entry.hash } }
      }
    } catch { return { state: 'unknown' } }
    return { state: 'unknown', evidence: { kind: 'provider_accepted' } }
  }

  function delivered(row: Change | undefined, target: Ref, owner: Ref, hash: string): row is Change {
    return row?.kind === 'message.created' && row.stream === target && !!row.isSelf && row.author === owner &&
      row.authorKind === 'human' && !!row.content && sha256Hex(plainText(row.content)) === hash
  }

  /** After a restart the receipt is gone. The owner's own message with the exact words since the claim answers instead. */
  async function lookUp({ target, op, grant, at }: SentRecord): Promise<WriteResult> {
    const account = await me()
    if (op.kind !== 'send' || account.grantVersion !== grant || await reader.resolve(target) !== target) throw new Error('Source cannot answer')
    const hash = sha256Hex(op.text)
    const from = new Date(at - 5000).toISOString(), to = new Date(at + sendWindowMs).toISOString()
    let page: string | undefined
    for (let i = 0; i < 10; i++) {
      const batch = await reader.backfill(target, from, to, page)
      const row = batch.items.find(item => delivered(item, target, account.owner, hash))
      if (row) {
        if ((await me()).grantVersion !== grant) throw new Error('Source account changed')
        return { state: 'confirmed', receipt: row.id, evidence: { kind: 'read_back', reference: row.id, version: hash } }
      }
      if (batch.gaps.length) throw new Error('Conversation history incomplete')
      if (!batch.next || batch.next === page) break
      page = batch.next
    }
    return { state: 'unknown' }
  }

  async function submit(entry: Attempt, text: string, key: string, post: Delivery, canWrite?: () => boolean): Promise<WriteResult> {
    try {
      const readBack = await post(entry.target, text, key, stop.signal, canWrite)
      if (!readBack) return { state: 'denied' }
      entry.readBack = readBack
      return await inspect(entry)
    } catch { return { state: 'unknown' } }
  }

  return {
    archiveAccess: 'private', ownerDeliveryEnabled: !!deliver,
    deliveryMode: reader.deliveryMode ?? 'push',
    watchResume: 'history',
    initialHistoryMs: reader.initialHistoryMs,
    ...(reader.readingEdits?.kind === 'creation-time' && { readingEdits: reader.readingEdits }),
    pollIntervalMs: reader.pollIntervalMs,
    me,
    async status() {
      if (stop.signal.aborted || !active()) return { link: 'revoked' }
      return reader.status()
    },
    resolve: async ref => active() ? reader.resolve(ref) : null,
    conversation: async ref => active() ? reader.conversation?.(ref) ?? null : null,
    participant: async ref => active() ? reader.participant?.(ref) ?? null : null,
    ...(reader.historyHead && {
      async historyHead(stream, owner, grant) {
        if (!active()) return null
        const head = await reader.historyHead?.(stream, owner, grant)
        return active() ? head ?? null : null
      },
    }),
    ...(reader.verifyHistoryWindow && {
      async verifyHistoryWindow(stream, owner, grant, first, last, matches) {
        if (!active()) return false
        const valid = await reader.verifyHistoryWindow?.(stream, owner, grant, first, last, row => active() && matches(publicRow(row)))
        return Boolean(valid) && active()
      },
    }),
    ...(reader.confirmHead && {
      async confirmHead(stream, row, to, owner, grant) {
        if (!active()) return false
        const confirmed = await reader.confirmHead?.(stream, row, to, owner, grant)
        return Boolean(confirmed) && active()
      },
    }),
    async confirmMessages(owner, rows) {
      try {
        check()
        const refs = await (reader.confirmMessages?.(owner, rows) ?? confirmFromHistory(reader, owner, rows))
        check()
        return refs
      } catch { return new Set() }
    },
    async streams(page, allHistory) {
      check()
      try {
        const result = await reader.streams(page, allHistory)
        check()
        return result
      } catch { throw new Error('Conversation directory unavailable') }
    },
    async probe(target, options): Promise<Probe> {
      if (stop.signal.aborted || !active() || !await reader.resolve(target)) return { live: 'none', history: 'none', actions: {} }
      const probe = await reader.probe(target, options)
      if (!deliver || stop.signal.aborted || probe.history === 'none' || !(await reader.conversation?.(target))) return probe
      return { ...probe, actions: { send: 'user' } }
    },
    async backfill(stream, from, to, page) {
      try {
        check()
        const batch = await reader.backfill(stream, from, to, page)
        check()
        return { ...batch, items: batch.items.map(publicRow) }
      } catch (error) {
        if (error instanceof WatchCursorExpired) throw new WatchCursorExpired()
        throw new Error('Conversation history unavailable')
      }
    },
    async *watch(cursor, signal) {
      const listening = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
      if (listening.aborted) return
      try {
        check()
        const stream = events ? events(cursor, listening) : reader.watch(cursor, listening)
        for await (const row of stream) {
          if (listening.aborted) return
          check()
          yield publicRow(row)
        }
      } catch (error) {
        if (listening.aborted) return
        if (error instanceof WatchCursorExpired) throw new WatchCursorExpired()
        throw new Error('Message stream interrupted')
      }
    },
    async write(target, op, key, grant, _audience, canWrite) {
      if (!deliver || stop.signal.aborted || !key?.trim() || !grant) return { state: 'denied' }
      if (op.kind !== 'send' || op.mentions?.length) return { state: 'unsupported' }
      const text = op.text
      if (!text.trim() || text.includes('\0')) return { state: 'denied' }
      try {
        const room = await reader.conversation?.(target)
        if (room?.ref !== target || room.kind === 'agent' || await reader.resolve(target) !== target) return { state: 'denied' }
        const member = await me()
        if (member.grantVersion !== grant) return { state: 'denied' }
        const hash = sha256Hex(text)
        const prior = attempts.get(key)
        if (prior) {
          return prior.hash === hash && prior.target === target && prior.grant === grant && prior.owner === member.owner
            ? prior.result : { state: 'denied' }
        }
        if (canWrite?.() === false) return { state: 'denied' }
        const entry: Attempt = { target, grant, hash, owner: member.owner, result: Promise.resolve({ state: 'unknown' }) }
        attempts.set(key, entry)
        entry.result = submit(entry, text, key, deliver, canWrite)
        const result = await entry.result
        if (result.state === 'denied') attempts.delete(key)
        return result
      } catch { return { state: 'denied' } }
    },
    async reconcile(key, sent) {
      const entry = attempts.get(key)
      if (sent) {
        const result = entry && (await entry.result).state === 'unknown' ? await inspect(entry) : await entry?.result
        return result && result.state !== 'unknown' ? result : lookUp(sent)
      }
      if (!entry || stop.signal.aborted) return { state: 'unknown' }
      const result = await entry.result
      if (result.state !== 'unknown') return await current(entry).catch(() => false) ? result : { state: 'unknown' }
      entry.result = inspect(entry)
      return entry.result
    },
    async close() { await this.revoke() },
    async revoke() {
      stop.abort()
      attempts.clear()
      await reader.revoke()
    },
  }
}
