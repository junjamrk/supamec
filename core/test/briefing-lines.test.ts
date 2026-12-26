import assert from 'node:assert/strict'
import { it } from 'node:test'
import { agentConversation } from './agent-conversation-fixture.ts'

it('a briefing keeps one clue together, says where each item stands and leaves out what is finished', async t => {
  const done = '麻烦把验收单发我一下。'
  const { conversation, eventually, reading, api, store, owner, daemon } = await agentConversation(t, { labels: { [done]: { should_speak: false } } })
  const said = ['请把蓝桥合同签一下。', '周报模板用哪个？', '合同签完请付首付款。', done]
  for (const text of said) {
    const event = conversation.say('peer', text)
    await eventually(() => !!reading(event)?.judged_at, text)
  }
  const id = (title: string) => String(store.rawDb.prepare('SELECT matter_id id FROM matters WHERE title=?').get(title)!.id)
  store.rawDb.prepare("UPDATE matters SET clue_frame_id='clue-1' WHERE matter_id IN (?,?)").run(id(said[0]!), id(said[2]!))
  await api(`/api/matters/${id(done)}/resolve`, { method: 'POST' })

  const routine = daemon.routineScheduler()!.listRoutines(owner).find(row => row.match?.builtin === 'briefing')!
  await api(`/api/routines/${routine.routineId}/run`, { body: {} })
  const { sessions } = await api('/api/sessions')
  const chief = sessions.find((row: { kind: string }) => row.kind === 'superagent')
  const { results } = await api('/api/sessions/' + encodeURIComponent(chief.id))
  const lines = results.find((row: { kind: string }) => row.kind === 'briefing').lines.map((line: { text: string }) => line.text)
  assert.deepEqual(lines, ['【请把蓝桥合同签一下。】等你 · 请把蓝桥合同签一下。', '【请把蓝桥合同签一下。】等你 · 合同签完请付首付款。', '等你 · 周报模板用哪个？'])
})

it('the next briefing says only what is new', async t => {
  const { conversation, eventually, reading, api, owner, daemon, clock } = await agentConversation(t)
  const ask = async (text: string) => {
    const event = conversation.say('peer', text)
    await eventually(() => !!reading(event)?.judged_at, text)
  }
  const routine = daemon.routineScheduler()!.listRoutines(owner).find(row => row.match?.builtin === 'briefing')!
  const briefing = async () => {
    await clock.advanceBy(60_000)
    await api(`/api/routines/${routine.routineId}/run`, { body: {} })
    const { sessions } = await api('/api/sessions')
    const { results } = await api('/api/sessions/' + encodeURIComponent(sessions.find((row: { kind: string }) => row.kind === 'superagent').id))
    return results.filter((row: { kind: string }) => row.kind === 'briefing').map((row: { lines: { text: string }[] }) => row.lines.map(line => line.text))
  }
  await ask('周报模板用哪个？')
  assert.deepEqual(await briefing(), [['等你 · 周报模板用哪个？']])
  await ask('展厅报价看一下？')
  const said = await briefing()
  assert.deepEqual(said.flat().sort(), ['等你 · 周报模板用哪个？', '等你 · 展厅报价看一下？'].sort())
})
