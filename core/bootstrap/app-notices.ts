import type { AppNotice } from '../extensions/app-storage.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import { appSessionId } from '../sessions/applications.ts'
import { drainAlerts, queueAlert } from './alert-outbox.ts'
import type { AlertHost } from './session-alerts.ts'

/** Alerts the owner on the app's own entry, through the outbox that holds every other alert while they cannot be reached. */
export function createAppNoticeDelivery({ host, runtime }: {
  readonly host: AlertHost
  readonly runtime: () => DirectoryAppRuntime | undefined
}): (notice: AppNotice) => void {
  return (notice) => {
    host.refs.api?.inboxEvents.changed(host.ownerForKnowledge)
    const app = runtime()?.getApp(notice.appId)
    // An app that is already restarting needs nothing from the owner.
    if (!app || notice.kind === 'crash_restart') return
    const nowMs = host.clock.now().getTime()
    queueAlert(host, {
      type: 'app', room: appSessionId(app), notice: notice.noticeId, about: notice.kind,
      text: `${notice.title}\n${notice.body}`.slice(0, 240),
    }, nowMs)
    void drainAlerts(host, nowMs).catch(error => host.config?.onError?.(error))
  }
}
