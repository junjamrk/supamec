import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { assertPublicHttps } from '../security/public-https.ts'
import { dirname, join, resolve } from 'node:path'
import type { AppPermissionManifest, AppPublishAuditReport, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { withTransactionalDirectoryReplace } from './app-builder.ts'
import {
  exportAppBundle,
  extractVerifiedBundleToTempDir,
  loadAndVerifyAppBundle,
  type ExportAppBundleResult,
  type VerifiedAppBundle,
  keyId,
} from './app-distribution.ts'
import { describePermissions, type PlainPermission } from './app-plain-permissions.ts'
import { lintAppForPublish, lintValidatedAppDirectory, summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'
import { BUNDLED_PUBLISHER, claimAppId, type AcceptedPublisherChange } from './app-publishers.ts'
import type { AppRegistryService } from './app-registry.ts'
import { diffGrant, requestSnapshotApproval } from './app-grants.ts'
import type { AppHostStorage, InstalledDirectoryAppRecord } from './app-storage.ts'
import { DEFAULT_DENY_PERMISSIONS, diffPermissions, mergePermissions, normalizePermissions, validateAppDirectory } from './directory-app-manifest.ts'

export interface DirectoryAppInstallDeps {
  readonly owner: string
  readonly installedRootDir: string
  readonly storage: AppHostStorage
  readonly registry: AppRegistryService
  readonly nowMs: () => number
  /** The key this install signs the owner's exports with, if it ever exported anything. */
  readonly ownKeyId: () => string | null
  readonly withActivationLock: <T>(appId: string, fn: () => Promise<T>) => Promise<T>
  readonly onRestoreAfterDiskRollback?: (appId: string) => void
  readonly registerInstalledUnlocked: (input: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly allowSignedPackageUpdate?: boolean
    readonly ownerApprovedSnapshot?: boolean
    readonly expectedSnapshotSha256?: string
    readonly deferRollbackWatch?: boolean
    readonly nowMs: number
  }) => Promise<unknown>
}

export interface InspectedAppBundleSummary {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly author: string
  readonly description: string
  readonly snapshotSha256: string
  readonly publisherKeyId: string
  readonly trustedByPinnedKey: boolean
  readonly permissions: AppPermissionManifest
  readonly permissionsSummary: readonly string[]
  readonly permissionsPlain: readonly PlainPermission[]
  readonly actions: DirectoryAppManifest['actions']
  readonly tabs: DirectoryAppManifest['tabs']
  readonly totalBytes: number
}

export function lintInstalledDirectoryApp(deps: DirectoryAppInstallDeps, appId: string): AppPublishLintDetails {
  const install = deps.storage.getInstall(deps.owner, appId)
  if (!install) throw new Error(`Directory app '${appId}' is not installed`)
  return lintAppForPublish(install.directoryPath)
}

export function exportInstalledDirectoryApp(
  deps: DirectoryAppInstallDeps,
  appId: string,
  privateKeyPemOrPath: string,
  outputPath?: string,
): ExportAppBundleResult {
  const install = deps.storage.getInstall(deps.owner, appId)
  if (!install) throw new Error(`Directory app '${appId}' is not installed`)
  return exportAppBundle({ appDir: install.directoryPath, privateKeyPemOrPath, outputPath })
}

export async function inspectSignedAppPackage(
  source: string | Buffer,
  trustedPublicKeyPemOrPath?: string,
  opts: { allowLocalFile?: boolean } = {},
): Promise<InspectedAppBundleSummary> {
  const allowLocalFile = opts.allowLocalFile ?? false
  if (typeof source === 'string' && !allowLocalFile) {
    assertPublicHttps(new URL(source))
  }
  const verified = await loadAndVerifyAppBundle(source, trustedPublicKeyPemOrPath, { allowLocalFile })
  return {
    id: verified.manifest.id,
    name: verified.manifest.name,
    version: verified.manifest.version,
    author: verified.manifest.author,
    description: verified.manifest.description,
    snapshotSha256: verified.snapshotSha256,
    publisherKeyId: verified.publisherKeyId,
    trustedByPinnedKey: verified.trustedByPinnedKey,
    permissions: verified.manifest.permissions,
    permissionsSummary: verified.permissionsSummary,
    permissionsPlain: describePermissions(verified.manifest.permissions, verified.manifest),
    actions: verified.manifest.actions,
    tabs: verified.manifest.tabs,
    totalBytes: verified.totalBytes,
  }
}

/** Adds the domains the owner marked as moving money while approving. */
function withMoneyMarks(permissions: AppPermissionManifest, marked: readonly string[] = []): AppPermissionManifest {
  const unknown = marked.find((domain) => !permissions.egressDomains.includes(domain))
  if (unknown) throw new Error(`'${unknown}' is not a domain this app asks for`)
  return { ...permissions, moneyDomains: [...(permissions.moneyDomains ?? []), ...marked] }
}

export async function installDirectoryAppFromBundle(
  deps: DirectoryAppInstallDeps,
  input: {
    readonly source: string | Buffer
    readonly approvedDigest: string
    readonly trustedPublicKeyPemOrPath?: string
    readonly allowLocalFile?: boolean
    readonly acceptedPublisher?: AcceptedPublisherChange
    readonly moneyDomains?: readonly string[]
  },
): Promise<{ readonly install: InstalledDirectoryAppRecord; readonly verified: VerifiedAppBundle }> {
  const allowLocalFile = input.allowLocalFile ?? false
  if (typeof input.source === 'string' && !allowLocalFile) {
    assertPublicHttps(new URL(input.source))
  }
  const verified = await loadAndVerifyAppBundle(input.source, input.trustedPublicKeyPemOrPath, { allowLocalFile })
  if (verified.snapshotSha256 !== input.approvedDigest) {
    throw new Error(`Digest approval mismatch: expected '${input.approvedDigest}', package is '${verified.snapshotSha256}'`)
  }
  const destDir = join(deps.installedRootDir, verified.manifest.id)
  const extractedTmp = extractVerifiedBundleToTempDir(verified, dirname(destDir))

  // Signed here, by the owner: their own app coming back, which they may go on changing. Everybody else's package is
  // a snapshot of what its publisher released.
  const own = verified.publisherKeyId === deps.ownKeyId()
  const manifestWithSig: DirectoryAppManifest = own ? { ...verified.manifest, provenance: 'owner_authored' } : {
    ...verified.manifest,
    provenance: 'signed_package',
    packageSignature: {
      snapshotSha256: verified.snapshotSha256,
      signatureBase64: verified.bundle.signature,
      publicKeyId: verified.publisherKeyId,
    },
  }
  try {
    await deps.withActivationLock(verified.manifest.id, () =>
      withTransactionalDirectoryReplace(
        extractedTmp,
        destDir,
        async (installedDir) => {
          claimAppId(deps.storage, deps.owner, verified.manifest.id, verified.publisherKeyId, input.acceptedPublisher, own)
          await deps.registerInstalledUnlocked({
            owner: deps.owner,
            directoryPath: installedDir,
            manifest: manifestWithSig,
            approvedPermissions: withMoneyMarks(manifestWithSig.permissions, input.moneyDomains),
            allowSignedPackageUpdate: true,
            ownerApprovedSnapshot: true,
            expectedSnapshotSha256: verified.snapshotSha256,
            deferRollbackWatch: true,
            nowMs: deps.nowMs(),
          })
        },
        { onRollback: () => { deps.onRestoreAfterDiskRollback?.(verified.manifest.id) } },
      ),
    )
  } finally {
    rmSync(extractedTmp, { recursive: true, force: true })
  }
  return { install: deps.storage.getInstall(deps.owner, verified.manifest.id)!, verified }
}

export async function installDirectoryAppFromRegistry(
  deps: DirectoryAppInstallDeps,
  input: {
    readonly registryId?: string
    readonly entryId: string
    readonly approvedDigest: string
    readonly trustedPublicKeyPemOrPath?: string
    readonly acceptedPublisher?: AcceptedPublisherChange
    readonly moneyDomains?: readonly string[]
  },
): Promise<InstalledDirectoryAppRecord> {
  const matches = deps.registry.browse({ registryId: input.registryId, kind: 'app' })
  const found = matches.find((m) => m.entry.kind === 'app' && m.entry.id === input.entryId)
  if (!found || found.entry.kind !== 'app') {
    throw new Error(`Registry app '${input.entryId}' not found in verified registries`)
  }
  const entry = found.entry
  if (entry.snapshotSha256 !== input.approvedDigest) {
    throw new Error(`Registry digest mismatch: approved '${input.approvedDigest}' !== entry '${entry.snapshotSha256}'`)
  }

  if (entry.packageUrl) {
    const { install } = await installDirectoryAppFromBundle(deps, {
      source: entry.packageUrl,
      approvedDigest: input.approvedDigest,
      trustedPublicKeyPemOrPath: input.trustedPublicKeyPemOrPath,
      acceptedPublisher: input.acceptedPublisher,
      moneyDomains: input.moneyDomains,
    })
    return install
  }

  if (entry.bundledDir) {
    const srcDir = deps.registry.resolveBundledAppDir(entry.bundledDir)
    const validated = validateAppDirectory(srcDir)
    if (validated.snapshotSha256 !== entry.snapshotSha256) {
      throw new Error(`Bundled app '${entry.id}' digest mismatch against signed registry`)
    }
    const lint = lintValidatedAppDirectory(validated)
    if (!lint.passed) throw new Error(`Bundled app '${entry.id}' failed pre-publish lint`)
    const destDir = join(deps.installedRootDir, entry.id)
    const manifest: DirectoryAppManifest = {
      ...validated.manifest,
      provenance: 'signed_package',
      packageSignature: { snapshotSha256: validated.snapshotSha256, publicKeyId: BUNDLED_PUBLISHER },
    }
    await deps.withActivationLock(entry.id, () =>
      withTransactionalDirectoryReplace(
        srcDir,
        destDir,
        async (installedDir) => {
          claimAppId(deps.storage, deps.owner, entry.id, BUNDLED_PUBLISHER, input.acceptedPublisher)
          await deps.registerInstalledUnlocked({
            owner: deps.owner,
            directoryPath: installedDir,
            manifest,
            approvedPermissions: withMoneyMarks(manifest.permissions, input.moneyDomains),
            allowSignedPackageUpdate: true,
            ownerApprovedSnapshot: true,
            expectedSnapshotSha256: validated.snapshotSha256,
            deferRollbackWatch: true,
            nowMs: deps.nowMs(),
          })
        },
        { onRollback: () => { deps.onRestoreAfterDiskRollback?.(entry.id) } },
      ),
    )
    return deps.storage.getInstall(deps.owner, entry.id)!
  }

  throw new Error(`Registry app '${entry.id}' has neither packageUrl nor bundledDir`)
}

/** The id of the owner's signing key, or null when nothing was ever exported here. */
export function ownSigningKeyId(tenantDir: string): string | null {
  const path = join(tenantDir, 'publisher.pub')
  return existsSync(path) ? keyId(createPublicKey(readFileSync(path))) : null
}

/** Returns or lazily generates an owner-local Ed25519 signing key under `tenantDir/publisher.{key,pub}`. */
export function ensureOwnerSigningKeyPair(tenantDir: string): { privateKeyPem: string; publicKeyPem: string } {
  const keyPath = join(tenantDir, 'publisher.key')
  const pubPath = join(tenantDir, 'publisher.pub')
  if (existsSync(keyPath) && existsSync(pubPath)) {
    return {
      privateKeyPem: readFileSync(keyPath, 'utf8'),
      publicKeyPem: readFileSync(pubPath, 'utf8'),
    }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  writeFileSync(keyPath, privateKeyPem, { mode: 0o600 })
  writeFileSync(pubPath, publicKeyPem, { mode: 0o644 })
  return { privateKeyPem, publicKeyPem }
}

/**
 * Atomic, grant-bound permission decision handler (H7 / Q111):
 * - Transitions ONLY `status = 'pending'` grants (never reapplies already-decided grants).
 * - Promotes ONLY the staged directory bound to `grantId` + `stagedSnapshotSha256` transactionally.
 * - Preserves `signed_package` provenance + signature metadata and enforces integrity before reload.
 * - Triggers at most ONE worker notification/restart cleanly via `notifyPermissionsUpdated`.
 */
export async function executePermissionDecision(input: {
  readonly owner: string
  readonly appId: string
  readonly grantId?: string
  readonly approve: boolean
  readonly permissions?: Partial<AppPermissionManifest>
  readonly storage: AppHostStorage
  readonly nowMs: () => number
  readonly assertIntegrity: (install: InstalledDirectoryAppRecord) => void
  readonly registerWithoutRestart: (args: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions: AppPermissionManifest
    readonly ownerApprovedSnapshot?: boolean
    readonly expectedSnapshotSha256?: string
    readonly deferRollbackWatch?: boolean
    readonly nowMs: number
  }) => Promise<{ readonly hotReloadApplied: boolean; readonly permissionApprovalRequired: boolean }>
  readonly restoreAfterRollback: (appId: string) => void
  readonly notifyPermissionsUpdated: (
    appId: string,
    permissions: AppPermissionManifest,
    forceRestart: boolean,
  ) => Promise<void>
}): Promise<{ readonly approvedPermissions: AppPermissionManifest; readonly reloaded: boolean }> {
  const install = input.storage.getInstall(input.owner, input.appId)
  if (!install) throw new Error(`App '${input.appId}' not installed`)

  // M3: Inspect pending grant BEFORE mutating its status so failed validation/activation NEVER leaves grant 'approved'!
  const pendingGrant = input.grantId ? input.storage.getPermissionRequest(input.owner, input.grantId, input.appId) : null
  if (input.grantId && (!pendingGrant || pendingGrant.status !== 'pending')) {
    throw new Error(`Permission grant request '${input.grantId}' is not pending or does not exist`)
  }
  const requestedPatch = input.permissions ?? pendingGrant?.requested

  if (!input.approve) {
    if (input.grantId) {
      const denied = input.storage.decidePermissionRequest(input.owner, input.grantId, 'denied', input.nowMs(), input.appId)
      if (!denied) throw new Error(`Permission grant request '${input.grantId}' is not pending or does not exist`)
    }
    if (pendingGrant?.stagedDir && existsSync(pendingGrant.stagedDir)) {
      rmSync(pendingGrant.stagedDir, { recursive: true, force: true })
    }
    return { approvedPermissions: install.approvedPermissions, reloaded: false }
  }

  const prevDomains = JSON.stringify(install.approvedPermissions.egressDomains)

  if (pendingGrant?.stagedDir) {
    if (!existsSync(pendingGrant.stagedDir)) {
      throw new Error(`Staged revision for grant '${pendingGrant.grantId}' is no longer available`)
    }
    const stagedValidated = validateAppDirectory(pendingGrant.stagedDir)
    if (pendingGrant.stagedSnapshotSha256 && stagedValidated.snapshotSha256 !== pendingGrant.stagedSnapshotSha256) {
      throw new Error(`Staged revision digest mismatch for grant '${pendingGrant.grantId}'`)
    }
    const nextApproved = requestedPatch
      ? mergePermissions(install.approvedPermissions, requestedPatch)
      : mergePermissions(install.approvedPermissions, stagedValidated.manifest.permissions)
    const preservedManifest: DirectoryAppManifest = {
      ...stagedValidated.manifest,
      provenance: install.provenance,
      ...(install.manifest.packageSignature ? { packageSignature: install.manifest.packageSignature } : {}),
    }
    const reloaded = await withTransactionalDirectoryReplace(
      pendingGrant.stagedDir,
      install.directoryPath,
      async (installedDir) => {
        const res = await input.registerWithoutRestart({
          owner: input.owner, directoryPath: installedDir, manifest: preservedManifest,
          approvedPermissions: nextApproved, ownerApprovedSnapshot: true, expectedSnapshotSha256: stagedValidated.snapshotSha256,
          deferRollbackWatch: true, nowMs: input.nowMs(),
        })
        if (res.permissionApprovalRequired) {
          throw new Error(`Staged revision for '${input.appId}' still requires additional unapproved permissions`)
        }
        // #9: Notify/restart worker BEFORE finalizing grant status to `'approved'` (rolling back if notification fails)!
        await input.notifyPermissionsUpdated(input.appId, nextApproved, true)
        return res
      },
      {
        onRollback: () => {
          input.storage.restoreInstallSnapshot(install)
          input.restoreAfterRollback(install.appId)
        },
      },
    )
    if (input.grantId) {
      const finalized = input.storage.decidePermissionRequest(input.owner, input.grantId, 'approved', input.nowMs(), input.appId)
      if (!finalized) throw new Error(`Permission grant request '${input.grantId}' was concurrently decided`)
    }
    rmSync(pendingGrant.stagedDir, { recursive: true, force: true })
    return { approvedPermissions: nextApproved, reloaded: reloaded.hotReloadApplied }
  }

  if (install.provenance === 'signed_package') {
    input.assertIntegrity(install)
  }
  if (!requestedPatch) throw new Error('Name the request being approved (grantId)')
  const validated = validateAppDirectory(install.directoryPath)
  const ownerApprovedSnapshot = pendingGrant?.stagedSnapshotSha256 === validated.snapshotSha256
  if (pendingGrant?.stagedSnapshotSha256 && !ownerApprovedSnapshot) {
    throw new Error(`The files of '${input.appId}' changed after this request was made; review the new request`)
  }
  const nextApproved = mergePermissions(install.approvedPermissions, requestedPatch)
  const egressChanged = JSON.stringify(nextApproved.egressDomains) !== prevDomains
  const preservedManifest: DirectoryAppManifest = {
    ...validated.manifest,
    provenance: install.provenance,
    ...(install.manifest.packageSignature ? { packageSignature: install.manifest.packageSignature } : {}),
  }

  const reloaded = await input.registerWithoutRestart({
    owner: input.owner, directoryPath: install.directoryPath, manifest: preservedManifest,
    approvedPermissions: nextApproved, ownerApprovedSnapshot, expectedSnapshotSha256: validated.snapshotSha256, nowMs: input.nowMs(),
  })
  if (reloaded.permissionApprovalRequired) {
    throw new Error(`App '${input.appId}' still requires additional unapproved permissions`)
  }
  try {
    // #4/#9: Restart worker if egress OR disk snapshot (e.g. worker code) changed, BEFORE marking grant `'approved'`!
    const mustRestart = egressChanged || validated.snapshotSha256 !== install.snapshotSha256
    await input.notifyPermissionsUpdated(input.appId, nextApproved, mustRestart)
  } catch (err) {
    input.storage.restoreInstallSnapshot(install)
    input.restoreAfterRollback(install.appId)
    throw err
  }
  if (input.grantId) {
    const finalized = input.storage.decidePermissionRequest(input.owner, input.grantId, 'approved', input.nowMs(), input.appId)
    if (!finalized) throw new Error(`Permission grant request '${input.grantId}' was concurrently decided`)
  }
  return { approvedPermissions: nextApproved, reloaded: reloaded.hotReloadApplied }
}

export function verifyDirectoryAppForLoader(sourceDir: string) {
  const validated = validateAppDirectory(sourceDir)
  const audit = lintValidatedAppDirectory(validated)
  if (!audit.passed) {
    const reasons = [
      ...audit.embeddedSecretFindings,
      ...audit.undeclaredEgressFindings,
      ...audit.undeclaredPermissionFindings,
    ]
    throw new Error(`Directory app '${validated.manifest.id}' failed security lint: ${reasons.join('; ')}`)
  }
  return {
    id: validated.manifest.id,
    name: validated.manifest.name,
    version: validated.manifest.version,
    snapshotSha256: validated.snapshotSha256,
    permissions: summarizeManifestPermissions(validated.manifest),
  }
}

export async function mountDirectoryAppForLoader(input: {
  readonly sourceDir: string
  readonly owner: string
  readonly enabled: boolean
  readonly explicitEnable?: boolean
  readonly approvedDigest?: string
  readonly storage: AppHostStorage
  readonly nowMs: () => number
  readonly register: (args: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly ownerApprovedSnapshot?: boolean
    readonly initialEnabled?: boolean
    readonly initialDisabledReason?: string | null
    readonly nowMs: number
  }) => Promise<{ readonly permissionApprovalRequired: boolean }>
  readonly enableApp: (appId: string, opts?: { readonly approvedDigest?: string }) => Promise<unknown>
  readonly disableApp: (appId: string, reason?: string) => Promise<unknown>
}) {
  const validated = validateAppDirectory(input.sourceDir)
  const appId = validated.manifest.id
  const existing = input.storage.getInstall(input.owner, appId)
  const digestApproved = Boolean(input.approvedDigest && input.approvedDigest === validated.snapshotSha256)

  // B4: Newly discovered loader V2 apps remain INACTIVE with default-deny permissions until approved by digest!
  if (!existing) {
    const initialEnabled = Boolean(input.enabled && digestApproved)
    const approvedPermissions = digestApproved ? validated.manifest.permissions : DEFAULT_DENY_PERMISSIONS
    await input.register({
      owner: input.owner,
      directoryPath: input.sourceDir,
      manifest: validated.manifest,
      approvedPermissions,
      initialEnabled,
      initialDisabledReason: initialEnabled ? null : (digestApproved ? 'disabled_by_loader' : 'awaiting_owner_approval'),
      nowMs: input.nowMs(),
    })
    if (!digestApproved) {
      input.storage.createPermissionRequest({
        owner: input.owner,
        appId,
        requested: validated.manifest.permissions,
        reason: 'Newly discovered V2 app awaits explicit digest approval before activation',
        stagedSnapshotSha256: validated.snapshotSha256,
        nowMs: input.nowMs(),
      })
    }
    const current = input.storage.getInstall(input.owner, appId)
    return {
      id: appId,
      name: validated.manifest.name,
      version: validated.manifest.version,
      enabled: current?.enabled ?? false,
      permissions: current?.enabled ? summarizeManifestPermissions(validated.manifest) : [],
    }
  }

  // #6 / M7: Handle rediscovery of an existing app still in `awaiting_owner_approval` cleanly across all 4 (explicitEnable, digestApproved) cases!
  const approvingInitial = Boolean(
    existing.disabledReason === 'awaiting_owner_approval'
    && digestApproved
    && (input.explicitEnable || input.enabled),
  )
  if (existing.disabledReason === 'awaiting_owner_approval' && !approvingInitial) {
    if (input.explicitEnable) {
      throw new Error(`Directory app '${appId}' requires explicit approvedDigest '${validated.snapshotSha256}' before enabling`)
    }
    const pendingGrants = input.storage.listPermissionRequests(input.owner, appId, 'pending')
    if (!pendingGrants.some((g) => g.stagedSnapshotSha256 === validated.snapshotSha256)) {
      input.storage.createPermissionRequest({
        owner: input.owner,
        appId,
        requested: validated.manifest.permissions,
        reason: 'Discovered V2 app awaits explicit digest approval before activation',
        stagedSnapshotSha256: validated.snapshotSha256,
        nowMs: input.nowMs(),
      })
    }
    return {
      id: appId,
      name: validated.manifest.name,
      version: validated.manifest.version,
      enabled: false,
      permissions: [],
    }
  }

  // Security (H5/H7): NEVER auto-approve permission growth on remount of an existing app!
  const res = await input.register({
    owner: input.owner,
    directoryPath: input.sourceDir,
    manifest: validated.manifest,
    approvedPermissions: approvingInitial ? validated.manifest.permissions : undefined,
    ownerApprovedSnapshot: approvingInitial,
    nowMs: input.nowMs(),
  })
  if (res.permissionApprovalRequired) {
    throw new Error(`Directory app '${appId}' requested unapproved permission growth`)
  }

  // M7: Activate when explicitly enabled or when configured `approvedV2Digests` approves an awaiting discovery;
  // otherwise preserve runtime disabled state on remount!
  if ((input.explicitEnable || approvingInitial) && input.enabled && !existing.enabled) {
    await input.enableApp(appId, { approvedDigest: input.approvedDigest })
  } else if (!input.enabled && existing.enabled) {
    await input.disableApp(appId, 'disabled_by_loader')
  }
  const current = input.storage.getInstall(input.owner, appId)
  return {
    id: appId,
    name: validated.manifest.name,
    version: validated.manifest.version,
    enabled: current?.enabled ?? false,
    permissions: current?.enabled ? summarizeManifestPermissions(validated.manifest) : [],
  }
}

export async function executeRegisterOrReloadApp(input: {
  readonly owner: string
  readonly directoryPath: string
  readonly manifest: DirectoryAppManifest
  readonly approvedPermissions?: AppPermissionManifest
  readonly allowSignedPackageUpdate?: boolean
  /** The owner approved these exact files, so the limits and autonomy of their actions are approved with them. */
  readonly ownerApprovedSnapshot?: boolean
  readonly skipWorkerRestart?: boolean
  readonly expectedSnapshotSha256?: string
  readonly deferRollbackWatch?: boolean
  readonly initialEnabled?: boolean
  readonly initialDisabledReason?: string | null
  readonly nowMs: number
  readonly storage: AppHostStorage
  readonly suspendIntegrityMismatch: (appId: string, expectedSha256: string, actualSha256: string) => Promise<void>
  readonly watchApp: (appId: string, directoryPath: string) => void
  readonly unwatchApp: (appId: string) => void
  readonly syncAppTools: (appId: string) => void
  readonly unregisterAppTools: (appId: string) => void
  readonly syncSourcePollSchedules: (appId: string) => void
  readonly clearSourcePollSchedules: (appId: string) => void
  readonly getProcessState: (appId: string) => string
  readonly restartAppProcess: (appId: string) => Promise<unknown>
  readonly emitHotReload: (appId: string, revision: number, snapshotSha256: string, workerRestarted: boolean, reloadedAtMs: number) => void
}): Promise<{
  readonly appId: string
  readonly activeSnapshotSha256: string
  readonly permissionApprovalRequired: boolean
  readonly hotReloadApplied: boolean
  readonly audit: AppPublishAuditReport
}> {
  const validated = validateAppDirectory(input.directoryPath)
  if (validated.manifest.id !== input.manifest.id) {
    throw new Error(`Manifest id mismatch: '${validated.manifest.id}' !== '${input.manifest.id}'`)
  }
  if (validated.manifest.version !== input.manifest.version) {
    throw new Error(`Manifest version mismatch: '${validated.manifest.version}' !== '${input.manifest.version}'`)
  }
  if (input.expectedSnapshotSha256 && validated.snapshotSha256 !== input.expectedSnapshotSha256) {
    throw new Error(`Disk snapshot digest mismatch: '${validated.snapshotSha256}' !== '${input.expectedSnapshotSha256}'`)
  }
  const audit = lintValidatedAppDirectory(validated)
  const existing = input.storage.getInstall(input.owner, input.manifest.id)

  if (existing) {
    let effectiveManifest = input.manifest
    let effectiveProvenance = input.manifest.provenance
    let effectivePublisherKeyId = input.manifest.packageSignature?.publicKeyId ?? existing.publisherKeyId
    if (existing.provenance === 'signed_package' && !input.allowSignedPackageUpdate) {
      if (validated.snapshotSha256 !== existing.snapshotSha256) {
        await input.suspendIntegrityMismatch(existing.appId, existing.snapshotSha256, validated.snapshotSha256)
        throw new Error(`Integrity mismatch: signed package '${existing.appId}' was modified on disk and has been suspended`)
      }
      effectiveProvenance = 'signed_package'
      effectivePublisherKeyId = existing.publisherKeyId
      effectiveManifest = {
        ...input.manifest,
        provenance: 'signed_package',
        ...(existing.manifest.packageSignature ? { packageSignature: existing.manifest.packageSignature } : {}),
      }
    }

    const effectiveApproved = input.approvedPermissions
      ? normalizePermissions(input.approvedPermissions)
      : existing.approvedPermissions
    const diff = input.ownerApprovedSnapshot
      ? diffPermissions(effectiveApproved, effectiveManifest.permissions)
      : diffGrant(existing, effectiveManifest, effectiveApproved)
    if (diff.grew) {
      requestSnapshotApproval(input.storage, {
        owner: input.owner, appId: effectiveManifest.id, manifest: effectiveManifest,
        snapshotSha256: validated.snapshotSha256, diff, nowMs: input.nowMs,
      })
      return {
        appId: effectiveManifest.id, activeSnapshotSha256: existing.snapshotSha256,
        permissionApprovalRequired: true, hotReloadApplied: false, audit,
      }
    }

    const updated = input.storage.upsertInstall({
      owner: input.owner, appId: effectiveManifest.id, provenance: effectiveProvenance,
      directoryPath: resolve(input.directoryPath), snapshotSha256: validated.snapshotSha256,
      approvedPermissions: effectiveApproved, manifest: effectiveManifest, enabled: existing.enabled,
      publisherKeyId: effectivePublisherKeyId, nowMs: input.nowMs,
    })

    try {
      input.watchApp(updated.appId, updated.directoryPath)
      input.syncAppTools(updated.appId)
      input.syncSourcePollSchedules(updated.appId)
      if (!input.skipWorkerRestart) {
        const procState = input.getProcessState(updated.appId)
        if (procState === 'running' || procState === 'spawning') {
          await input.restartAppProcess(updated.appId)
        }
      }
    } catch (err) {
      // M3 / #13: Roll back SQLite snapshot immediately; reattach watchers/tools AFTER disk restore if inside directory swap!
      input.unwatchApp(existing.appId)
      input.storage.restoreInstallSnapshot(existing)
      if (!input.deferRollbackWatch) {
        if (existsSync(existing.directoryPath)) input.watchApp(existing.appId, existing.directoryPath)
        input.syncAppTools(existing.appId)
        input.syncSourcePollSchedules(existing.appId)
      }
      throw err
    }

    input.emitHotReload(
      updated.appId, updated.revision, updated.snapshotSha256,
      Boolean(updated.manifest.workerEntryPath) && !input.skipWorkerRestart, input.nowMs,
    )
    return {
      appId: updated.appId, activeSnapshotSha256: updated.snapshotSha256,
      permissionApprovalRequired: false, hotReloadApplied: true, audit,
    }
  }

  const approvedPerms = normalizePermissions(input.approvedPermissions ?? input.manifest.permissions)
  const installed = input.storage.upsertInstall({
    owner: input.owner, appId: input.manifest.id, provenance: input.manifest.provenance,
    directoryPath: resolve(input.directoryPath), snapshotSha256: validated.snapshotSha256,
    approvedPermissions: approvedPerms, manifest: input.manifest, enabled: input.initialEnabled ?? true,
    publisherKeyId: input.manifest.packageSignature?.publicKeyId ?? null, nowMs: input.nowMs,
  })
  try {
    if (input.initialEnabled === false && input.initialDisabledReason) {
      input.storage.setInstallEnabled(input.owner, installed.appId, false, input.initialDisabledReason, input.nowMs)
    }
    input.watchApp(installed.appId, installed.directoryPath)
    if (installed.enabled) {
      input.syncAppTools(installed.appId)
      input.syncSourcePollSchedules(installed.appId)
    }
  } catch (err) {
    // M3 / #13: Clean up newly inserted install row + watchers/tools/schedules on first-install failure!
    input.unwatchApp(installed.appId)
    input.unregisterAppTools(installed.appId)
    input.clearSourcePollSchedules(installed.appId)
    input.storage.deleteInstall(input.owner, installed.appId)
    throw err
  }
  return {
    appId: installed.appId, activeSnapshotSha256: installed.snapshotSha256,
    permissionApprovalRequired: false, hotReloadApplied: false, audit,
  }
}
