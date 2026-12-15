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
import { RouterBudgetPool, RouterBudgetTracker } from './router/budget.ts'
import {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  defaultStateDir,
  isSafeLoopbackOrHttps,
  listLiveGatewayModels,
  loadProvidersStore,
  normalizeBaseUrl,
  pickRoleModel,
  readCatalogModelIds,
  readGatewayPid,
  readGatewayRuntimeKey,
  resolveGatewayBaseUrl,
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
  GatewayBudgetError,
  type GatewayPidInfo,
  type GatewayTelemetry,
  type LanguageModelV4Like,
  LOGICAL_MODEL_ROLES,
  type LogicalRole,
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
} from './router/types.ts'

export {
  GatewayBudgetError,
  RouterBudgetPool,
  listLiveGatewayModels,
  loadProvidersStore,
  LOGICAL_MODEL_ROLES,
  ModelPolicyViolationError,
  pickRoleModel,
  providersStoreSchema,
  readCatalogModelIds,
  readGatewayPid,
  readGatewayRuntimeKey,
  resolveGatewayBaseUrl,
  resolveModelSlug,
  RouterBudgetTracker,
  type BudgetLimits,
  type CustomProviderConfig,
  type GatewayPidInfo,
  type GatewayTelemetry,
  type LanguageModelV4Like,
  type LogicalRole,
  type ModelBudgetSnapshot,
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

/** Multi-provider ModelRouter implementing ChatModelPort & ModelPort. */
export class ModelRouter implements ChatModelPort {
  model: string
  readonly baseUrl: string
  readonly wireApi: 'responses' | 'chat'
  firstParty: boolean
  readonly role: LogicalRole
  readonly structured: ModelPort

  private readonly options: ModelRouterOptions
  private store: ProvidersStoreSnapshot | null
  private readonly catalogIds: string[]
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
    this.catalogIds = readCatalogModelIds(options.aiuAppHomeDir)
    this.transport = options.transport ?? fetch
    this.sleep = options.sleep ?? delay
    this.now = options.now ?? (() => Date.now())
    this.wireApi = options.wireApi ?? 'responses'
    this.baseUrl = resolveGatewayBaseUrl(options)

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
      ? `gateway:${options.stateDir ?? defaultStateDir()}\0${this.baseUrl}`
      : undefined)
    this.budgetTracker = options.budgetTracker
      ?? (scope && options.budgetPool
        ? options.budgetPool.get(scope, budgetOptions)
        : new RouterBudgetTracker(budgetOptions))

    this.model = ''
    this.firstParty = options.firstParty ?? true
    this.activeProviderId = 'aiu-gateway'
    const routerRef = this
    this.structured = {
      model: '',
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        return routerRef.generateStructured(req)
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
    this.providers.set('aiu-gateway', {
      id: 'aiu-gateway', kind: 'aiu-gateway', enabled: true, baseUrl: this.baseUrl, wireApi: this.wireApi,
      httpHeaders: { 'x-openai-actor-authorization': 'aiu' }, models: [...this.catalogIds],
      firstParty: this.options.firstParty ?? true,
    })
    this.providers.set('openai', {
      id: 'openai', kind: 'openai', enabled: true, baseUrl: DEFAULT_OPENAI_BASE_URL, wireApi: 'responses',
      envKey: 'OPENAI_API_KEY', models: [], firstParty: false,
    })
    this.providers.set('anthropic', {
      id: 'anthropic', kind: 'anthropic', enabled: true, baseUrl: DEFAULT_ANTHROPIC_BASE_URL, wireApi: 'chat',
      envKey: 'ANTHROPIC_API_KEY', models: [], firstParty: false,
    })
    const configured = [
      ...(this.store?.customProviders ?? []),
      ...(this.store?.sdkProviders ?? []),
      ...(this.options.customProviders ?? []),
    ]
    for (const cfg of configured) this.registerProvider(cfg)
    const storeActive = this.store?.activeProviderId?.trim().toLowerCase()
    this.activeProviderId = this.options.providerId?.trim().toLowerCase()
      || (storeActive && this.providers.has(storeActive) ? storeActive : 'aiu-gateway')
    const defaultRoute = this.resolveRouteChain(undefined, 'normal')[0]
    this.model = defaultRoute?.model ?? pickRoleModel(this.role, this.store, this.catalogIds, this.options.model, this.options.modelPresets?.())
    this.firstParty = defaultRoute?.firstParty ?? (
      this.options.isFirstPartyModel ? this.options.isFirstPartyModel(this.model) : (this.options.firstParty ?? true)
    )
    ;(this.structured as { model: string }).model = this.model
  }

  reloadProviders() {
    this.store = this.options.providersStore ?? loadProvidersStore(this.options.stateDir)
    this.initProviders()
    return { activeProviderId: this.activeProviderId, model: this.model, firstParty: this.firstParty, providers: this.getProviderStatuses() }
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
    const kind: ProviderDriverKind =
      cfg.kind === 'anthropic' || (cfg.kind === undefined && id === 'anthropic')
        ? 'anthropic'
        : cfg.kind === 'openai' || (cfg.kind === undefined && id === 'openai')
          ? 'openai'
          : cfg.kind === 'aiu-gateway' || (cfg.kind === undefined && id === 'aiu-gateway')
            ? 'aiu-gateway'
            : cfg.kind === 'custom-responses'
              ? 'openai'
              : 'openai-compatible'

    const rawBase = cfg.baseUrl
      ?? (kind === 'anthropic'
        ? DEFAULT_ANTHROPIC_BASE_URL
        : kind === 'openai'
          ? DEFAULT_OPENAI_BASE_URL
          : kind === 'aiu-gateway'
            ? this.baseUrl
            : 'http://127.0.0.1:11434/v1')
    const normalizedBase = normalizeBaseUrl(rawBase)
    if (!isSafeLoopbackOrHttps(normalizedBase, kind !== 'aiu-gateway')) {
      throw new ModelFailure('route')
    }
    const wireApi: 'responses' | 'chat' | 'anthropic' =
      cfg.wireApi
      ?? cfg.wireMode
      ?? (kind === 'anthropic'
        ? 'anthropic'
        : cfg.kind === 'custom-responses' || kind === 'aiu-gateway' || kind === 'openai'
          ? 'responses'
          : 'chat')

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

    const existing = this.providers.get(id)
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
      firstParty: cfg.firstParty ?? (kind === 'aiu-gateway' ? (this.options.firstParty ?? true) : false),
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
      return {
        providerId,
        model: providerId === 'aiu-gateway' ? resolveModelSlug(model, this.catalogIds, this.options.modelPresets?.()) : model,
      }
    }

    const lower = trimmed.toLowerCase()
    for (const p of this.providers.values()) {
      if (p.id === 'aiu-gateway') continue
      if (p.defaultModel?.toLowerCase() === lower || p.models.some(m => m.toLowerCase() === lower)) {
        return { providerId: p.id, model: trimmed }
      }
    }

    if (/^claude-/i.test(trimmed) && this.providers.has('anthropic')) {
      return { providerId: 'anthropic', model: trimmed }
    }

    const baseProvider = this.providers.get(this.activeProviderId)
    const model = this.activeProviderId === 'aiu-gateway'
      ? resolveModelSlug(trimmed, this.catalogIds, this.options.modelPresets?.())
      : trimmed
    return { providerId: baseProvider?.id ?? this.activeProviderId, model }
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
    const resolvedModel = prov.id === 'aiu-gateway'
      ? resolveModelSlug(target.model, this.catalogIds, this.options.modelPresets?.())
      : (target.model || prov.defaultModel || this.model)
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
          const activeProv = this.providers.get(this.activeProviderId)
          const defaultModel = activeProv && activeProv.id !== 'aiu-gateway'
            ? (this.store?.activeModel?.trim() || activeProv.defaultModel || activeProv.models[0] || 'gpt-4o')
            : pickRoleModel(activeRole, this.store, this.catalogIds, undefined, this.options.modelPresets?.())
          targets.push({ providerId: this.activeProviderId, model: defaultModel })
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
