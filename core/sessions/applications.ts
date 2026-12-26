import type { InstalledDirectoryAppRecord } from '../extensions/app-storage.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { appStopped, sessionId, type SessionSeed } from './model.ts'

type AppSeed = Extract<SessionSeed, { kind: 'app' }>

const installationKey = (app: Pick<InstalledDirectoryAppRecord, 'appId' | 'installationId'>) =>
  ({ kind: 'app', scenario: app.appId, key: [app.installationId] }) as const

/** The session an installed app is opened as. */
export const appSessionId = (app: Pick<InstalledDirectoryAppRecord, 'appId' | 'installationId'>) => sessionId(installationKey(app))

/** The app a session shows, unless it was uninstalled and installed again since. */
export function sessionApp(runtime: DirectoryAppRuntime, seed: AppSeed): InstalledDirectoryAppRecord | null {
  const app = runtime.getApp(seed.packId)
  return app && app.installationId === seed.key[0] ? app : null
}

const NOTICE_SHOWN_MS = 24 * 3_600_000

function recentNotice(runtime: DirectoryAppRuntime, app: InstalledDirectoryAppRecord): string | undefined {
  const notice = runtime.listNotifications(5, app.appId).find(item => item.kind !== 'crash_restart')
  if (!notice || runtime.now() - notice.timestampMs > NOTICE_SHOWN_MS) return undefined
  return notice.kind === 'app_notify' ? [notice.title, notice.body].filter(Boolean).join(' · ') : notice.body
}

// An app the owner switched off or has not approved yet has no entry. One a fault stopped keeps its entry, with the reason.
export function applicationSeeds(runtime: DirectoryAppRuntime | undefined, owner: string): AppSeed[] {
  if (runtime?.owner !== owner) return []
  return runtime.storage.listInstalls(owner).flatMap(app => {
    const stopped = app.enabled ? undefined : appStopped.safeParse(app.disabledReason).data
    if (!app.enabled && !stopped) return []
    const approvals = runtime.listActionHistory(app.appId).filter(action => action.outcome === 'pending_owner_approval').length
    const permissions = runtime.storage.listPermissionRequests(owner, app.appId, 'pending').length
    return [{
      ...installationKey(app), packId: app.appId, title: app.manifest.name, subtitle: recentNotice(runtime, app) ?? app.manifest.description,
      surface: 'ui://' + app.appId, updatedAt: app.updatedAt,
      signals: { needs: approvals + permissions + (stopped ? 1 : 0) },
      ...(stopped && { stopped }),
    }]
  })
}
