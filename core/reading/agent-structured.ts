import { ModelFailure } from '../model/structured.ts'
import type { ModelRequest } from '../ports.ts'
import type { ReadingModels } from './models.ts'

/**
 * Answers a structured request with the agent the owner chose for background work, in a context of its own.
 * Returns nothing when no agent can run, so the caller may try a directly called provider. A limit, a pause or
 * a refusal is the owner's decision and is not worked around.
 */
export async function askReadingAgent<T>(models: ReadingModels | undefined, request: ModelRequest<T> & { onResolvedModel?: (model: string) => void }): Promise<{ value: T } | undefined> {
  if (!models) return undefined
  const { usageContext, signal, abortSignal } = request
  const result = await models.extract({
    purpose: usageContext?.purpose ?? request.purpose, stage: 'digest', instruction: request.instructions,
    evidence: request.context, output: request.output, tokens: 8_192,
  }, {
    sensitivity: request.sensitivity, session: usageContext?.session, source: usageContext?.source,
    signal: signal ?? abortSignal, timeoutMs: 180_000,
  })
  if (result.status === 'answered') {
    const choice = models.describe()?.choice
    if (choice) request.onResolvedModel?.([choice.id, choice.model].filter(Boolean).join(':'))
    return { value: result.answers }
  }
  switch (result.reason) {
    case 'limit': case 'paused': case 'permission': case 'depth': throw new ModelFailure('refused')
    case 'deadline': throw new ModelFailure('transport')
    default: return undefined
  }
}
