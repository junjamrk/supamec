import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type {
  TypedDecisionAnswer,
  TypedDecisionResult,
  TypedDecisionSpec,
} from '../contracts/plan-to-nine.ts'
import { resolveModelPricing, usageCostUsd } from '../model/router/pricing.ts'
import type { ModelPricing } from '../model/router/types.ts'
import type { UsageLedger } from '../model/usage.ts'
import type { ModelPort } from '../ports.ts'
import { AppAgentQuotaError, type AppScopedAgentRunner } from './app-agent-bridge.ts'

const citationSchema = z.object({
  itemId: z.string().min(1),
  quote: z.string().min(1),
}).strict()

const decisionAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('boolean'),
    value: z.boolean(),
    probabilityYes: z.number().min(0).max(1).nullable().default(null),
    citations: z.array(citationSchema).default([]),
  }).strict(),
  z.object({
    kind: z.literal('choice'),
    choice: z.string().min(1),
    probabilities: z.record(z.number().min(0).max(1)).nullable().default(null),
    citations: z.array(citationSchema).default([]),
  }).strict(),
  z.object({
    kind: z.literal('proposed_datetime'),
    proposedIso: z.string().nullable().default(null),
    hostValidatedMs: z.number().nullable().optional(),
    citations: z.array(citationSchema).default([]),
  }).strict(),
])

const decisionEnvelopeSchema = z.object({
  answersByItem: z.record(z.record(decisionAnswerSchema)),
}).strict()

export function validateAndNormalizeDecision(
  rawInput: unknown,
  spec: TypedDecisionSpec,
  modelId: string,
  latencyMs: number,
): TypedDecisionResult {
  const raw = decisionEnvelopeSchema.parse(rawInput)
  const answersByItem: Record<string, Record<string, TypedDecisionAnswer>> = {}

  for (const item of spec.items) {
    const rawItemAnswers = raw.answersByItem[item.itemId]
    if (!rawItemAnswers) throw new Error(`Decision response missing item '${item.itemId}'`)
    const itemOut: Record<string, TypedDecisionAnswer> = {}
    for (const [qKey, qSpec] of Object.entries(spec.questions)) {
      const rawAns = rawItemAnswers[qKey]
      if (!rawAns || rawAns.kind !== qSpec.kind) {
        throw new Error(`Decision response missing or mismatched answer for '${item.itemId}.${qKey}'`)
      }
      // Security: verify verbatim quote strictly against THIS item's own text (never cross-item!).
      const verifiedCitations = rawAns.citations.filter((c) => c.itemId === item.itemId && item.text.includes(c.quote))
      if (rawAns.kind === 'boolean' && qSpec.kind === 'boolean') {
        const needsQuote =
          qSpec.requireEvidenceQuote === 'always'
          || (qSpec.requireEvidenceQuote === 'when_yes' && rawAns.value)
          || (qSpec.requireEvidenceQuote === 'when_no' && !rawAns.value)
        if (needsQuote && verifiedCitations.length === 0) {
          throw new Error(`Missing verified evidence quote for '${item.itemId}.${qKey}'`)
        }
        itemOut[qKey] = {
          kind: 'boolean',
          value: rawAns.value,
          probabilityYes: rawAns.probabilityYes,
          citations: verifiedCitations,
        }
      } else if (rawAns.kind === 'choice' && qSpec.kind === 'choice') {
        if (!Object.hasOwn(qSpec.options, rawAns.choice)) {
          throw new Error(`Invalid choice '${rawAns.choice}' for '${item.itemId}.${qKey}'`)
        }
        if (qSpec.quoteRequiredForChoices.includes(rawAns.choice) && verifiedCitations.length === 0) {
          throw new Error(`Missing verified evidence quote for choice '${rawAns.choice}' on '${item.itemId}.${qKey}'`)
        }
        itemOut[qKey] = {
          kind: 'choice',
          choice: rawAns.choice,
          probabilities: rawAns.probabilities,
          citations: verifiedCitations,
        }
      } else if (rawAns.kind === 'proposed_datetime' && qSpec.kind === 'proposed_datetime') {
        const parsedMs = rawAns.proposedIso ? Date.parse(rawAns.proposedIso) : Number.NaN
        const hostValidatedMs = Number.isFinite(parsedMs) ? parsedMs : null
        itemOut[qKey] = {
          kind: 'proposed_datetime',
          proposedIso: hostValidatedMs !== null ? rawAns.proposedIso : null,
          hostValidatedMs,
          citations: verifiedCitations,
        }
      }
    }
    answersByItem[item.itemId] = itemOut
  }

  return {
    specId: spec.specId,
    rubricVersion: spec.rubricVersion,
    answersByItem,
    modelId,
    latencyMs,
  }
}

function estimateTokensConservative(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 3))
}

function lookupUsageLedgerAttempt(
  usageLedger: UsageLedger | undefined,
  owner: string,
  purpose: string,
  fallbackPricing?: ModelPricing,
): { calls: number; input: number; output: number; cached: number; costUsd: number | null; unreportedCount: number; model: string } | null {
  if (!usageLedger) return null
  const rows = usageLedger.db
    .prepare('SELECT input, output, cached, costUsd, measurement, model FROM model_usage WHERE owner = ? AND purpose = ? ORDER BY seq ASC')
    .all(owner, purpose) as Array<{
      input: number; output: number; cached: number
      costUsd: number | null; measurement: string | null; model: string | null
    }>
  if (rows.length === 0) return null
  let totalInput = 0
  let totalOutput = 0
  let totalCached = 0
  let unreportedCount = 0
  let totalCostUsd = 0
  let missingPricing = false
  let lastModel = ''
  // #7: Sum per-row so measured attempt costUsd is NEVER discarded when another retry attempt is unpriced!
  for (const r of rows) {
    const inp = Number(r.input ?? 0)
    const out = Number(r.output ?? 0)
    const cached = Number(r.cached ?? 0)
    const rowModel = String(r.model ?? '')
    totalInput += inp
    totalOutput += out
    totalCached += cached
    if (rowModel) lastModel = rowModel
    if (String(r.measurement ?? 'unreported') === 'unreported') unreportedCount += 1
    if (r.costUsd != null && Number.isFinite(Number(r.costUsd))) {
      totalCostUsd += Number(r.costUsd)
    } else {
      const rowPricing = resolveModelPricing(rowModel || undefined) ?? fallbackPricing
      const rowCost = rowPricing ? usageCostUsd(rowPricing, { input: inp, output: out, cached }) : undefined
      if (rowCost === undefined) missingPricing = true
      else totalCostUsd += rowCost
    }
  }
  return {
    calls: rows.length,
    input: totalInput,
    output: totalOutput,
    cached: totalCached,
    costUsd: missingPricing ? null : totalCostUsd,
    unreportedCount,
    model: lastModel,
  }
}

export interface HostScopedAgentRunnerOptions {
  readonly modelPort?: ModelPort & { readonly enforcesMaxOutputTokens?: boolean }
  readonly usageLedger?: UsageLedger
  readonly pricing?: ModelPricing
  readonly enforcesMaxOutputTokens?: boolean
  readonly providerMaxOutputTokens?: number
}

function attachReportedUsage(
  err: unknown,
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number; costUsd?: number; alreadyMeteredInUsageLedger: boolean },
): Error {
  const e = err instanceof Error ? err : new Error(String(err))
  ;(e as Error & { reportedUsage?: typeof usage }).reportedUsage = usage
  return e
}

/**
 * Host-scoped Agent runner (H9):
 * - Computes explicit `maxOutputTokens = min(maxTokensRemaining - estimatedInput, costOutputBudget)`
 *   and passes it to `modelPort.generate(...)`; rejects pre-dispatch when a non-capping port's worst-case
 *   ceiling exceeds remaining token or cost budgets.
 * - Fails closed (`503 unavailable`) whenever pricing/cost cannot be authoritatively measured.
 * - Aggregates ALL `UsageLedger` attempts for `callPurpose` (retries/failovers) and attaches billed usage
 *   even when decision validation or provider calls fail so `app_agent_usage` never undercounts.
 */
export function createHostScopedAgentRunner(
  modelOrOpts?: (ModelPort & { readonly enforcesMaxOutputTokens?: boolean }) | HostScopedAgentRunnerOptions,
): AppScopedAgentRunner | undefined {
  const opts: HostScopedAgentRunnerOptions =
    modelOrOpts && 'generate' in modelOrOpts
      ? { modelPort: modelOrOpts }
      : (modelOrOpts ?? {})
  const modelPort = opts.modelPort
  if (!modelPort?.generate) return undefined
  const replySchema = z.object({ text: z.string() })
  const MIN_OUTPUT_TOKENS = 16
  const DEFAULT_PROVIDER_MAX_OUTPUT = 4096

  return async ({ owner, appId, mode, prompt, rubricSpec, maxTokensRemaining, maxCostUsdRemaining }) => {
    const startMs = Date.now()
    const modelName = modelPort.model || 'unknown'
    const pricing = opts.pricing ?? resolveModelPricing(modelName)
    if (!pricing) {
      throw new AppAgentQuotaError(
        503,
        'unavailable',
        `Cannot enforce cost budget for model '${modelName}': no UsageLedger or pricing tariff configured`,
      )
    }

    const instructions = mode === 'decide' && rubricSpec
      ? [
          `You are evaluating a structured TypedDecisionSpec for SupaMec Directory App '${appId}'.`,
          `Output must stay strictly within ${maxTokensRemaining} total tokens.`,
          'Return JSON { "answersByItem": { "<itemId>": { "<questionKey>": ... } } } using exact verbatim quotes from each item.',
        ].join(' ')
      : `You are a scoped helper inside SupaMec Directory App '${appId}'. Stay strictly within the provided app context and within ${maxTokensRemaining} tokens total; return JSON { "text": "..." }.`
    const contextText = mode === 'decide' && rubricSpec ? JSON.stringify(rubricSpec) : (prompt ?? '')
    const estimatedInput = estimateTokensConservative(instructions) + estimateTokensConservative(contextText)
    const tokenOutputHeadroom = maxTokensRemaining - estimatedInput
    if (tokenOutputHeadroom < MIN_OUTPUT_TOKENS) {
      throw new AppAgentQuotaError(
        429,
        'quota_exceeded',
        `Scoped agent input (${estimatedInput} est. tokens) leaves insufficient headroom for cap (${maxTokensRemaining} tokens)`,
      )
    }

    const inputCost = usageCostUsd(pricing, { input: estimatedInput, output: 0, cached: 0 })
    if (inputCost === undefined || inputCost > maxCostUsdRemaining + 1e-9) {
      throw new AppAgentQuotaError(
        429,
        'quota_exceeded',
        `Estimated input cost ($${(inputCost ?? 0).toFixed(6)}) exceeds remaining cost cap ($${maxCostUsdRemaining.toFixed(6)})`,
      )
    }
    const remainingCost = Math.max(0, maxCostUsdRemaining - inputCost)
    const costOutputBudget = pricing.outputPerMillionUsd && pricing.outputPerMillionUsd > 0
      ? Math.floor((remainingCost / pricing.outputPerMillionUsd) * 1_000_000)
      : tokenOutputHeadroom
    let maxOutputTokens = Math.min(tokenOutputHeadroom, costOutputBudget)
    while (
      maxOutputTokens > 0
      && (usageCostUsd(pricing, { input: estimatedInput, output: maxOutputTokens, cached: 0 }) ?? Number.POSITIVE_INFINITY) > maxCostUsdRemaining + 1e-9
    ) {
      maxOutputTokens -= 1
    }
    if (maxOutputTokens < MIN_OUTPUT_TOKENS) {
      throw new AppAgentQuotaError(
        429,
        'quota_exceeded',
        `Remaining budget ($${maxCostUsdRemaining.toFixed(6)}, ${maxTokensRemaining} tokens) cannot fit minimum output (${MIN_OUTPUT_TOKENS} tokens)`,
      )
    }

    const enforcesCap = opts.enforcesMaxOutputTokens === true || modelPort.enforcesMaxOutputTokens === true
    if (!enforcesCap) {
      const providerCeiling = opts.providerMaxOutputTokens ?? DEFAULT_PROVIDER_MAX_OUTPUT
      const worstCaseTokens = estimatedInput + providerCeiling
      const worstCaseCost = usageCostUsd(pricing, { input: estimatedInput, output: providerCeiling, cached: 0 })
      if (worstCaseTokens > maxTokensRemaining || (worstCaseCost !== undefined && worstCaseCost > maxCostUsdRemaining + 1e-9)) {
        throw new AppAgentQuotaError(
          429,
          'quota_exceeded',
          `ModelPort '${modelName}' does not enforce maxOutputTokens; worst-case call (${worstCaseTokens} tokens, $${(worstCaseCost ?? 0).toFixed(6)}) exceeds remaining budget (${maxTokensRemaining} tokens, $${maxCostUsdRemaining.toFixed(6)})`,
        )
      }
    }

    const callPurpose = `app_sdk:${appId}:${mode}:${randomUUID().slice(0, 8)}`
    const usageContext = {
      origin: 'owner' as const,
      purpose: callPurpose,
      source: `app:${appId}`,
    }

    const computeMeasuredUsage = (fallbackOutputEstimate: number) => {
      const measured = lookupUsageLedgerAttempt(opts.usageLedger, owner, callPurpose, pricing)
      const hasCompleteTokens = Boolean(measured && measured.unreportedCount === 0)
      const inputTokens = hasCompleteTokens ? measured!.input : Math.max(measured?.input ?? 0, estimatedInput)
      const outputTokens = hasCompleteTokens ? measured!.output : Math.max(measured?.output ?? 0, fallbackOutputEstimate)
      const cachedTokens = hasCompleteTokens ? measured!.cached : (measured?.cached ?? 0)
      const resolvedPricing = pricing ?? resolveModelPricing(measured?.model || modelName)
      let costUsd: number | undefined
      if (measured) {
        if (measured.costUsd != null) {
          const extraIn = Math.max(0, inputTokens - measured.input)
          const extraOut = Math.max(0, outputTokens - measured.output)
          const extraCost = (extraIn > 0 || extraOut > 0)
            ? (resolvedPricing ? usageCostUsd(resolvedPricing, { input: extraIn, output: extraOut, cached: 0 }) : undefined)
            : 0
          costUsd = extraCost !== undefined ? measured.costUsd + extraCost : undefined
        }
      } else {
        costUsd = resolvedPricing ? usageCostUsd(resolvedPricing, { input: inputTokens, output: outputTokens, cached: cachedTokens }) : undefined
      }
      return {
        inputTokens,
        outputTokens,
        cachedTokens,
        costUsd,
        alreadyMeteredInUsageLedger: Boolean(measured),
        resolvedModel: measured?.model || modelName,
      }
    }

    if (mode === 'decide' && rubricSpec) {
      let raw: unknown
      try {
        raw = await modelPort.generate({
          usageContext,
          purpose: 'decision',
          promptVersion: 'app-sdk-decide-v2',
          sensitivity: 'normal',
          instructions,
          context: contextText,
          schemaName: 'AppTypedDecision',
          output: decisionEnvelopeSchema,
          maxOutputTokens,
          maxTokens: maxOutputTokens,
        } as Parameters<ModelPort['generate']>[0])
      } catch (err) {
        const failedMeasured = lookupUsageLedgerAttempt(opts.usageLedger, owner, callPurpose, pricing)
        if (failedMeasured) {
          const failedCost = failedMeasured.costUsd ?? usageCostUsd(pricing, { input: failedMeasured.input, output: failedMeasured.output, cached: failedMeasured.cached })
          throw attachReportedUsage(err, {
            inputTokens: failedMeasured.input,
            outputTokens: failedMeasured.output,
            cachedTokens: failedMeasured.cached,
            ...(failedCost !== undefined ? { costUsd: failedCost } : {}),
            alreadyMeteredInUsageLedger: true,
          })
        }
        throw err
      }
      const latencyMs = Math.max(0, Date.now() - startMs)
      const billed = computeMeasuredUsage(estimateTokensConservative(JSON.stringify(raw ?? {})))
      if (billed.costUsd === undefined) {
        throw attachReportedUsage(
          new AppAgentQuotaError(503, 'unavailable', `Authoritative cost unavailable for model '${billed.resolvedModel}'`),
          billed,
        )
      }
      let decision: TypedDecisionResult
      try {
        decision = validateAndNormalizeDecision(raw, rubricSpec, billed.resolvedModel, latencyMs)
      } catch (err) {
        throw attachReportedUsage(err, billed)
      }
      return {
        decision,
        inputTokens: billed.inputTokens,
        outputTokens: billed.outputTokens,
        cachedTokens: billed.cachedTokens,
        costUsd: billed.costUsd,
        alreadyMeteredInUsageLedger: billed.alreadyMeteredInUsageLedger,
      }
    }

    let res: { text: string }
    try {
      res = await modelPort.generate<{ text: string }>({
        usageContext,
        purpose: 'chief',
        promptVersion: 'app-sdk-v2',
        sensitivity: 'normal',
        instructions,
        context: contextText,
        schemaName: 'AppScopedReply',
        output: replySchema,
        maxOutputTokens,
        maxTokens: maxOutputTokens,
      } as Parameters<ModelPort['generate']>[0] as import('../ports.ts').ModelRequest<{ text: string }>)
    } catch (err) {
      const failedMeasured = lookupUsageLedgerAttempt(opts.usageLedger, owner, callPurpose)
      if (failedMeasured) {
        const failedCost = failedMeasured.costUsd ?? usageCostUsd(pricing, { input: failedMeasured.input, output: failedMeasured.output, cached: failedMeasured.cached })
        throw attachReportedUsage(err, {
          inputTokens: failedMeasured.input,
          outputTokens: failedMeasured.output,
          cachedTokens: failedMeasured.cached,
          ...(failedCost !== undefined ? { costUsd: failedCost } : {}),
          alreadyMeteredInUsageLedger: true,
        })
      }
      throw err
    }
    const text = res.text
    const billed = computeMeasuredUsage(estimateTokensConservative(text))
    if (billed.costUsd === undefined) {
      throw attachReportedUsage(
        new AppAgentQuotaError(503, 'unavailable', `Authoritative cost unavailable for model '${billed.resolvedModel}'`),
        billed,
      )
    }
    return {
      text,
      inputTokens: billed.inputTokens,
      outputTokens: billed.outputTokens,
      cachedTokens: billed.cachedTokens,
      costUsd: billed.costUsd,
      alreadyMeteredInUsageLedger: billed.alreadyMeteredInUsageLedger,
    }
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
}

export function createHostReadSourceBridge(input: {
  readonly db: DatabaseSync
  readonly readFromSourceService?: (args: { owner: string; sourceId: string; limit: number }) => Promise<readonly unknown[]>
}) {
  return async ({ owner, sourceId, limit }: { owner: string; appId: string; sourceId: string; limit?: number }) => {
    const bounded = Math.max(1, Math.min(limit ?? 50, 200))
    if (input.readFromSourceService) {
      const items = await input.readFromSourceService({ owner, sourceId, limit: bounded })
      return { sourceId, items }
    }

    const hasSourceItems = tableExists(input.db, 'source_items')
    const hasInboxEntries = tableExists(input.db, 'inbox_entries')
    const hasObservations = tableExists(input.db, 'app_observations')
    if (!hasSourceItems && !hasInboxEntries && !hasObservations) {
      throw new Error(`Read-only source storage is unavailable on this host for source '${sourceId}'`)
    }

    const items: Array<Record<string, unknown>> = []
    if (hasSourceItems) {
      const rows = input.db
        .prepare('SELECT item_id, status, ref, title, body, session_key, counterpart_ref, attributes_json, occurred_at_ms FROM source_items WHERE owner = ? AND source_id = ? ORDER BY occurred_at_ms DESC LIMIT ?')
        .all(owner, sourceId, bounded) as Array<Record<string, unknown>>
      for (const r of rows) {
        items.push({
          id: String(r.item_id),
          status: String(r.status),
          ref: String(r.ref),
          title: String(r.title),
          ...(r.body != null ? { body: String(r.body) } : {}),
          sessionKey: String(r.session_key),
          ...(r.counterpart_ref != null ? { counterpartRef: String(r.counterpart_ref) } : {}),
          observedAt: Number(r.occurred_at_ms),
          attributes: JSON.parse(String(r.attributes_json)),
        })
      }
    }
    if (items.length < bounded && hasInboxEntries) {
      const inboxRows = input.db
        .prepare(`SELECT inbox_id, external_id, kind, occurred_at_ms, status, payload_json FROM inbox_entries WHERE owner = ? AND source_id = ?${
          // An item enters through the inbox and is then stored; it is still one item.
          hasSourceItems ? ' AND NOT EXISTS (SELECT 1 FROM source_items i WHERE i.owner = inbox_entries.owner AND i.source_id = inbox_entries.source_id AND i.item_id = inbox_entries.external_id)' : ''
        } ORDER BY occurred_at_ms DESC LIMIT ?`)
        .all(owner, sourceId, bounded - items.length) as Array<Record<string, unknown>>
      for (const r of inboxRows) {
        items.push({
          id: String(r.inbox_id),
          externalId: String(r.external_id),
          kind: String(r.kind),
          observedAt: Number(r.occurred_at_ms),
          status: String(r.status),
          payload: JSON.parse(String(r.payload_json)),
        })
      }
    }
    if (items.length < bounded && hasObservations) {
      const obsRows = input.db
        .prepare('SELECT event_id, subject, observed_at, payload, status FROM app_observations WHERE owner = ? AND source = ? ORDER BY observed_at DESC LIMIT ?')
        .all(owner, sourceId, bounded - items.length) as Array<Record<string, unknown>>
      for (const r of obsRows) {
        items.push({
          id: String(r.event_id),
          subject: String(r.subject),
          observedAt: Number(r.observed_at),
          status: String(r.status),
          payload: JSON.parse(String(r.payload)),
        })
      }
    }
    return { sourceId, items }
  }
}
