import { ModelFailure } from '../model/structured.ts'
import type { ModelPort } from '../ports.ts'
import type { ReadingModels } from './models.ts'

/**
 * Structured questions for the agent the owner chose for background work, each in a context of its own.
 * Without such an agent a question fails, and whoever asked does without the answer.
 */
export function readingAgentPort(reader: () => ReadingModels | undefined): ModelPort {
  const chosen = () => {
    const choice = reader()?.describe()?.choice
    return choice ? [choice.id, choice.model].filter(Boolean).join(':') : ''
  }
  return {
    get model() { return chosen() },
    async generate(request) {
      const { usageContext, signal, abortSignal } = request
      const result = await reader()?.extract({
        purpose: usageContext?.purpose ?? request.purpose, stage: 'digest', instruction: request.instructions,
        evidence: request.context, output: request.output, tokens: 8_192,
      }, {
        origin: usageContext?.origin, sensitivity: request.sensitivity, session: usageContext?.session, source: usageContext?.source,
        signal: signal ?? abortSignal, timeoutMs: 180_000,
      })
      if (result?.status === 'answered') return result.answers
      switch (result?.reason) {
        case 'limit': case 'paused': case 'permission': case 'depth': throw new ModelFailure('refused')
        case 'deadline': throw new ModelFailure('transport')
        case 'invalid_response': throw new ModelFailure('invalid_output')
        default: throw new ModelFailure('route')
      }
    },
  }
}
