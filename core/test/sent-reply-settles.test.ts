import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { agentConversation, type Script } from './agent-conversation-fixture.ts'

const question = '最新版发布清单放哪儿了？'

/** They ask, the twin drafts, the owner presses send. */
async function answered(t: TestContext, script: Script, level?: string) {
  const core = await agentConversation(t, script)
  const { conversation, eventually, reading, session, api, delivered, store } = core
  if (level) {
    // The conversation has to exist before it can have a level of its own.
    conversation.say('peer', '早')
    await eventually(() => !!store.rawDb.prepare('SELECT 1 FROM reading_items WHERE judged_at IS NOT NULL').get(), 'the first message')
    const { session: { id } } = await session()
    await api('/api/sessions/' + encodeURIComponent(id), { method: 'PATCH', body: { level } })
  }
  const event = conversation.say('peer', question)
  await eventually(() => !!reading(event)?.deep_at, 'a draft')
  const { session: record, delivery } = await session()
  const matter = () => store.rawDb.prepare('SELECT matter_id id, status FROM matters WHERE title LIKE ?').get('%发布清单%')
  const send = async () => {
    await api(`/api/sessions/${encodeURIComponent(record.id)}/deliveries/${encodeURIComponent(delivery.id)}/decision`,
      { body: { decision: 'approve', version: delivery.version, acknowledgedRedLines: true } })
    await eventually(() => delivered.length === 1, 'the reply to leave')
  }
  return { ...core, event, record, delivery, matter, send }
}

describe('a reply sent through the product', () => {
  it('settles the matter it answers, and the owner can take that back', async t => {
    const { matter, send, session, eventually, api, calls, delivered } = await answered(t, { settles: true })
    assert.equal(matter()!.status, 'pending_owner')
    assert.equal((await session()).session.attention, 'needs')
    const before = calls().length
    await send()
    await eventually(() => matter()!.status === 'resolved', 'the matter to close')
    assert.deepEqual(delivered, ['在共享目录里。'])
    assert.equal((await session()).session.attention, 'quiet')
    assert.equal(calls().length, before, 'the drafting agent already said so, nothing is asked again')

    const obligation = await api('/api/obligations/' + matter()!.id)
    assert.equal(obligation.progress.kind, 'done')
    await api('/api/obligations/' + matter()!.id + '/actions', { body: {
      action: 'undo_progress', event: obligation.progress.event, requestId: crypto.randomUUID(), baseVersion: obligation.actionVersion } })
    assert.equal(matter()!.status, 'pending_owner')
  })

  it('leaves the matter open but moves it on when the reply only promises something', async t => {
    const { matter, send, eventually, store, event } = await answered(t, { settles: false, reply: '我找一下，晚点告诉你。' })
    await send()
    const signals = () => store.rawDb.prepare("SELECT data->>'$.signal.progress' progress FROM chat_signals WHERE root=? AND anchor<>root").all(event)
    await eventually(() => signals().length === 1, 'the reply on the matter')
    assert.equal(signals()[0]!.progress, 'progress')
    assert.equal(matter()!.status, 'pending_owner')
  })
})
