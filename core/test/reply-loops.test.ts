import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import type { Change } from '../domain.ts'
import { agentConversation } from './agent-conversation-fixture.ts'

const REPLY = '先不改。'

/** A conversation the owner lets the twin answer by itself, with an agent that would answer every message. */
async function onAutomatic(t: TestContext, { aiLabel = true } = {}) {
  const core = await agentConversation(t, { reply: REPLY, labels: {
    早: { needs_owner: false, should_speak: false },
    [REPLY]: { needs_owner: false, permitted: true, money: false, commitment: false, sensitive: false },
  } })
  const { conversation, eventually, reading, session, api, clock, delivered } = core
  // An earlier exchange, so that this is not a first contact.
  conversation.say('owner', '早')
  const greeting = conversation.say('peer', '早')
  await eventually(() => !!reading(greeting)?.judged_at, 'the first message')
  const { session: { id } } = await session()
  await api('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: { level: 'silent_auto', aiLabel } })
  /** How many replies leave in the two minutes after this message. */
  const repliesTo = async (text: string, extra: Partial<Change> = {}) => {
    const before = delivered.length
    conversation.say('peer', text, extra)
    for (let i = 0; i < 120; i += 1) {
      await clock.advanceBy(1_000)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return delivered.length - before
  }
  /** Whether the agent was asked what this chat message means. */
  const wasRead = (text: string) => core.calls().some(call => call.questions && 'needs_owner' in call.questions
    && (call.items as { evidence: string }[]).some(item => JSON.parse(item.evidence).text === text))
  return { ...core, repliesTo, wasRead }
}

it('the twin does not read its own reply as a new message when the source sends it back, also without the AI label', async t => {
  const { conversation, delivered, eventually, repliesTo, wasRead } = await onAutomatic(t, { aiLabel: false })
  assert.equal(await repliesTo('要不要改方案？'), 1)
  assert.deepEqual(delivered, [REPLY])
  assert.equal(wasRead(REPLY), false)
  conversation.say('owner', '方案我周五改完。')
  await eventually(() => wasRead('方案我周五改完。'), 'what the owner typed themselves to be read')
})

it('the twin answers a person, never a bot or another assistant', async t => {
  const { repliesTo } = await onAutomatic(t)
  assert.equal(await repliesTo('要不要改方案？'), 1)
  assert.equal(await repliesTo('流水线失败了，要不要重跑？', { authorKind: 'bot' }), 0)
  assert.equal(await repliesTo('那要不要改日期？〔AI分身〕'), 0)
})
