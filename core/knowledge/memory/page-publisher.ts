import type { OwnerMemoryRecord } from '../../storage/owner-memory.ts'
import type { Store } from '../../storage/store.ts'
import { syncShareableAboutYouToWorkBrain } from '../about-you.ts'
import type { ClaimsStore } from '../claims-store.ts'
import type { DualBrainKB } from '../dual-brain.ts'
import { redactPages, removeNotesStating } from '../forget-pages.ts'

/**
 * The Chief and drafting read pages built from the facts. A change by the owner must reach them now rather than at
 * the next upkeep. One write follows another, so two changes never rewrite a page from the same old copy.
 */
export class PagePublisher {
  private writing: Promise<void> = Promise.resolve()
  private readonly host: { store: Store, claims: ClaimsStore, dualBrain: DualBrainKB, nowMs: () => number }

  constructor(host: PagePublisher['host']) { this.host = host }

  publish(owner: string, first?: () => Promise<void>): Promise<void> {
    const { store, claims, dualBrain, nowMs } = this.host
    this.writing = this.writing.then(async () => {
      await first?.()
      await syncShareableAboutYouToWorkBrain({ owner, store, claims, dualBrain, nowMs: nowMs() })
    }).catch(error => { process.stderr.write(`[supamec] Memory pages not updated: ${error instanceof Error ? error.message : String(error)}\n`) })
    return this.writing
  }

  /** Resolves once every page states what memory held when this was called. */
  settled(): Promise<void> { return this.writing }

  /** Pages, and assistants' own notes, may repeat a forgotten fact in their own lines. */
  forget(owner: string, { key, value }: Pick<OwnerMemoryRecord, 'key' | 'value'>): Promise<void> {
    const { store, dualBrain, nowMs } = this.host
    const [fact, name] = [value.trim().toLowerCase(), key.trim().toLowerCase()]
    // A short value such as "ok" says nothing by itself, so its line must name the matter as well.
    const states = (text: string) => fact !== '' && text.includes(fact) && (fact.length >= 6 || (name !== '' && text.includes(name)))
    removeNotesStating(dualBrain, owner, store.harness.listAgentSpecs(owner, { includeDisabled: true }).map(spec => spec.specId), states)
    return this.publish(owner, async () => {
      for (const brain of ['work', 'private'] as const) await redactPages({ dualBrain, brain, states, nowMs: nowMs() })
    })
  }
}
