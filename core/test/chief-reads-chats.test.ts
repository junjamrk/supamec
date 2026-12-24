import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { formatRef, type Ref } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'
import { readingSource } from './reading-source-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

const lastPrompt = (d: Daemon) => d.log().filter(e => e.prompt).at(-1)!.prompt!
const enable = (d: Daemon, programId: string, enabled: boolean) =>
  d.api('PUT', '/api/models/connections/subscriptions', { programId, enabled, acknowledged: true })

/** The message a connected source would have stored, with the default privacy settings. */
function receive(d: Daemon, platform: string, title: string, text: string) {
  const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string) => formatRef({ platform, tenant: 'demo', kind, nativeId })
  const [chat, peer, message, at] = [ref('conversation', 'dm_1'), ref('participant', 'peer'), ref('message', 'm1'), new Date().toISOString()]
  const store = new Store(d.daemon.dbPath)
  store.directory(chat, { ref: chat, kind: 'dm', title }, at)
  store.ingest('larkx', { id: message, kind: 'message.created', stream: chat, author: peer, authorKind: 'human', isSelf: false,
    occurredAt: at, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }, chat, true, at, ref('participant', OWNER))
  store.close()
  return { chat, message }
}

/** A chief on a subscription program, one ordinary chat, and one chat of a source marked "this Mac only". */
async function twoChats(t: TestContext) {
  const { adapter } = readingSource('unused', 'dm')
  const d = await bootAcpDaemon(t, { sourceAdapters: [adapter] })
  await d.patchChief({ runtime_id: 'acp:gemini' })
  assert.equal((await d.api('POST', '/api/sources/feishu.test/install', {})).status, 200)
  assert.equal((await d.api('PATCH', '/api/sources/feishu.test/policy', { localOnly: true })).status, 200)
  const open = receive(d, 'slack', 'Peer', 'Can you send the Osprey contract today?')
  const kept = receive(d, 'feishu', 'Doctor', 'Your Osprey scan came back, call the Heron clinic')
  const { sessions } = (await d.api('GET', '/api/sessions')).body
  const focus = (title: string) => {
    const room = sessions.find((s: { title: string }) => s.title === title)
    assert.ok(room, `${title} is in the session list`)
    return { chiefFocus: { kind: 'session', targetId: room.id, title } }
  }
  const look = async (chat: { chat: Ref; message: Ref }) => {
    const from = d.log().length
    const answer = await d.ask(script(
      { op: 'call', name: 'search_events', args: { query: 'Osprey' } },
      { op: 'call', name: 'get_thread', args: { stream: chat.chat, anchor: chat.message } },
    ))
    assert.equal(answer.body.stoppedReason, 'completed', JSON.stringify(answer.body))
    const calls = d.log().slice(from).filter(e => e.call)
    return { search: calls[0]!.result as Record<string, any>, thread: calls[1]!.result as Record<string, any> }
  }
  return { d, open, kept, focus, look }
}

it('the chief reads chats once the owner enabled its agent, and says it cannot before that', async t => {
  const { d, open, focus, look } = await twoChats(t)
  assert.equal((await d.ask('what do they want?', focus('Peer'))).status, 200)
  assert.doesNotMatch(lastPrompt(d), /Osprey/u)
  assert.match(lastPrompt(d), /not enabled this agent to read chats.*say that you cannot read it/u)
  const before = await look(open)
  assert.equal(before.search.count, 0)
  assert.match(before.search.note, /does not mean there are no messages/u)
  assert.equal(before.thread.blocked, true)

  assert.equal((await enable(d, 'gemini', true)).status, 200)
  assert.equal((await d.ask('what do they want?', focus('Peer'))).body.stoppedReason, 'completed')
  assert.match(lastPrompt(d), /Osprey contract/u)
  assert.doesNotMatch(lastPrompt(d), /not enabled this agent/u)
  const after = await look(open)
  assert.deepEqual(after.search.items.map((m: { text: string }) => m.text), ['Can you send the Osprey contract today?'])
  assert.equal(after.thread.items.length, 1)
  assert.equal((await d.ask('thanks')).body.stoppedReason, 'completed', 'the conversation goes on after a chat was read')
})

it('a source kept on this Mac never reaches the chief, enabled or not', async t => {
  const { d, open, kept, focus, look } = await twoChats(t)
  for (const enabled of [false, true]) {
    await enable(d, 'gemini', enabled)
    assert.equal((await d.ask('what did they say?', focus('Doctor'))).status, 200)
    assert.match(lastPrompt(d), /keeps the source of the selected chat on this Mac/u)
    assert.equal((await look(kept)).thread.blocked, true)
  }
  const store = new Store(d.daemon.dbPath)
  const add = store.rawDb.prepare("INSERT INTO matters(matter_id,owner,title,status,category,primary_session_id,created_at_ms,updated_at_ms) VALUES(?,?,?,'pending_owner','work',?,1,1)")
  add.run('kept', OWNER, 'Call the Heron clinic', kept.chat)
  add.run('open', OWNER, 'Send the contract', open.chat)
  store.close()
  await d.ask(script({ op: 'call', name: 'list_matters' }))
  const { matters } = d.log().filter(e => e.call === 'list_matters').at(-1)!.result as { matters: { matterId: string }[] }
  assert.deepEqual(matters.map(m => m.matterId), ['open'])
  assert.doesNotMatch(JSON.stringify(d.log()), /Heron/u)
})

it('disabling the agent takes the chats away, and the conversation goes on without what was read', async t => {
  const { d, open, focus, look } = await twoChats(t)
  await enable(d, 'gemini', true)
  const read = await d.ask(script({ op: 'reply', text: 'They want the Osprey contract' }), focus('Peer'))
  await enable(d, 'gemini', false)
  const next = await d.ask('and now?')
  assert.equal(next.body.stoppedReason, 'completed', JSON.stringify(next.body))
  assert.notEqual(next.body.sessionId, read.body.sessionId)
  assert.doesNotMatch(lastPrompt(d), /Osprey/u)
  assert.equal((await look(open)).search.count, 0)
})

it('chat text goes on only to an assistant whose own agent the owner enabled', async t => {
  const { d, focus } = await twoChats(t)
  await enable(d, 'gemini', true)
  const made = await d.api('POST', '/api/harness/specs', {
    spec_id: 'researcher', name: 'Researcher', role: 'assistant', runtime_id: 'acp:stub', model: '', workspace_permission: 'read_only',
  })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  await d.ask('what do they want?', focus('Peer'))
  const send = script({ op: 'call', name: 'invoke_subagent', args: { specId: 'researcher', prompt: 'look into it', waitForResultMs: 20_000 } })
  await d.ask(send)
  const refused = d.log().filter(e => e.call === 'invoke_subagent').at(-1)!
  assert.match(JSON.stringify(refused.result), /not enabled 'acp:stub' to read chats/u)
  await enable(d, 'stub', true)
  await d.ask(send)
  const sent = d.log().filter(e => e.call === 'invoke_subagent').at(-1)!
  assert.equal(sent.isError, false, JSON.stringify(sent.result))
  assert.doesNotMatch(JSON.stringify(sent.result), /not enabled/u)
})
