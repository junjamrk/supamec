import { z } from 'zod'
import type { Answer, DecisionRequest, Question } from './decision.ts'

// Change the version when a meaning or a label changes. Promotions belong to one version.
export const rubricVersion = 'conversation-1'
export const judgmentKind = z.enum(['needs_owner', 'worth_knowing', 'commitment', 'urgency', 'same_matter', 'answered', 'should_speak'])
export type JudgmentKind = z.infer<typeof judgmentKind>
export const judgment = z.object({
  needs_owner: z.boolean(), worth_knowing: z.boolean(), commitment: z.boolean(),
  urgency: z.enum(['low', 'normal', 'high']), same_matter: z.enum(['none', 'A', 'B']),
  answered: z.boolean(), should_speak: z.boolean(),
}).strict()
export type Judgment = z.infer<typeof judgment>
const binary = (yes: string, no: string): Question => ({ type: 'boolean', criteria: { true: yes, false: no } })

export const questions: Readonly<Record<JudgmentKind, Question>> = {
  needs_owner: binary(
    'The owner still owes an action, decision or response, including one implied by their role.',
    'Cancelled, informational, assigned to someone else, merely quoted, or already handled.',
  ),
  worth_knowing: binary(
    'A change, risk, decision, deadline, promise, result or other new fact the owner should remember.',
    'Only a request, small talk, speculation or an unchanged fact.',
  ),
  commitment: binary(
    'The speaker explicitly undertakes future work.',
    'A question, an unmet condition, a quote, a refusal or work already done.',
  ),
  urgency: { type: 'choice', criteria: {
    high: 'An active blocker or a deadline within two hours.',
    normal: 'Other tasks, definite schedules or meaningful changes.', low: 'No timely action.',
  } },
  same_matter: { type: 'choice', instructions: 'Compare the actual subject with the supplied candidates. A shared name, date or participant is insufficient.',
    criteria: { none: 'No matching candidate.', A: 'Same matter as A.', B: 'Same matter as B.' } },
  answered: binary(
    'A substantive answer to a previous explicit question, including a definite negative.',
    'No preceding question, mere acknowledgement, deflection or promise to answer later.',
  ),
  should_speak: binary(
    'A direct request for a written or spoken answer from the owner is still due. This does not authorize sending.',
    'No direct request for a response, a mere action request, a mention alone, or an answer already given.',
  ),
}

export function conversationDecision(items: DecisionRequest['items']): DecisionRequest {
  return { purpose: 'conversation', rubricVersion, items, questions }
}

export function discrete(answer: Answer) {
  switch (answer.type) {
    case 'boolean': return answer.value
    case 'choice': return answer.choice
    case 'score': return answer.score
  }
}

export function readJudgment(row: Readonly<Record<string, Answer>> | undefined): Judgment {
  return judgment.parse(Object.fromEntries(Object.entries(row ?? {}).map(([key, answer]) => [key, discrete(answer)])))
}
