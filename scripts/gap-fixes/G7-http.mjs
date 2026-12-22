import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isolate } from '../connect-reading/core.mjs'
import { startFixture } from '../connect-reading/fixture-server.mjs'

async function main() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  const question = '对比两个项目的知识库记录和最近待办，梳理时间线。'
  const events = []
  const choice = answers => ({ items: [{ id: 'request', answers }] })
  const endpoint = await startFixture({
    async respond(body) {
      const last = body.messages.findLast(m => m.role === 'user')?.content
      const route = body.response_format?.json_schema?.name
      if (route === 'TriageTextResponse') return { text: JSON.stringify({ terms: ['schedule'] }) }
      let job
      try { job = JSON.parse(last) } catch {}
      if (job?.questions) {
        const key = Object.keys(job.questions)[0]
        events.push([key, body.model])
        if (key === 'mode') return choice({ mode: 'parallel_readonly_swarm' })
        if (key === 'sources') return choice({ sources: 'kb+events' })
        const { assistants, source } = JSON.parse(job.items[0].evidence)
        return choice({ helper: Object.keys(assistants).find(k => assistants[k] === (source === 'kb' ? '核查文档' : '核查事件')) ?? 'none' })
      }
      if (last.includes('（Wakeup）')) {
        events.push(['唤醒', body.model, body.tools?.length ?? 0])
        return last.includes('延期') ? '补充，进度已延期。' : '没有新证据。'
      }
      if (last.startsWith('[Read-Only Slice:')) {
        if (last.includes('Knowledge pages')) {
          events.push(['文档', body.model])
          return '文档确认原计划。'
        }
        events.push(['事件', body.model])
        await pause(2200)
        events.push(['完成', body.model])
        return '事件确认延期。'
      }
      if (last.includes('[本轮提问]')) {
        events.push(['前台', body.model, last.includes('文档确认原计划。')])
        return '先看已核对的文档。'
      }
      return 'OK'
    },
  })
  const core = await isolate({ allow: [endpoint.url] })
  try {
    let daemon
    const start = async () => {
      daemon = await core.start({ triageModel: {
        model: 'choice', generate(input) { return daemon.roleRouters.triage.structured.generate(input) },
      } })
    }
    await start()
    const { api, rows } = core
    const conn = await api('models/connections', 'POST', {
      name: 'G7', baseUrl: endpoint.url, wireApi: 'chat', models: ['lead', 'search-docs', 'search-events'],
    })
    await api('models/connections/uses', 'PUT', {
      purpose: 'thinking', selected: { id: conn.id, kind: 'provider', model: 'lead' },
    })
    for (const [id, description] of [['docs', '核查文档'], ['events', '核查事件']]) {
      await api('harness/specs', 'POST', {
        specId: id, description, role: 'custom', runtimeId: 'internal', name: '项目助手 ' + id,
        model: conn.id + ':search-' + id, defaultCwd: core.workspace, maxSensitivity: 'normal',
        budget: { maxTurns: 2, maxTokens: 7000, timeoutMs: 4500 },
      })
    }
    const room = (await api('sessions')).sessions.find(s => s.kind === 'superagent')
    const visible = async () => (await api('sessions/' + encodeURIComponent(room.id))).messages.map(m => [m.isSelf, m.text])
    const req = { question, requestId: 'first', mainConversation: true, timeoutMs: 1600 }
    const before = performance.now()
    const result = await api('chief/ask', 'POST', req)
    const elapsed = Math.round(performance.now() - before)
    const initial = await visible()
    console.log('前台毫秒', elapsed, '进度', events, result.intentMode, result.answer, initial)
    const cutoff = performance.now() + 5200
    const wake = () => rows("SELECT kind FROM harness_events WHERE session_id=? AND kind='wakeup.delivered'", result.sessionId)
    while (!wake().length && performance.now() < cutoff) await pause(50)
    const proof = rows("SELECT purpose,provider,outcome FROM model_usage WHERE purpose IN ('chief','chief_helper','assistant') ORDER BY seq")
    const messages = await visible()
    console.log('助手', rows("SELECT agent_spec_id, model, state,summary FROM sessions WHERE parent_session_id=?", result.sessionId))
    console.log('收据', proof, '步骤', events, '唤醒', wake(), '刷新后', messages)
    assert(elapsed < 1600)
    assert.equal(result.intentMode, 'parallel_readonly_swarm')
    assert(events.find(row => row[0] === '前台')?.[2])
    assert(events.findIndex(row => row[0] === '前台') < events.findIndex(row => row[0] === '完成'))
    assert.equal(events.find(row => row[0] === '文档')?.[1], 'search-docs')
    assert.equal(events.find(row => row[0] === '事件')?.[1], 'search-events')
    assert.deepEqual(events.filter(row => row[0] === '唤醒'), [['唤醒', 'lead', 0]])
    assert.equal(proof.filter(it => it.purpose === 'chief_helper' && it.outcome === 'ok').length, 2)
    assert.equal(wake().length, 1)
    assert.deepEqual(initial, [[true, question], [false, result.answer]])
    assert.deepEqual(messages, [...initial, [false, '补充，进度已延期。']])
    assert.equal((await api('chief/ask', 'POST', req)).deduplicated, true)
    const n = events.length
    await core.stop()
    await start()
    assert.deepEqual(await visible(), messages)
    assert.equal((await api('chief/ask', 'POST', req)).deduplicated, true)
    assert.equal(events.length, n)
    assert.equal(wake().length, 1)
    assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n, 0)
    console.log('真实服务重启后只显示主问题、一次前台答复和一条补充，无内部提示、重复调用或外发。')
  } finally { await core.stop(); await endpoint.close() }
}
await main()
