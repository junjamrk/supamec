import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppPermissionManifest } from './directory-app-manifest.ts'
import type { AppProcessState } from '../proactivity/scheduler/decision-log.ts'
import type { SourceItemLifecycleStatus, SourceItemSchema } from '../connectors/declarative-source-schema.ts'
import type { TypedDecisionResult } from '../outbound/reviewer.ts'
import type { TypedDecisionSpec } from '../reading/decision.ts'
import { diffGrant } from './app-grants.ts'
import { validateAppDirectory, type DirectoryFileEntry } from './directory-app-manifest.ts'
import { buildLinuxBwrapSandboxSpec } from '../runtime/sandbox/srt-and-bwrap.ts'
import { buildSeatbeltProfile } from '../runtime/sandbox/seatbelt.ts'
import { sanitizeChildEnv, type SandboxBinaryResolver } from '../runtime/sandbox/env.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { AppWriteRequest } from './app-outbound-writes.ts'
import type { AppHostStorage, InstalledDirectoryAppRecord } from './app-storage.ts'

const WORKER_TOKEN_TTL_MS = 30 * 24 * 3_600_000
export const WORKER_BOOTSTRAP_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'app-worker-bootstrap.mjs')

export interface AppProcessNotification {
  readonly owner: string
  readonly appId: string
  readonly kind: 'crash_restart' | 'circuit_breaker_tripped' | 'integrity_mismatch' | 'action_unknown' | 'app_notify'
  readonly title: string
  readonly body: string
  readonly timestampMs: number
}

export interface AppInboxEmission {
  readonly owner: string
  readonly appId: string
  readonly eventName: string
  readonly summary: string
  readonly status?: SourceItemLifecycleStatus
  readonly ref?: string
  readonly externalId?: string
  readonly revision?: string
  readonly stateDelta?: Readonly<Record<string, unknown>>
  readonly timestampMs: number
}

export interface AppProcessSnapshot {
  readonly appId: string
  readonly state: AppProcessState
  readonly pid: number | null
  readonly crashCount: number
  readonly lastError: string | null
  readonly subscriberCount: number
  readonly lastActivityMs: number
}

export interface AppProcessHostDeps {
  readonly storage: AppHostStorage
  readonly owner: string
  readonly nowMs?: () => number
  readonly idleTimeoutMs?: number
  readonly rpcTimeoutMs?: number
  readonly heartbeatMs?: number
  readonly crashWindowMs?: number
  readonly crashBreakerThreshold?: number
  readonly restartBaseDelayMs?: number
  readonly sandboxMode?: 'seatbelt' | 'none'
  readonly binaryResolver?: SandboxBinaryResolver
  readonly egressBroker?: EgressBroker
  readonly onNotification?: (notice: AppProcessNotification) => void
  readonly onInboxEmit?: (emission: AppInboxEmission) => void
  readonly onIntegrityMismatch?: (appId: string, expectedSha256: string, actualSha256: string) => void
  readonly onError?: (context: string, error: unknown) => void
  readonly onReadSource?: (input: { owner: string; appId: string; sourceId: string; limit?: number }) => Promise<unknown>
  readonly onInvokeAction?: (input: {
    owner: string
    appId: string
    actionId: string
    caller: 'app_ui' | 'chief' | 'app_worker'
    args: Readonly<Record<string, unknown>>
    structuredAmount?: { readonly currency: string; readonly amount: number }
  }) => Promise<unknown>
  /** Sends the one state-changing request an approved action may make. */
  readonly onOutboundWrite?: (appId: string, request: AppWriteRequest) => Promise<unknown>
  readonly onInvokeAgent?: (input: {
    owner: string
    appId: string
    mode?: 'ask' | 'decide'
    prompt?: string
    rubricSpec?: TypedDecisionSpec
  }) => Promise<{ readonly text?: string; readonly decision?: TypedDecisionResult; readonly consumedTokens: number }>
  readonly onRequestPermissions?: (input: {
    owner: string
    appId: string
    requested: Partial<AppPermissionManifest>
    reason: string
  }) => Promise<{ readonly granted: boolean; readonly effectivePermissions: AppPermissionManifest }>
}

export interface AppWorkerSpawnSpec {
  readonly command: string
  readonly args: string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly cleanupDirs: string[]
  readonly egressSessionToken?: string
}

/**
 * Builds an OS-isolated child-process spawn spec for a single `supamec.app.v2` worker. It runs from a private copy of
 * `files`, so what is saved in the app's folder later never becomes part of the version that was started.
 * - macOS: Seatbelt `(deny default)` allowing read-only access ONLY to that copy + Node runtime,
 *   denying `.mec`, `private-brain`, vault, `.ssh`, `.env`, and direct network (`(deny network*)`).
 * - Linux: bubblewrap (`bwrap`) with matching read-only isolation.
 * - Sanitized environment stripping every host secret & token.
 */
export function buildAppWorkerSpawnSpec(
  install: InstalledDirectoryAppRecord,
  files: readonly DirectoryFileEntry[],
  opts: {
    readonly sandboxMode?: 'seatbelt' | 'none'
    readonly binaryResolver?: SandboxBinaryResolver
    readonly egressBroker?: EgressBroker
  } = {},
): AppWorkerSpawnSpec {
  const bootstrapDir = realpathSync(dirname(WORKER_BOOTSTRAP_PATH))
  const sessionTmpDir = mkdtempSync(join(tmpdir(), `supamec-app-${install.appId}-`))
  // Apart from the folder the worker may write to.
  const codeDir = realpathSync(mkdtempSync(join(tmpdir(), `supamec-app-${install.appId}-code-`)))
  const cleanupDirs = [sessionTmpDir, codeDir]
  const appDir = join(codeDir, 'app')
  for (const file of files) {
    mkdirSync(dirname(join(appDir, file.relativePath)), { recursive: true })
    writeFileSync(join(appDir, file.relativePath), file.bytes)
  }

  const allowedDomains = reachableHosts(install.approvedPermissions.egressDomains)
  const hasEgressDomains = Boolean(opts.egressBroker && allowedDomains.length > 0)
  let egressSessionToken: string | undefined
  if (hasEgressDomains && opts.egressBroker) {
    // It lives as long as the process does: the host revokes it when the worker exits.
    egressSessionToken = opts.egressBroker.mintSessionToken({
      toolName: `app:${install.appId}`,
      appEgress: { appId: install.appId },
      allowedDomains,
      egressAllowedSecrets: [],
      maxSensitivity: 'normal',
      ttlMs: WORKER_TOKEN_TTL_MS,
    })
  }

  const loopbackProxyPort = hasEgressDomains ? (opts.egressBroker?.loopbackPort ?? undefined) : undefined
  const udsProxySocketPath = hasEgressDomains ? opts.egressBroker?.socketPath : undefined
  const caCertPath = hasEgressDomains ? (opts.egressBroker?.caCertPath ?? undefined) : undefined
  const nodeArgs = [
    '--no-addons',
    '--max-old-space-size=64',
    ...(hasEgressDomains && loopbackProxyPort !== undefined ? ['--use-env-proxy'] : []),
    WORKER_BOOTSTRAP_PATH,
  ]

  const env = sanitizeChildEnv({
    baseEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'en_US.UTF-8' },
    isolatedHomeDir: sessionTmpDir,
    sessionTmpDir,
    udsProxySocketPath,
    loopbackProxyPort,
    caCertPath,
    egressSessionToken,
    runtimeId: `app:${install.appId}`,
    tier: 'seatbelt_ro',
  })

  const mode = opts.sandboxMode ?? 'seatbelt'
  const resolver = opts.binaryResolver ?? ((bin: string) => (existsSync(bin) ? bin : null))

  if (mode === 'seatbelt' && process.platform === 'darwin') {
    const sandboxExec = resolver('/usr/bin/sandbox-exec')
    if (!sandboxExec) throw new Error('/usr/bin/sandbox-exec unavailable for isolated app worker')
    const profile = buildSeatbeltProfile({
      cwd: appDir,
      isolatedHomeDir: sessionTmpDir,
      sessionTmpDir,
      extraAllowRead: [bootstrapDir],
      ownProgramDir: appDir,
      readOnly: true,
      writableRoots: [],
      caCertPath,
      udsProxySocketPath,
      loopbackProxyPort,
      allowNetwork: false,
    })
    const profilePath = join(sessionTmpDir, 'app.sb')
    writeFileSync(profilePath, profile, { mode: 0o600 })
    return {
      command: sandboxExec,
      args: ['-f', profilePath, process.execPath, ...nodeArgs],
      cwd: appDir,
      env,
      cleanupDirs,
      egressSessionToken,
    }
  }

  if (mode === 'seatbelt' && process.platform === 'linux') {
    const bwrapSpec = buildLinuxBwrapSandboxSpec({
      cwd: appDir,
      command: process.execPath,
      args: nodeArgs,
      sessionTmpDir,
      udsProxySocketPath,
      loopbackProxyPort,
      caCertPath,
      egressSessionToken,
      readOnly: true,
      runtimeId: `app:${install.appId}`,
      baseEnv: env,
      binaryResolver: resolver,
    })
    return {
      command: bwrapSpec.bwrapBinary,
      args: bwrapSpec.args,
      cwd: appDir,
      env: bwrapSpec.env,
      cleanupDirs,
      egressSessionToken,
    }
  }

  if (mode === 'seatbelt') throw new Error(`Apps with a worker cannot run on ${process.platform}: there is no sandbox for them`)
  return { command: process.execPath, args: nodeArgs, cwd: appDir, env, cleanupDirs, egressSessionToken }
}

/** `*.example.com` is shown to the owner as covering `example.com` too, so the proxy is told both. */
export function reachableHosts(approved: readonly string[]): string[] {
  return [...new Set(approved.flatMap((domain) => (domain.startsWith('*.') ? [domain, domain.slice(2)] : [domain])))]
}

function readFieldPath(obj: Record<string, unknown> | null, fieldPath?: string): unknown {
  if (!obj || !fieldPath) return undefined
  if (Object.hasOwn(obj, fieldPath)) return obj[fieldPath]
  const parts = fieldPath.split('.')
  let cur: unknown = obj
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function normalizeLifecycleStatus(val: unknown): SourceItemLifecycleStatus {
  if (val === 'new' || val === 'progress' || val === 'progressed' || val === 'resolved') return val
  return 'new'
}

/**
 * Verifies on-disk integrity & snapshot permission isolation (B5, M4):
 * - `signed_package`: ANY digest mismatch or directory validation failure reports `'signed_mismatch'`.
 * - `owner_authored` / `builtin_sample`: unapproved permission growth on disk reports `'unapproved_permission_growth'`.
 */
export function inspectDiskSnapshotIntegrity(install: InstalledDirectoryAppRecord):
  | { readonly ok: true; readonly snapshotSha256: string; readonly files: readonly DirectoryFileEntry[] }
  | { readonly ok: false; readonly kind: 'signed_mismatch' | 'unapproved_permission_growth'; readonly actualSha: string; readonly message: string } {
  try {
    const validated = validateAppDirectory(install.directoryPath)
    if (install.provenance === 'signed_package') {
      if (validated.manifest.id !== install.appId || validated.snapshotSha256 !== install.snapshotSha256) {
        return {
          ok: false,
          kind: 'signed_mismatch',
          actualSha: validated.snapshotSha256,
          message: `Integrity mismatch: signed package '${install.appId}' was modified on disk and has been suspended`,
        }
      }
      return { ok: true, snapshotSha256: validated.snapshotSha256, files: validated.files }
    }
    if (validated.snapshotSha256 !== install.snapshotSha256) {
      if (diffGrant(install, validated.manifest).grew) {
        return {
          ok: false,
          kind: 'unapproved_permission_growth',
          actualSha: validated.snapshotSha256,
          message: `App '${install.appId}' has unapproved permission growth on disk; approve permission change before rendering or running`,
        }
      }
    }
    return { ok: true, snapshotSha256: validated.snapshotSha256, files: validated.files }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    if (install.provenance === 'signed_package') {
      return {
        ok: false,
        kind: 'signed_mismatch',
        actualSha: `validation_failed:${detail.slice(0, 120)}`,
        message: `Integrity mismatch: signed package '${install.appId}' failed directory verification (${detail})`,
      }
    }
    throw err
  }
}

/** Converts polled worker source items into deterministically deduplicated Unified Inbox emissions using declared `itemSchema`. */
export function buildPolledSourceEmissions(input: {
  readonly owner: string
  readonly appId: string
  readonly sourceId: string
  readonly items: readonly unknown[]
  readonly itemSchema?: SourceItemSchema
  readonly timestampMs: number
}): AppInboxEmission[] {
  const schema = input.itemSchema
  const out: AppInboxEmission[] = []
  for (const rawItem of input.items) {
    const rec = rawItem && typeof rawItem === 'object' ? (rawItem as Record<string, unknown>) : null
    const itemDigest = createHash('sha256').update(JSON.stringify(rawItem)).digest('hex')
    const rawId = readFieldPath(rec, schema?.idField ?? 'id')
    const stableItemId = rawId != null && String(rawId).trim() ? String(rawId).trim() : itemDigest.slice(0, 24)
    const externalId = `app:${input.appId}:source:${input.sourceId}:${stableItemId}`
    const rawRev = readFieldPath(rec, 'revision') ?? readFieldPath(rec, 'updatedAt') ?? readFieldPath(rec, schema?.occurredAtField)
    const revision = rawRev != null && String(rawRev).trim() ? String(rawRev) : itemDigest.slice(0, 16)
    const rawStatus = readFieldPath(rec, schema?.statusField ?? 'status')
    const rawRef = readFieldPath(rec, schema?.refField ?? 'ref')
    const rawSummary = readFieldPath(rec, (schema as { summaryField?: string } | undefined)?.summaryField)
      ?? readFieldPath(rec, schema?.bodyField)
      ?? readFieldPath(rec, 'summary')
      ?? readFieldPath(rec, schema?.titleField ?? 'title')
    const summary = typeof rawSummary === 'string' && rawSummary.trim()
      ? rawSummary.trim()
      : `Polled item from ${input.sourceId}`
    const rawOccurred = readFieldPath(rec, schema?.occurredAtField)
    const parsedTs = typeof rawOccurred === 'number' && Number.isFinite(rawOccurred)
      ? rawOccurred
      : typeof rawOccurred === 'string' && Number.isFinite(Date.parse(rawOccurred))
        ? Date.parse(rawOccurred)
        : input.timestampMs
    out.push({
      owner: input.owner,
      appId: input.appId,
      eventName: `source_poll:${input.sourceId}`,
      summary: summary.slice(0, 2000),
      status: normalizeLifecycleStatus(rawStatus),
      ref: typeof rawRef === 'string' ? rawRef : undefined,
      externalId,
      revision,
      stateDelta: rec ?? { item: rawItem },
      timestampMs: parsedTs,
    })
  }
  return out
}
