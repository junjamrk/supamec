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
import { guessProvider, isLocalEndpoint } from './provider-catalog.ts'
import type { ProviderAccess } from './provider-access.ts'
import { oneShot } from '../reading/one-shot.ts'
import { keyProgram, agentModels, ensureKeyProgram } from '../runtime/programs/key.ts'
import { providerPricing } from './router/pricing.ts'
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

// 自动选择只考虑文本问答。目录顺序由提供方决定，禁止误选嵌入、语音和极小档。
function availableChatModel(model: string) {
  return !/(embed|rerank|moderation|whisper|transcri|image|vision-only|tts|audio|realtime|dall-e|video|(^|[-_/.:])(nano|mini|tiny|small|[0-7]b)([-_/.:]|$))/iu.test(model)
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
  if (matches(settings.reading, id)) delete settings.reading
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
  const { revision, grantVersion, costPerMillionInputTokens, costPerMillionOutputTokens, ...grant } = p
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
    const readerChanged = reader(this.read()) !== reader(next)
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
          const runtimeId = chief ? (chief.kind === 'program' ? 'acp:' : 'provider:') + chief.id : 'internal'
          if (current.maxSensitivity === 'l4' && chief) {
            const selected = next.customProviders.find(p => p.id === chief.id)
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
    if (readerChanged) store.context.services.resumeReading()
  }

  private view(p: CustomProviderConfig): ConnectionView {
    const baseUrl = p.baseUrl ?? ''
    const keyStored = !!p.authCommand && this.options.access.has(p.id, baseUrl, p.authCommand.args[0])
    return connectionView.parse({
      id: p.id, name: p.name ?? p.id, baseUrl, wireApi: p.wireApi ?? 'chat', decision: p.decision, agent: p.agent,
      models: modelIds(p), defaultModel: p.defaultModel, revision: p.revision, keyStored, local: isLocalEndpoint(baseUrl),
      costPerMillionInputTokens: p.costPerMillionInputTokens, costPerMillionOutputTokens: p.costPerMillionOutputTokens,
    })
  }

  private thinking(): SourceSelection | null {
    const s = this.options.store.harness.getAgentSpec(chiefSpecId(this.owner))
    if (!s || s.owner !== this.owner) return null
    const { runtimeId, model } = s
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
      subscriptions: settings.subscriptions ?? [],
    }
  }

  selection(role: 'reading' | 'shadow' = 'reading'): SourceSelection | undefined {
    return this.read()[role]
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
    try { settings = this.read() } catch { return }
    const ids = this.inUse(settings)
    let installed = false
    for (const p of settings.customProviders) {
      if (!p.revision || p.enabled === false || !ids.has(p.id)) continue
      const service = { wireApi: p.wireApi ?? 'chat', ...(p.agent ? { agent: p.agent } : {}) }
      try {
        const missing = !keyProgram(directory, service)
        if (await ensureKeyProgram(directory, service) && missing) installed = true
      } catch { /* 本人点试答时还会再试一次，这里不反复重装 */ }
    }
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
    if (input.inferOnly) return modelInspection.parse({ ...endpoint, wireApi, models: [] })
    let secret = input.secret
    if (input.id && !secret) {
      const saved = atRevision(this.read(), input.id, input.revision)
      if (saved.authCommand && saved.baseUrl === endpoint.baseUrl) {
        secret = this.options.access.require(saved.id, endpoint.baseUrl, saved.authCommand.args[0])
      }
    }
    const info = await agentModels(this.options.store.context.services.programs, endpoint.baseUrl, wireApi, secret)
    return modelInspection.parse({ ...endpoint, wireApi, models: info.models, decision: info.decision ?? endpoint.decision })
  }

  async connect(input: z.infer<typeof connectWithKeyBody>) {
    const endpoint = guessProvider(input.baseUrl)
    if (!endpoint) throw new ConnectionError('provider_url')
    const { name, wireApi, secret } = input
    const { baseUrl } = endpoint
    try { checkProviderOutput(secret, [input.baseUrl, baseUrl, name, input.model]) }
    catch { throw new ConnectionError('credential_in_metadata') }
    const before = JSON.stringify([this.read(), this.thinking()])
    const directory = this.options.store.context.services.programs
    const route = await ensureKeyProgram(directory, { wireApi })
    if (!route) throw new ConnectionError('program_unavailable', 409)
    const models = input.model ? [input.model] : (await agentModels(directory, baseUrl, wireApi, secret)).models
    const model = models.find(availableChatModel)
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
    if (update?.clearSecret && input.secret) throw new ConnectionError('credential_conflict')
    const keep = !changed && !update?.clearSecret && previous?.authCommand
    const provider: CustomProviderConfig = {
      id, revision: randomUUID(), name: input.name, baseUrl, models, defaultModel: input.defaultModel ?? models[0],
      agent: activate?.agent ?? (!changed && previous?.wireApi === input.wireApi ? previous.agent : undefined),
      kind: input.wireApi === 'anthropic' ? 'anthropic' : 'openai-compatible', wireApi: input.wireApi,
      decision: input.decision ?? endpoint.decision, enabled: true, firstParty: isLocalEndpoint(baseUrl),
      costPerMillionInputTokens: input.costPerMillionInputTokens, costPerMillionOutputTokens: input.costPerMillionOutputTokens,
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

  assign(input: z.infer<typeof usageAssignment>) {
    const settings = this.read()
    const { purpose, selected } = input
    if (selected?.kind === 'program') {
      if (selected.model.startsWith('-')) throw new ConnectionError('model_unavailable')
      const directory = this.options.store.context.services.programs
      const program = directory?.list().find(row => row.id === selected.id)
      if (!program || (purpose === 'thinking' ? !['ready', 'unknown'].includes(program.state) : !directory?.reader(selected.id))) {
        throw new ConnectionError('program_unavailable', 409)
      }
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
      settings[purpose] = selected ?? undefined
      if (settings.reading && settings.shadow && JSON.stringify(settings.reading) === JSON.stringify(settings.shadow)) {
        if (purpose === 'shadow') throw new ConnectionError('same_source')
        delete settings.shadow
      }
      this.commit(settings)
    }
  }

  private async probe(provider: ConnectionView, model: string, secret?: string) {
    const { usage: ledger, programs } = this.options.store.context.services
    if (!ledger || !provider.models.includes(model)) throw new ConnectionError('model_unavailable', 409)
    // 试答是本人在等结果的时刻，缺的程序就在这里补齐，不必让他回去重列模型。
    const route = await ensureKeyProgram(programs, provider)
    if (!route) throw new ConnectionError('program_unavailable', 409)
    const budget = this.options.budget && { limits: this.options.budget, runId: 'provider_test' }
    try {
      await oneShot({
        ...route, key: { ...provider, secret, budget, pricing: providerPricing(provider) }, model, ledger,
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
