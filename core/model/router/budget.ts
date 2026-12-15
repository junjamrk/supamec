import {
  type BudgetLimits,
  GatewayBudgetError,
  type ModelBudgetSnapshot,
} from './types.ts'

export class RouterBudgetTracker {
  private day = ''
  private calls = 0
  private tokens = 0
  private costUsd = 0
  private readonly defaultLimits: BudgetLimits
  private readonly now: () => number
  private readonly runs = new Map<string, { calls: number, tokens: number, costUsd: number }>()

  constructor(opts: {
    maxCalls?: number
    maxTokens?: number
    maxCostUsd?: number
    maxRunTokens?: number
    maxRunCostUsd?: number
    now?: () => number
  } = {}) {
    this.defaultLimits = {
      maxCalls: opts.maxCalls ?? 2_000,
      maxTokens: opts.maxTokens ?? 8_000_000,
      maxCostUsd: opts.maxCostUsd ?? Infinity,
      maxRunTokens: opts.maxRunTokens ?? Infinity,
      maxRunCostUsd: opts.maxRunCostUsd ?? Infinity,
    }
    this.now = opts.now ?? (() => Date.now())
  }

  private roll() {
    const key = new Date(this.now()).toISOString().slice(0, 10)
    if (key !== this.day) {
      this.day = key
      this.calls = 0
      this.tokens = 0
      this.costUsd = 0
    }
  }

  check(runId = 'default', limits: BudgetLimits = this.defaultLimits) {
    this.roll()
    if (this.calls >= limits.maxCalls) {
      throw new GatewayBudgetError(`Daily model call limit reached (${limits.maxCalls})`)
    }
    if (this.tokens >= limits.maxTokens) {
      throw new GatewayBudgetError(`Daily model token limit reached (${limits.maxTokens})`)
    }
    if (Number.isFinite(limits.maxCostUsd) && this.costUsd >= limits.maxCostUsd) {
      throw new GatewayBudgetError(`Daily model cost limit reached ($${limits.maxCostUsd.toFixed(4)})`)
    }
    const run = this.runs.get(runId)
    if (run) {
      if (Number.isFinite(limits.maxRunTokens) && run.tokens >= limits.maxRunTokens) {
        throw new GatewayBudgetError(`Run '${runId}' token budget exceeded (${limits.maxRunTokens})`)
      }
      if (Number.isFinite(limits.maxRunCostUsd) && run.costUsd >= limits.maxRunCostUsd) {
        throw new GatewayBudgetError(`Run '${runId}' cost budget exceeded ($${limits.maxRunCostUsd.toFixed(4)})`)
      }
    }
  }

  record(totalTokens: number, costUsd = 0, runId = 'default') {
    this.roll()
    this.calls += 1
    const cleanTokens = Number.isFinite(totalTokens) && totalTokens > 0 ? Math.floor(totalTokens) : 0
    const cleanCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0
    this.tokens += cleanTokens
    this.costUsd += cleanCost
    const prev = this.runs.get(runId) ?? { calls: 0, tokens: 0, costUsd: 0 }
    this.runs.set(runId, {
      calls: prev.calls + 1,
      tokens: prev.tokens + cleanTokens,
      costUsd: prev.costUsd + cleanCost,
    })
  }

  snapshot(runId = 'default', limits: BudgetLimits = this.defaultLimits): ModelBudgetSnapshot {
    this.roll()
    const run = this.runs.get(runId) ?? { calls: 0, tokens: 0, costUsd: 0 }
    return {
      day: this.day,
      calls: this.calls,
      tokens: this.tokens,
      costUsd: this.costUsd,
      maxCalls: limits.maxCalls,
      maxTokens: limits.maxTokens,
      maxCostUsd: limits.maxCostUsd,
      run: {
        runId,
        calls: run.calls,
        tokens: run.tokens,
        costUsd: run.costUsd,
        maxRunTokens: limits.maxRunTokens,
        maxRunCostUsd: limits.maxRunCostUsd,
      },
    }
  }
}

export class RouterBudgetPool {
  private readonly trackers = new Map<string, RouterBudgetTracker>()

  get(scopeKey: string, options: ConstructorParameters<typeof RouterBudgetTracker>[0] = {}): RouterBudgetTracker {
    let tracker = this.trackers.get(scopeKey)
    if (!tracker) {
      tracker = new RouterBudgetTracker(options)
      this.trackers.set(scopeKey, tracker)
    }
    return tracker
  }
}
