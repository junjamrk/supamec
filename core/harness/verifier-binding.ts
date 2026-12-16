import type { SharedTask } from './schema.ts'
import type { HarnessStore } from './store.ts'

const VERIFIER_ROLE_TOKENS = ['verif', 'review', 'auditor'] as const

export function isVerifierLikeRole(role: string | null | undefined): boolean {
  const lower = (role ?? '').trim().toLowerCase()
  if (!lower) return false
  return VERIFIER_ROLE_TOKENS.some((tok) => lower.includes(tok))
}

/**
 * Why `sessionId` may not verify `task`, or null when it is the task's verifier: a live session of
 * the task's own run, in the role the task asks for (or a verifier role), and not the session that
 * produced the work or any of its upstream generators.
 */
export function verifierBindingError(store: HarnessStore, task: SharedTask, sessionId: string): string | null {
  const session = store.getSession(sessionId)
  if (!session || session.runId !== task.runId) return `Session '${sessionId}' is not part of run '${task.runId}'`
  if (session.state === 'stopped') return `Verifier session '${sessionId}' is stopped`
  const roleOk = task.requiredRole ? session.role === task.requiredRole : isVerifierLikeRole(session.role)
  if (!roleOk) return `Session '${sessionId}' (role '${session.role}') is not the verifier for task '${task.taskId}'`
  const producers = [task.claimedBySessionId, ...task.dependsOn.map((id) => store.getTask(id)?.claimedBySessionId)]
  if (producers.includes(sessionId)) return `Session '${sessionId}' produced the work it would verify`
  return null
}
