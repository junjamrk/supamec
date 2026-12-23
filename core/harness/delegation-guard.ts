import { hasHelperBinding, isHelperSpec } from './helper-spec.ts'
import {
  canSessionReadTaint,
  isExternalCliRuntime,
  isSensitivityPermitted,
  mergeTaintTags,
  sensitivityFromTaintTags,
  sessionSensitivityTags,
  WITHHELD_RESULT,
  type HarnessSession,
} from './schema.ts'
import type { HarnessStore } from './store.ts'

/**
 * Every delegation route asks the same three questions about its caller: may it read another
 * session's text, may it send text there, and may it start or resume a session. The answers live
 * here so a new tool, workflow step or HTTP route cannot miss one.
 */

/** The caller behind a route. `session` is null for the owner's own token and the owner's UI. */
export interface DelegationActor {
  readonly session: HarnessSession | null
  /** The session's own taint merged with this turn's, which can be higher. */
  readonly taintTags: readonly string[]
}

/** Told to the caller instead of doing the work; never empty, so a reply can always say why. */
export interface DelegationRefusal {
  readonly reason: string
}

/** Names an existing session to control, or a spec to start a new session from. */
export type DispatchRequest =
  | { readonly action: string; readonly target: HarnessSession }
  | { readonly action: string; readonly specId: unknown; readonly bindingOverrides?: Record<string, unknown> }

/** Fields that would pick a runtime, model or workspace the roster spec did not grant. */
const BINDING_OVERRIDES = ['runtimeId', 'model', 'cwd', 'sandboxTier', 'providerCeiling'] as const

export function delegationActor(
  session: HarnessSession | null | undefined,
  turnTaintTags: readonly string[] = [],
): DelegationActor {
  const base = session ?? null
  return {
    session: base,
    taintTags: base ? mergeTaintTags(base.taintTags, turnTaintTags) : [...turnTaintTags],
  }
}

/** The owner's own agent coordinates every assistant; a program or a helper reaches only its own subtree. */
export function coordinatesEveryAssistant(caller: DelegationActor): boolean {
  const self = caller.session
  if (!self) return true
  return (self.kind === 'chief' || self.role === 'chief_coordinator') && !isExternalCliRuntime(self.runtimeId)
}

function callerSensitivity(caller: DelegationActor): 'normal' | 'unknown' | 'l4' {
  return sensitivityFromTaintTags(caller.taintTags, caller.session?.maxSensitivity)
}

function isSameOrDescendantSession(
  store: Pick<HarnessStore, 'getSession'>,
  ancestorId: string,
  target: HarnessSession,
): boolean {
  let cursor: HarnessSession | null = target
  const visited = new Set<string>()
  while (cursor) {
    if (cursor.sessionId === ancestorId) return true
    if (visited.has(cursor.sessionId) || !cursor.parentSessionId) return false
    visited.add(cursor.sessionId)
    cursor = store.getSession(cursor.parentSessionId)
  }
  return false
}

/** Question 1: may this caller be shown text that `subject` produced? */
export function canReadSessionText(caller: DelegationActor, subject: HarnessSession): boolean {
  const reader = caller.session
  if (!reader || reader.sessionId === subject.sessionId) return true
  return canSessionReadTaint(reader, sessionSensitivityTags(subject))
}

/** A session record for a reply, with its own words dropped and marked withheld when private. */
export function sessionReplyView(
  caller: DelegationActor,
  session: HarnessSession,
): HarnessSession & { withheld?: string } {
  if (canReadSessionText(caller, session)) return session
  return { ...session, summary: null, withheld: WITHHELD_RESULT }
}

/**
 * Question 2: may the caller's turn deliver text to `target`? Stamps the caller's taint on the
 * target when it may, so the target's own later replies stay inside the same ceiling.
 */
export function refuseTextDelivery(
  store: Pick<HarnessStore, 'addSessionTaint'>,
  caller: DelegationActor,
  target: HarnessSession,
): DelegationRefusal | null {
  const sensitivity = callerSensitivity(caller)
  if (sensitivity === 'l4' && isExternalCliRuntime(target.runtimeId)) {
    return {
      reason: `Loophole 2 blocked: private content cannot reach external program session '${target.sessionId}' (runtime '${target.runtimeId}')`,
    }
  }
  if (!isSensitivityPermitted(sensitivity, target.providerCeiling)) {
    return {
      reason: `Loophole 2 blocked: caller sensitivity '${sensitivity}' exceeds target ceiling '${target.providerCeiling}' for session '${target.sessionId}'`,
    }
  }
  if (caller.taintTags.length > 0 || sensitivity !== 'normal') {
    store.addSessionTaint(target.sessionId, [
      ...caller.taintTags,
      ...(sensitivity === 'l4' ? ['l4'] : sensitivity === 'unknown' ? ['unknown'] : []),
    ])
  }
  return null
}

/** Question 3: may the caller start or resume this session? */
export function refuseDispatch(
  store: Pick<HarnessStore, 'getSession' | 'getAgentSpec'>,
  owner: string,
  caller: DelegationActor,
  request: DispatchRequest,
): DelegationRefusal | null {
  if (coordinatesEveryAssistant(caller)) return null
  const self = caller.session!
  if ('target' in request) {
    const { target } = request
    if (target.runId !== self.runId) {
      return { reason: `${request.action} refused: session '${target.sessionId}' belongs to another run` }
    }
    if (!isSameOrDescendantSession(store, self.sessionId, target)) {
      return {
        reason: `${request.action} refused: '${self.sessionId}' may only control itself and the assistants it started`,
      }
    }
    return null
  }
  if (request.bindingOverrides && BINDING_OVERRIDES.some(key => request.bindingOverrides![key] !== undefined)) {
    return { reason: 'Use a roster specId in the current session without overriding its binding' }
  }
  const spec = typeof request.specId === 'string' ? store.getAgentSpec(request.specId) : null
  if (!spec || spec.owner !== owner || !spec.enabled || spec.specId === self.agentSpecId
      || !isHelperSpec(spec) || !hasHelperBinding(spec)) {
    return { reason: 'Choose another enabled assistant from list_agent_specs' }
  }
  return null
}
