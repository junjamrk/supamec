import type { AutonomyLevel } from '../policy/autonomy.ts'
import { isAutoLevel } from '../policy/autonomy.ts'
import { ShadowAutonomyCalibrator } from '../policy/shadow-calibration.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { AgentJudge } from '../reading/agent-judge.ts'
import { sameReply } from '../reading/rubric.ts'
import type { Store } from '../storage/store.ts'
import { cardOf } from './cards.ts'

interface OwnerReply {
  store: Store
  gate: OutboundGate
  judge: AgentJudge | undefined
  owner: string
  session: string
  level: AutonomyLevel | null
  /** The message the owner answered, and the answer they wrote themselves. */
  asked: { id: string; text: string }
  reply: { id: string; text: string }
  at: number
  sensitivity: 'normal' | 'l4' | 'unknown'
}

/**
 * The owner answered in their own words although the twin had a draft for that message. The agent says whether both
 * say the same thing. Agreement counts towards suggesting a higher level. On an automatic level, a different answer is
 * a rewrite of what would have gone out, so the conversation steps down one level. Without a verdict nothing changes.
 *
 * Reads the drafts before it first waits, because the caller discards a draft the owner has overtaken.
 */
export async function learnFromOwnerReply(input: OwnerReply): Promise<boolean> {
  const { store, gate, judge, owner, session, asked, reply, at } = input
  const calibrator = new ShadowAutonomyCalibrator(store.rawDb)
  const shadow = calibrator.uncompared(owner, session, asked.id)
  const waiting = gate.listIntents(owner, { project: 'session/' + session, state: 'draft' })
    .find(intent => cardOf(intent)?.messageId === asked.id && !!intent.autonomy && isAutoLevel(intent.autonomy))
  const draft = waiting && 'text' in waiting.op ? waiting.op.text : shadow?.draftText
  if (!draft || !judge) return false
  const answer = await judge.one(sameReply(asked.text, draft, reply.text), 'reply', { session, sensitivity: input.sensitivity })
  if (answer?.type !== 'choice') return false
  const matched = answer.choice === 'same'
  if (shadow) {
    calibrator.compareOwnerReply({ owner, sessionId: session, inboundEventId: asked.id, ownerReplyEventId: reply.id,
      ownerReplyText: reply.text, matched, currentLevel: input.level, nowMs: at })
  }
  return !!waiting && !matched &&
    !!calibrator.applyAutomaticDemotion({ owner, sessionId: session, trigger: 'heavy_owner_edit', nowMs: at })
}
