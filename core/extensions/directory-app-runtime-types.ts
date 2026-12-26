import type { DatabaseSync } from 'node:sqlite'
import type { AppDataSseFrame, AppProcessState } from '../proactivity/scheduler/decision-log.ts'
import type { AppPermissionManifest, DirectoryAppManifest } from './directory-app-manifest.ts'
import type { InboxPort } from '../connectors/inbox-types.ts'
import type { UsageLedger } from '../model/usage.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { AutonomyLevel } from '../policy/autonomy.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { EgressBroker } from '../security/egress-broker.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import type { AppScopedAgentRunner } from './app-agent-bridge.ts'
import type { AppPreviewRef } from './app-builder.ts'
import type { AppBuild, AppCodingAgentRunner } from './app-builds.ts'
import type { AppHotReloadEvent } from './app-hot-reloader.ts'
import type { AppProcessSnapshot } from './app-process-host.ts'
import type { AppNotice, InstalledDirectoryAppRecord } from './app-storage.ts'

/** The last two settle an action whose outcome nobody could see. */
export type AppActionDecision = 'approve' | 'reject' | 'happened' | 'did_not_happen'

export interface DirectoryAppRuntimeOptions {
  readonly owner: string; readonly stateDir: string; readonly db: DatabaseSync
  readonly outboundGate?: OutboundGate; readonly toolPlane?: UnifiedToolPlane
  readonly inboxPort?: InboxPort; readonly perceptionBridge?: PerceptionBridge
  readonly usageLedger?: UsageLedger; readonly egressBroker?: EgressBroker
  readonly agentRunner?: AppScopedAgentRunner; readonly codingAgentRunner?: AppCodingAgentRunner
  /** The level the owner set for the app's entry, or nothing when they set none. */
  readonly ownerLevelFor?: (app: InstalledDirectoryAppRecord) => AutonomyLevel | null | undefined
  readonly readSource?: (input: { owner: string; appId: string; sourceId: string; limit?: number }) => Promise<unknown>
  readonly onNotification?: (notice: AppNotice) => void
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
