import { Ajv } from 'ajv'
import { z } from 'zod'
import type { ModelPort, ModelRequest } from '../../ports.ts'
import type { CompatCase } from './cases.ts'

export type CompatTier = 'certified' | 'degraded' | 'unsupported'

export interface CompatThresholds { certified: { valid: number, agree: number }, degraded: { valid: number, agree: number } }
export const DEFAULT_THRESHOLDS: CompatThresholds = Object.freeze({
  certified: Object.freeze({ valid: 0.98, agree: 0.9 }),
  degraded: Object.freeze({ valid: 0.9, agree: 0.7 }),
})

export interface PurposeReport {
  purpose: CompatCase['purpose']
  cases: number
  schemaValidRate: number
  /** Agreement with the reference on decision fields (enums, booleans, numbers, ids), free text ignored. */
  decisionAgreementRate: number
  p50LatencyMs: number
  tier: CompatTier
}

export interface CompatReport {
  model: string
  ranAt: number
  tier: CompatTier
  purposes: PurposeReport[]
  failures: Array<{ caseId: string, purpose: string, reason: string }>
}

/** Decision fields are the parts of an output that drive behaviour; prose is expected to differ. */
function decisions(value: unknown, path = '$', out = new Map<string, unknown>()): Map<string, unknown> {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') out.set(path, value)
  else if (typeof value === 'string') { if (value.length <= 40 && !/\s{1}\S+\s/u.test(value)) out.set(path, value) }
  else if (Array.isArray(value)) out.set(`${path}.length`, value.length)
  else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) decisions(v, `${path}.${k}`, out)
  return out
}

export function decisionAgreement(reference: unknown, candidate: unknown): number {
  const ref = decisions(reference), got = decisions(candidate)
  if (ref.size === 0) return 1
  let same = 0
  for (const [k, v] of ref) if (JSON.stringify(got.get(k)) === JSON.stringify(v)) same++
  return same / ref.size
}

function tierOf(valid: number, agree: number, t: CompatThresholds): CompatTier {
  if (valid >= t.certified.valid && agree >= t.certified.agree) return 'certified'
  if (valid >= t.degraded.valid && agree >= t.degraded.agree) return 'degraded'
  return 'unsupported'
}

const RANK: Readonly<Record<CompatTier, number>> = Object.freeze({ certified: 2, degraded: 1, unsupported: 0 })

/** Replays captured production requests against `model`; the overall tier is the weakest purpose. */
export async function runCompatSuite(model: ModelPort, cases: readonly CompatCase[], opts: {
  now?: () => number, thresholds?: CompatThresholds, timeoutMs?: number,
} = {}): Promise<CompatReport> {
  const now = opts.now ?? Date.now
  const thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS
  const ajv = new Ajv({ strict: false, allErrors: false })
  const byPurpose = new Map<CompatCase['purpose'], Array<{ valid: boolean, agree: number, ms: number }>>()
  const failures: CompatReport['failures'] = []
  for (const c of cases) {
    const validate = ajv.compile(c.jsonSchema)
    const started = now()
    let valid = false, agree = 0
    try {
      const req: ModelRequest<unknown> = {
        purpose: c.purpose, promptVersion: c.promptVersion, sensitivity: 'normal', instructions: c.instructions,
        context: c.context, schemaName: c.schemaName, output: z.unknown(), abortSignal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      }
      const out = await model.generate(req)
      valid = validate(out) === true
      agree = valid ? decisionAgreement(c.reference, out) : 0
      if (!valid) failures.push({ caseId: c.id, purpose: c.purpose, reason: ajv.errorsText(validate.errors) })
    } catch (error) {
      failures.push({ caseId: c.id, purpose: c.purpose, reason: error instanceof Error ? error.message : String(error) })
    }
    const list = byPurpose.get(c.purpose) ?? []
    list.push({ valid, agree, ms: now() - started })
    byPurpose.set(c.purpose, list)
  }
  const purposes: PurposeReport[] = [...byPurpose.entries()].map(([purpose, runs]) => {
    const schemaValidRate = runs.filter(r => r.valid).length / runs.length
    const decisionAgreementRate = runs.reduce((s, r) => s + r.agree, 0) / runs.length
    const sorted = runs.map(r => r.ms).sort((a, b) => a - b)
    return { purpose, cases: runs.length, schemaValidRate, decisionAgreementRate,
      p50LatencyMs: sorted[Math.floor(sorted.length / 2)] ?? 0, tier: tierOf(schemaValidRate, decisionAgreementRate, thresholds) }
  })
  const tier = purposes.length === 0 ? 'unsupported'
    : purposes.reduce<CompatTier>((worst, p) => RANK[p.tier] < RANK[worst] ? p.tier : worst, 'certified')
  return { model: model.model, ranAt: now(), tier, purposes, failures }
}
