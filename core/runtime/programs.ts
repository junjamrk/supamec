import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { AcpAgentConfig, AcpRuntimeAdapterOptions } from './acp-adapter.ts'
import {
  fetchAcpRegistryCatalog,
  installAcpRegistryAgent,
  listInstalledRegistryEntries,
  type AcpRegistryAgent,
  type AcpRegistryCatalog,
} from './programs/acp-registry.ts'
import { programTable, type ProgramEntry, type ProgramReader } from './programs/catalog.ts'
import { InstallError, installProgram, quoted, type Installable, type InstallProgramOptions } from './programs/install.ts'
import { spawnCodexSubscription, spawnWithProtectedSettings } from './programs/launch.ts'
import { piUsesClaudeSubscription, spawnReadOnlyPi } from './programs/pi.ts'
import { searchPath, type SearchPath } from './programs/probe.ts'

export { programTable, type ProgramEntry, type ProgramReader } from './programs/catalog.ts'
export {
  ACP_REGISTRY_URL,
  fetchAcpRegistryCatalog,
  installAcpRegistryAgent,
  type AcpRegistryAgent,
  type AcpRegistryCatalog,
} from './programs/acp-registry.ts'
export {
  installable,
  resolveInstallProxyEnv,
  resolveNpmRegistry,
  validateProxyUrl,
  validateRegistryUrl,
  type Installable,
  type InstallProgramOptions,
} from './programs/install.ts'

export const programStatusSchema = z.object({
  id: z.string(), label: z.string(),
  state: z.enum(['ready', 'signed_out', 'adapter_missing', 'too_old', 'not_installed', 'unknown']),
  canRead: z.boolean(),
  canChief: z.literal(false).optional().describe('Present when this program runs here without tools, so it cannot be the chief.'),
  checkedAt: z.number().int().nonnegative(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u).optional(),
  homepage: z.string().url(),
  action: z.object({
    kind: z.enum(['install', 'login', 'upgrade']), command: z.string(), url: z.string().url().optional(),
  }).strict().optional(),
}).strict()

export type ProgramStatus = z.infer<typeof programStatusSchema>

interface DirectoryOptions {
  stateDir?: string
  isolated: boolean
  bundled: boolean
  overrides?: Record<string, string>
  installOptions?: InstallProgramOptions
  reconcile: (statuses: readonly ProgramStatus[], agents: readonly AcpAgentConfig[]) => void
}

interface Discovered {
  status: ProgramStatus
  agent?: AcpAgentConfig & Pick<AcpRuntimeAdapterOptions, 'binaryResolver' | 'spawnFn' | 'ephemeral' | 'refuseModel'>
  keyReader?: ProgramReader
  reader?: ProgramReader
}

const ACP_READER_BRIDGE_PATH = fileURLToPath(new URL('./programs/acp-reader-cli.mjs', import.meta.url))

function olderThan(version: string, minimum: string): boolean {
  return version.localeCompare(minimum, 'en', { numeric: true }) < 0
}

function buildNativeAcpReader(
  command: string,
  acpArgs: readonly string[],
  searchPathEnv: string,
): ProgramReader {
  return {
    kind: 'claude',
    command: process.execPath,
    targetCommand: command,
    searchPath: searchPathEnv,
    modelFlag: '--model',
    schemaFlag: '--json-schema',
    args: [ACP_READER_BRIDGE_PATH, '--binary', command, '--acp-args', JSON.stringify(acpArgs)],
  }
}

async function discover(entry: ProgramEntry, path: SearchPath, isBuiltin: boolean, installed?: string): Promise<Discovered> {
  const { id, label, homepage, acp } = entry
  const base = { id, label, homepage, checkedAt: Date.now(), canRead: false, ...(id === 'pi' ? { canChief: false as const } : {}) }
  const command = installed ?? path.find(entry.detect, id)
  if (!command) return { status: { ...base, state: 'not_installed' } }

  const [version, login] = await Promise.all([
    path.version(command, entry.versionArgs, acp.env),
    entry.loginStatus ? path.login(command, entry.loginStatus, acp.env) : 'ready',
  ])
  if (!installed && 'oneShot' in entry && (!version || entry.minimum && olderThan(version, entry.minimum.version))) {
    const replacement = path.managed(entry.detect[0])
    if (replacement && command !== replacement) return discover(entry, path, isBuiltin, replacement)
  }
  const found = { ...base, ...(version && { version }) }
  const env = { ...path.agentEnv, ...acp.env }
  // An adapter and the CLI it points at must both still be safe at launch time.
  // Only the built-in owner-subscription Codex adapter receives spawnCodexSubscription;
  // all other adapters (including ACP Registry agents) ALWAYS run under Seatbelt.
  const spawnFn = id === 'pi'
    ? spawnReadOnlyPi
    : (isBuiltin && id === 'codex' && 'oneShot' in entry)
      ? spawnCodexSubscription
      : spawnWithProtectedSettings
  const agent = (binary: string, extra?: Record<string, string>): Discovered['agent'] => ({
    id: 'acp:' + id, command: binary, args: acp.args, env: { ...env, ...extra },
    spawnFn,
    ephemeral: id === 'pi',
    ...(id === 'pi' ? { refuseModel: piUsesClaudeSubscription } : {}),
    binaryResolver: name => name === binary && path.available(binary)
      && (binary === command || path.available(command)) ? binary : null,
  })
  const state = version && login === 'ready' ? 'ready' : 'unknown'
  if (!('oneShot' in entry)) {
    if (login === 'signed_out') {
      const rawLoginCmd = entry.loginCommand ?? `${entry.detect[0]} login`
      const loginCommand = command === path.managed(entry.detect[0])
        ? [quoted(command), ...rawLoginCmd.split(' ').slice(1)].join(' ')
        : rawLoginCmd
      return {
        status: { ...found, state: 'signed_out', canRead: false, action: { kind: 'login', command: loginCommand } },
      }
    }
    const reader = state === 'ready' && entry.acpReader
      ? buildNativeAcpReader(command, acp.args, path.agentEnv.PATH)
      : undefined
    return {
      status: { ...found, state, canRead: Boolean(reader) },
      agent: agent(command),
      ...(reader ? { reader } : {}),
    }
  }

  // 密钥模式只复用已核实版本的程序，不依赖订阅，也不授予订阅读取权限。
  if (entry.minimum && version && olderThan(version, entry.minimum.version)) return {
    status: { ...found, state: 'too_old', action: { kind: 'upgrade', command: entry.minimum.upgrade } },
  }
  const keyReader = version
    ? { ...entry.oneShot, command, searchPath: path.agentEnv.PATH } : undefined
  // 产品目录不进 PATH。装在里面的程序要给完整路径，否则终端只会回答找不到命令。
  const loginCommand = command === path.managed(entry.detect[0])
    ? [quoted(command), ...entry.loginCommand.split(' ').slice(1)].join(' ') : entry.loginCommand
  if (login === 'signed_out') return {
    keyReader,
    status: { ...found, state: 'signed_out', action: { kind: 'login', command: loginCommand } },
  }
  // Reading uses the CLI directly. A missing ACP adapter affects assistants only.
  const adapter = path.find([entry.acp.command], entry.acp.command)
  const reader = state === 'ready' ? keyReader : undefined
  const canRead = Boolean(reader)
  if (!adapter) return {
    status: { ...found, canRead, state: 'adapter_missing', action: { kind: 'install', command: entry.acp.install } },
    reader, keyReader,
  }
  return {
    status: { ...found, state, canRead },
    agent: agent(adapter, { [entry.acp.executableEnv]: command }),
    reader, keyReader,
  }
}

interface KeyAgentBinarySpec {
  readonly agent: 'claude-code' | 'codex' | 'pi'
  readonly acpCommand: string
  readonly acpArgs: readonly string[]
  readonly executableEnvKey: 'CLAUDE_CODE_EXECUTABLE' | 'CODEX_PATH' | 'PI_ACP_PI_COMMAND'
  readonly cliCommand: string
  readonly searchPath: string
}

export class ProgramDirectory {
  private readonly options: DirectoryOptions
  private installOptionsOverride?: InstallProgramOptions
  private statuses: readonly ProgramStatus[] = []
  private keyReaders = new Map<string, ProgramReader>()
  private keyAgents = new Map<string, KeyAgentBinarySpec>()
  private readers = new Map<string, ProgramReader>()
  private agents = new Map<string, NonNullable<Discovered['agent']>>()
  private available?: SearchPath['available']
  private pending?: Promise<readonly ProgramStatus[]>
  private readonly installs = new Map<string, Promise<void>>()

  constructor(options: DirectoryOptions) {
    this.options = options
    this.installOptionsOverride = options.installOptions
  }

  /** Updates runtime mirror & proxy defaults used by package installs and registry fetches (A7). */
  setInstallOptions(options: InstallProgramOptions): void {
    this.installOptionsOverride = { ...this.options.installOptions, ...options }
  }

  getInstallOptions(): InstallProgramOptions {
    return this.installOptionsOverride ?? this.options.installOptions ?? {}
  }

  list(): readonly ProgramStatus[] {
    return this.statuses
  }

  keyReader(id: string): ProgramReader | undefined {
    const reader = this.keyReaders.get(id)
    const target = reader?.targetCommand ?? reader?.command
    return reader && target && this.available?.(target) ? reader : undefined
  }

  /** Resolves an installed key-injectable ACP agent executable (`claude-code`, `codex`, or `pi`) for Mode (a) execution (A5). */
  keyAgentExecutable(
    preferred: 'claude-code' | 'codex' | 'pi',
    pinned?: 'claude-code' | 'codex' | 'pi',
  ): KeyAgentBinarySpec | undefined {
    const order: readonly ('claude-code' | 'codex' | 'pi')[] = pinned
      ? [pinned]
      : preferred === 'pi' ? ['pi'] : [preferred, 'pi']
    for (const id of order) {
      const spec = this.keyAgents.get(id)
      if (spec && this.available?.(spec.acpCommand) && this.available?.(spec.cliCommand)) return spec
    }
    return undefined
  }

  reader(id: string): ProgramReader | undefined {
    const reader = this.readers.get(id)
    const target = reader?.targetCommand ?? reader?.command
    return reader && target && this.available?.(target) ? reader : undefined
  }

  /** The launch its assistants use, for reading without starting the program each time. */
  agent(id: string): Discovered['agent'] {
    const agent = this.agents.get(id)
    return agent && this.available?.(agent.command) ? agent : undefined
  }

  refresh(): Promise<readonly ProgramStatus[]> {
    this.pending ??= this.scan().finally(() => { this.pending = undefined })
    return this.pending
  }

  /** 只有确实在装的时候界面才能说「正在补装」。 */
  installing(id?: string): boolean {
    return id ? this.installs.has(id) : this.installs.size > 0
  }

  install(id: Installable, options?: InstallProgramOptions): Promise<void> {
    const current = this.installs.get(id)
    if (current) return current
    const pending = this.installOnce(id, options).finally(() => { this.installs.delete(id) })
    this.installs.set(id, pending)
    return pending
  }

  /** Fetches the official ACP Agent Registry catalog honoring configured proxy settings (A7, A8). */
  fetchRegistryCatalog(opts?: { registryUrl?: string; proxyUrl?: string; fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<AcpRegistryCatalog> {
    const base = this.getInstallOptions()
    return fetchAcpRegistryCatalog({
      proxyUrl: opts?.proxyUrl ?? base.proxyUrl,
      env: base.env,
      ...opts,
    })
  }

  /** Installs a verified agent from the ACP Agent Registry and refreshes local discovery (A8). */
  async installRegistryAgent(
    agent: AcpRegistryAgent,
    options?: InstallProgramOptions & { fetchFn?: typeof fetch },
  ): Promise<readonly ProgramStatus[]> {
    const { stateDir, isolated } = this.options
    if (!stateDir) throw Error('没有安装目录')
    if (isolated || process.env.MEC_NETWORK_DISABLED === '1') throw new InstallError('install_offline', '离线模式无法从 ACP 注册表安装')
    const key = `registry:${agent.id}`
    const existing = this.installs.get(key)
    if (existing) {
      await existing
      return this.statuses
    }
    const pending = (async () => {
      await installAcpRegistryAgent(stateDir, agent, { ...this.getInstallOptions(), ...options })
      await this.pending
      await this.refresh()
    })().finally(() => { this.installs.delete(key) })
    this.installs.set(key, pending)
    await pending
    return this.statuses
  }

  private async installOnce(id: Installable, options?: InstallProgramOptions) {
    const { stateDir, isolated } = this.options
    if (!stateDir) throw Error('没有安装目录')
    const alreadyComplete = (status?: ProgramStatus) =>
      status?.state === 'ready' && (id === 'antigravity' || Boolean(this.keyAgentExecutable(id, id)))
    if (alreadyComplete(this.statuses.find(s => s.id === id)) &&
      alreadyComplete((await this.refresh()).find(s => s.id === id))) return
    await installProgram(
      stateDir,
      id,
      isolated || process.env.MEC_NETWORK_DISABLED === '1',
      { ...this.getInstallOptions(), ...options },
    )
    await this.pending
    const installed = (await this.refresh()).find(s => s.id === id)
    if (!installed?.version || !['ready', 'signed_out'].includes(installed.state)) throw new InstallError('install_not_detected', '没有探测到程序')
    if (id !== 'antigravity' && (!this.keyReader(id) || !this.keyAgentExecutable(id, id))) {
      throw new InstallError('install_not_detected', '程序适配器未安装完整')
    }
  }

  private async scan(): Promise<readonly ProgramStatus[]> {
    const installedRegistry = listInstalledRegistryEntries(this.options.stateDir)
    const builtinIds = new Set(programTable.map(e => e.id))
    const mergedTable: readonly ProgramEntry[] = [
      ...programTable,
      ...installedRegistry.entries.filter(e => !builtinIds.has(e.id)),
    ]
    const mergedOverrides = { ...installedRegistry.commands, ...(this.options.overrides ?? {}) }
    const path = await searchPath({ ...this.options, overrides: mergedOverrides })
    const results = await Promise.all(mergedTable.map(entry => discover(entry, path, builtinIds.has(entry.id))))
    const statuses = results.map(({ status }) => programStatusSchema.parse(status))
      .sort((a, b) => Number(a.state === 'not_installed') - Number(b.state === 'not_installed'))
    const agents: AcpAgentConfig[] = []
    const readers = new Map<string, ProgramReader>()
    const keyReaders = new Map<string, ProgramReader>()
    const keyAgents = new Map<string, KeyAgentBinarySpec>()
    for (const { status, reader, keyReader, agent } of results) {
      if (keyReader) {
        keyReaders.set(status.id, keyReader)
        if (status.id === 'claude-code' || status.id === 'codex' || status.id === 'pi') {
          const entry = mergedTable.find(e => e.id === status.id)
          if (entry && 'oneShot' in entry) {
            const acpBin = path.find([entry.acp.command], entry.acp.command)
            if (acpBin) {
              keyAgents.set(status.id, {
                agent: status.id,
                acpCommand: acpBin,
                acpArgs: entry.acp.args,
                executableEnvKey: entry.acp.executableEnv as KeyAgentBinarySpec['executableEnvKey'],
                cliCommand: keyReader.command,
                searchPath: keyReader.searchPath,
              })
            }
          }
        }
      }
      if (agent) agents.push(agent)
      if (reader) readers.set(status.id, reader)
    }
    this.readers = readers
    this.agents = new Map(results.flatMap(({ status, agent }) => agent ? [[status.id, agent]] : []))
    this.keyReaders = keyReaders
    this.keyAgents = keyAgents
    this.available = path.available
    this.statuses = statuses
    this.options.reconcile(statuses, agents)
    return statuses
  }
}
