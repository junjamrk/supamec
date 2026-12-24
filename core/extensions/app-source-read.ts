import type { InstalledDirectoryAppRecord } from './app-storage.ts'

export type AppSourceReader = (input: { owner: string; appId: string; sourceId: string; limit?: number }) => Promise<unknown>

/** The owner has not let this app read this source. */
export class AppSourceDenied extends Error {}

/** `sources.read` for an app's page: only a running app, only a source the owner approved for it. */
export async function readApprovedSource(
  app: InstalledDirectoryAppRecord, read: AppSourceReader, input: { readonly sourceId: string; readonly limit?: number },
): Promise<unknown> {
  if (!app.enabled) throw new AppSourceDenied('App grant inactive')
  if (!app.approvedPermissions.sourceIdsReadOnly.includes(input.sourceId)) {
    throw new AppSourceDenied(`Permission denied: source '${input.sourceId}' is not in approved sourceIdsReadOnly`)
  }
  return read({ owner: app.owner, appId: app.appId, ...input })
}
