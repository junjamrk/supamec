import type { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import type { ArrivalOutcome } from '../connectors/inbox-worker.ts'
import type { InboxEntry } from '../contracts/plan-to-nine.ts'
import { isTerminalMatterStatus } from '../personal/matters-types.ts'
import { isAutoLevel } from '../policy/autonomy.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { queueAlert } from './alert-outbox.ts'
import type { AlertHost } from './session-alerts.ts'

const RETRY_MS = 10 * 60_000
/** Six hours of trying, for a paused quota or an agent that is away. */
const MAX_TRIES = 36
const notFollowedUp: ArrivalOutcome = { state: 'later', reason: 'not_followed_up', afterMs: RETRY_MS, failed: true }

/** What each kind of timer means once it goes off. Nothing here waits for a model or an automation. */
export function timerDue(host: AlertHost, runtime: InboxSourceRuntime, onScheduleDue: () => void) {
  const asking = new Map<string, ArrivalOutcome | undefined>()

  function followUp(entry: InboxEntry, timerId: string, kind: string, delayedByMs: number, note: string | undefined): ArrivalOutcome {
    const { store, refs, ownerForKnowledge: owner, config } = host
    const matter = entry.matterId ? runtime.matterLedger.getMatter(owner, entry.matterId) : null
    if (entry.matterId && (!matter || isTerminalMatterStatus(matter.status))) return { state: 'silent', reason: 'matter_closed' }
    const session = matter?.primarySessionId ?? entry.sessionId
    // An unanswered message has no matter yet, so its session stands for it.
    const subject = matter ? timerId : session
    if (!subject) return { state: 'silent', reason: 'no_subject' }
    if (kind === 'proactive_opening' && delayedByMs > 3_600_000) return { state: 'silent', reason: 'too_late' }
    const preference = session ? new SessionPreferences(store.rawDb).list(owner).get(session) : undefined
    if (!preference?.level || preference.muted || !isAutoLevel(preference.level)) return { state: 'silent', reason: 'session_not_automatic' }
    if (asking.has(timerId)) {
      const outcome = asking.get(timerId)
      if (outcome) asking.delete(timerId)
      return outcome ?? { state: 'later', reason: 'asking' }
    }
    if (!refs.chats || entry.failureCount >= MAX_TRIES) return { state: 'silent', reason: 'not_followed_up' }
    asking.set(timerId, undefined)
    void refs.chats.followUp(owner, new Map(note ? [[subject, note]] : []))
      .then(settled => asking.set(timerId, settled.has(subject) ? { state: 'woke', reason: 'follow_up' }
        : notFollowedUp))
      .catch(error => { asking.set(timerId, notFollowedUp); config?.onError?.(error) })
    return { state: 'later', reason: 'asking' }
  }

  return async (entry: InboxEntry): Promise<ArrivalOutcome> => {
    if (entry.payload.kind !== 'timer_due') return { state: 'silent', reason: 'not_a_timer' }
    const { timerId, timerKind, delayedByMs, instructions } = entry.payload
    switch (timerKind) {
      case 'periodic':
        onScheduleDue()
        return { state: 'silent', reason: 'schedule' }
      case 'subscription_renewal':
        await runtime.renewSourceSubscription(entry.sourceId)
        return { state: 'silent', reason: 'subscription_renewed' }
      case 'reminder':
        if (entry.matterId) queueAlert(host, { type: 'matter', id: entry.matterId }, host.clock.now().getTime())
        return { state: 'silent', reason: 'reminder' }
      case 'follow_up': case 'proactive_opening':
        return followUp(entry, timerId, timerKind, delayedByMs, instructions)
    }
  }
}
