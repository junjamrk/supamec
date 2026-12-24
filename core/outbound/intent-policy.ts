import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'
import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  outboundOpSchema,
  domainActionIntentToActionIntent,
  entityRefSchema,
  outboundStates,
  parseRef,
  participantRefSchema,
  streamSchema,
} from '../domain.ts'
import type { ActionIntent, DomainActionIntent, OutboundOp, Ref } from '../domain.ts'
import type { WriteResult } from '../ports.ts'
import {
  OutboundError,
  type ApprovalBinding,
  type AudienceWarning,
  type GroupAudienceInput,
  type IntentIdempotencyKeyInput,
  type NormalizedApprovalBinding,
  type OutboundActionKind,
  type OutboundIntentRecord,
  type ProvenanceItem,
  type RedLineHit,
  type RedLineInput,
} from './intent-types.ts'

export function isSourceIntent(intent: { sendChannel?: string; grantVersion: string; actionIntent?: { channel: string } }): boolean {
  return intent.sendChannel?.startsWith('source.') === true || intent.grantVersion.startsWith('source:')
    || intent.actionIntent?.channel.startsWith('source.') === true
}

export const VALID_STATES = immutableSet<string>(outboundStates)

export function validTime(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('Expected a valid host timestamp in milliseconds')
  }
  return value
}

export function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  }
  return value
}

export function requireRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OutboundError(400, 'invalid_state', 'draftRevision must be a positive safe integer')
  }
  return value
}

export function requireResendIndex(value: number | undefined): number {
  const index = value ?? 0
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new OutboundError(400, 'invalid_state', 'resendIndex must be a non-negative safe integer')
  }
  return index
}

export function parseOutboundTarget(value: Ref, op: OutboundOp): Ref {
  if (op.kind === 'action' && entityRefSchema.safeParse(value).success) return value
  const parsed = streamSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
  }
  return parsed.data
}

export function parseOp(value: OutboundOp): OutboundOp {
  const parsed = outboundOpSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
  }
  return parsed.data
}

export function normalizeAudience(values: readonly Ref[]): Ref[] {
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

export function normalizeKnowledge(values: readonly string[]): string[] {
  return [...new Set(values.map(v => requireText(v, 'knowledgeRevision')))].sort()
}

export function normalizeProvenance(items: readonly ProvenanceItem[]): ProvenanceItem[] {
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

export function normalizeRedLines(items: readonly RedLineHit[]): RedLineHit[] {
  return [...items]
    .map(item => ({ code: item.code, reason: item.reason, refs: [...new Set(item.refs)].sort() }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export function normalizeWarnings(items: readonly AudienceWarning[]): AudienceWarning[] {
  return [...items]
    .map(item => ({ code: item.code, count: item.count, message: item.message }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export function canonicalJson(value: unknown): string {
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

export function creationSnapshot(record: OutboundIntentRecord) {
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
    ...(record.autonomy !== undefined ? { autonomy: record.autonomy } : {}),
    ...(record.sourceAuto ? { sourceAuto: record.sourceAuto } : {}),
    ...(record.sourceReply && { sourceReply: record.sourceReply }),
    ...(record.sendChannel !== undefined ? { sendChannel: record.sendChannel } : {}),
    ...(record.isChildSession !== undefined ? { isChildSession: record.isChildSession } : {}),
    ...(record.memoryTrustTags !== undefined ? { memoryTrustTags: record.memoryTrustTags } : {}),
    ...(record.effectiveText !== undefined ? { effectiveText: record.effectiveText } : {}),
    ...(record.jitterMs !== undefined ? { jitterMs: record.jitterMs } : {}),
    ...(record.banRiskWarning !== undefined ? { banRiskWarning: record.banRiskWarning } : {}),
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    ...(record.originalBody !== undefined ? { originalBody: record.originalBody } : {}),
    ...(record.kbPageShas !== undefined ? { kbPageShas: record.kbPageShas } : {}),
    ...(record.claimRevisions !== undefined ? { claimRevisions: record.claimRevisions } : {}),
    ...(record.actionIntent !== undefined ? { actionIntent: record.actionIntent } : {}),
    ...(record.domainIntent !== undefined ? { domainIntent: record.domainIntent } : {}),
    ...(record.matterId !== undefined ? { matterId: record.matterId } : {}),
    ...(record.drafterContextId !== undefined ? { drafterContextId: record.drafterContextId } : {}),
    ...(record.scopedFacts !== undefined ? { scopedFacts: record.scopedFacts } : {}),
    ...(record.reviewEvidence !== undefined ? { reviewEvidence: record.reviewEvidence } : {}),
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
    target: parseOutboundTarget(input.target, input.op),
    op: parseOp(input.op),
    draftRevision: requireRevision(input.draftRevision),
    resendIndex: requireResendIndex(input.resendIndex),
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export function deriveChannelIdempotencyKey(idempotencyKey: string, opIndex = 0): string {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
    throw new TypeError('Idempotency key must be a non-empty string')
  }
  if (!Number.isSafeInteger(opIndex) || opIndex < 0) {
    throw new RangeError('Operation index must be a non-negative safe integer')
  }
  const hex = createHash('sha256').update(`${idempotencyKey}:${opIndex}`, 'utf8').digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function outboundKey(idempotencyKey: string, opIndex = 0): string {
  return deriveChannelIdempotencyKey(idempotencyKey, opIndex)
}

/**
 * Objective structured currency/amount detector (D2: hard facts only — zero semantic phrase tables).
 * Matches explicit currency symbol + numeric amount or numeric amount + ISO currency code.
 * Prose commitments, promises, and request acceptances are decided by typed rubrics (D1)
 * and the independent clean-context action reviewer (D4).
 */
const STRUCTURED_MONEY_PATTERNS: readonly RegExp[] = [
  /[¥￥$€£]\s*\d[\d,]*(?:\.\d{1,4})?/u,
  /\b\d[\d,]*(?:\.\d{1,4})?\s*(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|SGD|USDT|USDC|BTC|ETH)\b/iu,
  /\b(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|SGD)\s*\d[\d,]*(?:\.\d{1,4})?\b/iu,
]

const SYMBOL_TO_CURRENCY: Readonly<Record<string, string>> = {
  '¥': 'CNY',
  '￥': 'CNY',
  '$': 'USD',
  '€': 'EUR',
  '£': 'GBP',
}

/**
 * Extracts a structured currency + numeric amount hard fact from text (zero semantic phrases).
 */
export function extractStructuredMoneyAmount(
  text: string,
): { readonly currency: string; readonly amount: number } | undefined {
  const clean = matchable(text)
  const symMatch = /([¥￥$€£])\s*(\d[\d,]*(?:\.\d{1,4})?)/u.exec(clean)
  if (symMatch?.[1] && symMatch[2]) {
    const amount = Number(symMatch[2].replace(/,/gu, ''))
    if (Number.isFinite(amount)) {
      return { currency: SYMBOL_TO_CURRENCY[symMatch[1]] ?? 'USD', amount }
    }
  }
  const suffixMatch = /\b(\d[\d,]*(?:\.\d{1,4})?)\s*(USD|CNY|RMB|EUR|GBP|JPY|HKD|SGD|USDT|USDC|BTC|ETH)\b/iu.exec(clean)
  if (suffixMatch?.[1] && suffixMatch[2]) {
    const amount = Number(suffixMatch[1].replace(/,/gu, ''))
    if (Number.isFinite(amount)) {
      const code = suffixMatch[2].toUpperCase()
      return { currency: code === 'RMB' ? 'CNY' : code, amount }
    }
  }
  const prefixMatch = /\b(USD|CNY|RMB|EUR|GBP|JPY|HKD|SGD)\s*(\d[\d,]*(?:\.\d{1,4})?)\b/iu.exec(clean)
  if (prefixMatch?.[1] && prefixMatch[2]) {
    const amount = Number(prefixMatch[2].replace(/,/gu, ''))
    if (Number.isFinite(amount)) {
      const code = prefixMatch[1].toUpperCase()
      return { currency: code === 'RMB' ? 'CNY' : code, amount }
    }
  }
  return undefined
}

const MENTION_ALL_PATTERN = /(?:@(?:all\b|channel\b|here\b|everyone\b|所有人|全体成员)|<!(?:channel|here|everyone)>)/iu

/** Objective formatted credential/identifier patterns only (zero semantic prose keywords). */
const STRUCTURED_PII_OR_SECRET_PATTERNS: readonly RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/u,
  /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/u,
  /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/u,
]

/** A 13–19 digit run that passes the Luhn check, so order numbers and timestamps do not count as cards. */
function hasCardNumber(text: string): boolean {
  for (const [run] of text.matchAll(/\d(?:[ -]?\d){12,18}/gu)) {
    const digits = run.replace(/\D/gu, '')
    let sum = 0
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i])
      if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2
      sum += d
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/** Fold full-width and compatibility forms and drop zero-width and other format characters before matching. */
function matchable(text: string): string {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '')
}

export function extractOpText(op: OutboundOp | undefined): string {
  if (!op) return ''
  if (op.kind === 'action') return op.summary
  if (op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') return op.text
  return ''
}

export function extractDomainIntentText(domainIntent: DomainActionIntent | undefined): string {
  if (!domainIntent) return ''
  switch (domainIntent.kind) {
    case 'im.message':
      return domainIntent.text ?? extractOpText(domainIntent.op)
    case 'calendar.event':
      return [domainIntent.title, domainIntent.description].filter(Boolean).join('\n')
    case 'doc.patch':
      return [domainIntent.title, domainIntent.markdown, domainIntent.patch].filter(Boolean).join('\n')
    case 'forge.pr':
      return [domainIntent.title, domainIntent.body].filter(Boolean).join('\n')
    case 'ticket.transition':
      return [domainIntent.transition, domainIntent.comment].filter(Boolean).join('\n')
    case 'mail.send':
      return [domainIntent.subject, domainIntent.body].filter(Boolean).join('\n')
  }
}

export function deriveActionOp(action: ActionIntent): OutboundOp {
  const input = action.payload.action
  const typed = action.channel === 'computer.use' && action.kind === 'computer.type' &&
    input && typeof input === 'object' && 'text' in input && typeof input.text === 'string' ? input.text : ''
  const summary = typed || extractDomainIntentText(action.domainIntent).trim()
    || [action.payload.summary, action.payload.title, action.payload.startIso, action.payload.endIso].filter(v => typeof v === 'string').join(' ')
    || `[${action.kind}] ${action.target}`
  const digest = createHash('sha256').update(canonicalJson(action)).digest('hex')
  return { kind: 'action', action: action.kind, digest, summary }
}

export function deriveOpFromDomainIntent(domainIntent: DomainActionIntent): OutboundOp {
  if (domainIntent.kind === 'im.message') {
    if (domainIntent.op) return domainIntent.op
    if (domainIntent.replyTo) {
      return {
        kind: 'reply',
        text: domainIntent.text ?? '',
        target: domainIntent.replyTo,
        ...(domainIntent.inThread !== undefined ? { inThread: domainIntent.inThread } : {}),
        ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
      }
    }
    return {
      kind: 'send',
      text: domainIntent.text ?? '',
      ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
    }
  }
  return deriveActionOp(domainActionIntentToActionIntent(domainIntent))
}

export function actionKindFromDomainIntent(domainIntent: DomainActionIntent): OutboundActionKind {
  switch (domainIntent.kind) {
    case 'im.message':
    case 'mail.send':
      return 'message'
    case 'forge.pr':
      return 'git_push_or_mr'
    case 'calendar.event':
    case 'doc.patch':
    case 'ticket.transition':
      return 'business_write'
  }
}

/**
 * Returns ONLY objective structured monetary amounts (`$500`, `¥1,200`, `100 USD`).
 * Semantic commitment/promise/acceptance detection is handled by typed rubrics (D1)
 * and the independent action reviewer (D4), never prose regex tables.
 */
export function detectStructuredMoneyCues(text: string): string[] {
  const cues: string[] = []
  const plain = matchable(text)
  for (const pattern of STRUCTURED_MONEY_PATTERNS) {
    const match = pattern.exec(plain)
    if (match?.[0]) cues.push(match[0].trim())
  }
  return [...new Set(cues)]
}

/**
 * Backwards-compatible export retained for SDK & callers; checks ONLY objective structured
 * currency payloads (retired prose COMMITMENT_PATTERNS per Plan-to-Nine D2).
 */
export function detectCommitmentCues(text: string): string[] {
  return detectStructuredMoneyCues(text)
}

export function hasMentionAllCue(text: string): boolean {
  return MENTION_ALL_PATTERN.test(text)
}

/**
 * Objective secret / L4 taint / Luhn card / structured PII detector (zero prose keyword tables).
 */
export function hasSensitiveText(text: string): boolean {
  const plain = matchable(text)
  return STRUCTURED_PII_OR_SECRET_PATTERNS.some(re => re.test(plain))
    || hasCardNumber(plain)
    || detectL4OrSecretLeak(text).leaked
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
  const text = input.text ?? (extractOpText(input.op) || extractDomainIntentText(input.domainIntent))
  const monetaryCues = detectStructuredMoneyCues(text)
  if (text && hasSensitiveText(text)) sensitiveRefs.add(input.target)
  for (const message of input.inbound ?? []) {
    if (hasSensitiveText(message.text)) sensitiveRefs.add(message.id)
    if (detectStructuredMoneyCues(message.text).length) monetaryCues.push(message.id)
  }
  if (sensitiveRefs.size > 0) {
    hits.push({
      code: 'sensitive_disclosure',
      reason: input.inbound?.length
        ? 'Reply or incoming message contains structured secret/PII or L4 tainted content'
        : 'Draft contains structured secret/PII or uses restricted L4 evidence outside its source conversation',
      refs: [...sensitiveRefs].sort(),
    })
  }
  if (!input.targetKind || input.targetKind === 'unknown') {
    hits.push({
      code: 'first_contact',
      reason: 'Target conversation type is unknown',
      refs: [input.target],
    })
  } else if (input.targetKind === 'dm' && input.ownerHasSentToTarget !== true) {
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
  const effectiveActionKind =
    input.actionKind
    ?? (input.domainIntent ? actionKindFromDomainIntent(input.domainIntent) : undefined)
  if (effectiveActionKind === 'business_write') {
    hits.push({
      code: 'business_write',
      reason: 'Draft performs a business system state write (approval / ticket / form / calendar / doc)',
      refs: [input.target],
    })
  } else if (effectiveActionKind === 'git_push_or_mr') {
    hits.push({
      code: 'git_push_or_mr',
      reason: 'Draft performs a repository write (git push / MR create or merge)',
      refs: [input.target],
    })
  }

  if (monetaryCues.length > 0) {
    hits.push({
      code: 'commitment',
      reason: 'Structured monetary amount or currency payload requires owner confirmation',
      refs: [...new Set(monetaryCues)],
    })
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
  if (input.domainIntent?.kind === 'mail.send') {
    const recipientCount = input.domainIntent.to.length + (input.domainIntent.cc?.length ?? 0)
    if (recipientCount >= 100) {
      largeAudienceRefs.add(`mail_recipients:${recipientCount}`)
    }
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

export function sameOutcome(record: OutboundIntentRecord, result: WriteResult): boolean {
  if (record.state !== result.state || JSON.stringify(record.evidence) !== JSON.stringify(result.evidence)) return false
  if ((record.degraded ?? false) !== (result.degraded ?? false)) return false
  if (result.state === 'confirmed') return record.receipt === result.receipt
  return record.deeplink === result.deeplink
}
