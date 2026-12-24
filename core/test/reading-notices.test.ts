import assert from 'node:assert/strict'
import { it } from 'node:test'
import { readingPolicy } from '../reading/policy.ts'
import { agentConversation } from './agent-conversation-fixture.ts'

it('says in the conversation that drafts are paused, until when, and stops saying it once the owner has answered', async t => {
  const core = await agentConversation(t)
  const { conversation, eventually, reading, session, store, clock } = core
  // Two calls for the first message, one for the second, and nothing left for its draft.
  store.context.services.usage!.limits.update({ estimatedCalls: 20 })
  const first = conversation.say('peer', '最新版发布清单放哪儿了？')
  await eventually(() => !!reading(first)?.deep_at, 'the first draft')
  assert.deepEqual((await session()).reading, [])

  const second = conversation.say('peer', '灰度比例现在是多少？')
  await eventually(() => !!reading(second)?.deep_wait, 'the second message to wait')
  const { reading: notices } = await session()
  assert.deepEqual(notices.map(({ code, count }: { code: string, count: number }) => ({ code, count })), [{ code: 'drafts_paused', count: 1 }])
  assert.ok(notices[0].until > clock.now().getTime())

  const answered = conversation.say('owner', '百分之十。')
  await eventually(() => !!reading(answered), 'the owner’s answer')
  assert.equal((await session()).reading.some((n: { code: string }) => n.code === 'drafts_paused'), false)
})

it('says why a message on a source kept on this Mac was not read, and reads it when that is lifted', async t => {
  const { conversation, eventually, reading, session, api } = await agentConversation(t)
  await api('/api/sources/' + conversation.adapter.id + '/policy', { method: 'PATCH', body: { localOnly: true } })
  const event = conversation.say('peer', '最新版发布清单放哪儿了？')
  await eventually(() => !!reading(event)?.judge_wait, 'the message to wait')
  assert.deepEqual((await session()).reading, [{ code: 'local_only', count: 1 }])

  await api('/api/sources/' + conversation.adapter.id + '/policy', { method: 'PATCH', body: { localOnly: false } })
  await eventually(() => !!reading(event)?.deep_at, 'the message to be read once it may be')
  assert.deepEqual((await session()).reading, [])
})

it('leaves room for a working day of drafts on a subscription by default', async t => {
  const { store } = await agentConversation(t)
  const { settings } = store.context.services.usage!.limits.configuration()
  assert.deepEqual(settings, readingPolicy.parse({}))
  const live = settings.estimatedCalls * settings.subscriptionPercent / 100
  const beforeDraftsStop = (live - live * settings.reservePercent / 100) * 2 / 3
  assert.ok(beforeDraftsStop / 2 >= 80, 'drafts for ' + beforeDraftsStop / 2 + ' messages in ' + settings.windowMinutes / 60 + ' hours')
})
