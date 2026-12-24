import { z } from 'zod'
import type { ModelPort } from '../ports.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { StreamSeed } from '../sessions/model.ts'
import { sessionMessages } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'
import type { AlertEvidence, AttentionEngine } from './attention.ts'
import { buildAlertFeedbackDecisionSpec, PLAN9_RUBRIC_VERSION } from '../reading/rubric.ts'
import { validateTypedDecisionResult } from '../reading/decision.ts'
import type { TypedDecisionResult, TypedDecisionSpec } from '../contracts/plan-to-nine.ts'

export type AlertFeedbackDecision = 'less' | 'more' | 'reset' | 'none'

/**
 * Plan-to-Nine D2: Applies a typed rubric decision (`buildAlertFeedbackDecisionSpec`)
 * to adjust the owner's alert frequency dial (zero hardcoded phrase regexes).
 */
export function applyAlertFeedbackDecision(
  gate: UnifiedPolicyGate | undefined,
  owner: string,
  decision: AlertFeedbackDecision,
): string | undefined {
  if (!gate || decision === 'none') return undefined
  if (decision === 'less') {
    gate.setDial(owner, 'owner', 'alertFrequency', 'less')
    return '我会少打扰你。有人等回复时先放进简报，临近截止仍会提醒。'
  }
  if (decision === 'more') {
    gate.setDial(owner, 'owner', 'alertFrequency', 'more')
    return '我会多提醒你。有人等你回复时也会考虑提醒，仍遵守静音和每日注意力预算。'
  }
  gate.resetDial(owner, 'owner', 'alertFrequency')
  return '已恢复默认。等到下次简报会更糟的事才会打扰你。'
}

/**
 * D1/D2: Runs the declarative `alertFeedbackQuestions` rubric via a typed decision runner,
 * validates verbatim quote citations fail-closed, and applies the resulting dial update.
 */
export async function evaluateAlertFeedback(input: {
  readonly gate: UnifiedPolicyGate | undefined
  readonly owner: string
  readonly messageId: string
  readonly text: string
  readonly runDecision: (
    spec: TypedDecisionSpec<'alert_preference'>,
  ) => Promise<TypedDecisionResult<'alert_preference'>>
}): Promise<{ readonly decision: AlertFeedbackDecision; readonly reply?: string }> {
  const spec = buildAlertFeedbackDecisionSpec({
    specId: `alert-feedback:${input.messageId}`,
    items: [{ itemId: input.messageId, sourceRef: input.messageId, text: input.text, trusted: true }],
  })
  const raw = await input.runDecision(spec)
  const verified = validateTypedDecisionResult(spec, raw)
  const answer = verified.answersByItem[input.messageId]?.alert_preference
  const decision: AlertFeedbackDecision =
    answer?.kind === 'choice' && (answer.choice === 'less' || answer.choice === 'more' || answer.choice === 'reset')
      ? answer.choice
      : 'none'
  const reply = applyAlertFeedbackDecision(input.gate, input.owner, decision)
  return { decision, ...(reply ? { reply } : {}) }
}

const alertFeedbackModelSchema = z.object({
  choice: z.enum(['none', 'less', 'more', 'reset']),
  citations: z.array(z.object({ itemId: z.string().min(1), quote: z.string().min(1) })).default([]),
})

/**
 * D1/D2 (Major #16): Runs `alertFeedbackQuestions` directly against a `ModelPort`,
 * validates verbatim quote citations fail-closed, and updates the owner's alert frequency dial.
 */
export async function evaluateAlertFeedbackWithModel(input: {
  readonly gate: UnifiedPolicyGate | undefined
  readonly owner: string
  readonly messageId: string
  readonly text: string
  readonly model: ModelPort
}): Promise<{ readonly decision: AlertFeedbackDecision; readonly reply?: string }> {
  return evaluateAlertFeedback({
    gate: input.gate,
    owner: input.owner,
    messageId: input.messageId,
    text: input.text,
    runDecision: async spec => {
      const started = Date.now()
      const output = await input.model.generate({
        purpose: 'decision',
        promptVersion: PLAN9_RUBRIC_VERSION,
        sensitivity: 'normal',
        schemaName: 'AlertFeedbackRubric',
        output: alertFeedbackModelSchema,
        instructions:
          'Classify whether the owner message adjusts alert frequency per the rubric. Cite an exact verbatim substring from the message whenever choice is less, more, or reset.',
        context: JSON.stringify({
          rubric: spec.questions.alert_preference,
          items: spec.items.map(({ itemId, text }) => ({ itemId, text })),
        }),
      })
      return {
        specId: spec.specId,
        rubricVersion: spec.rubricVersion,
        answersByItem: {
          [input.messageId]: {
            alert_preference: {
              kind: 'choice',
              choice: output.choice,
              probabilities: null,
              citations: output.citations ?? [],
            },
          },
        },
        modelId: input.model.model,
        latencyMs: Math.max(0, Date.now() - started),
      }
    },
  })
}

/**
 * Backwards-compatible entrypoint for `loop-execution.ts`.
 * Retires hardcoded Chinese command regexes per Plan-to-Nine D2; callers pass either a
 * pre-validated `AlertFeedbackDecision` or a `TypedDecisionResult<'alert_preference'>`
 * (which is verified fail-closed via `validateTypedDecisionResult`).
 */
export function alertInstruction(
  gate: UnifiedPolicyGate | undefined,
  owner: string,
  question: string,
  decisionOrResult: AlertFeedbackDecision | TypedDecisionResult<'alert_preference'> = 'none',
): string | undefined {
  if (typeof decisionOrResult === 'string') {
    return applyAlertFeedbackDecision(gate, owner, decisionOrResult)
  }
  const itemId = Object.keys(decisionOrResult.answersByItem)[0]
  if (!itemId) return undefined
  const spec = buildAlertFeedbackDecisionSpec({
    specId: decisionOrResult.specId,
    items: [{ itemId, sourceRef: itemId, text: question, trusted: true }],
  })
  try {
    const verified = validateTypedDecisionResult(spec, decisionOrResult)
    const answer = verified.answersByItem[itemId]?.alert_preference
    const choice: AlertFeedbackDecision =
      answer?.kind === 'choice' && (answer.choice === 'less' || answer.choice === 'more' || answer.choice === 'reset')
        ? answer.choice
        : 'none'
    return applyAlertFeedbackDecision(gate, owner, choice)
  } catch {
    return undefined
  }
}

const RESPONSE_WINDOW_MS = 10 * 60_000

// 只从实际发出过的打断学习。暂离、换号、消息失效等情形不算忽略。
export function learnFromAlerts(
  store: Store, owner: string, now: number, attention: AttentionEngine,
  streams: ReadonlyMap<string, StreamSeed>, chats: ReadonlyMap<string, string>, hidden: ReadonlySet<string>,
) {
  const db = store.rawDb
  const rows = db.prepare(`SELECT a.entry_id, a.created_at, a.payload_json FROM attention_ledger a
    LEFT JOIN attention_feedback f ON f.feedback_id='behavior/'||entry_id
    WHERE a.owner=? AND kind='interrupt' AND delivery='mac'
      AND json_type(payload_json,'$.alert')='object' AND a.created_at BETWEEN ? AND ?
      AND (f.feedback_id IS NULL OR f.positive=0)`).all(owner, now - 86_400_000, now)
  for (const row of rows) {
    const { ref, alert } = JSON.parse(String(row.payload_json)) as { ref: string; alert: AlertEvidence }
    const at = Number(row.created_at)
    const seed = alert.room ? streams.get(alert.room) : undefined
    if ((alert.room && !seed) || (alert.stream && hidden.has(alert.stream)) ||
        store.funnel.isMuted(owner, { stream:alert.stream, sender:alert.sender })) continue
    let action: 'replied' | 'handled' | 'ignored' | undefined
    if (alert.source === 'message') {
      if (!seed || seed.key[2] !== alert.account) continue
      const messages = sessionMessages(store, seed, 20)
      const index = messages.findIndex(m => m.id === ref && m.author === alert.sender && !m.isSelf)
      if (index < 0) continue
      const replies = messages.slice(index+1).filter(m => m.isSelf && m.at >= at && m.stream === alert.stream)
      if (replies.some(m => !db.prepare(`SELECT 1 FROM personal_outbound_intents
        WHERE owner=? AND data->>'receipt'=? AND data->>'sourceAuto' IS NOT NULL`).get(owner, m.id))) action = 'replied'
      else if (index !== messages.length-1) continue
    } else {
      const loop = alert.source === 'loop' ? store.openLoops.getUnifiedLoop(ref) : undefined
      const state = alert.source === 'chat' ? chats.get(ref) : loop?.owner === owner ? loop.unifiedState : undefined
      if (state === 'done') action = 'handled'
      else if (state !== 'pending_me' || store.personal.rules.effect(owner, ref)) continue
    }
    if (!action && alert.active && now-at >= RESPONSE_WINDOW_MS && now-at <= 2*RESPONSE_WINDOW_MS &&
        attention.ownerWasActive(owner,now) && attention.selectDeliveryTarget(owner, undefined, now) === 'mac') {
      action = 'ignored'
    }
    if (!action) continue
    db.prepare(`INSERT INTO attention_feedback(feedback_id,owner,category,sender_id,app_context,action,positive,created_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(feedback_id) DO UPDATE SET
      action=excluded.action,positive=excluded.positive,created_at=excluded.created_at
      WHERE excluded.positive>attention_feedback.positive`).run('behavior/'+row.entry_id, owner, alert.kind,
      alert.sender ?? null, alert.account ?? null, action, action === 'ignored' ? 0 : 1, now)
  }
}
