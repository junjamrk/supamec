import type { OutboundIntentRecord } from '../outbound/intent-types.ts'
import { outboundAutonomyAction, outboundAutonomyAudience, type AutonomyAction, type AutonomyAudience } from './autonomy.ts'

export interface AutonomyOutcome {
  approvedUnchanged: boolean
  undone: boolean
}

export const autonomyCellKey = (action: AutonomyAction, audience: AutonomyAudience) => `${action}/${audience}`

/**
 * What the owner's handling of each finished outbound action says about trust in its cell,
 * oldest first. Behaviour-tier evidence: it may only feed a passive suggestion, never a change.
 * Anything that warned about the audience or hit a red line counts toward `external`.
 */
export function autonomyHistory(intents: readonly OutboundIntentRecord[]): Map<string, AutonomyOutcome[]> {
  const history = new Map<string, AutonomyOutcome[]>()
  for (const intent of intents) {
    const undone = Boolean(intent.revertedReason) || intent.resolution === 'abandon'
    if (intent.approvedAt === null && intent.state !== 'denied' && !undone) continue
    const audience = intent.audienceWarnings.length > 0 || intent.redLines.length > 0
      ? 'external' : outboundAutonomyAudience({ targetKind: intent.targetKind })
    const key = autonomyCellKey(outboundAutonomyAction(intent.op, intent.targetKind, intent.actionKind), audience)
    const approvedUnchanged = intent.approvedAt !== null && intent.draftRevision === 1 && intent.state !== 'denied' && !intent.manualResolution
    const cell = history.get(key) ?? []
    cell.push({ approvedUnchanged, undone })
    history.set(key, cell)
  }
  return history
}
