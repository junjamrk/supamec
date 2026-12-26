import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { chiefSpecId } from '../harness/chief-spec.ts'
import type { Store } from '../storage/store.ts'
import {
  ConnectionError, connectionView, modelInspection, sourceSelection, type ConnectionState, type ConnectionView,
  type SourceSelection, type createConnectionBody, type replaceConnectionBody, type inspectConnectionBody,
  type testConnectionBody, type usageAssignment, type connectWithKeyBody, type KeyAgent,
} from './connection-types.ts'
import {
  CURATED_DEFAULT_MODELS,
  guessProvider,
  isAvailableChatModel,
  isLocalEndpoint,
  isNonChatModel,
  keyCarriers,
  modelListEndpoints,
  pickRecommendedModel,
} from './provider-catalog.ts'
import type { ProviderAccess } from './provider-access.ts'
import { oneShot } from '../reading/one-shot.ts'
import { installable, installFailure, validateProxyUrl, validateRegistryUrl, type InstallProgramOptions } from '../runtime/programs/install.ts'
import { keyProgram, agentModels, ensureKeyProgram, preferredKeyAgentForWire } from '../runtime/programs/key.ts'
import { piUsesClaudeSubscription } from '../runtime/programs/pi.ts'
import { defaultWarmAcpPool } from '../runtime/warm-acp-pool.ts'
import { providerPricing, resolveModelPricing } from './router/pricing.ts'
import { checkProviderOutput } from './router/provider-output.ts'
import { ModelBudgetError, type BudgetLimits, providersStoreSchema, type CustomProviderConfig, type ProvidersStoreSnapshot } from './router/types.ts'

interface Options {
  stateDir: string
  store: Store
  owner: string
  access: ProviderAccess
  budget?: BudgetLimits
  now: () => number
  reload: () => void
}
type Save = z.infer<typeof createConnectionBody> | z.infer<typeof replaceConnectionBody>
type Update = { id: string; revision: string; clearSecret?: boolean }
type FileState = ProvidersStoreSnapshot

// 自动选择只考虑文本问答，并优先匹配提供方推荐模型而非盲选 models[0]（A7）。
function availableChatModel(model: string) {
  return isAvailableChatModel(model)
}

export interface UnattendedRoutingCandidate {
  readonly priority: number
  readonly tier: 'api_key' | 'antigravity' | 'opted_in_subscription'
  readonly selection: SourceSelection
  readonly reason: string
}

/**
 * A9 unattended routing priority:
 *   1. Saved API-key provider (highest priority — avoids consumer subscription TOS friction)
 *   2. Antigravity (`agy` native ACP, when ready and readable)
 *   3. Explicitly owner opted-in subscription agent (`settings.subscriptions`)
 * Invariant: Claude subscription (`claude-code`) is NEVER routed through Pi.
 */
export function resolveUnattendedRoutingPriority(
  settings: FileState,
  programs?: {
    list(): readonly { id: string; state: string; canRead: boolean }[]
    reader(id: string): unknown
    keyReader?(id: string): unknown
  },
  access?: Pick<ProviderAccess, 'has'>,
): readonly UnattendedRoutingCandidate[] {
  const candidates: UnattendedRoutingCandidate[] = []
  let priority = 1

  for (const p of settings.customProviders) {
    if (!p.revision || p.enabled === false) continue
    const baseUrl = p.baseUrl ?? ''
    if (!baseUrl) continue
    if (access && (p.authCommand || !isLocalEndpoint(baseUrl))) {
      const account = p.authCommand?.args?.[0]
      if (!account || !access.has(p.id, baseUrl, account)) continue
    }
    const service = { wireApi: p.wireApi ?? 'chat', ...(p.agent ? { agent: p.agent } : {}) }
    if (!programs || typeof programs.keyReader !== 'function' || !keyProgram(programs as unknown as import('../runtime/programs.ts').ProgramDirectory, service)) {
      continue
    }
    const model = p.defaultModel?.trim() || pickRecommendedModel(baseUrl, modelIds(p))
    if (!model) continue
    candidates.push({
      priority: priority++,
      tier: 'api_key',
      selection: { kind: 'provider', id: p.id, model },
      reason: 'API key connection takes top priority for unattended background work',
    })
  }

  const programList = programs?.list() ?? []
  const optedIn = [...settings.subscriptions ?? []].sort((a, b) => Number(b === 'antigravity') - Number(a === 'antigravity'))
  for (const subId of optedIn) {
    const prog = programList.find(p => p.id === subId && p.state === 'ready' && p.canRead && programs?.reader(subId))
    if (!prog || (subId === 'pi' && piUsesClaudeSubscription())) continue
    candidates.push({
      priority: priority++,
      tier: subId === 'antigravity' ? 'antigravity' : 'opted_in_subscription',
      selection: { kind: 'program', id: subId, model: '' },
      reason: `Owner explicitly opted in '${subId}' for unattended background work`,
    })
  }

  return candidates
}

function selectChief(settings: FileState, selected: SourceSelection | null) {
  settings.roleBindings ??= {}
  if (selected?.kind === 'provider') {
    settings.roleBindings.chief = { primary: { providerId: selected.id, model: selected.model } }
    settings.activeModel = selected.model
    settings.activeProviderId = selected.id
  } else delete settings.roleBindings.chief
}

function matches(choice: SourceSelection | undefined | null, id: string) {
  return choice?.kind === 'provider' && choice.id === id
}

function detach(settings: FileState, id: string) {
  if (settings.activeProviderId === id) {
    delete settings.activeProviderId
    settings.activeModel = ''
  }
  for (const [role, entry] of Object.entries(settings.roleBindings ?? {})) {
    if (!entry || !settings.roleBindings) continue
    if (entry.primary.providerId === id) delete settings.roleBindings[role]
    else entry.fallbacks = entry.fallbacks?.filter(f => f.providerId !== id)
  }
  for (const [role, entry] of Object.entries(settings.roleOverrides ?? {})) {
    if (settings.roleOverrides && entry?.providerId === id) delete settings.roleOverrides[role]
  }
  settings.fallbacks = settings.fallbacks?.filter(f => f.providerId !== id)
  settings.customProviders = settings.customProviders.map(p => p.quotaFallback === id ? { ...p, quotaFallback: undefined } : p)
  // Another saved key was not chosen for private messages, so it does not take over. With none left, the next one may.
  if (matches(settings.reading, id)) settings.reading = settings.customProviders.length ? null : undefined
  if (matches(settings.shadow, id)) delete settings.shadow
}

function atRevision(settings: FileState, id: string, revision?: string): CustomProviderConfig {
  const p = settings.customProviders.find(row => row.id === id)
  if (!p) throw new ConnectionError('provider_missing', 404)
  if (!revision || p.revision !== revision) throw new ConnectionError('provider_changed', 409)
  return p
}

// 编辑版本每次递增。仅费率发生变化时，在途请求继续使用原费率和授权。
function providerGrant(p: CustomProviderConfig) {
  const { revision, grantVersion, costPerMillionInputTokens, costPerMillionOutputTokens, quotaFallback, ...grant } = p
  return Object.fromEntries(Object.entries(grant).filter(([, value]) => value !== undefined))
}

function modelIds(p: CustomProviderConfig) {
  return [...new Set((p.models ?? []).map(item => typeof item === 'string' ? item : item.id))]
}

// A single Core owns this state. Writes and revision checks are synchronous, including key rotation.
export class ProviderConnections {
  private readonly path: string
  private readonly options: Options
  readonly owner: string

  constructor(options: Options) {
    this.path = join(options.stateDir, 'providers.json')
    this.options = options
    this.owner = options.owner
  }

  private read(): FileState {
    if (!existsSync(this.path)) return providersStoreSchema.parse({})
    try {
      if (!lstatSync(this.path).isFile()) throw new Error()
      return providersStoreSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch {
      // Never overwrite a settings file we cannot parse or echo any part of its contents.
      throw new ConnectionError('provider_file_invalid', 409)
    }
  }

  private commit(next: FileState, changes: { url: string; id: string; secret?: string }[] = [], chief?: SourceSelection | null) {
    const { store, access, reload, now } = this.options
    const reader = (settings: FileState) => {
      const source = settings.reading
      const revision = source?.kind === 'provider' && settings.customProviders.find(p => p.id === source.id)?.revision
      return JSON.stringify([source, revision])
    }
    const previousState = this.read()
    const readerChanged = reader(previousState) !== reader(next)
    const affectedProviderIds = new Set<string>(changes.map(c => c.id))
    const nextById = new Map(next.customProviders.map(p => [p.id, p]))
    const proxyChanged = (previousState.proxyUrl ?? '') !== (next.proxyUrl ?? '')
    for (const prev of previousState.customProviders) {
      const cur = nextById.get(prev.id)
      if (proxyChanged || !cur || cur.revision !== prev.revision || cur.enabled === false || cur.baseUrl !== prev.baseUrl) {
        affectedProviderIds.add(prev.id)
      }
    }
    if (proxyChanged) {
      for (const cur of next.customProviders) affectedProviderIds.add(cur.id)
    }
    const contents = JSON.stringify(providersStoreSchema.parse(next), null, 2) + '\n'
    const pending = this.path + '.' + randomUUID()
    const original = existsSync(this.path) ? readFileSync(this.path) : undefined
    const undo: Array<() => void> = []
    let published = false
    try {
      writeFileSync(pending, contents, { flag: 'wx', mode: 0o600, flush: true })
      for (const { id, url, secret } of changes) {
        const previous = access.get(id, url, access.account(id, url))
        access.change(id, url, secret)
        undo.push(() => access.change(id, url, previous))
      }
      store.harness.runInTransaction(() => {
        if (chief !== undefined) {
          const current = store.harness.getAgentSpec(chiefSpecId(this.owner))
          if (!current || current.owner !== this.owner) throw new ConnectionError('chief_unavailable', 409)
          const selected = chief?.kind === 'provider'
            ? next.customProviders.find(p => p.id === chief.id)
            : undefined
          const programs = store.context.services.programs
          const canRunKeyAcp = Boolean(
            chief?.kind === 'provider'
            && current.maxSensitivity !== 'l4'
            && selected
            && programs?.keyAgentExecutable?.(preferredKeyAgentForWire(selected.wireApi ?? 'chat'), selected.agent),
          )
          const runtimeId = chief
            ? (chief.kind === 'program'
                ? 'acp:' + chief.id
                : (canRunKeyAcp ? 'acp:provider:' : 'provider:') + chief.id)
            : 'internal'
          if (current.maxSensitivity === 'l4' && chief) {
            if (chief.kind === 'program' || !selected?.baseUrl || !isLocalEndpoint(selected.baseUrl)) {
              throw new ConnectionError('sensitive_local_only', 409)
            }
          }
          store.harness.upsertAgentSpec({
            ...current, runtimeId, model: chief?.model ?? '', command: null, args: [], nowMs: now(),
          })
        }
        renameSync(pending, this.path)
        published = true
        reload()
      })
    } catch (error) {
      if (published) {
        if (original) {
          writeFileSync(pending, original, { flag: 'wx', mode: 0o600, flush: true })
          renameSync(pending, this.path)
        } else rmSync(this.path, { force: true })
      }
      for (const rollback of undo.reverse()) rollback()
      if (published) reload()
      if (error instanceof ConnectionError) throw error
      throw new ConnectionError('provider_save_failed', 503)
    } finally { rmSync(pending, { force: true }) }
    store.context.services.programs?.setInstallOptions?.({
      ...(next.proxyUrl ? { proxyUrl: next.proxyUrl } : {}),
      ...(next.npmRegistry ? { registry: next.npmRegistry } : {}),
    })
    for (const pid of affectedProviderIds) {
      void defaultWarmAcpPool.evictRuntime(`acp:provider:${pid}`)
    }
    store.context.services.programAssistants?.syncKeyProviders?.()
    if (readerChanged) store.context.services.resumeReading()
  }

  private view(p: CustomProviderConfig): ConnectionView {
    const baseUrl = p.baseUrl ?? ''
    const keyStored = !!p.authCommand && this.options.access.has(p.id, baseUrl, p.authCommand.args[0])
    return connectionView.parse({
      id: p.id, name: p.name ?? p.id, baseUrl, wireApi: p.wireApi ?? 'chat', decision: p.decision, agent: p.agent,
      models: modelIds(p), defaultModel: p.defaultModel, revision: p.revision, keyStored, local: isLocalEndpoint(baseUrl),
      costPerMillionInputTokens: p.costPerMillionInputTokens, costPerMillionOutputTokens: p.costPerMillionOutputTokens,
      quotaFallback: p.quotaFallback,
    })
  }

  private thinking(): SourceSelection | null {
    const s = this.options.store.harness.getAgentSpec(chiefSpecId(this.owner))
    if (!s || s.owner !== this.owner) return null
    const { runtimeId, model } = s
    if (runtimeId.startsWith('acp:provider:')) {
      const parsed = sourceSelection.safeParse({
        kind: 'provider',
        id: runtimeId.slice('acp:provider:'.length),
        model,
      })
      return parsed.success ? parsed.data : null
    }
    const target = runtimeId === 'internal' ? model : runtimeId
    const colon = target.indexOf(':')
    if (colon <= 0) return null
    const parsed = sourceSelection.safeParse({
      kind: runtimeId.startsWith('acp:') ? 'program' : 'provider',
      id: runtimeId === 'internal' ? target.slice(0, colon) : target.slice(colon + 1),
      model: runtimeId === 'internal' ? model.slice(colon + 1) : model,
    })
    return parsed.success ? parsed.data : null
  }

  state(): ConnectionState {
    const settings = this.read()
    return {
      providers: settings.customProviders.filter(p => p.revision && p.enabled !== false).map(p => this.view(p)),
      thinking: this.thinking(), reading: settings.reading ?? null, shadow: settings.shadow ?? null,
      subscriptions: settings.subscriptions ?? [], readingAnswered: settings.reading !== undefined || !!settings.subscriptions?.length,
    }
  }

  private installOptions(settings?: FileState): InstallProgramOptions {
    const s = settings ?? this.read()
    return {
      ...(s.proxyUrl ? { proxyUrl: s.proxyUrl } : {}),
      ...(s.npmRegistry ? { registry: s.npmRegistry } : {}),
    }
  }

  private isSelectionAvailable(settings: FileState, choice: SourceSelection): boolean {
    const programs = this.options.store.context.services.programs
    if (choice.kind === 'program') {
      return Boolean(programs?.reader(choice.id)) && !(choice.id === 'pi' && piUsesClaudeSubscription(choice.model))
    }
    const p = settings.customProviders.find(row => row.id === choice.id && row.revision && row.enabled !== false)
    if (!p || !p.baseUrl) return false
    if (p.authCommand || !isLocalEndpoint(p.baseUrl)) {
      const account = p.authCommand?.args?.[0]
      if (!account || !this.options.access.has(p.id, p.baseUrl, account)) return false
    }
    const service = { wireApi: p.wireApi ?? 'chat', ...(p.agent ? { agent: p.agent } : {}) }
    if (!programs || typeof programs.keyReader !== 'function' || !keyProgram(programs, service)) return false
    return true
  }

  selection(role: 'reading' | 'shadow' = 'reading'): SourceSelection | undefined {
    const settings = this.read()
    const explicit = settings[role]
    if (explicit) return this.isSelectionAvailable(settings, explicit) ? explicit : undefined
    // Only an owner who never chose a reader gets one picked for them.
    if (role !== 'reading' || explicit === null) return undefined
    const ranked = resolveUnattendedRoutingPriority(
      settings,
      this.options.store.context.services.programs,
      this.options.access,
    )
    return ranked[0]?.selection
  }

  /**
   * Whether work the owner is not waiting for may run on this runtime. A saved key or a local model is theirs to
   * spend; a subscription program needs its own switch.
   */
  allowsUnattended(runtimeId: string): boolean {
    if (!runtimeId.startsWith('acp:') || runtimeId.startsWith('acp:provider:')) return true
    const id = runtimeId.slice('acp:'.length)
    if (!this.options.store.context.services.programs?.list().some(program => program.id === id)) return true
    return this.ownerEnabled(runtimeId)
  }

  /** Whether the owner enabled this connected agent: a saved key by saving it, any other agent by its switch. */
  ownerEnabled(runtimeId: string): boolean {
    return runtimeId.startsWith('acp:provider:')
      || this.read().subscriptions?.includes(runtimeId.slice('acp:'.length)) === true
  }

  private inUse(settings: FileState): Set<string> {
    const ids = new Set<string>()
    if (settings.activeProviderId) ids.add(settings.activeProviderId)
    for (const entry of Object.values(settings.roleBindings ?? {})) {
      if (!entry) continue
      ids.add(entry.primary.providerId)
      for (const fallback of entry.fallbacks ?? []) ids.add(fallback.providerId)
    }
    for (const entry of Object.values(settings.roleOverrides ?? {})) if (entry) ids.add(entry.providerId)
    for (const fallback of settings.fallbacks ?? []) ids.add(fallback.providerId)
    for (const choice of [settings.reading, settings.shadow]) if (choice?.kind === 'provider') ids.add(choice.id)
    return ids
  }

  /** 更新之前保存的连接也要有程序可用。开机时在后台补一次，装不上就等本人试答或下次开机。 */
  async ensurePrograms(): Promise<void> {
    const directory = this.options.store.context.services.programs
    if (!directory) return
    let settings: FileState
    try { settings = this.read() } catch (err) {
      process.stderr.write(`[supamec][connections] ensurePrograms skipped (unreadable settings): ${err instanceof Error ? err.message : String(err)}\n`)
      return
    }
    const ids = this.inUse(settings)
    const netOpts = this.installOptions(settings)
    directory.setInstallOptions?.(netOpts)
    let installed = false
    for (const p of settings.customProviders) {
      if (!p.revision || p.enabled === false || !ids.has(p.id)) continue
      const service = { wireApi: p.wireApi ?? 'chat', ...(p.agent ? { agent: p.agent } : {}) }
      try {
        const missing = !keyProgram(directory, service)
        if (await ensureKeyProgram(directory, service, netOpts) && missing) installed = true
      } catch (err) {
        process.stderr.write(`[supamec][connections] ensureKeyProgram deferred for '${p.id}': ${err instanceof Error ? err.message : String(err)}\n`)
      }
    }
    this.options.store.context.services.programAssistants?.syncKeyProviders?.()
    // 装的这段时间里收到的来信都判断失败挂着了，补齐之后叫阅读接着读这一次。
    // 其中放太久的那些由 core/sessions 的时限规则改成询问，不会自动发出去。
    if (installed) this.options.store.context.services.resumeReading()
  }

  describe(id: string) {
    const provider = this.read().customProviders.find(row => row.id === id && row.enabled !== false && row.revision)
    if (!provider) throw new ConnectionError('provider_missing', 404)
    return { ...this.view(provider), grantVersion: provider.grantVersion ?? provider.revision }
  }

  // Callers resolve the credential immediately before a request. No credential in state() or a cache.
  target(id: string, revision?: string) {
    const settings = this.read()
    const p = settings.customProviders.find(row => row.id === id)
    if (!p?.revision || p.enabled === false) throw new ConnectionError('provider_missing', 404)
    if (revision && revision !== p.revision) throw new ConnectionError('provider_changed', 409)
    const provider = this.view(p)
    const secret = p.authCommand ? this.options.access.require(p.id, provider.baseUrl, p.authCommand.args[0]) : undefined
    return { provider, secret }
  }

  async inspect(input: z.infer<typeof inspectConnectionBody>) {
    const endpoint = guessProvider(input.baseUrl)
    if (!endpoint) throw new ConnectionError('provider_url')
    const wireApi = input.wireApi ?? endpoint.wireApi
    if (input.secret && (input.baseUrl.includes(input.secret) || endpoint.baseUrl.includes(input.secret))) {
      throw new ConnectionError('credential_in_metadata')
    }
    const carriers = keyCarriers([{ baseUrl: endpoint.baseUrl, wireApi }])
    if (input.inferOnly) return modelInspection.parse({ ...endpoint, wireApi, models: [], carriers })
    let secret = input.secret
    if (input.id && !secret) {
      const saved = atRevision(this.read(), input.id, input.revision)
      if (saved.authCommand && saved.baseUrl === endpoint.baseUrl) {
        secret = this.options.access.require(saved.id, endpoint.baseUrl, saved.authCommand.args[0])
      }
    }
    const info = await agentModels(
      this.options.store.context.services.programs,
      endpoint.baseUrl,
      wireApi,
      secret,
      this.installOptions(),
    )
    return modelInspection.parse({ ...endpoint, wireApi, models: info.models, decision: info.decision ?? endpoint.decision, carriers })
  }

  private async listModels(target: Pick<ConnectionView, 'baseUrl' | 'wireApi'>, secret: string, net: InstallProgramOptions) {
    const directory = this.options.store.context.services.programs
    const [first, second] = modelListEndpoints(target)
    try {
      const { models } = await agentModels(directory, first!.baseUrl, first!.wireApi, secret, net)
      if (models.length || !second) return models
    } catch (error) {
      if (!second || !(error instanceof ConnectionError) || error.message !== 'provider_unreachable') throw error
    }
    return (await agentModels(directory, second!.baseUrl, second!.wireApi, secret, net)).models
  }

  async connect(input: z.infer<typeof connectWithKeyBody>) {
    const endpoint = guessProvider(input.baseUrl)
    if (!endpoint) throw new ConnectionError('provider_url')
    const { name, wireApi, secret, agent } = input
    const { baseUrl } = endpoint
    try { checkProviderOutput(secret, [input.baseUrl, baseUrl, name, input.model]) }
    catch { throw new ConnectionError('credential_in_metadata') }
    const snapshot = this.read()
    const before = JSON.stringify([snapshot, this.thinking()])
    const netOpts = this.installOptions(snapshot)
    const directory = this.options.store.context.services.programs
    const route = await ensureKeyProgram(directory, { wireApi, ...(agent ? { agent } : {}) }, netOpts)
    if (!route) throw new ConnectionError('program_unavailable', 409)
    const models = input.model ? [input.model] : await this.listModels({ baseUrl, wireApi }, secret, netOpts)
    // A7: Choose curated recommended default chat model for this provider instead of blind models[0],
    // excluding embedding/audio/moderation models before falling back to mini/small chat models.
    const recommended = input.model
      ? (models.find(availableChatModel) ?? models.find(m => !isNonChatModel(m)))
      : (pickRecommendedModel(baseUrl, models) ?? models.find(availableChatModel) ?? models.find(m => !isNonChatModel(m)))
    const model = recommended && !isNonChatModel(recommended)
      ? recommended
      : (models.find(availableChatModel) ?? models.find(m => !isNonChatModel(m)))
    if (!model) throw new ConnectionError('model_unavailable', 409)
    const id = 'p-' + randomUUID()
    const target = { id, name, baseUrl, models, defaultModel:model, wireApi, agent:route.program,
      keyStored:false, revision:randomUUID(), local:isLocalEndpoint(baseUrl) }
    await this.probe(target, model, secret)
    // 试答期间如果本人另选了连接，不能覆盖后来的选择。
    if (before !== JSON.stringify([this.read(), this.thinking()])) throw new ConnectionError('provider_changed', 409)
    const provider = this.save({ name, baseUrl, wireApi, secret, models, defaultModel:model }, undefined,
      { id, agent: route.program, model })
    return { agent:route.program, provider }
  }

  save(input: Save, update?: Update, activate?: { id:string; agent:KeyAgent; model:string }): ConnectionView {
    const settings = this.read()
    const previous = update && atRevision(settings, update.id, update.revision)
    const endpoint = guessProvider(input.baseUrl)
    if (!endpoint) throw new ConnectionError('provider_url')
    const { baseUrl } = endpoint
    const id = previous?.id ?? activate?.id ?? 'p-' + randomUUID()
    const changed = previous && previous.baseUrl !== baseUrl
    const models = [...new Set([...(input.defaultModel ? [input.defaultModel] : []), ...input.models])]
    if (!models.length) throw new ConnectionError('model_required')
    if (input.quotaFallback && (input.quotaFallback === id || !settings.customProviders.some(row => row.id === input.quotaFallback && row.revision))) {
      throw new ConnectionError('provider_missing', 409)
    }
    if (update?.clearSecret && input.secret) throw new ConnectionError('credential_conflict')
    const keep = !changed && !update?.clearSecret && previous?.authCommand
    const curatedDefault = input.defaultModel ?? pickRecommendedModel(baseUrl, models)
    const provider: CustomProviderConfig = {
      id, revision: randomUUID(), name: input.name, baseUrl, models, defaultModel: curatedDefault,
      agent: activate?.agent ?? (!changed && previous?.wireApi === input.wireApi ? previous.agent : undefined),
      kind: input.wireApi === 'anthropic' ? 'anthropic' : 'openai-compatible', wireApi: input.wireApi,
      decision: input.decision ?? endpoint.decision, enabled: true, firstParty: isLocalEndpoint(baseUrl),
      costPerMillionInputTokens: input.costPerMillionInputTokens, costPerMillionOutputTokens: input.costPerMillionOutputTokens,
      quotaFallback: input.quotaFallback,
      ...(keep || input.secret ? { authCommand: {
        command: 'supamec-provider-key', args: [this.options.access.account(id, baseUrl)],
      } } : {}),
    }
    if (previous && !input.secret && !update?.clearSecret && isDeepStrictEqual(providerGrant(previous), providerGrant(provider))) {
      provider.grantVersion = previous.grantVersion ?? previous.revision
    }
    const oldSecret = previous?.authCommand && previous.baseUrl
      ? this.options.access.require(id, previous.baseUrl, previous.authCommand.args[0]) : undefined
    if ([oldSecret, input.secret].some(value => value && JSON.stringify(provider).includes(value))) {
      throw new ConnectionError('credential_in_metadata')
    }
    const changes: { url: string; id: string; secret?: string }[] = []
    if (input.secret) changes.push({ url: baseUrl, id, secret: input.secret })
    if (previous?.authCommand && previous.baseUrl && (changed || update?.clearSecret)) {
      changes.push({ url: previous.baseUrl, id })
    }
    let chief: SourceSelection | null | undefined
    if (previous) {
      settings.customProviders = settings.customProviders.map(row => row.id === id ? provider : row)
      const role = this.thinking()
      if (changed) {
        // Changing the destination revokes ordinary-conversation trust as well as its credential.
        detach(settings, id)
        if (matches(role, id)) chief = null
      } else {
        for (const target of [role, settings.reading, settings.shadow]) {
          if (target && matches(target, id) && !models.includes(target.model)) throw new ConnectionError('model_in_use', 409)
        }
      }
    } else settings.customProviders.push(provider)
    if (activate) {
      chief = { kind:'provider', id, model:activate.model }
      selectChief(settings, chief)
      // A7/A8: Auto-bind `reading` alongside `thinking` on connect() whenever `reading` is unset,
      // so newly connected API-key users immediately get background reading without a second step.
      if (settings.reading === undefined) {
        settings.reading = { kind: 'provider', id, model: activate.model }
      }
    }
    this.commit(settings, changes, chief)
    return this.view(provider)
  }

  remove(id: string, revision: string) {
    const settings = this.read()
    const p = atRevision(settings, id, revision)
    settings.customProviders = settings.customProviders.filter(row => row.id !== id)
    detach(settings, id)
    this.commit(settings, p.authCommand && p.baseUrl ? [{ url: p.baseUrl, id }] : [], matches(this.thinking(), id) ? null : undefined)
  }

  /** An agent the owner picked may still be missing the package that connects it. Finish that before binding it. */
  async prepareProgram({ purpose, selected }: z.infer<typeof usageAssignment>): Promise<void> {
    const directory = this.options.store.context.services.programs
    if (purpose !== 'thinking' || selected?.kind !== 'program' || !directory) return
    const id = installable.safeParse(selected.id).data
    const state = directory.list().find(row => row.id === selected.id)?.state
    if (!id || state !== 'adapter_missing' && !directory.installing(id)) return
    try { await directory.install(id, this.installOptions()) } catch (error) { throw new ConnectionError(installFailure(error), 409) }
  }

  assign(input: z.infer<typeof usageAssignment>) {
    const settings = this.read()
    const { purpose, selected } = input
    if (selected?.kind === 'program') {
      if (selected.model.startsWith('-')) throw new ConnectionError('model_unavailable')
      // A9 invariant: never route a Claude subscription through Pi.
      if (selected.id === 'pi' && (/^claude(?:[-/:]|$)/iu.test(selected.model) || piUsesClaudeSubscription(selected.model))) {
        throw new ConnectionError('claude_subscription_pi_forbidden', 409)
      }
      const directory = this.options.store.context.services.programs
      const program = directory?.list().find(row => row.id === selected.id)
      if (!program || (purpose === 'thinking' ? !['ready', 'unknown'].includes(program.state) : !directory?.reader(selected.id))) {
        throw new ConnectionError('program_unavailable', 409)
      }
      if (purpose === 'thinking' && program.canChief === false) throw new ConnectionError('program_cannot_chief', 409)
      if (purpose !== 'thinking' && !settings.subscriptions?.includes(selected.id)) {
        if (!input.subscriptionAcknowledged) throw new ConnectionError('subscription_notice', 409)
        settings.subscriptions = [...(settings.subscriptions ?? []), selected.id]
      }
    } else if (selected) {
      const row = settings.customProviders.find(p => p.id === selected.id && p.enabled !== false && p.revision)
      if (!row || !modelIds(row).includes(selected.model)) throw new ConnectionError('model_unavailable', 409)
    }
    if (purpose === 'thinking') {
      selectChief(settings, selected)
      this.commit(settings, [], selected)
    } else {
      if (purpose === 'reading') settings.reading = selected
      else settings.shadow = selected ?? undefined
      if (settings.reading && settings.shadow && JSON.stringify(settings.reading) === JSON.stringify(settings.shadow)) {
        if (purpose === 'shadow') throw new ConnectionError('same_source')
        delete settings.shadow
      }
      this.commit(settings)
    }
  }

  /** Explicitly enable or revoke per-Agent unattended subscription opt-in (A9). */
  setSubscriptionOptIn(programId: string, enabled: boolean, acknowledged?: boolean): ConnectionState {
    const clean = programId.trim().toLowerCase()
    if (!clean) throw new ConnectionError('connection_invalid')
    if (enabled && !acknowledged) throw new ConnectionError('subscription_notice', 409)
    const settings = this.read()
    const current = new Set(settings.subscriptions ?? [])
    if (enabled) current.add(clean)
    else {
      current.delete(clean)
      if (settings.reading?.kind === 'program' && settings.reading.id === clean) settings.reading = null
      if (settings.shadow?.kind === 'program' && settings.shadow.id === clean) delete settings.shadow
    }
    settings.subscriptions = [...current]
    this.commit(settings)
    return this.state()
  }

  /** Returns the A9 unattended routing priority (`API key > Antigravity > opted-in subscription`) and network mirror/proxy settings. */
  routingSummary() {
    const settings = this.read()
    const programs = this.options.store.context.services.programs
    return {
      priority: resolveUnattendedRoutingPriority(settings, programs, this.options.access),
      curatedDefaults: CURATED_DEFAULT_MODELS,
      network: {
        proxyUrl: settings.proxyUrl ?? null,
        npmRegistry: settings.npmRegistry ?? null,
      },
      subscriptions: settings.subscriptions ?? [],
    }
  }

  /** Persists validated mirror & proxy settings used by installs and provider connections (A7). */
  setNetworkConfig(input: { proxyUrl?: string | null; npmRegistry?: string | null }) {
    const settings = this.read()
    if (input.proxyUrl !== undefined) {
      if (input.proxyUrl === null || input.proxyUrl === '') {
        delete settings.proxyUrl
      } else {
        const valid = validateProxyUrl(input.proxyUrl)
        if (!valid) throw new ConnectionError('connection_invalid')
        settings.proxyUrl = valid
      }
    }
    if (input.npmRegistry !== undefined) {
      if (input.npmRegistry === null || input.npmRegistry === '') {
        delete settings.npmRegistry
      } else {
        const valid = validateRegistryUrl(input.npmRegistry)
        if (!valid) throw new ConnectionError('connection_invalid')
        settings.npmRegistry = valid
      }
    }
    this.commit(settings)
    return this.routingSummary().network
  }

  private async probe(provider: ConnectionView, model: string, secret?: string) {
    const { usage: ledger, programs } = this.options.store.context.services
    if (!ledger || !provider.models.includes(model)) throw new ConnectionError('model_unavailable', 409)
    // 试答是本人在等结果的时刻，缺的程序就在这里补齐，不必让他回去重列模型。
    const route = await ensureKeyProgram(programs, provider, this.installOptions())
    if (!route) throw new ConnectionError('program_unavailable', 409)
    const budget = this.options.budget && { limits: this.options.budget, runId: 'provider_test' }
    const pricing = resolveModelPricing(model, providerPricing(provider))
    try {
      await oneShot({
        ...route, key: { ...provider, secret, budget, pricing }, model, ledger,
        context: { origin: 'owner', purpose: 'provider_test' }, signal: AbortSignal.timeout(30_000), outputBound: 32,
        prompt: 'OK', instruction: '只回复 OK，不调用工具。', decode: value => z.string().trim().regex(/^OK[.!。]?$/iu).parse(value),
      })
    } catch (error) {
      if (error instanceof ModelBudgetError) throw new ConnectionError('limit', 429)
      throw error
    }
  }

  async test(input: z.infer<typeof testConnectionBody>) {
    const { provider, secret } = this.target(input.id, input.revision)
    await this.probe(provider, input.model, secret)
    atRevision(this.read(), input.id, input.revision)
    const reader = this.selection('reading')
    if (reader?.kind === 'provider' && reader.id === input.id && reader.model === input.model) {
      this.options.store.context.services.resumeReading()
    }
  }
}
