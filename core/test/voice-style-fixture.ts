import { z } from 'zod'
import { UsageLedger } from '../model/usage.ts'
import { decodeChat } from '../reading/codecs.ts'
import type { ReadingModels, ReadingContext } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'

/** Test-only labels supplied by each scenario. Validate through the product's chat codec. */
export function voiceStyleFixture(store: Store, options: {
  directions?: readonly ('i_owe' | 'owed_to_me' | 'waiting_on' | 'none')[]
  principles?: readonly string[]
}): Pick<ReadingModels, 'decide' | 'extract'> {
  const ledger = new UsageLedger({ db: store.rawDb, owner: 'fixture', now: Date.now })
  function receipt(purpose: string, context: ReadingContext, stage: 'judge' | 'digest') {
    const ticket = ledger.begin({
      provider: 'fixture', model: 'fixture', sourceKind: 'local',
      context: { origin: 'reading', stage, purpose, session: context.session, source: context.source },
    })
    ticket.settle('ok', { kind: 'unreported' })
    const usage = ledger.receipt(ticket.id)
    if (!usage) throw Error('Missing test receipt')
    return { judge: 'fixture', call: ticket.id, usage }
  }
  return {
    async decide(request, context) {
      const items = request.items.map(({ id }, i) => ({
        id, answers: options.directions ? { direction: options.directions[i] } : { reusable_style: !!options.principles?.length },
      }))
      return { status: 'answered', answers: decodeChat(request, { items }), ...receipt(request.purpose, context, 'judge') }
    },
    async extract(task, context) {
      const principles = z.array(z.string()).parse(options.principles)
      return { status: 'answered', answers: task.output.parse({ principles }), ...receipt(task.purpose, context, 'digest') }
    },
  }
}
