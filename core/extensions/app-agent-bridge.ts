import type { TypedDecisionResult } from '../outbound/reviewer.ts'
import type { TypedDecisionSpec } from '../reading/decision.ts'
import type { UsageLedger } from '../model/usage.ts'
import { formatAttentionDay } from '../proactivity/attention-math.ts'
import { validateAndNormalizeDecision } from './app-host-adapters.ts'
import type { AppHostStorage } from './app-storage.ts'

const DEFAULT_MAX_TOKENS_PER_HOUR = 50_000
const DEFAULT_MAX_COST_USD_PER_DAY = 1.0
const MIN_RESERVED_OUTPUT_TOKENS = 64
const DEFAULT_PER_CALL_TOKEN_SLICE = 8192
const DEFAULT_PER_CALL_COST_SLICE_USD = 0.5
const CONSERVATIVE_USD_PER_TOKEN = 0.002

export interface AppScopedAgentRunnerResult {
  readonly text?: string
  readonly decision?: TypedDecisionResult
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens?: number
  readonly costUsd?: number
  readonly provider?: string
  readonly model?: string
  readonly alreadyMeteredInUsageLedger?: boolean
}

export type AppScopedAgentRunner = (input: {
  readonly owner: string
  readonly appId: string
  readonly mode: 'ask' | 'decide'
  readonly prompt?: string
  readonly rubricSpec?: TypedDecisionSpec
  readonly maxTokensRemaining: number
  readonly maxCostUsdRemaining: number
}) => Promise<AppScopedAgentRunnerResult>

export interface AppAgentBridgeDeps {
  readonly storage: AppHostStorage
  readonly usageLedger?: UsageLedger
  readonly runner?: AppScopedAgentRunner
  readonly nowMs?: () => number
  readonly timeZone?: string
}

export class AppAgentQuotaError extends Error {
  readonly code: 'permission_denied' | 'quota_exceeded' | 'unavailable' | 'invalid_request'
  readonly status: number
  constructor(status: number, code: 'permission_denied' | 'quota_exceeded' | 'unavailable' | 'invalid_request', message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

function estimateInputTokens(prompt?: string, rubricSpec?: TypedDecisionSpec): number {
  const payload = prompt ?? (rubricSpec ? JSON.stringify(rubricSpec) : '')
  return Math.max(1, Math.ceil(Buffer.byteLength(payload, 'utf8') / 4))
}

function validateRunnerDecision(decision: unknown, spec: TypedDecisionSpec): TypedDecisionResult {
  if (!decision || typeof decision !== 'object') {
    throw new AppAgentQuotaError(503, 'unavailable', `Scoped agent runner returned no TypedDecisionResult for spec '${spec.specId}'`)
  }
  const d = decision as Record<string, unknown>
  if (d.specId !== spec.specId || d.rubricVersion !== spec.rubricVersion || typeof d.modelId !== 'string' || typeof d.latencyMs !== 'number') {
    throw new AppAgentQuotaError(503, 'unavailable', `Scoped agent runner returned malformed TypedDecisionResult metadata for spec '${spec.specId}'`)
  }
  try {
    return validateAndNormalizeDecision({ answersByItem: d.answersByItem }, spec, d.modelId, d.latencyMs)
  } catch (err) {
    throw new AppAgentQuotaError(
      503,
      'unavailable',
      `Invalid TypedDecisionResult for spec '${spec.specId}': ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/**
 * Per-app scoped Agent invocation bridge (H9):
 * - Fails closed (`503 unavailable`) if no real Agent runner is configured (never fabricates replies).
 * - Enforces `permissions.agent.enabled === true`.
 * - Atomically reserves disjoint per-call `inFlightTokens` AND `inFlightCostUsd` slices BEFORE dispatch
 *   so concurrent calls receive non-overlapping enforceable budgets (`maxTokensRemaining`, `maxCostUsdRemaining`)
 *   and cannot overshoot `maxTokensPerHour` or `maxCostUsdPerDay`.
 * - Preserves `mode: 'ask' | 'decide'` and validates `TypedDecisionResult` for rubric calls.
 * - Meters every call into Core's unified `UsageLedger`.
 */
export class AppAgentBridge {
  private readonly deps: AppAgentBridgeDeps
  private readonly inFlightTokens = new Map<string, number>()
  private readonly inFlightCostUsd = new Map<string, number>()

  constructor(deps: AppAgentBridgeDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  async invoke(input: {
    readonly owner: string
    readonly appId: string
    readonly mode?: 'ask' | 'decide'
    readonly prompt?: string
    readonly rubricSpec?: TypedDecisionSpec
    readonly estimatedTokens?: number
    readonly estimatedCostUsd?: number
  }): Promise<{ readonly text?: string; readonly decision?: TypedDecisionResult; readonly consumedTokens: number }> {
    const install = this.deps.storage.getInstall(input.owner, input.appId)
    if (!install || !install.enabled) {
      throw new AppAgentQuotaError(404, 'unavailable', `Application '${input.appId}' is not active`)
    }
    if (!install.approvedPermissions.agent.enabled) {
      throw new AppAgentQuotaError(
        403,
        'permission_denied',
        `App '${input.appId}' does not have granted agent permission (permissions.agent.enabled=false)`,
      )
    }
    if (!this.deps.runner) {
      throw new AppAgentQuotaError(
        503,
        'unavailable',
        'No scoped Agent runner is configured on this host',
      )
    }

    const mode: 'ask' | 'decide' = input.mode ?? (input.rubricSpec ? 'decide' : 'ask')
    if (mode === 'decide' && !input.rubricSpec) {
      throw new AppAgentQuotaError(400, 'invalid_request', 'agent.decide() requires a TypedDecisionSpec rubricSpec')
    }
    if (mode === 'ask' && (!input.prompt || !input.prompt.trim())) {
      throw new AppAgentQuotaError(400, 'invalid_request', 'agent.ask() requires a non-empty prompt')
    }

    const nowMs = this.now()
    const day = formatAttentionDay(nowMs, this.deps.timeZone)
    const maxTokensPerHour = install.approvedPermissions.agent.maxTokensPerHour ?? DEFAULT_MAX_TOKENS_PER_HOUR
    const maxCostUsdPerDay = install.approvedPermissions.agent.maxCostUsdPerDay ?? DEFAULT_MAX_COST_USD_PER_DAY
    const tokenKey = `${input.owner}\0${input.appId}`
    const costKey = `${input.owner}\0${day}\0${input.appId}`

    const usedTokensHour = this.deps.storage.getHourlyAgentTokens(input.owner, input.appId, nowMs - 3_600_000)
    const inflightTok = this.inFlightTokens.get(tokenKey) ?? 0
    const minTokenReserve = Math.max(
      1,
      Math.trunc(input.estimatedTokens ?? (estimateInputTokens(input.prompt, input.rubricSpec) + MIN_RESERVED_OUTPUT_TOKENS)),
    )
    const availableTokens = maxTokensPerHour - (usedTokensHour + inflightTok)
    if (availableTokens < minTokenReserve) {
      throw new AppAgentQuotaError(
        429,
        'quota_exceeded',
        `App '${input.appId}' has insufficient hourly token headroom (${availableTokens} remaining < ${minTokenReserve} required; cap=${maxTokensPerHour})`,
      )
    }
    const reservedTokens = Math.min(availableTokens, Math.max(minTokenReserve, DEFAULT_PER_CALL_TOKEN_SLICE))

    const usedCostToday = this.deps.storage.getDailyAgentCostUsd(input.owner, input.appId, day)
    const inflightCost = this.inFlightCostUsd.get(costKey) ?? 0
    const availableCostUsd = maxCostUsdPerDay - (usedCostToday + inflightCost)
    const minCostReserve = input.estimatedCostUsd !== undefined ? Math.max(0.0001, input.estimatedCostUsd) : 0.0001
    if (availableCostUsd + 1e-9 < minCostReserve) {
      throw new AppAgentQuotaError(
        429,
        'quota_exceeded',
        `App '${input.appId}' exceeded daily agent cost cap ($${(usedCostToday + inflightCost).toFixed(4)}/$${maxCostUsdPerDay.toFixed(2)})`,
      )
    }
    const desiredCostSlice = input.estimatedCostUsd !== undefined
      ? Math.max(minCostReserve, input.estimatedCostUsd)
      : Math.max(minCostReserve, Math.min(DEFAULT_PER_CALL_COST_SLICE_USD, reservedTokens * CONSERVATIVE_USD_PER_TOKEN))
    const reservedCostUsd = Math.min(availableCostUsd, desiredCostSlice)

    // Atomically reserve disjoint per-call token AND cost slices BEFORE awaiting the runner.
    this.inFlightTokens.set(tokenKey, inflightTok + reservedTokens)
    this.inFlightCostUsd.set(costKey, inflightCost + reservedCostUsd)

    const recordTicketIfNeeded = (
      outcome: 'ok' | 'invalid' | 'failed',
      usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number; alreadyMeteredInUsageLedger?: boolean },
    ) => {
      if (usage.alreadyMeteredInUsageLedger || !this.deps.usageLedger) return
      const ticket = this.deps.usageLedger.begin({
        provider: 'app-agent',
        model: 'scoped',
        sourceKind: 'metered',
        context: {
          origin: 'owner',
          purpose: `app_sdk:${input.appId}:${mode}`,
          source: `app:${input.appId}`,
        },
      })
      ticket.settle(outcome, {
        kind: 'measured',
        input: Math.max(0, Math.trunc(usage.inputTokens)),
        output: Math.max(0, Math.trunc(usage.outputTokens)),
        cached: Math.max(0, Math.trunc(usage.cachedTokens ?? 0)),
        ...(usage.costUsd !== undefined ? { costUsd: Math.max(0, usage.costUsd) } : {}),
      })
    }

    try {
      const runnerResult = await this.deps.runner({
        owner: input.owner,
        appId: input.appId,
        mode,
        prompt: input.prompt,
        rubricSpec: input.rubricSpec,
        maxTokensRemaining: reservedTokens,
        maxCostUsdRemaining: reservedCostUsd,
      })

      const consumedTokens = Math.max(0, Math.trunc(runnerResult.inputTokens + runnerResult.outputTokens))
      const hasValidCost = typeof runnerResult.costUsd === 'number' && Number.isFinite(runnerResult.costUsd) && runnerResult.costUsd >= 0
      const recordedCostUsd = hasValidCost ? runnerResult.costUsd! : 0

      // #6: Always persist billed tokens & cost BEFORE quota checks or decision validation so failed/invalid calls are never unbilled!
      this.deps.storage.recordAgentUsage({
        owner: input.owner,
        appId: input.appId,
        mode,
        tokens: consumedTokens,
        costUsd: recordedCostUsd,
        day,
        occurredAtMs: nowMs,
      })

      if (!hasValidCost) {
        recordTicketIfNeeded('failed', { ...runnerResult, costUsd: undefined })
        throw new AppAgentQuotaError(
          503,
          'unavailable',
          `Scoped agent runner omitted authoritative costUsd for app '${input.appId}'`,
        )
      }

      if (consumedTokens > reservedTokens) {
        recordTicketIfNeeded('failed', runnerResult)
        throw new AppAgentQuotaError(
          429,
          'quota_exceeded',
          `App '${input.appId}' call exceeded reserved hourly token slice (${consumedTokens} > ${reservedTokens})`,
        )
      }
      if (recordedCostUsd > reservedCostUsd + 1e-6) {
        recordTicketIfNeeded('failed', runnerResult)
        throw new AppAgentQuotaError(
          429,
          'quota_exceeded',
          `App '${input.appId}' call exceeded reserved daily cost slice ($${recordedCostUsd.toFixed(4)} > $${reservedCostUsd.toFixed(4)})`,
        )
      }

      if (mode === 'decide') {
        let validatedDecision: TypedDecisionResult
        try {
          validatedDecision = validateRunnerDecision(runnerResult.decision, input.rubricSpec!)
        } catch (err) {
          recordTicketIfNeeded('invalid', runnerResult)
          throw err
        }
        recordTicketIfNeeded('ok', runnerResult)
        return { decision: validatedDecision, consumedTokens }
      }

      recordTicketIfNeeded('ok', runnerResult)
      return {
        ...(runnerResult.text !== undefined ? { text: runnerResult.text } : {}),
        consumedTokens,
      }
    } catch (err) {
      const reported = (err as { reportedUsage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number; alreadyMeteredInUsageLedger?: boolean } })?.reportedUsage
      if (reported) {
        const billedTokens = Math.max(0, Math.trunc(reported.inputTokens + reported.outputTokens))
        const billedCost = typeof reported.costUsd === 'number' && Number.isFinite(reported.costUsd) && reported.costUsd >= 0 ? reported.costUsd : 0
        if (billedTokens > 0 || billedCost > 0) {
          this.deps.storage.recordAgentUsage({
            owner: input.owner,
            appId: input.appId,
            mode,
            tokens: billedTokens,
            costUsd: billedCost,
            day,
            occurredAtMs: nowMs,
          })
          recordTicketIfNeeded('failed', reported)
        }
      }
      throw err
    } finally {
      const nextTok = Math.max(0, (this.inFlightTokens.get(tokenKey) ?? 0) - reservedTokens)
      if (nextTok === 0) this.inFlightTokens.delete(tokenKey)
      else this.inFlightTokens.set(tokenKey, nextTok)

      const nextCost = Math.max(0, (this.inFlightCostUsd.get(costKey) ?? 0) - reservedCostUsd)
      if (nextCost <= 1e-9) this.inFlightCostUsd.delete(costKey)
      else this.inFlightCostUsd.set(costKey, nextCost)
    }
  }
}
