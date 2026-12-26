import { canReadSessionText, delegationActor, sessionReplyView } from '../delegation-guard.ts'
import { canSessionReadTaint, type HarnessEvent, type HarnessSession } from '../schema.ts'
import type { HarnessStore } from '../store/harness-store.ts'
import {
  HarnessPolicyError,
  type HarnessCoreState,
  type ReadBoardResult,
  type WaitConditionInput,
  type WaitResult,
} from '../types.ts'

/** The session this wait answers to, so its clearance shapes what the wait reports. */
function waiter(core: HarnessCoreState, input: WaitConditionInput) {
  return delegationActor(input.forSessionId ? core.store.getSession(input.forSessionId) : null)
}

/** A matched session, with its own words dropped when the waiting session may not read them. */
function visibleSession(
  core: HarnessCoreState,
  input: WaitConditionInput,
  session: HarnessSession | null | undefined,
): (HarnessSession & { withheld?: string }) | null {
  if (!session) return session ?? null
  return sessionReplyView(waiter(core, input), session)
}

/** The event a wait matched. Its payload is the source's own words, so a reader without clearance gets none of it. */
function visibleEvent(core: HarnessCoreState, input: WaitConditionInput, event: HarnessEvent): { event?: HarnessEvent } {
  return canReadEvent(core, input, event) ? { event } : {}
}

function canReadEvent(core: HarnessCoreState, input: WaitConditionInput, event: HarnessEvent): boolean {
  const reader = input.forSessionId ? core.store.getSession(input.forSessionId) : null
  if (!reader) return true
  if (!canSessionReadTaint(reader, event.taintTags)) return false
  const source = event.sessionId && event.sessionId !== input.forSessionId ? core.store.getSession(event.sessionId) : null
  return !source || canReadSessionText(delegationActor(reader), source)
}

export function matchesWaitEvent(
  core: HarnessCoreState,
  event: HarnessEvent,
  input: WaitConditionInput,
): boolean {
  // An event carrying content the waiting session may not read never counts as a match, with two
  // exceptions: a board_message wait keeps its own louder answer (readBoard raises taint_violation),
  // and a named session reaching a state is worth reporting without its words.
  const reportsStateOnly = input.waitFor === 'session_state' && Boolean(input.targetSessionId)
  if (input.waitFor !== 'board_message' && !reportsStateOnly && !canReadEvent(core, input, event)) return false
  if (input.waitFor === 'any_event') return true
  if (input.waitFor === 'board_message') {
    if (event.kind !== 'board.posted') return false
    const payload = event.payload as { toSessionId?: string | null; topic?: string } | null
    if (input.forSessionId && payload?.toSessionId && payload.toSessionId !== input.forSessionId) {
      return false
    }
    if (input.topic && payload?.topic !== input.topic) return false
    return true
  }
  if (input.waitFor === 'task_done' || input.waitFor === 'task_update') {
    if (event.kind !== 'task.updated' && event.kind !== 'task.created' && event.kind !== 'task.claimed') {
      return false
    }
    const payload = event.payload as { taskId?: string; status?: string } | null
    if (input.targetTaskId && payload?.taskId !== input.targetTaskId) return false
    if (input.waitFor === 'task_done' && payload?.status !== 'done') return false
    return true
  }
  if (input.waitFor === 'session_state') {
    if (input.targetSessionId && event.sessionId !== input.targetSessionId) return false
    const sess = input.targetSessionId ? core.store.getSession(input.targetSessionId) : null
    if (input.targetState && sess?.state !== input.targetState) return false
    return true
  }
  return false
}

export async function waitForMailboxCondition(
  core: HarnessCoreState,
  readBoardFn: (input: {
    runId: string
    sessionId: string
    topic?: string
    sinceMs?: number
    unackedOnly?: boolean
    ack?: boolean
    limit?: number
  }) => ReadBoardResult,
  input: WaitConditionInput,
): Promise<WaitResult> {
  const timeoutMs = Math.max(0, input.timeoutMs ?? 5_000)
  const afterSeq = input.afterSeq ?? 0

  const checkImmediate = (): WaitResult | null => {
    if (input.waitFor === 'board_message') {
      if (input.forSessionId) {
        const readRes = readBoardFn({
          runId: input.runId,
          sessionId: input.forSessionId,
          topic: input.topic,
          unackedOnly: true,
        })
        if (readRes.messages.length > 0) {
          return {
            matched: true,
            timedOut: false,
            tokensConsumed: 0,
            boardMessages: readRes.messages,
            redactedCount: readRes.redactedCount,
          }
        }
        if (readRes.redactedCount > 0) {
          throw new HarnessPolicyError(
            'taint_violation',
            'I4',
            `Board messages blocked by sensitivity ceiling (${readRes.redactedCount} redacted) for session ${input.forSessionId}`,
          )
        }
      } else {
        const msgs = core.store.readBoardMessages(input.runId, {
          topic: input.topic,
          unackedOnly: true,
        })
        if (msgs.length > 0) {
          return { matched: true, timedOut: false, tokensConsumed: 0, boardMessages: msgs }
        }
      }
    } else if (input.waitFor === 'task_done' && input.targetTaskId) {
      const task = core.store.getTask(input.targetTaskId)
      if (task?.runId === input.runId && task.status === 'done') {
        return { matched: true, timedOut: false, tokensConsumed: 0, task }
      }
    } else if (input.waitFor === 'session_state' && input.targetSessionId && input.targetState) {
      const sess = core.store.getSession(input.targetSessionId)
      if (sess?.runId === input.runId && sess.state === input.targetState) {
        return { matched: true, timedOut: false, tokensConsumed: 0, session: visibleSession(core, input, sess) }
      }
    } else if (afterSeq > 0) {
      const recent = core.store.listEvents(input.runId, { afterSeq })
      const match = recent.find((ev) => matchesWaitEvent(core, ev, input))
      if (match) {
        return {
          matched: true, timedOut: false, tokensConsumed: 0, ...visibleEvent(core, input, match),
          ...(input.waitFor === 'session_state' && input.targetSessionId
            ? { session: visibleSession(core, input, core.store.getSession(input.targetSessionId)) } : {}),
        }
      }
    }
    return null
  }

  const immediate = checkImmediate()
  if (immediate) return immediate

  if (timeoutMs === 0 || input.signal?.aborted) {
    return { matched: false, timedOut: true, tokensConsumed: 0 }
  }

  return new Promise<WaitResult>((resolveWait, rejectWait) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const cleanup = () => {
      core.listeners.delete(onEvent)
      if (timer) clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
    }

    const finish = (res: WaitResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolveWait(res)
    }

    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      rejectWait(err)
    }

    const onAbort = () => {
      finish({ matched: false, timedOut: true, tokensConsumed: 0 })
    }

    const onEvent = (event: HarnessEvent) => {
      if (event.runId !== input.runId || event.seq <= afterSeq) return
      if (!matchesWaitEvent(core, event, input)) return
      try {
        if (input.waitFor === 'board_message') {
          if (input.forSessionId) {
            const readRes = readBoardFn({
              runId: input.runId,
              sessionId: input.forSessionId,
              topic: input.topic,
              unackedOnly: true,
            })
            if (readRes.messages.length === 0) {
              if (readRes.redactedCount > 0) {
                throw new HarnessPolicyError(
                  'taint_violation',
                  'I4',
                  `Board messages blocked by sensitivity ceiling (${readRes.redactedCount} redacted) for session ${input.forSessionId}`,
                )
              }
              return
            }
            finish({
              matched: true,
              timedOut: false,
              tokensConsumed: 0,
              event,
              boardMessages: readRes.messages,
              redactedCount: readRes.redactedCount,
            })
          } else {
            const msgs = core.store.readBoardMessages(input.runId, {
              topic: input.topic,
            })
            finish({ matched: true, timedOut: false, tokensConsumed: 0, event, boardMessages: msgs })
          }
          return
        }
        if ((input.waitFor === 'task_done' || input.waitFor === 'task_update') && input.targetTaskId) {
          const task = core.store.getTask(input.targetTaskId)
          if (task && task.runId !== input.runId) return
          finish({ matched: true, timedOut: false, tokensConsumed: 0, event, task })
          return
        }
        if (input.waitFor === 'session_state' && input.targetSessionId) {
          const session = core.store.getSession(input.targetSessionId)
          if (session && session.runId !== input.runId) return
          finish({
            matched: true, timedOut: false, tokensConsumed: 0,
            ...visibleEvent(core, input, event), session: visibleSession(core, input, session),
          })
          return
        }
        finish({ matched: true, timedOut: false, tokensConsumed: 0, event })
      } catch (err) {
        fail(err)
      }
    }

    core.listeners.add(onEvent)
    input.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      finish({ matched: false, timedOut: true, tokensConsumed: 0 })
    }, timeoutMs)
    timer.unref?.()
  })
}
