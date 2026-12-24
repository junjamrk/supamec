import { statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ScenarioLoaderOptions, HookRegistration, ScenarioManifest, ScenarioPack } from '../core/sdk/index.ts'
import type { PluginHostGrant, ScenarioPermission } from '../core/sdk/plugin-host.ts'
import { isSemverCompatible, SCENARIO_ENGINE_VERSION } from './scenario-loader-security.ts'

type DirectoryAppLoaderPort = NonNullable<ScenarioLoaderOptions['directoryAppRuntime']>

type WorkerScenario = Extract<ScenarioManifest, { trust: 'trusted-worker' }>
type WorkerHook = NonNullable<WorkerScenario['worker']['hooks']>[number]
type BusHook = NonNullable<ScenarioPack['hooks']>[number]
type Handler<E extends BusHook['event']> = Extract<HookRegistration<E>, { kind: 'in_process' }>['handler']
type Handlers = {
  beforeToolCall?: Handler<'beforeToolCall'>
  afterToolCall?: Handler<'afterToolCall'>
  onEventIngested?: Handler<'onEventIngested'>
  onSessionCompleted?: Handler<'onSessionEnd'>
  beforeDraftSubmit?: Handler<'beforeOutboundSubmit'>
}

export interface ScenarioWorkerApi {
  readonly manifest: WorkerScenario
  registerHook(hook: BusHook): void
  registerHooks(handlers: Handlers): void
  registerPack(pack: ScenarioPack): void
}

function requirePermission(manifest: WorkerScenario, scope: ScenarioPermission) {
  if (!manifest.worker.permissions.includes(scope)) {
    throw new Error(`Scenario '${manifest.id}' lacks required declared permission '${scope}'`)
  }
}

function checkHook(manifest: WorkerScenario, event: BusHook['event'] | WorkerHook) {
  if (event.startsWith('before')) requirePermission(manifest, 'hooks:write')
  else if (!manifest.worker.permissions.includes('hooks:write')) requirePermission(manifest, 'hooks:read')

  switch (event) {
    case 'beforeToolCall':
    case 'afterToolCall':
      requirePermission(manifest, 'tools')
      break
    case 'beforeMemoryWrite':
    case 'onMemoryRead':
      requirePermission(manifest, 'memory')
      break
    case 'beforeDraftSubmit':
    case 'beforeDraftCreate':
    case 'beforeOutboundSubmit':
    case 'afterOutboundSend':
    case 'outbound.owner_replied':
      requirePermission(manifest, 'outbound')
      break
  }
}

export async function prepareWorker(
  manifest: WorkerScenario, snapshot: string, grant: PluginHostGrant | undefined, hostVersion = SCENARIO_ENGINE_VERSION,
) {
  const { worker, id } = manifest
  if (worker.engineVersion && !isSemverCompatible(hostVersion, worker.engineVersion)) {
    throw new Error(`Scenario '${id}' requires engine '${worker.engineVersion}', incompatible with host '${hostVersion}'`)
  }
  if (!grant?.permissions) throw new Error(`Worker '${id}' requires a host grant`)
  for (const permission of worker.permissions) {
    if (!grant.permissions.some(scope => scope === permission)) {
      throw new Error(`Worker '${id}' lacks host grant for '${permission}'`)
    }
  }
  if (worker.kind === 'memory') requirePermission(manifest, 'memory')
  if (worker.kind === 'tool') requirePermission(manifest, 'tools')
  for (const event of worker.hooks ?? []) checkHook(manifest, event)

  const entry = join(snapshot, worker.entrypoint)
  if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error(`Worker entrypoint not found: ${worker.entrypoint}`)

  const hooks: BusHook[] = []
  const packs: ScenarioPack[] = []
  const api: ScenarioWorkerApi = {
    manifest: structuredClone(manifest),
    registerHook(hook) { hooks.push(hook) },
    registerPack(pack) { packs.push(pack) },
    registerHooks(handlers) {
      if (handlers.beforeToolCall) hooks.push({
        id: 'beforeToolCall', event: 'beforeToolCall', kind: 'in_process', failMode: 'closed', handler: handlers.beforeToolCall,
      })
      if (handlers.afterToolCall) hooks.push({
        id: 'afterToolCall', event: 'afterToolCall', kind: 'in_process', handler: handlers.afterToolCall,
      })
      if (handlers.onEventIngested) hooks.push({
        id: 'onEventIngested', event: 'onEventIngested', kind: 'in_process', handler: handlers.onEventIngested,
      })
      if (handlers.onSessionCompleted) {
        hooks.push({ id: 'onSessionEnd', event: 'onSessionEnd', kind: 'in_process', handler: handlers.onSessionCompleted })
        hooks.push({ id: 'onSubagentStop', event: 'onSubagentStop', kind: 'in_process', handler: handlers.onSessionCompleted })
      }
      if (handlers.beforeDraftSubmit) hooks.push({
        id: 'beforeDraftSubmit', event: 'beforeOutboundSubmit', kind: 'in_process', failMode: 'closed', handler: handlers.beforeDraftSubmit,
      })
    },
  }

  const mod: { pack?: ScenarioPack; register?: (api: ScenarioWorkerApi) => void | Promise<void> } = await import(pathToFileURL(entry).href)
  if (mod.pack) api.registerPack(mod.pack)
  if (mod.register) await mod.register(api)
  if (!mod.pack && !mod.register) throw new Error(`Worker '${id}' must export pack or register`)
  if (packs.length > 1) throw new Error(`Worker '${id}' registered more than one pack`)
  const pack = packs[0] ?? { id, displayName: manifest.name, version: manifest.version }
  if (pack.id !== id || pack.version !== manifest.version) throw new Error('Scenario and worker pack id and version must match')
  if (pack.tools?.length || pack.bindWorkspaceTools) requirePermission(manifest, 'tools')
  if (pack.channelWriters?.length || pack.bindWorkPagePublisher) requirePermission(manifest, 'outbound')
  if (pack.packAuthorizedDomains?.length) requirePermission(manifest, 'network')
  const registrations = [...hooks, ...(pack.hooks ?? [])]
  for (const hook of registrations) {
    const name = hook.event === 'beforeOutboundSubmit' ? 'beforeDraftSubmit'
      : hook.event === 'onSessionEnd' || hook.event === 'onSubagentStop' ? 'onSessionCompleted' : hook.event
    if (worker.hooks && !worker.hooks.some(declared => declared === name)) {
      throw new Error(`Worker '${id}' registered undeclared hook '${name}'`)
    }
    checkHook(manifest, hook.event)
    if (hook.kind === 'http' || (hook.kind === 'cli' && hook.allowedDomains?.length)) requirePermission(manifest, 'network')
    if (hook.kind === 'cli' && hook.readOnly === false) requirePermission(manifest, 'fs')
  }
  return { ...pack, manifest, hooks: registrations.map(hook => ({ ...hook, id: `${id}:${hook.id}` })) }
}

/**
 * Out-of-process isolated worker mount for `supamec.app.v2` directory apps (H2).
 * Unlike legacy in-process `prepareWorker` (`import(...)` inside Core), each app runs in its own
 * OS-sandboxed child process managed by `AppProcessHost` with 3-crash circuit-breaking.
 */
export async function mountIsolatedDirectoryApp(
  sourceDir: string,
  runtime: DirectoryAppLoaderPort,
  owner: string,
  cleanup: Array<() => void | Promise<void>>,
  opts: { readonly enabled?: boolean; readonly explicitEnable?: boolean; readonly approvedDigest?: string } = {},
): Promise<{ id: string; name: string; version: string; enabled: boolean; permissions: readonly string[] }> {
  const mounted = await runtime.mountFromLoader({
    sourceDir,
    owner,
    enabled: opts.enabled !== false,
    explicitEnable: opts.explicitEnable,
    approvedDigest: opts.approvedDigest,
  })
  cleanup.push(async () => {
    await runtime.unmountFromLoader(mounted.id, false)
  })
  return mounted
}

export function mountWorker(
  pack: ScenarioPack, host: ScenarioLoaderOptions, cleanup: Array<() => void | Promise<void>>,
  skillGrant: { snapshot: string; digests: ReadonlyMap<string, string> },
) {
  const { packRegistry, toolPlane, hookBus } = host
  if (packRegistry) {
    packRegistry.register(pack, { skillGrant })
    cleanup.push(() => { if (packRegistry.get(pack.id) === pack) packRegistry.unregister(pack.id) })
  }
  if (hookBus) {
    for (const hook of pack.hooks ?? []) cleanup.push(hookBus.register(hook))
  }
  if (!toolPlane || !pack.tools?.length) return
  const source = `pack:${pack.id}` as const
  cleanup.push(() => { toolPlane.unregisterBySource(source) })
  for (const tool of pack.tools) {
    toolPlane.register({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      replay: tool.replay ?? (tool.readOnly ? 'safe' : 'unsafe'),
      source,
      category: tool.readOnly ? 'read' : 'external_write',
      defaultPolicy: tool.readOnly ? 'always_allow' : 'require_approval',
      sandboxRequirement: 'in_process_safe',
      execute(input, ctx) {
        return tool.execute(input, { ...ctx, origin: ctx.origin ?? 'agent_inferred' } as Parameters<typeof tool.execute>[1])
      },
    })
  }
}
