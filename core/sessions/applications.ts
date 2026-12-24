import type { AppMarket } from '../extensions/app-market.ts'
import type { InstalledDirectoryAppRecord } from '../extensions/app-storage.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { appStopped, sessionId, type SessionMessage, type SessionSeed } from './model.ts'

type AppSeed = Extract<SessionSeed, { kind: 'app' }>

const installationKey = (app: Pick<InstalledDirectoryAppRecord, 'appId' | 'installationId'>) =>
  ({ kind: 'app', scenario: app.appId, key: [app.installationId] }) as const

/** The session an installed directory app is opened as. */
export const appSessionId = (app: Pick<InstalledDirectoryAppRecord, 'appId' | 'installationId'>) => sessionId(installationKey(app))

/** The directory app a session shows. A version 1 app may share its id, so the installation decides. */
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
function directoryAppSeeds(runtime: DirectoryAppRuntime): AppSeed[] {
  return runtime.storage.listInstalls(runtime.owner).flatMap(app => {
    const stopped = app.enabled ? undefined : appStopped.safeParse(app.disabledReason).data
    if (!app.enabled && !stopped) return []
    const approvals = runtime.listActionHistory(app.appId).filter(action => action.outcome === 'pending_owner_approval').length
    const permissions = runtime.storage.listPermissionRequests(runtime.owner, app.appId, 'pending').length
    return [{
      ...installationKey(app), packId: app.appId, title: app.manifest.name, subtitle: recentNotice(runtime, app) ?? app.manifest.description,
      surface: 'ui://' + app.appId, updatedAt: app.updatedAt,
      signals: { needs: approvals + permissions + (stopped ? 1 : 0) },
      ...(stopped && { stopped }),
    }]
  })
}

export function applicationSeeds(market: AppMarket | undefined, owner: string): SessionSeed[] {
  if (market?.owner !== owner) return []
  const runtime = market.getDirectoryRuntime()
  return [...scenarioSeeds(market), ...(runtime ? directoryAppSeeds(runtime) : [])]
}

function scenarioSeeds(market: AppMarket): AppSeed[] {
  return market.activeGrants().map(grant => {
    const { manifest, installation } = grant
    const entries = market.feed(grant)
    const latest = entries[0]?.signal
    const signals = {
      needs: entries.filter(e => e.status === 'failed').length,
      working: entries.filter(e => e.status === 'pending' || e.status === 'running').length,
      suggest: entries.filter(e => e.status === 'completed' && e.progress.decision && !e.progress.feedback).length,
    }
    return {
      kind: 'app', scenario: manifest.id, key: [installation], packId: manifest.id, title: manifest.name,
      subtitle: latest?.title ?? manifest.description, surface: manifest.sessions[0]!.surface,
      updatedAt: latest ? Date.parse(latest.observedAt) : 0, signals,
      runIds: entries.flatMap(e => Object.values(e.progress.results ?? {}).map(r => r.runId)),
    }
  })
}

export function applicationMessages(
  market: AppMarket | undefined, owner: string, seed: AppSeed,
): SessionMessage[] {
  if (market?.owner !== owner) return []
  const grant = market.activeGrants().find(g => g.manifest.id === seed.packId && g.installation === seed.key[0])
  if (!grant) return []
  return market.feed(grant).map(({ id, signal, progress }) => {
    const answers = grant.manifest.assistants.flatMap(assistant => {
      const result = progress.results?.[assistant.id]
      return result ? [assistant.name + ' · ' + result.body.slice(0, 4096)] : []
    })
    return {
      id, stream: signal.subject, author: seed.packId, name: grant.manifest.name,
      text: [signal.title, signal.summary, ...answers].filter(Boolean).join('\n'),
      isSelf: false, at: Date.parse(signal.observedAt),
    }
  })
}
