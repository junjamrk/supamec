import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import { taskPermit } from '../reading/task-gate.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { ReadingWork } from '../reading/work.ts'
import { Store } from '../storage/store.ts'
import { TaskLines } from '../storage/task-lines.ts'

const owner = 'owner'
const version = 'v1'
const me = formatRef({ platform: 'slack', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const client = { archiveAccess: 'private' } as unknown as UserSessionConnector
const ref = (kind: 'conversation' | 'participant' | 'message', id: string) =>
  formatRef({ platform: 'slack', tenant: 'demo', kind, nativeId: id })

/** 两个会话：前件在甲会话里办结，等它的回复在乙会话里。 */
function rooms(t: TestContext, options: { live: boolean }) {
  const store = new Store(':memory:')
  t.after(() => { store.close() })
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

  return { store, itemB, rootB, closedAt }
}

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
