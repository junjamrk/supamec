import { z } from 'zod'
import type { AcpAgentConfig, AcpRuntimeAdapterOptions } from './acp-adapter.ts'
import { programTable, type ProgramEntry, type ProgramReader } from './programs/catalog.ts'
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
  isolated: boolean
  bundled: boolean
  overrides?: Record<string, string>
  reconcile: (statuses: readonly ProgramStatus[], agents: readonly AcpAgentConfig[]) => void
}

interface Discovered {
  status: ProgramStatus
  agent?: AcpAgentConfig & Pick<AcpRuntimeAdapterOptions, 'binaryResolver'>
  reader?: ProgramReader
}

function olderThan(version: string, minimum: string): boolean {
  return version.localeCompare(minimum, 'en', { numeric: true }) < 0
}

async function discover(entry: ProgramEntry, path: SearchPath): Promise<Discovered> {
  const { id, label, homepage, acp } = entry
  const base = { id, label, homepage, checkedAt: Date.now(), canRead: false }
  const command = path.find(entry.detect, id)
  if (!command) return { status: { ...base, state: 'not_installed' } }

  const [version, login] = await Promise.all([
    path.version(command, entry.versionArgs, acp.env),
    'loginStatus' in entry ? path.login(command, entry.loginStatus, acp.env) : 'ready',
  ])
  const found = { ...base, ...(version && { version }) }
  const env = { ...path.agentEnv, ...acp.env }
  // An adapter and the CLI it points at must both still be safe at launch time.
  const agent = (binary: string, extra?: Record<string, string>): Discovered['agent'] => ({
    id: 'acp:' + id, command: binary, args: acp.args, env: { ...env, ...extra },
    binaryResolver: name => name === binary && path.available(binary)
      && (binary === command || path.available(command)) ? binary : null,
  })
  const state = version && login === 'ready' ? 'ready' : 'unknown'
  if (!('oneShot' in entry)) return { status: { ...found, state }, agent: agent(command) }

  if (login === 'signed_out') return {
    status: { ...found, state: 'signed_out', action: { kind: 'login', command: entry.loginCommand } },
  }
  if (entry.minimum && version && olderThan(version, entry.minimum.version)) return {
    status: { ...found, state: 'too_old', action: { kind: 'upgrade', command: entry.minimum.upgrade } },
  }
  // Reading uses the CLI directly. A missing ACP adapter affects assistants only.
  const reader = state === 'ready' ? { ...entry.oneShot, command, searchPath: path.agentEnv.PATH } : undefined
  const canRead = Boolean(reader)
  const adapter = path.find([entry.acp.command], entry.acp.command)
  if (!adapter) return {
    status: { ...found, canRead, state: 'adapter_missing', action: { kind: 'install', command: entry.acp.install } },
    reader,
  }
  return {
    status: { ...found, state, canRead },
    agent: agent(adapter, { [entry.acp.executableEnv]: command }),
    reader,
  }
}

export class ProgramDirectory {
  private readonly options: DirectoryOptions
  private statuses: readonly ProgramStatus[] = []
  private readers = new Map<string, ProgramReader>()
  private available?: SearchPath['available']
  private pending?: Promise<readonly ProgramStatus[]>

  constructor(options: DirectoryOptions) {
    this.options = options
  }

  list(): readonly ProgramStatus[] {
    return this.statuses
  }

  reader(id: string): ProgramReader | undefined {
    const reader = this.readers.get(id)
    return reader && this.available?.(reader.command) ? reader : undefined
  }

  refresh(): Promise<readonly ProgramStatus[]> {
    this.pending ??= this.scan().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async scan(): Promise<readonly ProgramStatus[]> {
    const path = await searchPath(this.options)
    const results = await Promise.all(programTable.map(entry => discover(entry, path)))
    const statuses = results.map(({ status }) => programStatusSchema.parse(status))
      .sort((a, b) => Number(a.state === 'not_installed') - Number(b.state === 'not_installed'))
    const agents: AcpAgentConfig[] = []
    const readers = new Map<string, ProgramReader>()
    for (const { status, reader, agent } of results) {
      if (agent) agents.push(agent)
      if (reader) readers.set(status.id, reader)
    }
    this.options.reconcile(statuses, agents)
    this.readers = readers
    this.available = path.available
    this.statuses = statuses
    return statuses
  }
}
