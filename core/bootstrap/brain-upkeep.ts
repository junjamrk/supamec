import { syncShareableAboutYouToWorkBrain } from '../knowledge/about-you.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import { learnFacts, type LearnFactsResult } from '../knowledge/learned-facts.ts'
import type { Store } from '../storage/store.ts'
import type { PersonalWorkerOptions } from './types.ts'

/**
 * Keeps "about you" and the person pages current: learn from what was read and said since last time,
 * then rewrite the pages whose facts changed. Runs before the nightly consolidation and every half hour.
 */
export async function keepPagesCurrent(input: {
  store: Store
  dualBrain: DualBrainKB
  owner: string
  streamSensitivity?: NonNullable<PersonalWorkerOptions['chief']>['streamSensitivity']
  stillAllowed: () => boolean
  nowMs: number
}): Promise<LearnFactsResult> {
  const { store, dualBrain, owner, nowMs } = input
  await store.context.services.twinDirectory?.refresh()
  const result = await learnFacts(input)
  if (input.stillAllowed()) await syncShareableAboutYouToWorkBrain({ owner, store, claims: store.claims, dualBrain, nowMs })
  return result
}
