import { createHash } from 'node:crypto'
import { AttentionEngine } from '../proactivity/attention.ts'
import { evaluateProactiveTrigger } from '../proactivity/engine.ts'
import { deadlineAtRisk } from '../proactivity/routine-scans.ts'
import type { SlaEscalationResult } from '../proactivity/routines.ts'
import { currentDelivery, pendingCards } from '../sessions/cards.ts'
import { sessionId } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionMessages, sessionStreams } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs, PersonalWorkerOptions } from './types.ts'

interface Host {
  store: Store
  ownerForKnowledge: string
  config: PersonalWorkerOptions | undefined
  refs: MutableBootRefs
}

type Alert = {
  kind: 'waiting' | 'deadline'
  ref: string
  room?: string
  stream?: string
  sender?: string
  template?: string
  due?: number
}

function notify({ store, ownerForKnowledge: owner, config, refs }: Host, alert: Alert, nowMs: number) {
  if (!config?.proactivity?.alertDelivery || !config.onProactiveDecision || config.owner !== owner) return
  const { kind, stream, sender, template, room, ref } = alert
  if (store.funnel.isMuted(owner, { stream, sender, template })) return
  const policy = config.proactivity
  const gate = policy?.policyGate ?? store.context.services.policyGate
  const attentionEngine = policy?.attentionEngine ?? new AttentionEngine(store.rawDb, {
    timeZone: policy?.timeZone,
    ...(gate && { initiativeFor: (actor, scope) => gate.resolveDials(actor, scope ? [scope] : []).initiative.value }),
  })
  if (attentionEngine.selectDeliveryTarget(owner, policy?.presence, nowMs) !== 'mac') return
  const title = kind === 'waiting' ? 'Someone is waiting for your reply' : 'A deadline is at risk'
  const decision = evaluateProactiveTrigger(store, {
    owner, trigger: kind === 'waiting' ? 'event' : 'sla_time', ref, title, groupKey: stream ?? ref, tier: 'L1', nowMs,
    ...(kind === 'deadline' && { ddlHours: 0 }),
  }, { ...policy, attentionEngine, frontApp: policy?.getFrontApp?.() ?? policy?.frontApp })
  if (decision.action !== 'notify_now' || decision.attention?.delivery !== 'mac') return
  config.onProactiveDecision(decision, { kind: 'candidate', ref, title, tier: 'L1', alert: kind })
  if (policy?.alertDelivery !== 'native') return
  const id = createHash('sha256').update(JSON.stringify([owner, kind, room, ref, alert.due])).digest('hex')
  refs.api?.sessionAlert(owner, { kind, id, at: nowMs, ...(room && { sessionId: room }) })
}

export function notifyReadOnlyRequest(host: Host, id: string, ref: string, nowMs: number) {
  const { store, ownerForKnowledge: owner, refs } = host
  const choice = new SessionPreferences(store.rawDb).list(owner).get(id)
  if (choice?.muted || choice?.level === 'observe') return
  const seed = sessionStreams(store, owner, refs.sourceService).find(s => sessionId(s) === id)
  if (!seed) return
  const last = sessionMessages(store, seed, 1)[0]
  if (!last || last.id !== ref || last.isSelf) return
  notify(host, { kind: 'waiting', room: id, ref, stream: last.stream, sender: last.author }, nowMs)
}

export function notifySessionAlerts(host: Host, since: number, nowMs: number, escalations: SlaEscalationResult[]) {
  const { store, ownerForKnowledge: owner, config, refs } = host
  if (!config?.proactivity?.alertDelivery || !config.onProactiveDecision || config.owner !== owner) return
  const waiting = [...pendingCards(store, owner)].filter(({ card, intent, attention }) =>
    attention === 'needs' && card.messageId && intent.createdAt >= since && intent.createdAt < nowMs)
  const risks = escalations.flatMap(esc => deadlineAtRisk(store.openLoops, owner, esc) ?? [])
  if (!waiting.length && !risks.length) return
  const preferences = new SessionPreferences(store.rawDb).list(owner)
  const streams = new Map(sessionStreams(store, owner, refs.sourceService).map(seed => [sessionId(seed), seed]))
  const rooms = new Map<string, string>()
  const hidden = new Set<string>()
  for (const [id, seed] of streams) {
    const choice = preferences.get(id)
    for (const stream of seed.streams) {
      rooms.set(stream, id)
      if (choice?.muted || choice?.level === 'observe') hidden.add(stream)
    }
  }
  for (const { intent, card } of waiting) {
    const seed = streams.get(card.sessionId)
    if (!seed || !currentDelivery(refs.sourceService, seed, intent)) continue
    const latest = sessionMessages(store, seed, 1)[0]
    if (!latest || latest.isSelf || latest.id !== card.messageId || hidden.has(latest.stream)) continue
    notify(host, { kind: 'waiting', room: card.sessionId, ref: latest.id, stream: latest.stream, sender: latest.author }, nowMs)
  }
  for (const risk of risks) {
    const { template } = risk.metadata
    const stream = risk.stream ?? undefined
    if (stream && hidden.has(stream)) continue
    notify(host, {
      kind: 'deadline', ref: risk.loopId, due: risk.slaDueAt ?? undefined, stream,
      room: stream && rooms.get(stream), sender: risk.counterparty ?? undefined,
      template: typeof template === 'string' ? template : undefined,
    }, nowMs)
  }
}
