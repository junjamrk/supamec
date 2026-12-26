import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { Ref } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script, type StubStep } from './acp-daemon-fixture.ts'

const ref = (kind: string, id: string) => `ref:slack/demo/${kind}/${id}` as Ref

it('what the chief\'s agent read in one chat does not go to someone who is not in it without a warning', async t => {
  const d = await bootAcpDaemon(t)
  await d.api('PUT', '/api/models/connections/subscriptions', { programId: 'gemini', enabled: true, acknowledged: true })
  await d.patchChief({ runtime_id: 'acp:gemini' })
  const store = new Store(d.daemon.dbPath)
  const at = new Date().toISOString(), me = ref('participant', OWNER)
  for (const [id, text] of [['doctor', 'Your scan came back, call the Heron clinic'], ['boss', 'Are you in tomorrow?']] as const) {
    const chat = ref('conversation', id), author = ref('participant', id)
    store.directory(chat, { ref: chat, kind: 'dm', title: id, members: [me, author] }, at)
    store.ingest('slack', { id: ref('message', id), kind: 'message.created', stream: chat, author, authorKind: 'human', isSelf: false,
      occurredAt: at, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }, chat, true, at, me)
  }
  store.close()

  const read = (id: string): StubStep => ({ op: 'call', name: 'get_thread', args: { stream: ref('conversation', id), anchor: ref('message', id) } })
  const draft = (id: string, text: string): StubStep => ({ op: 'call', name: 'create_draft', args: {
    target: ref('conversation', id), targetKind: 'dm', audience: [ref('participant', id)], text, sourceRef: ref('message', id), ownerHasSentToTarget: true } })
  const warnings = async (...steps: StubStep[]) => {
    const answer = await d.ask(script(...steps))
    assert.equal(answer.body.stoppedReason, 'completed', JSON.stringify(answer.body))
    const { idempotencyKey } = d.log().filter(e => e.call === 'create_draft').at(-1)!.result as { idempotencyKey: string }
    const { intent } = (await d.api('GET', '/api/intents/' + idempotencyKey)).body
    return (intent.redLines as { code: string; refs: string[] }[]).filter(hit => hit.code === 'sensitive_disclosure').flatMap(hit => hit.refs)
  }
  assert.deepEqual(await warnings(read('boss'), draft('boss', 'Yes, all day.')), [], 'an answer in the chat it is about')
  assert.deepEqual(await warnings(read('doctor'), draft('boss', 'No, I am at the Heron clinic.')), [ref('conversation', 'doctor')])
  assert.deepEqual(await warnings(draft('boss', 'I may be at the Heron clinic all week.')), [ref('conversation', 'doctor')], 'read in an earlier turn')
})
