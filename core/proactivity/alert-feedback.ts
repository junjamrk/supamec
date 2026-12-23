import type { UnifiedPolicyGate } from '../policy/gate.ts'
import type { StreamSeed } from '../sessions/model.ts'
import { sessionMessages } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'
import type { AlertEvidence, AttentionEngine } from './attention.ts'

export function alertInstruction(gate: UnifiedPolicyGate | undefined, owner: string, question: string) {
  const command = /^(?:请)?(少说|多说|少提醒|多提醒)(?:一?点|一些)?[吧。！!]?$/u.exec(question)
  if (!gate) return
  if (command) {
    const less = command[1]!.startsWith('少')
    gate.setDial(owner, 'owner', 'alertFrequency', less ? 'less' : 'more')
    return less ? '我会少打扰你。有人等回复时先放进简报，临近截止仍会提醒。'
      : '我会多提醒你。有人等你回复时也会考虑提醒，仍遵守静音和每日上限。'
  }
  if (/^(?:请)?恢复默认提醒[。！!]?$/u.test(question)) {
    gate.resetDial(owner, 'owner', 'alertFrequency')
    return '已恢复默认。等不了的事才会打扰你。'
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
