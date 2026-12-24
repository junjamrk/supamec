import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { chiefSpecId, PROGRAM_ASSISTANT_READONLY_TOOLS } from '../harness/chief-spec.ts'
import type { AgentSpec } from '../harness/schema.ts'
import { specDefinition } from '../harness/store/spec-revisions.ts'
import type { Store } from '../storage/store.ts'
import { AcpRuntimeAdapter } from './acp-adapter.ts'
import type { AcpAgentConfig } from './acp-adapter/types.ts'
import { KeyInjectedAgentAdapter } from './key-agent-adapter.ts'
import { preferredKeyAgentForWire } from './programs/key.ts'
import { defaultWarmAcpPool } from './warm-acp-pool.ts'
import {
  RuntimeSandboxError,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeRegistry,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
} from './adapter.ts'
import type { ProgramStatus } from './programs.ts'

type Options = { store: Store; owner: string; runtime: RuntimeRegistry; now: () => number }
type ProgramView = ProgramStatus & { specId?: string; hidden: boolean; edited: boolean }
const linkSchema = z.object({
  program_id: z.string(),
  spec_id: z.string(),
  original_hash: z.string(),
  hidden: z.number(),
  last_enabled: z.number(),
})
type Link = z.infer<typeof linkSchema>

function fingerprint(spec: AgentSpec): string {
  return createHash('sha256').update(specDefinition({ ...spec, enabled: true })).digest('hex')
}

// A refresh changes how future sessions start. Existing sessions continue through
// the exact adapter that opened them, including while initialize is in flight.
class ProgramRuntime implements RuntimeAdapter {
  readonly id: string
  private readonly registry: RuntimeRegistry
  private readonly active = new Map<string, AcpRuntimeAdapter>()
  private current?: AcpRuntimeAdapter
  private readonly features: ReturnType<AcpRuntimeAdapter['capabilities']>

  constructor(registry: RuntimeRegistry, adapter: AcpRuntimeAdapter) {
    this.id = adapter.id
    this.registry = registry
    this.current = adapter
    this.features = adapter.capabilities()
  }

  configure(adapter?: AcpRuntimeAdapter): void {
    this.current = adapter
    if (!adapter && !this.active.size && this.registry.get(this.id) === this) this.registry.unregister(this.id)
  }

  capabilities() { return this.features }

  async probe(input?: RuntimeProbeInput): Promise<RuntimeProbeResult> {
    const result = await this.current?.probe(input)
    if (!result?.available) {
      return { available: false, missingDependencies: [this.id], canaryPassed: false, supportedTiers: [] }
    }
    return { ...result, canaryDetail: this.id }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    const adapter = this.current
    if (!adapter) throw new RuntimeSandboxError('missing_dependency', { runtimeId: this.id, tier: input.sandboxTier })
    if (this.active.has(input.sessionId)) throw new Error('ACP session already running')
    this.active.set(input.sessionId, adapter)
    try {
      return await adapter.start(input)
    } catch (error) {
      this.release(input.sessionId)
      // The native error may include the resolved executable path or CLI stderr.
      if (error instanceof RuntimeSandboxError) {
        throw new RuntimeSandboxError(error.code, { runtimeId: this.id, tier: input.sandboxTier })
      }
      throw new Error(`Could not start ${this.id}`)
    }
  }

  private release(sessionId: string): void {
    this.active.delete(sessionId)
    if (!this.current) this.configure()
  }

  private session(handle: RuntimeSessionHandle): AcpRuntimeAdapter {
    const adapter = this.active.get(handle.sessionId)
    if (!adapter) throw new Error('ACP session is no longer active')
    return adapter
  }

  async *events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent> {
    for await (const event of this.session(handle).events(handle)) {
      yield event.type === 'error' ? { ...event, message: `ACP session error in ${this.id}` } : event
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput) {
    const adapter = this.session(handle)
    try {
      await adapter.steer(handle, input)
    } catch (error) {
      if (!adapter.hasSession(handle.sessionId)) this.release(handle.sessionId)
      throw error
    }
  }

  isSessionWarm(sessionId: string): boolean {
    return this.active.get(sessionId)?.isSessionWarm(sessionId) === true
  }

  parkWarm(handle: RuntimeSessionHandle): boolean {
    return this.active.get(handle.sessionId)?.parkWarm(handle) === true
  }

  async continueTurn(
    handle: RuntimeSessionHandle,
    input: Parameters<AcpRuntimeAdapter['continueTurn']>[1],
  ): Promise<void> {
    const adapter = this.session(handle)
    try {
      await adapter.continueTurn(handle, input)
    } catch (error) {
      if (!adapter.hasSession(handle.sessionId)) {
        await adapter.dispose(handle).catch(err => {
          process.stderr.write(`[supamec][program-runtime] dispose after failed continueTurn: ${err instanceof Error ? err.message : String(err)}\n`)
        })
        this.release(handle.sessionId)
      }
      throw error
    }
  }

  async cancelTurnKeepingWarm(handle: RuntimeSessionHandle, reason?: string): Promise<boolean> {
    return (await this.active.get(handle.sessionId)?.cancelTurnKeepingWarm(handle, reason)) === true
  }

  async switchModel(handle: RuntimeSessionHandle, model: string) {
    return this.session(handle).switchModel(handle, model)
  }

  async abort(handle: RuntimeSessionHandle, reason?: string) {
    await this.active.get(handle.sessionId)?.abort(handle, reason)
  }

  async dispose(handle: RuntimeSessionHandle) {
    const adapter = this.active.get(handle.sessionId)
    if (!adapter) return
    try {
      await adapter.dispose(handle)
    } finally {
      this.release(handle.sessionId)
    }
  }
}

export class ProgramAssistants {
  private readonly options: Options
  private statuses: readonly ProgramStatus[] = []
  private available = new Set<string>()

  constructor(options: Options) { this.options = options }

  reconcile(statuses: readonly ProgramStatus[], agents: readonly AcpAgentConfig[]): void {
    const { runtime, store } = this.options
    const byId = new Map(agents.map(agent => [agent.id, agent]))
    const available = new Set<string>()
    for (const status of statuses) {
      if (status.state !== 'ready' && status.state !== 'unknown') continue
      const id = `acp:${status.id}`
      const agent = byId.get(id)
      if (!agent || !isAbsolute(agent.command)) continue
      const existing = runtime.get(id)
      // An owner-defined launch command takes precedence and is never adopted.
      if (existing && !(existing instanceof ProgramRuntime)) continue
      const adapter = new AcpRuntimeAdapter({ ...agent, getUsage: () => store.context.services.usage })
      if (existing) existing.configure(adapter)
      else runtime.register(new ProgramRuntime(runtime, adapter))
      available.add(status.id)
    }
    for (const adapter of runtime.list()) {
      if (adapter instanceof ProgramRuntime && !available.has(adapter.id.slice('acp:'.length))) adapter.configure()
    }

    store.harness.runInTransaction(() => {
      const links = this.links()
      for (const status of statuses) {
        if (status.state === 'ready' && available.has(status.id) && !links.has(status.id)) this.seed(status)
      }
      for (const link of links.values()) this.sync(link, available.has(link.program_id))
    })
    this.statuses = statuses
    this.available = available
    this.syncKeyProviders()
  }

  /**
   * Registers/refreshes `acp:provider:<id>` Mode (a) `KeyInjectedAgentAdapter` instances in
   * `RuntimeRegistry` for all enabled API-key connections so Chief and worktree helpers
   * route cleanly through ACP dispatch with JIT Keychain injection (A5).
   */
  syncKeyProviders(): void {
    const { runtime, store, owner, now } = this.options
    const connections = store.context.services.connections
    const programs = store.context.services.programs
    if (!connections || !programs) return
    let providerIds = new Set<string>()
    try {
      const providers = connections.state().providers
      providerIds = new Set(providers.map(p => `acp:provider:${p.id}`))
      for (const p of providers) {
        const adapterId = `acp:provider:${p.id}`
        const existing = runtime.get(adapterId)
        if (existing && !(existing instanceof KeyInjectedAgentAdapter)) continue
        if (!existing) {
          runtime.register(new KeyInjectedAgentAdapter({
            id: adapterId,
            resolveTarget: () => connections.target(p.id),
            resolveExecutable: (preferred, pinned) => programs.keyAgentExecutable(preferred, pinned),
            getInstallOptions: () => programs.getInstallOptions(),
            getUsage: () => store.context.services.usage,
          }))
        }
      }
      // Major #9 & Blocker #5 (#90): Upgrade Chief from legacy `provider:<id>` to `acp:provider:<id>`
      // once ACP binary is ready, EXCEPT when `maxSensitivity === 'l4'` (dispatch.ts treats `acp:*` as
      // non-firstParty, so local L4 Chief stays on `provider:<local>` until dispatch.ts supports local ACP).
      const chiefSpec = store.harness.getAgentSpec(chiefSpecId(owner))
      if (chiefSpec && chiefSpec.owner === owner && chiefSpec.maxSensitivity !== 'l4' && chiefSpec.runtimeId.startsWith('provider:')) {
        const pid = chiefSpec.runtimeId.slice('provider:'.length)
        const target = providers.find(p => p.id === pid)
        if (target && programs.keyAgentExecutable(preferredKeyAgentForWire(target.wireApi), target.agent)) {
          store.harness.upsertAgentSpec({
            ...chiefSpec,
            runtimeId: `acp:provider:${pid}`,
            nowMs: now(),
          })
        }
      }
    } catch (err) {
      process.stderr.write(
        `[supamec][program-assistants] syncKeyProviders skipped: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return
    }
    for (const adapter of runtime.list()) {
      if (adapter instanceof KeyInjectedAgentAdapter && !providerIds.has(adapter.id)) {
        runtime.unregister(adapter.id)
        void defaultWarmAcpPool.evictRuntime(adapter.id)
      }
    }
  }

  visibility(id: string, hidden: boolean): boolean {
    return this.options.store.harness.runInTransaction(() => {
      const link = this.links().get(id)
      return !!link && this.sync(link, this.available.has(id), hidden)
    })
  }

  view(): ProgramView[] {
    const links = this.links()
    return this.statuses.map(scanned => {
      const status = { ...scanned, ...this.options.store.context.services.programs?.progress(scanned.id) }
      const link = links.get(status.id)
      const spec = link && this.options.store.harness.getAgentSpec(link.spec_id)
      if (!link || !spec) return { ...status, hidden: !!link, edited: false }
      return { ...status, specId: spec.specId, hidden: spec.enabled === false, edited: fingerprint(spec) !== link.original_hash }
    })
  }

  private links(): Map<string, Link> {
    const { store, owner } = this.options
    const rows = store.rawDb.prepare('SELECT * FROM program_assistants WHERE owner=?').all(owner)
    return new Map(rows.map(row => {
      const link = linkSchema.parse(row)
      return [link.program_id, link]
    }))
  }

  private seed(status: ProgramStatus): void {
    const { store, owner, now } = this.options
    const prefix = `program-${status.id}-${createHash('sha256').update(owner).digest('hex').slice(0, 12)}`
    let specId = prefix
    let suffix = 1
    while (store.harness.getAgentSpec(specId, { includeDeleted: true })) specId = `${prefix}-${suffix++}`
    const spec = store.harness.upsertAgentSpec({
      owner, specId, name: status.label, role: 'assistant', runtimeId: `acp:${status.id}`,
      description: `Local ${status.label} assistant via ACP with read-only Desk and KB access.`,
      avatar: status.id === 'claude-code' ? 'claude' : status.id,
      sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
      memoryScope: 'work', autonomy: 'observe',
      tools: [...PROGRAM_ASSISTANT_READONLY_TOOLS], toolsDeny: [], nowMs: now(),
    })
    store.rawDb.prepare('INSERT INTO program_assistants(owner, program_id, spec_id, original_hash) VALUES(?,?,?,?)')
      .run(owner, status.id, specId, fingerprint(spec))
  }

  private sync(link: Link, available: boolean, requestedHidden?: boolean): boolean {
    const { store, owner, now } = this.options
    const spec = store.harness.getAgentSpec(link.spec_id)
    if (!spec || spec.owner !== owner) return false
    const enabled = spec.enabled !== false
    // Changes through ordinary assistant settings are explicit owner preferences.
    const hidden = requestedHidden ?? (enabled !== Boolean(link.last_enabled) ? !enabled : Boolean(link.hidden))
    const next = !hidden && (available || fingerprint(spec) !== link.original_hash)
    if (enabled !== next) store.harness.upsertAgentSpec({ ...spec, enabled: next, nowMs: now() })
    if (Number(next) !== link.last_enabled || Number(hidden) !== link.hidden) {
      store.rawDb.prepare('UPDATE program_assistants SET hidden=?, last_enabled=? WHERE owner=? AND program_id=?')
        .run(Number(hidden), Number(next), owner, link.program_id)
    }
    return true
  }
}
