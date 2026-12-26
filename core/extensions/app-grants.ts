import type { AppPermissionManifest, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { describeActionGrowth } from './app-action-policy.ts'
import type { AppHostStorage, AppPermissionRequestRecord, InstalledDirectoryAppRecord } from './app-storage.ts'
import { diffPermissions, type PermissionGrowthDiff } from './directory-app-manifest.ts'

/** What a new version would be allowed that the owner has not agreed to: permissions, and limits or autonomy of actions. */
export function diffGrant(
  install: InstalledDirectoryAppRecord, next: DirectoryAppManifest,
  approved: AppPermissionManifest = install.approvedPermissions,
): PermissionGrowthDiff {
  return diffPermissions(approved, next.permissions, describeActionGrowth(install.manifest, next))
}

/** Asks the owner once about the exact files now in an app's folder, in place of older questions about that folder. */
export function requestSnapshotApproval(storage: AppHostStorage, input: {
  readonly owner: string
  readonly appId: string
  readonly manifest: DirectoryAppManifest
  readonly snapshotSha256: string
  readonly diff: PermissionGrowthDiff
  readonly nowMs: number
}): AppPermissionRequestRecord {
  const { owner, appId, snapshotSha256, diff, nowMs } = input
  let current: AppPermissionRequestRecord | undefined
  for (const grant of storage.listPermissionRequests(owner, appId, 'pending')) {
    if (grant.stagedDir || !grant.stagedSnapshotSha256) continue
    if (grant.stagedSnapshotSha256 === snapshotSha256) current = grant
    else storage.decidePermissionRequest(owner, grant.grantId, 'denied', nowMs, appId)
  }
  return current ?? storage.createPermissionRequest({
    owner, appId, requested: input.manifest.permissions, reason: growthReason(diff), stagedSnapshotSha256: snapshotSha256, nowMs,
  })
}

export function growthReason(diff: PermissionGrowthDiff): string {
  return diff.actionChanges.length > 0
    ? `The new version changes what its actions may do. ${diff.actionChanges.join('; ')}`.slice(0, 2_000)
    : 'The new version asks for more than you approved'
}
