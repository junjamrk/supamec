import assert from 'node:assert/strict'
import { it } from 'node:test'
import { agentConversation } from './agent-conversation-fixture.ts'

it('says why a reply on an automatic level waits for the owner', async t => {
  const core = await agentConversation(t, { reply: null, labels: { 早: { should_speak: false, needs_owner: false } } })
  const { conversation, eventually, reading, session, api, configure, delivered } = core
  // An earlier exchange, so that this is not a first contact.
  conversation.say('owner', '早')
  const greeting = conversation.say('peer', '早')
  await eventually(() => !!reading(greeting)?.judged_at, 'the first message')
  const { session: { id } } = await session()
  await api('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: { level: 'silent_auto' } })
  const reasonsFor = async (text: string, reply: string, script: object) => {
    configure({ reply, ...script })
    const event = conversation.say('peer', text)
    await eventually(() => !!reading(event)?.deep_at, 'a draft for ' + text)
    return (await session()).delivery?.reasons
  }
  assert.deepEqual(await reasonsFor('评审纪要今天能发我吗？', '可以，我今天发你。', { labels: { '可以，我今天发你。': { commitment: true } } }), ['commitment'])
  assert.deepEqual(await reasonsFor('尾款打了吗？', '打了三万。', { labels: { '打了三万。': { money: true } } }), ['money'])
  assert.deepEqual(await reasonsFor('周会在哪间？', '三号会议室。', {}), ['unsupported'])
  assert.deepEqual(await reasonsFor('要不要改方案？', '先不改。', { risk: 'unsure' }), ['unsure'])
  assert.deepEqual(delivered, [], 'none of them went out')
})

it('a reply to someone the owner has never written to waits, also at the silent level', async t => {
  const { conversation, eventually, reading, session, api, delivered } = await agentConversation(t, { labels: { 早: { should_speak: false, needs_owner: false } } })
  const ask = async (text: string) => {
    const event = conversation.say('peer', text)
    await eventually(() => !!(text === '早' ? reading(event)?.judged_at : reading(event)?.deep_at), text)
    return (await session()).delivery?.reasons
  }
  await ask('早')
  await api('/api/sessions/' + encodeURIComponent((await session()).session.id), { method: 'PATCH', body: { level: 'silent_auto' } })
  assert.deepEqual(await ask('最新版发布清单放哪儿了？'), ['first_contact'])
  conversation.say('owner', '我看一下')
  assert.deepEqual(await ask('那周报模板呢？'), ['unsupported'], 'the owner has written to them now, so this is no longer the reason')
  assert.deepEqual(delivered, [])
})
