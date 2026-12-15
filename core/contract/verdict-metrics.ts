import { ModelFailure } from '../model/structured.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import {
  verdictShapeSchema,
  type RejectionCode,
  type Verdict,
  type VerdictViolation,
} from './verdict.ts'
import { validateVerdict, type VerdictContext } from './verdict-validate.ts'

function emptyByCode(): Record<RejectionCode, number> {
  return {
    invalid_schema: 0,
    too_long: 0,
    ungrounded_state: 0,
    stale_entity: 0,
    banned_phrase: 0,
    markup_residue: 0,
    out_of_scope_ref: 0,
    missing_independent_verification: 0,
  }
}

export interface VerdictMetricsSnapshot {
  attempts: number
  acceptedFirstTry: number
  regenerated: number
  acceptedOnRetry: number
  degraded: number
  byCode: Record<RejectionCode, number>
  regenerationRate: number
}

export class VerdictMetrics {
  attempts = 0
  acceptedFirstTry = 0
  regenerated = 0
  acceptedOnRetry = 0
  degraded = 0
  byCode: Record<RejectionCode, number> = emptyByCode()

  private addViolations(violations: readonly VerdictViolation[]): void {
    for (const violation of violations) {
      this.byCode[violation.code] += 1
    }
  }

  recordAcceptedFirstTry(): void {
    this.attempts += 1
    this.acceptedFirstTry += 1
  }

  recordAcceptedOnRetry(firstViolations: readonly VerdictViolation[]): void {
    this.attempts += 1
    this.regenerated += 1
    this.acceptedOnRetry += 1
    this.addViolations(firstViolations)
  }

  recordDegraded(
    firstViolations: readonly VerdictViolation[],
    retryViolations: readonly VerdictViolation[],
  ): void {
    this.attempts += 1
    this.regenerated += 1
    this.degraded += 1
    this.addViolations(firstViolations)
    this.addViolations(retryViolations)
  }

  regenerationRate(): number {
    return this.attempts === 0 ? 0 : this.regenerated / this.attempts
  }

  snapshot(): VerdictMetricsSnapshot {
    return {
      attempts: this.attempts,
      acceptedFirstTry: this.acceptedFirstTry,
      regenerated: this.regenerated,
      acceptedOnRetry: this.acceptedOnRetry,
      degraded: this.degraded,
      byCode: { ...this.byCode },
      regenerationRate: this.regenerationRate(),
    }
  }
}

export interface GenerateVerdictOptions {
  degrade: (violations: readonly VerdictViolation[]) => Verdict
  metrics?: VerdictMetrics
}

export interface GenerateVerdictResult {
  verdict: Verdict
  outcome: 'accepted' | 'regenerated' | 'degraded'
  violations: VerdictViolation[]
}

async function runAttempt(
  port: ModelPort,
  request: Omit<ModelRequest<unknown>, 'output'>,
  context: VerdictContext,
): Promise<{ ok: true, verdict: Verdict } | { ok: false, raw: unknown, violations: VerdictViolation[] }> {
  let raw: unknown
  try {
    raw = await port.generate({ ...request, output: verdictShapeSchema })
  } catch (error) {
    if (error instanceof ModelFailure && error.kind === 'invalid_output') {
      return {
        ok: false,
        raw: null,
        violations: [{ code: 'invalid_schema', field: 'verdict', detail: 'model returned invalid_output' }],
      }
    }
    throw error
  }
  const result = validateVerdict(raw, context)
  if (result.ok) return result
  return { ok: false, raw, violations: result.violations }
}

function buildRetryContext(
  baseContext: string,
  priorOutput: unknown,
  violations: readonly VerdictViolation[],
): string {
  const payload = JSON.stringify({
    priorOutput: priorOutput === undefined ? null : priorOutput,
    violations,
  })
  return `${baseContext}\n\n[VERDICT_VALIDATION_RETRY]\nFix every violation and return one valid Verdict JSON object.\n${payload}`
}

export async function generateVerdict(
  port: ModelPort,
  request: Omit<ModelRequest<unknown>, 'output'>,
  context: VerdictContext,
  options: GenerateVerdictOptions,
): Promise<GenerateVerdictResult> {
  const first = await runAttempt(port, request, context)
  if (first.ok) {
    options.metrics?.recordAcceptedFirstTry()
    return { verdict: first.verdict, outcome: 'accepted', violations: [] }
  }

  const retryRequest: Omit<ModelRequest<unknown>, 'output'> = {
    ...request,
    context: buildRetryContext(request.context, first.raw, first.violations),
  }
  const second = await runAttempt(port, retryRequest, context)
  if (second.ok) {
    options.metrics?.recordAcceptedOnRetry(first.violations)
    return { verdict: second.verdict, outcome: 'regenerated', violations: first.violations }
  }

  options.metrics?.recordDegraded(first.violations, second.violations)
  return {
    verdict: options.degrade(second.violations),
    outcome: 'degraded',
    violations: second.violations,
  }
}
