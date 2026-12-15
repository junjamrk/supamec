import { MemoryRouter } from '../knowledge/memory-router.ts'
import { existsSync, readFileSync } from 'node:fs'
import { expandHome as expandMecHome, resolveMecPaths } from '../storage/paths.ts'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { SensitivityLevel } from '../tools/registry.ts'
import { SystemClock, type Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { Store } from '../storage/store.ts'
import { createCoreMcpServer, createSanitizedMcpEnv, type CoreMcpServerHandle } from './server.ts'

export interface McpStdioCliOptions {
  dbPath: string
  owner: string
  defaultProject: string
  maxSensitivity: SensitivityLevel
  configPath?: string
  brainsDir?: string
  extendedTools?: boolean
}

interface McpConfigSnapshot {
  owner?: string
  defaultProject?: string
  knowledge?: {
    defaultSensitivity?: SensitivityLevel
    streamSensitivity?: Record<string, SensitivityLevel>
    brainsDir?: string
  }
}

function expandHome(input: string): string {
  return expandMecHome(input)
}

export function parseMcpStdioArgs(argv: readonly string[]): McpStdioCliOptions {
  const out: McpStdioCliOptions = {
    dbPath: resolveMecPaths().dbPath,
    owner: 'owner',
    defaultProject: 'default',
    maxSensitivity: 'normal',
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--db' && argv[i + 1]) {
      out.dbPath = resolve(expandHome(argv[++i]!))
    } else if (arg?.startsWith('--db=')) {
      out.dbPath = resolve(expandHome(arg.slice('--db='.length)))
    } else if (arg === '--owner' && argv[i + 1]) {
      out.owner = argv[++i]!.trim() || 'owner'
    } else if (arg?.startsWith('--owner=')) {
      out.owner = arg.slice('--owner='.length).trim() || 'owner'
    } else if (arg === '--project' && argv[i + 1]) {
      out.defaultProject = argv[++i]!.trim() || 'default'
    } else if (arg?.startsWith('--project=')) {
      out.defaultProject = arg.slice('--project='.length).trim() || 'default'
    } else if (arg === '--config' && argv[i + 1]) {
      out.configPath = resolve(expandHome(argv[++i]!))
    } else if (arg?.startsWith('--config=')) {
      out.configPath = resolve(expandHome(arg.slice('--config='.length)))
    } else if (arg === '--brains-dir' && argv[i + 1]) {
      out.brainsDir = resolve(expandHome(argv[++i]!))
    } else if (arg?.startsWith('--brains-dir=')) {
      out.brainsDir = resolve(expandHome(arg.slice('--brains-dir='.length)))
    } else if (arg === '--extended') {
      out.extendedTools = true
    } else if (arg === '--sensitivity' && argv[i + 1]) {
      const val = argv[++i]
      if (val === 'normal' || val === 'unknown') {
        out.maxSensitivity = val
      } else {
        throw new RangeError(`External MCP stdio forbids maxSensitivity=${String(val)}; allowed: normal | unknown`)
      }
    } else if (arg?.startsWith('--sensitivity=')) {
      const val = arg.slice('--sensitivity='.length)
      if (val === 'normal' || val === 'unknown') {
        out.maxSensitivity = val
      } else {
        throw new RangeError(`External MCP stdio forbids maxSensitivity=${String(val)}; allowed: normal | unknown`)
      }
    }
  }

  return out
}

/**
 * Strips Vault, Keychain, pack secrets, and Core API tokens from `process.env` in-place
 * using `createSanitizedMcpEnv` so nothing inside the stdio server process can read them.
 */
export function sanitizeProcessEnvForMcp(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean = createSanitizedMcpEnv({ baseEnv: env })
  for (const key of Object.keys(env)) {
    if (!Object.hasOwn(clean, key)) {
      delete env[key]
    }
  }
  return clean
}

function createFailClosedMcpConnector(): OutboundConnector {
  return {
    async write() {
      return { state: 'unsupported' }
    },
    async reconcile() {
      return { state: 'unknown' }
    },
  }
}

function loadMcpConfigSnapshot(configPath?: string): McpConfigSnapshot {
  const target = configPath ?? resolveMecPaths().configPath
  if (!existsSync(target)) return {}
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw as McpConfigSnapshot
  } catch {
    return {}
  }
}

export interface StartMcpStdioOptions extends Partial<McpStdioCliOptions> {
  clock?: Clock
  dualBrain?: DualBrainKB
  streamSensitivity?: (stream: Ref) => SensitivityLevel
  entitySensitivity?: (entityKey: string) => SensitivityLevel
}

export async function startMcpStdioServer(
  options: StartMcpStdioOptions = {},
): Promise<{
  store: Store
  mcp: CoreMcpServerHandle
  transport: StdioServerTransport
  close: () => Promise<void>
}> {
  sanitizeProcessEnvForMcp(process.env)

  const cfg = loadMcpConfigSnapshot(options.configPath)
  const paths = resolveMecPaths()
  const dbPath = resolve(expandHome(options.dbPath ?? paths.dbPath))
  const owner = options.owner ?? cfg.owner ?? 'owner'
  const defaultProject = options.defaultProject ?? cfg.defaultProject ?? 'default'
  const maxSensitivity: SensitivityLevel = options.maxSensitivity === 'unknown' ? 'unknown' : 'normal'
  const clock = options.clock ?? new SystemClock()

  const defaultSensitivity = cfg.knowledge?.defaultSensitivity ?? 'unknown'
  const streamSensitivityMap = cfg.knowledge?.streamSensitivity ?? {}
  const streamSensitivity =
    options.streamSensitivity ??
    ((stream: Ref): SensitivityLevel => streamSensitivityMap[stream] ?? defaultSensitivity)

  const store = new Store(dbPath)
  if (store.outbound.hasV3Schema() && !store.outbound.getChannel('manual')) {
    store.outbound.registerChannel({
      channelId: 'manual',
      packId: 'core',
      kind: 'im',
      displayName: 'Manual Review',
      requiresRedlineCheck: true,
    })
  }
  const configuredBrainsDir = options.brainsDir ?? cfg.knowledge?.brainsDir
  const defaultBrainsDir = paths.brainsDir
  const resolvedBrainsDir = configuredBrainsDir
    ? resolve(expandHome(configuredBrainsDir))
    : existsSync(join(defaultBrainsDir, 'work-brain'))
      ? defaultBrainsDir
      : undefined
  let ownedDualBrain: DualBrainKB | undefined
  if (!options.dualBrain && resolvedBrainsDir) {
    if (configuredBrainsDir) {
      ownedDualBrain = new DualBrainKB({ baseDir: resolvedBrainsDir, store })
    } else {
      // Auto-detected default brainsDir may not be writable under strict sandboxes; degrade cleanly.
      try {
        ownedDualBrain = new DualBrainKB({ baseDir: resolvedBrainsDir, store })
      } catch {
        ownedDualBrain = undefined
      }
    }
  }
  const dualBrain = options.dualBrain ?? ownedDualBrain

  const outboundGate = new OutboundGate({
    store: store.outbound,
    breaker: store.breaker,
    clock,
    connector: createFailClosedMcpConnector(),
    contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
  })

  const mcp = createCoreMcpServer({
    owner,
    store,
    clock,
    outboundGate,
    defaultProject,
    maxSensitivity,
    streamSensitivity,
    ...(options.extendedTools ? { extendedTools: true } : {}),
    ...(dualBrain ? { dualBrain, memoryRouter: new MemoryRouter({ store, dualBrain }) } : {}),
    ...(options.entitySensitivity ? { entitySensitivity: options.entitySensitivity } : {}),
    origin: 'agent_inferred',
  })

  const transport = new StdioServerTransport()
  await mcp.connect(transport)

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      await mcp.close()
    } finally {
      ownedDualBrain?.close()
      store.close()
    }
  }

  transport.onclose = () => {
    void close()
  }

  return { store, mcp, transport, close }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077)
  const cli = parseMcpStdioArgs(process.argv.slice(2))
  startMcpStdioServer(cli)
    .then(({ close }) => {
      const shutdown = () => {
        void close().finally(() => process.exit(0))
      }
      process.once('SIGINT', shutdown)
      process.once('SIGTERM', shutdown)
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}
