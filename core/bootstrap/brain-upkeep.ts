import { syncShareableAboutYouToWorkBrain } from '../knowledge/about-you.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import { learnFacts, type LearnFactsInput, type LearnFactsResult } from '../knowledge/learned-facts.ts'
import { adoptNamedPeople } from '../knowledge/told-facts.ts'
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
} & Pick<LearnFactsInput, 'models' | 'chats'>): Promise<LearnFactsResult & { pages: number }> {
  const { store, dualBrain, owner, nowMs } = input
  await store.context.services.twinDirectory?.refresh()
  if (input.stillAllowed()) for (const slug of adoptNamedPeople(store, owner)) await dualBrain.deletePage('work', slug, `kb(work): ${slug} is known to the directory`)
  const result = await learnFacts(input)
  if (!input.stillAllowed()) return { ...result, pages: 0 }
  const { aboutYouWritten, personSlugsWritten } = await syncShareableAboutYouToWorkBrain({ owner, store, claims: store.claims, dualBrain, nowMs })
  return { ...result, pages: Number(aboutYouWritten) + personSlugsWritten.length }
}
