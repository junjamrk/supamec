import assert from 'node:assert/strict'
import { it } from 'node:test'
import { agentConversation } from './agent-conversation-fixture.ts'

it('lets the owner mark a matter done and take that back', async t => {
  const { conversation, eventually, reading, api, store, session } = await agentConversation(t)
  const event = conversation.say('peer', '最新版发布清单放哪儿了？')
  await eventually(() => !!reading(event)?.deep_at, 'a draft')
  const id = store.rawDb.prepare('SELECT matter_id id FROM matters').get()!.id
  const listed = async () => {
    const page = await api('/api/ledger')
    return Object.fromEntries(['pending_me', 'done_today'].map(key => [key, page[key].filter((row: { id: string }) => row.id === id).length]))
  }
  assert.deepEqual(await listed(), { pending_me: 1, done_today: 0 })

  await api(`/api/matters/${id}/resolve`, { method: 'POST' })
  assert.deepEqual(await listed(), { pending_me: 0, done_today: 1 })
  assert.equal((await session()).session.attention, 'quiet')
  assert.equal((await session()).delivery, undefined, 'the draft for it goes with it')

  await api(`/api/matters/${id}/reopen`, { method: 'POST' })
  assert.deepEqual(await listed(), { pending_me: 1, done_today: 0 })
  assert.equal((await session()).session.attention, 'needs')
  await assert.rejects(api(`/api/matters/${id}/reopen`, { method: 'POST' }), /409/)
})

it('sends a close that was read from a message back through the progress it came from', async t => {
  const said = '合同扫描件已经发你了'
  const { conversation, eventually, api, store } = await agentConversation(t, { labels: {
    '麻烦把合同扫描件发我一下。': { should_speak: false }, [said]: { same_matter: 'A', progress: 'done' } } })
  conversation.say('peer', '麻烦把合同扫描件发我一下。')
  const matter = () => store.rawDb.prepare('SELECT matter_id id,status FROM matters').get()
  await eventually(() => !!matter(), 'the matter')
  conversation.say('owner', said)
  await eventually(() => matter()!.status === 'resolved', 'the close')
  await assert.rejects(api(`/api/matters/${matter()!.id}/reopen`, { method: 'POST' }), /409/)
  assert.equal(matter()!.status, 'resolved', 'the refused attempt changed nothing')
  const [item] = (await api('/api/ledger')).done_today
  assert.equal(item.progress.event, item.resolution.ref)
})
