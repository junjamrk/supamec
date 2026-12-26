import assert from 'node:assert/strict'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Change, type Op, type Ref } from '../domain.ts'
import { createEchoHub, FeishuWriter, type ReadbackMessage } from '../../packs/feishu/connectors/feishu/write.ts'
import type { FallbackMessage } from '../../packs/feishu/connectors/feishu/fallback.ts'

// The writer of an explicitly configured, older Feishu pack. It still sends as the owner.
const ownerId = '1001', chatId = '70001', openChatId = 'oc_abc123_XYZ', grant = 'g1'
const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string): Ref => formatRef({ platform: 'feishu', tenant: 'acme', kind, nativeId })
const chat = ref('conversation', chatId)
const hello: Op = { kind: 'send', text: 'hello' }
const tick = () => new Promise(resolve => setImmediate(resolve))

function desk(online = true) {
  const clock = new VirtualClock('2026-12-04T00:00:00.000Z'), echoHub = createEchoHub()
  const history: ReadbackMessage[] = [], offlineHistory: FallbackMessage[] = []
  const calls = { sent: 0, offline: 0 }
  const access = { revoked: false }
  const writer = new FeishuWriter({
    tenant: 'acme', ownerId, clock, echoHub, grantVersion: () => grant,
    link: () => access.revoked ? 'revoked' : online ? 'online' : 'offline', isRevoked: () => access.revoked,
    resolveOpenChatId: () => openChatId, resolveOpenMessageId: () => null,
    transport: {
      async send() { calls.sent += 1; return { messageId: 'm' + calls.sent } },
      async reply() { throw new Error('unused') }, async recall() { throw new Error('unused') },
      async messages(_chat, { limit }) { return history.slice(0, limit) },
    },
    fallback: { async send() { calls.offline += 1; return { messageId: 'om_' + calls.offline } }, async recentMessages() { return offlineHistory } },
  })
  /** The message comes back on the live feed. */
  const echo = (id: string) => echoHub.push({ id: ref('message', id), kind: 'message.created', stream: chat, author: ref('participant', ownerId),
    authorKind: 'human', isSelf: true, occurredAt: '2026-12-04T00:00:00.000Z' } satisfies Change)
  const write = (key: string, version = grant) => writer.write(chat, hello, key, version)
  return { clock, writer, history, offlineHistory, calls, access, echo, write }
}

it('the same send asked for twice, at once or later, goes out once', async () => {
  const { calls, echo, write } = desk()
  const both = Promise.all([write('k'), write('k')])
  await tick()
  echo('m1')
  const sent = { state: 'confirmed', receipt: ref('message', 'm1') }
  assert.deepEqual(await both, [sent, sent])
  assert.deepEqual([await write('k'), calls.sent], [sent, 1])
})

it('a send that never comes back stays unknown, is not repeated, and is confirmed only by its own receipt', async () => {
  const { clock, writer, history, calls, write } = desk()
  history.push({ messageId: 'older', chatId, authorId: ownerId, text: 'hello' })
  const pending = write('k')
  await tick()
  await clock.advanceBy(10_000)
  assert.deepEqual([await pending, await write('k'), calls.sent], [{ state: 'unknown' }, { state: 'unknown' }, 1])
  history.push({ messageId: 'm1', chatId, authorId: ownerId, text: 'hello' })
  assert.deepEqual([await writer.reconcile('k'), calls.sent], [{ state: 'confirmed', receipt: ref('message', 'm1') }, 1])
})

it('nothing is sent on an old permission or after the account was disconnected', async () => {
  const { calls, access, write } = desk()
  assert.deepEqual(await write('old', 'g0'), { state: 'denied' })
  access.revoked = true
  assert.deepEqual(await write('gone'), { state: 'denied' })
  assert.equal(calls.sent + calls.offline, 0)
})

it('a send through the command line fallback also stays unknown until its own receipt shows', async () => {
  const { writer, offlineHistory, calls, write } = desk(false)
  offlineHistory.push({ messageId: 'om_other', isSelf: true, text: 'hello' })
  for (let i = 0; i < 2; i++) assert.deepEqual(await write('k'), { state: 'unknown', degraded: true })
  assert.deepEqual(calls, { sent: 0, offline: 1 })
  offlineHistory.push({ messageId: 'om_1', isSelf: true, text: 'hello' })
  assert.deepEqual(await writer.reconcile('k'), { state: 'confirmed', receipt: ref('message', 'om_1'), degraded: true })
})
