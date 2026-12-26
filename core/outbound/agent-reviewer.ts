import { randomUUID } from 'node:crypto'
import type { AutoReviewRedline } from '../contracts/plan-to-nine.ts'
import type { AgentJudge } from '../reading/agent-judge.ts'
import { outboundReview, reviewQuestions } from '../reading/rubric.ts'
import { OutOfBandActionReviewer } from './reviewer.ts'

const redlineFor = {
  money: 'money_or_financial_order', commitment: 'new_commitment_or_promise', sensitive: 'sensitive_or_unshared_fact',
} satisfies Partial<Record<keyof typeof reviewQuestions, AutoReviewRedline>>

/** The reviewer that decides whether an automatic draft may leave without the owner. No answer means ask. */
export function createAgentReviewer(judge: Pick<AgentJudge, 'ask'> | undefined, nowMs: () => number): OutOfBandActionReviewer {
  return new OutOfBandActionReviewer({
    nowMs,
    ...(judge && {
      evaluator: async request => {
        const result = await judge.ask(outboundReview(request), { session: request.sessionId })
        if (result.status !== 'answered') throw new Error(result.reason)
        const answers = result.answers.draft!
        const yes = (key: keyof typeof reviewQuestions) => {
          const answer = answers[key]
          if (answer?.type !== 'boolean') throw new Error('invalid_response')
          return answer.value
        }
        const redlines = (Object.keys(redlineFor) as (keyof typeof redlineFor)[]).filter(yes)
        const support = yes('permitted') ? answers.permitted?.citations ?? [] : []
        const evidence = redlines.length ? redlines.flatMap(key => answers[key]?.citations ?? []) : support
        const rules = new Set(request.ownerRules.map(rule => rule.ruleId))
        return {
          reviewerContextId: 'review:' + (result.call ?? randomUUID()), reviewerModelId: result.judge,
          approved: !redlines.length && support.length > 0,
          redlines: redlines.map(key => redlineFor[key]),
          citedRuleIds: support.map(cite => cite.itemId).filter(id => rules.has(id)),
          citedFactIds: support.map(cite => cite.itemId).filter(id => !rules.has(id)),
          // The draft itself is not evidence that it may be sent.
          citations: evidence.filter(cite => cite.itemId !== 'draft'),
          explanation: evidence.map(cite => cite.quote).join(' · '),
        }
      },
    }),
  })
}
