import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import type { Ref } from '../domain.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { Store } from '../storage/store.ts'
import { agentConversation, type Script } from './agent-conversation-fixture.ts'
import { readingSource } from './reading-source-fixture.ts'
import { sourceEngine } from './source-engine-fixture.ts'

interface Card { id: string; title: string; state: string; readiness: string; waitingFor: string[]; actionVersion: string; evidence: { kind: string }[] }
interface Board { version: string; cards: Card[]; positions: Record<string, unknown>; frames: { id: string; cards: string[] }[] }

/** Matters opened by messages the owner's agent judged, and the canvas as the client reads and edits it. */
async function matters(t: TestContext) {
  const core = await agentConversation(t)
  const labels: Record<string, Record<string, string | boolean>> = {}
  const board = () => core.api('/api/canvas') as unknown as Promise<Board>
  const card = async (text: string) => {
    const found = (await board()).cards.find(each => each.title.endsWith(text))
    assert.ok(found, `no card for ${text}`)
    return found
  }
  return { ...core, board, card,
    says: async (text: string, verdict: Record<string, string | boolean> = {}, where: 'dm' | 'group' = 'dm', script: Script = {}) => {
      core.configure({ labels: Object.assign(labels, { [text]: verdict }), ...script })
      const event = core.conversation.say('peer', text, { room: where })
      await core.eventually(() => {
        const row = core.reading(event)
        return !!(row?.deep_at || row?.resolved_at || row?.deep_wait)
      }, text)
      return event
    },
    status: (id: string) => core.store.rawDb.prepare('SELECT status FROM matters WHERE matter_id=?').get(id)?.status,
    clue: (id: string) => core.store.rawDb.prepare('SELECT clue_frame_id FROM matters WHERE matter_id=?').get(id)?.clue_frame_id,
    edit: async (action: object) => core.api('/api/canvas/actions', { body: { requestId: randomUUID(), baseVersion: (await board()).version, ...action } }),
    draftOf: async (text: string) => (await card(text)).evidence.some(each => each.kind === 'draft') }
}

it('taking back a wrong "done" opens the matter again and holds what waited for it', async (t) => {
  const { says, card, status, api, clock, draftOf } = await matters(t)
  const colour = '展厅色板我明天发你。', wall = '收到色板后，墙面定蓝色可以吗？'
  await says(colour, { commitment: true, needs_owner: false, should_speak: false })
  const first = await card(colour)
  assert.equal(status(first.id), 'waiting_other')
  await says(wall, { same_matter: 'A', relation: 'wait_A' })
  assert.deepEqual((await card(wall)).waitingFor, [first.id])

  const event = await says('发你了', { needs_owner: false, should_speak: false, same_matter: 'B', progress: 'done' })
  assert.equal(status(first.id), 'resolved')
  assert.equal((await card(wall)).readiness, 'ready')

  const { actionVersion } = await card(colour)
  await api(`/api/obligations/${first.id}/actions`, { body: { action: 'undo_progress', event, requestId: randomUUID(), baseVersion: actionVersion } })
  assert.equal(status(first.id), 'waiting_other')
  assert.deepEqual((await card(wall)).waitingFor, [first.id])
  for (let i = 0; i < 20 && await draftOf(wall); i++) await clock.advanceBy(1_000)
  assert.equal(await draftOf(wall), false, 'the reply that has to wait is withdrawn')
})

it('closing a matter withdraws its draft and releases what waited for it, and a circle of waits is refused', async (t) => {
  const { says, card, edit, status, api, session } = await matters(t)
  const contract = '合同签好了吗？', payment = '首付款可以打了吗？', invoice = '发票什么时候开？'
  for (const text of [payment, invoice, contract]) await says(text)
  const [a, b, c] = [await card(contract), await card(payment), await card(invoice)]
  await edit({ action: 'link', from: a.id, to: b.id, kind: 'wait' })
  await edit({ action: 'link', from: b.id, to: c.id, kind: 'order' })
  await assert.rejects(edit({ action: 'link', from: c.id, to: a.id, kind: 'wait' }))
  assert.equal((await card(payment)).readiness, 'waiting')
  assert.ok((await session()).delivery, 'a reply is drafted')

  await api(`/api/matters/${a.id}/resolve`, { method: 'POST' })
  assert.equal(status(a.id), 'resolved')
  assert.equal((await session()).delivery ?? undefined, undefined)
  assert.equal((await card(payment)).readiness, 'ready')
})

it('the canvas, the ledger and the briefing agree on a clue the agent joined and on what the owner took out of it', async (t) => {
  const { says, card, board, clue, edit, api, daemon, owner } = await matters(t)
  const request = '请核对蓝桥合同的付款条款。', more = '蓝桥合同今天能寄出吗？'
  await says(request, {}, 'group')
  await says(more, { same_matter: 'A' })
  const first = await card(request), second = await card(more)
  const [box] = (await board()).frames
  assert.deepEqual(box?.cards.toSorted(), [first.id, second.id].sort())
  assert.deepEqual([clue(first.id), clue(second.id)], [box!.id, box!.id])
  const routine = daemon.routineScheduler()!.listRoutines(owner).find(row => row.match?.builtin === 'briefing')!
  await api(`/api/routines/${routine.routineId}/run`, { body: {} })
  const { sessions } = await api('/api/sessions')
  const { results } = await api('/api/sessions/' + encodeURIComponent(sessions.find((row: { kind: string }) => row.kind === 'superagent').id))
  const lines = results.find((row: { kind: string }) => row.kind === 'briefing').lines.map((line: { text: string }) => line.text) as string[]
  assert.equal(lines.length, 2)
  assert.equal(new Set(lines.map(line => /^【(.+?)】/u.exec(line)?.[1])).size, 1, lines.join('\n'))

  await edit({ action: 'detach', card: second.id, frameId: box!.id })
  assert.ok(!(await board()).frames.some(frame => frame.cards.includes(second.id)))
  assert.equal(clue(second.id), null)
  await edit({ action: 'restore', card: second.id })
  assert.equal(clue(second.id), box!.id)
})

it('a message joins the matter the agent picked among several from another conversation', async (t) => {
  const { says, card, clue, calls } = await matters(t)
  await says('请核对蓝桥合同的付款条款。', {}, 'group')
  await says('蓝桥合同的附件也请看一下。', {}, 'group')
  const question = '蓝桥合同今天能寄出吗？'
  await says(question, { same_matter: 'B' })
  const offered = calls().flatMap(call => (call.items ?? []) as { evidence: string }[]).map(item => JSON.parse(item.evidence)).find(line => line.text === question)
  assert.ok(offered.A && offered.B, 'both were offered')
  const picked = await card(/付款条款|附件/u.exec(offered.B)![0] === '附件' ? '蓝桥合同的附件也请看一下。' : '请核对蓝桥合同的付款条款。')
  const other = await card(picked.title.includes('附件') ? '请核对蓝桥合同的付款条款。' : '蓝桥合同的附件也请看一下。')
  assert.equal(clue((await card(question)).id), clue(picked.id))
  assert.notEqual(clue(picked.id), clue(other.id))
})

it('one matter waits for another only when the agent quotes the words that say so', async (t) => {
  const { says, card } = await matters(t)
  const colour = '展厅色板发我一下？', wall = '收到色板后，墙面定蓝色可以吗？', floor = '等色板到了再定地板，可以吗？'
  await says(colour)
  await says(wall, { same_matter: 'A', relation: 'wait_A' }, 'dm', { quote: 'Once the swatches arrive' })
  assert.deepEqual((await card(wall)).waitingFor, [])
  await says(floor, { same_matter: 'B', relation: 'wait_B' })
  assert.equal((await card(floor)).waitingFor.length, 1)
})

it('a source that reports something finished closes nothing when two matters could be meant', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const owner = 'me', ledger = new UnifiedMatterLedger(store.rawDb)
  const item = (id: string) => `ref:linear/acme/entity/${id}` as Ref
  const open = (title: string, id: string) => ledger.upsertMatter({ owner, title, entityRefs: [item(id)] }).matterId
  const finished = (id: string) => ledger.applySourceItem({ owner, sourceId: 'mcp:linear', trustedSource: true,
    item: { sourceId: 'mcp:linear', id, status: 'resolved', ref: item(id), title: 'Closed', body: '', occurredAtMs: Date.now(), attributes: {} }, nowMs: Date.now() })
  const [one, other, single] = [open('Contract', 'SHARED-1'), open('Invoice', 'SHARED-1'), open('Office', 'ONE-1')]
  finished('SHARED-1')
  store.funnel.markCandidateDoneByEntity(owner, item('SHARED-1'), Date.now())
  assert.deepEqual([one, other].map(id => ledger.getMatter(owner, id)?.status), ['pending_owner', 'pending_owner'])
  finished('ONE-1')
  assert.equal(ledger.getMatter(owner, single)?.status, 'resolved')
})

// Erasing a source deletes the matter's row and leaves its rows in `timers`. The owner is not alerted, but the timer still goes off.
it('a matter erased with its source takes its reminder with it', { expectFailure: /the reminder of the erased matter is still there/ }, async (t) => {
  const minute = 60_000
  const { adapter } = readingSource('麻烦今天把合同寄给我', 'dm')
  const engine = await sourceEngine(t, adapter, { alerts: true, answers: () => ({ needs_owner: true }) })
  await engine.presence({ locked: false })
  const alerts = await engine.listen()
  await engine.connect(adapter.id, 'approved')
  await engine.settle(2 * minute)
  const matter = () => engine.db.prepare('SELECT matter_id AS id, title FROM matters').get() as { id: string, title: string } | undefined
  const { id, title } = matter()!
  const now = engine.clock.now().getTime()
  new UnifiedMatterLedger(engine.db).upsertMatter({ owner: engine.owner, matterId: id, title, dueAtMs: now + 30 * minute, nowMs: now })
  await engine.settle(2 * minute)
  const reminders = () => engine.db.prepare("SELECT status FROM timers WHERE matter_id=? AND status IN ('scheduled','fired') AND kind='reminder'").all(id).length
  assert.equal(reminders(), 1)

  assert.equal((await engine.call('POST', `/api/sources/${adapter.id}/disconnect`, { erase: true })).status, 200)
  assert.equal(matter(), undefined)
  await engine.settle(40 * minute)
  assert.deepEqual(alerts, [])
  assert.equal(reminders(), 0, 'the reminder of the erased matter is still there')
})
