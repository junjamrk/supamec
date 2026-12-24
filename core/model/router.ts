import { setTimeout as delay } from 'node:timers/promises'
import type {
  ChatModelPort,
  ChatTurnRequest,
  ChatTurnResponse,
  ModelPort,
  ModelRequest,
  StreamChunk,
} from '../ports.ts'
import { fetchWithInstallProxy } from '../runtime/programs/install.ts'
import { ModelFailure, ModelPolicyViolationError } from './structured.ts'
import { captureCompatCase } from './compat/cases.ts'
import { hasProviderSecret } from './credentials.ts'
import { budgetSnapshot, type ModelBudgetSnapshot } from './router/budget.ts'
import { usageContextFor } from './router/accounting.ts'
import { providerPricing } from './router/pricing.ts'
import type { UsageContext, UsageLedger } from './usage.ts'
import {
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENROUTER_BASE_URL,
  environmentKeyFor,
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
import { resolveSdkModelForRouter } from './router/sdk-transport.ts'
import {
  budgetLimits,
  type BudgetLimits,
  customProviderConfigSchema,
  type CustomProviderConfig,
  type LanguageModelV4Like,
  LOGICAL_MODEL_ROLES,
  type LogicalRole,
  ModelBudgetError,
  type ModelPresetConfig,
  type ModelPricing,
  type ModelRouterOptions,
  type NormalizedProvider,
  type ProviderDriverKind,
  providerCommandAuthSchema,
  providersStoreSchema,
  type ProvidersStoreSnapshot,
  type ProviderV4Like,
  type ResolvedRouteCandidate,
  type RoleRouteBinding,
  type RoleRouteTarget,
  type ModelTelemetry,
} from './router/types.ts'

export {
  customProviderConfigSchema,
  loadProvidersStore,
  LOGICAL_MODEL_ROLES,
  ModelBudgetError,
  ModelPolicyViolationError,
  pickRoleModel,
  providerCommandAuthSchema,
  providersStoreSchema,
  resolveModelSlug,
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
 * its key (or, for the local server, runs it). A managed provider cannot promote
 * a remote endpoint to first-party by setting a flag in providers.json.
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
  private readonly budgetLimits: BudgetLimits
  private activeProviderId: string

  constructor(options: ModelRouterOptions = {}) {
    this.options = options
    this.role = options.role ?? 'triage'
    this.store = options.providersStore ?? loadProvidersStore(options.stateDir)
    this.transport = options.transport ?? ((input, init) => {
      const targetUrl = input instanceof Request ? input.url : String(input)
      return fetchWithInstallProxy(targetUrl, { proxyUrl: this.store?.proxyUrl }, init)
    })
    this.sleep = options.sleep ?? delay
    this.now = options.now ?? (() => Date.now())

    this.budgetLimits = budgetLimits.parse(options)

    this.model = ''
    this.firstParty = false
    this.activeProviderId = BUILTIN_PROVIDERS[0]!.id
    const routerRef = this
    this.structured = {
      get model() { return routerRef.model },
      async generate<T>(req: ModelRequest<T>): Promise<T> {
        let resolvedModel = routerRef.model
        const out = await routerRef.generateStructured({ ...req, onResolvedModel: m => { resolvedModel = m } })
        const captureDir = routerRef.options.compatCaptureDir
        if (captureDir) {
          try { captureCompatCase(captureDir, req, out, resolvedModel, routerRef.now()) } catch (err) {
            process.stderr.write(`[supamec][model-router] compat capture failed: ${err instanceof Error ? err.message : String(err)}\n`)
          }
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
      requireUsage: () => this.requireUsage(),
      budgetLimits: this.budgetLimits,
      isRouteFirstParty: (providerId, modelId) => this.isRouteFirstParty(providerId, modelId),
      resolveRouteChain: (explicitModel, sensitivity, roleOverride) =>
        this.resolveRouteChain(explicitModel, sensitivity, roleOverride),
      assertFirstPartyGate: (route, sensitivity) => this.assertFirstPartyGate(route, sensitivity),
    }
  }

  private initProviders(): void {
    this.providers.clear()
    for (const builtin of BUILTIN_PROVIDERS) {
      this.providers.set(builtin.id, { ...builtin, models: [] })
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
    const available = [...this.providers.values()]
    return available.find(p => hasProviderSecret(p, this.options))?.id ?? available[0]?.id ?? ''
  }

  reloadProviders() {
    this.store = this.options.stateDir ? loadProvidersStore(this.options.stateDir)
      : this.options.providersStore ?? loadProvidersStore()
    this.sdkProviders.clear()
    this.initProviders()
    return { activeProviderId: this.activeProviderId, model: this.model, firstParty: this.firstParty, providers: this.getProviderStatuses() }
  }

  /** Check the actual role target, including local servers that require an explicit key. */
  needsCredentials(): boolean {
    const route = this.resolveRouteChain()[0]
    if (!route) return true
    if (route.kind === 'sdk') return false
    const active = this.providers.get(route.providerId)
    if (!active) return true
    return (!!active.authCommand || !isLoopbackUrl(active.baseUrl)) && !hasProviderSecret(active, this.options)
  }

  getProviderStatuses(includeNames = false) {
    return [...this.providers.values()].map((p) => ({
      id: p.id, ...(includeNames && p.name && { name: p.name }), kind: p.kind, enabled: p.enabled, baseUrl: p.baseUrl, wireApi: p.wireApi,
      defaultModel: p.defaultModel ?? null, models: [...p.models], firstParty: p.firstParty,
      hasAuth: hasProviderSecret(p, this.options),
    }))
  }

  resolveForRole(role: LogicalRole, sensitivity: 'normal' | 'l4' | 'unknown' = 'normal'): ResolvedRouteCandidate[] {
    return this.resolveRouteChain(undefined, sensitivity, role)
  }

  registerProvider(input: CustomProviderConfig): void {
    const parsed = customProviderConfigSchema.safeParse(input)
    if (!parsed.success) throw new ModelFailure('route')
    const cfg = parsed.data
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
    const normalizedBase = normalizeBaseUrl(cfg.baseUrl ?? existing?.baseUrl ?? defaultBaseUrl(kind), cfg.revision)
    const envKey = environmentKeyFor(id, normalizedBase)
    if (cfg.envKey && cfg.envKey !== envKey) throw new ModelFailure('route')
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

    this.providers.set(id, {
      id,
      name: cfg.name?.trim() || existing?.name,
      kind,
      enabled: true,
      baseUrl: normalizedBase,
      wireApi,
      envKey: cfg.authCommand ? undefined : envKey,
      authCommand: cfg.authCommand,
      agent: cfg.agent,
      grantVersion: cfg.grantVersion ?? cfg.revision,
      quotaFallback: cfg.quotaFallback,
      httpHeaders: cfg.httpHeaders,
      defaultModel: cfg.defaultModel ?? existing?.defaultModel,
      models: models.length > 0 ? models : (existing?.models ?? []),
      firstParty: isLoopbackUrl(normalizedBase) && cfg.firstParty !== false,
      pricing: providerPricing(cfg),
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

  requireUsage(): UsageLedger {
    const usage = this.options.getUsage?.()
    if (!usage) throw new ModelFailure('route')
    return usage
  }

  get routedBudget(): Readonly<BudgetLimits> { return { ...this.budgetLimits } }

  budget(runId = 'default', origin: UsageContext['origin'] = usageContextFor(this, {}).origin): ModelBudgetSnapshot {
    return budgetSnapshot(this.requireUsage(), runId, origin)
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
    const roleBindings = { ...(this.options.roleBindings ?? {}), ...(this.store?.roleBindings ?? {}) }
    const roleOverrides = { ...(this.options.roleOverrides ?? {}), ...(this.store?.roleOverrides ?? {}) }
    const globalFallbacks = [
      ...(this.options.fallbacks ?? []),
      ...(this.store?.fallbacks ?? []),
    ]

    const targets: RoleRouteTarget[] = []
    if (explicitModel?.trim()) {
      targets.push(this.resolveExplicitTarget(explicitModel))
    } else if (this.options.model?.trim() && !roleBindings[activeRole]?.primary) {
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

    // Another provider sees the owner's content only when they paired it with this one.
    const quotaFallbacks: RoleRouteTarget[] = []
    const paired = this.providers.get(targets[0]?.providerId.trim().toLowerCase() ?? '')?.quotaFallback
    const fallback = !this.options.disableAutoFailover && paired ? this.providers.get(paired) : undefined
    if (fallback?.enabled && fallback.grantVersion) {
      const model = fallback.defaultModel?.trim() || fallback.models[0]?.trim()
      const authorized = (!fallback.authCommand && isLoopbackUrl(fallback.baseUrl)) || hasProviderSecret(fallback, this.options)
      if (model && authorized && (sensitivity === 'normal' || this.isRouteFirstParty(fallback.id, model))) {
        quotaFallbacks.push({ providerId: fallback.id, model })
      }
    }

    const deduped: ResolvedRouteCandidate[] = []
    const seen = new Set<string>()
    for (const t of targets) {
      const c = this.toCandidate(t)
      const key = `${c.providerId}\0${c.model}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(c)
    }
    for (const t of quotaFallbacks) {
      const c = { ...this.toCandidate(t), failoverOnlyOnQuota: true as const }
      const key = `${c.providerId}\0${c.model}`
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(c)
    }

    if (deduped.length === 0) throw new ModelFailure('route')
    this.assertFirstPartyGate(deduped[0]!, sensitivity)
    return sensitivity === 'normal' ? deduped : deduped.filter(c => c.firstParty)
  }

  /** Resolves a budget- & telemetry-wrapped Vercel AI SDK `LanguageModelV4`. */
  resolveSdkModel(
    providerId: string,
    modelId: string,
    opts: { sensitivity?: 'normal' | 'l4' | 'unknown', runId?: string } = {},
  ): LanguageModelV4Like {
    return resolveSdkModelForRouter(this.executionContext, providerId, modelId, opts)
  }

  /**
   * The owner's agent answers when one can run. Otherwise the direct HTTP/SSE lane does: real SSE streaming, multi-tool calls,
   * KV prompt-cache hits, `extractJsonText` fence stripping, Retry-After backoff, and failover.
   */
  async generateStructured<T>(
    req: ModelRequest<T> & { runId?: string; onResolvedModel?: (modelId: string) => void },
  ): Promise<T> {
    const answered = await this.options.askAgent?.(req)
    return answered ? answered.value : generateStructuredWithRouter(this.executionContext, req)
  }

  turn(request: ChatTurnRequest & { runId?: string }): Promise<ChatTurnResponse> {
    return executeTurnWithRouter(this.executionContext, request)
  }

  streamTurn(request: ChatTurnRequest & { runId?: string }): AsyncIterable<StreamChunk> {
    return executeStreamTurnWithRouter(this.executionContext, request)
  }
}

export function createModelRouter(options: ModelRouterOptions = {}): ModelRouter {
  return new ModelRouter(options)
}
