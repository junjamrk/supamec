import { z } from 'zod'
import type { UsageContext } from '../model/usage.ts'
import type { ChatModelPort, ModelPort } from '../ports.ts'
import { chatDecision, decodeChat } from '../reading/codecs.ts'
import { checkedRequest, invalidDecision } from '../reading/decision.ts'
import type { Unavailable } from '../reading/models.ts'
import type { SensitivityLevel } from './tools.ts'

interface OwnerChoiceInput {
  key: 'mode' | 'sources' | 'helper'
  rubricVersion: string
  instructions: string
  criteria: Readonly<Record<string, string>>
  evidence: string
  model: ModelPort | ChatModelPort
  sensitivity: SensitivityLevel
  firstParty: boolean
  timeoutMs: number
  session?: string
  signal?: AbortSignal
}

type OwnerChoice = { status: 'answered'; choice: string } | Unavailable

/** The Chief keeps its configured foreground port and accounting. The only
 *  response it can contribute is a label from the host-supplied choices. */
export async function ownerChoice(input: OwnerChoiceInput): Promise<OwnerChoice> {
  if (input.sensitivity !== 'normal' && !input.firstParty) return { status: 'unavailable', reason: 'privacy' }
  if (input.signal?.aborted) return { status: 'unavailable', reason: 'deadline' }
  const { key, model, sensitivity, rubricVersion, criteria, timeoutMs } = input
  const deadline = new AbortController()
  const signal = input.signal ? AbortSignal.any([deadline.signal, input.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  let stop: () => void = () => {}
  try {
    const request = checkedRequest({
      purpose: 'chief_' + key,
      rubricVersion,
      items: [{ id: 'request', evidence: input.evidence }],
      questions: { [key]: { type: 'choice', instructions: input.instructions, criteria } },
    })
    const { prompt, instruction } = chatDecision(request)
    const usageContext = { origin: 'owner', purpose: request.purpose, session: input.session } satisfies UsageContext
    const run = async (): Promise<unknown> => {
      if ('generate' in model) {
        const [first, ...rest] = Object.keys(criteria)
        if (!first || !rest.length) return invalidDecision()
        const row = z.object({
          id: z.literal('request'),
          answers: z.object({ [key]: z.enum([first, ...rest]) }).strict(),
        }).strict()
        return model.generate({
          purpose: 'chief', promptVersion: rubricVersion, usageContext, sensitivity,
          instructions: instruction, context: prompt, schemaName: 'ChiefChoice',
          output: z.object({ items: z.array(row).length(1) }).strict(), signal,
        })
      }
      const response = await model.turn({
        usageContext, sensitivity, instructions: instruction, messages: [{ role: 'user', content: prompt }],
        tools: [], timeoutMs, signal,
      })
      if (response.toolCalls.length) return invalidDecision()
      return JSON.parse(response.text)
    }
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new Error('cancelled'))
      signal.addEventListener('abort', stop, { once: true })
    })
    const payload = await Promise.race([run(), cancelled])
    if (signal.aborted) return { status: 'unavailable', reason: 'deadline' }
    const answer = decodeChat(request, payload).request?.[key]
    if (answer?.type !== 'choice') return invalidDecision()
    return { status: 'answered', choice: answer.choice }
  } catch (error) {
    if (signal.aborted) return { status: 'unavailable', reason: 'deadline' }
    const invalid = error instanceof SyntaxError || error instanceof z.ZodError ||
      (error instanceof Error && error.message === 'invalid_decision')
    return { status: 'unavailable', reason: invalid ? 'invalid_response' : 'provider_error' }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}
