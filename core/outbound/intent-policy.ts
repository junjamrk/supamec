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

const COMMITMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:eta|eod|eow|cob|deadline|due\s+(?:by|on)|by\s+(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end\s+of|eod|eow|\d{1,2}[:.]\d{2}|\d{4}-\d{1,2}-\d{1,2}|q[1-4])|within\s+\d+\s*(?:min|mins|minute|minutes|hour|hours|hr|hrs|day|days|week|weeks)|i['’]?ll\s+(?:send|deliver|ship|finish|complete|fix|get\s+back|reply|handle|follow\s+up)|we\s+will\s+(?:deliver|ship|finish|complete|send|allocate|approve)|will\s+(?:deliver|ship|finish|complete|send)\s+(?:by|before|today|tomorrow))\b/iu,
  /(?:今天|今晚|明[天晚早]|后天|本周[一二三四五六日末]?|下周[一二三四五六日末]?|月底|季度末|Q[1-4]|\d{1,2}点[半前]?|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{1,2}-\d{1,2}|周[一二三四五六日末])(?:[之以]?前|以内|内|完成|交付|上线|发给你|发你|给到|回复|搞定|确认)/u,
  /(?:预计|预期|排期|死线|截止(?:时间|日期)?|交付时间|承诺|保证|答应|我来负责|我来跟进|算我的)/u,
  /\b(?:headcount|hc|budget|allocate\s+(?:headcount|budget|resources?|engineers?)|approve\s+budget|funding|man-?days?|person-?days?)\b/iu,
  /(?:预算|拨款|审批预算|增加(?:人力|HC|hc|编制|名额|预算|资源)|调拨(?:资源|人力)|承诺(?:资源|预算|人力|HC|hc)|投入\s*\d+\s*(?:人|个人力|人天|人月|万|元))/u,
]

const MENTION_ALL_PATTERN = /(?:^|\s)@(?:all\b|所有人)/iu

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
  const summary = extractDomainIntentText(action.domainIntent).trim()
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

  const text = input.text ?? (extractOpText(input.op) || extractDomainIntentText(input.domainIntent))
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
