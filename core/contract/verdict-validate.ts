import { freshnessOf } from '../capabilities.ts'
import type { Freshness, ObservationError } from '../domain.ts'
import {
  findBannedPhrases,
  findMarkupResidue,
  hasEntityStateAssertion,
} from './banned.ts'
import {
  CONCLUSION_MAX_CHARS,
  WHY_MAX_CHARS,
  codePointLength,
  isSafeActionUrl,
  normalizeVerdict,
  verdictShapeSchema,
} from './verdict.ts'
import type {
  VerdictValidationResult,
  VerdictViolation,
} from './verdict.ts'

export interface EntityFreshnessEntry {
  lastConfirmedAt: string
  freshness: Freshness
  error?: ObservationError
  recordedAt?: string
}

export interface VerdictContext {
  now: Date
  allowedEvents: ReadonlySet<string>
  entities: ReadonlyMap<string, EntityFreshnessEntry>
  allowedKnowledgeRevisions?: ReadonlySet<string>
  allowedDecisionRefs?: ReadonlySet<string>
  extraBannedPhrases?: readonly string[]
  allowedActionProtocols?: readonly string[]
}

export type EntityAvailability = 'usable' | 'future' | 'stale'

export function classifyEntity(entry: EntityFreshnessEntry, now: Date): EntityAvailability {
  const nowMs = now.getTime()
  const confirmedMs = Date.parse(entry.lastConfirmedAt)
  if (!Number.isFinite(nowMs) || !Number.isFinite(confirmedMs) || confirmedMs > nowMs) {
    return 'future'
  }
  if (entry.recordedAt !== undefined) {
    const recordedMs = Date.parse(entry.recordedAt)
    if (!Number.isFinite(recordedMs) || recordedMs > nowMs) return 'future'
  }
  const state = freshnessOf({ last_confirmed_at: entry.lastConfirmedAt, freshness: entry.freshness }, now)
  if (state !== 'EXPIRED') return 'usable'
  const ageSec = (nowMs - confirmedMs) / 1000
  if (entry.error !== undefined && ageSec < entry.freshness.maxAgeSec + entry.freshness.sieSec) {
    return 'usable'
  }
  return 'stale'
}

export function isEntityUsable(entry: EntityFreshnessEntry, now: Date): boolean {
  return classifyEntity(entry, now) === 'usable'
}

export function validateVerdict(raw: unknown, context: VerdictContext): VerdictValidationResult {
  const parsed = verdictShapeSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      violations: parsed.error.issues.map(issue => ({
        code: 'invalid_schema',
        field: issue.path.length > 0 ? issue.path.join('.') : 'verdict',
        detail: issue.message,
      })),
    }
  }

  const data = parsed.data
  const violations: VerdictViolation[] = []

  if (data.action?.kind === 'open_link' && data.action.target !== undefined && !isSafeActionUrl(data.action.target, context.allowedActionProtocols)) {
    violations.push({
      code: 'invalid_schema',
      field: 'action.target',
      detail: 'open_link target must use an allowed protocol (default https or http) without whitespace or credentials',
    })
  }

  const conclusion = data.conclusion.trim()
  if (/[\r\n]/u.test(data.conclusion)) {
    violations.push({
      code: 'too_long',
      field: 'conclusion',
      detail: 'conclusion must be a single line without line breaks',
    })
  }
  const conclusionLength = codePointLength(conclusion)
  if (conclusionLength > CONCLUSION_MAX_CHARS) {
    violations.push({
      code: 'too_long',
      field: 'conclusion',
      detail: `conclusion length ${conclusionLength} exceeds ${CONCLUSION_MAX_CHARS} characters`,
    })
  }

  const why = data.why?.trim()
  if (why !== undefined) {
    const whyLength = codePointLength(why)
    if (whyLength > WHY_MAX_CHARS) {
      violations.push({
        code: 'too_long',
        field: 'why',
        detail: `why length ${whyLength} exceeds ${WHY_MAX_CHARS} characters`,
      })
    }
  }

  if (data.evidence.entities.length === 0) {
    if (hasEntityStateAssertion(conclusion)) {
      violations.push({
        code: 'ungrounded_state',
        field: 'conclusion',
        detail: 'conclusion asserts entity state without citing evidence.entities',
      })
    }
    if (why !== undefined && hasEntityStateAssertion(why)) {
      violations.push({
        code: 'ungrounded_state',
        field: 'why',
        detail: 'why asserts entity state without citing evidence.entities',
      })
    }
  }

  for (const [index, ref] of data.evidence.events.entries()) {
    if (!context.allowedEvents.has(ref)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.events[${index}]`,
        detail: `event ref is outside authorized context: ${ref}`,
      })
    }
  }

  for (const [index, key] of data.evidence.entities.entries()) {
    const entry = context.entities.get(key)
    if (!entry) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.entities[${index}]`,
        detail: `entity is outside authorized context: ${key}`,
      })
      continue
    }
    const availability = classifyEntity(entry, context.now)
    if (availability === 'future') {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.entities[${index}]`,
        detail: `entity observation is not available at asOf timestamp: ${key}`,
      })
    } else if (availability === 'stale') {
      violations.push({
        code: 'stale_entity',
        field: `evidence.entities[${index}]`,
        detail: `entity observation is expired: ${key}`,
      })
    }
  }

  for (const [index, rev] of (data.evidence.knowledgeRevisions ?? []).entries()) {
    if (!context.allowedKnowledgeRevisions?.has(rev)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.knowledgeRevisions[${index}]`,
        detail: `knowledge revision is outside authorized context: ${rev}`,
      })
    }
  }

  for (const [index, ref] of (data.evidence.decisionRefs ?? []).entries()) {
    if (!context.allowedDecisionRefs?.has(ref)) {
      violations.push({
        code: 'out_of_scope_ref',
        field: `evidence.decisionRefs[${index}]`,
        detail: `decision ref is outside authorized context: ${ref}`,
      })
    }
  }

  for (const phrase of findBannedPhrases(conclusion, context.extraBannedPhrases)) {
    violations.push({
      code: 'banned_phrase',
      field: 'conclusion',
      detail: `contains banned phrase: ${phrase}`,
    })
  }
  if (why !== undefined) {
    for (const phrase of findBannedPhrases(why, context.extraBannedPhrases)) {
      violations.push({
        code: 'banned_phrase',
        field: 'why',
        detail: `contains banned phrase: ${phrase}`,
      })
    }
  }

  for (const marker of findMarkupResidue(conclusion)) {
    violations.push({
      code: 'markup_residue',
      field: 'conclusion',
      detail: `contains markup residue: ${marker}`,
    })
  }
  if (why !== undefined) {
    for (const marker of findMarkupResidue(why)) {
      violations.push({
        code: 'markup_residue',
        field: 'why',
        detail: `contains markup residue: ${marker}`,
      })
    }
  }

  if (violations.length > 0) return { ok: false, violations }
  return { ok: true, verdict: normalizeVerdict(data) }
}
