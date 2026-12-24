import { peopleStorage } from './people-storage.ts'
import { CoreContext } from '../context.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CardSignal, Change, Conversation, Observation, Obligation, OutboundIntent, Participant, Ref } from '../domain.ts'
import { formatRef, plainText } from '../domain.ts'
import type { Gap } from '../ports.ts'
import type { CapabilityResult } from '../api/schemas.ts'
import { migrate } from './migrate.ts'
import { PersonalAgent } from '../personal/agent.ts'
import { availableMessageSQL, MessageArchive } from './message-context.ts'
import type { EvidenceReceipt } from '../capability-evidence.ts'

import { ReplyWaits } from './reply-waits.ts'
import { recordResponsibility } from '../personal/matter-obligations.ts'
import { Responsibilities } from './responsibilities.ts'
import { ruleItem } from '../rules/facts.ts'

export interface Checkpoint { cursor: string | null, source_updated_at: string }
export type Recorded = Observation & { id: number, recorded_at: string }
export interface ReadScope { owner: string, project: string }
type Success = Extract<Observation, { status: 'ok' }>

import { BriefingStore } from '../notifications/briefings.ts'
import { ChatLinks } from './chat-links.ts'
import { ChatQueue } from './chat-intake.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundEchoRegistry } from '../outbound/echo.ts'
import { FunnelStore } from './funnel.ts'
import { PreferenceView } from '../knowledge/preferences/view.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { KnowledgeJournal } from './knowledge-journal.ts'
import { OwnerMemoryStore } from './owner-memory.ts'
import { createDeferredCardsHandle } from '../proactivity/loop-ledger/deferred-cards.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import {
  ensurePrivateSourceArchiveSchema,
  ensureReviewLearningsOriginSupport,
  MIGRATIONS,
  SUPERAGENT_V4_TABLES_SQL,
  superAgentV4Migration,
  superAgentV5Migration,
} from './migrations/index.ts'
import { HarnessStore } from '../harness/store.ts'
import type { PackKVEntry, PackKVStore } from '../pack-ports.ts'
import { OpsQueriesRepository } from './ops-queries.ts'
import { EventMailboxStore } from './event-mailbox.ts'
import { DelegationStore } from './delegation-store.ts'

export { EventMailboxStore, DelegationStore }

export { MIGRATIONS, SUPERAGENT_V4_TABLES_SQL, superAgentV4Migration, superAgentV5Migration }

class SqlitePackKVStore implements PackKVStore {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }
  get<T = unknown>(owner: string, packId: string, scopeKey: string): PackKVEntry<T> | null {
    const row = this.db
      .prepare('SELECT owner, pack_id, scope_key, value_json, updated_at FROM pack_kv_state WHERE owner = ? AND pack_id = ? AND scope_key = ?')
      .get(owner, packId, scopeKey) as { owner: string; pack_id: string; scope_key: string; value_json: string; updated_at: number } | undefined
    if (!row) return null
    return {
      owner: row.owner,
      packId: row.pack_id,
      scopeKey: row.scope_key,
      value: JSON.parse(row.value_json) as T,
      updatedAt: Number(row.updated_at),
    }
  }
  set<T = unknown>(owner: string, packId: string, scopeKey: string, value: T, nowMs = Date.now()): PackKVEntry<T> {
    if (!owner.trim() || !packId.trim() || !scopeKey.trim()) {
      throw new Error('owner, packId, and scopeKey must be non-empty')
    }
    const updatedAt = Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now()
    const valueJson = JSON.stringify(value === undefined ? null : value)
    this.db.prepare(`
      INSERT INTO pack_kv_state (owner, pack_id, scope_key, value_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, pack_id, scope_key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `).run(owner, packId, scopeKey, valueJson, updatedAt)
    return {
      owner,
      packId,
      scopeKey,
      value: JSON.parse(valueJson) as T,
      updatedAt,
    }
  }
  list<T = unknown>(owner: string, packId: string, prefix?: string): PackKVEntry<T>[] {
    const rows = prefix
      ? this.db
          .prepare(`
            SELECT owner, pack_id, scope_key, value_json, updated_at
            FROM pack_kv_state
            WHERE owner = ? AND pack_id = ? AND scope_key LIKE ? ESCAPE '\\'
            ORDER BY updated_at DESC, scope_key ASC
          `)
          .all(owner, packId, `${prefix.replace(/[\\%_]/g, ch => '\\' + ch)}%`)
      : this.db
          .prepare(`
            SELECT owner, pack_id, scope_key, value_json, updated_at
            FROM pack_kv_state
            WHERE owner = ? AND pack_id = ?
            ORDER BY updated_at DESC, scope_key ASC
          `)
          .all(owner, packId)
    return (rows as Array<{ owner: string; pack_id: string; scope_key: string; value_json: string; updated_at: number }>).map(row => ({
      owner: row.owner,
      packId: row.pack_id,
      scopeKey: row.scope_key,
      value: JSON.parse(row.value_json) as T,
      updatedAt: Number(row.updated_at),
    }))
  }
  delete(owner: string, packId: string, scopeKey: string): boolean {
    const res = this.db
      .prepare('DELETE FROM pack_kv_state WHERE owner = ? AND pack_id = ? AND scope_key = ?')
      .run(owner, packId, scopeKey)
    return Number(res.changes ?? 0) > 0
  }
}

export class Store {
  readonly context: CoreContext
  private db: DatabaseSync
  get rawDb(): DatabaseSync { return this.db }
  readonly briefings:BriefingStore
  readonly responsibilities: Responsibilities
  readonly personal: PersonalAgent
  readonly replies: ReplyWaits
  readonly links:ChatLinks
  readonly chats:ChatQueue
  readonly archive: MessageArchive
  readonly outbound: OutboundStore
  readonly breaker: AutoSendBreaker
  readonly echoRegistry: OutboundEchoRegistry
  readonly funnel: FunnelStore
  /** Behaviour-learned preferences; ranks triage candidates and shapes drafting style. */
  readonly preferences: PreferenceView
  readonly ownerMemory: OwnerMemoryStore
  readonly knowledgeJournal: KnowledgeJournal
  readonly deferredCards: ReturnType<typeof createDeferredCardsHandle>
  readonly harness: HarnessStore
  readonly peopleStorage: ReturnType<typeof peopleStorage>
  readonly packKv: PackKVStore
  /** The one claims store for this database; everything that writes claims shares it so change hooks fire. */
  readonly claims: ClaimsStore
  readonly openLoops: UnifiedLoopLedger
  readonly ops: OpsQueriesRepository
  readonly mailbox: EventMailboxStore
  readonly delegations: DelegationStore
  constructor(path: string, context = new CoreContext(), loopOptions?: ConstructorParameters<typeof UnifiedLoopLedger>[1]) {
    this.context = context
    this.db = new DatabaseSync(path)
    try {
      migrate(this.db, MIGRATIONS)
      this.peopleStorage = peopleStorage(this.db)
      ensureReviewLearningsOriginSupport(this.db)
      this.claims = new ClaimsStore(this.db, loopOptions?.nowMs)
      this.openLoops = new UnifiedLoopLedger(this.db, { ...loopOptions, claims: loopOptions?.claims ?? this.claims })
      this.ops = new OpsQueriesRepository(this.db)
      this.mailbox = new EventMailboxStore(this.db)
      this.delegations = new DelegationStore(this.db)
      this.briefings=new BriefingStore(this.db)
      this.personal = new PersonalAgent(this.db, this.claims)
      const written=(id:string)=>{recordResponsibility(this.db,this.personal,id,loopOptions?.nowMs?.() ?? Date.now())}
      this.openLoops.responsibilities.written=written
      this.responsibilities = new Responsibilities(this.db,this.openLoops.responsibilities,row=>{
        this.personal.rules.apply(row.owner,ruleItem({...row.data,project:row.project,systemOfRecord:row.capability,entityType:row.type}),row.at)
        written(row.id)
      })
      this.replies = new ReplyWaits(this.db)
      this.archive = new MessageArchive(this.db, context.sourceHooks)
      this.links=new ChatLinks(this.db)
      this.chats=new ChatQueue(this.db)
      this.outbound = new OutboundStore(this.db)
      this.breaker = new AutoSendBreaker(this.db)
      this.echoRegistry = new OutboundEchoRegistry(this.db)
      this.preferences = new PreferenceView(this.db)
      this.funnel = new FunnelStore(this.db, this.openLoops, owner => this.preferences.candidateRank(owner))
      this.ownerMemory = new OwnerMemoryStore(this.db, this.claims)
      this.knowledgeJournal = new KnowledgeJournal(this.db)
      this.deferredCards = createDeferredCardsHandle(this.openLoops)
      this.harness = new HarnessStore(this.db, context.packRegistry)
      this.packKv = new SqlitePackKVStore(this.db)
      this.personal.setConflictListener(event => {
        const entityKey = formatRef({ platform: 'mec', tenant: 'knowledge', kind: 'entity', nativeId: event.project + '/' + event.subject })
        if (!event.claims || event.claims.length < 2) {
          this.funnel.markCandidateDoneByEntity(event.owner, entityKey, event.at)
          return
        }
        const values = [...new Set(event.claims.map(c => c.value))].join(' vs ')
        this.funnel.upsertCandidate({
          owner: event.owner,
          project: event.project,
          tier: 'L3',
          sourceKind: 'knowledge_conflict',
          stream: formatRef({ platform: 'mec', tenant: 'knowledge', kind: 'conversation', nativeId: event.project }),
          anchor: null,
          entityKey,
          sender: null,
          template: 'knowledge_conflict',
          title: `知识约定冲突：${event.subject}（${event.project}）`,
          quote: values.slice(0, 240),
          reason: `同一主题存在 ${event.claims.length} 条相互冲突的已采信约定，仅阻塞该主题提醒，请确认保留哪一条`,
          confidence: 'medium',
          urgency: 'soon',
          dueAt: null,
          evidence: event.claims.map(c => ({ kind: 'knowledge', ref: `${c.id}@${c.revision}` })),
          occurredAt: new Date(event.at).toISOString(),
          updatedAt: event.at,
        })
      })
    } catch (error) { this.db.close(); throw error }
  }
  // A private source permanently marks this database, including across config changes and restarts.
  protectArchive() { ensurePrivateSourceArchiveSchema(this.db) }
  privateArchive() { return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_source_archive'").get() }
  hintDiscovery(owner:string,binding:string) {
    this.db.prepare('INSERT INTO private_discovery_hints VALUES(?,?,1) ON CONFLICT(owner,binding) DO UPDATE SET revision=revision+1').run(owner,binding)
  }
  discoveryHint(owner:string,binding:string) {
    return this.db.prepare('SELECT revision FROM private_discovery_hints WHERE owner=? AND binding=?').get(owner,binding)?.revision as number|undefined
  }
  acknowledgeDiscovery(owner:string,binding:string,revision:number) {
    this.db.prepare('DELETE FROM private_discovery_hints WHERE owner=? AND binding=? AND revision=?').run(owner,binding,revision)
  }
  close() { this.db.close() }
  transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = body(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  directory(alias: Ref, conversation: Conversation, at: string) {
    const canonical = conversation.ref
    this.transaction(() => {
      this.db.prepare(`INSERT INTO conversations VALUES (?, ?, ?, ?) ON CONFLICT(ref) DO UPDATE SET
        data=excluded.data, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
        .run(canonical, JSON.stringify(conversation), at, at)
      const map = this.db.prepare(`INSERT INTO stream_alias VALUES (?, ?, ?, ?) ON CONFLICT(alias) DO UPDATE SET
        canonical=excluded.canonical, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
      map.run(canonical, canonical, at, at)
      map.run(alias, canonical, at, at)
      if (alias !== canonical) this.db.prepare(`UPDATE stream_alias SET canonical=?, source_updated_at=?, recorded_at=?
        WHERE canonical=?`).run(canonical, at, at, alias)
    })
  }
  participant(person: Participant, at: string) {
    this.db.prepare(`INSERT INTO participants VALUES (?, ?, ?, ?) ON CONFLICT(ref) DO UPDATE SET
      data=excluded.data, source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
      .run(person.ref, JSON.stringify(person), at, at)
  }
  participantName(ref: Ref): string | undefined {
    const row = this.db.prepare('SELECT data FROM participants WHERE ref=?').get(ref) as { data?: string } | undefined
    if (!row?.data) return undefined
    try {
      const parsed = JSON.parse(row.data) as { displayName?: unknown }
      if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) {
        return parsed.displayName.trim()
      }
    } catch { /* ignore malformed cached participant */ }
    return undefined
  }
  canonical(ref: Ref): Ref | undefined {
    return this.db.prepare('SELECT canonical FROM stream_alias WHERE alias=?').get(ref)?.canonical as Ref | undefined
  }
  checkpoint(source: string, stream = ''): Checkpoint | undefined {
    return this.db.prepare('SELECT cursor, source_updated_at FROM cursors WHERE connector=? AND stream=?')
      .get(source, stream) as Checkpoint | undefined
  }
  accountCheckpoint(source: string, owner: Ref): string {
    return this.transaction(()=>{
      const known=this.db.prepare('SELECT storage_key FROM account_checkpoints WHERE connector=? AND session_owner=?').get(source,owner)
      if (known) return String(known.storage_key)
      const occupied=this.db.prepare(`SELECT 1 FROM account_checkpoints WHERE storage_key=?
        UNION ALL SELECT 1 FROM cursors WHERE connector=? UNION ALL SELECT 1 FROM gaps WHERE connector=? LIMIT 1`).get(source,source,source)
      // Unattributed legacy checkpoints cannot establish what a newly attached account has already seen.
      const key=occupied?'account/'+randomUUID():source
      this.db.prepare('INSERT INTO account_checkpoints VALUES(?,?,?)').run(source,owner,key)
      return key
    })
  }
  private advance(source: string, stream: string, cursor: string | undefined, watermark: string, at: string) {
    this.db.prepare(`INSERT INTO cursors VALUES (?, ?, ?, ?, ?) ON CONFLICT(connector, stream) DO UPDATE SET
      cursor=coalesce(excluded.cursor,cursors.cursor), source_updated_at=max(cursors.source_updated_at,excluded.source_updated_at),
      recorded_at=excluded.recorded_at`).run(source, stream, cursor ?? null, watermark, at)
  }
  // Called inside the page/live transaction; replayed events still acknowledge the watch cursor.
  ingest(source: string, row: Change, canonical: Ref, live: boolean, at: string, sessionOwner?: Ref,
    cursorSource = source, onFirstReceipt?: () => void, advanceStream = true) {
    const inserted = this.db.prepare(`INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`).run(row.id, row.stream, row.kind, JSON.stringify(row),
      row.content ? plainText(row.content) : '', row.occurredAt, at)
    if (this.archive.record(source,sessionOwner,row,canonical,inserted.changes !== 0)) onFirstReceipt?.()
    if (live) {
      if (advanceStream) this.advance(cursorSource, canonical, row.cursor, row.occurredAt, at)
      this.advance(cursorSource, '', row.cursor, row.occurredAt, at)
    }
    return inserted.changes !== 0
  }
  recordCardSignal(signal: CardSignal, at: string) {
    this.db.prepare('INSERT INTO signals VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(signal.id,signal.kind,signal.category,signal.entityKey,JSON.stringify(signal),signal.occurredAt,at)
    this.db.prepare('INSERT INTO signal_events VALUES(?,?) ON CONFLICT DO NOTHING').run(signal.id,signal.events[0])
  }
  signalsForEvent(event: Ref): CardSignal[] {
    return this.db.prepare('SELECT s.data FROM signals s JOIN signal_events e ON s.id=e.signal_id WHERE e.event=? ORDER BY s.id')
      .all(event).map(row => JSON.parse(String(row.data)) as CardSignal)
  }
  finishPage(source: string, stream: Ref, gaps: Gap[], watermark: string, cursor: string | undefined, at: string,
    completedFrom?: string) {
    this.recordPageGaps(source, stream, gaps, watermark, at, completedFrom)
    this.advance(source, stream, cursor, watermark, at)
  }
  recordPageGaps(source: string, stream: Ref, gaps: Gap[], until: string, at: string, completedFrom?: string) {
    if (completedFrom !== undefined) {
      // A completed scan supersedes earlier reports only inside its closed window.
      const old = this.db.prepare(`DELETE FROM gaps WHERE connector=? AND stream=?
        AND occurred_at<=? AND until_at>=? RETURNING occurred_at,until_at,reason`).all(source, stream, until, completedFrom)
      for (const row of old) {
        const from = String(row.occurred_at), to = String(row.until_at), reason = String(row.reason)
        if (from < completedFrom) this.gap(source, stream,
          { from, to: new Date(Date.parse(completedFrom) - 1).toISOString(), reason }, at)
        if (to > until) this.gap(source, stream,
          { from: new Date(Date.parse(until) + 1).toISOString(), to, reason }, at)
      }
    }
    for (const gap of gaps) this.gap(source, stream, gap, at)
  }
  gapWindowsBefore(source: string, stream: Ref, before: string): { from: string, to: string }[] {
    const last = new Date(Date.parse(before) - 1).toISOString()
    const rows = this.db.prepare(`SELECT occurred_at AS "from", min(until_at, ?) AS "to" FROM gaps
      WHERE connector=? AND stream=? AND occurred_at<? ORDER BY occurred_at`)
      .all(last, source, stream, before) as { from: string, to: string }[]
    const windows: { from: string, to: string }[] = []
    for (const { from, to } of rows) {
      const previous = windows.at(-1)
      if (previous && from <= previous.to) {
        if (previous.to < to) previous.to = to
      } else {
        windows.push({ from, to })
      }
    }
    return windows
  }
  gap(source: string, stream: Ref | '', gap: Gap, at: string) {
    let { from, to } = gap
    const neighbors = this.db.prepare(`DELETE FROM gaps WHERE connector=? AND stream=? AND reason=?
      AND occurred_at<=? AND until_at>=? RETURNING occurred_at,until_at`).all(source, stream, gap.reason,
      new Date(Date.parse(to) + 1).toISOString(), new Date(Date.parse(from) - 1).toISOString())
    for (const row of neighbors) {
      if (String(row.occurred_at) < from) from = String(row.occurred_at)
      if (String(row.until_at) > to) to = String(row.until_at)
    }
    this.db.prepare('INSERT INTO gaps VALUES (?, ?, ?, ?, ?, ?)').run(source, stream, from, to, gap.reason, at)
  }
  gaps(source: string) {
    return this.db.prepare(`SELECT nullif(stream,'') AS stream, occurred_at AS "from", until_at AS "to", reason FROM gaps
      WHERE connector=? ORDER BY occurred_at, stream`).all(source).map(row => ({ from:String(row.from),to:String(row.to),reason:String(row.reason),
        stream:row.stream ? String(row.stream) as Ref : undefined }))
  }
  allGaps() {
    return this.db.prepare(`SELECT connector, nullif(stream,'') AS stream, occurred_at AS "from", until_at AS "to", reason FROM gaps
      ORDER BY occurred_at DESC, connector, stream LIMIT 200`).all().map(row => ({
        connector: String(row.connector),
        from: String(row.from),
        to: String(row.to),
        reason: String(row.reason),
        stream: row.stream ? String(row.stream) as Ref : undefined,
      }))
  }
  /**
   * Full-text search across available archived messages.
   * `events_fts` uses `tokenize='trigram'`, which returns 0 hits for 1–2 char CJK terms (e.g. "审批", "周报"),
   * so queries shorter than 3 code points automatically fall back to an escaped SQL LIKE scan.
   */
  searchEvents(
    query: string,
    opts: { stream?: Ref, author?: Ref, since?: string, until?: string, limit?: number, excludeStreams?: readonly Ref[] } = {},
  ): Change[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)))
    const canonicalStream = opts.stream ? (this.canonical(opts.stream) ?? opts.stream) : null
    const excluded = new Set(opts.excludeStreams ?? [])
    const codePoints = [...trimmed].length
    const filterSql = `e.kind='message.created' AND ${availableMessageSQL}
      AND (? IS NULL OR coalesce(a.canonical, e.stream) = ?)
      AND (? IS NULL OR json_extract(e.data,'$.author') = ?)
      AND (? IS NULL OR e.occurred_at >= ?)
      AND (? IS NULL OR e.occurred_at <= ?)`
    const filterParams = [
      canonicalStream, canonicalStream,
      opts.author ?? null, opts.author ?? null,
      opts.since ?? null, opts.since ?? null,
      opts.until ?? null, opts.until ?? null,
    ]
    const fetchLimit = excluded.size > 0 ? Math.min(200, limit * 3) : limit
    let rows: Record<string, unknown>[]
    if (codePoints >= 3) {
      const ftsExpr = `"${trimmed.replace(/"/g, '""')}"`
      try {
        rows = this.db.prepare(`
          SELECT e.data FROM events_fts f
          JOIN events e ON e.rowid = f.rowid
          LEFT JOIN stream_alias a ON a.alias = e.stream
          WHERE events_fts MATCH ? AND ${filterSql}
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
        `).all(ftsExpr, ...filterParams, fetchLimit)
      } catch {
        const escaped = trimmed.replace(/[\\%_]/g, ch => '\\' + ch)
        rows = this.db.prepare(`
          SELECT e.data FROM events e
          LEFT JOIN stream_alias a ON a.alias = e.stream
          WHERE e.plain_text LIKE ? ESCAPE '\\' AND ${filterSql}
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
        `).all(`%${escaped}%`, ...filterParams, fetchLimit)
      }
    } else {
      const escaped = trimmed.replace(/[\\%_]/g, ch => '\\' + ch)
      rows = this.db.prepare(`
        SELECT e.data FROM events e
        LEFT JOIN stream_alias a ON a.alias = e.stream
        WHERE e.plain_text LIKE ? ESCAPE '\\' AND ${filterSql}
        ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
      `).all(`%${escaped}%`, ...filterParams, fetchLimit)
    }
    const items: Change[] = []
    for (const r of rows) {
      const parsed = JSON.parse(String(r.data)) as Change
      const canon = this.canonical(parsed.stream) ?? parsed.stream
      if (excluded.has(canon) || excluded.has(parsed.stream)) continue
      items.push({ ...parsed, stream: canon })
      if (items.length >= limit) break
    }
    return items
  }
  threadContext(stream: Ref, anchor: Ref, radius = 6): { stream: Ref, focus: Ref, items: Change[] } | null {
    const canonical = this.canonical(stream) ?? stream
    const focusRow = this.db.prepare(`
      SELECT e.data, e.occurred_at FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE e.id = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND coalesce(a.canonical, e.stream) = ?
    `).get(anchor, canonical)
    if (!focusRow) return null
    const focusTime = String(focusRow.occurred_at)
    const cap = Math.max(0, Math.min(30, Math.floor(radius)))
    const beforeRows = cap === 0 ? [] : this.db.prepare(`
      SELECT e.data FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE coalesce(a.canonical, e.stream) = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND (e.occurred_at, e.id) < (?, ?)
      ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?
    `).all(canonical, focusTime, anchor, cap).reverse()
    const afterRows = cap === 0 ? [] : this.db.prepare(`
      SELECT e.data FROM events e
      LEFT JOIN stream_alias a ON a.alias = e.stream
      WHERE coalesce(a.canonical, e.stream) = ? AND e.kind='message.created' AND ${availableMessageSQL}
        AND (e.occurred_at, e.id) > (?, ?)
      ORDER BY e.occurred_at ASC, e.id ASC LIMIT ?
    `).all(canonical, focusTime, anchor, cap)
    const items = [...beforeRows, focusRow, ...afterRows].map(r => ({
      ...(JSON.parse(String(r.data)) as Change),
      stream: canonical,
    }))
    return { stream: canonical, focus: anchor, items }
  }
  conversations() {
    const rows = this.db.prepare(`SELECT c.data, e.id, e.occurred_at, substr(e.plain_text,1,160) AS summary
      FROM conversations c JOIN stream_alias self ON self.alias=c.ref AND self.canonical=c.ref
      LEFT JOIN events e ON e.rowid=(SELECT e.rowid FROM stream_alias a JOIN events e ON e.stream=a.alias
        WHERE a.canonical=c.ref AND e.kind='message.created' AND ${availableMessageSQL} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1)
      ORDER BY e.occurred_at DESC,c.ref`).all()
    return { items: rows.map(r => ({ ...JSON.parse(String(r.data)), lastMessage: r.id ?
      { id: r.id, occurredAt: r.occurred_at, summary: r.summary } : null })) }
  }
  messages(canonical: Ref, limit: number, before?: { time: string, id: string }) {
    const rows = this.db.prepare(`SELECT e.data FROM stream_alias a JOIN events e ON e.stream=a.alias
      WHERE a.canonical=? AND e.kind='message.created' AND ${availableMessageSQL} AND (e.occurred_at,e.id) < (?,?)
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT ?`)
      .all(canonical, before?.time ?? '9999-12-31T23:59:59.999Z', before?.id ?? '\uffff', limit + 1)
    const items: Change[] = rows.slice(0, limit).map(row => ({ ...JSON.parse(String(row.data)), stream: canonical }))
    return { items, next: rows.length > limit ? items.at(-1)?.id : undefined }
  }
  messageTime(id: string, canonical: Ref) {
    return this.db.prepare(`SELECT e.occurred_at FROM events e JOIN stream_alias a ON e.stream=a.alias
      WHERE e.id=? AND a.canonical=? AND e.kind='message.created'`).get(id, canonical)?.occurred_at as string | undefined
  }

  record(obs: Observation, at: string): Recorded {
    if (obs.status === 'ok') {
      const existing = this.entityRow(obs.entityKey)
      if (
        existing
        && !existing.error
        && existing.last_confirmed_at <= obs.observedAt
        && existing.observation.entityType === obs.entityType
        && isDeepStrictEqual(existing.observation.fields, obs.fields)
        && isDeepStrictEqual(existing.observation.freshness, obs.freshness)
      ) {
        this.db.prepare(`UPDATE entities SET last_confirmed_at=?, source_updated_at=?, recorded_at=? WHERE entity_key=?`)
          .run(obs.observedAt, obs.observedAt, at, obs.entityKey)
        return { ...obs, id: existing.confirmedId, recorded_at: at }
      }
    }
    const { lastInsertRowid } = this.db.prepare('INSERT INTO observations(entity_key,data,occurred_at,recorded_at) VALUES (?,?,?,?)')
      .run(obs.entityKey, JSON.stringify(obs), obs.observedAt, at)
    if (obs.status === 'ok') {
      const existing = this.entity(obs.entityKey)
      if (!existing || existing.last_confirmed_at <= obs.observedAt) {
        const changedAt = existing && isDeepStrictEqual(existing.observation.fields, obs.fields) ? existing.last_changed_at : obs.observedAt
        this.db.prepare(`INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(entity_key) DO UPDATE SET
          confirmed_id=excluded.confirmed_id, last_confirmed_at=excluded.last_confirmed_at, last_changed_at=excluded.last_changed_at,
          source_updated_at=excluded.source_updated_at, recorded_at=excluded.recorded_at`)
          .run(obs.entityKey, lastInsertRowid, obs.observedAt, changedAt, obs.observedAt, at)
      }
    }
    return { ...obs, id: Number(lastInsertRowid), recorded_at: at }
  }
  private entityRow(key: string) {
    const r = this.db.prepare(`SELECT e.confirmed_id, e.last_changed_at, e.last_confirmed_at, o.data,
      (SELECT data FROM observations WHERE entity_key=e.entity_key ORDER BY occurred_at DESC,id DESC LIMIT 1) AS latest
      FROM entities e JOIN observations o ON o.id=e.confirmed_id WHERE e.entity_key=?`).get(key)
    if (!r) return undefined
    const latest = JSON.parse(String(r.latest)) as Observation
    return {
      confirmedId: Number(r.confirmed_id),
      observation: JSON.parse(String(r.data)) as Success,
      last_changed_at: String(r.last_changed_at),
      last_confirmed_at: String(r.last_confirmed_at),
      error: latest.status === 'error' ? latest.error : undefined,
    }
  }
  entity(key: string) {
    const r = this.entityRow(key)
    if (!r) return undefined
    return {
      observation: r.observation,
      last_changed_at: r.last_changed_at,
      last_confirmed_at: r.last_confirmed_at,
      error: r.error,
    }
  }
  // The scoped decision trace retains the permitted fields. Shared archive APIs cannot enumerate these reads.
  recordPrivateRead(scope: ReadScope, item: Observation, at: string, evidence?: EvidenceReceipt): Recorded {
    const {lastInsertRowid} = this.db.prepare(`INSERT INTO personal_source_reads
      (owner,project,capability,entity_key,occurred_at,recorded_at) VALUES(?,?,?,?,?,?)`)
      .run(scope.owner,scope.project,item.source.capability,item.entityKey,item.observedAt,at)
    if (evidence) this.db.prepare('INSERT INTO private_evidence VALUES (?,?,?,?)')
      .run(lastInsertRowid,evidence.contract,evidence.grant,JSON.stringify(evidence.fields))
    return {...item,id:Number(lastInsertRowid),recorded_at:at}
  }
  evidence(id: number) {
    const row=this.db.prepare(`SELECT r.owner,r.project,r.capability,r.entity_key,r.occurred_at,r.recorded_at,e.contract,e.grant_digest,e.fields
      FROM private_evidence e JOIN personal_source_reads r ON r.id=e.read_id WHERE e.read_id=?`).get(id)
    return row && {owner:String(row.owner),project:String(row.project),entityKey:String(row.entity_key),capability:String(row.capability),
      observedAt:Date.parse(String(row.occurred_at)),checkedAt:Date.parse(String(row.recorded_at)),grant:String(row.grant_digest),
      contract:String(row.contract),fields:JSON.parse(String(row.fields)) as EvidenceReceipt['fields']}
  }
  hasEvidence(id: number) { return !!this.db.prepare('SELECT 1 FROM private_evidence WHERE read_id=?').get(id) }
  // The caller commits membership transitions and Watch wakeups in one transaction.
  reconcileMembers(binding:string,scope:ReadScope,keys:readonly string[]) {
    const previous=this.db.prepare('SELECT entity,listed,revision FROM private_discovery_members WHERE binding=? AND owner=? AND project=?')
      .all(binding,scope.owner,scope.project)
    const old=new Map(previous.map(row=>[String(row.entity),row]))
    const listed=new Set(keys), changes:{entity:string,listed:boolean,revision:number}[]=[]
    for (const entity of new Set([...listed,...old.keys()])) {
      const entry=old.get(entity), now=listed.has(entity)
      if (entry && Boolean(entry.listed)===now) continue
      const revision=Number(entry?.revision ?? 0)+1
      this.db.prepare(`INSERT INTO private_discovery_members VALUES(?,?,?,?,?,?)
        ON CONFLICT(binding,owner,project,entity) DO UPDATE SET listed=excluded.listed,revision=excluded.revision`)
        .run(binding,scope.owner,scope.project,entity,Number(now),revision)
      changes.push({entity,listed:now,revision})
    }
    return changes
  }
  isCurrentRead(scope: ReadScope, capability: string, key: string, id: number) {
    const row = this.db.prepare(`SELECT id FROM personal_source_reads WHERE owner=? AND project=? AND capability=? AND entity_key=?
      ORDER BY occurred_at DESC,id DESC LIMIT 1`).get(scope.owner,scope.project,capability,key)
    return row?.id === id
  }
  observations(key: string): Recorded[] {
    return this.db.prepare('SELECT id, data, recorded_at FROM observations WHERE entity_key=? ORDER BY occurred_at DESC,id DESC')
      .all(key).map(r => ({ ...JSON.parse(String(r.data)), id: r.id, recorded_at: r.recorded_at }))
  }
  runResult(name: string, result: CapabilityResult, at: string) {
    this.db.prepare('INSERT INTO capability_runs(capability,query,data,occurred_at,recorded_at) VALUES (?,?,?,?,?)')
      .run(name, result.query, JSON.stringify(result), result.at, at)
  }
  capabilityStatus(name: string) {
    const rows = this.db.prepare(`SELECT r.data FROM capability_runs r JOIN (
      SELECT max(id) id FROM capability_runs WHERE capability=? GROUP BY query) last ON last.id=r.id ORDER BY r.id DESC`).all(name)
    const queries = rows.map(r => JSON.parse(String(r.data)) as CapabilityResult)
    return { name, latest: queries[0] ?? null, queries }
  }
  saveObligation(obligation: Obligation, updated: string, at: string) {
    const owner = (obligation as { owner?: string }).owner?.trim() || 'default'
    const updatedMs = Date.parse(updated) || Date.parse(at) || Date.now()
    const dueMs = obligation.dueAt ? Date.parse(obligation.dueAt) : Number.NaN
    const sqlState = obligation.state
    const direction = sqlState === 'waiting_other' || (sqlState === 'snoozed' && obligation.resumeState === 'waiting_other') ? 'waiting_on' : 'i_owe'
    const existing = this.openLoops.getUnifiedByDedupeKey(`v2_ob:${obligation.id}`)
    if (existing && (existing.updatedAt > updatedMs ||
        (existing.updatedAt === updatedMs && existing.state !== sqlState &&
          (existing.metadata.obligation as Obligation | undefined)?.state === sqlState))) return
    const stream = obligation.streams?.[0] ?? obligation.entityKey
    this.openLoops.upsertRecord({
      loopId: `v2_ob:${obligation.id}`,
      owner,
      stream,
      dedupeKey: `v2_ob:${obligation.id}`,
      state: sqlState,
      unifiedState: sqlState,
      kind: 'obligation',
      ...(obligation.state === 'snoozed' && 'time' in obligation.until ? { snoozeUntil: Date.parse(obligation.until.time) } : {}),
      direction,
      title: obligation.conclusion || obligation.entityKey || obligation.id,
      summary: obligation.conclusion ?? null,
      dueAt: Number.isFinite(dueMs) ? dueMs : null,
      slaDueAt: Number.isFinite(dueMs) ? dueMs : null,
      sourceRef: obligation.entityKey,
      entityKey: obligation.entityKey,
      entityKeys: [obligation.entityKey],
      originSource: 'obligations',
      originId: obligation.id,
      nowMs: updatedMs,
      metadata: {
        sourceUpdatedAt: updated,
        recordedAt: at,
        obligation,
      },
    })
  }
  saveIntent(intent: OutboundIntent, at: string) {
    this.db.prepare(`INSERT INTO outbound_intents VALUES (?,?,?,?,?) ON CONFLICT(idempotency_key) DO UPDATE SET
      state=excluded.state, data=excluded.data, occurred_at=excluded.occurred_at, recorded_at=excluded.recorded_at`)
      .run(intent.idempotencyKey, intent.state, JSON.stringify(intent), intent.occurredAt, at)
  }
  ledger(today: string) {
    const groups: Record<'pending_me' | 'waiting_other' | 'done_today' | 'life', Obligation[]> =
      { pending_me: [], waiting_other: [], done_today: [], life: [] }
    const rows = this.openLoops.obligationRecords()
    for (const loop of rows) {
      const metaObligation = loop.metadata?.obligation as Obligation | undefined
      const base = {
        id: loop.originId ?? loop.loopId,
        direction: (loop.direction === 'waiting_on' ? 'owed_by_other' : 'owe_other') as 'owe_other' | 'owed_by_other',
        category: 'general' as const,
        conclusion: loop.title,
        systemOfRecord: loop.originSource,
        entityKey: loop.entityKey ?? loop.sourceRef ?? loop.stream ?? loop.loopId,
        dueAt: loop.dueAt != null ? new Date(loop.dueAt).toISOString() : undefined,
        pendingSince: new Date(loop.openedAt).toISOString(),
        evidence: [],
        streams: loop.stream ? [loop.stream as Obligation['streams'][number]] : [],
        priority: 'P2' as const,
        priorityReason: '',
        history: [],
      }
      const projection = { ...base, ...metaObligation }
      const item: Obligation = loop.state === 'done'
        ? { ...projection, state: 'done', resolution: metaObligation?.state === 'done' ? metaObligation.resolution
          : { kind: 'observation', ref: loop.sourceRef ?? loop.loopId, terminal: true } }
        : { ...projection, state: loop.state === 'waiting_other' ? 'waiting_other' : 'pending_me' }
      const sourceUpdatedAt = new Date(loop.closedAt ?? loop.updatedAt).toISOString()
      if (item.state === 'done' && sourceUpdatedAt < today) continue
      if (item.category === 'life') groups.life.push(item)
      else if (item.state === 'done') groups.done_today.push(item)
      else if (item.state === 'pending_me' || item.state === 'waiting_other') groups[item.state].push(item)
    }
    return groups
  }
}
