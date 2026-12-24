import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  type Change,
  type Clock,
  type ConnectorSetup,
  ConnectorSetupError,
  type Conversation,
  defineSource,
  formatRef,
  type Link,
  type Page,
  type Probe,
  type Ref,
  type SourceAdapter,
  type SourcePerception,
  type UserSessionConnector,
  type WriteResult,
} from '../../core/sdk/index.ts'
import { assertSafePackRemoteUrl } from './safety.ts'

const execFileAsync = promisify(execFile)
const MAIL_VAULT_KEY = 'mail/config'

export interface MailMessageItem {
  readonly id: string
  readonly threadId: string
  readonly subject: string
  readonly from: string
  readonly to: readonly string[]
  readonly snippet: string
  readonly receivedAtIso: string
  readonly unread: boolean
  readonly replied: boolean
  readonly archived: boolean
  readonly lifecycleStatus: 'new' | 'progressed' | 'resolved'
}

export interface MailMessagePage {
  readonly items: readonly MailMessageItem[]
  readonly nextCursor?: string
  readonly truncated?: boolean
}

export interface MailReaderTransport {
  listMessages(fromMs: number, toMs: number): Promise<readonly MailMessageItem[]>
  listMessagesPage?(fromMs: number, toMs: number, cursor?: string): Promise<MailMessagePage>
  getMessagesByIds?(ids: readonly string[]): Promise<readonly MailMessageItem[]>
}

export interface MailTrackedState {
  readonly messageId: string
  readonly threadId: string
  readonly rev: string
  readonly receivedAtMs: number
  readonly unread: boolean
  readonly replied: boolean
  readonly archived: boolean
  readonly lifecycleStatus: MailMessageItem['lifecycleStatus']
  readonly transitionSeq: number
}

export interface MailStateStore {
  load(grantVersion: string): readonly MailTrackedState[]
  save(grantVersion: string, entries: readonly MailTrackedState[]): void
  remove(grantVersion: string, messageIds: readonly string[]): void
}

export function deriveThreadLifecycleStatus(messages: readonly Pick<MailTrackedState, 'unread' | 'replied' | 'archived'>[]): MailMessageItem['lifecycleStatus'] {
  if (messages.some(m => m.unread && !m.archived)) return 'new'
  if (messages.some(m => !m.replied && !m.archived)) return 'progressed'
  return 'resolved'
}

export function deriveMailLifecycleStatus(flags: { unread: boolean; replied: boolean; archived: boolean }): MailMessageItem['lifecycleStatus'] {
  if (flags.archived || flags.replied) return 'resolved'
  return flags.unread ? 'new' : 'progressed'
}

function parseJmapEmailRecords(list: readonly Record<string, unknown>[], fallbackIso: string): MailMessageItem[] {
  const out: MailMessageItem[] = []
  for (const raw of list) {
    const keywords = (raw.keywords && typeof raw.keywords === 'object' ? raw.keywords : {}) as Record<string, boolean>
    const unread = !keywords.$seen
    const replied = Boolean(keywords.$answered)
    const archived = Boolean(keywords.$archived)
    const fromList = Array.isArray(raw.from) ? raw.from as Array<{ email?: string; name?: string }> : []
    const toList = Array.isArray(raw.to) ? raw.to as Array<{ email?: string }> : []
    const id = String(raw.id ?? '')
    if (!id) continue
    out.push({
      id,
      threadId: String(raw.threadId ?? raw.id ?? ''),
      subject: String(raw.subject ?? '(No subject)'),
      from: fromList[0]?.email || fromList[0]?.name || 'unknown',
      to: toList.map(t => t.email ?? '').filter(Boolean),
      snippet: String(raw.preview ?? '').slice(0, 512),
      receivedAtIso: String(raw.receivedAt ?? fallbackIso),
      unread,
      replied,
      archived,
      lifecycleStatus: deriveMailLifecycleStatus({ unread, replied, archived }),
    })
  }
  return out
}

/**
 * RFC 8620 JMAP read-only mail transport (SSRF-safe, same-origin apiUrl enforcement,
 * redirect-disabled, cursor continuation pagination, flag refresh by ID, and strict JMAP error propagation).
 */
export function createJmapMailTransport(opts: {
  readonly sessionUrl: string
  readonly bearerToken: string
  readonly fetchFn?: typeof fetch
}): MailReaderTransport {
  const fetchFn = opts.fetchFn ?? fetch
  const headers = {
    Authorization: `Bearer ${opts.bearerToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }

  async function resolveSession(): Promise<{ safeApiUrl: URL; accountId: string }> {
    const safeSessionUrl = assertSafePackRemoteUrl(opts.sessionUrl)
    const sessionRes = await fetchFn(safeSessionUrl.toString(), { headers, redirect: 'error' })
    if (sessionRes.status >= 300 && sessionRes.status < 400) {
      throw new Error(`JMAP session rejected redirect HTTP ${sessionRes.status}`)
    }
    if (!sessionRes.ok) throw new Error(`JMAP session HTTP ${sessionRes.status}`)
    const session = await sessionRes.json() as {
      apiUrl?: string
      primaryAccounts?: Record<string, string>
    }
    const rawApiUrl = session.apiUrl
    const accountId = session.primaryAccounts?.['urn:ietf:params:jmap:mail']
    if (!rawApiUrl || !accountId) throw new Error('JMAP session missing mail apiUrl or primaryAccount')
    // Security: verify apiUrl is HTTPS and same-origin as sessionUrl before sending Bearer token!
    const safeApiUrl = assertSafePackRemoteUrl(rawApiUrl, { allowedOrigin: safeSessionUrl.origin })
    return { safeApiUrl, accountId }
  }

  async function callRpc(safeApiUrl: URL, methodCalls: unknown[]): Promise<Array<[string, Record<string, unknown>, string]>> {
    const rpcRes = await fetchFn(safeApiUrl.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls,
      }),
      redirect: 'error',
    })
    if (rpcRes.status >= 300 && rpcRes.status < 400) {
      throw new Error(`JMAP Email/get rejected redirect HTTP ${rpcRes.status}`)
    }
    if (!rpcRes.ok) throw new Error(`JMAP Email/get HTTP ${rpcRes.status}`)
    const rpc = await rpcRes.json() as { methodResponses?: Array<[string, Record<string, unknown>, string]> }
    const responses = rpc.methodResponses ?? []
    const errTuple = responses.find(([name]) => name === 'error')
    if (errTuple) {
      const errType = String(errTuple[1]?.type ?? 'serverFail')
      const errDesc = typeof errTuple[1]?.description === 'string' ? `: ${errTuple[1].description}` : ''
      throw new Error(`JMAP method error (${errType}${errDesc})`)
    }
    return responses
  }

  const listMessagesPage = async (fromMs: number, toMs: number, cursor?: string): Promise<MailMessagePage> => {
    const startPos = cursor !== undefined ? Number(cursor) : 0
    if (!Number.isSafeInteger(startPos) || startPos < 0) {
      throw new Error('Invalid JMAP pagination cursor')
    }
    const { safeApiUrl, accountId } = await resolveSession()
    const PAGE_SIZE = 100
    const MAX_PAGES = 10
    const collected: MailMessageItem[] = []
    let position = startPos
    let exhausted = false
    let stalledWithRemaining = false

    for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
      const responses = await callRpc(safeApiUrl, [
        ['Email/query', {
          accountId,
          filter: { after: new Date(fromMs).toISOString(), before: new Date(toMs).toISOString() },
          sort: [{ property: 'receivedAt', isAscending: false }],
          position,
          limit: PAGE_SIZE,
        }, 'q1'],
        ['Email/get', {
          accountId,
          '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' },
          properties: ['id', 'threadId', 'subject', 'from', 'to', 'preview', 'receivedAt', 'keywords'],
        }, 'g1'],
      ])
      const queryReply = responses.find(([name]) => name === 'Email/query')?.[1]
      const getReply = responses.find(([name]) => name === 'Email/get')?.[1]
      if (!queryReply || !getReply) {
        throw new Error('JMAP response missing Email/query or Email/get result')
      }
      const queryIds = Array.isArray(queryReply.ids) ? queryReply.ids : []
      const list = Array.isArray(getReply.list) ? getReply.list as Array<Record<string, unknown>> : []
      collected.push(...parseJmapEmailRecords(list, new Date(toMs).toISOString()))
      const total = typeof queryReply.total === 'number' ? queryReply.total : undefined
      position += queryIds.length
      if (queryIds.length === 0) {
        if (total !== undefined && position < total) stalledWithRemaining = true
        else exhausted = true
        break
      }
      if ((total !== undefined && position >= total) || (total === undefined && queryIds.length < PAGE_SIZE)) {
        exhausted = true
        break
      }
    }
    if (stalledWithRemaining) {
      return { items: collected, truncated: true }
    }
    if (!exhausted) {
      return { items: collected, nextCursor: String(position), truncated: true }
    }
    return { items: collected, truncated: false }
  }

  return {
    listMessagesPage,
    async listMessages(fromMs, toMs) {
      const all: MailMessageItem[] = []
      let cursor: string | undefined
      const MAX_BATCHES = 50
      for (let i = 0; i < MAX_BATCHES; i++) {
        const page = await listMessagesPage(fromMs, toMs, cursor)
        all.push(...page.items)
        if (!page.nextCursor) {
          if (page.truncated) throw new Error('JMAP pagination truncated before exhaustion')
          return all
        }
        cursor = page.nextCursor
      }
      throw new Error('JMAP pagination exceeded safety limit')
    },
    async getMessagesByIds(ids) {
      if (ids.length === 0) return []
      const { safeApiUrl, accountId } = await resolveSession()
      const collected: MailMessageItem[] = []
      const nowIso = new Date().toISOString()
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100)
        const responses = await callRpc(safeApiUrl, [
          ['Email/get', {
            accountId,
            ids: chunk,
            properties: ['id', 'threadId', 'subject', 'from', 'to', 'preview', 'receivedAt', 'keywords'],
          }, 'g1'],
        ])
        const getReply = responses.find(([name]) => name === 'Email/get')?.[1]
        if (!getReply) continue
        const list = Array.isArray(getReply.list) ? getReply.list as Array<Record<string, unknown>> : []
        collected.push(...parseJmapEmailRecords(list, nowIso))
      }
      return collected
    },
  }
}

/** Read-only IMAP CLI transport backed by `himalaya` with multi-page continuation pagination. */
export function createHimalayaMailTransport(
  account?: string,
  execFn: (file: string, args: readonly string[], opts: { encoding: 'utf8'; timeout: number }) => Promise<{ stdout: string }> = execFileAsync,
): MailReaderTransport {
  const listMessagesPage = async (fromMs: number, toMs: number, cursor?: string): Promise<MailMessagePage> => {
    const startPage = cursor !== undefined ? Number(cursor) : 1
    if (!Number.isSafeInteger(startPage) || startPage < 1) {
      throw new Error('Invalid himalaya pagination cursor')
    }
    const PAGE_SIZE = 50
    const MAX_PAGES = 10
    const collected: MailMessageItem[] = []
    const seenIds = new Set<string>()
    let exhausted = false
    for (let offset = 0; offset < MAX_PAGES; offset++) {
      const page = startPage + offset
      const args = [
        'envelope', 'list', '--output', 'json',
        '--page', String(page), '--page-size', String(PAGE_SIZE),
        ...(account ? ['--account', account] : []),
      ]
      const { stdout } = await execFn('himalaya', args, { encoding: 'utf8', timeout: 15_000 })
      const rows = JSON.parse(stdout) as Array<Record<string, unknown>>
      if (!Array.isArray(rows) || rows.length === 0) { exhausted = true; break }
      let crossedFrom = false
      for (const raw of rows) {
        const flags = Array.isArray(raw.flags) ? raw.flags.map(f => String(f).toLowerCase()) : []
        const unread = !flags.includes('seen')
        const replied = flags.includes('answered')
        const archived = flags.includes('archived')
        const dateStr = String(raw.date ?? new Date(toMs).toISOString())
        const parsedMs = Date.parse(dateStr)
        const receivedAtMs = Number.isFinite(parsedMs) ? parsedMs : toMs
        if (receivedAtMs < fromMs) { crossedFrom = true; continue }
        if (receivedAtMs > toMs) continue
        const id = String(raw.id ?? '')
        if (!id || seenIds.has(id)) continue
        seenIds.add(id)
        const sender = raw.from && typeof raw.from === 'object'
          ? String((raw.from as { addr?: string; name?: string }).addr ?? (raw.from as { name?: string }).name ?? 'unknown')
          : String(raw.from ?? 'unknown')
        collected.push({
          id,
          threadId: String(raw.thread_id ?? raw.id ?? ''),
          subject: String(raw.subject ?? '(No subject)'),
          from: sender,
          to: [],
          snippet: String(raw.subject ?? ''),
          receivedAtIso: new Date(receivedAtMs).toISOString(),
          unread,
          replied,
          archived,
          lifecycleStatus: deriveMailLifecycleStatus({ unread, replied, archived }),
        })
      }
      if (rows.length < PAGE_SIZE || crossedFrom) { exhausted = true; break }
    }
    return exhausted
      ? { items: collected, truncated: false }
      : { items: collected, nextCursor: String(startPage + MAX_PAGES), truncated: true }
  }
  return {
    listMessagesPage,
    async listMessages(fromMs, toMs) {
      const all: MailMessageItem[] = []
      let cursor: string | undefined
      for (let i = 0; i < 20; i++) {
        const page = await listMessagesPage(fromMs, toMs, cursor)
        all.push(...page.items)
        if (!page.nextCursor) return all
        cursor = page.nextCursor
      }
      return all
    },
    async getMessagesByIds(ids) {
      if (ids.length === 0) return []
      const wanted = new Set(ids)
      const found: MailMessageItem[] = []
      const seenPageIds = new Set<string>()
      const PAGE_SIZE = 100
      for (let page = 1; wanted.size > 0; page++) {
        const args = [
          'envelope', 'list', '--output', 'json',
          '--page', String(page), '--page-size', String(PAGE_SIZE),
          ...(account ? ['--account', account] : []),
        ]
        const { stdout } = await execFn('himalaya', args, { encoding: 'utf8', timeout: 15_000 })
        const rows = JSON.parse(stdout) as Array<Record<string, unknown>>
        if (!Array.isArray(rows) || rows.length === 0) break
        let sawNewRow = false
        for (const raw of rows) {
          const id = String(raw.id ?? '')
          if (!id) continue
          if (!seenPageIds.has(id)) {
            seenPageIds.add(id)
            sawNewRow = true
          }
          if (!wanted.has(id)) continue
          wanted.delete(id)
          const flags = Array.isArray(raw.flags) ? raw.flags.map(f => String(f).toLowerCase()) : []
          const unread = !flags.includes('seen')
          const replied = flags.includes('answered')
          const archived = flags.includes('archived')
          const parsedMs = Date.parse(String(raw.date ?? ''))
          const receivedAtMs = Number.isFinite(parsedMs) ? parsedMs : Date.now()
          const sender = raw.from && typeof raw.from === 'object'
            ? String((raw.from as { addr?: string; name?: string }).addr ?? (raw.from as { name?: string }).name ?? 'unknown')
            : String(raw.from ?? 'unknown')
          found.push({
            id,
            threadId: String(raw.thread_id ?? raw.id ?? ''),
            subject: String(raw.subject ?? '(No subject)'),
            from: sender,
            to: [],
            snippet: String(raw.subject ?? ''),
            receivedAtIso: new Date(receivedAtMs).toISOString(),
            unread,
            replied,
            archived,
            lifecycleStatus: deriveMailLifecycleStatus({ unread, replied, archived }),
          })
        }
        if (rows.length < PAGE_SIZE || !sawNewRow) break
      }
      return found
    },
  }
}

export const MAIL_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'mail.imap',
  platform: 'mail',
  name: 'Mail (JMAP / IMAP Read)',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    {
      key: 'protocol',
      label: 'Mail protocol',
      kind: 'select',
      required: true,
      secret: false,
      defaultValue: 'jmap',
      options: [
        { value: 'jmap', label: 'JMAP (Fastmail / Stalwart / Cyrus)' },
        { value: 'imap_cli', label: 'IMAP via himalaya CLI' },
      ],
    },
    { key: 'accountEmail', label: 'Email address', kind: 'text', required: true, secret: false, placeholder: 'you@example.com' },
    { key: 'sessionUrl', label: 'JMAP Session URL', kind: 'url', required: false, secret: false, placeholder: 'https://api.fastmail.com/jmap/session' },
    { key: 'token', label: 'API / App Token', kind: 'secret', required: false, secret: true },
    { key: 'localOnly', label: 'Local-only privacy mode', kind: 'boolean', required: false, secret: false, defaultValue: false },
  ],
  itemSchema: {
    idField: 'id',
    statusField: 'lifecycleStatus',
    refField: 'threadId',
    titleField: 'subject',
    bodyField: 'snippet',
    occurredAtField: 'receivedAtIso',
    counterpartField: 'from',
  },
  risk: {
    level: 'medium',
    readOnly: true,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Read-only access to inbox threads via JMAP or local IMAP CLI. Credentials stay strictly in SecretVault.',
  },
  trusted: false,
  localOnly: false,
  pollIntervalMs: 120_000,
  sessionProjection: {
    unit: 'per-connection',
    surface: 'builtin:feed',
    supportsOutboundReply: false,
    supportedActions: [],
  },
}

const mailConfigSchema = z.object({
  protocol: z.enum(['jmap', 'imap_cli']),
  accountEmail: z.string().trim().min(3).max(256),
  sessionUrl: z.string().url().optional(),
  token: z.string().trim().min(1).optional(),
  himalayaAccount: z.string().trim().min(1).optional(),
  localOnly: z.boolean().default(false),
}).strict()

export class MailReadConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly deliveryMode = 'poll' as const
  readonly pollIntervalMs = 120_000
  readonly initialHistoryMs = 14 * 86_400_000
  readonly canonicalSourceId = 'mail.imap' as const
  readonly declaration = MAIL_SOURCE_DECLARATION
  readonly localOnly: boolean
  private readonly ownerRef: Ref
  private readonly streamRef: Ref
  private readonly grantVersion: string
  private readonly label: string
  private readonly transport: MailReaderTransport
  private readonly clock: Clock
  private readonly trackedMessages = new Map<string, MailTrackedState>()
  private readonly pendingByChangeId = new Map<Ref, MailTrackedState>()
  private readonly priorByChangeId = new Map<Ref, MailTrackedState>()
  private stateStore?: MailStateStore
  private stateHydrated = false
  private revoked = false

  constructor(opts: {
    readonly accountEmail: string
    readonly transport: MailReaderTransport
    readonly clock: Clock
    readonly localOnly?: boolean
    readonly stateStore?: MailStateStore
  }) {
    this.label = `Mail · ${opts.accountEmail}`
    this.transport = opts.transport
    this.clock = opts.clock
    this.localOnly = Boolean(opts.localOnly)
    this.stateStore = opts.stateStore
    const id = opts.accountEmail.toLowerCase()
    this.ownerRef = formatRef({ platform: 'mail', tenant: 'imap', kind: 'participant', nativeId: id })
    this.streamRef = formatRef({ platform: 'mail', tenant: 'imap', kind: 'conversation', nativeId: id })
    this.grantVersion = createHash('sha256').update(JSON.stringify(['mail', id])).digest('hex').slice(0, 24)
  }

  attachStateStore(store: MailStateStore): void {
    this.stateStore = store
    this.stateHydrated = false
  }

  private hydrateState(): void {
    if (this.stateHydrated || !this.stateStore) return
    this.stateHydrated = true
    for (const st of this.stateStore.load(this.grantVersion)) {
      if (st?.messageId) this.trackedMessages.set(st.messageId, st)
    }
  }

  /** B6/F7 (#2/#5/#16): Discard ONLY newly pending (uncommitted) states — NEVER delete previously committed tracked messages! */
  discardUncommittedChanges(ids: readonly Ref[]): void {
    for (const id of ids) {
      const pending = this.pendingByChangeId.get(id)
      this.pendingByChangeId.delete(id)
      if (!pending || this.stateStore) continue
      // Standalone mode (without durable stateStore): restore prior committed snapshot or remove if newly introduced.
      const prev = this.priorByChangeId.get(id)
      this.priorByChangeId.delete(id)
      if (prev) this.trackedMessages.set(pending.messageId, prev)
      else this.trackedMessages.delete(pending.messageId)
    }
  }

  /** Persist ONLY committed message states to durable per-grant storage inside the checkpoint transaction (#2/#5/#16). */
  commitObservedChanges(ids: readonly Ref[]): void {
    const committed: MailTrackedState[] = []
    for (const id of ids) {
      const st = this.pendingByChangeId.get(id)
      if (!st) continue
      this.pendingByChangeId.delete(id)
      this.priorByChangeId.delete(id)
      committed.push(st)
    }
    if (committed.length === 0) return
    // Write durable state FIRST so a SQLite failure aborts the enclosing transaction before mutating in-memory tracking!
    this.stateStore?.save(this.grantVersion, committed)
    for (const st of committed) this.trackedMessages.set(st.messageId, st)
  }

  async me() {
    if (this.revoked) throw new Error('Mail source revoked')
    return { owner: this.ownerRef, grantVersion: this.grantVersion }
  }

  async status(): Promise<{ link: Link }> {
    return { link: this.revoked ? 'revoked' : 'online' }
  }

  async resolve(alias: Ref): Promise<Ref | null> {
    return alias === this.streamRef ? this.streamRef : null
  }

  async streams(): Promise<Page<Ref>> {
    await this.me()
    return { items: [this.streamRef], gaps: [] }
  }

  async conversation(ref: Ref): Promise<Conversation | null> {
    return ref === this.streamRef ? { ref, kind: 'group', title: this.label } : null
  }

  async probe(ref: Ref): Promise<Probe> {
    return ref === this.streamRef
      ? { live: 'poll', history: 'range', actions: {} }
      : { live: 'none', history: 'none', actions: {} }
  }

  async *watch(): AsyncIterable<Change> {}

  async backfill(stream: Ref, from: string, to: string, page?: string): Promise<Page<Change>> {
    await this.me()
    if (stream !== this.streamRef) return { items: [], gaps: [] }
    this.hydrateState()
    const fromMs = Date.parse(from)
    const toMs = Date.parse(to)
    const pageResult: MailMessagePage = this.transport.listMessagesPage
      ? await this.transport.listMessagesPage(fromMs, toMs, page)
      : { items: await this.transport.listMessages(fromMs, toMs) }

    const mergedById = new Map<string, MailMessageItem>()
    for (const m of pageResult.items) mergedById.set(m.id, m)

    // F7 (#16): Refresh flags on ALL durably tracked messages for this grant (even after restart or resolved->unread reversal!).
    if (!page && this.trackedMessages.size > 0) {
      const trackedIds = [...this.trackedMessages.keys()]
      let refreshed: readonly MailMessageItem[] = []
      if (this.transport.getMessagesByIds) {
        refreshed = await this.transport.getMessagesByIds(trackedIds).catch(() => [])
      } else if (!this.transport.listMessagesPage) {
        const earliestTracked = Math.min(...[...this.trackedMessages.values()].map(v => v.receivedAtMs))
        if (Number.isFinite(earliestTracked) && earliestTracked < fromMs) {
          const wider = await this.transport.listMessages(earliestTracked, toMs).catch(() => [])
          refreshed = wider.filter(m => this.trackedMessages.has(m.id))
        }
      }
      for (const m of refreshed) {
        if (!mergedById.has(m.id)) mergedById.set(m.id, m)
      }
    }

    // Build complete per-thread state snapshot (tracked + current batch) so an older answered email
    // NEVER falsely resolves a thread that contains a newer unread email (#16)!
    const threadStates = new Map<string, Map<string, Pick<MailTrackedState, 'unread' | 'replied' | 'archived'>>>()
    for (const st of this.trackedMessages.values()) {
      let byMsg = threadStates.get(st.threadId)
      if (!byMsg) { byMsg = new Map(); threadStates.set(st.threadId, byMsg) }
      byMsg.set(st.messageId, st)
    }
    for (const m of mergedById.values()) {
      let byMsg = threadStates.get(m.threadId)
      if (!byMsg) { byMsg = new Map(); threadStates.set(m.threadId, byMsg) }
      byMsg.set(m.id, m)
    }

    const items: Change[] = []
    for (const m of mergedById.values()) {
      const threadMsgs = [...(threadStates.get(m.threadId)?.values() ?? [m])]
      const threadLifecycle = deriveThreadLifecycleStatus(threadMsgs)
      const rev = createHash('sha256')
        .update(JSON.stringify([m.lifecycleStatus, threadLifecycle, m.unread, m.replied, m.archived, m.subject]))
        .digest('hex')
        .slice(0, 12)
      const prev = this.trackedMessages.get(m.id)
      const changed = !prev || prev.rev !== rev
      const transitionSeq = prev ? (changed ? prev.transitionSeq + 1 : prev.transitionSeq) : 1
      const receivedAtMs = Date.parse(m.receivedAtIso) || toMs
      const occurredAt = prev && changed
        ? new Date(Math.max(receivedAtMs, toMs)).toISOString()
        : m.receivedAtIso
      const nextState: MailTrackedState = {
        messageId: m.id,
        threadId: m.threadId,
        rev,
        receivedAtMs,
        unread: m.unread,
        replied: m.replied,
        archived: m.archived,
        lifecycleStatus: m.lifecycleStatus,
        transitionSeq,
      }
      const changeId = formatRef({ platform: 'mail', tenant: 'imap', kind: 'message', nativeId: `${m.id}@t${transitionSeq}:${rev}` })
      this.pendingByChangeId.set(changeId, nextState)
      if (prev) this.priorByChangeId.set(changeId, prev)
      // When used standalone without SourceRunner calling commitObservedChanges, keep bounded in-memory tracking updated;
      // SourceRunner will prune discarded capped items via discardUncommittedChanges and persist committed items via commitObservedChanges.
      if (!this.stateStore) {
        if (!this.trackedMessages.has(m.id) && this.trackedMessages.size >= 500) {
          const oldestKey = this.trackedMessages.keys().next().value
          if (oldestKey !== undefined) this.trackedMessages.delete(oldestKey)
        }
        this.trackedMessages.set(m.id, nextState)
      }
      items.push({
        id: changeId,
        stream: this.streamRef,
        kind: 'source.observed',
        author: formatRef({ platform: 'mail', tenant: 'imap', kind: 'participant', nativeId: m.from.toLowerCase() }),
        authorKind: 'human',
        isSelf: false,
        occurredAt,
        conversationKind: 'group',
        content: { blocks: [{ type: 'system', text: JSON.stringify({ ...m, lifecycleStatus: threadLifecycle, messageLifecycleStatus: m.lifecycleStatus }) }] },
      })
    }
    const gaps = !pageResult.nextCursor && pageResult.truncated
      ? [{ from, to, reason: 'mail_history_truncated' }]
      : []
    return {
      items,
      gaps,
      ...(pageResult.nextCursor ? { next: pageResult.nextCursor } : {}),
    }
  }

  projectPerception(change: Readonly<Change>): SourcePerception | null {
    const block = change.content?.blocks[0]
    if (change.kind !== 'source.observed' || block?.type !== 'system') return null
    let m: MailMessageItem
    try { m = JSON.parse(block.text) as MailMessageItem } catch { return null }
    return {
      kind: 'artifact',
      artifactKind: 'signal',
      artifactKey: `mail:thread:${m.threadId}`,
      title: m.subject,
      summary: `${m.from}: ${m.snippet}`,
      state: m.lifecycleStatus === 'resolved' ? 'closed' : m.lifecycleStatus === 'progressed' ? 'updated' : 'open',
      audienceScope: this.localOnly ? 'local_private' : 'system:mail',
      authorId: change.author,
      explicitRefs: [`mail:thread:${m.threadId}`, `mail:msg:${m.id}`],
      sensitivity: this.localOnly ? 'l4' : 'normal',
      attributes: {
        id: m.id,
        threadId: m.threadId,
        from: m.from,
        unread: m.unread,
        replied: m.replied,
        archived: m.archived,
        lifecycleStatus: m.lifecycleStatus,
      },
    }
  }

  async write(): Promise<WriteResult> { return { state: 'unsupported' } }
  async reconcile(): Promise<WriteResult> { return { state: 'unsupported' } }
  async revoke() { this.revoked = true }
}

export function createMailSource(opts: {
  readonly transport?: MailReaderTransport
  readonly fetchFn?: typeof fetch
} = {}): SourceAdapter {
  const setup: ConnectorSetup = {
    connectorId: 'mail-read',
    account(vault) {
      const raw = vault.getSecret(MAIL_VAULT_KEY)
      if (!raw) return null
      try {
        const cfg = mailConfigSchema.parse(JSON.parse(raw))
        return { id: cfg.accountEmail.toLowerCase(), label: `Mail · ${cfg.accountEmail}` }
      } catch { return null }
    },
    async submit(input, { vault }) {
      const cleaned = input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(
            Object.entries(input as Record<string, unknown>)
              .filter(([k, v]) => k !== 'step' && !(typeof v === 'string' && v.trim() === ''))
              .map(([k, v]) => [k, k === 'localOnly' && typeof v === 'string' ? v === 'true' : v]),
          )
        : input
      const parsed = mailConfigSchema.safeParse(cleaned)
      if (!parsed.success) {
        return {
          state: 'input_required',
          step: 'configure',
          fields: [
            { name: 'protocol', label: 'Protocol (jmap | imap_cli)', secret: false, placeholder: 'jmap' },
            { name: 'accountEmail', label: 'Email address', secret: false, placeholder: 'you@example.com' },
            { name: 'sessionUrl', label: 'JMAP Session URL (for jmap)', secret: false },
            { name: 'token', label: 'API Token (for jmap)', secret: true },
          ],
          hint: 'Connect a read-only JMAP mailbox or local himalaya IMAP profile.',
        }
      }
      if (parsed.data.protocol === 'jmap' && (!parsed.data.sessionUrl || !parsed.data.token)) {
        throw new ConnectorSetupError(400, 'JMAP requires sessionUrl and token')
      }
      vault.setSecret(MAIL_VAULT_KEY, JSON.stringify(parsed.data))
      return {
        state: 'connected',
        account: { id: parsed.data.accountEmail.toLowerCase(), label: `Mail · ${parsed.data.accountEmail}` },
      }
    },
    async disconnect({ vault }) {
      vault.deleteSecret(MAIL_VAULT_KEY)
    },
  }

  return defineSource({
    id: 'mail.imap',
    platform: 'mail',
    connectorId: 'mail-read',
    name: 'Mail (JMAP / IMAP Read)',
    identity: 'owner',
    capabilities: { history: true, realtime: false, send: false, media: false },
    risk: { level: 'medium', note: MAIL_SOURCE_DECLARATION.risk.note },
    trusted: false,
    localOnly: false,
    declaration: MAIL_SOURCE_DECLARATION,
    setup,
    connect({ clock, vault }) {
      const raw = vault.getSecret(MAIL_VAULT_KEY)
      if (!raw) throw new ConnectorSetupError(401, 'Mail source is not configured')
      const cfg = mailConfigSchema.parse(JSON.parse(raw))
      const transport = opts.transport ?? (
        cfg.protocol === 'jmap'
          ? createJmapMailTransport({ sessionUrl: cfg.sessionUrl!, bearerToken: cfg.token!, fetchFn: opts.fetchFn })
          : createHimalayaMailTransport(cfg.himalayaAccount)
      )
      return new MailReadConnector({
        accountEmail: cfg.accountEmail,
        transport,
        clock,
        localOnly: cfg.localOnly,
      })
    },
  })
}
