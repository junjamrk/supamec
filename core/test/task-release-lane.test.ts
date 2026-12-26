import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { resumeTasks, taskCurrent, taskPermit } from '../reading/task-gate.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { ReadingWork, type WorkBatch } from '../reading/work.ts'
import { readingNotices } from '../sessions/reading-notices.ts'
import { Store } from '../storage/store.ts'
import { TaskLines } from '../storage/task-lines.ts'

const owner = 'owner'
const version = 'v1'
const me = formatRef({ platform: 'slack', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const client = { archiveAccess: 'private' } as unknown as UserSessionConnector
const ref = (kind: 'conversation' | 'participant' | 'message', id: string) =>
  formatRef({ platform: 'slack', tenant: 'demo', kind, nativeId: id })

const roomB = {
  scenario: 'slack', kind: 'person' as const, key: [owner, 'slack', me, 'linhe'], surface: 'chat',
  title: '林禾', updatedAt: 0, source: { id: 'slack', label: 'Slack' },
  streams: [ref('conversation', 'dm-b')], authors: [ref('participant', 'linhe')],
}

/** 两个会话：前件在甲会话里办结，等它的回复在乙会话里。 */
function rooms(t: TestContext, options: { live: boolean; file?: string }) {
  const store = new Store(options.file ?? ':memory:')
  let open = true
  const stop = () => { if (open) { open = false; store.close() } }
  t.after(stop)
  const at = Date.parse('2026-12-10T04:00:00.000Z')
  const work = new ReadingWork(store.rawDb)
  const lanes = new Map<string, ChatLane>()
  const build = (key: string, room: string, peer: string) => {
    const stream = ref('conversation', room)
    const scope: ChatScope = { owner, project: 'demo', connector: 'slack', sessionOwner: me, stream,
      aliases: [], sensitivity: 'unknown', session: 'slack:' + room, direct: true, timeZone: 'UTC' }
    const lane: ChatLane = { key, scope, client }
    lanes.set(key, lane)
    store.directory(stream, { ref: stream, kind: 'dm', title: room }, new Date(at).toISOString())
    return { lane, stream, peer: ref('participant', peer) }
  }
  const first = build('lane-a', 'dm-a', 'suqing')
  const second = build('lane-b', 'dm-b', 'linhe')
  store.context.services.readingLane = (_owner, scope) => lanes.get(scope)

  const post = (room: typeof first, id: string, text: string, when: number, live = true) => {
    const row: Change = { id: ref('message', id), kind: 'message.created', stream: room.stream, author: room.peer,
      authorKind: 'human', isSelf: false, occurredAt: new Date(when).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
    assert.ok(store.transaction(() => store.ingest('slack', row, room.stream, live, row.occurredAt, me)))
    work.put(room.lane, version, row.id, '', row.occurredAt, when, live, true, 'direct')
    return row
  }
  // 和正式路径一样，记下原话的同时写进事项账本。
  const ledger = new UnifiedMatterLedger(store.rawDb)
  const signal = (room: typeof first, item: string, root: Ref, anchor: Ref, kind: string, when: number) => {
    store.chats.save(room.lane.key, version, {
      root, proofs: [], signal: { id: 'sig-' + anchor, anchor, item, peer: room.peer, kind, summary: item,
        quote: item, dueAt: null, at: new Date(when).toISOString(), model: 'judge', promptVersion: 'conversation-1' },
    } as never)
    if (kind === 'resolution') ledger.resolveMatter({ owner, matterId: item, reason: 'completed', nowMs: when })
    else ledger.upsertMatter({ owner, matterId: item, legacyOrigin: 'chat', title: item, nowMs: when })
  }

  const [itemA, itemB] = ['item-a', 'item-b']
  const rootA = post(first, 'a1', '请核对展厅色板。', at)
  const rootB = post(second, 'b1', '确认后告诉我墙面颜色吗？', at + 1000)
  signal(first, itemA, rootA.id, rootA.id, 'request', at)
  signal(second, itemB, rootB.id, rootB.id, 'request', at + 1000)
  new TaskLines(store.rawDb, owner).infer({ from: itemA, to: itemB, kind: 'wait' }, 'agent', rootB.id, at + 1000)

  // 甲会话里的办结原话。停机期间写下的那条，重启后只在补读通道里读到。
  const closedAt = at + 600_000
  const doneA = post(first, 'a2', '展厅色板已确认。', closedAt, options.live)
  signal(first, itemA, rootA.id, doneA.id, 'resolution', closedAt)

  const details = new Map<string, unknown>([
    [itemA, { id: itemA, state: 'done', resolution: { kind: 'reply', ref: doneA.id },
      history: [{ state: 'waiting_other', occurredAt: new Date(at).toISOString(), reason: 'r', evidence: [] },
        { state: 'done', occurredAt: new Date(closedAt).toISOString(), reason: '展厅色板已确认。', evidence: [] }] }],
    [itemB, { id: itemB, state: 'pending_me', history: [] }],
  ])
  store.context.services.taskLedger = (() => ({
    async read(_target: string, _now: Date, id?: string) { return { detail: id ? details.get(id) : undefined } },
  })) as never

  const job: WorkBatch = { scope: 'lane-b', version, ids: [rootB.id], stage: 'deep', lane: 'live', due: at, priority: 1 }
  work.finding(job, { kind: 'task', id: rootB.id, summary: itemB, quote: itemB, related: null }, closedAt)
  work.finishStage(job, 'digest', closedAt, 'digest')
  work.projected(job, rootB.id, closedAt)
  return { store, itemA, itemB, rootB, closedAt, job, stop, details }
}

function change(store: Store, item: string, status: 'new' | 'resolved', nowMs: number) {
  const sourceId = 'review'
  return new UnifiedMatterLedger(store.rawDb).applySourceItem({
    owner, sourceId, matchedMatterId: item, trustedSource: true, nowMs,
    item: { sourceId, id: item, ref: item, status, title: item, occurredAtMs: nowMs, attributes: {} },
  })
}

describe('等待事项的回复在来源重开和服务恢复之后', () => {
  for (const pointer of [true, false]) it(pointer ? '重开后收回旧稿，再次办结只放行一次' : '写入草稿后、记录指针前停机，也能找回原话', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'held-reply-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'core.db')
    const { store, itemA, itemB, rootB, job, closedAt, stop, details } = rooms(t, { live: true, file })
    const task = { scope: job.scope, version, item: itemB, anchor: rootB.id }
    const permit = await taskPermit(store, owner, task, closedAt + 1)
    assert.ok(permit)
    store.outbound.registerChannel({ channelId: 'source.fixture', packId: 'fixture', kind: 'im', displayName: 'Fixture' })
    const gate = new OutboundGate({ store: store.outbound, clock: new VirtualClock(closedAt + 1), breaker: store.breaker,
      connector: { write: assert.fail, reconcile: assert.fail } })
    const draft = gate.createDraft({
      owner, initiatedBy: 'agent', project: 'session/slack:dm-b', sourceRef: rootB.id, target: rootB.stream,
      targetKind: 'dm', op: { kind: 'send', text: '已确认。' }, knowledgeRevisions: [], audience: [rootB.author],
      grantVersion: 'source:fixture', sendChannel: 'source.fixture', ownerHasSentToTarget: true,
      provenance: [{ kind: 'conversation', ref: rootB.stream, sensitivity: 'normal' }],
      sourceReply: { head: rootB.id, task: permit.ticket },
    })
    if (pointer) {
      store.rawDb.prepare('UPDATE reading_items SET draft=? WHERE event=?').run(draft.idempotencyKey, rootB.id)
      new ReadingWork(store.rawDb).finishStage(job, 'deep', closedAt + 1, 'first')
    }
    const services = store.context.services.taskLedger
    stop()
    const restarted = new Store(file)
    t.after(() => restarted.close())
    restarted.context.services.taskLedger = services
    const work = new ReadingWork(restarted.rawDb)
    // After restart the reader can see the saved draft and finish without publishing a second one.
    if (!pointer) work.finishStage(job, 'deep', closedAt + 2, 'already-saved')
    const later = closedAt + 3 * 86_400_000
    const jobs = () => work.next(job, { idleMs: 100, size: 1 }, later).filter(row => row.stage === 'deep')
    const notices = () => readingNotices(restarted, owner, 'slack:dm-b', later, roomB)
    assert.equal(change(restarted, itemA, 'new', later).effect, 'updated')
    assert.equal(taskCurrent(restarted, owner, permit.ticket), false)
    resumeTasks(restarted, owner, later)
    assert.equal(restarted.outbound.getIntent(owner, draft.idempotencyKey)?.state, 'denied')
    assert.equal(work.get(job, rootB.id)?.draft, null)
    assert.deepEqual(jobs(), [])
    assert.deepEqual(notices(), [{ code: 'prerequisite', count: 1 }])
    const conflict = 'item-c'
    const ledger = new UnifiedMatterLedger(restarted.rawDb)
    ledger.upsertMatter({ owner, matterId: conflict, title: '冲突项', nowMs: later })
    new TaskLines(restarted.rawDb, owner).infer({ from: itemB, to: conflict, kind: 'conflict' }, 'agent', rootB.id, later)
    change(restarted, itemA, 'resolved', later + 1)
    assert.equal(resumeTasks(restarted, owner, later + 1), false)
    assert.deepEqual(jobs(), [])
    ledger.resolveMatter({ owner, matterId: conflict, reason: 'completed', nowMs: later + 2 })
    details.set(conflict, { id: conflict, state: 'done', resolution: { kind: 'owner' },
      history: [{ state: 'done', occurredAt: new Date(later + 2).toISOString() }] })
    assert.equal(resumeTasks(restarted, owner, later + 2), true)
    assert.equal(resumeTasks(restarted, owner, later + 2), false)
    assert.deepEqual(notices(), [])
    assert.deepEqual(jobs().map(row => row.ids), [[rootB.id]])
    assert.equal(taskCurrent(restarted, owner, permit.ticket), false)
    const refreshed = await taskPermit(restarted, owner, task, later + 2)
    assert.ok(refreshed)
    assert.equal(refreshed.current(), true)
    assert.equal(refreshed.ticket.releasedAt, later + 2)
  })

  it('后件在等待中被办结时，不再放行，也不再提示等待', t => {
    const { store, itemB, closedAt, job } = rooms(t, { live: true })
    const work = new ReadingWork(store.rawDb)
    work.wait(job, 'prerequisite')
    new UnifiedMatterLedger(store.rawDb).resolveMatter({ owner, matterId: itemB, reason: 'completed', nowMs: closedAt + 1 })
    assert.equal(resumeTasks(store, owner, closedAt + 1), false)
    assert.deepEqual(readingNotices(store, owner, 'slack:dm-b', closedAt + 1, roomB), [])
    assert.deepEqual(work.next(job, { idleMs: 100, size: 1 }, closedAt + 1).filter(row => row.stage === 'deep'), [])
  })

  it('读前件时刚好办结、读后件时又重开，不把两次未办结当作同一张放行凭据', async t => {
    const { store, itemA, itemB, closedAt, rootB, job } = rooms(t, { live: true })
    change(store, itemA, 'new', closedAt + 1)
    const ledger = store.context.services.taskLedger!()!
    store.context.services.taskLedger = (() => ({
      async read(...args: Parameters<typeof ledger.read>) {
        if (args[2] === itemA) change(store, itemA, 'resolved', closedAt + 2)
        if (args[2] === itemB) change(store, itemA, 'new', closedAt + 3)
        return ledger.read(...args)
      },
    })) as never
    const permit = await taskPermit(store, owner, { scope: job.scope, version, item: itemB, anchor: rootB.id }, closedAt + 1)
    assert.equal(permit, undefined)
  })
})

describe('前件办结的通道', () => {
  it('别处会话里补读到的办结不放行后件，实时读到的照常放行', async t => {
    const live = rooms(t, { live: true })
    const released = await taskPermit(live.store, owner, { scope: 'lane-b', version, item: live.itemB,
      anchor: live.rootB.id }, live.closedAt + 1000)
    assert.ok(released, '前件已办结，后件应当放行')
    assert.equal(released.ticket.releasedAt, live.closedAt)
    assert.notEqual(released.ticket.recovered, true, '实时读到的办结不算补读')

    const offline = rooms(t, { live: false })
    const recovered = await taskPermit(offline.store, owner, { scope: 'lane-b', version, item: offline.itemB,
      anchor: offline.rootB.id }, offline.closedAt + 1000)
    assert.ok(recovered, '补读到的办结同样关单，只是不能无人看着就发')
    assert.equal(recovered.ticket.recovered, true, '别处会话里补读到的办结要交本人过目')
  })
})
