import { hasRecentAlert, sent, waitingEvidence } from '../storage/alert-history.ts'
import { createHash } from 'node:crypto'
import { learnFromAlerts } from '../proactivity/alert-feedback.ts'
import { AttentionEngine, type AlertEvidence } from '../proactivity/attention.ts'
import { DEADLINE_ALERT_MS } from '../proactivity/attention-math.ts'
import { judgeProactiveTrigger } from '../proactivity/engine.ts'
import { deadlineAtRisk } from '../proactivity/routine-scans.ts'
import type { SlaEscalationResult } from '../proactivity/routines.ts'
import type { AppNotice } from '../extensions/app-storage.ts'
import { currentDelivery, pendingCards } from '../sessions/cards.ts'
import { sessionId } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionMessages, sessionStreams } from '../sessions/streams.ts'
import type { Clock } from '../clock.ts'
import { isTerminalMatterStatus } from '../personal/matters-types.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs, PersonalWorkerOptions } from './types.ts'

export interface AlertHost {
  store: Store
  clock: Clock
  ownerForKnowledge: string
  config: PersonalWorkerOptions | undefined
  refs: MutableBootRefs
  attentionEngine?: AttentionEngine
}

/** Something that may be worth telling the owner, as queued in the outbox. */
export type AlertCandidate =
  | { type: 'waiting'; room: string; message: string; card?: boolean }
  | { type: 'chat'; id: string; due: number }
  | { type: 'loop'; escalation: SlaEscalationResult }
  | { type: 'matter'; id: string }
  | { type: 'app'; room: string; notice: string; about: AppNotice['kind']; text: string }

export type AlertOutcome =
  | { state: 'shown' }
  | { state: 'held'; reason: string }
  | { state: 'dropped'; reason: 'owner_handled' | 'not_current' | 'not_worth_interrupting' }

const notCurrent: AlertOutcome = { state: 'dropped', reason: 'not_current' }

type Alert = AlertEvidence & { ref: string; template?: string; urgent?: boolean }

function attentionFor({ store, config, attentionEngine }: AlertHost) {
  const policy = config?.proactivity
  const gate = policy?.policyGate ?? store.context.services.policyGate
  return policy?.attentionEngine ?? attentionEngine ?? new AttentionEngine(store.rawDb, {
    timeZone: policy?.timeZone,
    ...(gate && { initiativeFor: (actor, scope) => gate.resolveDials(actor, scope ? [scope] : []).initiative.value }),
  })
}

function enabled({ config, ownerForKnowledge: owner }: AlertHost) {
  return !!config?.proactivity?.alertDelivery && !!config.onProactiveDecision && config.owner === owner
}

/** Judging records an interruption, so ask whether the owner can be reached first. */
function unreachable(host: AlertHost, nowMs: number): string | undefined {
  const { ownerForKnowledge: owner, config, refs } = host
  if (attentionFor(host).selectDeliveryTarget(owner, config?.proactivity?.presence, nowMs) !== 'mac') return 'owner_away'
  if (config?.proactivity?.alertDelivery === 'native' && !refs.api?.alertsListening()) return 'no_open_client'
  return undefined
}

async function notify(host: AlertHost, alert: Alert, nowMs: number, text = ''): Promise<AlertOutcome> {
  const { store, ownerForKnowledge: owner, config, refs } = host
  if (!config?.proactivity || !config.onProactiveDecision) return notCurrent
  const { kind, stream, sender, template, room, ref, account, due } = alert
  if (sent(store, owner, ref, due) || store.funnel.isMuted(owner, { stream, sender, template })) return notCurrent
  const policy = config.proactivity
  const gate = policy.policyGate ?? store.context.services.policyGate
  const frequency = gate?.resolveDials(owner).extra.alertFrequency?.value
  const quiet: AlertOutcome = { state: 'dropped', reason: 'not_worth_interrupting' }
  if (kind === 'waiting' && frequency === 'less') return quiet
  const attentionEngine = attentionFor(host)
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
  if (decision.action !== 'notify_now' || decision.attention?.delivery !== 'mac') return quiet
  config.onProactiveDecision(decision, { kind: 'candidate', ref, title, tier: 'L1', alert: kind })
  if (policy.alertDelivery !== 'native') return { state: 'shown' }
  const id = createHash('sha256').update(JSON.stringify([owner, kind, room, ref, due])).digest('hex')
  return refs.api?.sessionAlert(owner, { kind, id, at: nowMs, ...(room && { sessionId: room }) })
    ? { state: 'shown' } : { state: 'held', reason: 'no_open_client' }
}

/** Rooms the owner muted or only observes never alert. */
function roomChoices({ store, ownerForKnowledge: owner, refs }: AlertHost) {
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
  return { streams, rooms, hidden }
}

async function deliverWaiting(host: AlertHost, { room, message, card }: Extract<AlertCandidate, { type: 'waiting' }>, nowMs: number): Promise<AlertOutcome> {
  const { store, ownerForKnowledge: owner, refs } = host
  const { streams, hidden } = roomChoices(host)
  const seed = streams.get(room)
  const latest = seed && sessionMessages(store, seed, 1)[0]
  if (!seed || !latest || hidden.has(latest.stream)) return notCurrent
  if (latest.isSelf) return { state: 'dropped', reason: 'owner_handled' }
  if (latest.id !== message) return notCurrent
  if (card && ![...pendingCards(store, owner)].some(({ card: open, intent, attention }) =>
    attention === 'needs' && open.sessionId === room && open.messageId === message && currentDelivery(refs.sourceService, seed, intent))) return notCurrent
  const entry = waitingEvidence(store, owner, room, message)
  if (entry?.dated) return notCurrent
  // A low-urgency message is settled already. For the rest the agent weighs the wait against the next briefing.
  return notify(host, { kind:'waiting', source:'message', room, ref:latest.id, stream:latest.stream, sender:latest.author,
    account:seed.key[2], urgent:entry?.urgency==='high' }, nowMs, entry?.urgency==='low' ? '' : latest.text)
}

async function deliverLoop(host: AlertHost, escalation: SlaEscalationResult, nowMs: number): Promise<AlertOutcome> {
  const { store, ownerForKnowledge: owner } = host
  const { rooms, hidden } = roomChoices(host)
  const risk = deadlineAtRisk(store.openLoops, owner, escalation)
  if (!risk || store.personal.rules.effect(owner, risk.loopId)) return notCurrent
  const { template, accountId } = risk.metadata
  const stream = risk.stream ?? undefined
  if (stream && hidden.has(stream)) return notCurrent
  return notify(host, {
    kind:'deadline', source:'loop', ref:risk.loopId, due:Date.parse(escalation.dueAtIso), stream,
    room:stream && rooms.get(stream), sender:risk.counterparty ?? undefined,
    account:typeof accountId === 'string' ? accountId : undefined,
    template:typeof template === 'string' ? template : undefined,
  }, nowMs)
}

async function deliverChatDeadline(host: AlertHost, { id, due }: Extract<AlertCandidate, { type: 'chat' }>, nowMs: number): Promise<AlertOutcome> {
  const { store, ownerForKnowledge: owner, config, refs } = host
  const checked = due > nowMs ? await refs.chats?.alertItem(owner, id).catch(error => { config?.onError?.(error) }) : undefined
  if (!checked?.current()) return notCurrent
  const { streams, hidden } = roomChoices(host)
  const item = checked.value()
  const { session:room, sessionOwner:account, stream, muted, observeOnly } = checked.scope
  if (!room || streams.get(room)?.key[2] !== account || muted || observeOnly || hidden.has(stream) ||
      item.state!=='pending_me' || !item.dueAt || Date.parse(item.dueAt)!==due || item.confidence!=='high' ||
      item.deadlineBasis==='inferred' || store.personal.rules.effect(owner,item.id)) return notCurrent
  return notify(host, { kind:'deadline', source:'chat', ref:item.id, event:checked.anchor,
    due, stream, account, room, sender:item.counterparty.ref }, nowMs)
}

async function deliverMatter(host: AlertHost, id: string, nowMs: number): Promise<AlertOutcome> {
  const { store, ownerForKnowledge: owner } = host
  const matter = store.context.services.inboxSourceRuntime?.matterLedger.getMatter(owner, id)
  if (!matter) return notCurrent
  if (isTerminalMatterStatus(matter.status)) return { state: 'dropped', reason: 'owner_handled' }
  if (matter.status !== 'pending_owner' && matter.status !== 'in_progress') return notCurrent
  if (matter.dueAtMs === null || matter.dueAtMs <= nowMs || store.personal.rules.effect(owner, id)) return notCurrent
  const { streams, hidden } = roomChoices(host)
  const room = matter.sessionIds.find(session => streams.has(session))
  if (matter.sessionIds.some(session => hidden.has(session)) || (room && streams.get(room)!.streams.every(stream => hidden.has(stream)))) return notCurrent
  // A chat to-do and its matter share an id, so whichever of the two asks first is the only one shown.
  return notify(host, { kind:'deadline', source:'loop', ref:matter.matterId, due:matter.dueAtMs, room }, nowMs)
}

/** The app's own words. The app decided to say them, under a host limit, so nobody judges whether they are worth it. */
function deliverAppNotice(host: AlertHost, { room, notice, text }: Extract<AlertCandidate, { type: 'app' }>, nowMs: number): AlertOutcome {
  const { store, ownerForKnowledge: owner, config, refs } = host
  const choice = new SessionPreferences(store.rawDb).list(owner).get(room)
  if (choice?.muted || choice?.level === 'observe') return notCurrent
  config?.onProactiveDecision?.({ action: 'notify_now', level: 2, burstCount: 1, mergedRefs: [notice], reason: 'app_notice' },
    { kind: 'candidate', ref: notice, title: text, tier: 'L1', alert: 'app' })
  if (config?.proactivity?.alertDelivery !== 'native') return { state: 'shown' }
  // It is as true after a locked screen as before, so its age counts from now.
  const id = createHash('sha256').update(notice).digest('hex')
  return refs.api?.sessionAlert(owner, { kind: 'app', id, at: nowMs, sessionId: room, text })
    ? { state: 'shown' } : { state: 'held', reason: 'no_open_client' }
}

/** Everything is checked against what is true now, because the candidate may have waited for hours behind a locked screen. */
export async function deliverAlert(host: AlertHost, candidate: AlertCandidate, nowMs: number): Promise<AlertOutcome> {
  if (!enabled(host)) return notCurrent
  const reason = unreachable(host, nowMs)
  if (reason) return { state: 'held', reason }
  if (candidate.type === 'waiting') return deliverWaiting(host, candidate, nowMs)
  if (candidate.type === 'loop') return deliverLoop(host, candidate.escalation, nowMs)
  if (candidate.type === 'matter') return deliverMatter(host, candidate.id, nowMs)
  if (candidate.type === 'app') return deliverAppNotice(host, candidate, nowMs)
  return deliverChatDeadline(host, candidate, nowMs)
}

/** Find what became worth telling the owner since the last scan. The outbox decides when they hear it. */
export function scanSessionAlerts(host: AlertHost, since: number, nowMs: number, escalations: readonly SlaEscalationResult[]): AlertCandidate[] {
  const { store, ownerForKnowledge: owner, refs } = host
  if (!enabled(host)) return []
  const waiting = [...pendingCards(store, owner)].flatMap(({ card, intent, attention }): AlertCandidate[] =>
    attention === 'needs' && card.messageId && !intent.sourceReply?.followUp && intent.createdAt >= since && intent.createdAt < nowMs
      ? [{ type: 'waiting', room: card.sessionId, message: card.messageId, card: true }] : [])
  const chats = refs.chats?.alertCandidates(owner,nowMs,nowMs+DEADLINE_ALERT_MS) ?? []
  const risks = [
    ...chats.flatMap(item => {
      const due = item.dueAt && Date.parse(item.dueAt)
      if (!due || due <= nowMs || due-nowMs > DEADLINE_ALERT_MS || item.state !== 'pending_me' ||
          item.confidence !== 'high' || item.deadlineBasis === 'inferred' || sent(store,owner,item.id,due)) return []
      return [{ due, candidate: { type: 'chat', id: item.id, due } as AlertCandidate }]
    }),
    ...escalations.filter(esc => deadlineAtRisk(store.openLoops, owner, esc))
      .map(escalation => ({ due: Date.parse(escalation.dueAtIso), candidate: { type: 'loop', escalation } as AlertCandidate })),
  ].sort((a, b) => a.due - b.due)
  if (waiting.length || risks.length || hasRecentAlert(store,owner,nowMs)) {
    const { streams, hidden } = roomChoices(host)
    learnFromAlerts(store,owner,nowMs,attentionFor(host),streams,new Map(chats.map(c=>[c.id,c.state])),hidden)
  }
  return [...risks.map(risk => risk.candidate), ...waiting]
}
