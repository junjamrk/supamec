import assert from 'node:assert/strict'
import { it } from 'node:test'
import { agentConversation } from './agent-conversation-fixture.ts'

it('practises in a conversation that follows the table, so that a higher level can be suggested', async t => {
  const reply = '在共享目录里。'
  const core = await agentConversation(t, { reply, labels: { [reply]: { needs_owner: false, reply: 'same' } } })
  const { conversation, eventually, reading, session, store } = core
  const compared = () => store.rawDb.prepare('SELECT session_level level, matched FROM shadow_drafts WHERE matched IS NOT NULL').all()
  for (let i = 0; i < 40 && compared().length < 5; i += 1) {
    const event = conversation.say('peer', `第 ${i} 份清单放哪儿了？`)
    await eventually(() => !!reading(event)?.deep_at, 'a draft')
    const answer = conversation.say('owner', reply)
    await eventually(() => !!reading(answer), 'the answer to arrive')
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  const { session: record, results } = await session()
  assert.equal(record.level, null, 'nobody chose a level here')
  assert.ok(compared().length >= 5, compared().length + ' sampled')
  assert.ok(compared().every(row => row.level === 'ask' && row.matched === 1))
  const offer = results.find((row: { kind: string, calibrationId?: string }) => row.kind === 'suggestion' && row.calibrationId)
  assert.match(offer?.text ?? '', /从「询问」调到「自动 · 可撤回」/u)
})
