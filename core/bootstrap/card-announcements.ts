import { evaluateProactiveTrigger, judgeProactiveTrigger, waitIsOpen, type ProactiveDecision, type ProactivityPolicy } from '../proactivity/engine.ts'
import { cardTriage } from '../reading/rubric.ts'
import type { FunnelCandidate } from '../storage/funnel.ts'
import type { Store } from '../storage/store.ts'
import type { PersonalWorkerOptions } from './types.ts'

/**
 * Cards no recogniser knows wait in the low-confidence drawer. The owner's agent reads them there: what asks for
 * something becomes a to-do, what is finished or asks nothing leaves the drawer, and the rest stays.
 */
export async function triageUnknownCards(
  store: Store, cards: readonly FunnelCandidate[], cardTitle: string, sensitivity: 'normal' | 'l4' | 'unknown', now: () => number,
): Promise<boolean> {
  const unknown = cards.filter(card => card.sourceKind === 'unknown_card' && card.state === 'open').slice(0, 20)
  const judge = store.context.services.judge
  if (!unknown.length || !judge) return false
  const result = await judge.ask(cardTriage(unknown.map(card => ({
    id: card.id, evidence: JSON.stringify({ text: [card.title, card.quote].join('\n'), card: cardTitle }),
  }))), { sensitivity, session: unknown[0]!.stream })
  if (result.status !== 'answered') return false
  let changed = false
  for (const read of unknown) {
    const answer = result.answers[read.id]?.kind
    // Similar cards share one drawer entry, and the owner may have dealt with it while the agent was reading.
    const entry = store.funnel.getCandidate(read.owner, read.id)
    if (answer?.type !== 'choice' || answer.choice === 'unclear' || entry?.state !== 'open') continue
    const others = entry.evidence.filter(item => item.ref !== read.anchor)
    store.funnel.upsertCandidate({ ...entry, updatedAt: now(), ...(others.length ? { evidence: others } : { state: 'done' }) })
    if (answer.choice === 'todo') {
      const said = answer.citations?.[0]?.quote ?? read.quote
      store.funnel.upsertCandidate({ ...read, id: read.id + '/' + (read.anchor ?? read.occurredAt), state: 'open', updatedAt: now(),
        tier: 'L2', sourceKind: 'recognized_card', confidence: 'medium', urgency: 'today', evidence: [{ kind: 'event', ref: read.anchor ?? read.stream }],
        reason: '代理读过卡片，认为需要你处理：' + said })
    }
    changed = true
  }
  return changed
}

/** A new card is in the inbox at once. Whether it also interrupts the owner is a separate question. */
export function announceCard(
  store: Store, config: PersonalWorkerOptions, card: FunnelCandidate, at: number, policy: ProactivityPolicy,
  effects: { refresh(): void; research(ref: string): void },
) {
  const ref = card.anchor ?? card.id
  const known = {
    owner: config.owner, trigger: 'event', tier: card.tier, groupKey: card.entityKey ?? card.stream, ref, title: card.title,
    isP0: card.urgency === 'immediate', nowMs: at,
    ...(card.dueAt ? { ddlHours: (Date.parse(card.dueAt) - at) / 3_600_000 } : {}),
  } as const
  const settle = (decision: ProactiveDecision) => {
    if (decision.action !== 'silent') effects.refresh()
    if (decision.action !== 'silent' && decision.action !== 'blocked_auto_send') effects.research(ref)
    config.onProactiveDecision?.(decision, { kind: 'candidate', ref, title: card.title, tier: card.tier })
  }
  const open = { ...known, evidence: [card.title, card.quote].filter(Boolean).join('\n') }
  if (!waitIsOpen(store, open, policy)) return settle(evaluateProactiveTrigger(store, known, policy))
  // Asking the agent takes seconds. New messages must not queue up behind it.
  effects.refresh()
  void judgeProactiveTrigger(store, open, policy).then(settle).catch(err => config.onError?.(err))
}
