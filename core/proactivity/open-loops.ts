import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ClaimsStore, type KbClaimRecord } from '../knowledge/claims-store.ts'
import type { TrustTag } from '../knowledge/trust.ts'

export type OpenLoopState = 'pending_me' | 'waiting_other' | 'snoozed' | 'done' | 'ignored'
export type OpenLoopDirection = 'i_owe' | 'owed_to_me' | 'waiting_on'

export const STALE_SOURCE_REFUSAL_MS = 24 * 60 * 60 * 1000

export interface OpenLoopRecord {
  loopId: string
  owner: string
  stream: string | null
  dedupeKey: string
  state: OpenLoopState
  direction: OpenLoopDirection
  title: string
  triggerMsgTs: number | null
  stableCardId: string | null
  supersededById: string | null
  sourceQuote: string | null
  staleAfterMs: number | null
  openedAt: number
  updatedAt: number
  closedAt: number | null
}

export interface EntityLinkRecord {
  loopId: string
  entityKey: string
  linkKind: string
  createdAt: number
}

export interface ActiveLoopCard {
  stableCardId: string
  owner: string
  stream: string | null
  primaryLoop: OpenLoopRecord
  foldedLoops: OpenLoopRecord[]
  evidenceLinks: EntityLinkRecord[]
  state: OpenLoopState
  direction: OpenLoopDirection
  title: string
  triggerMsgTs: number | null
  waitStartedAt: number
  updatedAt: number
}

export type ThreadMessageClassification =
  | 'pure_ack'
  | 'nudge'
  | 'substantive_clear'
  | 'substantive_reply'
  | 'neutral'

export interface ThreadMessageInput {
  owner: string
  stream: string
  dedupeKey?: string
  direction: 'in' | 'out'
  text: string
  msgTs: number
  messageId?: string
  entityKeys?: readonly string[]
}

export interface ThreadTransitionResult {
  classification: ThreadMessageClassification
  affectedLoops: OpenLoopRecord[]
  waitTimersReset: boolean
}

export interface ExtractedCommitmentCandidate {
  dedupeKey?: string
  direction: OpenLoopDirection
  title: string
  quote: string
  subjectId?: string
  qualifier?: string
  entityKeys?: readonly string[]
  linkKind?: string
  staleAfterMs?: number
  dueAtIso?: string
  trustTag?: TrustTag
  confidence?: number
}

export type CommitmentExtractorFn = (input: {
  owner: string
  stream: string
  rev: string
  messages: ReadonlyArray<{ messageId: string; text: string; ts: number; isSelf: boolean }>
}) => Promise<readonly ExtractedCommitmentCandidate[]> | readonly ExtractedCommitmentCandidate[]

export interface ExtractionResult {
  dedupedByRev: boolean
  rev: string
  openLoops: OpenLoopRecord[]
  claims: KbClaimRecord[]
  edges: EntityLinkRecord[]
  rejectedMissingQuote: number
}

export interface SelfReplyClearResult {
  clearedLoopIds: string[]
  cancelledPreResearchCount: number
  expiredDraftKeys: string[]
  cardTransitionedOutOfInbox: boolean
}

export interface SourceFreshnessStatus {
  source: string
  lastSyncedAtMs: number | null
  ageMs: number | null
  stale: boolean
}

export interface SourceFreshnessReport {
  partial: boolean
  stale: boolean
  refusedAutoClose: boolean
  thresholdMs: number
  staleSources: SourceFreshnessStatus[]
  checkedSources: SourceFreshnessStatus[]
}

const OPEN_LOOPS_DDL = `
  CREATE TABLE IF NOT EXISTS open_loops (
    loop_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    stream TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending_me','waiting_other','snoozed','done','ignored')),
    direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
    title TEXT NOT NULL,
    trigger_msg_ts INTEGER,
    stable_card_id TEXT,
    superseded_by_id TEXT,
    source_quote TEXT,
    stale_after_ms INTEGER,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_open_loops_owner_state ON open_loops(owner, state, updated_at DESC);

  CREATE TABLE IF NOT EXISTS entity_links (
    loop_id TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (loop_id, entity_key)
  ) STRICT;
`

export function ensureOpenLoopsSchema(db: DatabaseSync): void {
  db.exec(OPEN_LOOPS_DDL)
}

const PURE_ACK_PATTERNS = [
  /^(?:收到|收到啦|已收到|收到谢谢|收到，?谢谢|好的|好滴|好哒|行|了解|明白|知道了|清楚了|谢谢|多谢|感谢|谢啦|辛苦了|辛苦)$/iu,
  /^(?:ok|okay|k|kk|got\s+it|roger|ack|acknowledged|noted|thanks|thank\s+you|thx|ty|cheers|np|no\s+problem|\+1)$/iu,
  /^(?:👍+|👌+|🙏+|✅+)$/u,
]

const NUDGE_PATTERNS = [
  /(?:ping|bump|nudge|gentle\s+reminder|friendly\s+reminder|any\s+update|checking\s+in|follow\s*up)/iu,
  /(?:催一下|有进展吗|进展如何|同步下进度|麻烦看下|看下这个|有空看下|请问有消息吗|帮催下|跟进一下进度)/iu,
]

const SUBSTANTIVE_CLEAR_PATTERNS = [
  /(?:好的.{0,8}(?:我来|马上|现在|这就|马上去|去)(?:处理|跟进|看|改|修|搞|办|回复|核对|确认|发))/iu,
  /(?:我来(?:处理|跟进|搞定|修复|确认|回复)|已(?:处理|解决|修复|搞定|回复|提交|发送|确认|完成)|搞定了|完成了|弄好了|发给你了)/iu,
  /(?:i['’]?ll\s+(?:handle|take\s+care\s+of|fix|check|send|update|follow\s+up)|on\s+it|working\s+on\s+it|done|fixed|resolved|sent\s+over|completed)/iu,
]

function normalizeReplyText(raw: string): string {
  return raw
    .trim()
    .replace(/^[，,。.!！?？~～\s]+|[，,。.!！?？~～\s]+$/gu, '')
    .replace(/\s+/gu, ' ')
}

export function classifyThreadReply(
  text: string,
  direction: 'in' | 'out',
): ThreadMessageClassification {
  const normalized = normalizeReplyText(text)
  if (!normalized) return 'neutral'

  if (PURE_ACK_PATTERNS.some((re) => re.test(normalized))) {
    return 'pure_ack'
  }
  if (NUDGE_PATTERNS.some((re) => re.test(normalized)) && normalized.length <= 60) {
    return 'nudge'
  }
  if (direction === 'out' && SUBSTANTIVE_CLEAR_PATTERNS.some((re) => re.test(normalized))) {
    return 'substantive_clear'
  }
  if (normalized.length >= 6) {
    return 'substantive_reply'
  }
  return 'neutral'
}

export function stableCardIdForStream(owner: string, stream: string): string {
  return `card_${createHash('sha256').update(`${owner}\0${stream}`).digest('hex').slice(0, 20)}`
}

export class OpenLoopsEngine {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number
  private readonly claims?: ClaimsStore
  private readonly processedRevs = new Map<string, string>()

  constructor(
    db: DatabaseSync,
    opts: { nowMs?: () => number; claims?: ClaimsStore } = {},
  ) {
    this.db = db
    this.nowMs = opts.nowMs ?? (() => Date.now())
    ensureOpenLoopsSchema(this.db)
    if (opts.claims) {
      this.claims = opts.claims
    } else if (this.hasTable('kb_claims')) {
      this.claims = new ClaimsStore(this.db, this.nowMs)
    }
  }

  private hasTable(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
  }

  private withTx<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT open_loops_tx' : 'BEGIN IMMEDIATE')
    try {
      const res = work()
      this.db.exec(nested ? 'RELEASE open_loops_tx' : 'COMMIT')
      return res
    } catch (err) {
      this.db.exec(nested ? 'ROLLBACK TO open_loops_tx; RELEASE open_loops_tx' : 'ROLLBACK')
      throw err
    }
  }

  private mapLoop(r: Record<string, unknown>): OpenLoopRecord {
    return {
      loopId: String(r.loop_id),
      owner: String(r.owner),
      stream: r.stream == null ? null : String(r.stream),
      dedupeKey: String(r.dedupe_key),
      state: String(r.state) as OpenLoopState,
      direction: String(r.direction) as OpenLoopDirection,
      title: String(r.title),
      triggerMsgTs: r.trigger_msg_ts == null ? null : Number(r.trigger_msg_ts),
      stableCardId: r.stable_card_id == null ? null : String(r.stable_card_id),
      supersededById: r.superseded_by_id == null ? null : String(r.superseded_by_id),
      sourceQuote: r.source_quote == null ? null : String(r.source_quote),
      staleAfterMs: r.stale_after_ms == null ? null : Number(r.stale_after_ms),
      openedAt: Number(r.opened_at),
      updatedAt: Number(r.updated_at),
      closedAt: r.closed_at == null ? null : Number(r.closed_at),
    }
  }

  private mapLink(r: Record<string, unknown>): EntityLinkRecord {
    return {
      loopId: String(r.loop_id),
      entityKey: String(r.entity_key),
      linkKind: String(r.link_kind),
      createdAt: Number(r.created_at),
    }
  }

  upsertLoop(input: {
    loopId?: string
    owner: string
    stream?: string | null
    dedupeKey: string
    state: OpenLoopState
    direction: OpenLoopDirection
    title: string
    triggerMsgTs?: number | null
    stableCardId?: string | null
    supersededById?: string | null
    sourceQuote?: string | null
    staleAfterMs?: number | null
    openedAt?: number
    nowMs?: number
    entityKeys?: readonly string[]
    linkKind?: string
  }): OpenLoopRecord {
    const now = input.nowMs ?? this.nowMs()
    const stream = input.stream ?? null
    const stableCardId =
      input.stableCardId !== undefined
        ? input.stableCardId
        : stream
          ? stableCardIdForStream(input.owner, stream)
          : null

    return this.withTx(() => {
      const existing = this.getLoopByDedupeKey(input.dedupeKey)
      const loopId = existing?.loopId ?? input.loopId?.trim() ?? `loop_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      const openedAt = existing?.openedAt ?? input.openedAt ?? now
      const triggerMsgTs =
        input.triggerMsgTs !== undefined ? input.triggerMsgTs : (existing?.triggerMsgTs ?? now)
      const closedAt =
        input.state === 'done' || input.state === 'ignored'
          ? (existing?.closedAt ?? now)
          : null

      this.db
        .prepare(
          `INSERT INTO open_loops (
            loop_id, owner, stream, dedupe_key, state, direction, title,
            trigger_msg_ts, stable_card_id, superseded_by_id, source_quote,
            stale_after_ms, opened_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dedupe_key) DO UPDATE SET
            stream = COALESCE(excluded.stream, open_loops.stream),
            state = excluded.state,
            direction = excluded.direction,
            title = excluded.title,
            trigger_msg_ts = COALESCE(open_loops.trigger_msg_ts, excluded.trigger_msg_ts),
            stable_card_id = COALESCE(excluded.stable_card_id, open_loops.stable_card_id),
            superseded_by_id = COALESCE(excluded.superseded_by_id, open_loops.superseded_by_id),
            source_quote = COALESCE(excluded.source_quote, open_loops.source_quote),
            stale_after_ms = COALESCE(excluded.stale_after_ms, open_loops.stale_after_ms),
            updated_at = excluded.updated_at,
            closed_at = excluded.closed_at`,
        )
        .run(
          loopId,
          input.owner,
          stream,
          input.dedupeKey,
          input.state,
          input.direction,
          input.title,
          triggerMsgTs,
          stableCardId,
          input.supersededById ?? existing?.supersededById ?? null,
          input.sourceQuote ?? existing?.sourceQuote ?? null,
          input.staleAfterMs ?? existing?.staleAfterMs ?? null,
          openedAt,
          now,
          closedAt,
        )

      for (const ek of input.entityKeys ?? []) {
        if (ek.trim()) {
          this.linkEntity(loopId, ek.trim(), input.linkKind ?? 'evidence', now)
        }
      }
      return this.getLoop(loopId)!
    })
  }

  getLoop(loopId: string): OpenLoopRecord | null {
    const row = this.db.prepare('SELECT * FROM open_loops WHERE loop_id = ?').get(loopId)
    return row ? this.mapLoop(row) : null
  }

  getLoopByDedupeKey(dedupeKey: string): OpenLoopRecord | null {
    const row = this.db.prepare('SELECT * FROM open_loops WHERE dedupe_key = ?').get(dedupeKey)
    return row ? this.mapLoop(row) : null
  }

  listLoops(
    owner: string,
    opts: { stream?: string; states?: readonly OpenLoopState[]; includeSuperseded?: boolean } = {},
  ): OpenLoopRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM open_loops
         WHERE owner = ?
           AND (? IS NULL OR stream = ?)
           AND (? = 1 OR superseded_by_id IS NULL)
         ORDER BY updated_at DESC, opened_at ASC`,
      )
      .all(owner, opts.stream ?? null, opts.stream ?? null, opts.includeSuperseded ? 1 : 0)
    const mapped = rows.map((r) => this.mapLoop(r))
    if (opts.states && opts.states.length > 0) {
      const allowed = new Set(opts.states)
      return mapped.filter((l) => allowed.has(l.state))
    }
    return mapped
  }

  linkEntity(loopId: string, entityKey: string, linkKind = 'evidence', createdAt = this.nowMs()): EntityLinkRecord {
    this.db
      .prepare(
        `INSERT INTO entity_links (loop_id, entity_key, link_kind, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(loop_id, entity_key) DO UPDATE SET
           link_kind = excluded.link_kind`,
      )
      .run(loopId, entityKey, linkKind, createdAt)
    const row = this.db
      .prepare('SELECT * FROM entity_links WHERE loop_id = ? AND entity_key = ?')
      .get(loopId, entityKey)!
    return this.mapLink(row)
  }

  listEntityLinks(loopId: string): EntityLinkRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM entity_links WHERE loop_id = ? ORDER BY created_at ASC, entity_key ASC')
      .all(loopId)
    return rows.map((r) => this.mapLink(r))
  }

  findLoopsByEntityKey(owner: string, entityKey: string): OpenLoopRecord[] {
    const rows = this.db
      .prepare(
        `SELECT l.* FROM open_loops l
         JOIN entity_links e ON e.loop_id = l.loop_id
         WHERE l.owner = ? AND e.entity_key = ?
         ORDER BY l.updated_at DESC`,
      )
      .all(owner, entityKey)
    return rows.map((r) => this.mapLoop(r))
  }

  /**
   * Deterministic thread state machine:
   * - Pure acks ("收到" / "谢谢" / "Thanks") NEVER clear `pending_me` or `waiting_other`.
   * - Substantive self reply ("好的我来处理") clears `pending_me` -> `done`.
   * - Substantive inbound reply transitions `waiting_other` -> `pending_me`.
   * - Nudges NEVER reset wait timers (`opened_at` & `trigger_msg_ts` stay untouched).
   */
  applyThreadMessage(input: ThreadMessageInput): ThreadTransitionResult {
    const now = input.msgTs
    const classification = classifyThreadReply(input.text, input.direction)
    const activeLoops = this.listLoops(input.owner, {
      stream: input.stream,
      states: ['pending_me', 'waiting_other'],
    })

    if (activeLoops.length === 0) {
      return { classification, affectedLoops: [], waitTimersReset: false }
    }

    if (classification === 'pure_ack') {
      // Pure acks do NOT clear open loops and do NOT reset wait timers.
      return { classification, affectedLoops: [], waitTimersReset: false }
    }

    if (classification === 'nudge') {
      // Nudges update `updated_at` only; NEVER reset `opened_at` or `trigger_msg_ts`.
      const updated = this.withTx(() => {
        const out: OpenLoopRecord[] = []
        const stmt = this.db.prepare('UPDATE open_loops SET updated_at = ? WHERE loop_id = ?')
        for (const loop of activeLoops) {
          stmt.run(now, loop.loopId)
          out.push(this.getLoop(loop.loopId)!)
        }
        return out
      })
      return { classification, affectedLoops: updated, waitTimersReset: false }
    }

    const affected: OpenLoopRecord[] = []
    this.withTx(() => {
      for (const loop of activeLoops) {
        if (input.direction === 'out') {
          const afterTrigger = loop.triggerMsgTs == null || input.msgTs > loop.triggerMsgTs
          if (
            loop.state === 'pending_me' &&
            afterTrigger &&
            (classification === 'substantive_clear' || classification === 'substantive_reply')
          ) {
            this.db
              .prepare("UPDATE open_loops SET state = 'done', closed_at = ?, updated_at = ? WHERE loop_id = ?")
              .run(now, now, loop.loopId)
            if (input.messageId) {
              this.linkEntity(loop.loopId, input.messageId, 'cleared_by_self_reply', now)
            }
            affected.push(this.getLoop(loop.loopId)!)
          }
        } else if (
          input.direction === 'in' &&
          loop.state === 'waiting_other' &&
          (classification === 'substantive_reply' || classification === 'substantive_clear')
        ) {
          this.db
            .prepare(
              "UPDATE open_loops SET state = 'pending_me', direction = 'i_owe', updated_at = ? WHERE loop_id = ?",
            )
            .run(now, loop.loopId)
          if (input.messageId) {
            this.linkEntity(loop.loopId, input.messageId, 'inbound_followup', now)
          }
          affected.push(this.getLoop(loop.loopId)!)
        }
      }
    })

    return { classification, affectedLoops: affected, waitTimersReset: false }
  }

  /**
   * Rev-deduped LLM commitment extractor returning `open_loops` + `kb_claims(predicate='commitment')`
   * + typed graph edges in `entity_links`. Strictly requires a non-empty `quote`.
   */
  async extractCommitmentsWithRevDedupe(input: {
    owner: string
    stream: string
    rev: string
    messages: ReadonlyArray<{ messageId: string; text: string; ts: number; isSelf: boolean }>
    extractor: CommitmentExtractorFn
    nowMs?: number
  }): Promise<ExtractionResult> {
    const now = input.nowMs ?? this.nowMs()
    const revKey = `${input.owner}\0${input.stream}`
    const prevRev = this.processedRevs.get(revKey)
    if (prevRev === input.rev) {
      return {
        dedupedByRev: true,
        rev: input.rev,
        openLoops: [],
        claims: [],
        edges: [],
        rejectedMissingQuote: 0,
      }
    }

    if (this.hasTable('triage_checkpoints')) {
      const row = this.db
        .prepare('SELECT last_cursor FROM triage_checkpoints WHERE owner = ? AND stream = ?')
        .get(input.owner, `open_loops_rev:${input.stream}`) as { last_cursor?: string } | undefined
      if (row?.last_cursor === input.rev) {
        this.processedRevs.set(revKey, input.rev)
        return {
          dedupedByRev: true,
          rev: input.rev,
          openLoops: [],
          claims: [],
          edges: [],
          rejectedMissingQuote: 0,
        }
      }
    }

    const candidates = await input.extractor({
      owner: input.owner,
      stream: input.stream,
      rev: input.rev,
      messages: input.messages,
    })

    const latestMsgTs = input.messages.reduce((max, m) => Math.max(max, m.ts), now)
    const openLoops: OpenLoopRecord[] = []
    const claims: KbClaimRecord[] = []
    const edges: EntityLinkRecord[] = []
    let rejectedMissingQuote = 0

    this.withTx(() => {
      for (const c of candidates) {
        const quote = typeof c.quote === 'string' ? c.quote.trim() : ''
        if (!quote) {
          rejectedMissingQuote += 1
          continue
        }
        const dedupeKey =
          c.dedupeKey?.trim() ||
          `cmt:${input.owner}:${input.stream}:${createHash('sha256').update(`${c.direction}|${c.title}|${quote}`).digest('hex').slice(0, 16)}`
        const state: OpenLoopState = c.direction === 'i_owe' ? 'pending_me' : 'waiting_other'

        const loop = this.upsertLoop({
          owner: input.owner,
          stream: input.stream,
          dedupeKey,
          state,
          direction: c.direction,
          title: c.title.trim(),
          triggerMsgTs: latestMsgTs,
          sourceQuote: quote,
          staleAfterMs: c.staleAfterMs ?? null,
          openedAt: latestMsgTs,
          nowMs: now,
          entityKeys: c.entityKeys,
          linkKind: c.linkKind ?? 'commitment_evidence',
        })
        openLoops.push(loop)
        for (const ek of c.entityKeys ?? []) {
          const link = this.linkEntity(loop.loopId, ek.trim(), c.linkKind ?? 'commitment_evidence', now)
          edges.push(link)
        }

        if (this.claims) {
          const claimRes = this.claims.reconcileClaim({
            owner: input.owner,
            brain: 'work',
            subjectId: c.subjectId?.trim() || input.stream,
            predicate: 'commitment',
            qualifier: c.qualifier?.trim() || loop.loopId,
            value: c.title.trim(),
            effect: 'changes',
            trustTag: c.trustTag ?? 'owner_verified',
            sensitivity: 'normal',
            occurredAt: new Date(latestMsgTs).toISOString(),
            recordedAt: new Date(now).toISOString(),
            sourceRef: `open_loop:${loop.loopId}`,
            sourceQuote: quote,
            confidence: c.confidence ?? 0.85,
          })
          if (claimRes.claim) {
            claims.push(claimRes.claim)
            const edge = this.linkEntity(loop.loopId, `claim:${claimRes.claim.claimId}`, 'commitment_claim', now)
            edges.push(edge)
          }
        }
      }

      if (this.hasTable('triage_checkpoints')) {
        this.db
          .prepare(
            `INSERT INTO triage_checkpoints(owner, stream, last_cursor, last_run_at, model_used)
             VALUES (?, ?, ?, ?, 'open_loops_extractor')
             ON CONFLICT(owner, stream) DO UPDATE SET
               last_cursor = excluded.last_cursor,
               last_run_at = excluded.last_run_at`,
          )
          .run(input.owner, `open_loops_rev:${input.stream}`, input.rev, now)
      }
      this.processedRevs.set(revKey, input.rev)
    })

    return {
      dedupedByRev: false,
      rev: input.rev,
      openLoops,
      claims,
      edges,
      rejectedMissingQuote,
    }
  }

  /**
   * Cross-source causal folding via `entity_links`:
   * Folds chat commitment + MR + BPM + Oncall + Security FDE into <= 1 active card
   * (`stable_card_id`) per conversation/causal root, marking superseded loops with
   * `superseded_by_id` and copying their `entity_links` onto the primary loop as evidence.
   */
  foldCausalLoops(input: {
    owner: string
    stream: string
    primaryLoopId: string
    foldedLoopIds: readonly string[]
    evidenceLinks?: ReadonlyArray<{ entityKey: string; linkKind: string }>
    nowMs?: number
  }): ActiveLoopCard | null {
    const now = input.nowMs ?? this.nowMs()
    const primary = this.getLoop(input.primaryLoopId)
    if (!primary || primary.owner !== input.owner) return null

    const cardId = primary.stableCardId ?? stableCardIdForStream(input.owner, input.stream)

    this.withTx(() => {
      this.db
        .prepare('UPDATE open_loops SET stable_card_id = ?, stream = COALESCE(stream, ?), updated_at = ? WHERE loop_id = ?')
        .run(cardId, input.stream, now, primary.loopId)

      for (const foldedId of input.foldedLoopIds) {
        if (foldedId === primary.loopId) continue
        const child = this.getLoop(foldedId)
        if (!child || child.owner !== input.owner) continue

        // Copy entity links from child onto primary as folded evidence
        for (const link of this.listEntityLinks(foldedId)) {
          this.linkEntity(primary.loopId, link.entityKey, `folded:${link.linkKind}`, now)
        }
        this.linkEntity(primary.loopId, `loop:${foldedId}`, 'supersedes', now)

        this.db
          .prepare(
            `UPDATE open_loops
             SET superseded_by_id = ?, stable_card_id = ?, updated_at = ?
             WHERE loop_id = ?`,
          )
          .run(primary.loopId, cardId, now, foldedId)
      }

      for (const ev of input.evidenceLinks ?? []) {
        if (ev.entityKey.trim()) {
          this.linkEntity(primary.loopId, ev.entityKey.trim(), ev.linkKind, now)
        }
      }
    })

    return this.getActiveCardForStream(input.owner, input.stream)
  }

  getActiveCardForStream(owner: string, stream: string): ActiveLoopCard | null {
    return this.listActiveCards(owner, { stream })[0] ?? null
  }

  /**
   * Guarantees <= 1 active card per conversation (`stream` / `stable_card_id`).
   */
  listActiveCards(owner: string, opts: { stream?: string } = {}): ActiveLoopCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM open_loops
         WHERE owner = ?
           AND state IN ('pending_me', 'waiting_other', 'snoozed')
           AND (? IS NULL OR stream = ?)
         ORDER BY updated_at DESC, opened_at ASC`,
      )
      .all(owner, opts.stream ?? null, opts.stream ?? null)
      .map((r) => this.mapLoop(r))

    const byCardKey = new Map<string, OpenLoopRecord[]>()
    for (const r of rows) {
      const cardKey = r.stableCardId ?? (r.stream ? stableCardIdForStream(owner, r.stream) : r.loopId)
      const list = byCardKey.get(cardKey)
      if (list) list.push(r)
      else byCardKey.set(cardKey, [r])
    }

    const cards: ActiveLoopCard[] = []
    for (const [stableCardId, loops] of byCardKey.entries()) {
      const primary =
        loops.find((l) => l.supersededById === null && l.state === 'pending_me') ??
        loops.find((l) => l.supersededById === null) ??
        loops[0]!
      const folded = loops.filter((l) => l.loopId !== primary.loopId)
      const linkMap = new Map<string, EntityLinkRecord>()
      for (const l of loops) {
        for (const edge of this.listEntityLinks(l.loopId)) {
          if (!linkMap.has(edge.entityKey)) linkMap.set(edge.entityKey, edge)
        }
      }
      cards.push({
        stableCardId,
        owner,
        stream: primary.stream,
        primaryLoop: primary,
        foldedLoops: folded,
        evidenceLinks: [...linkMap.values()],
        state: primary.state,
        direction: primary.direction,
        title: primary.title,
        triggerMsgTs: primary.triggerMsgTs,
        waitStartedAt: primary.openedAt,
        updatedAt: Math.max(...loops.map((l) => l.updatedAt)),
      })
    }
    return cards
  }

  /**
   * Outbound self-reply instant clear:
   * When `direction === 'out' && msgTs > trigger_msg_ts`, immediately clears matching open loops,
   * cancels deferred pre-research candidates, expires stale drafts, and transitions the card out of Inbox.
   */
  handleOutboundSelfReply(input: {
    owner: string
    stream: string
    msgTs: number
    messageId?: string
    text?: string
    nowMs?: number
  }): SelfReplyClearResult {
    const now = input.nowMs ?? input.msgTs
    const clearedLoopIds: string[] = []
    let cancelledPreResearchCount = 0
    const expiredDraftKeys: string[] = []

    this.withTx(() => {
      const openInStream = this.listLoops(input.owner, {
        stream: input.stream,
        states: ['pending_me', 'snoozed'],
        includeSuperseded: true,
      })

      for (const loop of openInStream) {
        if (loop.triggerMsgTs !== null && input.msgTs <= loop.triggerMsgTs) {
          continue
        }
        this.db
          .prepare("UPDATE open_loops SET state = 'done', closed_at = ?, updated_at = ? WHERE loop_id = ?")
          .run(now, now, loop.loopId)
        if (input.messageId) {
          this.linkEntity(loop.loopId, input.messageId, 'self_reply_cleared', now)
        }
        clearedLoopIds.push(loop.loopId)
      }

      if (this.hasTable('funnel_candidates')) {
        const res = this.db
          .prepare(
            `UPDATE funnel_candidates
             SET state = 'done', updated_at = ?
             WHERE owner = ? AND stream = ? AND state IN ('open', 'promoted')`,
          )
          .run(now, input.owner, input.stream)
        cancelledPreResearchCount = Number(res.changes ?? 0)
      }

      if (this.hasTable('personal_outbound_intents')) {
        const draftRows = this.db
          .prepare(
            `SELECT idempotency_key, data
             FROM personal_outbound_intents
             WHERE owner = ? AND target = ? AND state IN ('draft', 'approved')`,
          )
          .all(input.owner, input.stream)

        const expireStmt = this.db.prepare(
          `UPDATE personal_outbound_intents
           SET state = 'denied', resolved_at = ?, updated_at = ?, data = ?
           WHERE owner = ? AND idempotency_key = ?`,
        )

        for (const r of draftRows) {
          const key = String(r.idempotency_key)
          let parsed: Record<string, unknown> = {}
          try {
            parsed = JSON.parse(String(r.data)) as Record<string, unknown>
          } catch {
            parsed = {}
          }
          const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : 0
          if (createdAt > input.msgTs) continue
          const updated = {
            ...parsed,
            state: 'denied',
            expired: true,
            resolvedAt: now,
            revertedReason: 'outbound_self_reply_cleared',
            updatedAt: now,
          }
          expireStmt.run(now, now, JSON.stringify(updated), input.owner, key)
          expiredDraftKeys.push(key)
        }
      }
    })

    return {
      clearedLoopIds,
      cancelledPreResearchCount,
      expiredDraftKeys,
      cardTransitionedOutOfInbox: clearedLoopIds.length > 0 || cancelledPreResearchCount > 0,
    }
  }

  /**
   * 24h stale-source refusal:
   * Refuses to claim "all clear" or auto-close when any active source hasn't synced within 24h.
   */
  evaluateSourceFreshness(input: {
    activeSources?: ReadonlyArray<{ source: string; lastSyncedAtMs: number | null }>
    nowMs?: number
    thresholdMs?: number
  } = {}): SourceFreshnessReport {
    const now = input.nowMs ?? this.nowMs()
    const thresholdMs = input.thresholdMs ?? STALE_SOURCE_REFUSAL_MS
    const checkedSources: SourceFreshnessStatus[] = []

    const provided = input.activeSources ?? []
    if (provided.length > 0) {
      for (const s of provided) {
        const ageMs = s.lastSyncedAtMs == null ? null : Math.max(0, now - s.lastSyncedAtMs)
        const stale = s.lastSyncedAtMs == null || ageMs === null || ageMs > thresholdMs
        checkedSources.push({
          source: s.source,
          lastSyncedAtMs: s.lastSyncedAtMs,
          ageMs,
          stale,
        })
      }
    } else if (this.hasTable('cursors')) {
      const rows = this.db
        .prepare('SELECT connector, MAX(source_updated_at) AS latest FROM cursors GROUP BY connector')
        .all() as Array<{ connector?: string; latest?: string }>
      for (const r of rows) {
        const ms = r.latest ? Date.parse(String(r.latest)) : Number.NaN
        const lastSyncedAtMs = Number.isFinite(ms) ? ms : null
        const ageMs = lastSyncedAtMs == null ? null : Math.max(0, now - lastSyncedAtMs)
        const stale = lastSyncedAtMs == null || ageMs === null || ageMs > thresholdMs
        checkedSources.push({
          source: String(r.connector ?? 'unknown'),
          lastSyncedAtMs,
          ageMs,
          stale,
        })
      }
    }

    const staleSources = checkedSources.filter((s) => s.stale)
    const stale = staleSources.length > 0
    return {
      partial: stale,
      stale,
      refusedAutoClose: stale,
      thresholdMs,
      staleSources,
      checkedSources,
    }
  }
}
