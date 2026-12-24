import { createHash } from 'node:crypto'
import type { AppNotice } from '../extensions/app-storage.ts'
import type { DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { OutboxScheduler } from '../proactivity/scheduler/outbox-scheduler.ts'
import { appSessionId } from '../sessions/applications.ts'
import { SessionPreferences } from '../sessions/state.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs } from './types.ts'

/** Alerts the owner on the app's own entry, under the same quiet hours, lock and daily budget as every other alert. */
export function createAppNoticeDelivery({ store, owner, outbox, runtime, refs }: {
  readonly store: Store
  readonly owner: string
  readonly outbox: OutboxScheduler
  readonly runtime: () => DirectoryAppRuntime | undefined
  readonly refs: MutableBootRefs
}): (notice: AppNotice) => void {
  return (notice) => {
    refs.api?.inboxEvents.changed(owner)
    const app = runtime()?.getApp(notice.appId)
    // An app that is already restarting needs nothing from the owner.
    if (!app || notice.kind === 'crash_restart') return
    const sessionId = appSessionId(app)
    if (new SessionPreferences(store.rawDb).list(owner).get(sessionId)?.muted) return
    outbox.enqueue({
      owner, recipientKey: sessionId, kind: 'alert', urgent: notice.kind === 'action_unknown', nowMs: notice.timestampMs,
      coalesceKey: `app_notice:${notice.appId}:${notice.kind}`,
      payload: {
        __sessionAlert: true,
        alert: {
          kind: 'app', id: createHash('sha256').update(notice.noticeId).digest('hex'), at: notice.timestampMs, sessionId,
          text: `${notice.title}\n${notice.body}`.slice(0, 240),
        },
      },
    })
  }
}
