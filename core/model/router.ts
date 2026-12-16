import { setTimeout as delay } from 'node:timers/promises'
import type {
  ChatModelPort,
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  ModelPort,
  ModelRequest,
  StreamChunk,
} from '../ports.ts'
import { ModelFailure } from './structured.ts'
import { captureCompatCase } from './compat/cases.ts'
import { RouterBudgetPool, RouterBudgetTracker } from './router/budget.ts'
import {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENROUTER_BASE_URL,
  defaultStateDir,
  isLoopbackUrl,
  isSafeLoopbackOrHttps,
  loadProvidersStore,
  normalizeBaseUrl,
  pickRoleModel,
  resolveModelSlug,
} from './router/discovery.ts'
import {
  executeStreamTurnWithRouter,
  executeTurnWithRouter,
  generateStructuredWithRouter,
  type RouterExecutionContext,
} from './router/http-transport.ts'
import {
  buildRegistryForRouter,
  resolveSdkModelForRouter,
} from './router/sdk-transport.ts'
import {
  type BudgetLimits,
  type CustomProviderConfig,
  type LanguageModelV4Like,
  LOGICAL_MODEL_ROLES,
  type LogicalRole,
  ModelBudgetError,
  type ModelBudgetSnapshot,
  ModelPolicyViolationError,
  type ModelPresetConfig,
  type ModelPricing,
  type ModelRouterOptions,
  type NormalizedProvider,
  type ProviderDriverKind,
  providersStoreSchema,
  type ProvidersStoreSnapshot,
  type ProviderV4Like,
  type ResolvedRouteCandidate,
  type RoleRouteBinding,
  type RoleRouteTarget,
  type ModelTelemetry,
} from './router/types.ts'

export {
  RouterBudgetPool,
  loadProvidersStore,
  LOGICAL_MODEL_ROLES,
  ModelBudgetError,
  ModelPolicyViolationError,
  pickRoleModel,
  providersStoreSchema,
  resolveModelSlug,
  RouterBudgetTracker,
  type BudgetLimits,
  type CustomProviderConfig,
  type LanguageModelV4Like,
  type LogicalRole,
  type ModelBudgetSnapshot,
  type ModelTelemetry,
  type ModelPresetConfig,
  type ModelPricing,
  type ModelRouterOptions,
  type ProviderDriverKind,
  type ProvidersStoreSnapshot,
  type ProviderV4Like,
  type ResolvedRouteCandidate,
  type RoleRouteBinding,
  type RoleRouteTarget,
}

/**
 * Templates for well-known providers. Each one becomes usable once the user supplies
 * its key (or, for the local server, runs it). Only loopback endpoints are trusted
 * with L4 data unless the user marks a provider `firstParty` in providers.json.
 */
const BUILTIN_PROVIDERS: readonly NormalizedProvider[] = [
  {
    id: 'openai', kind: 'openai', enabled: true, baseUrl: DEFAULT_OPENAI_BASE_URL, wireApi: 'responses',
    envKey: 'OPENAI_API_KEY', models: [], firstParty: false,
  },
  {
    id: 'anthropic', kind: 'anthropic', enabled: true, baseUrl: DEFAULT_ANTHROPIC_BASE_URL, wireApi: 'anthropic',
    envKey: 'ANTHROPIC_API_KEY', models: [], firstParty: false,
  },
  {
    id: 'openrouter', kind: 'openai-compatible', enabled: true, baseUrl: DEFAULT_OPENROUTER_BASE_URL, wireApi: 'chat',
    envKey: 'OPENROUTER_API_KEY', models: [], firstParty: false,
  },
  {
    id: 'ollama', kind: 'openai-compatible', enabled: true, baseUrl: DEFAULT_OLLAMA_BASE_URL, wireApi: 'chat',
    models: [], firstParty: true,
  },
]

function defaultBaseUrl(kind: ProviderDriverKind): string {
  if (kind === 'anthropic') return DEFAULT_ANTHROPIC_BASE_URL
  if (kind === 'openai') return DEFAULT_OPENAI_BASE_URL
  return DEFAULT_OLLAMA_BASE_URL
}

/** Multi-provider ModelRouter implementing ChatModelPort & ModelPort. */
export class ModelRouter implements ChatModelPort {
  model: string
  firstParty: boolean
  readonly role: LogicalRole
  readonly structured: ModelPort

  private readonly options: ModelRouterOptions
  private store: ProvidersStoreSnapshot | null
  private readonly transport: typeof fetch
  private readonly sleep: (ms: number) => Promise<unknown>
  private readonly now: () => number
  private readonly providers = new Map<string, NormalizedProvider>()
  private readonly sdkProviders = new Map<string, { provider: ProviderV4Like, firstParty: boolean }>()
  private readonly budgetTracker: RouterBudgetTracker
  private readonly budgetLimits: BudgetLimits
  private activeProviderId: string

  constructor(options: ModelRouterOptions = {}) {
    this.options = options
    this.role = options.role ?? 'triage'
    this.store = options.providersStore ?? loadProvidersStore(options.stateDir)
    this.transport = options.transport ?? fetch
    this.sleep = options.sleep ?? delay
    this.now = options.now ?? (() => Date.now())

    this.budgetLimits = {
      maxCalls: options.maxDailyCalls ?? 2_000,
      maxTokens: options.maxDailyTokens ?? 8_000_000,
      maxCostUsd: options.maxDailyCostUsd ?? Infinity,
      maxRunTokens: options.maxRunTokens ?? Infinity,
      maxRunCostUsd: options.maxRunCostUsd ?? Infinity,
    }
    const shouldAutoShare =
      options.shareDailyBudget === true
      || (options.shareDailyBudget !== false
        && options.transport === undefined
        && options.now === undefined
        && (this.role === 'triage' || this.role === 'chief'))
    const budgetOptions = { ...this.budgetLimits, now: this.now }
    const scope = options.budgetScope || (shouldAutoShare
      ? `models:${options.stateDir ?? defaultStateDir()}`
      : undefined)
    this.budgetTracker = options.budgetTracker
      ?? (scope && options.budgetPool
        ? options.budgetPool.get(scope, budgetOptions)
        : new RouterBudgetTracker(budgetOptions))

    this.model = ''
    this.firstParty = false
    this.activeProviderId = BUILTIN_PROVIDERS[0]!.id
    const routerRef = this
    this.structured = {
      model: '',
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        const out = await routerRef.generateStructured(req)
        const captureDir = routerRef.options.compatCaptureDir
        if (captureDir) {
          try { captureCompatCase(captureDir, req, out, routerRef.model, routerRef.now()) } catch { /* capture is best effort */ }
        }
        return out
      },
    }
    this.initProviders()
  }

  private get executionContext(): RouterExecutionContext {
    return {
      role: this.role,
      options: this.options,
      transport: this.transport,
      sleep: this.sleep,
      now: this.now,
      providers: this.providers,
      sdkProviders: this.sdkProviders,
      budgetTracker: this.budgetTracker,
      budgetLimits: this.budgetLimits,
      isRouteFirstParty: (providerId, modelId) => this.isRouteFirstParty(providerId, modelId),
      computeCostUsd: (providerId, modelId, usage) => this.computeCostUsd(providerId, modelId, usage),
      resolveRouteChain: (explicitModel, sensitivity, roleOverride) =>
        this.resolveRouteChain(explicitModel, sensitivity, roleOverride),
      assertFirstPartyGate: (route, sensitivity) => this.assertFirstPartyGate(route, sensitivity),
    }
  }

  private initProviders(): void {
    this.providers.clear()
    for (const builtin of BUILTIN_PROVIDERS) {
      const apiKey = this.options.secretFor?.(builtin.id)?.trim()
      this.providers.set(builtin.id, { ...builtin, models: [], ...(apiKey ? { apiKey } : {}) })
    }
    const configured = [
      ...(this.store?.customProviders ?? []),
      ...(this.store?.sdkProviders ?? []),
      ...(this.options.customProviders ?? []),
    ]
    for (const cfg of configured) this.registerProvider(cfg)
    this.activeProviderId = this.pickActiveProviderId(configured)
    const defaultRoute = this.resolveRouteChain(undefined, 'normal')[0]
    this.model = defaultRoute?.model ?? ''
    this.firstParty = defaultRoute?.firstParty ?? false
    ;(this.structured as { model: string }).model = this.model
  }

  /**
   * Explicit choice first, then the store's choice if it names a registered provider,
   * then the first provider the user configured, then the first template whose key is
   * present in the environment.
   */
  private pickActiveProviderId(configured: readonly CustomProviderConfig[]): string {
    const explicit = this.options.providerId?.trim().toLowerCase()
    if (explicit) return explicit
    const stored = this.store?.activeProviderId?.trim().toLowerCase()
    if (stored && this.providers.has(stored)) return stored
    const firstConfigured = configured
      .map(cfg => cfg.id.trim().toLowerCase())
      .find(id => this.providers.has(id))
    if (firstConfigured) return firstConfigured
    const keyed = BUILTIN_PROVIDERS.find(p => this.providers.get(p.id)?.apiKey || (p.envKey && process.env[p.envKey]?.trim()))
    return keyed?.id ?? BUILTIN_PROVIDERS[0]!.id
  }

  reloadProviders() {
    this.store = this.options.providersStore ?? loadProvidersStore(this.options.stateDir)
    this.initProviders()
    return { activeProviderId: this.activeProviderId, model: this.model, firstParty: this.firstParty, providers: this.getProviderStatuses() }
  }

  /** True when the default route leaves the machine, so a key must exist before calling it. */
  needsCredentials(): boolean {
    const active = this.providers.get(this.activeProviderId)
    return !active || !isLoopbackUrl(active.baseUrl)
  }

  getProviderStatuses() {
    return [...this.providers.values()].map((p) => ({
      id: p.id, kind: p.kind, enabled: p.enabled, baseUrl: p.baseUrl, wireApi: p.wireApi,
      defaultModel: p.defaultModel ?? null, models: [...p.models], firstParty: p.firstParty,
      hasAuth: Boolean(p.apiKey || p.envKey || p.authCommand),
    }))
  }

  resolveForRole(role: LogicalRole, sensitivity: 'normal' | 'l4' | 'unknown' = 'normal'): ResolvedRouteCandidate[] {
    return this.resolveRouteChain(undefined, sensitivity, role)
  }

  registerProvider(cfg: CustomProviderConfig): void {
    const id = cfg.id.trim().toLowerCase()
    if (!id) return
    if (cfg.enabled === false) {
      this.providers.delete(id)
      return
    }
    const existing = this.providers.get(id)
    const kind: ProviderDriverKind = cfg.kind === 'custom-responses'
      ? 'openai'
      : cfg.kind ?? existing?.kind ?? 'openai-compatible'
    const normalizedBase = normalizeBaseUrl(cfg.baseUrl ?? existing?.baseUrl ?? defaultBaseUrl(kind))
    if (!isSafeLoopbackOrHttps(normalizedBase)) {
      throw new ModelFailure('route')
    }
    const wireApi: 'responses' | 'chat' | 'anthropic' =
      cfg.wireApi
      ?? cfg.wireMode
      ?? (kind === 'anthropic' ? 'anthropic' : kind === 'openai' ? 'responses' : 'chat')

    const models: string[] = []
    if (cfg.defaultModel?.trim()) models.push(cfg.defaultModel.trim())
    for (const entry of cfg.models ?? []) {
      const mId = typeof entry === 'string' ? entry.trim() : entry.id.trim()
      if (mId && !models.includes(mId)) models.push(mId)
    }

    const pricing: ModelPricing | undefined =
      cfg.costPerMillionInputTokens !== undefined || cfg.costPerMillionOutputTokens !== undefined
        ? {
            inputPerMillionUsd: cfg.costPerMillionInputTokens ?? 0,
            outputPerMillionUsd: cfg.costPerMillionOutputTokens ?? 0,
          }
        : undefined

    this.providers.set(id, {
      id,
      kind,
      enabled: true,
      baseUrl: normalizedBase,
      wireApi,
      envKey: cfg.envKey ?? existing?.envKey,
      apiKey: cfg.apiKey ?? existing?.apiKey,
      authCommand: cfg.authCommand ?? existing?.authCommand,
      httpHeaders: { ...(existing?.httpHeaders ?? {}), ...(cfg.httpHeaders ?? {}) },
      defaultModel: cfg.defaultModel ?? existing?.defaultModel,
      models: models.length > 0 ? models : (existing?.models ?? []),
      firstParty: cfg.firstParty ?? isLoopbackUrl(normalizedBase),
      pricing: pricing ?? existing?.pricing,
    })
  }

  registerSdkProvider(id: string, provider: ProviderV4Like, opts: { firstParty?: boolean } = {}): void {
    const clean = id.trim().toLowerCase()
    if (!clean) return
    this.sdkProviders.set(clean, { provider, firstParty: opts.firstParty ?? false })
  }

  listProviders(): string[] {
    return [...new Set([...this.providers.keys(), ...this.sdkProviders.keys()])]
  }

  budget(runId?: string): ModelBudgetSnapshot {
    return this.budgetTracker.snapshot(runId, this.budgetLimits)
  }

  private isRouteFirstParty(providerId: string, modelId: string): boolean {
    const sdk = this.sdkProviders.get(providerId)
    let fp = sdk ? sdk.firstParty : (this.providers.get(providerId)?.firstParty ?? false)
    if (this.options.isFirstPartyModel && !this.options.isFirstPartyModel(modelId)) {
      fp = false
    }
    return fp
  }

  private assertFirstPartyGate(
    route: ResolvedRouteCandidate,
    sensitivity: 'normal' | 'l4' | 'unknown',
  ): void {
    if (sensitivity !== 'normal' && !route.firstParty) {
      throw new ModelPolicyViolationError(
        `Policy violation: sensitivity '${sensitivity}' cannot route to non-firstParty provider '${route.providerId}' (${route.model})`,
        { providerId: route.providerId, model: route.model, sensitivity },
      )
    }
  }

  private resolveExplicitTarget(rawModel: string): RoleRouteTarget {
    const trimmed = rawModel.trim()
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
      const providerId = trimmed.slice(0, colonIdx).trim().toLowerCase()
      const model = trimmed.slice(colonIdx + 1).trim()
      if (!this.providers.has(providerId) && !this.sdkProviders.has(providerId)) {
        throw new ModelPolicyViolationError(
          `Unknown provider '${providerId}' in model override '${rawModel}'`,
          { providerId, model, sensitivity: 'normal' },
        )
      }
      return { providerId, model: resolveModelSlug(model, this.providers.get(providerId)?.models ?? []) }
    }

    const lower = trimmed.toLowerCase()
    for (const p of this.providers.values()) {
      if (p.defaultModel?.toLowerCase() === lower || p.models.some(m => m.toLowerCase() === lower)) {
        return { providerId: p.id, model: trimmed }
      }
    }

    if (/^claude-/i.test(trimmed) && this.providers.has('anthropic')) {
      return { providerId: 'anthropic', model: trimmed }
    }

    const active = this.providers.get(this.activeProviderId)
    return { providerId: active?.id ?? this.activeProviderId, model: resolveModelSlug(trimmed, active?.models ?? []) }
  }

  private toCandidate(target: RoleRouteTarget): ResolvedRouteCandidate {
    const providerId = target.providerId.trim().toLowerCase()
    const sdk = this.sdkProviders.get(providerId)
    if (sdk) {
      const fp = this.isRouteFirstParty(providerId, target.model)
      return {
        providerId,
        kind: 'sdk',
        model: target.model,
        firstParty: fp,
        wireApi: 'chat',
      }
    }
    const prov = this.providers.get(providerId)
    if (!prov) {
      throw new ModelPolicyViolationError(
        `Unknown provider '${providerId}'`,
        { providerId, model: target.model, sensitivity: 'normal' },
      )
    }
    const resolvedModel = target.model
      ? resolveModelSlug(target.model, prov.models)
      : (prov.defaultModel || this.model)
    return {
      providerId: prov.id,
      kind: prov.kind,
      model: resolvedModel,
      firstParty: this.isRouteFirstParty(prov.id, resolvedModel),
      baseUrl: prov.baseUrl,
      wireApi: prov.kind === 'anthropic' ? 'anthropic' : prov.wireApi,
    }
  }

  resolveRouteChain(
    explicitModel?: string,
    sensitivity: 'normal' | 'l4' | 'unknown' = 'normal',
    roleOverride?: LogicalRole,
  ): ResolvedRouteCandidate[] {
    const activeRole = roleOverride ?? this.role
    const roleBindings = { ...(this.store?.roleBindings ?? {}), ...(this.options.roleBindings ?? {}) }
    const roleOverrides = { ...(this.store?.roleOverrides ?? {}), ...(this.options.roleOverrides ?? {}) }
    const globalFallbacks = [
      ...(this.options.fallbacks ?? []),
      ...(this.store?.fallbacks ?? []),
    ]

    const targets: RoleRouteTarget[] = []
    if (explicitModel?.trim()) {
      targets.push(this.resolveExplicitTarget(explicitModel))
    } else if (this.options.model?.trim()) {
      targets.push(this.resolveExplicitTarget(this.options.model))
    } else {
      const binding = roleBindings[activeRole]
      if (binding?.primary) {
        targets.push(binding.primary)
        for (const fb of binding.fallbacks ?? []) targets.push(fb)
      } else {
        const override = roleOverrides[activeRole]
          ?? (activeRole === 'chief' ? roleOverrides.chat ?? roleOverrides.deep : undefined)
          ?? (activeRole === 'triage' ? roleOverrides.fast ?? roleOverrides.deep : undefined)
          ?? (activeRole === 'coding' || activeRole === 'judge' ? roleOverrides.deep : undefined)
        if (override) {
          targets.push(override)
        } else {
          const catalog = this.providers.get(this.activeProviderId)?.models ?? []
          const model = pickRoleModel(activeRole, this.store, catalog, undefined, this.options.modelPresets?.())
          targets.push({ providerId: this.activeProviderId, model })
        }
      }
    }

    for (const fb of globalFallbacks) targets.push(fb)

    const deduped: ResolvedRouteCandidate[] = []
    const seen = new Set<string>()
    for (const t of targets) {
      const c = this.toCandidate(t)
      const key = `${c.providerId}\0${c.model}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(c)
    }

    if (deduped.length === 0) throw new ModelFailure('route')
    this.assertFirstPartyGate(deduped[0]!, sensitivity)
    return sensitivity === 'normal' ? deduped : deduped.filter(c => c.firstParty)
  }

  /** Builds a Vercel AI SDK `ProviderRegistry` wrapping built-in + custom + SDK providers. */
  buildRegistry() {
    return buildRegistryForRouter(this.executionContext)
  }

  /** Resolves a budget- & telemetry-wrapped Vercel AI SDK `LanguageModelV4`. */
  resolveSdkModel(
    providerId: string,
    modelId: string,
    opts: { sensitivity?: 'normal' | 'l4' | 'unknown', runId?: string } = {},
  ): LanguageModelV4Like {
    return resolveSdkModelForRouter(this.executionContext, providerId, modelId, opts)
  }

  private computeCostUsd(providerId: string, modelId: string, usage: ChatTurnUsage): number {
    const pricing =
      this.options.modelPricing?.[modelId]
      ?? this.options.modelPricing?.[`${providerId}:${modelId}`]
      ?? this.providers.get(providerId)?.pricing
      ?? this.options.defaultPricing
    if (!pricing) return 0
    const nonCachedIn = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
    const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd
    return (
      (nonCachedIn * pricing.inputPerMillionUsd)
      + (usage.cachedInputTokens * cachedRate)
      + (usage.outputTokens * pricing.outputPerMillionUsd)
    ) / 1_000_000
  }

  generateStructured<T>(req: ModelRequest<T> & { runId?: string }): Promise<T> {
    return generateStructuredWithRouter(this.executionContext, req)
  }

  turn(request: ChatTurnRequest): Promise<ChatTurnResponse> {
    return executeTurnWithRouter(this.executionContext, request)
  }

  streamTurn(request: ChatTurnRequest): AsyncIterable<StreamChunk> {
    return executeStreamTurnWithRouter(this.executionContext, request)
  }
}

export function createModelRouter(options: ModelRouterOptions = {}): ModelRouter {
  return new ModelRouter(options)
}
