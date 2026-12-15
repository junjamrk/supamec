import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RuntimeSensitivity, SandboxTier, WorkspacePermission } from '../adapter.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import {
  buildSanitizedClaudeSpawnSpec,
  buildSanitizedCodexSpawnSpec,
  materializeIsolatedCodexHome,
  purgeShadowMemoryFiles,
} from '../shadow-memory.ts'
import {
  assertNoNestedSandbox,
  assertSensitivityAllowed,
  buildLoopbackProxyEnvOverrides,
  dedupePaths,
  sanitizeChildEnv,
} from './env.ts'
import { buildHomeReadBlocklist, buildSeatbeltProfile } from './seatbelt.ts'

export interface CodexSandboxSpec {
  command: string
  args: string[]
  env: Record<string, string>
  sandboxMode: 'read-only' | 'workspace-write'
  innerSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  codexHomeDir: string
  allowlistedDirs: string[]
  blockedDirs: string[]
  deniedDomains: string[]
  seatbeltProfile: string
}

export interface ClaudeSandboxSpec {
  command: string
  args: string[]
  env: Record<string, string>
  permissionMode: 'dontAsk' | 'acceptEdits' | 'default'
  settingsJson: string
  settings: {
    autoMemoryEnabled: false
    sandbox: {
      enabled: boolean
      autoAllowBashIfSandboxed: boolean
    }
    permissions: {
      allow: string[]
      deny: string[]
    }
  }
  allowlistedDirs: string[]
  blockedDirs: string[]
  deniedDomains: string[]
  seatbeltProfile: string
}

export function buildCodexSandboxSpec(opts: {
  command?: string
  cwd: string
  sandboxTier: SandboxTier
  workBrainDir?: string
  homeDir?: string
  codexHomeDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  egressSessionToken?: string
  outerKernelSandbox?: boolean
  workspacePermission?: WorkspacePermission
  model?: string
  maxSensitivity?: RuntimeSensitivity
  extraReadAllowlist?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraArgs?: readonly string[]
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
}): CodexSandboxSpec {
  assertNoNestedSandbox('codex', opts.sandboxTier, opts.baseEnv)
  assertSensitivityAllowed('codex', opts.sandboxTier, opts.maxSensitivity)
  if (opts.sandboxTier === 'microvm' || opts.sandboxTier === 'ssh_remote') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'codex',
      tier: opts.sandboxTier,
      detail: `Unsupported sandboxTier ${opts.sandboxTier} for native codex adapter`,
    })
  }

  const homeDir = resolve(opts.homeDir ?? homedir())
  const blocklist = buildHomeReadBlocklist({
    homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId: 'codex',
    sandboxTier: opts.sandboxTier,
  })

  const codexHomeDir = resolve(
    opts.codexHomeDir ?? join(homeDir, '.mec', 'codex-home'),
  )
  materializeIsolatedCodexHome({
    isolatedHomeDir: codexHomeDir,
    sourceCodexHomeDir: join(homeDir, '.codex'),
    purgeShadowMemory: true,
    purgeMode: 'delete',
  })
  purgeShadowMemoryFiles(codexHomeDir, { mode: 'delete' })

  const sandboxMode: 'read-only' | 'workspace-write' =
    opts.sandboxTier === 'seatbelt_ro' || opts.workspacePermission === 'read_only'
      ? 'read-only'
      : 'workspace-write'

  // When outer kernel Seatbelt/bwrap wraps Codex, disable conflicting inner Seatbelt nesting
  // (`danger-full-access`) while keeping approval_policy and outer kernel sandbox enforcement.
  const innerSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access' =
    opts.outerKernelSandbox === true ? 'danger-full-access' : sandboxMode

  const allowlistedDirs = dedupePaths([
    opts.cwd,
    ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []),
  ])

  const preArgs: string[] = [
    '-c',
    `sandbox_mode="${innerSandboxMode}"`,
    ...(opts.model ? ['-c', `model=${JSON.stringify(opts.model)}`] : []),
    ...(blocklist.workBrainDir ? ['--add-dir', blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []).flatMap((d) => ['--add-dir', resolve(d)]),
  ]

  const proxyOverrides = buildLoopbackProxyEnvOverrides({
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    udsProxySocketPath: opts.udsProxySocketPath,
    runtimeId: 'codex',
    tier: opts.sandboxTier,
  })

  const sanitizedBase = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    runtimeId: 'codex',
    tier: opts.sandboxTier,
  })

  const spawnSpec = buildSanitizedCodexSpawnSpec({
    codexHomeDir,
    extraArgs: [...preArgs, ...(opts.extraArgs ?? [])],
    extraEnv: {
      ...(opts.envAllowlist ?? {}),
      ...proxyOverrides,
      ...(opts.isolatedHomeDir ? { HOME: resolve(opts.isolatedHomeDir) } : {}),
      ...(opts.sessionTmpDir ? { TMPDIR: resolve(opts.sessionTmpDir) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const seatbeltProfile = buildSeatbeltProfile({
    cwd: opts.cwd,
    homeDir,
    isolatedHomeDir: opts.isolatedHomeDir,
    workBrainDir: blocklist.workBrainDir ?? undefined,
    codexHomeDir,
    caCertPath: opts.caCertPath,
    extraAllowRead: opts.extraReadAllowlist,
    readOnly: sandboxMode === 'read-only',
    writableRoots:
      sandboxMode === 'workspace-write'
        ? [...allowlistedDirs, ...(opts.isolatedHomeDir ? [opts.isolatedHomeDir] : []), codexHomeDir]
        : [],
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    loopbackProxyPort: opts.loopbackProxyPort,
  })

  return {
    command: opts.command ?? 'codex',
    args: spawnSpec.args,
    env: spawnSpec.env,
    sandboxMode,
    innerSandboxMode,
    codexHomeDir,
    allowlistedDirs,
    blockedDirs: blocklist.blockedDirs,
    deniedDomains: [...(opts.isolatedDomainExclusions ?? [])],
    seatbeltProfile,
  }
}

export function buildClaudeSandboxSpec(opts: {
  command?: string
  cwd: string
  sandboxTier: SandboxTier
  workBrainDir?: string
  homeDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  udsProxySocketPath?: string
  loopbackProxyPort?: number
  caCertPath?: string
  egressSessionToken?: string
  outerKernelSandbox?: boolean
  workspacePermission?: WorkspacePermission
  model?: string
  nativeSessionId?: string
  forkSessionId?: string
  systemPrompt?: string
  runtimeConfigFiles?: readonly string[]
  mcpConfigPath?: string
  maxSensitivity?: RuntimeSensitivity
  extraReadAllowlist?: readonly string[]
  isolatedDomainExclusions?: readonly string[]
  extraArgs?: readonly string[]
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
}): ClaudeSandboxSpec {
  assertNoNestedSandbox('claude', opts.sandboxTier, opts.baseEnv)
  assertSensitivityAllowed('claude', opts.sandboxTier, opts.maxSensitivity)
  if (opts.sandboxTier === 'microvm' || opts.sandboxTier === 'ssh_remote') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'claude',
      tier: opts.sandboxTier,
      detail: `Unsupported sandboxTier ${opts.sandboxTier} for native claude adapter`,
    })
  }

  const homeDir = resolve(opts.homeDir ?? homedir())
  const blocklist = buildHomeReadBlocklist({
    homeDir,
    cwd: opts.cwd,
    workBrainDir: opts.workBrainDir,
    extraReadAllowlist: opts.extraReadAllowlist,
    runtimeId: 'claude',
    sandboxTier: opts.sandboxTier,
  })

  const isReadOnly = opts.sandboxTier === 'seatbelt_ro' || opts.workspacePermission === 'read_only'
  const permissionMode: 'dontAsk' | 'acceptEdits' | 'default' = isReadOnly
    ? 'dontAsk'
    : opts.workspacePermission === 'ask'
      ? 'default'
      : 'acceptEdits'

  const denyRules = [...blocklist.claudeDenyRules]
  const pushDenyRule = (rule: string) => {
    if (!denyRules.includes(rule)) denyRules.push(rule)
  }
  // Always restrict WebFetch to enforce EgressBroker mediation
  pushDenyRule('WebFetch')
  pushDenyRule('WebFetch(*)')
  if (isReadOnly) {
    // Under seatbelt_ro, disallow Bash, Glob, Grep, WebFetch, Write, Edit and never autoAllowBashIfSandboxed
    for (const toolRule of ['Bash', 'Bash(*)', 'Glob', 'Glob(*)', 'Grep', 'Grep(*)', 'Write', 'Write(*)', 'Edit', 'Edit(*)']) {
      pushDenyRule(toolRule)
    }
  }

  const settings: ClaudeSandboxSpec['settings'] = {
    autoMemoryEnabled: false,
    sandbox: {
      // Disable conflicting inner macOS Seatbelt nesting when outer kernel sandbox wraps Claude,
      // preserving permissions.deny and autoMemoryEnabled=false.
      enabled: opts.outerKernelSandbox === true ? false : true,
      autoAllowBashIfSandboxed: !isReadOnly,
    },
    permissions: {
      allow: blocklist.claudeAllowRules,
      deny: denyRules,
    },
  }
  const settingsJson = JSON.stringify(settings)

  const extraArgs = [...(opts.extraArgs ?? [])]
  const hasIncludePartial = extraArgs.includes('--include-partial-messages')
  const sessionResumeOrForkArgs: string[] = opts.forkSessionId
    ? ['--fork-session', opts.forkSessionId]
    : opts.nativeSessionId
      ? ['--resume', opts.nativeSessionId]
      : []

  const cliArgs: string[] = [
    '--print',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    ...(hasIncludePartial ? [] : ['--include-partial-messages']),
    '--permission-mode',
    permissionMode,
    '--settings',
    settingsJson,
    ...(opts.mcpConfigPath ? ['--mcp-config', opts.mcpConfigPath] : []),
    ...(opts.model ? ['--model', opts.model] : []),
    ...sessionResumeOrForkArgs,
    ...(opts.systemPrompt ? ['--system-prompt', opts.systemPrompt] : []),
    ...(blocklist.workBrainDir ? ['--add-dir', blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []).flatMap((d) => ['--add-dir', resolve(d)]),
    ...extraArgs,
  ]

  const proxyOverrides = buildLoopbackProxyEnvOverrides({
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    udsProxySocketPath: opts.udsProxySocketPath,
    runtimeId: 'claude',
    tier: opts.sandboxTier,
  })

  const sanitizedBase = sanitizeChildEnv({
    baseEnv: opts.baseEnv,
    envAllowlist: opts.envAllowlist,
    isolatedHomeDir: opts.isolatedHomeDir,
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    runtimeId: 'claude',
    tier: opts.sandboxTier,
  })

  const spawnSpec = buildSanitizedClaudeSpawnSpec({
    extraArgs: cliArgs,
    extraEnv: {
      ...(opts.envAllowlist ?? {}),
      ...proxyOverrides,
      ...(opts.isolatedHomeDir ? { HOME: resolve(opts.isolatedHomeDir) } : {}),
      ...(opts.sessionTmpDir ? { TMPDIR: resolve(opts.sessionTmpDir) } : {}),
    },
    baseEnv: sanitizedBase,
  })

  const allowlistedDirs = dedupePaths([
    opts.cwd,
    ...(blocklist.workBrainDir ? [blocklist.workBrainDir] : []),
    ...(opts.extraReadAllowlist ?? []),
  ])

  const seatbeltProfile = buildSeatbeltProfile({
    cwd: opts.cwd,
    homeDir,
    isolatedHomeDir: opts.isolatedHomeDir,
    workBrainDir: blocklist.workBrainDir ?? undefined,
    caCertPath: opts.caCertPath,
    extraAllowRead: [...(opts.extraReadAllowlist ?? []), ...(opts.runtimeConfigFiles ?? [])],
    readOnly: isReadOnly,
    writableRoots:
      !isReadOnly
        ? [...allowlistedDirs, ...(opts.isolatedHomeDir ? [opts.isolatedHomeDir] : [])]
        : [],
    sessionTmpDir: opts.sessionTmpDir,
    udsProxySocketPath: opts.udsProxySocketPath,
    loopbackProxyPort: opts.loopbackProxyPort,
  })

  return {
    command: opts.command ?? 'claude',
    args: spawnSpec.args,
    env: spawnSpec.env,
    permissionMode,
    settingsJson,
    settings,
    allowlistedDirs,
    blockedDirs: blocklist.blockedDirs,
    deniedDomains: [...(opts.isolatedDomainExclusions ?? [])],
    seatbeltProfile,
  }
}
