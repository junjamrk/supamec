import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  readMecEnv, type ScenarioLoaderOptions, type ScenarioLoaderPort, type ScenarioLoaderStatus,
} from '../core/sdk/index.ts'
import { McpClientHub, scenarioPermissionScopes } from '../core/sdk/plugin-host.ts'
import { authorizeMcp, mountMcp } from './scenario-loader-mcp.ts'
import { APP_V2_FILE, isDirectoryAppV2, readDirectoryAppV2Header, readScenario, SCENARIO_FILE, verifyScenario } from './scenario-loader-security.ts'
import { mountIsolatedDirectoryApp, mountWorker, prepareWorker } from './scenario-loader-worker.ts'

type Cleanup = () => void | Promise<void>
interface Installation {
  status: ScenarioLoaderStatus
  cleanup: Cleanup[]
}

async function release(cleanup: Cleanup[]) {
  const errors: unknown[] = []
  for (const stop of cleanup.splice(0).reverse()) {
    try { await stop() } catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors, 'Scenario cleanup failed')
}

export class ScenarioLoader implements ScenarioLoaderPort {
  readonly pluginsDir: string
  readonly mcpClientHub: McpClientHub
  private readonly options: ScenarioLoaderOptions
  private readonly installed = new Map<string, Installation>()
  private readonly disabled: Set<string>
  private pending: Promise<unknown> = Promise.resolve()

  constructor(options: ScenarioLoaderOptions = {}) {
    this.options = options
    const state = readMecEnv(process.env, 'MEC_STATE_DIR')?.trim() || join(homedir(), '.mec')
    this.pluginsDir = resolve(options.pluginsDir ?? join(state, 'plugins'))
    this.mcpClientHub = options.mcpClientHub ?? new McpClientHub({ transportFactory: options.mcpTransportFactory })
    this.disabled = new Set(options.disabledIds)
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation)
    this.pending = next.catch(() => {})
    return next
  }

  loadAll() {
    return this.enqueue(async () => {
      const loaded: string[] = []
      const failed: Array<{ id: string; error: string }> = []
      if (!existsSync(this.pluginsDir)) return { loaded, failed }
      const entries = readdirSync(this.pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const dir = join(this.pluginsDir, entry.name)
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        if (!existsSync(join(dir, SCENARIO_FILE)) && !existsSync(join(dir, APP_V2_FILE))) continue
        try {
          const status = await this.install(dir)
          if (status.loaded) loaded.push(status.id)
        } catch (error) {
          failed.push({ id: entry.name, error: error instanceof Error ? error.message : String(error) })
        }
      }
      return { loaded, failed }
    })
  }

  loadPack(dir: string) {
    return this.enqueue(() => this.install(resolve(dir)))
  }

  private async install(sourceDir: string, enableId?: string, approvedDigest?: string): Promise<ScenarioLoaderStatus> {
    if (isDirectoryAppV2(sourceDir)) {
      return this.installDirectoryAppV2(sourceDir, enableId, approvedDigest)
    }
    const scenario = readScenario(sourceDir)
    const { manifest } = scenario
    const { id, name, version } = manifest
    if (realpathSync(sourceDir) !== join(realpathSync(this.pluginsDir), id) || (enableId && enableId !== id)) {
      throw new Error(`Scenario '${id}' host policy requires the matching installed directory`)
    }
    const previous = this.installed.get(id)
    if (previous?.status.loaded && previous.status.kind !== 'mcp' && manifest.trust !== 'trusted-worker') {
      throw new Error(`Scenario '${id}' requires host trust for replacement`)
    }
    const [server] = manifest.tools.mcp
    if (manifest.trust === 'declarative' && (!server || manifest.tools.mcp.length !== 1)) {
      throw new Error('A declarative scenario requires exactly one MCP server')
    }
    const worker = manifest.trust === 'trusted-worker' ? manifest.worker : undefined
    if (worker && server) throw new Error('Worker scenarios cannot start declarative MCP servers')
    const requested = worker?.permissions ?? server?.permissions ?? []
    for (const permission of requested) {
      if (!scenarioPermissionScopes.some(scope => scope === permission)) {
        throw new Error(`Scenario '${id}' declares unknown permission '${permission}'`)
      }
    }
    const grants = this.options.pluginGrants
    const grant = grants && Object.hasOwn(grants, id) ? grants[id] : undefined
    const enabled = (enableId === id || !this.disabled.has(id)) && manifest.enabled !== false
    const status: ScenarioLoaderStatus = {
      id, name, version, kind: worker?.kind ?? 'mcp', sourceDir, enabled, loaded: false,
      trust: manifest.trust, permissions: [],
    }
    const cleanup: Cleanup[] = []
    try {
      const cwd = enabled ? mkdtempSync(join(tmpdir(), 'supamec-scenario-')) : undefined
      if (cwd) cleanup.push(() => rmSync(cwd, { recursive: true, force: true }))
      const digests = verifyScenario(sourceDir, scenario, this.options, worker ? cwd : undefined)
      if (!cwd) {
        await this.remove(id)
      } else if (manifest.trust === 'trusted-worker') {
        const pack = await prepareWorker(manifest, cwd, grant, this.options.hostVersion)
        await this.remove(id)
        mountWorker(pack, this.options, cleanup, { snapshot: cwd, digests })
        status.permissions = manifest.worker.permissions
        status.loaded = true
      } else if (server) {
        const config = authorizeMcp(server, grant, this.pluginsDir)
        await this.remove(id)
        const mounted = await mountMcp(id, config, cwd, this.mcpClientHub, this.options.toolPlane, cleanup)
        status.mcpServerId = mounted.mcpServerId
        status.permissions = mounted.permissions
        status.loaded = true
      }
      this.installed.set(id, { status, cleanup })
      return structuredClone(status)
    } catch (error) {
      await release(cleanup)
      throw error
    }
  }

  private async installDirectoryAppV2(sourceDir: string, enableId?: string, approvedDigest?: string): Promise<ScenarioLoaderStatus> {
    const header = this.options.directoryAppRuntime
      ? this.options.directoryAppRuntime.verifyDirectoryApp(sourceDir)
      : readDirectoryAppV2Header(sourceDir)
    const { id, name, version } = header
    if (realpathSync(sourceDir) !== join(realpathSync(this.pluginsDir), id) || (enableId && enableId !== id)) {
      throw new Error(`Directory app '${id}' host policy requires the matching installed directory`)
    }
    const explicitEnable = enableId === id
    const enabled = explicitEnable || !this.disabled.has(id)
    const status: ScenarioLoaderStatus = {
      id, name, version, kind: 'app-v2', sourceDir, enabled, loaded: false,
      trust: 'sandboxed-ui', permissions: [],
    }
    const previous = this.installed.get(id)
    const cleanup: Cleanup[] = []
    try {
      // M7: Mount replacement BEFORE releasing/removing previous registration so failed remount leaves previous intact!
      if (this.options.directoryAppRuntime) {
        const mounted = await mountIsolatedDirectoryApp(
          sourceDir,
          this.options.directoryAppRuntime,
          this.options.owner ?? this.options.directoryAppRuntime.owner,
          cleanup,
          {
            enabled,
            explicitEnable,
            approvedDigest: approvedDigest ?? this.options.approvedV2Digests?.[id],
          },
        )
        status.enabled = mounted.enabled
        status.permissions = mounted.permissions
        status.loaded = mounted.enabled
      }
      if (previous && (previous.status.kind !== 'app-v2' || previous.status.id !== id)) {
        await release(previous.cleanup)
      }
      this.installed.set(id, { status, cleanup })
      return structuredClone(status)
    } catch (error) {
      await release(cleanup)
      throw error
    }
  }

  private async remove(id: string, unloading = true): Promise<boolean> {
    const existing = this.installed.get(id)
    if (!existing) return false
    this.installed.delete(id)
    await release(existing.cleanup)
    if (unloading && existing.status.kind === 'app-v2' && this.options.directoryAppRuntime) {
      await this.options.directoryAppRuntime.unmountFromLoader(id, true)
    }
    return true
  }

  unloadPack(id: string) {
    return this.enqueue(() => this.remove(id, true))
  }

  disablePack(id: string) {
    return this.enqueue(async () => {
      this.disabled.add(id)
      const existing = this.installed.get(id)
      if (!existing) return null
      if (existing.status.kind === 'app-v2' && this.options.directoryAppRuntime?.getLoaderStatus(id)) {
        await this.options.directoryAppRuntime.disableApp(id)
      }
      const { mcpServerId, ...status } = existing.status
      existing.status = { ...status, enabled: false, loaded: false, permissions: [] }
      await release(existing.cleanup)
      return structuredClone(existing.status)
    })
  }

  enablePack(id: string, approvedDigest?: string) {
    return this.enqueue(async () => {
      const existing = this.installed.get(id)
      if (!existing) return null
      // For app-v2, install() registers/reloads first and enables authoritatively in DirectoryAppRuntime.
      const status = await this.install(existing.status.sourceDir, id, approvedDigest)
      if (status.loaded) this.disabled.delete(id)
      return status
    })
  }

  listPacks() {
    const runtime = this.options.directoryAppRuntime
    return [...this.installed.values()].map(({ status }) => {
      const copy = structuredClone(status)
      if (copy.kind === 'app-v2' && runtime) {
        const live = runtime.getLoaderStatus(copy.id)
        if (!live) {
          copy.enabled = false
          copy.loaded = false
          copy.permissions = []
        } else {
          copy.enabled = live.enabled
          copy.loaded = live.enabled
          copy.version = live.version
          copy.permissions = live.permissions
        }
      }
      return copy
    }).sort((a, b) => a.id.localeCompare(b.id))
  }

  closeAll() {
    return this.enqueue(async () => {
      const cleanup: Cleanup[] = []
      if (!this.options.mcpClientHub) cleanup.push(() => this.mcpClientHub.close())
      for (const { cleanup: stops } of this.installed.values()) cleanup.push(...stops)
      this.installed.clear()
      await release(cleanup)
    })
  }
}
