import { evaluateProactiveTrigger, judgeProactiveTrigger, waitIsOpen, type ProactiveDecision, type ProactivityPolicy } from '../proactivity/engine.ts'
import type { FunnelCandidate } from '../storage/funnel.ts'
import type { Store } from '../storage/store.ts'
import type { PersonalWorkerOptions } from './types.ts'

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
