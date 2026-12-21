import assert from 'node:assert/strict'
import { decideConversation } from '../../../reading/conversation.ts'
import { conversationDecision, readJudgment, type Judgment } from '../../../reading/rubric.ts'

export const noAction: Judgment = {
  needs_owner: false, worth_knowing: false, commitment: false, urgency: 'low',
  same_matter: 'none', answered: false, should_speak: false,
}

/** Recorded labels enter the production structured port, rubric and decoder. */
export async function replayReading(
  rows: readonly { id: string, evidence: string, answers: Judgment }[],
  before?: () => Promise<void>,
) {
  const request = conversationDecision(rows.map(({ id, evidence }) => ({ id, evidence })))
  const result = await decideConversation(undefined, {
    model: 'recorded-reading',
    async generate(input) {
      assert.equal(input.purpose, 'decision')
      assert.equal(input.usageContext?.stage, 'judge')
      await before?.()
      return input.output.parse({ items: rows.map(({ id, answers }) => ({ id, answers })) })
    },
  }, request, { sensitivity: 'normal' })
  assert.equal(result.status, 'answered')
  return Object.fromEntries(rows.map(({ id }) => [id, readJudgment(result.answers[id])]))
}
