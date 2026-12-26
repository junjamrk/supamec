import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { EvidenceQuoteCitation } from '../reading/decision.ts'
import type { IndependentReviewerPort } from '../harness/chief-spec.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'
import { hasSensitiveText } from './intent-policy.ts'
import { verifyEvidenceQuotes } from '../reading/decision.ts'
import { sharedInConversation } from '../reading/shared-facts.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import type { TypedDecisionAnswer, OwnerPlaintextRule, DecisionEvidenceItem } from '../reading/decision.ts'

export interface TypedDecisionResult<QKey extends string = string> {
  readonly specId: string; readonly rubricVersion: string
  readonly answersByItem: Readonly<Record<string, Readonly<Record<QKey, TypedDecisionAnswer>>>>
  readonly modelId: string; readonly latencyMs: number
}

export interface ScopedAutoAuthorityFact {
  readonly factId: string
  readonly scope: 'current_session' | 'matter_clue_frame' | 'about_owner' | 'shared_with_counterpart' | 'agent_consolidated' | 'host_hard_fact'
  readonly content: string; readonly revision: string
}

export interface OutboundHardFacts {
  readonly priorSentCountToCounterpart: number; readonly audienceSize: number; readonly hasExternalParticipants: boolean
  readonly structuredMoneyAmount?: { readonly currency: string; readonly amount: number }
  readonly touchedUntrustedSource: boolean; readonly requestedAutoLevel: 'auto_undo' | 'silent_auto'
}

export type AutoReviewRedline =
  | 'money_or_financial_order' | 'new_commitment_or_promise' | 'sensitive_or_unshared_fact'
  | 'first_contact' | 'untrusted_source_influence' | 'ungrounded_claim' | 'missing_rule_or_fact_citation'

export interface IndependentReviewRequest {
  readonly reviewId: string; readonly owner: string; readonly sessionId: string; readonly matterId?: string
  readonly actionKind: string; readonly candidateDraftText: string; readonly drafterContextId: string
  readonly hardFacts: OutboundHardFacts; readonly scopedFacts: readonly ScopedAutoAuthorityFact[]
  readonly ownerRules: readonly OwnerPlaintextRule[]; readonly recentConversationEvidence: readonly DecisionEvidenceItem[]
}

export interface IndependentReviewVerdict {
  readonly reviewId: string; readonly approved: boolean; readonly effectiveLevel: 'auto_undo' | 'silent_auto' | 'ask'
  readonly redlines: readonly AutoReviewRedline[]; readonly citedRuleIds: readonly string[]; readonly citedFactIds: readonly string[]
  readonly citations: readonly EvidenceQuoteCitation[]; readonly explanation: string
  readonly reviewerModelId: string; readonly isolatedCleanContext: true; readonly reviewedAtMs: number
}

export interface CleanContextReviewEvaluation {
  /** Must NEVER equal `request.drafterContextId`. */
  readonly reviewerContextId: string
  readonly reviewerModelId: string
  readonly approved: boolean
  readonly redlines: readonly AutoReviewRedline[]
  readonly citedRuleIds: readonly string[]
  readonly citedFactIds: readonly string[]
  readonly citations: readonly EvidenceQuoteCitation[]
  readonly explanation: string
}

export type CleanContextReviewEvaluator = (
  request: IndependentReviewRequest,
) => Promise<CleanContextReviewEvaluation> | CleanContextReviewEvaluation

export interface StoredReviewAuditReceipt {
  readonly reviewId: string
  readonly owner: string
  readonly intentKey: string
  readonly sessionId: string
  readonly matterId: string | null
  readonly drafterContextId: string
  readonly approved: boolean
  readonly requestedLevel: 'auto_undo' | 'silent_auto'
  readonly effectiveLevel: 'auto_undo' | 'silent_auto' | 'ask'
  readonly redlines: readonly AutoReviewRedline[]
  readonly citedRuleIds: readonly string[]
  readonly citedFactIds: readonly string[]
  readonly citations: readonly EvidenceQuoteCitation[]
  readonly explanation: string
  readonly reviewerModelId: string
  readonly isolatedCleanContext: true
  readonly reviewedAtMs: number
}

/**
 * Persists an immutable independent-review audit receipt (`outbound_review_audits`).
 */
export function saveReviewAuditReceipt(
  db: DatabaseSync,
  input: {
    readonly intentKey: string
    readonly request: IndependentReviewRequest
    readonly verdict: IndependentReviewVerdict
  },
): StoredReviewAuditReceipt {
  ensureUnifiedMattersReviewerSchema(db)
  const { request, verdict } = input
  // Blocker #5 fix: Truncate timestamp to integer & clone citations strictly to `{ itemId, quote }`
  // so fractional timestamps or non-serializable extra fields (e.g. BigInt) NEVER crash audit persistence!
  const safeReviewedAtMs = Number.isFinite(verdict.reviewedAtMs) ? Math.trunc(verdict.reviewedAtMs) : Math.trunc(Date.now())
  const safeCitations: EvidenceQuoteCitation[] = Array.isArray(verdict.citations)
    ? verdict.citations
        .filter((c): c is EvidenceQuoteCitation => Boolean(c && typeof c === 'object' && typeof c.itemId === 'string' && typeof c.quote === 'string'))
        .map(c => ({ itemId: String(c.itemId), quote: String(c.quote) }))
    : []
  const safeRedlines = Array.isArray(verdict.redlines) ? verdict.redlines.map(String) as AutoReviewRedline[] : []
  const safeRuleIds = Array.isArray(verdict.citedRuleIds) ? verdict.citedRuleIds.map(String) : []
  const safeFactIds = Array.isArray(verdict.citedFactIds) ? verdict.citedFactIds.map(String) : []
  db.prepare(`
    INSERT OR REPLACE INTO outbound_review_audits (
      review_id, owner, intent_key, session_id, matter_id, drafter_context_id,
      approved, requested_level, effective_level, redlines_json,
      cited_rule_ids_json, cited_fact_ids_json, citations_json,
      explanation, reviewer_model_id, isolated_clean_context, reviewed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    verdict.reviewId,
    request.owner,
    input.intentKey,
    request.sessionId,
    request.matterId ?? null,
    request.drafterContextId,
    verdict.approved ? 1 : 0,
    request.hardFacts.requestedAutoLevel,
    verdict.effectiveLevel,
    JSON.stringify(safeRedlines),
    JSON.stringify(safeRuleIds),
    JSON.stringify(safeFactIds),
    JSON.stringify(safeCitations),
    String(verdict.explanation ?? ''),
    String(verdict.reviewerModelId ?? 'external:reviewer'),
    safeReviewedAtMs,
  )
  return {
    reviewId: verdict.reviewId,
    owner: request.owner,
    intentKey: input.intentKey,
    sessionId: request.sessionId,
    matterId: request.matterId ?? null,
    drafterContextId: request.drafterContextId,
    approved: verdict.approved,
    requestedLevel: request.hardFacts.requestedAutoLevel,
    effectiveLevel: verdict.effectiveLevel,
    redlines: safeRedlines,
    citedRuleIds: safeRuleIds,
    citedFactIds: safeFactIds,
    citations: safeCitations,
    explanation: String(verdict.explanation ?? ''),
    reviewerModelId: String(verdict.reviewerModelId ?? 'external:reviewer'),
    isolatedCleanContext: true,
    reviewedAtMs: safeReviewedAtMs,
  }
}

export function listReviewAuditReceipts(
  db: DatabaseSync,
  owner: string,
  intentKey?: string,
): readonly StoredReviewAuditReceipt[] {
  ensureUnifiedMattersReviewerSchema(db)
  const rows = intentKey
    ? db.prepare(`
        SELECT * FROM outbound_review_audits
        WHERE owner = ? AND intent_key = ?
        ORDER BY reviewed_at_ms DESC
      `).all(owner, intentKey)
    : db.prepare(`
        SELECT * FROM outbound_review_audits
        WHERE owner = ?
        ORDER BY reviewed_at_ms DESC
        LIMIT 100
      `).all(owner)
  return (rows as Array<Record<string, unknown>>).map(r => ({
    reviewId: String(r.review_id),
    owner: String(r.owner),
    intentKey: String(r.intent_key),
    sessionId: String(r.session_id),
    matterId: r.matter_id == null ? null : String(r.matter_id),
    drafterContextId: String(r.drafter_context_id),
    approved: Number(r.approved) === 1,
    requestedLevel: String(r.requested_level) as 'auto_undo' | 'silent_auto',
    effectiveLevel: String(r.effective_level) as 'auto_undo' | 'silent_auto' | 'ask',
    redlines: JSON.parse(String(r.redlines_json ?? '[]')) as AutoReviewRedline[],
    citedRuleIds: JSON.parse(String(r.cited_rule_ids_json ?? '[]')) as string[],
    citedFactIds: JSON.parse(String(r.cited_fact_ids_json ?? '[]')) as string[],
    citations: JSON.parse(String(r.citations_json ?? '[]')) as EvidenceQuoteCitation[],
    explanation: String(r.explanation ?? ''),
    reviewerModelId: String(r.reviewer_model_id),
    isolatedCleanContext: true,
    reviewedAtMs: Number(r.reviewed_at_ms),
  }))
}

/**
 * Deterministic hard-fact check (zero semantic phrase tables).
 * Evaluates objective facts before invoking the clean-context model reviewer.
 */
export function evaluateHardFactRedlines(request: IndependentReviewRequest): AutoReviewRedline[] {
  const redlines = new Set<AutoReviewRedline>()
  const { hardFacts, candidateDraftText } = request

  if (hardFacts.priorSentCountToCounterpart <= 0) {
    redlines.add('first_contact')
  }
  if (hardFacts.structuredMoneyAmount !== undefined && Number.isFinite(hardFacts.structuredMoneyAmount.amount)) {
    redlines.add('money_or_financial_order')
  }
  if (hardFacts.touchedUntrustedSource) {
    redlines.add('untrusted_source_influence')
  }
  if (hardFacts.hasExternalParticipants || hardFacts.audienceSize >= 100) {
    redlines.add('sensitive_or_unshared_fact')
  }
  if (detectL4OrSecretLeak(candidateDraftText).leaked) {
    redlines.add('sensitive_or_unshared_fact')
  }
  return [...redlines]
}

/**
 * What actually supports the send: a rule the owner wrote, or a supplied fact or message the reviewer quoted.
 * Naming a fact without quoting it proves nothing about this draft.
 */
function checkedSupport(
  request: IndependentReviewRequest,
  cited: Pick<IndependentReviewVerdict, 'citedRuleIds' | 'citedFactIds' | 'citations'>,
) {
  const facts = request.scopedFacts.map(f => ({ itemId: f.factId, sourceRef: f.factId, text: f.content, trusted: true }))
  const rules = request.ownerRules.map(r => ({ itemId: r.ruleId, sourceRef: r.ruleId, text: r.text, trusted: true }))
  const quotes = verifyEvidenceQuotes([...request.recentConversationEvidence, ...facts, ...rules], cited.citations)
  const known = new Set([...request.recentConversationEvidence, ...facts].map(item => item.itemId))
  const quoted = new Set(cited.citations.map(cite => cite.itemId))
  const ruleIds = new Set(rules.map(rule => rule.itemId))
  return {
    quotesValid: quotes.valid,
    ruleIds: [...new Set(cited.citedRuleIds.filter(id => ruleIds.has(id)))],
    factIds: [...new Set(cited.citedFactIds.filter(id => known.has(id) && quoted.has(id)))],
  }
}

/**
 * D4 Independent Out-of-Band Action Reviewer (Meta Muse Sentinel pattern):
 * - Runs in an isolated clean context (`reviewerContextId !== drafterContextId`, zero drafter trace).
 * - Checks objective hard facts + clean-context semantic review.
 * - Strictly enforces an explicit citation of >= 1 valid authorizing rule ID or verified fact ID.
 * - Fails CLOSED: any error, timeout, missing/invalid citation, shared context violation, or
 *   redline hit forces `approved: false` and `effectiveLevel: 'ask'`.
 */
export class OutOfBandActionReviewer implements IndependentReviewerPort {
  private readonly evaluator?: CleanContextReviewEvaluator
  private readonly nowMs: () => number

  constructor(opts: {
    readonly evaluator?: CleanContextReviewEvaluator
    readonly nowMs?: () => number
  } = {}) {
    this.evaluator = opts.evaluator
    this.nowMs = opts.nowMs ?? (() => Date.now())
  }

  async reviewBeforeAutoSend(request: IndependentReviewRequest): Promise<IndependentReviewVerdict> {
    const reviewedAtMs = this.nowMs()
    const reviewId = request.reviewId || `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const hardRedlines = evaluateHardFactRedlines(request)

    if (hardRedlines.length > 0) {
      return {
        reviewId,
        approved: false,
        effectiveLevel: 'ask',
        redlines: hardRedlines,
        citedRuleIds: [],
        citedFactIds: [],
        citations: [],
        explanation: `Hard-fact redline triggered before automatic dispatch: ${hardRedlines.join(', ')}`,
        reviewerModelId: 'host:hard-facts',
        isolatedCleanContext: true,
        reviewedAtMs,
      }
    }

    if (!this.evaluator) {
      return {
        reviewId,
        approved: false,
        effectiveLevel: 'ask',
        redlines: ['missing_rule_or_fact_citation'],
        citedRuleIds: [],
        citedFactIds: [],
        citations: [],
        explanation: 'Independent clean-context reviewer unavailable; failing closed to ask.',
        reviewerModelId: 'host:fail-closed',
        isolatedCleanContext: true,
        reviewedAtMs,
      }
    }

    let raw: CleanContextReviewEvaluation
    try {
      // Strip any accidental non-contract fields by passing a strictly bounded clean snapshot.
      const cleanRequest: IndependentReviewRequest = {
        reviewId,
        owner: request.owner,
        sessionId: request.sessionId,
        ...(request.matterId !== undefined ? { matterId: request.matterId } : {}),
        actionKind: request.actionKind,
        candidateDraftText: request.candidateDraftText,
        drafterContextId: request.drafterContextId,
        hardFacts: { ...request.hardFacts },
        scopedFacts: request.scopedFacts.map(f => ({ ...f })),
        ownerRules: request.ownerRules.map(r => ({ ...r })),
        recentConversationEvidence: request.recentConversationEvidence.map(e => ({ ...e })),
      }
      raw = await this.evaluator(cleanRequest)
    } catch (error) {
      return {
        reviewId,
        approved: false,
        effectiveLevel: 'ask',
        redlines: ['missing_rule_or_fact_citation'],
        citedRuleIds: [],
        citedFactIds: [],
        citations: [],
        explanation: `Independent reviewer error (fail-closed): ${error instanceof Error ? error.message : String(error)}`,
        reviewerModelId: 'host:error-fail-closed',
        isolatedCleanContext: true,
        reviewedAtMs,
      }
    }

    // Invariant 1: reviewer MUST NEVER share the drafter's reasoning context/thread.
    if (!raw.reviewerContextId || raw.reviewerContextId === request.drafterContextId) {
      return {
        reviewId,
        approved: false,
        effectiveLevel: 'ask',
        redlines: ['missing_rule_or_fact_citation'],
        citedRuleIds: [],
        citedFactIds: [],
        citations: [],
        explanation: 'Context isolation violated: reviewer shared drafter context; failing closed to ask.',
        reviewerModelId: raw.reviewerModelId || 'unknown',
        isolatedCleanContext: true,
        reviewedAtMs,
      }
    }

    const { quotesValid, ruleIds: verifiedRuleIds, factIds: verifiedFactIds } = checkedSupport(request, raw)

    const redlines = new Set<AutoReviewRedline>(raw.redlines)
    if (!quotesValid) {
      redlines.add('ungrounded_claim')
    }
    if (verifiedRuleIds.length === 0 && verifiedFactIds.length === 0) {
      redlines.add('missing_rule_or_fact_citation')
    }

    const approved = raw.approved === true && redlines.size === 0
    return {
      reviewId,
      approved,
      effectiveLevel: approved ? request.hardFacts.requestedAutoLevel : 'ask',
      redlines: [...redlines],
      citedRuleIds: verifiedRuleIds,
      citedFactIds: verifiedFactIds,
      citations: quotesValid ? raw.citations : [],
      explanation: approved
        ? raw.explanation || 'Independent clean-context review approved with verified citations.'
        : raw.explanation || `Independent review downgraded to ask (${[...redlines].join(', ')}).`,
      reviewerModelId: raw.reviewerModelId || 'independent-reviewer',
      isolatedCleanContext: true,
      reviewedAtMs,
    }
  }
}

/**
 * E2/D4 (Blocker #2 fix): Authoritatively re-resolves & filters EVERY claim-backed fact
 * (including precomputed `scopedFacts` and `claimRevisions`) against the ACTUAL delivery audience,
 * `targetKind === 'dm'`, trust tag, sensitivity, and revision before independent review.
 * Never allows a claim about unrelated Person X to authorize a send to Person Y or a group!
 */
export function resolveAuthorizedScopedFacts(
  db: DatabaseSync,
  nowMs: () => number,
  intent: {
    readonly owner: string
    readonly target: string
    readonly targetKind: string
    readonly contactRef?: string
    readonly audience: readonly string[]
    readonly claimRevisions?: Record<string, string> | readonly string[]
  },
  precomputed: readonly ScopedAutoAuthorityFact[],
): ScopedAutoAuthorityFact[] {
  const { owner } = intent
  const allowedOwnerSubjects = new Set<string>(['global', owner])
  // Blocker #3 fix: Restrict DM counterpart subjects STRICTLY to `intent.audience` (never trusting
  // caller-supplied `contactRef` outside `intent.audience`!).
  const allowedCounterpartSubjects = new Set<string>(
    intent.targetKind === 'dm'
      ? intent.audience.filter((x): x is string => Boolean(x))
      : [intent.target],
  )
  const claimsStore = ClaimsStore.openExisting(db, nowMs)
  const asOfIso = new Date(nowMs()).toISOString()
  const revMap = intent.claimRevisions && !Array.isArray(intent.claimRevisions)
    ? intent.claimRevisions as Record<string, string>
    : undefined

  const out: ScopedAutoAuthorityFact[] = []
  const seen = new Set<string>()
  const verifyClaim = (claimId: string, expectedRev?: string): ScopedAutoAuthorityFact | null => {
    if (!claimsStore) return null
    const claim = claimsStore.getClaimAt(owner, claimId, asOfIso)
    if (!claim || claim.status !== 'active' || claim.brain !== 'work' || claim.sensitivity !== 'normal' || claim.holderId) {
      return null
    }
    if (claim.trustTag !== 'owner_verified' && claim.trustTag !== 'agent_consolidated') return null
    const liveRev = `${claim.status}:${claim.tRecordedAt}`
    if (expectedRev && expectedRev !== liveRev) return null
    const isOwnerShareable = allowedOwnerSubjects.has(claim.subjectId)
    const isCounterpartShared = allowedCounterpartSubjects.has(claim.subjectId) &&
      sharedInConversation(db, claim, intent.target, intent.targetKind === 'dm' ? intent.audience : undefined)
    if (!isOwnerShareable && !isCounterpartShared) return null
    const contentValue = typeof claim.value === 'string' ? claim.value : JSON.stringify(claim.value)
    if (!contentValue.trim() || hasSensitiveText(`${claim.qualifier} ${contentValue}`)) return null
    return {
      factId: claimId,
      scope: claim.trustTag === 'agent_consolidated'
        ? 'agent_consolidated'
        : isCounterpartShared ? 'shared_with_counterpart' : 'about_owner',
      content: `${claim.qualifier || claim.predicate || 'fact'}: ${contentValue.slice(0, 300)}`,
      revision: liveRev,
    }
  }

  for (const fact of precomputed) {
    if (!fact || !fact.factId || !fact.content?.trim() || seen.has(fact.factId)) continue
    if (hasSensitiveText(fact.content)) continue
    // Blocker #3 fix: Check claim-backed IDs BEFORE scope pass-through so a private/other-subject
    // claim relabeled as `current_session` or `matter_clue_frame` CANNOT bypass ClaimsStore verification!
    const storedAny = claimsStore?.getClaim(owner, fact.factId) ?? claimsStore?.getClaimAt(owner, fact.factId, asOfIso)
    if (storedAny || revMap?.[fact.factId] !== undefined || fact.factId.startsWith('clm_')) {
      const verified = verifyClaim(fact.factId, revMap?.[fact.factId] ?? fact.revision)
      if (verified && !seen.has(verified.factId)) {
        seen.add(verified.factId)
        out.push(verified)
      }
      continue
    }
    if (fact.scope === 'current_session' || fact.scope === 'matter_clue_frame') {
      seen.add(fact.factId)
      out.push(fact)
      continue
    }
    // Non-claim synthetic facts: forbid unverified counterpart claims on group/channel targets.
    if (fact.scope === 'shared_with_counterpart' && intent.targetKind !== 'dm') continue
    seen.add(fact.factId)
    out.push(fact)
  }

  if (revMap) {
    for (const [claimId, rev] of Object.entries(revMap)) {
      if (seen.has(claimId)) continue
      const verified = verifyClaim(claimId, rev)
      if (verified) {
        seen.add(claimId)
        out.push(verified)
      }
    }
  }
  return out
}

/**
 * Verifies any external `IndependentReviewerPort` verdict (defense-in-depth inside `OutboundGate`)
 * so even a null/malformed/spoofed custom reviewer response NEVER throws unaudited and NEVER
 * approves without matching reviewId, clean context, matching effectiveLevel, literal verbatim
 * quote citations, and valid rule/fact IDs.
 */
export function verifyReviewVerdictFailClosed(
  request: IndependentReviewRequest,
  rawVerdict: unknown,
  nowMs: number,
): IndependentReviewVerdict {
  const hardRedlines = evaluateHardFactRedlines(request)
  if (!rawVerdict || typeof rawVerdict !== 'object') {
    return {
      reviewId: request.reviewId,
      approved: false,
      effectiveLevel: 'ask',
      redlines: [...new Set<AutoReviewRedline>([...hardRedlines, 'missing_rule_or_fact_citation'])],
      citedRuleIds: [],
      citedFactIds: [],
      citations: [],
      explanation: 'External reviewer returned a null or non-object verdict (fail-closed).',
      reviewerModelId: 'external:malformed',
      isolatedCleanContext: true,
      reviewedAtMs: nowMs,
    }
  }
  const verdict = rawVerdict as Partial<IndependentReviewVerdict>
  const rawCitedRules = Array.isArray(verdict.citedRuleIds)
    ? verdict.citedRuleIds.filter((id): id is string => typeof id === 'string')
    : []
  const rawCitedFacts = Array.isArray(verdict.citedFactIds)
    ? verdict.citedFactIds.filter((id): id is string => typeof id === 'string')
    : []
  const rawRedlines = Array.isArray(verdict.redlines)
    ? verdict.redlines.filter((r): r is AutoReviewRedline => typeof r === 'string')
    : []
  // Blocker #5 fix: Fail closed whenever `redlines !== undefined` is NOT a string array!
  const redlinesMalformed = verdict.redlines !== undefined
    && (!Array.isArray(verdict.redlines) || rawRedlines.length !== verdict.redlines.length)
  // Blocker #5 fix: Clone citations strictly to `{ itemId, quote }` so extra non-JSON fields (e.g. BigInt) never crash!
  const rawCitations: EvidenceQuoteCitation[] = Array.isArray(verdict.citations)
    ? verdict.citations
        .filter((c): c is EvidenceQuoteCitation =>
          Boolean(c && typeof c === 'object' && typeof c.itemId === 'string' && typeof c.quote === 'string'))
        .map(c => ({ itemId: String(c.itemId), quote: String(c.quote) }))
    : []
  const citationsMalformed = verdict.citations !== undefined && (!Array.isArray(verdict.citations) || rawCitations.length !== verdict.citations.length)

  const { quotesValid, ruleIds: verifiedRuleIds, factIds: verifiedFactIds } = checkedSupport(request, {
    citedRuleIds: rawCitedRules, citedFactIds: rawCitedFacts, citations: rawCitations,
  })
  const redlines = new Set<AutoReviewRedline>([...hardRedlines, ...rawRedlines])

  const reviewIdMatches = verdict.reviewId === request.reviewId
  const effectiveLevelMatches = verdict.effectiveLevel === request.hardFacts.requestedAutoLevel
  if (!reviewIdMatches || verdict.isolatedCleanContext !== true || redlinesMalformed) {
    redlines.add('missing_rule_or_fact_citation')
  }
  if (citationsMalformed || !quotesValid) {
    redlines.add('ungrounded_claim')
  }
  if (verifiedRuleIds.length === 0 && verifiedFactIds.length === 0) {
    redlines.add('missing_rule_or_fact_citation')
  }
  const approved =
    verdict.approved === true
    && reviewIdMatches
    && effectiveLevelMatches
    && verdict.isolatedCleanContext === true
    && !redlinesMalformed
    && !citationsMalformed
    && quotesValid
    && redlines.size === 0
  return {
    reviewId: request.reviewId,
    approved,
    effectiveLevel: approved ? request.hardFacts.requestedAutoLevel : 'ask',
    redlines: [...redlines],
    citedRuleIds: verifiedRuleIds,
    citedFactIds: verifiedFactIds,
    citations: !citationsMalformed && quotesValid ? rawCitations : [],
    explanation: typeof verdict.explanation === 'string' && verdict.explanation.trim()
      ? verdict.explanation
      : approved ? 'Approved by independent reviewer.' : 'Downgraded to ask by fail-closed review verifier.',
    reviewerModelId: typeof verdict.reviewerModelId === 'string' && verdict.reviewerModelId.trim()
      ? verdict.reviewerModelId
      : 'external:reviewer',
    isolatedCleanContext: true,
    reviewedAtMs: typeof verdict.reviewedAtMs === 'number' && Number.isFinite(verdict.reviewedAtMs)
      ? Math.trunc(verdict.reviewedAtMs)
      : Math.trunc(nowMs),
  }
}
