import type { InstalledDirectoryAppRecord } from './app-storage.ts'

export type AppSourceReader = (input: { owner: string; appId: string; sourceId: string; limit?: number }) => Promise<unknown>

/** The owner has not let this app read this source. */
export class AppSourceDenied extends Error {}

/** Only a running app, and only a source the owner approved for it. */
export function assertSourceApproved(app: InstalledDirectoryAppRecord, sourceId: string): void {
  if (!app.enabled) throw new AppSourceDenied('App grant inactive')
  if (!app.approvedPermissions.sourceIdsReadOnly.includes(sourceId)) {
    throw new AppSourceDenied(`Permission denied: source '${sourceId}' is not in approved sourceIdsReadOnly`)
  }
}

export async function readApprovedSource(
  app: InstalledDirectoryAppRecord, read: AppSourceReader, input: { readonly sourceId: string; readonly limit?: number },
): Promise<unknown> {
  assertSourceApproved(app, input.sourceId)
  return read({ owner: app.owner, appId: app.appId, ...input })
}
