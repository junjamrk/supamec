import { immutableSet } from '../sdk/collections.ts'
import type { GraphAssimilationEvent } from './graph/situation-graph.ts'
import type { SituationLoopRecord } from './types.ts'

/** A loop an assimilation just opened that is the owner's to act on and important enough to reach them now. */
export interface UrgentLoop {
  loop: SituationLoopRecord
  /** Allowed past quiet hours, deep flow and meetings. */
  isP0: boolean
  /** Confidence of the assimilation that produced the loop. */
  confidence: number
  atMs: number
}

const P0_CATEGORIES = immutableSet(['alert', 'security', 'incident', 'request'])

/** Loops opened and cleared in the same assimilation never surface. */
export function urgentLoopsFrom(ev: GraphAssimilationEvent, atMs: number): UrgentLoop[] {
  const { upsertedLoops, resolvedLoops, peerClaimedLoops, flippedToWaitingLoops } = ev.loopMutations
  const cleared = new Set([...resolvedLoops, ...peerClaimedLoops, ...flippedToWaitingLoops].map(loop => loop.loopId))
  return upsertedLoops
    .filter(loop => !cleared.has(loop.loopId) && loop.state === 'pending_me' && (loop.priority === 'P0' || loop.priority === 'P1'))
    .map(loop => ({ loop, isP0: loop.priority === 'P0' && P0_CATEGORIES.has(loop.category), confidence: ev.confidence, atMs }))
}
