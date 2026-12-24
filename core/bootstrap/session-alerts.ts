import { hasRecentAlert, sent, waitingEvidence } from '../storage/alert-history.ts'
import { createHash } from 'node:crypto'
import { learnFromAlerts } from '../proactivity/alert-feedback.ts'
import { AttentionEngine, type AlertEvidence } from '../proactivity/attention.ts'
import { DEADLINE_ALERT_MS } from '../proactivity/attention-math.ts'
import { judgeProactiveTrigger } from '../proactivity/engine.ts'
import { deadlineAtRisk } from '../proactivity/routine-scans.ts'
import type { SlaEscalationResult } from '../proactivity/routines.ts'
import { currentDelivery, pendingCards } from '../sessions/cards.ts'
import { sessionId, type SessionMessage, type StreamSeed } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionMessages, sessionStreams } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs, PersonalWorkerOptions } from './types.ts'

interface Host {
  store: Store
  ownerForKnowledge: string
  config: PersonalWorkerOptions | undefined
  refs: MutableBootRefs
  attentionEngine?: AttentionEngine
}

type Alert = AlertEvidence & { ref: string; template?: string; urgent?: boolean }

function attentionFor({ store, config, attentionEngine }: Host) {
  const policy = config?.proactivity
  const gate = policy?.policyGate ?? store.context.services.policyGate
  return policy?.attentionEngine ?? attentionEngine ?? new AttentionEngine(store.rawDb, {
    timeZone: policy?.timeZone,
    ...(gate && { initiativeFor: (actor, scope) => gate.resolveDials(actor, scope ? [scope] : []).initiative.value }),
  })
}

async function notify(host: Host, alert: Alert, nowMs: number, text = '') {
  const { store, ownerForKnowledge: owner, config, refs } = host
  if (!config?.proactivity?.alertDelivery || !config.onProactiveDecision || config.owner !== owner) return
  const { kind, stream, sender, template, room, ref, account, due } = alert
  if (sent(store, owner, ref, due) || store.funnel.isMuted(owner, { stream, sender, template })) return
  const policy = config.proactivity
  const gate = policy.policyGate ?? store.context.services.policyGate
  const frequency = gate?.resolveDials(owner).extra.alertFrequency?.value
  if (kind === 'waiting' && frequency === 'less') return
  const attentionEngine = attentionFor(host)
  if (attentionEngine.selectDeliveryTarget(owner, policy.presence, nowMs) !== 'mac') return
  const title = kind === 'waiting' ? '有人在等你回复' : '有件事快到期了'
  const decision = await judgeProactiveTrigger(store, {
    evidence: text,
    owner, trigger: kind === 'waiting' ? 'event' : 'sla_time', ref, title, groupKey: stream ?? ref, tier: 'L1', nowMs,
    isBoss: false, senderId: sender, accountId: account, category: kind,
    alert: { ...alert, active:attentionEngine.ownerWasActive(owner,nowMs) },
    ...(kind === 'waiting' && (alert.urgent || frequency === 'more') && { severity:'urgent' }),
    ...(alert.urgent && { someoneBlocked:true }),
    // An owner who asked for more reminders has already said that waiting is worse.
    ...(kind === 'waiting' && frequency === 'more' && { judgedWorse:true }),
    ...(due != null && { ddlHours: (due-nowMs) / 3_600_000 }),
  }, { ...policy, attentionEngine, frontApp: policy.getFrontApp?.() ?? policy.frontApp })
  if (decision.action !== 'notify_now' || decision.attention?.delivery !== 'mac') return
  config.onProactiveDecision(decision, { kind: 'candidate', ref, title, tier: 'L1', alert: kind })
  if (policy.alertDelivery !== 'native') return
  const id = createHash('sha256').update(JSON.stringify([owner, kind, room, ref, due])).digest('hex')
  refs.api?.sessionAlert(owner, { kind, id, at: nowMs, ...(room && { sessionId: room }) })
}

async function waitingFor(host: Host, seed: StreamSeed, last: SessionMessage, nowMs: number) {
  const { store, ownerForKnowledge: owner } = host
  const room = sessionId(seed)
  const entry = waitingEvidence(store,owner,room,last.id)
  if (entry?.dated) return
  // A low-urgency message is settled already. For the rest the agent weighs the wait against the next briefing.
  return notify(host, { kind:'waiting', source:'message', room, ref:last.id, stream:last.stream, sender:last.author,
    account:seed.key[2], urgent:entry?.urgency==='high' }, nowMs, entry?.urgency==='low' ? '' : last.text)
}

export async function notifyReadOnlyRequest(host: Host, id: string, ref: string, nowMs: number) {
  const { store, ownerForKnowledge: owner, refs } = host
  const choice = new SessionPreferences(store.rawDb).list(owner).get(id)
  if (choice?.muted || choice?.level === 'observe') return
  const seed = sessionStreams(store, owner, refs.sourceService).find(s => sessionId(s) === id)
  if (!seed) return
  const last = sessionMessages(store, seed, 1)[0]
  if (!last || last.id !== ref || last.isSelf) return
  await waitingFor(host, seed, last, nowMs)
}

export async function notifySessionAlerts(host: Host, since: number, nowMs: number, escalations: SlaEscalationResult[]) {
  const { store, ownerForKnowledge: owner, config, refs } = host
  if (!config?.proactivity?.alertDelivery || !config.onProactiveDecision || config.owner !== owner) return
  const waiting = [...pendingCards(store, owner)].filter(({ card, intent, attention }) =>
    attention === 'needs' && card.messageId && !intent.sourceReply?.followUp && intent.createdAt >= since && intent.createdAt < nowMs)
  const chats = refs.chats?.alertCandidates(owner,nowMs,nowMs+DEADLINE_ALERT_MS) ?? []
  const deadlines = chats.flatMap(item => {
    const due = item.dueAt && Date.parse(item.dueAt)
    if (!due || due <= nowMs || due-nowMs > DEADLINE_ALERT_MS || item.state !== 'pending_me' ||
        item.confidence !== 'high' || item.deadlineBasis === 'inferred' || sent(store,owner,item.id,due)) return []
    return [{due, id:item.id}]
  })
  const pending = escalations.filter(esc => deadlineAtRisk(store.openLoops, owner, esc))
  if (!waiting.length && !pending.length && !deadlines.length && !hasRecentAlert(store,owner,nowMs)) return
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
  const attention = attentionFor(host)
  learnFromAlerts(store,owner,nowMs,attention,streams,new Map(chats.map(c=>[c.id,c.state])),hidden)
  if (attention.selectDeliveryTarget(owner, config.proactivity.presence, nowMs) !== 'mac') return

  const risks = [...deadlines, ...pending.map(esc=>({due:Date.parse(esc.dueAtIso),esc}))].sort((a,b)=>a.due-b.due)
  for (const candidate of risks) {
    const { due } = candidate
    if ('esc' in candidate) {
      const risk = deadlineAtRisk(store.openLoops, owner, candidate.esc)
      if (!risk || store.personal.rules.effect(owner,risk.loopId)) continue
      const { template, accountId } = risk.metadata
      const stream = risk.stream ?? undefined
      if (stream && hidden.has(stream)) continue
      await notify(host, {
        kind:'deadline', source:'loop', ref:risk.loopId, due, stream,
        room:stream && rooms.get(stream), sender:risk.counterparty ?? undefined,
        account:typeof accountId === 'string' ? accountId : undefined,
        template:typeof template === 'string' ? template : undefined,
      }, nowMs)
    } else {
      const checked = await refs.chats?.alertItem(owner,candidate.id).catch(error => { config.onError?.(error) })
      if (!checked?.current()) continue
      const item = checked.value()
      const { session:room, sessionOwner:account, stream, muted, observeOnly } = checked.scope
      const choice = room ? new SessionPreferences(store.rawDb).list(owner).get(room) : undefined
      if (choice?.muted || choice?.level === 'observe' || !room || streams.get(room)?.key[2] !== account || muted || observeOnly || hidden.has(stream) ||
          item.state!=='pending_me' || !item.dueAt || Date.parse(item.dueAt)!==due || item.confidence!=='high' ||
          item.deadlineBasis==='inferred' || store.personal.rules.effect(owner,item.id)) continue
      await notify(host, { kind:'deadline', source:'chat', ref:item.id, event:checked.anchor,
        due, stream, account, room, sender:item.counterparty.ref }, nowMs)
    }
  }
  for (const { intent, card } of waiting) {
    const seed = streams.get(card.sessionId)
    if (!seed || !currentDelivery(refs.sourceService, seed, intent)) continue
    const latest = sessionMessages(store, seed, 1)[0]
    if (!latest || latest.isSelf || latest.id !== card.messageId || hidden.has(latest.stream)) continue
    await waitingFor(host, seed, latest, nowMs)
  }
}
