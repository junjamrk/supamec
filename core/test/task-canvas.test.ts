import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { describe, it, type TestContext } from 'node:test'
import { taskCanvas } from '../perception/clues/task-canvas.ts'
import { ResponsibilityLoops } from '../proactivity/loop-ledger/responsibilities.ts'
import { taskPermit } from '../reading/task-gate.ts'
import { CanvasConflict, TaskLines } from '../storage/task-lines.ts'
import { Store } from '../storage/store.ts'

const owner = 'me'
const idOf = (name: string) => createHash('sha256').update(name).digest('hex')

/** 账本只给出可见卡片，和 PersonalLedger.read 用的是同一条候选查询。 */
function board(t: TestContext, titles: Record<string, string>) {
  const store = new Store(':memory:')
  t.after(() => { store.close() })
  const now = new Date()
  const proof = { kind: 'observation', ref: 'observation/private/1' }
  const record = (id: string, title: string, done?: string) => JSON.stringify({
    id, state: done ? 'done' : 'pending_me', category: 'work', systemOfRecord: 'github.pr', entityKey: 'e-' + id.slice(0, 6),
    conclusion: title, direction: 'owe_other', pendingSince: now.toISOString(), priority: 'P2', priorityReason: 'x',
    streams: [], evidence: [proof], ...(done && { resolution: { ...proof, terminal: true } }),
    history: [{ state: 'pending_me', occurredAt: now.toISOString(), reason: 'r', evidence: [proof] },
      ...(done ? [{ state: 'done', occurredAt: done, reason: 'merged', evidence: [proof] }] : [])],
  })
  const loops = new ResponsibilityLoops(store.rawDb, () => now.getTime())
  for (const [id, title] of Object.entries(titles)) {
    loops.upsert({
      id, owner, project: 'p', capability: 'github.pr', entity: 'e-' + id.slice(0, 6), type: 'github.pr',
      phase: 'pending_me', revision: 1, ticket: 1, changed: now.toISOString(), readId: 1, data: record(id, title),
    })
  }
  const ledger = {
    async read(target: string, _now: Date, id?: string, since?: number) {
      const rows = store.responsibilities.candidates(target, new Date(since ?? 0).toISOString(), id)
        .map(row => ({ ...(row.data as object), project: row.project }))
      return id ? { detail: rows[0] } : { groups: { pending_me: rows }, verificationIncomplete: false }
    },
  } as unknown as Parameters<typeof taskCanvas>[1]
  store.context.services.taskLedger = () => ledger
  const view = () => taskCanvas(store, ledger, owner, new Date())
  const act = async (action: 'link' | 'unlink', from: string, to: string) => taskCanvas(store, ledger, owner, new Date(),
    { requestId: randomUUID(), baseVersion: (await view()).version, action, from, to, kind: 'wait' })
  const release = (id: string) =>
    loops.update(id, { phase: 'released', revision: 2, ticket: 2, readId: 1, data: record(id, titles[id]!) })
  const finish = (id: string, at: string) =>
    loops.update(id, { phase: 'done', revision: 2, ticket: 2, readId: 1, data: record(id, titles[id]!, at) })
  return { store, view, act, release, finish }
}

describe('任务画布的等待线', () => {
  it('前件离开账本后，本人仍可删掉这条线，并重新放行后件', async t => {
    const [first, second] = [idOf('A'), idOf('B')]
    const { store, view, act, release } = board(t, { [first]: 'Review PR 12', [second]: 'Send release note' })
    const linked = await act('link', first, second)
    assert.equal(linked.lines.length, 1)
    assert.equal(linked.cards.find(card => card.id === second)?.readiness, 'waiting')

    release(first)
    const stuck = await view()
    const blocked = stuck.cards.find(card => card.id === second)
    assert.equal(stuck.cards.length, 1)
    assert.equal(blocked?.readiness, 'waiting')
    assert.equal(blocked.unverifiedWait, true)
    assert.deepEqual(blocked.waitingFor, [first], '说不清在等谁就没法处理')
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)

    const removed = await act('unlink', first, second)
    assert.deepEqual(new TaskLines(store.rawDb, owner).requires(second), [])
    assert.equal(removed.cards.find(card => card.id === second)?.readiness, 'ready')
    assert.ok(await taskPermit(store, owner, { item: second }, Date.now()))
  })

  it('前件在聊天之外办结，放行时刻取账本里这件事的最后一次状态变化', async t => {
    const [first, second] = [idOf('A'), idOf('B')]
    const { store, act, finish } = board(t, { [first]: 'Review PR 12', [second]: 'Send release note' })
    await act('link', first, second)
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)

    const merged = '2026-12-23T01:00:00.000Z'
    finish(first, merged)
    const permit = await taskPermit(store, owner, { item: second }, Date.now())
    assert.equal(permit?.ticket.releasedAt, Date.parse(merged), '合并的改动同样说得出办结时刻')
    assert.deepEqual([...permit!.completed], [], '聊天之外的办结没有可核对的回复原话')
  })

  it('两端都看不见时不接受删除，连线仍要求两端都在', async t => {
    const [first, second] = [idOf('A'), idOf('B')]
    const { view, act, release } = board(t, { [first]: 'Review PR 12', [second]: 'Send release note' })
    await act('link', first, second)
    release(first)
    release(second)
    await assert.rejects(act('unlink', first, second), (error: CanvasConflict) => error.status === 404)
    const missing = idOf('C')
    const visible = board(t, { [first]: 'Review PR 12' })
    await assert.rejects(visible.act('link', missing, first), (error: CanvasConflict) => error.status === 404)
    assert.equal((await view()).cards.length, 0)
  })
})
