import type { Answer, Answers, DecisionRequest } from './decision.ts'
import { decideConversation } from './conversation.ts'
import type { ReadingContext, ReadingModels, Unavailable } from './models.ts'

export type JudgeContext = Partial<Pick<ReadingContext, 'sensitivity' | 'source' | 'session' | 'signal'>>
export type JudgeResult = Unavailable | { status: 'answered'; judge: string; answers: Answers; call?: string }

/**
 * Asks one typed question outside any conversation or draft. The owner's logged-in agent answers in a fresh
 * process, so it never shares context with whoever wrote the draft. Without an answer the caller must take the cautious path: ask the owner, or wait.
 */
export class AgentJudge {
  private readonly models: () => ReadingModels | undefined

  constructor(options: { models: () => ReadingModels | undefined }) {
    this.models = options.models
  }

  async ask(request: DecisionRequest, context: JudgeContext = {}): Promise<JudgeResult> {
    return decideConversation(this.models(), undefined, request, { sensitivity: 'normal', lane: 'live', ...context })
  }

  /** One item, one question. Undefined means there is no usable answer. */
  async one(request: DecisionRequest, question: string, context?: JudgeContext): Promise<Answer | undefined> {
    const result = await this.ask(request, context)
    return result.status === 'answered' ? result.answers[request.items[0]!.id]?.[question] : undefined
  }
}
