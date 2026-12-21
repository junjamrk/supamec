import type { Adoption } from './decision-parts.ts'
import { z } from 'zod'
import type { ChatLine, ChatScope, ChatVerdict } from '../derive/chat-intake-types.ts'
import type { Ref } from '../domain.ts'
import { ModelPolicyViolationError } from '../model/structured.ts'
import type { ModelPort } from '../ports.ts'
import { chatDecision, decodeChat } from './codecs.ts'
import type { DecisionRequest, Answers } from './decision.ts'
import type { ReadingContext, ReadingModels, Unavailable } from './models.ts'
import { conversationDecision, readJudgment, type Judgment } from './rubric.ts'

export interface Subject {
  line: ChatLine
  candidates?: readonly string[]
  parent?: string
}

export function conversationRequest(scope: ChatScope, kind: string, subjects: readonly Subject[]) {
  return conversationDecision(subjects.map(({line, candidates, parent}) => ({
    id: line.id,
    evidence: JSON.stringify({
      text: line.text, at: new Date(line.at).toISOString().slice(0, 16) + 'Z', ownerSpeaking: line.own || undefined,
      direct: kind === 'dm' || undefined, mentionsOwner: line.mentions.includes(scope.sessionOwner) || undefined, parent,
      A: candidates?.[0], B: candidates?.[1],
    }),
  })))
}

// Embedded hosts may supply an explicit structured port. It receives the same questions and decoder.
const labels = z.object({ items: z.array(z.object({
  id: z.string(), answers: z.record(z.union([z.string(), z.boolean()])),
}).strict()) }).strict()
export async function embeddedDecision(port: ModelPort, request: DecisionRequest, ctx: ReadingContext) {
  const { prompt, instruction } = chatDecision(request)
  const response = await port.generate({
    purpose: 'decision', promptVersion: request.rubricVersion, schemaName: 'decision_labels',
    usageContext: { origin: 'reading', stage: 'judge', source: ctx.source, session: ctx.session,
      lane: ctx.lane, purpose: request.purpose },
    instructions: instruction, sensitivity: ctx.sensitivity, context: prompt, output: labels, signal: ctx.signal,
  })
  return decodeChat(request, response)
}

type Result = Unavailable | { status: 'answered'; judge: string; answers: Answers; call?: string; adoption?: Adoption }
export async function decideConversation(
  models: ReadingModels | undefined, embedded: ModelPort | undefined, request: DecisionRequest, ctx: ReadingContext,
): Promise<Result> {
  if (embedded) {
    try {
      if (ctx.stillAllowed && !ctx.stillAllowed()) return { status: 'unavailable', reason: 'permission' }
      const answers = await embeddedDecision(embedded, request, ctx)
      return { status: 'answered', judge: embedded.model, answers }
    } catch (error) {
      if (error instanceof ModelPolicyViolationError) return { status: 'unavailable', reason: 'privacy' }
      if (error instanceof z.ZodError || (error instanceof Error && error.message === 'invalid_decision')) {
        return { status: 'unavailable', reason: 'invalid_response' }
      }
      return { status: 'unavailable', reason: 'provider_error' }
    }
  }
  if (!models) return { status: 'unavailable', reason: 'no_reading_source' }
  return models.decide(request, ctx)
}

export function actionFrom(line: ChatLine, decision: Judgment, refersTo: string | null = null, peer?: Ref): ChatVerdict | undefined {
  const kind = decision.needs_owner && !line.own ? 'request' : decision.commitment ? 'commitment' : undefined
  if (!kind) return
  return {
    anchor: line.id, kind, refersTo, counterparty: peer ?? (line.own ? line.mentions[0] ?? null : line.author),
    summary: line.text.slice(0, 80).trim(), quote: line.text.slice(0, 240).trim(), dueAt: null, confidence: 'high',
    urgency: decision.urgency === 'high' ? 'immediate' : decision.urgency === 'low' ? 'fyi' : 'soon',
  }
}

export function actionsFrom(lines: readonly ChatLine[], answers: Answers): ChatVerdict[] {
  return lines.flatMap(line => actionFrom(line, readJudgment(answers[line.id])) ?? [])
}

export const detailSchema = z.object({
  summary:z.string().trim().min(1).max(80), quote:z.string().trim().min(1).max(240),
  dueAt:z.string().datetime({ offset:true }).nullable(), replyText:z.string().trim().max(4000).nullable(),
}).strict()
export type Detail = z.infer<typeof detailSchema>

export function detailRequest(message: ChatLine, draft: boolean) {
  return {
    purpose: draft ? 'reply_draft' : 'task_evidence', stage:'deep' as const, output:detailSchema, tokens:512,
    evidence:{ text:message.text, at:message.at, ownerSpeaking:message.own },
    instruction:'Summarize the given item in its own language in up to 40 characters. Quote the exact supporting substring. ' +
      'Include an ISO deadline only when explicit. Do not imply completion. ' + (draft
        ? 'You may propose a brief factual reply to the sender. Never promise actions or reveal private information. If unsure, use null.'
        : 'Do not draft a reply. Return null for replyText.'),
  }
}

export async function embeddedDetail(port:ModelPort, line:ChatLine, ctx:ReadingContext) {
  const task = detailRequest(line,false)
  const raw = await port.generate({
    purpose:'knowledge', promptVersion:'conversation-1-detail', schemaName:'task_evidence',
    usageContext:{ origin:'reading', stage:'deep', source:ctx.source, session:ctx.session, lane:ctx.lane, purpose:task.purpose },
    instructions:task.instruction, sensitivity:ctx.sensitivity, context:JSON.stringify({ evidence:task.evidence }),
    output:task.output, signal:ctx.signal,
  })
  const details = task.output.parse(raw)
  if (!line.text.includes(details.quote) || details.replyText) throw Error('invalid_detail')
  return details
}
