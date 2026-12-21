import type { ObservationGrant } from '../perception/judge.ts'
import { migrateJudgeReceipts } from '../storage/migrations/050-judge.ts'
import type { DatabaseSync } from 'node:sqlite'
import { ensureAmbientEngagementSchema as ensureAmbientEngagementSchemaMigration } from '../storage/migrations/index.ts'
import { hasAiAvatarMarker } from './anti-pingpong.ts'
import { UnifiedLoopLedger } from './unified-loops.ts'

export type GroupListeningPolicy = 'inherit' | 'every_message' | 'mentions_only'
export type BotPolicy = 'ignore' | 'group_updates' | 'always_act' | 'treat_like_person'
export type AmbientObservationStatus = 'observed' | 'received' | 'collapsed'

export const NO_RESPONSE = 'NO_RESPONSE' as const
export const DEFAULT_QUIESCENCE_MS = 15_000
export const DEFAULT_MAX_BATCH_SIZE = 20

export function ensureAmbientEngagementSchema(db: DatabaseSync): void {
  ensureAmbientEngagementSchemaMigration(db)
}

/**
 * Collapses `NO_RESPONSE` sentinel or empty outputs into `{ suppressed: true, text: null }`
 * so zero empty bubbles are emitted to UI or outbound channels.
 */
export function collapseNoResponse(raw: string | null | undefined): {
  suppressed: boolean
  text: string | null
} {
  if (raw == null) return { suppressed: true, text: null }
  const trimmed = raw.trim()
  if (
    !trimmed ||
    /^(?:HEARTBEAT_OK|\[SILENT\])$/iu.test(trimmed) ||
    trimmed === NO_RESPONSE ||
    trimmed === `[${NO_RESPONSE}]` ||
    /^<\s*no_response\s*\/?>$/iu.test(trimmed)
  ) {
    return { suppressed: true, text: null }
  }
  return { suppressed: false, text: trimmed }
}

export interface GroupAddressingParticipant {
  sessionId?: string
  agentSpecId?: string
  participantRef?: string
  displayName?: string
  aliases?: readonly string[]
  role?: string
  isOwner?: boolean
}

export interface GroupAddressingInput {
  text: string
  mentions?: readonly string[]
  replyToMessageId?: string | null
  replyTargetSessionId?: string | null
  targetSessionId?: string | null
  participants: readonly GroupAddressingParticipant[]
}

export interface GroupAddressingResult {
  tier: 1 | 2 | 3 | 4 | 5
  matched: boolean
  broadcast: boolean
  participant?: GroupAddressingParticipant
  matchedToken?: string
}

/**
 * Deterministic 5-tier group addressing:
 * 1. Exact session / reply target match
 * 2. Explicit `@mention` ref (`participantRef` / `agentSpecId`)
 * 3. Exact display name / alias match (`@Name` or direct name token)
 * 4. Role match (`@role` or role keyword)
 * 5. Broadcast (`@all`, `@所有人`, `*`, `broadcast`, `@here`)
 */
export function resolveGroupAddressing(input: GroupAddressingInput): GroupAddressingResult {
  const trimmed = input.text.trim()
  const lower = trimmed.toLowerCase()
  const mentionSet = new Set((input.mentions ?? []).map((m) => m.trim()).filter(Boolean))

  // Tier 1: Exact sessionId or replyTargetSessionId
  if (input.targetSessionId || input.replyTargetSessionId) {
    const key = (input.targetSessionId ?? input.replyTargetSessionId)!.trim()
    const exact = input.participants.find((p) => p.sessionId === key)
    if (exact) {
      return { tier: 1, matched: true, broadcast: false, participant: exact, matchedToken: key }
    }
  }

  // Tier 2: Explicit @mention ref
  if (mentionSet.size > 0) {
    const byMention = input.participants.find(
      (p) =>
        (p.participantRef && mentionSet.has(p.participantRef)) ||
        (p.agentSpecId && mentionSet.has(p.agentSpecId)) ||
        (p.sessionId && mentionSet.has(p.sessionId)),
    )
    if (byMention) {
      return {
        tier: 2,
        matched: true,
        broadcast: false,
        participant: byMention,
        matchedToken: byMention.participantRef ?? byMention.agentSpecId ?? byMention.sessionId,
      }
    }
  }

  // Tier 3: Exact display name / alias / agentSpecId text mention
  for (const p of input.participants) {
    const names = [p.displayName, p.agentSpecId, ...(p.aliases ?? [])]
      .filter((x): x is string => Boolean(x && x.trim()))
      .map((x) => x.trim())
    for (const name of names) {
      const nLower = name.toLowerCase()
      if (lower.includes(`@${nLower}`) || lower === nLower || trimmed.includes(name)) {
        return { tier: 3, matched: true, broadcast: false, participant: p, matchedToken: name }
      }
    }
  }

  // Tier 4: Role match
  for (const p of input.participants) {
    const role = p.role?.trim()
    if (!role) continue
    const rLower = role.toLowerCase()
    if (lower.includes(`@${rLower}`) || new RegExp(`\\b${rLower.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`, 'iu').test(trimmed)) {
      return { tier: 4, matched: true, broadcast: false, participant: p, matchedToken: role }
    }
  }

  // Tier 5: Broadcast
  if (
    trimmed === '*' ||
    /(?:^|\s)(?:@all|@所有人|@here|@channel|broadcast|@coordinator)(?:\s|$|[，。,.!?！？])/iu.test(trimmed)
  ) {
    return { tier: 5, matched: true, broadcast: true, matchedToken: 'broadcast' }
  }

  return { tier: 5, matched: false, broadcast: false }
}

export interface ObservedAmbientMessage {
  grant?: ObservationGrant
  owner: string
  stream: string
  eventId: string
  senderId: string
  authorKind: 'human' | 'bot' | 'agent'
  text: string
  mentions: string[]
  replyTo: string | null
  sorEvidenceRefs: string[]
  status: AmbientObservationStatus
  observedAt: number
  receivedAt: number | null
  reason: string | null
}

export interface ObserveAmbientMessageInput {
  grant?: ObservationGrant
  owner: string
  stream: string
  eventId: string
  senderId: string
  authorKind?: 'human' | 'bot' | 'agent'
  text: string
  mentions?: readonly string[]
  ownerRefs?: readonly string[]
  ownerNames?: readonly string[]
  replyTo?: string | null
  replyToIsOwner?: boolean
  sorEvidenceRefs?: readonly string[]
  sourceTimeMs?: number
  nowMs?: number
}

export interface ObserveAmbientResult {
  accepted: boolean
  status: AmbientObservationStatus | 'ignored'
  effectiveGroupPolicy: Exclude<GroupListeningPolicy, 'inherit'>
  effectiveBotPolicy: BotPolicy
  reason: string
}

export interface AmbientVerdict {
  attention?: 'needs' | 'suggest'
  engage: boolean
  reason: string
  triggerEventId: string | null
  sorEvidenceRefs?: readonly string[]
  replyText?: string | null
}

type AmbientDecision = AmbientVerdict | { wait: 'depth' | 'policy' } | null | undefined
const readyObservation = "COALESCE(reason,'') NOT IN ('waiting_for_reader','waiting_for_depth','waiting_for_policy')"
export type AmbientVerdictPort = (batch: readonly ObservedAmbientMessage[]) => Promise<AmbientDecision> | AmbientDecision

export interface AmbientBatchEvaluationResult {
  stream: string
  evaluated: boolean
  engaged: boolean
  triggerEventId: string | null
  promotedIds: string[]
  collapsed: boolean
  reason: string
}

export interface AmbientEngagementOptions {
  defaultGroupPolicy?: Exclude<GroupListeningPolicy, 'inherit'>
  defaultBotPolicy?: BotPolicy
  quiescenceMs?: number
  maxBatchSize?: number
  requireSorEvidence?: boolean
  judge?: AmbientVerdictPort
  nowMs?: () => number
  /** The process-wide loop ledger; a private one is opened only for isolated use. */
  loops?: UnifiedLoopLedger
}

/**
 * Decides whether and when the agent joins a group conversation: listening policy, quiescence
 * batching, anti-ping-pong, evidence requirements and the reply loop. It never calls a model itself;
 * the verdict comes through `judge`, which is wired to the single PerceptionJudge (the one judgment
 * shared with chat triage), so there is exactly one judge in the perception pipeline.
 */
export class AmbientEngagement {
  private readonly db: DatabaseSync
  private readonly defaultGroupPolicy: Exclude<GroupListeningPolicy, 'inherit'>
  private readonly defaultBotPolicy: BotPolicy
  private readonly quiescenceMs: number
  private readonly maxBatchSize: number
  private readonly requireSorEvidence: boolean
  private readonly judge?: AmbientVerdictPort
  private readonly nowMs: () => number
  private readonly loops: UnifiedLoopLedger

  constructor(db: DatabaseSync, options: AmbientEngagementOptions = {}) {
    this.db = db
    this.defaultGroupPolicy = options.defaultGroupPolicy ?? 'mentions_only'
    this.defaultBotPolicy = options.defaultBotPolicy ?? 'group_updates'
    this.quiescenceMs = Math.max(0, options.quiescenceMs ?? DEFAULT_QUIESCENCE_MS)
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
    this.requireSorEvidence = options.requireSorEvidence ?? true
    this.judge = options.judge
    this.nowMs = options.nowMs ?? (() => Date.now())
    ensureAmbientEngagementSchema(this.db)
    migrateJudgeReceipts(this.db)
    this.loops = options.loops ?? new UnifiedLoopLedger(this.db, { nowMs: this.nowMs })
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT ambient_judge_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE ambient_judge_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO ambient_judge_write; RELEASE ambient_judge_write' : 'ROLLBACK')
      throw error
    }
  }

  setGroupPolicy(
    owner: string,
    stream: string,
    policy: { groupPolicy?: GroupListeningPolicy; botPolicy?: BotPolicy; nowMs?: number },
  ): { groupPolicy: GroupListeningPolicy; botPolicy: BotPolicy } {
    ensureAmbientEngagementSchema(this.db)
    const now = policy.nowMs ?? this.nowMs()
    const current = this.getStreamPolicy(owner, stream)
    const nextGroup = policy.groupPolicy ?? current.rawGroupPolicy
    const nextBot = policy.botPolicy ?? current.botPolicy
    this.db
      .prepare(
        `INSERT INTO ambient_policies(owner, stream, group_policy, bot_policy, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner, stream) DO UPDATE SET
           group_policy = excluded.group_policy,
           bot_policy = excluded.bot_policy,
           updated_at = excluded.updated_at`,
      )
      .run(owner, stream, nextGroup, nextBot, now)
    if (current.effectiveGroupPolicy !== 'every_message' &&
        (nextGroup === 'every_message' || (nextGroup === 'inherit' && this.defaultGroupPolicy === 'every_message'))) {
      this.db.prepare(`UPDATE ambient_observations SET reason=NULL WHERE owner=? AND stream=? AND status='observed'
        AND reason='waiting_for_policy'`).run(owner, stream)
    }
    return { groupPolicy: nextGroup, botPolicy: nextBot }
  }

  getStreamPolicy(
    owner: string,
    stream: string,
  ): {
    rawGroupPolicy: GroupListeningPolicy
    effectiveGroupPolicy: Exclude<GroupListeningPolicy, 'inherit'>
    botPolicy: BotPolicy
  } {
    ensureAmbientEngagementSchema(this.db)
    const row = this.db
      .prepare('SELECT group_policy, bot_policy FROM ambient_policies WHERE owner = ? AND stream = ?')
      .get(owner, stream) as { group_policy?: string; bot_policy?: string } | undefined
    const rawGroup = (row?.group_policy as GroupListeningPolicy | undefined) ?? 'inherit'
    const effectiveGroup = rawGroup === 'inherit' ? this.defaultGroupPolicy : rawGroup
    const botPolicy = (row?.bot_policy as BotPolicy | undefined) ?? this.defaultBotPolicy
    return {
      rawGroupPolicy: rawGroup,
      effectiveGroupPolicy: effectiveGroup,
      botPolicy,
    }
  }

  /**
   * Fixes the inverted `every_message` room check:
   * Returns `true` when the room is configured for `every_message` ambient observation
   * (either via explicit `scopeListening` or persisted `ambient_policies`).
   */
  shouldObserveRoom(owner: string, stream: string, scopeListening?: string): boolean {
    if (scopeListening !== undefined) {
      return scopeListening === 'every_message'
    }
    return this.getStreamPolicy(owner, stream).effectiveGroupPolicy === 'every_message'
  }

  private collapseBatch(owner: string, stream: string, batch: readonly ObservedAmbientMessage[], reason: string): void {
    if (batch.length === 0) return
    this.write(() => {
      const stmt = this.db.prepare(
        `UPDATE ambient_observations
         SET status = 'collapsed', reason = ?
         WHERE owner = ? AND stream = ? AND event_id = ? AND status = 'observed'`,
      )
      for (const msg of batch) {
        stmt.run(reason, owner, stream, msg.eventId)
      }
    })
  }

  private isDirectedToOwner(input: ObserveAmbientMessageInput): boolean {
    if (input.replyToIsOwner) return true
    const ownerRefs = new Set([ownerKey(input.owner), ...(input.ownerRefs ?? [])])
    if ((input.mentions ?? []).some((m) => ownerRefs.has(m))) {
      return true
    }
    const participants: GroupAddressingParticipant[] = [
      {
        participantRef: input.ownerRefs?.[0],
        displayName: input.ownerNames?.[0] ?? input.owner,
        aliases: [...(input.ownerNames ?? [])],
        isOwner: true,
      },
    ]
    const addr = resolveGroupAddressing({
      text: input.text,
      mentions: input.mentions,
      replyToMessageId: input.replyTo,
      participants,
    })
    return addr.matched && !addr.broadcast && addr.participant?.isOwner === true
  }

  observeMessage(input: ObserveAmbientMessageInput): ObserveAmbientResult {
    ensureAmbientEngagementSchema(this.db)
    const now = input.nowMs ?? this.nowMs()
    const authorKind = input.authorKind ?? 'human'
    const policy = this.getStreamPolicy(input.owner, input.stream)

    // Anti-ping-pong marker guard
    if (hasAiAvatarMarker(input.text)) {
      return {
        accepted: false,
        status: 'ignored',
        effectiveGroupPolicy: policy.effectiveGroupPolicy,
        effectiveBotPolicy: policy.botPolicy,
        reason: 'ai_avatar_marker_ignored',
      }
    }

    // Per-bot policy
    if (authorKind === 'bot' || authorKind === 'agent') {
      if (policy.botPolicy === 'ignore') {
        return {
          accepted: false,
          status: 'ignored',
          effectiveGroupPolicy: policy.effectiveGroupPolicy,
          effectiveBotPolicy: policy.botPolicy,
          reason: 'bot_policy_ignore',
        }
      }
      if (policy.botPolicy === 'group_updates') {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO ambient_observations(
              owner, stream, event_id, sender_id, author_kind, text, mentions_json, reply_to,
              sor_evidence_json, status, observed_at, received_at, reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'collapsed', ?, NULL, 'bot_group_updates_only')`,
          )
          .run(
            input.owner,
            input.stream,
            input.eventId,
            input.senderId,
            authorKind,
            input.text,
            JSON.stringify(input.mentions ?? []),
            input.replyTo ?? null,
            JSON.stringify(input.sorEvidenceRefs ?? []),
            now,
          )
        return {
          accepted: false,
          status: 'collapsed',
          effectiveGroupPolicy: policy.effectiveGroupPolicy,
          effectiveBotPolicy: policy.botPolicy,
          reason: 'bot_group_updates_only',
        }
      }
    }

    // Per-group listening policy (`treat_like_person` follows group listening policy; `always_act` bypasses mentions_only)
    const bypassMentionsOnly =
      (authorKind === 'bot' || authorKind === 'agent') && policy.botPolicy === 'always_act'
    if (!bypassMentionsOnly && policy.effectiveGroupPolicy === 'mentions_only') {
      if (!this.isDirectedToOwner(input)) {
        return {
          accepted: false,
          status: 'ignored',
          effectiveGroupPolicy: policy.effectiveGroupPolicy,
          effectiveBotPolicy: policy.botPolicy,
          reason: 'mentions_only_unaddressed',
        }
      }
    }

    this.db
      .prepare(
        `INSERT OR IGNORE INTO ambient_observations(
          owner, stream, event_id, sender_id, author_kind, text, mentions_json, reply_to,
          sor_evidence_json, status, observed_at, received_at, reason, source_time, grant_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'observed', ?, NULL, NULL, ?, ?)`,
      )
      .run(
        input.owner,
        input.stream,
        input.eventId,
        input.senderId,
        authorKind,
        input.text,
        JSON.stringify(input.mentions ?? []),
        input.replyTo ?? null,
        JSON.stringify(input.sorEvidenceRefs ?? []),
        now,
        input.sourceTimeMs ?? null,
        input.grant ? JSON.stringify(input.grant) : null,
      )

    return {
      accepted: true,
      status: 'observed',
      effectiveGroupPolicy: policy.effectiveGroupPolicy,
      effectiveBotPolicy: policy.botPolicy,
      reason: 'buffered_observed',
    }
  }

  getObservation(owner: string, stream: string, eventId: string): ObservedAmbientMessage | null {
    const row = this.db
      .prepare('SELECT * FROM ambient_observations WHERE owner = ? AND stream = ? AND event_id = ?')
      .get(owner, stream, eventId)
    return row ? this.mapObservation(row) : null
  }

  listObservedBatch(owner: string, stream: string): ObservedAmbientMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ambient_observations
         WHERE owner = ? AND stream = ? AND status = 'observed'
           AND ${readyObservation}
         ORDER BY observed_at ASC, event_id ASC
         LIMIT ?`,
      )
      .all(owner, stream, this.maxBatchSize)
    // Keep arrival-order batching fair, but present each batch in source chronology.
    return rows.filter(row => row.grant_json === rows[0]?.grant_json).sort((a, b) => Number(a.source_time ?? a.observed_at) - Number(b.source_time ?? b.observed_at))
      .map((row) => this.mapObservation(row))
  }

  private mapObservation(row: Record<string, unknown>): ObservedAmbientMessage {
    return {
      ...(row.grant_json ? { grant: JSON.parse(String(row.grant_json)) as ObservationGrant } : {}),
      owner: String(row.owner),
      stream: String(row.stream),
      eventId: String(row.event_id),
      senderId: String(row.sender_id),
      authorKind: String(row.author_kind) as ObservedAmbientMessage['authorKind'],
      text: String(row.text),
      mentions: JSON.parse(String(row.mentions_json ?? '[]')) as string[],
      replyTo: row.reply_to == null ? null : String(row.reply_to),
      sorEvidenceRefs: JSON.parse(String(row.sor_evidence_json ?? '[]')) as string[],
      status: String(row.status) as AmbientObservationStatus,
      observedAt: Number(row.observed_at),
      receivedAt: row.received_at == null ? null : Number(row.received_at),
      reason: row.reason == null ? null : String(row.reason),
    }
  }

  /**
   * Evaluates a room's `observed` batch once room quiescence debounce has elapsed (or batch cap reached).
   * Atomically flips `observed -> received` ONLY if:
   * - Judge is available and returns `{ engage: true, triggerEventId, reason }`
   * - `triggerEventId` exists in the `observed` batch
   * - SoR evidence is present (when `requireSorEvidence` is enabled)
   * Otherwise fails silent with zero `observed -> received` promotion.
   */
  async evaluateRoom(
    owner: string,
    stream: string,
    opts: {
      nowMs?: number
      force?: boolean
      judge?: AmbientVerdictPort
    } = {},
  ): Promise<AmbientBatchEvaluationResult> {
    const now = opts.nowMs ?? this.nowMs()
    const batch = this.listObservedBatch(owner, stream)
    if (batch.length === 0) {
      return {
        stream,
        evaluated: false,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: true,
        reason: 'empty_batch',
      }
    }

    const latestObservedAt = batch.reduce((last, message) => Math.max(last, message.observedAt), -Infinity)
    const quiescent = now - latestObservedAt >= this.quiescenceMs
    if (!opts.force && !quiescent && batch.length < this.maxBatchSize) {
      return {
        stream,
        evaluated: false,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: false,
        reason: 'quiescence_debounce_pending',
      }
    }

    const judgeFn = opts.judge ?? this.judge
    const verdict = await Promise.resolve().then(() => judgeFn?.(batch)).catch(() => null)
    if (!verdict || 'wait' in verdict) {
      const reason = verdict ? 'waiting_for_' + verdict.wait : 'waiting_for_reader'
      const pending = this.db.prepare(`UPDATE ambient_observations SET reason=?
        WHERE owner=? AND stream=? AND event_id=? AND status='observed'`)
      this.write(() => { for (const row of batch) pending.run(reason,owner,stream,row.eventId) })
      return { stream, evaluated:false, engaged:false, triggerEventId:null, promotedIds:[], collapsed:false, reason }
    }
    if (verdict.engage !== true) {
      const noResp = collapseNoResponse(verdict?.replyText)
      const reason = verdict?.reason?.trim() || (noResp.suppressed ? 'no_response_collapsed' : 'judge_declined')
      this.collapseBatch(owner, stream, batch, reason)
      return {
        stream,
        evaluated: true,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: true,
        reason,
      }
    }

    const triggerId = verdict.triggerEventId?.trim() ?? ''
    const triggerMsg = batch.find((m) => m.eventId === triggerId)
    if (!triggerMsg) {
      // Trigger event absent from batch -> collapse atomically (zero row leak)
      this.collapseBatch(owner, stream, batch, 'missing_trigger_event_fail_silent')
      return {
        stream,
        evaluated: true,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: true,
        reason: 'missing_trigger_event_fail_silent',
      }
    }

    const hasSorEvidence =
      triggerMsg.sorEvidenceRefs.length > 0 ||
      Boolean(verdict.sorEvidenceRefs && verdict.sorEvidenceRefs.length > 0)
    if (this.requireSorEvidence && !hasSorEvidence) {
      // SoR evidence absent -> collapse atomically so batch isn't re-evaluated forever
      this.collapseBatch(owner, stream, batch, 'missing_sor_evidence_fail_silent')
      return {
        stream,
        evaluated: true,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: true,
        reason: 'missing_sor_evidence_fail_silent',
      }
    }

    const collapsedReply = verdict.replyText !== undefined ? collapseNoResponse(verdict.replyText) : null
    if (collapsedReply && collapsedReply.suppressed) {
      this.collapseBatch(owner, stream, batch, 'no_response_collapsed')
      return {
        stream,
        evaluated: true,
        engaged: false,
        triggerEventId: null,
        promotedIds: [],
        collapsed: true,
        reason: 'no_response_collapsed',
      }
    }

    const promotedIds = this.write(() => {
      const flipped = this.db
        .prepare(
          `UPDATE ambient_observations
           SET status = 'received', received_at = ?, reason = ?
           WHERE owner = ? AND stream = ? AND event_id = ? AND status = 'observed'
           RETURNING event_id`,
        )
        .get(now, verdict.reason, owner, stream, triggerMsg.eventId) as { event_id?: string } | undefined

      if (!flipped?.event_id) {
        return []
      }
      // Collapse other buffered messages in the same batch that weren't the trigger
      const collapseStmt = this.db.prepare(
        `UPDATE ambient_observations
         SET status = 'collapsed', reason = ?
         WHERE owner = ? AND stream = ? AND event_id = ? AND status = 'observed'`,
      )
      for (const msg of batch) {
        if (msg.eventId !== triggerMsg.eventId) {
          collapseStmt.run(`bundled_with:${triggerMsg.eventId}`, owner, stream, msg.eventId)
        }
      }
      return [String(flipped.event_id)]
    })

    if (promotedIds.length > 0) {
      this.loops.upsertRecord({
        owner,
        stream,
        dedupeKey: `ambient:${owner}:${stream}:${triggerMsg.eventId}`,
        state: 'pending_me',
        unifiedState: 'pending_me',
        kind: 'ambient_triage',
        direction: 'i_owe',
        title: triggerMsg.text.slice(0, 120) || `Ambient signal in ${stream}`,
        summary: verdict.reason,
        sourceRef: triggerMsg.eventId,
        counterparty: triggerMsg.senderId,
        sourceQuote: triggerMsg.text.slice(0, 240),
        originSource: 'ambient_judge',
        originId: triggerMsg.eventId,
        nowMs: now,
        metadata: {
          reason: verdict.reason,
          sorEvidenceRefs: triggerMsg.sorEvidenceRefs,
          verdictSorEvidenceRefs: verdict.sorEvidenceRefs ?? [],
          replyText: verdict.replyText ?? null,
        },
      })
    }

    return {
      stream,
      evaluated: true,
      engaged: promotedIds.length > 0,
      triggerEventId: promotedIds.length > 0 ? triggerMsg.eventId : null,
      promotedIds,
      collapsed: promotedIds.length === 0,
      reason: promotedIds.length > 0 ? verdict.reason : 'already_transitioned',
    }
  }

  resumePending(owner: string) {
    this.db.prepare(`UPDATE ambient_observations SET reason=NULL WHERE owner=? AND status='observed'
      AND reason='waiting_for_reader'`).run(owner)
  }

  resumeDepth(owner: string, streams: readonly string[]) {
    this.db.prepare(`UPDATE ambient_observations SET reason=NULL WHERE owner=? AND status='observed'
      AND reason='waiting_for_depth' AND stream IN (SELECT value FROM json_each(?))`).run(owner, JSON.stringify(streams))
  }

  async flushReadyRooms(
    owner: string,
    opts: { nowMs?: number; force?: boolean; judge?: AmbientVerdictPort } = {},
  ): Promise<AmbientBatchEvaluationResult[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT stream FROM ambient_observations
         WHERE owner = ? AND status = 'observed'
           AND ${readyObservation}
         ORDER BY stream ASC`,
      )
      .all(owner) as Array<{ stream: string }>
    const results: AmbientBatchEvaluationResult[] = []
    for (const row of rows) {
      results.push(await this.evaluateRoom(owner, String(row.stream), opts))
    }
    return results
  }
}

function ownerKey(owner: string): string {
  return owner.trim()
}
