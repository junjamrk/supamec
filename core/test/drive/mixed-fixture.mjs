import assert from 'node:assert/strict'
import { conversationDecision } from '../../../core/reading/rubric.ts'
import { calibration, toItem } from './corpus.mjs'
import { chatReply } from './fixture-model.mjs'

// The challenger is strong only at identifying work for the owner.
// Other columns provide deliberately unreliable signals in both test sets.
export function mixedReply(body) {
  const prompt = body.messages?.at(-1)?.content
  if (body.model !== 'fixture-b' || !prompt?.includes('"questions"')) return
  const result = chatReply(JSON.parse(prompt), 0.995)
  for (const { answers } of result.items) {
    for (const [key, value] of Object.entries(answers)) {
      if (key === 'needs_owner') continue
      if (typeof value === 'boolean') answers[key] = !value
      else if (key === 'urgency') answers[key] = value === 'low' ? 'high' : 'low'
      else answers[key] = value === 'A' ? 'B' : 'A'
    }
  }
  return result
}

export async function calibrate(reader) {
  for (let i = 0; i < calibration.length; i += 40) {
    const result = await reader.decide(conversationDecision(calibration.slice(i, i + 40).map(toItem)), {
      compare:true, source:'comparison-fixture', session:'calibration', sensitivity:'normal',
    })
    assert.equal(result.status, 'answered')
  }
}
