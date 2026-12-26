import { conversationStyle } from '../knowledge/conversation-style.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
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
    const { matter, send, session, eventually, api, calls, delivered, store } = await answered(t, { settles: true })
    assert.equal(matter()!.status, 'pending_owner')
    assert.equal((await session()).session.attention, 'needs')
    await store.context.services.twinDirectory!.refresh()
    assert.equal((await session()).person.waitingOnMe, 1, 'the person’s card counts it too')
    // After a send the agent is separately asked what the owner now waits for. That is not about this matter.
    const about = () => calls().filter(call => !('tracking' in (call.questions ?? {}))).length
    const before = about()
    await send()
    await eventually(() => matter()!.status === 'resolved', 'the matter to close')
    assert.deepEqual(delivered, ['在共享目录里。'])
    assert.equal((await session()).session.attention, 'quiet')
    assert.equal((await session()).person.waitingOnMe, 0)
    assert.equal(about(), before, 'the drafting agent already said so, nothing is asked again')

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

  it('says that another matter holds the reply back, not that something changed', async t => {
    const core = await agentConversation(t, { reply: null })
    const { conversation, eventually, reading, session, store, api, url, request, daemon } = core
    const events = [question, '周报模板用哪个？'].map(text => conversation.say('peer', text))
    await eventually(() => events.every(event => !!reading(event)?.deep_at), 'both questions')
    const ids = store.rawDb.prepare('SELECT matter_id id FROM matters ORDER BY created_at_ms,title').all().map(row => String(row.id))
    const canvas = await api('/api/canvas')
    await api('/api/canvas/actions', { body: { requestId: crypto.randomUUID(), baseVersion: canvas.version, action: 'link', from: ids[0], to: ids[1], kind: 'wait' } })
    const { session: record, replyRevision } = await session()
    const held = await api('/api/obligations/' + ids[1])
    const response = await request(`${url}/api/sessions/${encodeURIComponent(record.id)}/deliveries`, { method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text: '用新的那份。', replyRevision, obligations: [{ id: ids[1], actionVersion: held.actionVersion }] }) })
    assert.deepEqual([response.status, (await response.json() as { code?: string }).code], [409, 'held_by_task'])
  })
})

for (const edited of [false, true]) {
  it(edited ? 'edited send counts once and carries the edit only into this conversation' : 'unchanged approval counts once as adopted', async t => {
    const style = { edited: '在共享目录。', principle: '先用一句话直接回答问题。' }
    const { store, owner, record, delivery, api, session, delivered, conversation, eventually, calls, reading, daemon } =
      await answered(t, { style, reply: '发布清单在共享目录的发布子目录里，打开以后就可以找到。' })
    const path = '/api/sessions/' + encodeURIComponent(record.id) + '/deliveries'
    const draft = edited ? await api(path, { body: {
      requestId: 'review-edit', text: style.edited, replyRevision: (await session()).replyRevision,
    } }) : delivery
    const send = () => api(path + '/' + encodeURIComponent(draft.id) + '/decision', {
      body: { decision: 'approve', version: draft.version, acknowledgedRedLines: true },
    })
    const receipt = await send()
    assert.equal(receipt.state, 'confirmed')
    await send()
    assert.deepEqual(delivered, [edited ? style.edited : delivery.text])
    const report = new DecisionLogStore(store.rawDb).buildWeeklyReport(owner, 0, Number.MAX_SAFE_INTEGER)
    assert.deepEqual([report.editedCount, report.adoptedCount], edited ? [1, 0] : [0, 1])
    if (!edited) return
    const stream = store.outbound.getIntent(owner, draft.id)!.target
    await eventually(() => conversationStyle(store, daemon.dualBrain()!, owner, { scopes: [stream], channels: [] }).includes(style.principle), 'learn the reusable style of this edit')
    const next = conversation.say('peer', '下个版本什么时候发布？')
    await eventually(() => !!reading(next)?.deep_at, 'another reply')
    const evidence = calls().findLast(call => call.evidence?.text === '下个版本什么时候发布？')?.evidence as { twin?: { aboutYou?: { style?: string } } }
    assert.ok(evidence?.twin?.aboutYou?.style?.includes(style.principle))
    assert.doesNotMatch(evidence?.twin?.aboutYou?.style ?? '', /共享目录/u)
    const other = conversationStyle(store, daemon.dualBrain()!, owner, { scopes: ['other-room'], channels: [] })
    assert.ok(!other.includes(style.principle))
  })
}
