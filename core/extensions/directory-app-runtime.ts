import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AppDataSseFrame,
  AppHostRpcContract,
  AppPermissionManifest,
  AppProcessState,
  AppPublishAuditReport,
  ChiefMcpToolSpec,
  DirectoryAppManifest,
  InboxPort,
  TypedDecisionResult,
  TypedDecisionSpec,
} from '../contracts/plan-to-nine.ts'
import type { UsageLedger } from '../model/usage.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { AppActionGate, type InvokeDirectoryAppActionResult } from './app-action-gate.ts'
import { AppAgentBridge, type AppScopedAgentRunner } from './app-agent-bridge.ts'
import {
  AppBuilderService,
  type AppInlinePreviewPayload,
  type AppPreviewRef,
  type CreateAppInput,
  type ModifyAppInput,
} from './app-builder.ts'
import type { AppBuild, AppCodingAgentRunner } from './app-builds.ts'
import {
  AppChiefBridge,
  registerMultiOwnerBuilderTools,
  unregisterMultiOwnerBuilderTools,
  type AppChiefInboxRecord,
} from './app-chief-bridge.ts'
import type { ExportAppBundleResult, VerifiedAppBundle } from './app-distribution.ts'
import { AppHotReloader, type AppHotReloadEvent } from './app-hot-reloader.ts'
import {
  AppProcessHost,
  type AppProcessNotification,
  type AppProcessSnapshot,
} from './app-process-host.ts'
import { inspectDiskSnapshotIntegrity } from './app-process-spawn.ts'
import { summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'
import { AppRegistryService } from './app-registry.ts'
import {
  AppHostStorage,
  type AppActionLedgerEntry,
  type InstalledDirectoryAppRecord,
} from './app-storage.ts'
import { bundleDirectoryAppTab, type BundledDirectoryAppTab } from './app-ui-bundler.ts'
import {
  DEFAULT_DENY_PERMISSIONS,
  diffPermissions,
  mergePermissions,
  validateAppDirectory,
} from './directory-app-manifest.ts'
import {
  ensureOwnerSigningKeyPair,
  executePermissionDecision,
  executeRegisterOrReloadApp,
  exportInstalledDirectoryApp,
  inspectSignedAppPackage,
  installDirectoryAppFromBundle,
  installDirectoryAppFromRegistry,
  lintInstalledDirectoryApp,
  mountDirectoryAppForLoader,
  verifyDirectoryAppForLoader,
  type DirectoryAppInstallDeps,
  type InspectedAppBundleSummary,
} from './directory-app-installer.ts'
import type { DirectoryAppLoaderPort } from './scenario-loader-ports.ts'

export interface DirectoryAppRuntimeOptions {
  readonly owner: string; readonly stateDir: string; readonly db: DatabaseSync
  readonly outboundGate?: OutboundGate; readonly toolPlane?: UnifiedToolPlane
  readonly inboxPort?: InboxPort; readonly perceptionBridge?: PerceptionBridge
  readonly usageLedger?: UsageLedger; readonly egressBroker?: EgressBroker
  readonly agentRunner?: AppScopedAgentRunner; readonly codingAgentRunner?: AppCodingAgentRunner
  readonly readSource?: (input: { owner: string; appId: string; sourceId: string; limit?: number }) => Promise<unknown>
  readonly onNotification?: (notice: AppProcessNotification) => void
  readonly onAppBuildFinished?: (build: AppBuild, preview?: AppPreviewRef) => void
  readonly onError?: (context: string, error: unknown) => void
  readonly sandboxMode?: 'seatbelt' | 'none'; readonly idleTimeoutMs?: number
  readonly autoUndoWindowMs?: number; readonly hotReloadDebounceMs?: number
  readonly crashBreakerThreshold?: number; readonly restartBaseDelayMs?: number
  readonly defaultRegistryPath?: string; readonly defaultPublicKeyPath?: string
  readonly repoRootDir?: string; readonly nowMs?: () => number; readonly timeZone?: string
}

export interface DirectoryAppListEntry {
  readonly id: string; readonly name: string; readonly version: string
  readonly author: string; readonly description: string
  readonly provenance: DirectoryAppManifest['provenance']; readonly directoryPath: string
  readonly snapshotSha256: string; readonly publisherKeyId: string | null
  readonly enabled: boolean; readonly revision: number; readonly processState: AppProcessState
  readonly pid: number | null; readonly crashCount: number; readonly disabledReason: string | null
  readonly tabs: DirectoryAppManifest['tabs']; readonly actions: DirectoryAppManifest['actions']
  readonly approvedPermissions: AppPermissionManifest; readonly pendingPermissionRequests: number
  readonly hasWorker: boolean; readonly updatedAt: number
}

export type AppStreamEvent =
  | { readonly type: 'data'; readonly frame: AppDataSseFrame }
  | { readonly type: 'hot_reload'; readonly event: Extract<AppHotReloadEvent, { type: 'hot_reload' }> }
  | { readonly type: 'permission_approval_required'; readonly event: Extract<AppHotReloadEvent, { type: 'permission_approval_required' }> }
  | { readonly type: 'integrity_mismatch'; readonly event: Extract<AppHotReloadEvent, { type: 'integrity_mismatch' }> }
  | { readonly type: 'reload_error'; readonly event: Extract<AppHotReloadEvent, { type: 'reload_error' }> }
  | { readonly type: 'process_state'; readonly snapshot: AppProcessSnapshot }

function tenantHash(owner: string): string {
  return createHash('sha256').update(owner).digest('hex').slice(0, 32)
}

export class DirectoryAppRuntime implements DirectoryAppLoaderPort {
  readonly owner: string
  readonly tenantDir: string
  readonly installedRootDir: string
  readonly pendingRootDir: string
  readonly exportsRootDir: string
  readonly storage: AppHostStorage
  readonly processHost: AppProcessHost
  readonly actionGate: AppActionGate
  readonly agentBridge: AppAgentBridge
  readonly hotReloader: AppHotReloader
  readonly chiefBridge: AppChiefBridge
  readonly builder: AppBuilderService
  readonly registry: AppRegistryService

  private readonly nowMs: () => number
  private readonly toolPlane?: UnifiedToolPlane
  private readonly notifications: AppProcessNotification[] = []
  private readonly diagnostics: Array<{ context: string; error: string; atMs: number }> = []
  private readonly streamListeners = new Map<string, Set<(ev: AppStreamEvent) => void>>()
  private readonly activationQueues = new Map<string, Promise<unknown>>()
  private readonly onNotificationHook?: (notice: AppProcessNotification) => void
  private readonly onErrorHook?: (context: string, error: unknown) => void

  constructor(opts: DirectoryAppRuntimeOptions) {
    this.owner = opts.owner
    this.toolPlane = opts.toolPlane
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.onNotificationHook = opts.onNotification
    this.onErrorHook = opts.onError
    this.tenantDir = resolve(opts.stateDir, 'apps', tenantHash(opts.owner))
    this.installedRootDir = join(this.tenantDir, 'installed')
    this.pendingRootDir = join(this.tenantDir, 'pending')
    this.exportsRootDir = join(this.tenantDir, 'exports')
    mkdirSync(this.installedRootDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.pendingRootDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.exportsRootDir, { recursive: true, mode: 0o700 })

    const reportError = (context: string, err: unknown) => {
      this.diagnostics.unshift({
        context,
        error: err instanceof Error ? err.message : String(err),
        atMs: this.nowMs(),
      })
      if (this.diagnostics.length > 100) this.diagnostics.pop()
      this.onErrorHook?.(context, err)
    }

    this.storage = new AppHostStorage(opts.db)
    this.agentBridge = new AppAgentBridge({
      storage: this.storage, usageLedger: opts.usageLedger, runner: opts.agentRunner,
      nowMs: this.nowMs, timeZone: opts.timeZone,
    })

    this.processHost = new AppProcessHost({
      storage: this.storage, owner: opts.owner, nowMs: this.nowMs,
      idleTimeoutMs: opts.idleTimeoutMs, crashBreakerThreshold: opts.crashBreakerThreshold,
      restartBaseDelayMs: opts.restartBaseDelayMs, sandboxMode: opts.sandboxMode,
      egressBroker: opts.egressBroker, onError: reportError,
      onNotification: (notice) => {
        this.notifications.unshift(notice)
        if (this.notifications.length > 100) this.notifications.pop()
        this.onNotificationHook?.(notice)
      },
      onIntegrityMismatch: (appId, expectedSha, actualSha) => {
        void this.suspendIntegrityMismatch(appId, expectedSha, actualSha)
      },
      onInboxEmit: (emission) => { this.chiefBridge.handleWorkerEmission(emission) },
      onReadSource: opts.readSource,
      onInvokeAction: (req) => this.invokeGatedAction(req),
      onInvokeAgent: (req) => this.invokeScopedAgent(req),
      onRequestPermissions: (req) => this.requestPermissions(req),
    })

    this.actionGate = new AppActionGate({
      owner: opts.owner, storage: this.storage, processHost: this.processHost, outboundGate: opts.outboundGate,
      autoUndoWindowMs: opts.autoUndoWindowMs, onError: reportError,
      nowMs: this.nowMs, timeZone: opts.timeZone,
    })

    this.chiefBridge = new AppChiefBridge({
      owner: opts.owner, storage: this.storage, actionGate: this.actionGate,
      toolPlane: opts.toolPlane, inboxPort: opts.inboxPort,
      perceptionBridge: opts.perceptionBridge, onError: reportError, nowMs: this.nowMs,
    })

    this.hotReloader = new AppHotReloader({
      owner: opts.owner, storage: this.storage, debounceMs: opts.hotReloadDebounceMs ?? 120,
      nowMs: this.nowMs, onError: reportError,
      onWorkerChanged: async (appId) => {
        const status = this.processHost.getStatus(appId)
        if (status.state === 'running' || status.state === 'spawning') await this.processHost.restartAppProcess(appId)
      },
      onManifestUpdated: (appId) => {
        this.chiefBridge.syncAppTools(appId)
        this.processHost.syncSourcePollSchedules(appId)
      },
      onIntegrityMismatch: async (appId, expectedSha, actualSha) => {
        await this.suspendIntegrityMismatch(appId, expectedSha, actualSha, false)
      },
      onEvent: (ev) => {
        if (ev.type === 'hot_reload') this.broadcastStreamEvent(ev.appId, { type: 'hot_reload', event: ev })
        else if (ev.type === 'permission_approval_required') this.broadcastStreamEvent(ev.appId, { type: 'permission_approval_required', event: ev })
        else if (ev.type === 'integrity_mismatch') this.broadcastStreamEvent(ev.appId, { type: 'integrity_mismatch', event: ev })
        else this.broadcastStreamEvent(ev.appId, { type: 'reload_error', event: ev })
      },
    })

    this.processHost.onStateChange((snapshot) => {
      this.broadcastStreamEvent(snapshot.appId, { type: 'process_state', snapshot })
    })

    this.builder = new AppBuilderService({
      owner: opts.owner, installedRootDir: this.installedRootDir, storage: this.storage,
      buildsRootDir: join(this.tenantDir, 'builds'), pendingRootDir: this.pendingRootDir, nowMs: this.nowMs, onError: reportError,
      codingAgentRunner: opts.codingAgentRunner, onBuildFinished: opts.onAppBuildFinished,
      holdForApproval: (sourceDir) => mountDirectoryAppForLoader({
        sourceDir, owner: this.owner, enabled: true, storage: this.storage, nowMs: this.nowMs,
        register: (args) => this.registerOrReloadUnlocked(args),
        enableApp: (id, enableOpts) => this.enableApp(id, enableOpts), disableApp: (id, r) => this.disableApp(id, r),
      }),
      withActivationLock: (appId, fn) => this.withAppActivationLock(appId, fn),
      verifyIntegrity: (install) => this.assertSignedPackageIntegrity(install),
      onRestoreAfterDiskRollback: (appId) => this.restoreWatchersAndTools(appId),
      onInstalledOrModified: async ({ directoryPath, manifest, approvedPermissions, expectedSnapshotSha256, deferRollbackWatch }) => {
        const res = await this.registerOrReloadUnlocked({
          owner: this.owner, directoryPath, manifest, approvedPermissions,
          expectedSnapshotSha256, deferRollbackWatch, nowMs: this.nowMs(),
        })
        return {
          activeSnapshotSha256: res.activeSnapshotSha256,
          permissionApprovalRequired: res.permissionApprovalRequired,
          hotReloadApplied: res.hotReloadApplied,
          audit: res.audit,
        }
      },
      onApprovalRequired: (appId, snapshotSha256, diff) => this.broadcastStreamEvent(appId, {
        type: 'permission_approval_required',
        event: { type: 'permission_approval_required', appId, snapshotSha256, diff, changedFiles: ['app.json'], detectedAtMs: this.nowMs() },
      }),
      getLatestData: (appId) => this.processHost.getLatestData(appId),
      getProcessState: (appId) => this.processHost.getStatus(appId).state,
    })

    this.registry = new AppRegistryService({
      owner: opts.owner, storage: this.storage,
      defaultRegistryPath: opts.defaultRegistryPath,
      defaultPublicKeyPath: opts.defaultPublicKeyPath,
      repoRootDir: opts.repoRootDir, nowMs: this.nowMs,
    })

    if (opts.toolPlane) {
      registerMultiOwnerBuilderTools(opts.toolPlane, this.owner, this.builder.createChiefTools())
    }

    for (const install of this.storage.listInstalls(this.owner)) {
      if (existsSync(install.directoryPath)) this.hotReloader.watchApp(install.appId, install.directoryPath)
      if (install.enabled) {
        this.chiefBridge.syncAppTools(install.appId)
        this.processHost.syncSourcePollSchedules(install.appId)
      }
    }
  }

  private assertOwner(owner: string): void {
    if (owner !== this.owner) throw new Error(`Owner mismatch: expected '${this.owner}'`)
  }

  /** Serializes per-app install/reload/permission-promotion activations (M3). */
  private withAppActivationLock<T>(appId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.activationQueues.get(appId) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    this.activationQueues.set(appId, next.then(() => undefined, () => undefined))
    return next
  }

  private restoreWatchersAndTools(appId: string): void {
    const restored = this.storage.getInstall(this.owner, appId)
    if (!restored) return
    if (existsSync(restored.directoryPath)) this.hotReloader.watchApp(restored.appId, restored.directoryPath)
    if (restored.enabled) {
      this.chiefBridge.syncAppTools(restored.appId)
      this.processHost.syncSourcePollSchedules(restored.appId)
    } else {
      this.chiefBridge.unregisterAppTools(restored.appId)
      this.processHost.clearSourcePollSchedules(restored.appId)
    }
  }

  private installDeps(): DirectoryAppInstallDeps {
    return {
      owner: this.owner,
      installedRootDir: this.installedRootDir,
      storage: this.storage,
      registry: this.registry,
      nowMs: this.nowMs,
      withActivationLock: (appId, fn) => this.withAppActivationLock(appId, fn),
      onRestoreAfterDiskRollback: (appId) => this.restoreWatchersAndTools(appId),
      registerInstalledUnlocked: (i) => this.registerOrReloadUnlocked(i),
    }
  }

  private broadcastStreamEvent(appId: string, ev: AppStreamEvent): void {
    const set = this.streamListeners.get(appId)
    if (!set) return
    for (const cb of [...set]) {
      try { cb(ev) } catch (err) { this.onErrorHook?.(`streamListener:${appId}`, err) }
    }
  }

  /** Returns or lazily generates an owner-local Ed25519 signing key under `stateDir/apps/<tenant>/publisher.key`. */
  ensureOwnerSigningKey(): { privateKeyPem: string; publicKeyPem: string } {
    return ensureOwnerSigningKeyPair(this.tenantDir)
  }

  private async suspendIntegrityMismatch(
    appId: string,
    expectedSha256: string,
    actualSha256: string,
    emitStream = true,
  ): Promise<void> {
    this.processHost.clearSourcePollSchedules(appId)
    this.chiefBridge.unregisterAppTools(appId)
    this.storage.setInstallEnabled(this.owner, appId, false, 'integrity_mismatch', this.nowMs())
    await this.processHost.stopIdleAppProcess(appId)
    const notice: AppProcessNotification = {
      owner: this.owner,
      appId,
      kind: 'app_notify',
      title: `Signed app '${appId}' suspended: integrity mismatch`,
      body: `Expected snapshot ${expectedSha256.slice(0, 12)}, found ${actualSha256.slice(0, 12)}.`,
      timestampMs: this.nowMs(),
    }
    this.notifications.unshift(notice)
    if (this.notifications.length > 100) this.notifications.pop()
    this.onNotificationHook?.(notice)
    if (emitStream) {
      this.broadcastStreamEvent(appId, {
        type: 'integrity_mismatch',
        event: { type: 'integrity_mismatch', appId, expectedSha256, actualSha256, detectedAtMs: this.nowMs() },
      })
    }
  }

  private assertSignedPackageIntegrity(install: InstalledDirectoryAppRecord): void {
    const check = inspectDiskSnapshotIntegrity(install)
    if (check.ok) return
    if (check.kind === 'signed_mismatch') {
      this.processHost.clearSourcePollSchedules(install.appId)
      this.chiefBridge.unregisterAppTools(install.appId)
      this.storage.setInstallEnabled(this.owner, install.appId, false, 'integrity_mismatch', this.nowMs())
      void this.processHost.stopIdleAppProcess(install.appId).catch((err) => {
        this.onErrorHook?.(`integrityStop:${install.appId}`, err)
      })
      this.broadcastStreamEvent(install.appId, {
        type: 'integrity_mismatch',
        event: {
          type: 'integrity_mismatch',
          appId: install.appId,
          expectedSha256: install.snapshotSha256,
          actualSha256: check.actualSha,
          detectedAtMs: this.nowMs(),
        },
      })
    }
    throw new Error(check.message)
  }

  /** Public integrity & snapshot-isolation guard for HTTP routes (`/files/`, `/surface`, `/preview`) (B5, M4). */
  assertAppIntegrity(appId: string): InstalledDirectoryAppRecord {
    const install = this.storage.getInstall(this.owner, appId)
    if (!install) throw new Error(`Directory app '${appId}' is not installed`)
    this.assertSignedPackageIntegrity(install)
    return install
  }

  registerOrReloadDirectoryApp(input: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly allowSignedPackageUpdate?: boolean
    readonly skipWorkerRestart?: boolean
    readonly initialEnabled?: boolean
    readonly initialDisabledReason?: string | null
    readonly nowMs: number
  }): Promise<{
    readonly appId: string
    readonly activeSnapshotSha256: string
    readonly permissionApprovalRequired: boolean
    readonly hotReloadApplied: boolean
    readonly audit: AppPublishAuditReport
  }> {
    this.assertOwner(input.owner)
    return this.withAppActivationLock(input.manifest.id, () => this.registerOrReloadUnlocked(input))
  }

  private registerOrReloadUnlocked(input: {
    readonly owner: string
    readonly directoryPath: string
    readonly manifest: DirectoryAppManifest
    readonly approvedPermissions?: AppPermissionManifest
    readonly allowSignedPackageUpdate?: boolean
    readonly skipWorkerRestart?: boolean
    readonly expectedSnapshotSha256?: string
    readonly deferRollbackWatch?: boolean
    readonly initialEnabled?: boolean
    readonly initialDisabledReason?: string | null
    readonly nowMs: number
  }): Promise<{
    readonly appId: string
    readonly activeSnapshotSha256: string
    readonly permissionApprovalRequired: boolean
    readonly hotReloadApplied: boolean
    readonly audit: AppPublishAuditReport
  }> {
    return executeRegisterOrReloadApp({
      ...input,
      storage: this.storage,
      suspendIntegrityMismatch: (id, exp, act) => this.suspendIntegrityMismatch(id, exp, act),
      watchApp: (id, dir) => this.hotReloader.watchApp(id, dir),
      unwatchApp: (id) => this.hotReloader.unwatchApp(id),
      syncAppTools: (id) => { this.chiefBridge.syncAppTools(id) },
      unregisterAppTools: (id) => this.chiefBridge.unregisterAppTools(id),
      syncSourcePollSchedules: (id) => this.processHost.syncSourcePollSchedules(id),
      clearSourcePollSchedules: (id) => this.processHost.clearSourcePollSchedules(id),
      getProcessState: (id) => this.processHost.getStatus(id).state,
      restartAppProcess: (id) => this.processHost.restartAppProcess(id),
      emitHotReload: (appId, revision, snapshotSha256, workerRestarted, reloadedAtMs) => {
        this.broadcastStreamEvent(appId, {
          type: 'hot_reload',
          event: { type: 'hot_reload', appId, revision, snapshotSha256, changedFiles: ['*'], workerRestarted, reloadedAtMs },
        })
      },
    })
  }

  wakeAppProcess(appId: string, trigger: 'open_ui' | 'source_poll_due' | 'inbox_event' | 'chief_tool_call') {
    return this.processHost.wakeAppProcess(appId, trigger)
  }

  stopIdleAppProcess(appId: string): Promise<void> {
    return this.processHost.stopIdleAppProcess(appId)
  }

  async subscribeDataStream(input: {
    readonly owner: string; readonly appId: string; readonly topic: string
    readonly params?: Readonly<Record<string, unknown>>
    readonly onFrame: (frame: AppDataSseFrame) => void; readonly signal?: AbortSignal
  }): Promise<void> {
    this.assertOwner(input.owner)
    const unsub = this.processHost.subscribeData(input.appId, input.topic || null, input.onFrame)
    const install = this.storage.getInstall(input.owner, input.appId)
    if (install?.enabled && install.manifest.workerEntryPath) {
      await this.processHost.wakeAppProcess(input.appId, 'open_ui')
    }
    if (!input.signal) return
    if (input.signal.aborted) { unsub(); return }
    await new Promise<void>((res) => { input.signal!.addEventListener('abort', () => { unsub(); res() }, { once: true }) })
  }

  subscribeAllEvents(appId: string, topic: string | null, onEvent: (ev: AppStreamEvent) => void): () => void {
    let set = this.streamListeners.get(appId)
    if (!set) { set = new Set(); this.streamListeners.set(appId, set) }
    set.add(onEvent)
    const unsubData = this.processHost.subscribeData(appId, topic, (frame) => { onEvent({ type: 'data', frame }) })
    return () => {
      unsubData()
      set?.delete(onEvent)
      if (set && set.size === 0) this.streamListeners.delete(appId)
    }
  }

  async storageOp(input: {
    readonly owner: string; readonly appId: string
    readonly op: 'get' | 'set' | 'delete' | 'list'
    readonly key?: string; readonly prefix?: string; readonly value?: unknown
  }): Promise<unknown> {
    this.assertOwner(input.owner)
    if (input.op === 'get') return this.storage.kvGet(input.owner, input.appId, String(input.key ?? ''))
    if (input.op === 'set') return this.storage.kvSet(input.owner, input.appId, String(input.key ?? ''), input.value, this.nowMs())
    if (input.op === 'delete') return this.storage.kvDelete(input.owner, input.appId, String(input.key ?? ''))
    if (input.op === 'list') return this.storage.kvList(input.owner, input.appId, input.prefix)
    throw new Error(`Unknown storage op: ${String(input.op)}`)
  }

  invokeGatedAction(input: {
    readonly owner: string; readonly appId: string; readonly actionId: string
    readonly caller: 'app_ui' | 'chief' | 'app_worker'
    readonly args: Readonly<Record<string, unknown>>
    readonly structuredAmount?: { readonly currency: string; readonly amount: number }
    readonly sessionLevel?: 'observe' | 'draft' | 'ask' | 'auto_undo' | 'silent_auto' | null
  }): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwner(input.owner)
    return this.actionGate.invoke(input)
  }

  decideAction(input: {
    readonly owner: string; readonly appId: string; readonly actionLogId: string
    readonly decision: 'approve' | 'reject'; readonly acknowledgedRedLines?: boolean
  }): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwner(input.owner)
    return this.actionGate.decidePendingAction(input)
  }

  cancelScheduledUndo(owner: string, appId: string, actionLogId: string): Promise<InvokeDirectoryAppActionResult> {
    this.assertOwner(owner)
    return this.actionGate.cancelScheduledUndo(owner, appId, actionLogId)
  }

  invokeScopedAgent(input: {
    readonly owner: string; readonly appId: string; readonly mode?: 'ask' | 'decide'
    readonly prompt?: string; readonly rubricSpec?: TypedDecisionSpec
    readonly estimatedTokens?: number; readonly estimatedCostUsd?: number
  }): Promise<{ readonly text?: string; readonly decision?: TypedDecisionResult; readonly consumedTokens: number }> {
    this.assertOwner(input.owner)
    return this.agentBridge.invoke(input)
  }

  async requestPermissions(input: {
    readonly owner: string; readonly appId: string
    readonly requested: Partial<AppPermissionManifest>; readonly reason: string
  }): Promise<{ readonly granted: boolean; readonly grantId?: string; readonly effectivePermissions: AppPermissionManifest }> {
    this.assertOwner(input.owner)
    const install = this.storage.getInstall(input.owner, input.appId)
    if (!install) throw new Error(`App '${input.appId}' not installed`)
    const merged = mergePermissions(install.approvedPermissions, input.requested)
    const diff = diffPermissions(install.approvedPermissions, merged)
    if (!diff.grew) return { granted: true, effectivePermissions: install.approvedPermissions }
    const created = this.storage.createPermissionRequest({
      owner: input.owner, appId: input.appId, requested: input.requested, reason: input.reason, nowMs: this.nowMs(),
    })
    this.broadcastStreamEvent(input.appId, {
      type: 'permission_approval_required',
      event: {
        type: 'permission_approval_required', appId: input.appId, snapshotSha256: install.snapshotSha256,
        diff, changedFiles: [], detectedAtMs: this.nowMs(),
      },
    })
    return { granted: false, grantId: created.grantId, effectivePermissions: install.approvedPermissions }
  }

  async decidePermissionRequest(input: {
    readonly owner: string; readonly appId: string; readonly grantId?: string
    readonly approve: boolean; readonly permissions?: Partial<AppPermissionManifest>
  }): Promise<{ readonly approvedPermissions: AppPermissionManifest; readonly reloaded: boolean }> {
    this.assertOwner(input.owner)
    const grant = input.grantId ? this.storage.getPermissionRequest(input.owner, input.grantId, input.appId) : null
    // The first approval is for one exact snapshot, whichever way the owner gives it. A refused app does not stay.
    if (grant?.status === 'pending' && grant.stagedSnapshotSha256 && this.getApp(input.appId)?.disabledReason === 'awaiting_owner_approval') {
      if (input.approve) return { ...await this.enableApp(input.appId, { approvedDigest: grant.stagedSnapshotSha256 }), reloaded: false }
      this.storage.decidePermissionRequest(input.owner, grant.grantId, 'denied', this.nowMs(), input.appId)
      await this.uninstallApp(input.appId)
      return { approvedPermissions: DEFAULT_DENY_PERMISSIONS, reloaded: false }
    }
    return this.withAppActivationLock(input.appId, () => executePermissionDecision({
      ...input,
      storage: this.storage,
      nowMs: this.nowMs,
      assertIntegrity: (install) => this.assertSignedPackageIntegrity(install),
      registerWithoutRestart: (args) => this.registerOrReloadUnlocked({ ...args, skipWorkerRestart: true }),
      restoreAfterRollback: (appId) => this.restoreWatchersAndTools(appId),
      notifyPermissionsUpdated: (appId, perms, forceRestart) => this.processHost.notifyPermissionsUpdated(appId, perms, forceRestart),
    }))
  }

  exportChiefActionTools(owner: string): readonly ChiefMcpToolSpec[] { this.assertOwner(owner); return this.chiefBridge.exportChiefActionTools(owner) }

  asRpcContract(): AppHostRpcContract {
    return {
      registerOrReloadDirectoryApp: (i) => this.registerOrReloadDirectoryApp(i), wakeAppProcess: (id, t) => this.wakeAppProcess(id, t),
      stopIdleAppProcess: (id) => this.stopIdleAppProcess(id), subscribeDataStream: (i) => this.subscribeDataStream(i),
      storage: (i) => this.storageOp(i), invokeGatedAction: (i) => this.invokeGatedAction(i),
      invokeScopedAgent: (i) => this.invokeScopedAgent(i), requestPermissions: (i) => this.requestPermissions(i),
      exportChiefActionTools: (o) => this.exportChiefActionTools(o),
    }
  }

  listApps(): DirectoryAppListEntry[] {
    return this.storage.listInstalls(this.owner).map((install) => {
      const proc = this.processHost.getStatus(install.appId)
      return {
        id: install.appId, name: install.manifest.name, version: install.version, author: install.manifest.author,
        description: install.manifest.description, provenance: install.provenance, directoryPath: install.directoryPath,
        snapshotSha256: install.snapshotSha256, publisherKeyId: install.publisherKeyId, enabled: install.enabled,
        revision: install.revision, processState: proc.state, pid: proc.pid, crashCount: proc.crashCount,
        disabledReason: install.disabledReason, tabs: install.manifest.tabs, actions: install.manifest.actions,
        approvedPermissions: install.approvedPermissions, hasWorker: Boolean(install.manifest.workerEntryPath),
        pendingPermissionRequests: this.storage.listPermissionRequests(this.owner, install.appId, 'pending').length,
        updatedAt: install.updatedAt,
      }
    })
  }

  getApp(appId: string): InstalledDirectoryAppRecord | null { return this.storage.getInstall(this.owner, appId) }

  renderTabSurface(appId: string, tabId?: string): BundledDirectoryAppTab & {
    readonly manifest: DirectoryAppManifest; readonly revision: number; readonly snapshotSha256: string
    readonly approvedPermissions: AppPermissionManifest; readonly processState: AppProcessState
  } {
    const install = this.storage.getInstall(this.owner, appId)
    if (!install) throw new Error(`Directory app '${appId}' is not installed`)
    this.assertSignedPackageIntegrity(install)
    const bundled = bundleDirectoryAppTab(install.directoryPath, install.manifest, install.approvedPermissions, tabId)
    return { ...bundled, manifest: install.manifest, revision: install.revision, snapshotSha256: install.snapshotSha256, approvedPermissions: install.approvedPermissions, processState: this.processHost.getStatus(appId).state }
  }

  lintApp(appId: string): AppPublishLintDetails { return lintInstalledDirectoryApp(this.installDeps(), appId) }
  exportSignedApp(appId: string, privateKeyPemOrPath: string, outputPath?: string): ExportAppBundleResult { return exportInstalledDirectoryApp(this.installDeps(), appId, privateKeyPemOrPath, outputPath) }
  inspectPackage(source: string | Buffer, trustedPublicKeyPemOrPath?: string, opts?: { allowLocalFile?: boolean }): Promise<InspectedAppBundleSummary> { return inspectSignedAppPackage(source, trustedPublicKeyPemOrPath, opts) }
  installFromBundle(input: { readonly source: string | Buffer; readonly approvedDigest: string; readonly trustedPublicKeyPemOrPath?: string; readonly allowLocalFile?: boolean }): Promise<{ readonly install: InstalledDirectoryAppRecord; readonly verified: VerifiedAppBundle }> { return installDirectoryAppFromBundle(this.installDeps(), input) }
  installFromRegistry(input: { readonly registryId?: string; readonly entryId: string; readonly approvedDigest: string; readonly trustedPublicKeyPemOrPath?: string }): Promise<InstalledDirectoryAppRecord> { return installDirectoryAppFromRegistry(this.installDeps(), input) }

  async enableApp(appId: string, opts?: { readonly approvedDigest?: string }): Promise<InstalledDirectoryAppRecord> {
    const existing = this.storage.getInstall(this.owner, appId)
    if (!existing) throw new Error(`App '${appId}' not found`)
    let approvedPendingDigest: string | null = null
    // #1/#7: Never bypass initial digest approval; persist disk-validated manifest/version/snapshotSha256/permissions!
    if (existing.disabledReason === 'awaiting_owner_approval') {
      const validated = validateAppDirectory(existing.directoryPath)
      if (!opts?.approvedDigest || opts.approvedDigest !== validated.snapshotSha256) {
        throw new Error(
          `Directory app '${appId}' awaits initial owner approval; pass matching approvedDigest '${validated.snapshotSha256}'`,
        )
      }
      const persistedManifest: DirectoryAppManifest = {
        ...validated.manifest,
        provenance: existing.provenance,
        ...(existing.manifest.packageSignature ? { packageSignature: existing.manifest.packageSignature } : {}),
      }
      this.storage.upsertInstall({
        owner: this.owner, appId, provenance: existing.provenance, directoryPath: existing.directoryPath,
        snapshotSha256: validated.snapshotSha256, approvedPermissions: validated.manifest.permissions,
        manifest: persistedManifest, enabled: true, publisherKeyId: existing.publisherKeyId, nowMs: this.nowMs(),
      })
      approvedPendingDigest = validated.snapshotSha256
    } else {
      this.assertSignedPackageIntegrity(existing)
    }
    if (existing.disabledReason === 'repeated_crash') {
      this.processHost.resetCircuitBreaker(appId)
    }
    const updated = this.storage.setInstallEnabled(this.owner, appId, true, null, this.nowMs())
    if (!updated) throw new Error(`App '${appId}' not found`)
    try {
      this.chiefBridge.syncAppTools(appId)
      this.processHost.syncSourcePollSchedules(appId)
    } catch (err) {
      // #2: Roll back enabled/manifest snapshot if tool sync fails so boot never loops on a broken enabled app!
      this.storage.restoreInstallSnapshot(existing)
      this.chiefBridge.unregisterAppTools(appId)
      this.processHost.clearSourcePollSchedules(appId)
      throw err
    }
    if (approvedPendingDigest) {
      for (const pending of this.storage.listPermissionRequests(this.owner, appId, 'pending')) {
        if (!pending.stagedSnapshotSha256 || pending.stagedSnapshotSha256 === approvedPendingDigest) {
          this.storage.decidePermissionRequest(this.owner, pending.grantId, 'approved', this.nowMs(), appId)
        }
      }
    }
    return updated
  }

  /** Resets a tripped crash circuit breaker and restores Chief tools atomically (#5). */
  resetCircuitBreaker(appId: string) {
    const existing = this.storage.getInstall(this.owner, appId)
    this.processHost.resetCircuitBreaker(appId)
    try {
      this.chiefBridge.syncAppTools(appId)
    } catch (err) {
      if (existing) this.storage.restoreInstallSnapshot(existing)
      this.processHost.clearSourcePollSchedules(appId)
      this.chiefBridge.unregisterAppTools(appId)
      throw err
    }
    return this.processHost.getStatus(appId)
  }

  async disableApp(appId: string, reason = 'disabled_by_owner'): Promise<InstalledDirectoryAppRecord> {
    this.processHost.clearSourcePollSchedules(appId)
    await this.processHost.stopIdleAppProcess(appId)
    this.chiefBridge.unregisterAppTools(appId)
    const updated = this.storage.setInstallEnabled(this.owner, appId, false, reason, this.nowMs())
    if (!updated) throw new Error(`App '${appId}' not found`)
    return updated
  }

  async uninstallApp(appId: string, purgeStorage = false): Promise<boolean> {
    const existing = this.storage.getInstall(this.owner, appId)
    if (!existing) return false
    this.hotReloader.unwatchApp(appId)
    this.processHost.clearSourcePollSchedules(appId)
    await this.processHost.stopIdleAppProcess(appId)
    this.chiefBridge.unregisterAppTools(appId)
    if (purgeStorage) this.storage.clearAppKv(this.owner, appId)
    this.storage.deleteInstall(this.owner, appId)
    rmSync(join(this.pendingRootDir, appId), { recursive: true, force: true })
    if (existing.directoryPath.startsWith(this.installedRootDir + '/')) {
      rmSync(existing.directoryPath, { recursive: true, force: true })
    }
    return true
  }

  createApp(input: CreateAppInput): Promise<AppInlinePreviewPayload> { return this.builder.createApp(input) }
  modifyApp(input: ModifyAppInput) { return this.builder.modifyApp(input) }
  previewApp(appId: string, tabId?: string, grantId?: string): AppInlinePreviewPayload { return this.builder.previewApp(appId, tabId, grantId) }
  listNotifications(limit = 50): readonly AppProcessNotification[] { return this.notifications.slice(0, limit) }
  listDiagnostics(limit = 50): ReadonlyArray<{ context: string; error: string; atMs: number }> { return this.diagnostics.slice(0, limit) }
  listInboxEmissions(appId?: string, limit = 50): readonly AppChiefInboxRecord[] { return this.chiefBridge.listRecentEmissions(appId, limit) }
  listActionHistory(appId: string, limit = 100): AppActionLedgerEntry[] { return this.storage.listActions(this.owner, appId, limit) }

  verifyDirectoryApp(sourceDir: string) { return verifyDirectoryAppForLoader(sourceDir) }
  mountFromLoader(input: { readonly sourceDir: string; readonly owner: string; readonly enabled: boolean; readonly explicitEnable?: boolean; readonly approvedDigest?: string }) {
    return mountDirectoryAppForLoader({
      ...input, storage: this.storage, nowMs: this.nowMs,
      register: (args) => this.registerOrReloadDirectoryApp(args),
      enableApp: (id, enableOpts) => this.enableApp(id, enableOpts),
      disableApp: (id, r) => this.disableApp(id, r),
    })
  }
  async unmountFromLoader(appId: string, disableInRuntime: boolean): Promise<void> {
    await this.stopIdleAppProcess(appId)
    this.chiefBridge.unregisterAppTools(appId)
    if (disableInRuntime && this.storage.getInstall(this.owner, appId)) await this.disableApp(appId, 'unloaded_by_loader')
  }
  getLoaderStatus(appId: string) {
    const live = this.storage.getInstall(this.owner, appId)
    if (!live) return null
    return { enabled: live.enabled, version: live.version, permissions: live.enabled ? summarizeManifestPermissions(live.manifest) : [] }
  }

  async close(): Promise<void> {
    if (this.toolPlane) unregisterMultiOwnerBuilderTools(this.toolPlane, this.owner)
    await this.builder.close()
    this.hotReloader.close()
    this.actionGate.close()
    await this.processHost.close()
    this.streamListeners.clear()
  }
}

interface DirectoryAppRuntimeStoreHost { __directoryAppRuntimes?: Map<string, DirectoryAppRuntime> }

export function getOrCreateDirectoryAppRuntime(input: DirectoryAppRuntimeOptions & { readonly storeKey: object }): DirectoryAppRuntime {
  const host = input.storeKey as DirectoryAppRuntimeStoreHost
  const byOwner = host.__directoryAppRuntimes ?? (host.__directoryAppRuntimes = new Map())
  let rt = byOwner.get(input.owner)
  if (!rt) { rt = new DirectoryAppRuntime(input); byOwner.set(input.owner, rt) }
  return rt
}

export function attachDirectoryAppRuntime(storeKey: object, runtime: DirectoryAppRuntime): void {
  const host = storeKey as DirectoryAppRuntimeStoreHost
  const byOwner = host.__directoryAppRuntimes ?? (host.__directoryAppRuntimes = new Map())
  byOwner.set(runtime.owner, runtime)
}
