import { readMecEnv } from '../../bootstrap/legacy-compat.ts'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { EgressBroker } from '../../security/egress-broker.ts'
import { normalizeWorkspacePermission, type RuntimeStartInput, type SandboxTier, type WorkspacePermission } from '../adapter.ts'
import {
  assertDeterministicCanaryProbe,
  buildCodexSandboxSpec,
  buildLinuxBwrapSandboxSpec,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../sandbox.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import { resolveCodexApprovalPolicy } from './protocol.ts'

export interface CodexLaunchSpec {
  cwd: string
  tempDir: string
  approvalPolicy: 'never' | 'on-request' | 'on-failure' | 'untrusted'
  wrapWithSeatbelt: boolean
  platform: NodeJS.Platform
  spec: ReturnType<typeof buildCodexSandboxSpec>
  spawnCmd: string
  spawnArgs: string[]
  spawnEnv: Record<string, string>
  bearerToken?: string
  extInput: RuntimeStartInput & {
    mcpBearerToken?: string
    mcpServerUrl?: string
    mcpPort?: number
    egressBroker?: EgressBroker
    providerHost?: string
    apiKeyVaultKey?: string
  }
}

export function codexCanaryCacheKey(
  command: string,
  tier: SandboxTier,
  cwd?: string,
  workBrainDir?: string,
  homeDir?: string,
): string {
  return `${command}|${tier}|${resolve(cwd ?? tmpdir())}|${workBrainDir ?? ''}|${homeDir ?? ''}`
}

export async function prepareCodexSandboxLaunch(opts: {
  runtimeId: string
  input: RuntimeStartInput
  defaultCommand: string
  defaultWrapWithSeatbelt: boolean
  platformOverride?: NodeJS.Platform
  defaultMcpServerUrl?: string
  defaultEgressBroker?: EgressBroker
  defaultProviderHost?: string
  defaultApiKeyVaultKey?: string
  binaryResolver: SandboxBinaryResolver
  probeRunner?: SandboxCommandRunner
  verifiedCanaryKeys: Map<string, number>
}): Promise<CodexLaunchSpec> {
  const {
    runtimeId,
    input,
    defaultCommand,
    defaultWrapWithSeatbelt,
    platformOverride,
    defaultMcpServerUrl,
    defaultEgressBroker,
    defaultProviderHost,
    defaultApiKeyVaultKey,
    binaryResolver,
    probeRunner,
    verifiedCanaryKeys,
  } = opts

  const cwd = resolve(input.worktreePath ?? input.cwd)
  const tempDir = mkdtempSync(join(tmpdir(), 'aiu-codex-'))
  const sessionHomeDir = input.isolatedHomeDir ? resolve(input.isolatedHomeDir) : join(tempDir, 'home')
  const sessionTmpDir = input.sessionTmpDir ? resolve(input.sessionTmpDir) : join(tempDir, 'tmp')
  mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

  const command = input.command ?? defaultCommand
  const normalizedPerm = normalizeWorkspacePermission(input.workspacePermission)
  const approvalPolicy: WorkspacePermission extends never ? never : 'never' | 'on-request' | 'on-failure' | 'untrusted' =
    resolveCodexApprovalPolicy(normalizedPerm)
  const wrapWithSeatbelt = input.wrapWithSeatbelt ?? defaultWrapWithSeatbelt
  const platform = platformOverride ?? process.platform
  const outerKernelSandbox = (platform === 'darwin' && wrapWithSeatbelt) || platform === 'linux'
  const extInput = input as CodexLaunchSpec['extInput']
  const egressSessionToken =
    input.egressSessionToken ??
    readMecEnv(input.envAllowlist, 'MEC_SESSION_TOKEN') ??
    readMecEnv(input.envAllowlist, 'MEC_MCP_SESSION_TOKEN')
  const mcpUrl = extInput.mcpServerUrl ?? (extInput.mcpPort ? `http://127.0.0.1:${extInput.mcpPort}/mcp` : defaultMcpServerUrl)
  const bearerToken = extInput.mcpBearerToken ?? egressSessionToken
  const rawExtra = [...(input.args ?? []), ...(input.commandArgs ?? []), 'app-server', '--stdio', ...(input.extraArgs ?? [])]
  const hasMcpConfigArg = rawExtra.some(a => a.includes('mcp_servers.'))
  const mcpConfigArgs = mcpUrl && !hasMcpConfigArg
    ? ['-c', `mcp_servers.mec-core.url=${JSON.stringify(mcpUrl)}`, ...(bearerToken ? ['-c', 'mcp_servers.mec-core.bearer_token_env_var="MEC_MCP_SESSION_TOKEN"'] : [])]
    : []
  const effectiveEnvAllowlist = bearerToken
    ? { ...(input.envAllowlist ?? {}), MEC_MCP_SESSION_TOKEN: bearerToken }
    : input.envAllowlist

  let spec: ReturnType<typeof buildCodexSandboxSpec>
  let spawnCmd: string
  let spawnArgs: string[]
  let spawnEnv: Record<string, string>
  try {
    spec = buildCodexSandboxSpec({
      command,
      cwd,
      sandboxTier: input.sandboxTier,
      workBrainDir: input.workBrainDir,
      homeDir: input.homeDir,
      codexHomeDir: input.codexHomeDir,
      isolatedHomeDir: sessionHomeDir,
      sessionTmpDir,
      udsProxySocketPath: input.udsProxySocketPath,
      loopbackProxyPort: input.loopbackProxyPort,
      caCertPath: input.caCertPath,
      egressSessionToken,
      outerKernelSandbox,
      workspacePermission: normalizedPerm,
      model: input.model,
      maxSensitivity: input.maxSensitivity,
      extraReadAllowlist: input.extraReadAllowlist,
      extraArgs: [...rawExtra, ...mcpConfigArgs],
      envAllowlist: effectiveEnvAllowlist,
      baseEnv: input.baseEnv,
    })

    const cacheKey = codexCanaryCacheKey(command, input.sandboxTier, cwd, input.workBrainDir, input.homeDir)
    const recentAt = verifiedCanaryKeys.get(cacheKey)
    const canaryFresh = recentAt !== undefined && Date.now() - recentAt < 30_000

    if (!input.skipCanary && !canaryFresh) {
      await assertDeterministicCanaryProbe({
        runtimeId: 'codex',
        sandboxTier: input.sandboxTier,
        command: spec.command,
        cwd,
        workBrainDir: input.workBrainDir,
        homeDir: input.homeDir,
        env: input.baseEnv,
        runner: probeRunner,
        binaryResolver,
        wrapWithSeatbelt,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        platform,
      })
      verifiedCanaryKeys.set(cacheKey, Date.now())
    }

    if (platform === 'linux') {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd,
        command: spec.command,
        args: spec.args,
        homeDir: input.homeDir,
        workBrainDir: input.workBrainDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: input.udsProxySocketPath,
        loopbackProxyPort: input.loopbackProxyPort,
        caCertPath: input.caCertPath,
        egressSessionToken,
        extraReadAllowlist: [
          ...(input.extraReadAllowlist ?? []),
          spec.codexHomeDir,
        ],
        readOnly: spec.sandboxMode === 'read-only',
        maxSensitivity: input.maxSensitivity,
        runtimeId,
        envAllowlist: effectiveEnvAllowlist,
        baseEnv: input.baseEnv,
        binaryResolver,
      })
      spawnCmd = bwrapSpec.bwrapBinary
      spawnArgs = bwrapSpec.args
      spawnEnv = { ...spec.env, ...bwrapSpec.env }
    } else if (platform === 'darwin' && wrapWithSeatbelt) {
      const seatbeltPath =
        binaryResolver('/usr/bin/sandbox-exec', input.baseEnv) ??
        binaryResolver('sandbox-exec', input.baseEnv)
      if (!seatbeltPath) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId,
          tier: input.sandboxTier,
          detail: 'macOS sandbox-exec binary is unavailable for Codex outer sandbox',
        })
      }
      spawnCmd = seatbeltPath
      spawnArgs = ['-p', spec.seatbeltProfile, spec.command, ...spec.args]
      spawnEnv = spec.env
    } else if (platform === 'darwin' && !wrapWithSeatbelt) {
      spawnCmd = spec.command
      spawnArgs = spec.args
      spawnEnv = spec.env
    } else {
      throw new RuntimeSandboxError('sandbox_unavailable', {
        runtimeId,
        tier: input.sandboxTier,
        detail: `No OS sandbox available for Codex on platform '${platform}'`,
      })
    }
    const placeholderApiKey = `mec-placeholder-openai-${input.sessionId}`
    spawnEnv.OPENAI_API_KEY = placeholderApiKey
    if (bearerToken) spawnEnv.MEC_MCP_SESSION_TOKEN = bearerToken
    const broker = extInput.egressBroker ?? defaultEgressBroker
    if (broker) {
      const hostPattern = extInput.providerHost ?? defaultProviderHost ?? 'api.openai.com'
      const vaultKey = extInput.apiKeyVaultKey ?? defaultApiKeyVaultKey ?? 'OPENAI_API_KEY'
      broker.registerCredentialRule({ id: `codex-auth-${input.sessionId}`, hostPattern, vaultKey, placeholderValue: placeholderApiKey, sourceHeader: 'authorization', targetHeader: 'authorization', headerPrefix: 'Bearer ' })
    }
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true })
    throw err
  }

  return {
    cwd,
    tempDir,
    approvalPolicy,
    wrapWithSeatbelt,
    platform,
    spec,
    spawnCmd,
    spawnArgs,
    spawnEnv,
    bearerToken,
    extInput,
  }
}
