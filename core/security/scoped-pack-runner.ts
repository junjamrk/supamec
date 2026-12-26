import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LEGACY_STATE_DIR_NAME } from '../storage/legacy-state-migration.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import {
  buildLoopbackProxyEnvOverrides,
  defaultSandboxCommandRunner,
  sanitizeChildEnv,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../runtime/sandbox/env.ts'
import { runSandboxedCommand, type RunSandboxedCommandResult } from '../runtime/sandbox/srt-and-bwrap.ts'
import {
  EgressBroker,
  type ConnectTunnelHandler,
  type CredentialRule,
  type DnsResolver,
  type UpstreamHandler,
} from './egress-broker.ts'
import { signSessionToken } from './session-token.ts'
import type { SecretVault } from './vault.ts'

export interface ScopedPackRunnerOptions {
  packId: string
  command: string
  args?: readonly string[]
  packAuthorizedDomains: readonly string[]
  cwd?: string
  homeDir?: string
  readOnly?: boolean
  writableRoots?: readonly string[]
  packStateDirs?: readonly string[]
  extraDenyRead?: readonly string[]
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
  timeoutMs?: number
  vault?: SecretVault
  credentialRules?: readonly CredentialRule[]
  egressBroker?: EgressBroker
  sessionTokenSecret?: string
  upstreamHandler?: UpstreamHandler
  connectHandler?: ConnectTunnelHandler
  dnsResolver?: DnsResolver
  checkDnsPrivateIp?: boolean
  binaryResolver?: SandboxBinaryResolver
  commandRunner?: SandboxCommandRunner
  platform?: NodeJS.Platform
}

export interface ScopedPackCommandResult extends RunSandboxedCommandResult {
  packId: string
  packAuthorizedDomains: readonly string[]
  auditLog: ReturnType<EgressBroker['getAuditLog']>
}

function buildSensitiveVaultAndDbDenyPaths(homeDir: string): string[] {
  const out: string[] = []
  for (const rel of ['.mec', LEGACY_STATE_DIR_NAME] as const) {
    const dir = join(resolve(homeDir), rel)
    out.push(
      dir,
      join(dir, 'vault.enc.json'),
      join(dir, 'vault.master.key'),
      join(dir, 'super-agent.sqlite'),
      join(dir, 'super-agent.sqlite-wal'),
      join(dir, 'super-agent.sqlite-shm'),
    )
  }
  return out
}

export function createScopedPackEgressBroker(opts: {
  socketPath: string
  packAuthorizedDomains: readonly string[]
  caCertDir?: string
  vault?: SecretVault
  credentialRules?: readonly CredentialRule[]
  sessionTokenSecret?: string
  upstreamHandler?: UpstreamHandler
  connectHandler?: ConnectTunnelHandler
  dnsResolver?: DnsResolver
  checkDnsPrivateIp?: boolean
}): EgressBroker {
  const domains = opts.packAuthorizedDomains.map(d => d.trim()).filter(Boolean)
  if (domains.length === 0) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'scoped-pack-runner',
      tier: 'seatbelt_ro',
      detail: 'Scoped pack EgressBroker requires non-empty packAuthorizedDomains',
    })
  }
  return new EgressBroker({
    socketPath: opts.socketPath,
    allowedDomains: [],
    packAuthorizedDomains: domains,
    isolatedDomainExclusions: [],
    ...(opts.caCertDir ? { caCertDir: opts.caCertDir } : {}),
    ...(opts.vault ? { vault: opts.vault } : {}),
    ...(opts.credentialRules ? { credentialRules: opts.credentialRules } : {}),
    ...(opts.sessionTokenSecret ? { sessionTokenSecret: opts.sessionTokenSecret } : {}),
    requireSessionToken: Boolean(opts.sessionTokenSecret || opts.credentialRules?.length),
    ...(opts.upstreamHandler ? { upstreamHandler: opts.upstreamHandler } : {}),
    ...(opts.connectHandler ? { connectHandler: opts.connectHandler } : {}),
    ...(opts.dnsResolver ? { dnsResolver: opts.dnsResolver } : {}),
    ...(opts.checkDnsPrivateIp !== undefined ? { checkDnsPrivateIp: opts.checkDnsPrivateIp } : {}),
  })
}

export function buildScopedPackChildEnv(opts: {
  packId: string
  readOnly?: boolean
  homeDir?: string
  isolatedHomeDir?: string
  sessionTmpDir?: string
  loopbackProxyPort?: number
  udsProxySocketPath?: string
  caCertPath?: string
  egressSessionToken?: string
  envAllowlist?: Readonly<Record<string, string>>
  baseEnv?: NodeJS.ProcessEnv
}): Record<string, string> {
  const tier = opts.readOnly === false ? 'seatbelt_rw' : 'seatbelt_ro'
  const proxyEnv = buildLoopbackProxyEnvOverrides({
    loopbackProxyPort: opts.loopbackProxyPort,
    udsProxySocketPath: opts.udsProxySocketPath,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    runtimeId: `pack:${opts.packId}`,
    tier,
  })
  return {
    ...sanitizeChildEnv({
      baseEnv: opts.baseEnv,
      envAllowlist: opts.envAllowlist,
      isolatedHomeDir: opts.isolatedHomeDir,
      sessionTmpDir: opts.sessionTmpDir,
      udsProxySocketPath: opts.udsProxySocketPath,
      loopbackProxyPort: opts.loopbackProxyPort,
      caCertPath: opts.caCertPath,
      egressSessionToken: opts.egressSessionToken,
      runtimeId: `pack:${opts.packId}`,
      tier,
    }),
    ...proxyEnv,
  }
}

/**
 * Executes a pack CLI inside a narrow Seatbelt/bwrap sandbox with zero `~/.mec/vault*`
 * or `super-agent.sqlite*` access and an `EgressBroker` locked strictly to `packAuthorizedDomains`.
 */
export async function runScopedPackCommand(
  opts: ScopedPackRunnerOptions,
): Promise<ScopedPackCommandResult> {
  const packId = opts.packId.trim()
  if (!packId) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'scoped-pack-runner',
      tier: 'seatbelt_ro',
      detail: 'packId must be non-empty',
    })
  }
  const domains = opts.packAuthorizedDomains.map(d => d.trim()).filter(Boolean)
  if (domains.length === 0) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: `pack:${packId}`,
      tier: opts.readOnly === false ? 'seatbelt_rw' : 'seatbelt_ro',
      detail: `Pack '${packId}' must declare packAuthorizedDomains`,
    })
  }
  if (!opts.command.trim() || /[\r\n\0]/u.test(opts.command)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: `pack:${packId}`,
      tier: opts.readOnly === false ? 'seatbelt_rw' : 'seatbelt_ro',
      detail: `Invalid scoped pack command: '${opts.command}'`,
    })
  }

  const homeDir = resolve(opts.homeDir ?? homedir())
  const cwd = resolve(opts.cwd ?? process.cwd())
  const readOnly = opts.readOnly !== false
  const tempDir = mkdtempSync(join(tmpdir(), `aiu-pack-${packId}-`))
  const caCertDir = join(tempDir, 'certs')
  const socketPath = join(tempDir, 'egress.sock')
  const secret = opts.sessionTokenSecret ?? randomBytes(24).toString('hex')
  const ownsBroker = !opts.egressBroker

  const broker = opts.egressBroker ?? createScopedPackEgressBroker({
    socketPath,
    packAuthorizedDomains: domains,
    caCertDir,
    vault: opts.vault,
    credentialRules: opts.credentialRules,
    sessionTokenSecret: secret,
    upstreamHandler: opts.upstreamHandler,
    connectHandler: opts.connectHandler,
    dnsResolver: opts.dnsResolver,
    checkDnsPrivateIp: opts.checkDnsPrivateIp,
  })

  try {
    let caCertPath = broker.caCertPath ?? undefined
    if (ownsBroker) {
      try {
        caCertPath = broker.writeCaCertFile(caCertDir)
      } catch {
        // best-effort CA write
      }
      await broker.listen().catch(() => undefined)
      try {
        await broker.listenLoopback(0, '127.0.0.1')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'EPERM' && code !== 'EACCES') {
          throw err
        }
      }
    }

    const egressSessionToken = ownsBroker
      ? signSessionToken(
          {
            sessionId: `pack_${packId}_${randomUUID().slice(0, 8)}`,
            runId: `pack_run_${packId}`,
            owner: 'owner',
            maxSensitivity: 'normal',
            allowedTools: [`pack:${packId}`],
            allowedDomains: domains,
            ttlSeconds: Math.max(30, Math.ceil((opts.timeoutMs ?? 20_000) / 1000) + 15),
          },
          secret,
        )
      : broker.mintSessionToken?.({
          toolName: `pack:${packId}`,
          allowedDomains: domains,
          ttlMs: Math.max(30_000, (opts.timeoutMs ?? 20_000) + 15_000),
        })

    const extraAllowRead = (opts.packStateDirs ?? []).filter(p => existsSync(p))
    const extraDenyRead = [
      ...buildSensitiveVaultAndDbDenyPaths(homeDir),
      ...(opts.extraDenyRead ?? []),
    ]
    const envAllowlist: Record<string, string> = {
      ...(opts.envAllowlist ?? {}),
      ...(egressSessionToken ? { MEC_SESSION_TOKEN: egressSessionToken } : {}),
    }
    const baseRunner = opts.commandRunner ?? defaultSandboxCommandRunner
    const wrappedRunner: SandboxCommandRunner = egressSessionToken
      ? (bin, argv, runOpts) => baseRunner(bin, argv, {
          ...runOpts,
          env: { ...(runOpts.env ?? {}), MEC_EGRESS_TOKEN: egressSessionToken },
        })
      : baseRunner

    const res = await runSandboxedCommand({
      cwd,
      command: opts.command,
      args: opts.args,
      homeDir,
      sessionTmpDir: tempDir,
      extraAllowRead,
      extraDenyRead,
      readOnly,
      writableRoots: readOnly ? [] : (opts.writableRoots ?? [cwd]),
      allowNetwork: false,
      loopbackProxyPort: broker.loopbackPort ?? undefined,
      udsProxySocketPath: broker.socketPath,
      caCertPath,
      egressSessionToken,
      envAllowlist,
      baseEnv: opts.baseEnv,
      runtimeId: `pack:${packId}`,
      timeoutMs: opts.timeoutMs,
      binaryResolver: opts.binaryResolver,
      commandRunner: wrappedRunner,
      platform: opts.platform,
    })

    return {
      ...res,
      packId,
      packAuthorizedDomains: domains,
      auditLog: broker.getAuditLog(),
    }
  } finally {
    if (ownsBroker) {
      await broker.close().catch(() => undefined)
    }
    rmSync(tempDir, { recursive: true, force: true })
  }
}
