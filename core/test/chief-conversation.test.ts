import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localTimestamp } from '../clock.ts'
import { bootAcpDaemon, script } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

/** Asks the way the Mac app does and notes when each event arrived. */
async function stream(d: Daemon, question: string) {
  const started = Date.now()
  const res = await fetch(`${d.url}/api/chief/ask`, {
    method: 'POST', headers: { authorization: 'Bearer finish-token', 'content-type': 'application/json', accept: 'text/event-stream, application/json' },
    body: JSON.stringify({ question, mainConversation: true, requestId: randomUUID(), stream: true }),
  })
  const events: { at: number; type: string; delta?: string; call?: { name: string }; result?: { answer: string } }[] = []
  let buffer = ''
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += Buffer.from(bytes).toString('utf8')
    const frames = buffer.split('\n\n')
    buffer = frames.pop()!
    for (const frame of frames) {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('')
      if (data) events.push({ at: Date.now() - started, ...JSON.parse(data) })
    }
  }
  return events
}

it('the owner reads the answer while the agent writes it, and sees its tools at work', async t => {
  const d = await bootAcpDaemon(t)
  const events = await stream(d, script(
    { op: 'call', name: 'list_obligations' },
    { op: 'sleep', ms: 600 },
    { op: 'say', chunks: ['今天', '有两件事，', '先回小林。'], ms: 400 },
  ))
  const words = events.filter(e => e.type === 'text_delta')
  assert.deepEqual(words.map(e => e.delta), ['今天', '有两件事，', '先回小林。'])
  const done = events.find(e => e.type === 'done')!
  assert.equal(done.result!.answer, '今天有两件事，先回小林。')
  assert.ok(done.at - words[0]!.at >= 1_000, `the first words waited for the whole answer: ${JSON.stringify(events.map(e => [e.at, e.type]))}`)
  assert.ok(words[2]!.at - words[0]!.at >= 700)
  const tool = events.find(e => e.type === 'tool_call')!
  assert.match(tool.call!.name, /list_obligations/u)
  assert.ok(words[0]!.at - tool.at >= 500, 'the tool shows while it works')
})

it('the chief speaks under the name the owner gave it, and knows the local time', async t => {
  const d = await bootAcpDaemon(t)
  await d.ask('你是谁？')
  const first = d.log().filter(e => e.prompt).at(-1)!.prompt!
  assert.match(first, /你叫「Mec」/u)
  assert.doesNotMatch(first, /Chief/u)
  assert.match(first, /Current Turn Timestamp: \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} \(/u)
  await d.patchChief({ name: '小助' })
  await d.ask('你是谁？')
  assert.match(d.log().filter(e => e.prompt).at(-1)!.prompt!, /你叫「小助」/u)
  assert.equal(localTimestamp(Date.parse('2026-12-24T16:53:00Z'), 'Asia/Shanghai'), '2026-12-25 00:53 +08:00 (Asia/Shanghai)')
})

it('an assistant that finishes after the chief answered still reports in the conversation', async t => {
  const d = await bootAcpDaemon(t)
  // Shares its id with a subscription, like the owner's own Claude Code with background reading off.
  await d.patchChief({ runtime_id: 'acp:gemini', model: '' })
  const helper = await d.api('POST', '/api/harness/specs', { name: '数文件的', role: 'assistant', runtime_id: 'acp:stub', workspace_permission: 'read_only' })
  const task = script({ op: 'sleep', ms: 6_000 }, { op: 'say', chunks: ['仓库里有 ', '1 个 .py 文件'], ms: 200 })
  const asked = await d.ask(script(
    { op: 'call', name: 'invoke_subagent', args: { specId: helper.body.spec.specId, prompt: task.replaceAll('@@', '%%') } },
    { op: 'reply', text: '已经派出去了' },
  ))
  assert.equal(asked.body.answer, '已经派出去了')
  const { sessions } = (await d.api('GET', '/api/harness/runs')).body
  const working = sessions.find((s: { agentSpecId?: string }) => s.agentSpecId === helper.body.spec.specId)
  assert.equal(working?.state, 'running', 'the assistant is listed while it works')
  let conversation: string[] = []
  for (let i = 0; i < 60; i++) {
    conversation = await d.conversation()
    if (conversation.length > 2) break
    await delay(250)
  }
  assert.ok(conversation.some(text => text === '数文件的已完成：仓库里有 1 个 .py 文件'), JSON.stringify(conversation))
})

it('the owner can stop an answer and ask something else', async t => {
  const d = await bootAcpDaemon(t)
  const stop = new AbortController()
  const res = await fetch(`${d.url}/api/chief/ask`, {
    method: 'POST', signal: stop.signal, headers: { authorization: 'Bearer finish-token', 'content-type': 'application/json' },
    body: JSON.stringify({ question: script({ op: 'say', chunks: Array(40).fill('很长的回答'), ms: 200 }), mainConversation: true, requestId: randomUUID(), stream: true }),
  })
  await res.body!.getReader().read()
  await delay(700)
  stop.abort()
  await delay(300)
  const next = await d.ask('在吗？')
  assert.equal(next.status, 200, JSON.stringify(next.body))
  assert.equal(next.body.stoppedReason, 'completed', JSON.stringify(next.body))
})
