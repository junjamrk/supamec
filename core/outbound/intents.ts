import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { opSchema, outboundStates, parseRef, participantRefSchema, streamSchema } from '../domain.ts'
import type { Op, RedLineCode as DomainRedLineCode, Ref, SendChannel, SendMode } from '../domain.ts'
import { writeResultSchema } from '../ports.ts'
import type { WriteResult } from '../ports.ts'
import type { Migration } from '../storage/migrations.ts'
import { deriveFeishuIdempotencyKey } from '../connectors/feishu/write.ts'

export const outboundMigration: Migration = {
  id: '025-outbound-gate',
  dependsOn: ['005-intents'],
  sql: `
    CREATE TABLE personal_outbound_intents (
      owner TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      project TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      draft_id TEXT,
      draft_revision INTEGER NOT NULL CHECK (draft_revision >= 1),
      target TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('draft','approved','submitted','confirmed','unknown','denied','unsupported')),
      approved_at INTEGER,
      submitted_at INTEGER,
      resolved_at INTEGER,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY(owner, idempotency_key)
    );
    CREATE INDEX personal_outbound_intents_state ON personal_outbound_intents(owner, state, updated_at);
    CREATE INDEX personal_outbound_intents_resolved ON personal_outbound_intents(owner, resolved_at);
    CREATE TABLE outbound_settings (
      owner TEXT PRIMARY KEY,
      stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
      stopped_at INTEGER,
      reason TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE outbound_breaker (
      owner TEXT PRIMARY KEY,
      consecutive_auto INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_auto >= 0),
      tripped_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `,
}

export const outboundV2Migration: Migration = {
  id: '027-outbound-v2',
  dependsOn: ['025-outbound-gate'],
  sql: `
    CREATE TABLE outbound_breaker_v2 (
      owner TEXT NOT NULL,
      stream TEXT NOT NULL DEFAULT '_default',
      consecutive_auto_sends INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_auto_sends >= 0),
      window_started_at INTEGER NOT NULL,
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      locked_until INTEGER,
      PRIMARY KEY (owner, stream)
    );
    INSERT OR IGNORE INTO outbound_breaker_v2 (
      owner, stream, consecutive_auto_sends, window_started_at, consecutive_failures, locked_until
    )
    SELECT owner, '_legacy_global', consecutive_auto, updated_at, 0, tripped_at
    FROM outbound_breaker;

    CREATE TABLE outbound_echo_registry (
      owner TEXT NOT NULL,
      message_id TEXT PRIMARY KEY,
      stream TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      reply_prefix_hash TEXT NOT NULL,
      source_intent_id TEXT,
      send_channel TEXT NOT NULL CHECK (send_channel IN ('lark_cli_auto','larkx_manual','larkx_auto_risk')),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX outbound_echo_registry_lookup ON outbound_echo_registry(owner, stream, expires_at);

    CREATE TABLE outbound_send_modes (
      owner TEXT NOT NULL,
      contact_ref TEXT NOT NULL,
      category TEXT NOT NULL,
      initiative TEXT NOT NULL CHECK (initiative IN ('strict','normal','proactive')) DEFAULT 'normal',
      send_mode TEXT NOT NULL CHECK (send_mode IN ('strict','default','auto-60s','auto-silent')) DEFAULT 'default',
      unmodified_14d_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, contact_ref, category)
    );

    CREATE TABLE send_mode_promotion_events (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      contact_ref TEXT NOT NULL,
      category TEXT NOT NULL,
      modified INTEGER NOT NULL CHECK (modified IN (0, 1)),
      at INTEGER NOT NULL
    );
    CREATE INDEX send_mode_promotion_window ON send_mode_promotion_events(owner, contact_ref, category, at);

    ALTER TABLE outbound_settings ADD COLUMN allow_larkx_auto_send INTEGER NOT NULL DEFAULT 0 CHECK (allow_larkx_auto_send IN (0, 1));
  `,
}

export type OutboundState = typeof outboundStates[number]
export type TargetKind = 'dm' | 'group' | 'topic' | 'agent'
export type Sensitivity = 'normal' | 'l4' | 'unknown'
export type RedLineCode = DomainRedLineCode
export type OutboundActionKind = 'message' | 'business_write' | 'git_push_or_mr'
export type AudienceWarningCode = 'outside_members' | 'external_members'
export type OutboundErrorStatus = 400 | 403 | 404 | 409 | 423
export type OutboundErrorCode =
  | 'stopped'
  | 'not_found'
  | 'conflict'
  | 'stale_approval'
  | 'invalid_state'
  | 'p1_manual_only'

export class OutboundError extends Error {
  readonly status: OutboundErrorStatus
  readonly code: OutboundErrorCode

  constructor(status: OutboundErrorStatus, code: OutboundErrorCode, message: string) {
    super(message)
    this.name = 'OutboundError'
    this.status = status
    this.code = code
  }
}

export interface ProvenanceItem {
  kind: 'conversation' | 'entity'
  ref: string
  sensitivity: Sensitivity
}

export interface RedLineHit {
  code: RedLineCode
  reason: string
  refs: string[]
}

export interface RedLineInput {
  target: Ref
  targetKind: TargetKind
  provenance: readonly ProvenanceItem[]
  actionKind?: OutboundActionKind
  ownerHasSentToTarget?: boolean
  ownerHasPostedInTarget?: boolean
  op?: Op
  text?: string
  audience?: readonly Ref[]
  externalMembers?: readonly Ref[]
  ownerTenant?: string
  hasMentionAll?: boolean
}

export interface AudienceWarning {
  code: AudienceWarningCode
  count: number
  message: string
}

export interface GroupAudienceInput {
  targetKind: TargetKind
  targetMembers: readonly Ref[]
  sourceMembers?: readonly Ref[]
  ownerTenant?: string
  externalMembers?: readonly Ref[]
}

export interface IntentIdempotencyKeyInput {
  owner: string
  sourceRef: string
  target: Ref
  op: Op
  draftRevision: number
  resendIndex?: number
}

export interface ApprovalBinding {
  draftRevision: number
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
}

export interface NormalizedApprovalBinding {
  draftRevision: number
  knowledgeRevisions: string[]
  audience: Ref[]
  grantVersion: string
}

export interface StopState {
  owner: string
  stopped: boolean
  stoppedAt: number | null
  reason: string | null
  updatedAt: number
}

export interface OutboundIntentRecord {
  owner: string
  idempotencyKey: string
  project: string
  sourceRef: string
  draftId?: string
  draftRevision: number
  resendIndex: number
  target: Ref
  targetKind: TargetKind
  op: Op
  knowledgeRevisions: string[]
  audience: Ref[]
  grantVersion: string
  provenance: ProvenanceItem[]
  redLines: RedLineHit[]
  audienceWarnings: AudienceWarning[]
  state: OutboundState
  createdAt: number
  approvedAt: number | null
  submittedAt: number | null
  resolvedAt: number | null
  updatedAt: number
  acknowledgedRedLines?: boolean
  receipt?: Ref
  deeplink?: string
  degraded?: boolean
  manualResolution?: boolean
  resolution?: 'mark_sent' | 'abandon' | 'resend'
  resolutionNote?: string
  resubmittedAs?: string
  revertedReason?: string
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  contactRef?: string
  category?: string
  sendMode?: SendMode
  sendChannel?: SendChannel
  isChildSession?: boolean
  memoryTrustTags?: string[]
  effectiveText?: string
  jitterMs?: number
  banRiskWarning?: string
}

export interface SaveDraftIntentInput {
  owner: string
  idempotencyKey: string
  project: string
  sourceRef: string
  draftId?: string
  draftRevision: number
  resendIndex?: number
  target: Ref
  targetKind: TargetKind
  op: Op
  knowledgeRevisions: readonly string[]
  audience: readonly Ref[]
  grantVersion: string
  provenance: readonly ProvenanceItem[]
  redLines: readonly RedLineHit[]
  audienceWarnings: readonly AudienceWarning[]
  actionKind?: OutboundActionKind
  contextScopeKey?: string
  contextRev?: number
  contactRef?: string
  category?: string
  sendMode?: SendMode
  sendChannel?: SendChannel
  isChildSession?: boolean
  memoryTrustTags?: readonly string[]
  effectiveText?: string
  jitterMs?: number
  banRiskWarning?: string
}

export interface IntentFilter {
  state?: OutboundState | readonly OutboundState[]
  project?: string
  sourceRef?: string
  limit?: number
}

const VALID_STATES = new Set<string>(outboundStates)

function validTime(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('Expected a valid host timestamp in milliseconds')
  }
  return value
}

function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  }
  return value
}

function requireRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OutboundError(400, 'invalid_state', 'draftRevision must be a positive safe integer')
  }
  return value
}

function requireResendIndex(value: number | undefined): number {
  const index = value ?? 0
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new OutboundError(400, 'invalid_state', 'resendIndex must be a non-negative safe integer')
  }
  return index
}

function parseStream(value: Ref): Ref {
  const parsed = streamSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
  }
  return parsed.data
}

function parseOp(value: Op): Op {
  const parsed = opSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
  }
  return parsed.data
}

function normalizeAudience(values: readonly Ref[]): Ref[] {
  const unique = new Set<Ref>()
  for (const value of values) {
    const parsed = participantRefSchema.safeParse(value)
    if (!parsed.success) {
      throw new OutboundError(400, 'invalid_state', 'Invalid participant ref in audience')
    }
    unique.add(parsed.data)
  }
  return [...unique].sort() as Ref[]
}

function normalizeKnowledge(values: readonly string[]): string[] {
  return [...new Set(values.map(v => requireText(v, 'knowledgeRevision')))].sort()
}

function normalizeProvenance(items: readonly ProvenanceItem[]): ProvenanceItem[] {
  const seen = new Map<string, ProvenanceItem>()
  for (const item of items) {
    const ref = requireText(item.ref, 'provenance.ref')
    const key = `${item.kind}\0${ref}\0${item.sensitivity}`
    if (!seen.has(key)) {
      seen.set(key, { kind: item.kind, ref, sensitivity: item.sensitivity })
    }
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, item]) => item)
}

function normalizeRedLines(items: readonly RedLineHit[]): RedLineHit[] {
  return [...items]
    .map(item => ({ code: item.code, reason: item.reason, refs: [...new Set(item.refs)].sort() }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

function normalizeWarnings(items: readonly AudienceWarning[]): AudienceWarning[] {
  return [...items]
    .map(item => ({ code: item.code, count: item.count, message: item.message }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(k => record[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`
}

function creationSnapshot(record: OutboundIntentRecord) {
  return {
    owner: record.owner,
    idempotencyKey: record.idempotencyKey,
    project: record.project,
    sourceRef: record.sourceRef,
    draftId: record.draftId ?? null,
    draftRevision: record.draftRevision,
    resendIndex: record.resendIndex,
    target: record.target,
    targetKind: record.targetKind,
    op: record.op,
    knowledgeRevisions: record.knowledgeRevisions,
    audience: record.audience,
    grantVersion: record.grantVersion,
    provenance: record.provenance,
    redLines: record.redLines,
    audienceWarnings: record.audienceWarnings,
    ...(record.actionKind !== undefined ? { actionKind: record.actionKind } : {}),
    ...(record.contextScopeKey !== undefined ? { contextScopeKey: record.contextScopeKey } : {}),
    ...(record.contextRev !== undefined ? { contextRev: record.contextRev } : {}),
    ...(record.contactRef !== undefined ? { contactRef: record.contactRef } : {}),
    ...(record.category !== undefined ? { category: record.category } : {}),
    ...(record.sendMode !== undefined ? { sendMode: record.sendMode } : {}),
    ...(record.sendChannel !== undefined ? { sendChannel: record.sendChannel } : {}),
    ...(record.isChildSession !== undefined ? { isChildSession: record.isChildSession } : {}),
    ...(record.memoryTrustTags !== undefined ? { memoryTrustTags: record.memoryTrustTags } : {}),
    ...(record.effectiveText !== undefined ? { effectiveText: record.effectiveText } : {}),
    ...(record.jitterMs !== undefined ? { jitterMs: record.jitterMs } : {}),
    ...(record.banRiskWarning !== undefined ? { banRiskWarning: record.banRiskWarning } : {}),
  }
}

export function bindingOf(record: OutboundIntentRecord): NormalizedApprovalBinding {
  return {
    draftRevision: record.draftRevision,
    knowledgeRevisions: [...record.knowledgeRevisions],
    audience: [...record.audience],
    grantVersion: record.grantVersion,
  }
}

export function normalizeBinding(binding: ApprovalBinding): NormalizedApprovalBinding {
  return {
    draftRevision: requireRevision(binding.draftRevision),
    knowledgeRevisions: normalizeKnowledge(binding.knowledgeRevisions),
    audience: normalizeAudience(binding.audience),
    grantVersion: requireText(binding.grantVersion, 'grantVersion'),
  }
}

export function bindingsMatch(current: ApprovalBinding, expected: ApprovalBinding): boolean {
  return isDeepStrictEqual(normalizeBinding(current), normalizeBinding(expected))
}

export function computeIntentIdempotencyKey(input: IntentIdempotencyKeyInput): string {
  const payload = canonicalJson({
    owner: requireText(input.owner, 'owner'),
    sourceRef: requireText(input.sourceRef, 'sourceRef'),
    target: parseStream(input.target),
    op: parseOp(input.op),
    draftRevision: requireRevision(input.draftRevision),
    resendIndex: requireResendIndex(input.resendIndex),
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export function feishuKey(idempotencyKey: string, opIndex = 0): string {
  return deriveFeishuIdempotencyKey(idempotencyKey, opIndex)
}

const COMMITMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:eta|eod|eow|cob|deadline|due\s+(?:by|on)|by\s+(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end\s+of|eod|eow|\d{1,2}[:.]\d{2}|\d{4}-\d{1,2}-\d{1,2}|q[1-4])|within\s+\d+\s*(?:min|mins|minute|minutes|hour|hours|hr|hrs|day|days|week|weeks)|i['’]?ll\s+(?:send|deliver|ship|finish|complete|fix|get\s+back|reply|handle|follow\s+up)|we\s+will\s+(?:deliver|ship|finish|complete|send|allocate|approve)|will\s+(?:deliver|ship|finish|complete|send)\s+(?:by|before|today|tomorrow))\b/iu,
  /(?:今天|今晚|明[天晚早]|后天|本周[一二三四五六日末]?|下周[一二三四五六日末]?|月底|季度末|Q[1-4]|\d{1,2}点[半前]?|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{1,2}-\d{1,2}|周[一二三四五六日末])(?:[之以]?前|以内|内|完成|交付|上线|发给你|发你|给到|回复|搞定|确认)/u,
  /(?:预计|预期|排期|死线|截止(?:时间|日期)?|交付时间|承诺|保证|答应|我来负责|我来跟进|算我的)/u,
  /\b(?:headcount|hc|budget|allocate\s+(?:headcount|budget|resources?|engineers?)|approve\s+budget|funding|man-?days?|person-?days?)\b/iu,
  /(?:预算|拨款|审批预算|增加(?:人力|HC|hc|编制|名额|预算|资源)|调拨(?:资源|人力)|承诺(?:资源|预算|人力|HC|hc)|投入\s*\d+\s*(?:人|个人力|人天|人月|万|元))/u,
]

const MENTION_ALL_PATTERN = /(?:^|\s)@(?:all\b|所有人)/iu

export function extractOpText(op: Op | undefined): string {
  if (!op) return ''
  if (op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') return op.text
  return ''
}

export function detectCommitmentCues(text: string): string[] {
  const cues: string[] = []
  for (const pattern of COMMITMENT_PATTERNS) {
    const match = pattern.exec(text)
    if (match?.[0]) cues.push(match[0].trim())
  }
  return [...new Set(cues)]
}

export function hasMentionAllCue(text: string): boolean {
  return MENTION_ALL_PATTERN.test(text)
}

export function evaluateRedLines(input: RedLineInput): RedLineHit[] {
  const hits: RedLineHit[] = []
  const sensitiveRefs = new Set<string>()
  for (const item of input.provenance) {
    const isRestricted = item.sensitivity === 'l4' || item.sensitivity === 'unknown'
    const isSameConversation = item.kind === 'conversation' && item.ref === input.target
    if (isRestricted && !isSameConversation) {
      sensitiveRefs.add(item.ref)
    }
  }
  if (sensitiveRefs.size > 0) {
    hits.push({
      code: 'sensitive_disclosure',
      reason: 'Draft uses l4 or unknown sensitivity provenance outside its source conversation',
      refs: [...sensitiveRefs].sort(),
    })
  }
  if (input.targetKind === 'dm' && input.ownerHasSentToTarget !== true) {
    hits.push({
      code: 'first_contact',
      reason: 'First or unverified direct message to this recipient',
      refs: [input.target],
    })
  } else if ((input.targetKind === 'group' || input.targetKind === 'topic') && input.ownerHasPostedInTarget !== true) {
    hits.push({
      code: 'first_contact',
      reason: 'First or unverified message in this group conversation',
      refs: [input.target],
    })
  }
  if (input.actionKind === 'business_write') {
    hits.push({
      code: 'business_write',
      reason: 'Draft performs a business system state write (approval / ticket / form)',
      refs: [input.target],
    })
  } else if (input.actionKind === 'git_push_or_mr') {
    hits.push({
      code: 'git_push_or_mr',
      reason: 'Draft performs a repository write (git push / MR create or merge)',
      refs: [input.target],
    })
  }

  const text = input.text ?? extractOpText(input.op)
  if (text.length > 0) {
    const commitmentCues = detectCommitmentCues(text)
    if (commitmentCues.length > 0) {
      hits.push({
        code: 'commitment',
        reason: 'Draft contains ETA, deadline, date promise, or resource/headcount/budget commitment',
        refs: commitmentCues,
      })
    }
  }

  const largeAudienceRefs = new Set<string>()
  if (input.hasMentionAll === true || (text.length > 0 && hasMentionAllCue(text))) {
    largeAudienceRefs.add('@all')
  }
  if (input.externalMembers !== undefined) {
    for (const member of input.externalMembers) {
      largeAudienceRefs.add(member)
    }
  }
  if (input.ownerTenant !== undefined && input.audience !== undefined) {
    for (const member of input.audience) {
      if (parseRef(member).tenant !== input.ownerTenant) {
        largeAudienceRefs.add(member)
      }
    }
  }
  if (input.audience !== undefined && input.audience.length >= 100) {
    largeAudienceRefs.add(`audience:${input.audience.length}`)
  }
  if (largeAudienceRefs.size > 0) {
    hits.push({
      code: 'large_audience',
      reason: 'Draft targets @all, external tenant members, or a large audience (>= 100)',
      refs: [...largeAudienceRefs].sort(),
    })
  }
  return hits
}

export function evaluateGroupAudience(input: GroupAudienceInput): AudienceWarning[] {
  if (input.targetKind === 'dm' && input.targetMembers.length === 0 && (input.externalMembers?.length ?? 0) === 0) {
    return []
  }
  const warnings: AudienceWarning[] = []
  const targetSet = new Set<Ref>(input.targetMembers)

  if (input.sourceMembers !== undefined) {
    const sourceSet = new Set<Ref>(input.sourceMembers)
    let outsideCount = 0
    for (const member of targetSet) {
      if (!sourceSet.has(member)) outsideCount += 1
    }
    if (outsideCount > 0) {
      warnings.push({
        code: 'outside_members',
        count: outsideCount,
        message: `有 ${outsideCount} 人不在原会话里`,
      })
    }
  }

  const externalSet = new Set<string>()
  if (input.externalMembers !== undefined) {
    for (const member of input.externalMembers) {
      externalSet.add(member)
    }
  }
  if (input.ownerTenant !== undefined) {
    for (const member of targetSet) {
      if (parseRef(member).tenant !== input.ownerTenant) {
        externalSet.add(member)
      }
    }
  }
  if (externalSet.size > 0) {
    warnings.push({
      code: 'external_members',
      count: externalSet.size,
      message: '含外部成员',
    })
  }
  return warnings
}

function sameOutcome(record: OutboundIntentRecord, result: WriteResult): boolean {
  if (record.state !== result.state) return false
  if ((record.degraded ?? false) !== (result.degraded ?? false)) return false
  if (result.state === 'confirmed') return record.receipt === result.receipt
  return record.deeplink === result.deeplink
}

export class OutboundStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  get rawDb(): DatabaseSync {
    return this.db
  }

  hasV2Schema(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_send_modes'").get()
      && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbound_echo_registry'").get(),
    )
  }

  private write<T>(work: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT outbound_store_write' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec(nested ? 'RELEASE outbound_store_write' : 'COMMIT')
      return result
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO outbound_store_write; RELEASE outbound_store_write' : 'ROLLBACK')
      throw error
    }
  }

  private readIntent(owner: string, key: string): OutboundIntentRecord | null {
    const row = this.db
      .prepare('SELECT data FROM personal_outbound_intents WHERE owner = ? AND idempotency_key = ?')
      .get(owner, key)
    return row ? (JSON.parse(String(row.data)) as OutboundIntentRecord) : null
  }

  private persistUpdate(record: OutboundIntentRecord): OutboundIntentRecord {
    const data = JSON.stringify(record)
    this.db
      .prepare(`
        UPDATE personal_outbound_intents
        SET state = ?, approved_at = ?, submitted_at = ?, resolved_at = ?, updated_at = ?, data = ?
        WHERE owner = ? AND idempotency_key = ?
      `)
      .run(
        record.state,
        record.approvedAt,
        record.submittedAt,
        record.resolvedAt,
        record.updatedAt,
        data,
        record.owner,
        record.idempotencyKey,
      )
    return JSON.parse(data) as OutboundIntentRecord
  }

  private insertDraftInTx(input: SaveDraftIntentInput, at: number): OutboundIntentRecord {
    const owner = requireText(input.owner, 'owner')
    const idempotencyKey = requireText(input.idempotencyKey, 'idempotencyKey')
    const draftId = input.draftId === undefined ? undefined : requireText(input.draftId, 'draftId')
    const candidate: OutboundIntentRecord = {
      owner,
      idempotencyKey,
      project: requireText(input.project, 'project'),
      sourceRef: requireText(input.sourceRef, 'sourceRef'),
      ...(draftId !== undefined ? { draftId } : {}),
      draftRevision: requireRevision(input.draftRevision),
      resendIndex: requireResendIndex(input.resendIndex),
      target: parseStream(input.target),
      targetKind: input.targetKind,
      op: parseOp(input.op),
      knowledgeRevisions: normalizeKnowledge(input.knowledgeRevisions),
      audience: normalizeAudience(input.audience),
      grantVersion: requireText(input.grantVersion, 'grantVersion'),
      provenance: normalizeProvenance(input.provenance),
      redLines: normalizeRedLines(input.redLines),
      audienceWarnings: normalizeWarnings(input.audienceWarnings),
      ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
      ...(input.contextScopeKey !== undefined ? { contextScopeKey: requireText(input.contextScopeKey, 'contextScopeKey') } : {}),
      ...(input.contextRev !== undefined ? { contextRev: input.contextRev } : {}),
      ...(input.contactRef !== undefined ? { contactRef: requireText(input.contactRef, 'contactRef') } : {}),
      ...(input.category !== undefined ? { category: requireText(input.category, 'category') } : {}),
      ...(input.sendMode !== undefined ? { sendMode: input.sendMode } : {}),
      ...(input.sendChannel !== undefined ? { sendChannel: input.sendChannel } : {}),
      ...(input.isChildSession !== undefined ? { isChildSession: input.isChildSession } : {}),
      ...(input.memoryTrustTags !== undefined ? { memoryTrustTags: [...new Set(input.memoryTrustTags)].sort() } : {}),
      ...(input.effectiveText !== undefined ? { effectiveText: input.effectiveText } : {}),
      ...(input.jitterMs !== undefined ? { jitterMs: input.jitterMs } : {}),
      ...(input.banRiskWarning !== undefined ? { banRiskWarning: input.banRiskWarning } : {}),
      state: 'draft',
      createdAt: at,
      approvedAt: null,
      submittedAt: null,
      resolvedAt: null,
      updatedAt: at,
    }
    const existing = this.readIntent(owner, idempotencyKey)
    if (existing) {
      if (!isDeepStrictEqual(creationSnapshot(existing), creationSnapshot(candidate))) {
        throw new OutboundError(409, 'conflict', 'Idempotency key already used with a different payload')
      }
      return existing
    }
    const data = JSON.stringify(candidate)
    this.db
      .prepare(`
        INSERT INTO personal_outbound_intents(
          owner, idempotency_key, project, source_ref, draft_id, draft_revision,
          target, state, approved_at, submitted_at, resolved_at, updated_at, data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        candidate.owner,
        candidate.idempotencyKey,
        candidate.project,
        candidate.sourceRef,
        candidate.draftId ?? null,
        candidate.draftRevision,
        candidate.target,
        candidate.state,
        candidate.approvedAt,
        candidate.submittedAt,
        candidate.resolvedAt,
        candidate.updatedAt,
        data,
      )
    return JSON.parse(data) as OutboundIntentRecord
  }

  private readStopRow(owner: string): StopState {
    const row = this.db
      .prepare('SELECT stopped, stopped_at, reason, updated_at FROM outbound_settings WHERE owner = ?')
      .get(owner)
    if (!row) {
      return { owner, stopped: false, stoppedAt: null, reason: null, updatedAt: 0 }
    }
    return {
      owner,
      stopped: Number(row.stopped) === 1,
      stoppedAt: row.stopped_at == null ? null : Number(row.stopped_at),
      reason: row.reason == null ? null : String(row.reason),
      updatedAt: Number(row.updated_at),
    }
  }

  getStopState(owner: string): StopState {
    return this.readStopRow(requireText(owner, 'owner'))
  }

  isStopped(owner: string): boolean {
    return this.getStopState(owner).stopped
  }

  setStopped(owner: string, stopped: boolean, at: number, reason?: string): StopState {
    const normalizedOwner = requireText(owner, 'owner')
    const timestamp = validTime(at)
    const stoppedAt = stopped ? timestamp : null
    const savedReason = reason === undefined ? null : reason
    return this.write(() => {
      this.db
        .prepare(`
          INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(owner) DO UPDATE SET
            stopped = excluded.stopped,
            stopped_at = excluded.stopped_at,
            reason = excluded.reason,
            updated_at = excluded.updated_at
        `)
        .run(normalizedOwner, stopped ? 1 : 0, stoppedAt, savedReason, timestamp)
      return {
        owner: normalizedOwner,
        stopped,
        stoppedAt,
        reason: savedReason,
        updatedAt: timestamp,
      }
    })
  }

  getAllowLarkxAutoSend(owner: string): boolean {
    const normalizedOwner = requireText(owner, 'owner')
    const hasColumn = Boolean(
      this.db.prepare("SELECT 1 FROM pragma_table_info('outbound_settings') WHERE name = 'allow_larkx_auto_send'").get(),
    )
    if (!hasColumn) return false
    const row = this.db
      .prepare('SELECT allow_larkx_auto_send FROM outbound_settings WHERE owner = ?')
      .get(normalizedOwner)
    return Number(row?.allow_larkx_auto_send ?? 0) === 1
  }

  setAllowLarkxAutoSend(
    owner: string,
    allow: boolean,
    at: number,
  ): { owner: string, allowLarkxAutoSend: boolean, updatedAt: number } {
    const normalizedOwner = requireText(owner, 'owner')
    const timestamp = validTime(at)
    const allowFlag = allow ? 1 : 0
    return this.write(() => {
      this.db
        .prepare(`
          INSERT INTO outbound_settings(owner, stopped, stopped_at, reason, updated_at, allow_larkx_auto_send)
          VALUES (?, 0, NULL, NULL, ?, ?)
          ON CONFLICT(owner) DO UPDATE SET
            allow_larkx_auto_send = excluded.allow_larkx_auto_send,
            updated_at = excluded.updated_at
        `)
        .run(normalizedOwner, timestamp, allowFlag)
      return {
        owner: normalizedOwner,
        allowLarkxAutoSend: allow,
        updatedAt: timestamp,
      }
    })
  }

  saveDraftIntent(input: SaveDraftIntentInput, at: number): OutboundIntentRecord {
    const timestamp = validTime(at)
    return this.write(() => this.insertDraftInTx(input, timestamp))
  }

  getIntent(owner: string, key: string): OutboundIntentRecord | null {
    return this.readIntent(requireText(owner, 'owner'), requireText(key, 'idempotencyKey'))
  }

  listIntents(owner: string, filter: IntentFilter = {}): OutboundIntentRecord[] {
    const clauses: string[] = ['owner = ?']
    const params: SQLInputValue[] = [requireText(owner, 'owner')]

    if (filter.state !== undefined) {
      const states: readonly OutboundState[] = typeof filter.state === 'string' ? [filter.state] : filter.state
      if (states.length === 0) return []
      for (const state of states) {
        if (!VALID_STATES.has(state)) {
          throw new OutboundError(400, 'invalid_state', `Unknown outbound state: ${state}`)
        }
      }
      clauses.push(`state IN (${states.map(() => '?').join(', ')})`)
      params.push(...states)
    }
    if (filter.project !== undefined) {
      clauses.push('project = ?')
      params.push(requireText(filter.project, 'project'))
    }
    if (filter.sourceRef !== undefined) {
      clauses.push('source_ref = ?')
      params.push(requireText(filter.sourceRef, 'sourceRef'))
    }
    let limitClause = ''
    if (filter.limit !== undefined) {
      if (!Number.isSafeInteger(filter.limit) || filter.limit < 1) {
        throw new RangeError('limit must be a positive safe integer')
      }
      limitClause = ' LIMIT ?'
      params.push(filter.limit)
    }
    const rows = this.db
      .prepare(`SELECT data FROM personal_outbound_intents WHERE ${clauses.join(' AND ')} ORDER BY updated_at ASC, idempotency_key ASC${limitClause}`)
      .all(...params)
    return rows.map(row => JSON.parse(String(row.data)) as OutboundIntentRecord)
  }

  markApproved(
    owner: string,
    key: string,
    expected: ApprovalBinding,
    at: number,
    acknowledgedRedLines?: boolean,
  ): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const normalizedExpected = normalizeBinding(expected)
    const timestamp = validTime(at)

    // Return a result object so stale-approval reversions commit before throwing.
    const outcome = this.write<
      | { ok: true, intent: OutboundIntentRecord }
      | { ok: false, error: OutboundError }
    >(() => {
      if (this.readStopRow(normalizedOwner).stopped) {
        return { ok: false, error: new OutboundError(423, 'stopped', 'Outbound queue is frozen') }
      }
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        return { ok: false, error: new OutboundError(404, 'not_found', 'Outbound intent not found') }
      }
      if (current.state !== 'draft' && current.state !== 'approved') {
        return {
          ok: false,
          error: new OutboundError(409, 'invalid_state', `Cannot approve intent in state ${current.state}`),
        }
      }
      if (!bindingsMatch(bindingOf(current), normalizedExpected)) {
        if (current.state === 'approved') {
          const { acknowledgedRedLines: _ack, ...rest } = current
          this.persistUpdate({
            ...rest,
            state: 'draft',
            approvedAt: null,
            revertedReason: 'stale_approval',
            updatedAt: timestamp,
          })
        }
        return {
          ok: false,
          error: new OutboundError(409, 'stale_approval', 'Approval binding does not match current intent snapshot'),
        }
      }
      if (current.state === 'approved') {
        if (acknowledgedRedLines === true && current.acknowledgedRedLines !== true) {
          return {
            ok: true,
            intent: this.persistUpdate({ ...current, acknowledgedRedLines: true, updatedAt: timestamp }),
          }
        }
        return { ok: true, intent: current }
      }
      const { revertedReason: _reason, ...rest } = current
      const approved: OutboundIntentRecord = {
        ...rest,
        state: 'approved',
        approvedAt: timestamp,
        updatedAt: timestamp,
        ...(acknowledgedRedLines !== undefined ? { acknowledgedRedLines } : {}),
      }
      return { ok: true, intent: this.persistUpdate(approved) }
    })

    if (!outcome.ok) throw outcome.error
    return outcome.intent
  }

  markSubmitted(owner: string, key: string, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      if (this.readStopRow(normalizedOwner).stopped) {
        throw new OutboundError(423, 'stopped', 'Outbound queue is frozen')
      }
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state === 'submitted') return current
      if (current.state !== 'approved') {
        throw new OutboundError(409, 'invalid_state', `Cannot submit intent in state ${current.state}`)
      }
      return this.persistUpdate({
        ...current,
        state: 'submitted',
        submittedAt: timestamp,
        updatedAt: timestamp,
      })
    })
  }

  markOutcome(owner: string, key: string, result: WriteResult, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const parsed = writeResultSchema.parse(result)
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (sameOutcome(current, parsed)) return current
      if (current.state !== 'submitted') {
        throw new OutboundError(409, 'invalid_state', `Cannot record outcome for intent in state ${current.state}`)
      }
      const { receipt: _r, deeplink: _d, degraded: _g, ...rest } = current
      const resolvedAt = parsed.state === 'unknown' ? null : timestamp
      const updated: OutboundIntentRecord = {
        ...rest,
        state: parsed.state,
        resolvedAt,
        updatedAt: timestamp,
        ...(parsed.state === 'confirmed' ? { receipt: parsed.receipt } : {}),
        ...(parsed.state !== 'confirmed' && parsed.deeplink !== undefined ? { deeplink: parsed.deeplink } : {}),
        ...(parsed.degraded !== undefined ? { degraded: parsed.degraded } : {}),
      }
      return this.persistUpdate(updated)
    })
  }

  revertToDraft(owner: string, key: string, reason: string, at: number): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const normalizedReason = requireText(reason, 'reason')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'approved') {
        throw new OutboundError(409, 'invalid_state', `Cannot revert intent in state ${current.state}`)
      }
      const { acknowledgedRedLines: _ack, ...rest } = current
      return this.persistUpdate({
        ...rest,
        state: 'draft',
        approvedAt: null,
        revertedReason: normalizedReason,
        updatedAt: timestamp,
      })
    })
  }

  resolveUnknown(
    owner: string,
    key: string,
    resolution: 'mark_sent' | 'abandon',
    at: number,
    note?: string,
  ): OutboundIntentRecord {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedKey = requireText(key, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'unknown') {
        throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${current.state}`)
      }
      const nextState: OutboundState = resolution === 'mark_sent' ? 'confirmed' : 'denied'
      return this.persistUpdate({
        ...current,
        state: nextState,
        manualResolution: true,
        resolution,
        resolvedAt: timestamp,
        updatedAt: timestamp,
        ...(note !== undefined ? { resolutionNote: note } : {}),
      })
    })
  }

  resubmitUnknown(
    owner: string,
    oldKey: string,
    newDraft: SaveDraftIntentInput,
    at: number,
    note?: string,
  ): { previous: OutboundIntentRecord, next: OutboundIntentRecord } {
    const normalizedOwner = requireText(owner, 'owner')
    const normalizedOldKey = requireText(oldKey, 'idempotencyKey')
    const timestamp = validTime(at)
    return this.write(() => {
      const current = this.readIntent(normalizedOwner, normalizedOldKey)
      if (!current) {
        throw new OutboundError(404, 'not_found', 'Outbound intent not found')
      }
      if (current.state !== 'unknown') {
        throw new OutboundError(409, 'invalid_state', `Cannot resolve intent in state ${current.state}`)
      }
      if (newDraft.idempotencyKey === normalizedOldKey) {
        throw new OutboundError(409, 'conflict', 'Resend intent must have a new idempotency key')
      }
      const next = this.insertDraftInTx(newDraft, timestamp)
      const previous = this.persistUpdate({
        ...current,
        state: 'denied',
        manualResolution: true,
        resolution: 'resend',
        resubmittedAs: next.idempotencyKey,
        resolvedAt: timestamp,
        updatedAt: timestamp,
        ...(note !== undefined ? { resolutionNote: note } : {}),
      })
      return { previous, next }
    })
  }

  confirmedCountInWindow(owner: string, fromMs: number, toMs: number): number {
    const normalizedOwner = requireText(owner, 'owner')
    const from = validTime(fromMs)
    const to = validTime(toMs)
    if (to < from) {
      throw new RangeError('toMs must be greater than or equal to fromMs')
    }
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM personal_outbound_intents
        WHERE owner = ? AND state = 'confirmed' AND resolved_at >= ? AND resolved_at < ?
      `)
      .get(normalizedOwner, from, to)
    return Number(row?.count ?? 0)
  }
}
