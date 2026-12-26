import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RuntimeSandboxError } from '../../runtime/sandbox-error.ts'
import { buildLinuxBwrapSandboxSpec, buildSrtSandboxSpec } from '../../runtime/sandbox/srt-and-bwrap.ts'
import { buildSeatbeltProfile } from '../../runtime/sandbox/seatbelt.ts'
import { sanitizeChildEnv, type SandboxBinaryResolver } from '../../runtime/sandbox/env.ts'
import type { CredentialRule, EgressBroker } from '../../security/egress-broker.ts'
import type { SecretVault } from '../../security/vault.ts'
import type { NormalizedMcpStdioServerConfig } from './config.ts'

export interface McpStdioSpawnSpec {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  cleanupDirs: string[]
  credentialRules?: CredentialRule[]
  egressSessionToken?: string
}

export function buildMcpStdioSpawnSpec(
  config: NormalizedMcpStdioServerConfig,
  opts: {
    baseEnv?: NodeJS.ProcessEnv
    binaryResolver?: SandboxBinaryResolver
    vault?: SecretVault
    egressBroker?: EgressBroker
    egressSessionToken?: string
    platform?: NodeJS.Platform
  } = {},
): McpStdioSpawnSpec {
  const cwd = resolve(config.cwd ?? process.cwd())
  const baseEnv = opts.baseEnv ?? process.env
  const platform = opts.platform ?? process.platform
  const proxyOverlay: Record<string, string> = {}
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const val = config.proxyEnv?.[key] ?? config.env[key] ?? baseEnv[key]
    if (typeof val === 'string' && val.length > 0) proxyOverlay[key] = val
  }

  const placeholderEnv: Record<string, string> = {}
  const credentialRules: CredentialRule[] = []
  const allowedDomains = config.allowedDomains ?? []
  if (config.envSecretRefs) {
    const targetHosts = allowedDomains.length > 0 ? allowedDomains : ['mcp.local']
    for (const [envKey, vaultKey] of Object.entries(config.envSecretRefs)) {
      const placeholder = `mec-placeholder-mcp-${config.id}-${envKey}`
      placeholderEnv[envKey] = placeholder
      for (const hostPattern of targetHosts) {
        const rule: CredentialRule = {
          id: `mcp-${config.id}-${envKey}-${hostPattern}`,
          hostPattern,
          vaultKey,
          placeholderValue: placeholder,
          sourceHeader: 'authorization',
          targetHeader: 'authorization',
          headerPrefix: 'Bearer ',
        }
        credentialRules.push(rule)
        opts.egressBroker?.registerCredentialRule(rule)
      }
    }
  }

  const hasEgressDomains = Boolean(opts.egressBroker && allowedDomains.length > 0)
  let egressSessionToken = opts.egressSessionToken
  if (!egressSessionToken && opts.egressBroker && (hasEgressDomains || credentialRules.length > 0)) {
    try {
      egressSessionToken = opts.egressBroker.mintSessionToken({
        toolName: `mcp:${config.id}`,
        allowedDomains,
        egressAllowedSecrets: Object.values(config.envSecretRefs ?? {}),
        maxSensitivity: config.sensitivityCeiling === 'l4' ? 'normal' : config.sensitivityCeiling,
        ttlMs: 300_000,
      })
    } catch { /* broker without sessionTokenSecret */ }
  }
  if (config.allowNetwork && allowedDomains.length > 0 && (!hasEgressDomains || !egressSessionToken)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: `mcp:${config.id}`, detail: 'Domain-scoped networking requires an authenticated egress broker',
    })
  }
  const loopbackProxyPort = hasEgressDomains ? (opts.egressBroker?.loopbackPort ?? undefined) : undefined
  const udsProxySocketPath = hasEgressDomains ? opts.egressBroker?.socketPath : undefined
  const caCertPath = hasEgressDomains ? (opts.egressBroker?.caCertPath ?? undefined) : undefined
  const cleanupDirs: string[] = []
  const envAllowlist = { ...config.env, ...proxyOverlay, ...(egressSessionToken ? { MEC_SESSION_TOKEN: egressSessionToken } : {}) }

  if (config.sandbox === 'srt') {
    const tempDir = mkdtempSync(join(tmpdir(), `aiu-mcp-srt-${config.id}-`))
    cleanupDirs.push(tempDir)
    const srtSpec = buildSrtSandboxSpec({
      cwd,
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      allowWrite: !config.readOnly,
      ...(hasEgressDomains ? {} : { extraDeniedDomains: ['*'] }),
      sandboxTier: 'srt',
      sessionTmpDir: tempDir,
      runtimeId: `mcp:${config.id}`,
      envAllowlist,
      baseEnv,
      binaryResolver: opts.binaryResolver,
    })
    const settingsPath = join(tempDir, 'srt-settings.json')
    writeFileSync(settingsPath, srtSpec.settingsJson, 'utf8')
    return {
      command: srtSpec.srtBinary,
      args: ['--settings', settingsPath, config.command, ...config.args],
      cwd,
      env: { ...srtSpec.env, ...placeholderEnv },
      cleanupDirs,
      ...(credentialRules.length > 0 ? { credentialRules } : {}),
      ...(egressSessionToken ? { egressSessionToken } : {}),
    }
  }

  if (config.sandbox === 'seatbelt' && platform === 'linux') {
    const tempDir = mkdtempSync(join(tmpdir(), `aiu-mcp-bwrap-${config.id}-`))
    cleanupDirs.push(tempDir)
    const bwrapSpec = buildLinuxBwrapSandboxSpec({
      cwd,
      command: config.command,
      args: config.args,
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      sessionTmpDir: tempDir,
      udsProxySocketPath,
      loopbackProxyPort,
      caCertPath,
      egressSessionToken,
      readOnly: config.readOnly,
      runtimeId: `mcp:${config.id}`,
      envAllowlist,
      baseEnv,
      binaryResolver: opts.binaryResolver,
    })
    return {
      command: bwrapSpec.bwrapBinary,
      args: bwrapSpec.args,
      cwd,
      env: { ...bwrapSpec.env, ...placeholderEnv },
      cleanupDirs,
      ...(credentialRules.length > 0 ? { credentialRules } : {}),
      ...(egressSessionToken ? { egressSessionToken } : {}),
    }
  }

  const env = sanitizeChildEnv({
    baseEnv,
    envAllowlist,
    udsProxySocketPath,
    loopbackProxyPort,
    caCertPath,
    egressSessionToken,
    runtimeId: `mcp:${config.id}`,
    tier: config.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
  })

  if (config.sandbox === 'seatbelt') {
    const sandboxExec = (opts.binaryResolver ?? ((bin) => (existsSync(bin) ? bin : null)))('/usr/bin/sandbox-exec')
    if (!sandboxExec) {
      throw new RuntimeSandboxError('sandbox_unavailable', {
        runtimeId: `mcp:${config.id}`,
        tier: config.readOnly ? 'seatbelt_ro' : 'seatbelt_rw',
        detail: '/usr/bin/sandbox-exec not available for MCP stdio seatbelt wrapper',
      })
    }
    const tempDir = mkdtempSync(join(tmpdir(), `aiu-mcp-sb-${config.id}-`))
    cleanupDirs.push(tempDir)
    const profile = buildSeatbeltProfile({
      homeDir: config.homeDir,
      workBrainDir: config.workBrainDir,
      caCertPath,
      extraAllowRead: [cwd],
      readOnly: config.readOnly,
      writableRoots: config.readOnly ? [] : [cwd],
      sessionTmpDir: tempDir,
      udsProxySocketPath,
      loopbackProxyPort,
      allowNetwork: false,
    })
    const profilePath = join(tempDir, 'mcp.sb')
    writeFileSync(profilePath, profile, 'utf8')
    return {
      command: sandboxExec,
      args: ['-f', profilePath, config.command, ...config.args],
      cwd,
      env: { ...env, ...placeholderEnv },
      cleanupDirs,
      ...(credentialRules.length > 0 ? { credentialRules } : {}),
      ...(egressSessionToken ? { egressSessionToken } : {}),
    }
  }

  return {
    command: config.command,
    args: [...config.args],
    cwd,
    env: { ...env, ...placeholderEnv },
    cleanupDirs,
    ...(credentialRules.length > 0 ? { credentialRules } : {}),
    ...(egressSessionToken ? { egressSessionToken } : {}),
  }
}
