import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { ScenarioPack, ScenarioPackRegistry } from '../pack-ports.ts'
import type { HookBus } from '../hooks/bus.ts'
import type { Store } from '../storage/store.ts'
import type { ActiveWorkspaceSensor } from '../proactivity/workspace-sensor.ts'
import { resolveMecPaths } from '../storage/paths.ts'
import {
  UnifiedToolPlane,
  type CanonicalToolDescriptor,
  type RegisteredTool,
  type ToolConflictResolution,
  type ToolSourceTag,
} from './registry.ts'

export interface DetectedToolEnvironment {
  platform: NodeJS.Platform
  arch: string
  binaries: Record<string, string | null>
  recommendedSandboxTier: 'seatbelt_egress' | 'srt' | 'seatbelt_ro'
  recommendedPacks: string[]
}

const BASE_PROBED_BINARIES = [
  'claude-agent-acp',
  'codex-acp',
  'opencode',
  'gh',
  'git',
  'sandbox-exec',
  'srt',
  'bwrap',
  'swiftc',
] as const

export interface CliPackProbeConfig {
  id: string
  bin: string
}

function whichBinary(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const res = execFileSync('which', [name], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return res || null
  } catch {
    return null
  }
}

export function detectToolEnvironment(opts: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  binaryProber?: (name: string) => string | null
  extraProbes?: readonly CliPackProbeConfig[]
  binDir?: string
} = {}): DetectedToolEnvironment {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const prober = opts.binaryProber ?? ((name: string) => whichBinary(name, env))

  const allProbes = opts.extraProbes ?? []
  const binNames = [...new Set([...BASE_PROBED_BINARIES, ...allProbes.map(p => p.bin)])]
  const binaries: Record<string, string | null> = {}
  for (const bin of binNames) {
    binaries[bin] = prober(bin)
  }
  if (platform === 'darwin' && !binaries['sandbox-exec'] && existsSync('/usr/bin/sandbox-exec')) {
    binaries['sandbox-exec'] = '/usr/bin/sandbox-exec'
  }

  const recommendedSandboxTier =
    platform === 'darwin' && binaries['sandbox-exec']
      ? 'seatbelt_egress'
      : binaries.srt || binaries.bwrap
        ? 'srt'
        : 'seatbelt_ro'

  const recommendedPacks = ['coding', 'research', 'voice']
  if (binaries.gh || binaries.git) recommendedPacks.push('github')
  for (const probe of allProbes) {
    if (binaries[probe.bin]) recommendedPacks.push(probe.id)
  }

  return {
    platform,
    arch: process.arch,
    binaries,
    recommendedSandboxTier,
    recommendedPacks: [...new Set(recommendedPacks)],
  }
}

export function createCaptureActiveWindowTool(opts: {
  workspaceSensor?: ActiveWorkspaceSensor
  defaultOwner?: string
} = {}): CanonicalToolDescriptor<{
  reason?: string
  appName?: string
  windowTitle?: string
  timeoutMs?: number
}, Record<string, unknown>> {
  return {
    name: 'capture_active_window',
    description: 'Request a sanitized capture of the currently focused IDE/terminal window from the connected desktop client (approval-gated).',
    readOnly: true,
    source: 'core',
    category: 'read',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'in_process_safe',
    replay: 'unsafe',
    inputSchema: z.object({
      reason: z.string().trim().min(1).max(300).optional(),
      appName: z.string().trim().max(120).optional(),
      windowTitle: z.string().trim().max(160).optional(),
      timeoutMs: z.number().int().min(100).max(60_000).optional(),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { owner?: string; store?: Store; workspaceSensor?: ActiveWorkspaceSensor }
      const owner = rec.owner?.trim() || opts.defaultOwner || 'owner'
      const sensor = opts.workspaceSensor ?? rec.workspaceSensor ?? rec.store?.context?.services.workspaceSensor
      if (!sensor) {
        return { ok: false, errorCode: 'client_offline', error: 'ActiveWorkspaceSensor is not mounted in runtime' }
      }
      const res = await sensor.requestWindowCapture(owner, input)
      return { ...res }
    },
  }
}

export interface InitToolsOptions {
  toolPlane?: UnifiedToolPlane
  workspaceSensor?: ActiveWorkspaceSensor
  hookBus?: HookBus
  owner?: string
  coreTools?: readonly (RegisteredTool | CanonicalToolDescriptor)[]
  packRegistry?: ScenarioPackRegistry
  packs?: readonly ScenarioPack[]
  mcpTools?: readonly { source: ToolSourceTag; tools: readonly (RegisteredTool | CanonicalToolDescriptor)[] }[]
  pluginTools?: readonly { source: ToolSourceTag; tools: readonly (RegisteredTool | CanonicalToolDescriptor)[] }[]
  replace?: boolean
  detectEnvironment?: boolean
  registerCaptureActiveWindow?: boolean
}

export interface InitToolsResult {
  toolPlane: UnifiedToolPlane
  environment: DetectedToolEnvironment | null
  registeredNames: string[]
  conflicts: ToolConflictResolution[]
}

export function initTools(opts: InitToolsOptions = {}): InitToolsResult {
  const toolPlane = opts.toolPlane ?? new UnifiedToolPlane()
  const registeredNames: string[] = []
  const replace = Boolean(opts.replace)

  const registerItem = (tool: RegisteredTool | CanonicalToolDescriptor, sourceTag?: ToolSourceTag | string) => {
    const desc = toolPlane.register(tool, { replace, ...(sourceTag ? { sourceTag } : {}) })
    registeredNames.push(desc.name)
  }

  for (const t of opts.coreTools ?? []) {
    registerItem(t, t.source ?? 'core')
  }

  if (opts.registerCaptureActiveWindow !== false) {
    const captureTool = createCaptureActiveWindowTool({ workspaceSensor: opts.workspaceSensor, defaultOwner: opts.owner })
    if (!toolPlane.has(captureTool.name) || replace) {
      registerItem(captureTool, 'core')
    }
  }

  const allPacks = opts.packs ?? (opts.packRegistry ? opts.packRegistry.list() : [])
  for (const pack of allPacks) {
    const sourceTag: ToolSourceTag = `pack:${pack.id}`
    for (const t of (pack.tools ?? []) as unknown as readonly (RegisteredTool | CanonicalToolDescriptor)[]) {
      registerItem(t, t.source ?? sourceTag)
    }
  }

  for (const grp of opts.pluginTools ?? []) {
    for (const t of grp.tools) registerItem(t, grp.source)
  }
  for (const grp of opts.mcpTools ?? []) {
    for (const t of grp.tools) registerItem(t, grp.source)
  }

  const environment = opts.detectEnvironment !== false ? detectToolEnvironment({ extraProbes: (opts.packs ?? opts.packRegistry?.list() ?? []).flatMap(p => (p.cliProbes ?? []).map(probe => ({ id: p.id, bin: probe.bin }))) }) : null
  return {
    toolPlane,
    environment,
    registeredNames,
    conflicts: toolPlane.getConflictResolutions(),
  }
}

export interface ToolWizardOptions {
  configPath?: string
  stateDir?: string
  yes?: boolean
  dryRun?: boolean
  owner?: string
}

export function runToolInitWizard(opts: ToolWizardOptions = {}): {
  configPath: string
  written: boolean
  config: Record<string, unknown>
  environment: DetectedToolEnvironment
} {
  const paths = resolveMecPaths({ stateDir: opts.stateDir })
  const configPath = resolve(opts.configPath ?? paths.configPath)
  const environment = detectToolEnvironment({ binDir: paths.binDir })

  let existing: Record<string, unknown> = {}
  if (existsSync(configPath)) {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid existing Core configuration')
    existing = parsed as Record<string, unknown>
  }

  const tools = existing.tools && typeof existing.tools === 'object' ? existing.tools as Record<string, unknown> : {}
  // Keep historical evidence for choices generated by older wizards, even
  // when the current wizard deliberately no longer probes that program.
  const previousDetections = tools.detectedBinaries && typeof tools.detectedBinaries === 'object' ? tools.detectedBinaries : {}
  const nextConfig: Record<string, unknown> = {
    ...existing,
    owner: opts.owner ?? (typeof existing.owner === 'string' ? existing.owner : 'owner'),
    stateDir: paths.stateDir,
    runtime: {
      ...(existing.runtime && typeof existing.runtime === 'object' ? existing.runtime as Record<string, unknown> : {}),
      defaultSandboxTier: environment.recommendedSandboxTier,
    },
    packs: {
      // A connector-only configuration must remain eligible for the host's
      // compatibility handling. An explicit list, including [], always wins.
      ...(existing.connectors ? {} : { enabled: environment.recommendedPacks }),
      ...(existing.packs && typeof existing.packs === 'object' ? existing.packs as Record<string, unknown> : {}),
    },
    tools: {
      ...tools,
      capture_active_window: { defaultPolicy: 'require_approval' },
      detectedBinaries: { ...previousDetections, ...environment.binaries },
    },
    initializedAt: new Date().toISOString(),
  }

  if (!opts.dryRun) {
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
    writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  return { configPath, written: !opts.dryRun, config: nextConfig, environment }
}

export function parseInitWizardArgs(argv: readonly string[]): ToolWizardOptions {
  const opts: ToolWizardOptions = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--yes' || a === '-y' || a === '--non-interactive') opts.yes = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--config' && argv[i + 1]) { opts.configPath = argv[i + 1]; i += 1 }
    else if (a?.startsWith('--config=')) opts.configPath = a.slice('--config='.length)
    else if (a === '--state-dir' && argv[i + 1]) { opts.stateDir = argv[i + 1]; i += 1 }
    else if (a?.startsWith('--state-dir=')) opts.stateDir = a.slice('--state-dir='.length)
    else if (a === '--owner' && argv[i + 1]) { opts.owner = argv[i + 1]; i += 1 }
    else if (a?.startsWith('--owner=')) opts.owner = a.slice('--owner='.length)
  }
  return opts
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const res = runToolInitWizard(parseInitWizardArgs(process.argv.slice(2)))
  console.log(JSON.stringify(res, null, 2))
}
