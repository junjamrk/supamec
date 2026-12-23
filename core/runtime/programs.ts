import { z } from 'zod'
import type { AcpAgentConfig, AcpRuntimeAdapterOptions } from './acp-adapter.ts'
import { programTable, type ProgramEntry, type ProgramReader } from './programs/catalog.ts'
import { installProgram, quoted, type Installable } from './programs/install.ts'
import { spawnWithProtectedSettings } from './programs/launch.ts'
import { spawnReadOnlyPi } from './programs/pi.ts'
import { searchPath, type SearchPath } from './programs/probe.ts'

export { programTable, type ProgramEntry, type ProgramReader } from './programs/catalog.ts'

export const programStatusSchema = z.object({
  id: z.string(), label: z.string(),
  state: z.enum(['ready', 'signed_out', 'adapter_missing', 'too_old', 'not_installed', 'unknown']),
  canRead: z.boolean(), checkedAt: z.number().int().nonnegative(),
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
  reconcile: (statuses: readonly ProgramStatus[], agents: readonly AcpAgentConfig[]) => void
}

interface Discovered {
  status: ProgramStatus
  agent?: AcpAgentConfig & Pick<AcpRuntimeAdapterOptions, 'binaryResolver' | 'spawnFn' | 'ephemeral'>
  keyReader?: ProgramReader
  reader?: ProgramReader
}

function olderThan(version: string, minimum: string): boolean {
  return version.localeCompare(minimum, 'en', { numeric: true }) < 0
}

async function discover(entry: ProgramEntry, path: SearchPath, installed?: string): Promise<Discovered> {
  const { id, label, homepage, acp } = entry
  const base = { id, label, homepage, checkedAt: Date.now(), canRead: false }
  const command = installed ?? path.find(entry.detect, id)
  if (!command) return { status: { ...base, state: 'not_installed' } }

  const [version, login] = await Promise.all([
    path.version(command, entry.versionArgs, acp.env),
    'loginStatus' in entry ? path.login(command, entry.loginStatus, acp.env) : 'ready',
  ])
  if (!installed && 'oneShot' in entry && (!version || entry.minimum && olderThan(version, entry.minimum.version))) {
    const replacement = path.managed(entry.detect[0])
    if (replacement && command !== replacement) return discover(entry, path, replacement)
  }
  const found = { ...base, ...(version && { version }) }
  const env = { ...path.agentEnv, ...acp.env }
  // An adapter and the CLI it points at must both still be safe at launch time.
  const agent = (binary: string, extra?: Record<string, string>): Discovered['agent'] => ({
    id: 'acp:' + id, command: binary, args: acp.args, env: { ...env, ...extra },
    spawnFn: id === 'pi' ? spawnReadOnlyPi : spawnWithProtectedSettings,
    ephemeral: id === 'pi',
    binaryResolver: name => name === binary && path.available(binary)
      && (binary === command || path.available(command)) ? binary : null,
  })
  const state = version && login === 'ready' ? 'ready' : 'unknown'
  if (!('oneShot' in entry)) return { status: { ...found, state }, agent: agent(command) }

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

export class ProgramDirectory {
  private readonly options: DirectoryOptions
  private statuses: readonly ProgramStatus[] = []
  private keyReaders = new Map<string, ProgramReader>()
  private readers = new Map<string, ProgramReader>()
  private available?: SearchPath['available']
  private pending?: Promise<readonly ProgramStatus[]>
  private readonly installs = new Map<Installable, Promise<void>>()

  constructor(options: DirectoryOptions) {
    this.options = options
  }

  list(): readonly ProgramStatus[] {
    return this.statuses
  }

  keyReader(id: string): ProgramReader | undefined {
    const reader = this.keyReaders.get(id)
    return reader && this.available?.(reader.command) ? reader : undefined
  }

  reader(id: string): ProgramReader | undefined {
    const reader = this.readers.get(id)
    return reader && this.available?.(reader.command) ? reader : undefined
  }

  refresh(): Promise<readonly ProgramStatus[]> {
    this.pending ??= this.scan().finally(() => { this.pending = undefined })
    return this.pending
  }

  /** 只有确实在装的时候界面才能说「正在补装」。 */
  installing(id?: Installable): boolean {
    return id ? this.installs.has(id) : this.installs.size > 0
  }

  install(id: Installable): Promise<void> {
    const current = this.installs.get(id)
    if (current) return current
    const pending = this.installOnce(id).finally(() => { this.installs.delete(id) })
    this.installs.set(id, pending)
    return pending
  }

  private async installOnce(id: Installable) {
    const { stateDir, isolated } = this.options
    if (!stateDir) throw Error('没有安装目录')
    if (this.statuses.find(s => s.id === id)?.state === 'ready' &&
      (await this.refresh()).find(s => s.id === id)?.state === 'ready') return
    await installProgram(stateDir, id, isolated || process.env.MEC_NETWORK_DISABLED === '1')
    await this.pending
    const installed = (await this.refresh()).find(s => s.id === id)
    if (!installed?.version || !['ready', 'signed_out'].includes(installed.state)) throw Error('没有探测到程序')
  }

  private async scan(): Promise<readonly ProgramStatus[]> {
    const path = await searchPath(this.options)
    const results = await Promise.all(programTable.map(entry => discover(entry, path)))
    const statuses = results.map(({ status }) => programStatusSchema.parse(status))
      .sort((a, b) => Number(a.state === 'not_installed') - Number(b.state === 'not_installed'))
    const agents: AcpAgentConfig[] = []
    const readers = new Map<string, ProgramReader>()
    const keyReaders = new Map<string, ProgramReader>()
    for (const { status, reader, keyReader, agent } of results) {
      if (keyReader) keyReaders.set(status.id, keyReader)
      if (agent) agents.push(agent)
      if (reader) readers.set(status.id, reader)
    }
    this.options.reconcile(statuses, agents)
    this.readers = readers
    this.keyReaders = keyReaders
    this.available = path.available
    this.statuses = statuses
    return statuses
  }
}
