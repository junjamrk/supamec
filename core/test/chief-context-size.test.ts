import assert from 'node:assert/strict'
import { it } from 'node:test'
import { formatRef } from '../domain.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER, script } from './acp-daemon-fixture.ts'

const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string) => formatRef({ platform: 'slack', tenant: 'demo', kind, nativeId })

/** Years of use: hundreds of matters, a long page about the owner, and a chat full of long messages. */
async function fill(d: Awaited<ReturnType<typeof bootAcpDaemon>>) {
  const now = Date.now()
  const store = new Store(d.daemon.dbPath)
  const chat = ref('conversation', 'dm_1'), peer = ref('participant', 'peer')
  store.directory(chat, { ref: chat, kind: 'dm', title: 'Peer' }, new Date(now).toISOString())
  for (let i = 0; i < 40; i++) {
    const at = new Date(now - i * 60_000).toISOString()
    store.ingest('larkx', { id: ref('message', `m${i}`), kind: 'message.created', stream: chat, author: peer, authorKind: 'human', isSelf: false,
      occurredAt: at, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: `Message ${i}. ` + '合同的付款条件还要再谈一轮。'.repeat(60) }] }] } },
    chat, true, at, ref('participant', OWNER))
  }
  const ledger = new UnifiedMatterLedger(store.rawDb)
  for (let i = 0; i < 300; i++) {
    ledger.upsertMatter({ owner: OWNER, title: `事项 ${i}：` + '确认合同付款条件并回复对方'.repeat(12), status: i % 2 ? 'pending_owner' : 'resolved', nowMs: now - i * 1_000,
      counterpartRefs: [peer], sourceRefs: [chat] } as never)
  }
  store.close()
  await d.daemon.dualBrain()!.writePage({ brain: 'work', slug: 'system/about-you', title: 'About you', compiledTruth: '- 我在里斯本设计桥梁，喜欢简短的回复。\n'.repeat(600),
    sensitivity: 'normal', trustTag: 'owner_verified', sourceRef: 'test', caller: 'owner' } as never)
  return chat
}

it('what every turn attaches stays small on an install with years of content, and says where the rest is', async t => {
  const d = await bootAcpDaemon(t)
  await d.patchChief({ runtime_id: 'acp:gemini' })
  await d.api('PUT', '/api/models/connections/subscriptions', { programId: 'gemini', enabled: true, acknowledged: true })
  const prompts = () => d.log().filter(e => e.prompt).map(e => e.prompt!)
  await d.ask('hello')
  await d.ask('hello again')
  const [first, empty] = prompts()
  // The agent keeps its instruction, so only the first turn of its session carries it.
  assert.match(first!, /硬性边界/u)
  assert.doesNotMatch(empty!, /硬性边界|orchestration_guidance/u)
  assert.ok(empty!.length < 1_800, `${empty!.length} characters on an empty install`)

  await fill(d)
  assert.equal((await d.ask('hello again')).body.stoppedReason, 'completed')
  const full = prompts().at(-1)!
  assert.ok(full.length < 6_500, `${full.length} characters`)
  assert.match(full, /里斯本[^]*The whole page: memory_read/u)
  assert.match(full, /事项 1：[^]*more open: list_matters/u)
  assert.equal(full.split('事项 1：').length - 1, 1, 'an open matter is listed once')
  assert.doesNotMatch(full, /事项 2：/u, 'a finished matter is not attached')

  const { sessions } = (await d.api('GET', '/api/sessions')).body
  const room = sessions.find((s: { title: string }) => s.title === 'Peer')
  await d.ask('what do they want?', { chiefFocus: { kind: 'session', targetId: room.id, title: 'Peer' } })
  const selected = prompts().at(-1)!
  // The caps of the five blocks add up to 8,500; memory and the notices take the rest.
  assert.ok(selected.length < 11_000, `${selected.length} characters with a chat selected`)
  assert.match(selected, /Message 0\.[^]*Earlier messages: get_thread/u)

  t.diagnostic(`${first!.length} first, ${empty!.length} empty, ${full.length} full, ${selected.length} with a chat`)
  // The page is whole behind the tool that the shortened one names.
  await d.ask(script({ op: 'call', name: 'use_tool', args: { name: 'memory_read', arguments: { brain: 'work', slug: 'system/about-you' } } }))
  assert.ok(JSON.stringify(d.log().filter(e => e.call).at(-1)!.result).length > 5_000)
})
