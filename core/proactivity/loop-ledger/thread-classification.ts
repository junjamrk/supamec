import { z } from 'zod'
import type { ModelPort } from '../../ports.ts'
import type { TrustTag } from '../../knowledge/trust.ts'
import type { KbClaimRecord } from '../../knowledge/claims-store.ts'
import type { EntityLinkRecord, OpenLoopDirection, OpenLoopRecord, OpenLoopState } from './records.ts'

export interface ActiveLoopCard {
  stableCardId: string; owner: string; stream: string | null; primaryLoop: OpenLoopRecord; foldedLoops: OpenLoopRecord[]
  evidenceLinks: EntityLinkRecord[]; state: OpenLoopState; direction: OpenLoopDirection; title: string
  triggerMsgTs: number | null; waitStartedAt: number; updatedAt: number
}
export type ThreadMessageClassification = 'pure_ack' | 'nudge' | 'substantive_clear' | 'substantive_reply' | 'neutral'
export interface ThreadMessageInput { owner: string; stream: string; accountId?: string; dedupeKey?: string; direction: 'in' | 'out'; text: string; msgTs: number; messageId?: string; entityKeys?: readonly string[] }
export interface ThreadTransitionResult { classification: ThreadMessageClassification; affectedLoops: OpenLoopRecord[]; waitTimersReset: boolean }
export interface ExtractedCommitmentCandidate {
  dedupeKey?: string; direction: OpenLoopDirection; title: string; quote: string; subjectId?: string; qualifier?: string
  entityKeys?: readonly string[]; linkKind?: string; staleAfterMs?: number; dueAtIso?: string; trustTag?: TrustTag; confidence?: number
}
export type CommitmentExtractorFn = (input: {
  owner: string; stream: string; rev: string; messages: ReadonlyArray<{ messageId: string; text: string; ts: number; isSelf: boolean }>
}) => Promise<readonly ExtractedCommitmentCandidate[]> | readonly ExtractedCommitmentCandidate[]
export interface ExtractionResult { dedupedByRev: boolean; rev: string; openLoops: OpenLoopRecord[]; claims: KbClaimRecord[]; edges: EntityLinkRecord[]; rejectedMissingQuote: number }
export interface SelfReplyClearResult { clearedLoopIds: string[]; cancelledPreResearchCount: number; expiredDraftKeys: string[]; cardTransitionedOutOfInbox: boolean }
export interface SourceFreshnessStatus { source: string; lastSyncedAtMs: number | null; ageMs: number | null; stale: boolean }
export interface SourceFreshnessReport { partial: boolean; stale: boolean; refusedAutoClose: boolean; thresholdMs: number; staleSources: SourceFreshnessStatus[]; checkedSources: SourceFreshnessStatus[] }

const PURE_ACK_PATTERNS = [
  /^(?:收到|收到啦|已收到|收到谢谢|收到，?谢谢|好的|好滴|好哒|行|了解|明白|知道了|清楚了|谢谢|多谢|感谢|谢啦|辛苦了|辛苦)$/iu,
  /^(?:ok|okay|k|kk|got\s+it|roger|ack|acknowledged|noted|thanks|thank\s+you|thx|ty|cheers|np|no\s+problem|\+1)$/iu,
  /^(?:👍+|👌+|🙏+|✅+)$/u,
]
const NUDGE_PATTERNS = [
  /(?:ping|bump|nudge|gentle\s+reminder|friendly\s+reminder|any\s+update|checking\s+in|follow\s*up)/iu,
  /(?:催一下|有进展吗|进展如何|同步下进度|麻烦看下|看下这个|有空看下|请问有消息吗|帮催下|跟进一下进度)/iu,
]
// Completion is a narrow, affirmative observation. A model may veto it but
// cannot turn an intention, negation or question into a completion receipt.
const COMPLETION = /已(?:经)?(?:处理完|处理|解决|修复|搞定|回复|提交|发送|确认|完成|合入|部署)|(?:搞定|完成|弄好|发给你|发你|修好)了|\b(?:done|fixed|resolved|sent|completed|delivered|reviewed and approved)\b/iu
const UNCERTAIN = /[?？]|没|尚未|并未|未完成|不能|不确定|如果|是否|明天|稍后|待会|我来|马上|取消|失败|\b(?:not|never|yet|if|when|will|would|should|could|later|tomorrow|pending|failed)\b|n['’]t\b|['’]ll\b/iu

function normalizeReplyText(raw: string): string {
  return raw.trim().replace(/^[，,。.!！?？~～\s]+|[，,。.!！?？~～\s]+$/gu, '').replace(/\s+/gu, ' ')
}

export function classifyThreadReply(text: string, direction: 'in' | 'out'): ThreadMessageClassification {
  const normalized = normalizeReplyText(text)
  if (!normalized) return 'neutral'
  if (PURE_ACK_PATTERNS.some((re) => re.test(normalized))) return 'pure_ack'
  if (NUDGE_PATTERNS.some((re) => re.test(normalized)) && normalized.length <= 60) return 'nudge'
  if (direction === 'out' && COMPLETION.test(normalized) && !UNCERTAIN.test(text)) return 'substantive_clear'
  if (normalized.length >= 6) return 'substantive_reply'
  return 'neutral'
}

const threadReplyClassificationSchema = z.object({
  classification: z.enum(['pure_ack', 'nudge', 'substantive_clear', 'substantive_reply', 'neutral']),
})

export async function classifyThreadReplyWithModel(
  text: string, direction: 'in' | 'out', modelPort?: ModelPort, sensitivity: 'normal' | 'l4' | 'unknown' = 'normal',
): Promise<ThreadMessageClassification> {
  const fallback = classifyThreadReply(text, direction)
  if (!modelPort || !normalizeReplyText(text)) return fallback
  try {
    const res = await modelPort.generate({
      purpose: 'classify', promptVersion: 'open-loop-reply-v1', sensitivity,
      instructions: [
        'Classify a thread message into one of:',
        '- pure_ack: brief acknowledgement ("收到", "谢谢", "ok", "thanks") that does NOT resolve or advance work',
        '- nudge: brief reminder/ping ("催一下", "ping", "any update?") without substantive content',
        '- substantive_clear: owner ("out") explicitly reports completed work, never a promise, question or plan',
        '- substantive_reply: concrete informational reply or follow-up question/action',
        '- neutral: empty or irrelevant noise',
      ].join('\n'),
      context: JSON.stringify({ direction, text: text.slice(0, 600) }),
      schemaName: 'ThreadReplyClassification', output: threadReplyClassificationSchema,
    })
    if (res.classification === 'substantive_clear' && fallback !== 'substantive_clear') return fallback
    return res.classification
  } catch { return fallback }
}
