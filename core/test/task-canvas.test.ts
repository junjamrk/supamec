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
  // 来源读不到时账本照样留着这条记录，只是这一次看不见，并报告核实不全。
  const unreadable = new Set<string>()
  const ignored = new Set<string>()
  const gone = new Set<string>()
  const chatsAwaiting = new Set<string>()
  let incomplete = false
  const ledger = {
    async read(target: string, _now: Date, id?: string, since?: number) {
      const rows = store.responsibilities.candidates(target, new Date(since ?? 0).toISOString(), id)
        .filter(row => !unreadable.has(row.id))
        .map(row => ({ ...(row.data as object), id: row.id, project: row.project }))
      return id ? { detail: rows[0] } : {
        groups: { pending_me: rows.filter(row => !ignored.has(row.id)) },
        ignored: rows.filter(row => ignored.has(row.id)), gone: [...gone], verificationIncomplete: incomplete,
      }
    },
  } as unknown as Parameters<typeof taskCanvas>[1]
  store.context.services.taskLedger = () => ledger
  const view = () => taskCanvas(store, ledger, owner, new Date())
  const act = async (action: 'link' | 'unlink', from: string, to: string, kind: 'wait' | 'order' | 'conflict' = 'wait') =>
    taskCanvas(store, ledger, owner, new Date(),
      { requestId: randomUUID(), baseVersion: (await view()).version, action, from, to, kind })
  const prune = async (card: string) => taskCanvas(store, ledger, owner, new Date(),
    { requestId: randomUUID(), baseVersion: (await view()).version, action: 'prune', card })
  const release = (id: string) =>
    loops.update(id, { phase: 'released', revision: 2, ticket: 2, readId: 1, data: record(id, titles[id]!) })
  const finish = (id: string, at: string) =>
    loops.update(id, { phase: 'done', revision: 2, ticket: 2, readId: 1, data: record(id, titles[id]!, at) })
  const hide = (id: string, verification: 'incomplete' | 'complete' = 'incomplete') => {
    unreadable.add(id)
    incomplete = verification === 'incomplete'
  }
  const ignore = (id: string) => { ignored.add(id) }
  return { store, view, act, prune, release, finish, hide, ignore }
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
    // 决定一：失权前件只报一个「无法核实」的标记，编号不再回给界面（4.2-dates.mjs 第 37、38 行）。
    assert.deepEqual(blocked.waitingFor, [])
    assert.ok(!JSON.stringify(stuck).includes(first), '看不见的任务编号不能出现在画布里')
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)

    const removed = await act('unlink', first, second)
    assert.deepEqual(new TaskLines(store.rawDb, owner).requires(second), [])
    assert.equal(removed.cards.find(card => card.id === second)?.readiness, 'ready')
    assert.ok(await taskPermit(store, owner, { item: second }, Date.now()))
  })

  it('不知道编号也能清掉整张卡片上失效的等待线和冲突线', async t => {
    const [first, second, third] = [idOf('A'), idOf('B'), idOf('C')]
    const { store, view, act, prune, release } = board(t,
      { [first]: 'Review PR 12', [second]: 'Send release note', [third]: 'Close the ticket' })
    await act('link', first, second, 'conflict')
    await act('link', second, third)
    release(first)

    const stuck = await view()
    const blocked = stuck.cards.find(card => card.id === second)
    // 冲突的另一端离开账本后，闸门仍然挡着，卡片必须照实说还有无法核实的前件。
    assert.equal(blocked?.readiness, 'waiting')
    assert.equal(blocked.unverifiedWait, true)
    assert.deepEqual(blocked.waitingFor, [])
    assert.ok(!JSON.stringify(stuck).includes(first), '看不见的任务编号不能出现在画布里')
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)

    const cleared = await prune(second)
    const freed = cleared.cards.find(card => card.id === second)
    assert.equal(freed?.readiness, 'ready')
    assert.equal(freed.unverifiedWait, false)
    assert.ok(await taskPermit(store, owner, { item: second }, Date.now()))
    // 还看得见的那条线不受影响，后件照旧等着。
    assert.deepEqual(cleared.lines.map(line => [line.kind, line.from, line.to]), [['wait', second, third]])
    assert.equal(cleared.cards.find(card => card.id === third)?.readiness, 'waiting')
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

  it('来源只是暂时读不到时不接受清理，也不放行后件', async t => {
    const [first, second, third] = [idOf('A'), idOf('B'), idOf('C')]
    const { store, act, prune, hide } = board(t,
      { [first]: 'Review PR 12', [second]: 'Send release note', [third]: 'Close the ticket' })
    await act('link', first, second)
    await act('link', second, third)
    hide(first)

    await assert.rejects(prune(second), (error: CanvasConflict) => {
      assert.equal(error.status, 409)
      assert.ok(!error.message.includes(first), '错误里不能出现看不见的任务编号')
      return true
    })
    assert.deepEqual(new TaskLines(store.rawDb, owner).requires(second), [first], '这条线还得留着')
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)
  })

  it('另一件只是看不见、还在账本里时，清理不动它', async t => {
    const [first, second] = [idOf('A'), idOf('B')]
    const { store, act, prune, hide } = board(t, { [first]: 'Review PR 12', [second]: 'Send release note' })
    await act('link', first, second)
    // 核实本身是齐的，这一件只是被忽略或看不见，并没有离开账本。
    hide(first, 'complete')

    await assert.rejects(prune(second), (error: CanvasConflict) => error.status === 409 && !error.message.includes(first))
    assert.deepEqual(new TaskLines(store.rawDb, owner).requires(second), [first])
    assert.equal(await taskPermit(store, owner, { item: second }, Date.now()), undefined)
  })

  it('本人自己忽略了前件时，可以清掉它挡着的线', async t => {
    const [first, second] = [idOf('A'), idOf('B')]
    const { store, view, act, prune, ignore } = board(t, { [first]: 'Review PR 12', [second]: 'Send release note' })
    await act('link', first, second)
    ignore(first)
    assert.equal((await view()).cards.find(card => card.id === second)?.readiness, 'waiting', '忽略本身不放行后件')
    const cleared = await prune(second)
    assert.equal(cleared.cards.find(card => card.id === second)?.readiness, 'ready')
    assert.ok(!JSON.stringify(cleared).includes(first))
    assert.ok(await taskPermit(store, owner, { item: second }, Date.now()))
  })

  it('清理只动挡着这张卡的线，它自己作为前件的那条留给后件', async t => {
    const [first, second, third] = [idOf('A'), idOf('B'), idOf('C')]
    const { store, act, prune, release, hide } = board(t,
      { [first]: 'Review PR 12', [second]: 'Send release note', [third]: 'Close the ticket' })
    await act('link', first, second)
    await act('link', second, third)
    release(first)
    hide(third, 'complete')

    const cleared = await prune(second)
    assert.equal(cleared.cards.find(card => card.id === second)?.readiness, 'ready')
    assert.ok(await taskPermit(store, owner, { item: second }, Date.now()))
    // 后件还在等这张卡，这条线不归它清。
    const links = new TaskLines(store.rawDb, owner)
    assert.deepEqual(links.requires(third), [second], '把后件的等待线也删掉了')
    assert.equal(await taskPermit(store, owner, { item: third }, Date.now()), undefined)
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
