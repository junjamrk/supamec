import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { UserSessionConnector } from '../ports.ts'
import { agentConversation } from './agent-conversation-fixture.ts'
import { until } from './default-install.ts'
import { larkAgentCore, token } from './larkagentx-core.ts'

function server(t: TestContext, answer: 'lost' | 'hangs') {
  const dir = mkdtempSync(join(tmpdir(), 'sent-once-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  writeFileSync(join(dir, 'answer'), answer)
  return { dir, posted: () => existsSync(join(dir, 'sends.log')) ? readFileSync(join(dir, 'sends.log'), 'utf8').trim().split('\n') : [] }
}

/** The owner's client: connects the source, writes a reply and presses send. */
function client(url: string) {
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }) })
    const answer = await response.json() as Record<string, any>
    if (!response.ok) throw Error(`${path}: ${response.status} ${JSON.stringify(answer)}`)
    return answer
  }
  const room = async () => '/api/sessions/' + encodeURIComponent((await until(async () =>
    (await api('/api/sessions')).sessions.find((session: { kind: string }) => session.kind === 'person'), 'the conversation')).id)
  const deliveries = async (): Promise<{ id: string; version: number; state: string }[]> => (await api(await room() + '/deliveries')).items
  return {
    api, deliveries,
    connect: async () => {
      await api('/api/sources/feishu.larkagentx/install', { account: 'default' })
      await api('/api/sources/feishu.larkagentx/history-consent', { decision: 'approved' })
      await api('/api/outbound/mode', { liveWrites: true })
    },
    write: async (text: string) => {
      const session = await room()
      const { replyRevision } = await until(async () => { const detail = await api(session); return detail.messages.length && detail }, 'the message')
      return await api(session + '/deliveries', { requestId: randomUUID(), text, replyRevision }) as { id: string; version: number }
    },
    send: async (draft: { id: string; version: number }) => (await api(`${await room()}/deliveries/${draft.id}/decision`,
      { decision: 'approve', version: draft.version, acknowledgedRedLines: true })).state as string,
  }
}

it('pressing send twice at once sends one message', async t => {
  const { conversation, eventually, reading, session, api, delivered } = await agentConversation(t)
  const question = conversation.say('peer', 'Which edition of the manual?')
  await eventually(() => !!reading(question)?.deep_at, 'a draft')
  const { session: { id }, delivery } = await session()
  // The account check before a send takes a moment, so neither press has sent anything when the other one passes it.
  const source = conversation.adapter.connect(undefined as never) as UserSessionConnector, { me } = source
  source.me = async () => { await sleep(20); return me() }
  const press = () => api(`/api/sessions/${encodeURIComponent(id)}/deliveries/${delivery.id}/decision`,
    { body: { decision: 'approve', version: delivery.version, acknowledgedRedLines: true } })
  await Promise.allSettled([press(), press()])
  await eventually(() => delivered.length > 0, 'the reply to leave')
  assert.deepEqual(delivered, ['在共享目录里。'])
})

it('a LarkAgentX message whose outcome is unclear stays unknown and is not sent again', async t => {
  const { dir, posted } = server(t, 'lost')
  const { daemon, url } = await larkAgentCore(dir)
  t.after(() => daemon.stop())
  const owner = client(url)
  await owner.connect()
  const draft = await owner.write('The blue one.')
  assert.equal(await owner.send(draft), 'unknown')
  assert.equal(await owner.send(draft), 'unknown')
  await daemon.outboundGate()!.sweepAutoUndo('owner')
  assert.deepEqual(posted(), ['The blue one.'])
})

it('a message on its way when Core is killed is not sent again by the next Core', async t => {
  const { dir, posted } = server(t, 'hangs')
  async function start() {
    const core = spawn(process.execPath, [join(import.meta.dirname, 'larkagentx-core.ts'), dir],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, NODE_TEST_CONTEXT: '', MEC_VAULT_PASSPHRASE: 'for this test' } })
    const exited = new Promise(done => core.once('exit', done))
    t.after(() => { core.kill('SIGKILL') })
    let output = ''
    core.stdout.on('data', chunk => { output += chunk })
    const url = await until(() => /^http:\/\/\S+$/mu.exec(output)?.[0], 'Core to start', 60_000)
    return { owner: client(url), kill: async () => { core.kill('SIGKILL'); await exited } }
  }
  const first = await start()
  await first.owner.connect()
  const draft = await first.owner.write('The blue one.')
  first.owner.send(draft).catch(() => {})
  await until(() => posted().length, 'the message to leave')
  await first.kill()

  const { owner } = await start()
  const [found] = await until(async () => { const items = await owner.deliveries(); return items[0]?.state !== 'submitted' && items }, 'the outcome')
  assert.ok(['unknown', 'confirmed'].includes(found!.state), found!.state)
  await owner.api(`/api/intents/${draft.id}/resolve`, { action: 'resend' }).catch(error => assert.match(String(error), /409/u))
  assert.equal(await until(async () => (await owner.deliveries())[0]!.state === 'confirmed', 'the source to confirm the first copy'), true)
  assert.deepEqual(posted(), ['The blue one.'])
})
