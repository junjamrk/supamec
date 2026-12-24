import type { ModelPort } from '../ports.ts'
import type { Answer, Answers, DecisionRequest } from './decision.ts'
import { decideConversation } from './conversation.ts'
import type { ReadingContext, ReadingModels, Unavailable } from './models.ts'

export type JudgeContext = Partial<Pick<ReadingContext, 'sensitivity' | 'source' | 'session' | 'signal'>>
export type JudgeResult = Unavailable | { status: 'answered'; judge: string; answers: Answers; call?: string }

/**
 * Asks one typed question outside any conversation or draft. The owner's logged-in agent answers in a fresh
 * process, so it never shares context with whoever wrote the draft. The key-based model is used only when no
 * agent can run. Without an answer the caller must take the cautious path: ask the owner, or wait.
 */
export class AgentJudge {
  private readonly models: () => ReadingModels | undefined
  private readonly fallback: () => ModelPort | undefined

  constructor(options: { models: () => ReadingModels | undefined; fallback: () => ModelPort | undefined }) {
    this.models = options.models
    this.fallback = options.fallback
  }

  async ask(request: DecisionRequest, context: JudgeContext = {}): Promise<JudgeResult> {
    const ctx: ReadingContext = { sensitivity: 'normal', lane: 'live', ...context }
    const models = this.models()
    if (models?.describe()?.available) return decideConversation(models, undefined, request, ctx)
    return decideConversation(undefined, this.fallback(), request, ctx)
  }

  /** One item, one question. Undefined means there is no usable answer. */
  async one(request: DecisionRequest, question: string, context?: JudgeContext): Promise<Answer | undefined> {
    const result = await this.ask(request, context)
    return result.status === 'answered' ? result.answers[request.items[0]!.id]?.[question] : undefined
  }
}
