import { twinRevisions } from '../reading/twin.ts'
import { replyPermit, taskPermit } from '../reading/task-gate.ts'
import { isDeepStrictEqual } from 'node:util'
import { messageRefSchema, parseRef } from '../domain.ts'
import type { Clock } from '../clock.ts'
import type { SourceService } from '../connectors/source-service.ts'
import type { SessionCheck, SessionPermit } from '../outbound/gate-types.ts'
import type { OutboundIntentRecord } from '../outbound/intent-types.ts'
import { isAutoLevel, outboundAutonomyAction, outboundAutonomyAudience, stricterLevel } from '../policy/autonomy.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { Store } from '../storage/store.ts'
import { cardOf } from './cards.ts'
import { belongs, matchesThread, resolveDelivery, type Conversation } from './delivery.ts'
import { sessionDirectory } from './providers.ts'
import { currentReply } from './reply-context.ts'
import { SessionPreferences } from './state.ts'

export type Authority = {
  store: Store
  clock: Clock
  sourceService?: SourceService
  policyGate: UnifiedPolicyGate
  ledger?: PersonalLedger
}

export async function conversation(deps: Authority, owner: string, id: string): Promise<Conversation | undefined> {
  const entry = (await sessionDirectory(deps, owner)).get(id)
  if (entry && (entry.seed.kind === 'person' || entry.seed.kind === 'group')) {
    return { record: entry.record, seed: entry.seed }
  }
}

/** 对这条流或这个人的快捷静音。起草和跟进都当它是停手，发送前同样要认。 */
function quickMuted(deps: Authority, owner: string, intent: OutboundIntentRecord) {
  return !!deps.store.funnel.isMuted(owner, {
    stream: intent.target, ...(intent.contactRef ? { sender: intent.contactRef } : {}),
  })
}

/** Whether the conversation's current level, mute and matrix still allow this automatic send. Local reads only. */
function settingsAllow(deps: Authority, owner: string, { record }: Conversation, intent: OutboundIntentRecord) {
  const auto = intent.sourceAuto
  if (!auto || !intent.autonomy || !isAutoLevel(intent.autonomy) || record.muted || record.level !== auto.sessionLevel) return false
  if (quickMuted(deps, owner, intent)) return false
  const { level } = deps.policyGate.resolveAutonomy(owner, outboundAutonomyAction(intent.op, intent.targetKind),
    outboundAutonomyAudience(intent), { sessionLevel: record.level, actingModel: auto.inboundModel })
  return stricterLevel(level, intent.autonomy) === intent.autonomy
}

// A direct answer takes precedence over a timer. Once either claims the conversation head,
// only an explicit owner approval or a new message can lead to another send.
function competingReply(store: Store, intent: OutboundIntentRecord) {
  const reply = intent.sourceReply
  if (!reply) return false
  return !!store.rawDb.prepare(`SELECT 1 FROM personal_outbound_intents
    WHERE owner=? AND project=? AND idempotency_key<>? AND data->>'$.sourceReply.head'=?
      AND (state IN ('submitted','confirmed','unknown')
        OR (? AND state IN ('draft','approved') AND data->>'$.sourceReply.followUp' IS NULL))
    LIMIT 1`).get(intent.owner, intent.project, intent.idempotencyKey, reply.head, Number(!!reply.followUp))
}

/** `settings` checks only what a settings change decides; it reads no source, so a settings request never waits on one. */
export async function sessionAllowed(
  deps: Authority, owner: string, intent: OutboundIntentRecord, mode: SessionCheck,
): Promise<SessionPermit> {
  const sources = deps.sourceService
  if (intent.owner !== owner || !intent.project.startsWith('session/') || !sources) return false
  const entry = await conversation(deps, owner, intent.project.slice('session/'.length))
  if (!entry || !belongs(entry, intent) || entry.record.level === 'observe') return false
  if (mode === 'settings') return settingsAllow(deps, owner, entry, intent) ? () => true : false
  const delivery = await resolveDelivery(sources, entry, deps.store)
  const { route, audience } = delivery
  if (route.grantVersion !== intent.grantVersion || route.sendChannel !== intent.sendChannel
    || !isDeepStrictEqual(intent.audience, audience)) return false
  // A member can become external without changing their ID. Recheck membership and affiliation.
  const ownerRef = parseRef(delivery.member)
  const hasExternalInAudience = audience.some(ref => {
    const parsed = parseRef(ref)
    return parsed.tenant !== ownerRef.tenant || parsed.platform !== ownerRef.platform
  })
  if (mode === 'auto' && (delivery.outsideMembers.length > 0 || hasExternalInAudience)) return false
  if (!await matchesThread(deps.store, entry, delivery, intent, mode === 'auto')) return false
  const task = intent.sourceReply?.task
  const ready = task && await taskPermit(deps.store, owner, task, deps.clock.now().getTime())
  if (task && (!ready || task.proof !== ready.ticket.proof)) return false
  const items = intent.sourceReply?.obligations
  const pending = items && await replyPermit(deps.store, owner, items, deps.clock.now().getTime())
  const card = cardOf(intent)
  const groupRosterFresh = (): boolean => {
    if (entry.seed.kind !== 'group') return true
    if (!delivery.rosterVerified || audience.length < 2) return false
    if (card?.messageId) {
      const parsedId = messageRefSchema.safeParse(card.messageId)
      if (!parsedId.success) return false
      const trig = deps.store.archive.forAccount(parsedId.data, { connector: entry.seed.source.id, sessionOwner: delivery.member })
      if (!trig || (!trig.isSelf && !audience.includes(trig.author))) return false
    }
    return true
  }
  const allowed = () => {
    if (ready && !ready.current() || items && !pending?.()) return false
    const prefs = new SessionPreferences(deps.store.rawDb).list(owner).get(entry.record.id)
    if (mode === 'auto' && (quickMuted(deps, owner, intent) || !groupRosterFresh() || competingReply(deps.store, intent))) return false
    return (prefs?.level ?? null) === entry.record.level && (mode !== 'auto' || !!prefs && !prefs.muted && prefs.autonomyAt <= intent.createdAt) &&
      currentReply(deps.store, sources, entry, intent)
  }
  if (!allowed()) return false
  // 事实过期由闸门报告为原稿失效。来源检查期间也可能过期，提交事务再核对一次。
  const facts = intent.claimRevisions
  const permit = intent.sourceReply && facts && !Array.isArray(facts) && Object.keys(facts).length
    ? () => allowed() && isDeepStrictEqual(facts, twinRevisions(deps.store, owner, Object.keys(facts), deps.clock.now()))
    : allowed
  if (mode === 'approve') return permit
  // E5 (Blocker #3 & #4 fix): Automatic group sends strictly require a live verified complete group roster
  // (re-checked synchronously inside `permit()`) that ALSO includes the triggering incoming message's author!
  if (!groupRosterFresh()) return false
  if (!card || card.messageId !== intent.sourceAuto?.inboundMessageId || card.channel !== 'needs'
    || intent.redLines.length > 0 || !settingsAllow(deps, owner, entry, intent)) return false
  return permit
}
