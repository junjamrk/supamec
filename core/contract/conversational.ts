import type { GroundingReceipt } from '../tools/registry.ts'
import {
  findBannedPhrases,
  findManagedBusinessTerminalStateAssertions,
  stripCodeAndStructuredBlocks,
  type ManagedTerminalStateCategory,
  type ManagedTerminalStateClaim,
} from './banned.ts'
import { degradeChiefAnswer, UNVERIFIED_BADGE, type ChiefObligationSummary } from './degrade.ts'
import {
  CONVERSATIONAL_EVIDENCE_CONTRACT_ID,
  type OutputContractKind,
  type VerdictViolation,
} from './verdict.ts'
import { classifyEntity, type EntityFreshnessEntry } from './verdict-validate.ts'

export interface ConversationalEvidenceInput {
  answer: string
  groundingReceipts?: readonly GroundingReceipt[]
  toolCalls?: readonly { toolName: string; ok?: boolean }[]
  citations?: readonly string[]
  obligations?: readonly ChiefObligationSummary[]
}

export interface ConversationalEvidenceContext {
  domainReceiptKeywords?: readonly string[]
  now?: Date
  allowedEvents?: ReadonlySet<string>
  entities?: ReadonlyMap<string, EntityFreshnessEntry>
  extraBannedPhrases?: readonly string[]
}

export interface ConversationalEvidenceOutcome {
  ok: boolean
  contract: typeof CONVERSATIONAL_EVIDENCE_CONTRACT_ID
  answer: string
  degraded: boolean
  badge?: typeof UNVERIFIED_BADGE
  violations: VerdictViolation[]
  claimsDetected: ManagedTerminalStateClaim[]
  receiptsMatched: GroundingReceipt[]
}

const DOMAIN_RECEIPT_RE: Record<ManagedTerminalStateCategory, RegExp> = {
  outbound_sent: /(?:outbound|confirmed|sent|im|mail|email|message|reply|notify)/i,
  approval_ticket: /(?:approval|ticket|security|incident|instance|flow|risk|entity)/i,
  forge_remote: /(?:github|forge|mr|pr|pull_request|merge|git_status|git_log|git_diff|git:|entity)/i,
  calendar_doc: /(?:calendar|event|meeting|doc|wiki|entity)/i,
}

function matchesDomainReceipt(category: ManagedTerminalStateCategory, haystack: string, keywords: readonly string[]): boolean {
  if (DOMAIN_RECEIPT_RE[category].test(haystack)) return true
  const lower = haystack.toLowerCase()
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) return true
  }
  return false
}

function receiptMatchesClaim(receipt: GroundingReceipt, claim: ManagedTerminalStateClaim, keywords: readonly string[]): boolean {
  const haystack = `${receipt.ref} ${receipt.summary ?? ''}`
  if (claim.category === 'outbound_sent') {
    const isUnconfirmedDraftOnly =
      /\bdraft\b/i.test(haystack)
      && !/\b(?:confirmed|sent|delivered)\b/i.test(haystack)
    if (isUnconfirmedDraftOnly) return false
    if (receipt.kind === 'decision') {
      return matchesDomainReceipt('outbound_sent', haystack, keywords)
    }
    return receipt.kind === 'entity' && matchesDomainReceipt('outbound_sent', haystack, keywords)
  }
  if (receipt.kind === 'event') {
    return false
  }
  if (receipt.kind === 'local_tool') {
    return claim.category === 'forge_remote' && matchesDomainReceipt('forge_remote', haystack, keywords)
  }
  if (receipt.kind === 'knowledge') {
    return claim.category === 'calendar_doc' && matchesDomainReceipt('calendar_doc', haystack, keywords)
  }
  return matchesDomainReceipt(claim.category, haystack, keywords) || receipt.kind === 'entity' || receipt.kind === 'decision'
}

const CATEGORY_LABELS: Record<ManagedTerminalStateCategory, string> = {
  outbound_sent: '外部消息发送',
  approval_ticket: '审批/工单/发布单状态',
  forge_remote: '远端代码/MR/PR状态',
  calendar_doc: '日历/云文档变更',
}

export function validateConversationalResponse(
  input: ConversationalEvidenceInput,
  context: ConversationalEvidenceContext = {},
): ConversationalEvidenceOutcome {
  const answer = input.answer
  const trimmed = answer.trim()
  const proseForBannedCheck = stripCodeAndStructuredBlocks(trimmed)
  const claimsDetected = findManagedBusinessTerminalStateAssertions(trimmed)
  const violations: VerdictViolation[] = []

  for (const phrase of findBannedPhrases(proseForBannedCheck, context.extraBannedPhrases)) {
    violations.push({
      code: 'banned_phrase',
      field: 'answer',
      detail: `contains banned phrase: ${phrase}`,
    })
  }

  const now = context.now ?? new Date()
  const staleEntityRefs: string[] = []
  const availableReceipts: GroundingReceipt[] = []
  for (const r of input.groundingReceipts ?? []) {
    if (r.kind === 'entity' && context.entities?.has(r.ref)) {
      const entry = context.entities.get(r.ref)!
      const availability = classifyEntity(entry, now)
      if (availability !== 'usable') {
        if (availability === 'stale') staleEntityRefs.push(r.ref)
        continue
      }
    }
    availableReceipts.push(r)
  }

  if (input.citations && input.citations.length > 0) {
    for (const ref of input.citations) {
      if (context.allowedEvents?.has(ref)) {
        availableReceipts.push({ kind: 'event', ref })
      }
      const entityEntry = context.entities?.get(ref)
      if (entityEntry) {
        const availability = classifyEntity(entityEntry, now)
        if (availability === 'usable') {
          availableReceipts.push({ kind: 'entity', ref })
        } else if (availability === 'stale') {
          staleEntityRefs.push(ref)
        }
      }
    }
  }

  const receiptsMatched: GroundingReceipt[] = []
  const seenMatched = new Set<string>()
  const ungroundedClaims: ManagedTerminalStateClaim[] = []

  for (const claim of claimsDetected) {
    const matched = availableReceipts.filter(r => receiptMatchesClaim(r, claim, context.domainReceiptKeywords ?? []))
    if (matched.length === 0) {
      ungroundedClaims.push(claim)
    } else {
      for (const m of matched) {
        const key = `${m.kind}\0${m.ref}`
        if (!seenMatched.has(key)) {
          seenMatched.add(key)
          receiptsMatched.push(m)
        }
      }
    }
  }

  if (ungroundedClaims.length > 0) {
    for (const claim of ungroundedClaims) {
      violations.push({
        code: staleEntityRefs.length > 0 ? 'stale_entity' : 'ungrounded_state',
        field: 'answer',
        detail: `claims external terminal state (${claim.category}: "${claim.match}") without a matching GroundingReceipt in the current turn`,
      })
    }
  }

  if (violations.length === 0) {
    return {
      ok: true,
      contract: CONVERSATIONAL_EVIDENCE_CONTRACT_ID,
      answer,
      degraded: false,
      violations: [],
      claimsDetected,
      receiptsMatched,
    }
  }

  const degraded = degradeChiefAnswer(input.obligations ?? [])
  const itemSummary = degraded.items.map(i => i.conclusion).filter(Boolean).slice(0, 5).join('；')
  const categoryList = [...new Set(ungroundedClaims.map(c => CATEGORY_LABELS[c.category]))].join('、')
  const degradedAnswer = itemSummary
    ? `[${degraded.badge}] ${degraded.verdict.conclusion}：${itemSummary}`
    : categoryList
      ? `[${degraded.badge}] 涉及外部系统终态/副作用的断言（${categoryList}）缺少本轮工具实时凭据，请先核实后再确认。`
      : `[${degraded.badge}] ${degraded.verdict.conclusion}`

  return {
    ok: false,
    contract: CONVERSATIONAL_EVIDENCE_CONTRACT_ID,
    answer: degradedAnswer,
    degraded: true,
    badge: degraded.badge,
    violations,
    claimsDetected,
    receiptsMatched,
  }
}

export const ConversationalEvidenceContract = {
  id: CONVERSATIONAL_EVIDENCE_CONTRACT_ID,
  mode: 'conversational_evidence' as OutputContractKind,
  validate: validateConversationalResponse,
} as const

export interface TaskVerificationReceiptLike {
  receiptId: string; verifierSessionId: string; verifierRole: string; passed: boolean
  groundingScore: number; evidenceRefs: readonly string[]; reason?: string; verifiedAt: number
}
export interface TaskVerificationGroundingResult { ok: boolean; errorCode?: 'verification_required' | 'verification_failed_ungrounded'; reason?: string }

function evidenceRefMatchesTerminalClaim(ref: string, claim: ManagedTerminalStateClaim): boolean {
  const h = ref.trim()
  if (!h) return false
  if (claim.category === 'outbound_sent') {
    if (/\bdraft\b/i.test(h) && !/\b(?:confirmed|sent|delivered)\b/i.test(h)) return false
    return DOMAIN_RECEIPT_RE.outbound_sent.test(h)
  }
  return DOMAIN_RECEIPT_RE[claim.category].test(h)
}

export function validateTaskVerificationGrounding(input: {
  requiresVerification: boolean; verificationReceipt?: TaskVerificationReceiptLike | null
  claimedBySessionId?: string | null; callerSessionId?: string | null; resultSummary?: string | null
}): TaskVerificationGroundingResult {
  const receipt = input.verificationReceipt ?? null
  if (!receipt) {
    return input.requiresVerification
      ? { ok: false, errorCode: 'verification_required', reason: 'Task requires a passing VerificationReceipt before status=done' }
      : { ok: true }
  }
  if (!receipt.passed || !Array.isArray(receipt.evidenceRefs) || receipt.evidenceRefs.length === 0 || receipt.groundingScore < 0.5) {
    return { ok: false, errorCode: 'verification_failed_ungrounded', reason: receipt.reason ?? 'VerificationReceipt must have passed=true, groundingScore>=0.5, and non-empty evidenceRefs' }
  }
  const claimedBy = input.claimedBySessionId?.trim() || null
  if (claimedBy) {
    if (receipt.verifierSessionId === claimedBy) return { ok: false, errorCode: 'verification_failed_ungrounded', reason: `Independent verifier required (verifierSessionId=${receipt.verifierSessionId} matches claimedBySessionId)` }
  } else if (input.callerSessionId && receipt.verifierSessionId === input.callerSessionId) {
    return { ok: false, errorCode: 'verification_failed_ungrounded', reason: `Cannot self-verify unclaimed task (verifierSessionId=${receipt.verifierSessionId} matches callerSessionId)` }
  } else if (input.requiresVerification) {
    return { ok: false, errorCode: 'verification_failed_ungrounded', reason: 'Independent verifier check requires non-empty claimedBySessionId before completing verified task' }
  }
  if (input.resultSummary) {
    for (const claim of findManagedBusinessTerminalStateAssertions(input.resultSummary)) {
      if (!receipt.evidenceRefs.some(ref => evidenceRefMatchesTerminalClaim(ref, claim))) {
        return { ok: false, errorCode: 'verification_failed_ungrounded', reason: `Terminal state claim (${claim.category}: "${claim.match}") lacks matching domain evidenceRef in VerificationReceipt` }
      }
    }
  }
  return { ok: true }
}
