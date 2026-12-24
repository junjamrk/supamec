import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VirtualClock } from '../clock.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import { issueDate } from '../reading/brief.ts'
import { ReadingWork, retryableWaits, type WorkBatch } from '../reading/work.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'
const group = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'group_1' })
const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })
const client = { archiveAccess: 'private' } as unknown as UserSessionConnector
const scope: ChatScope = { owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: group,
  aliases: [], sensitivity: 'unknown', session: group }
const lane: ChatLane = { key: 'lane', scope, client }
const version = 'v1'
const key = { scope: lane.key, version }
const at = Date.parse('2026-12-23T02:00:00.000Z')

function withWork(run: (work: ReadingWork, store: Store, ids: Ref[], add: (count: number) => Ref[]) => void, count = 3) {
  const dir = mkdtempSync(join(tmpdir(), 'reading-retry-'))
  const store = new Store(join(dir, 'state.sqlite'))
  try {
    store.directory(group, { ref: group, kind: 'group', title: 'G' }, new Date(at).toISOString())
    const work = new ReadingWork(store.rawDb)
    let next = 0
    const add = (many: number) => {
      const made: Ref[] = []
      for (let i = 0; i < many; i += 1, next += 1) {
        const id = msg('m' + next)
        const occurred = new Date(at + next * 1_000).toISOString()
        const row: Change = { id, kind: 'message.created', stream: group, author: peer, authorKind: 'human',
          isSelf: false, occurredAt: occurred,
          content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请整理蓝桥说明书' }] }] } }
        store.ingest('feishu-cli', row, group, true, occurred, me)
        work.put(lane, version, id, '', occurred, at + next * 1_000, true, false, 'briefing', at + 60_000)
        made.push(id)
      }
      return made
    }
    run(work, store, add(count), add)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

describe('读取重试', () => {
  for (const reason of ['provider_error', 'deadline', 'invalid_response'] as const) {
    it('一次' + reason + '之后，下一次简报仍然覆盖这段窗口', () => {
      withWork((work, _store, ids) => {
        const first = work.briefing(key, at + 120_000)
        assert.deepEqual(first?.ids, ids)
        work.wait(first as WorkBatch, reason)
        const retry = work.briefing(key, at + 7_200_000)
        assert.deepEqual(retry?.ids, ids)
      })
    })
  }

  it('本人暂停或额度用尽时不靠简报重试', () => {
    withWork((work, _store, ids) => {
      const first = work.briefing(key, at + 120_000)
      assert.deepEqual(first?.ids, ids)
      work.wait(first as WorkBatch, 'limit')
      assert.equal(work.briefing(key, at + 7_200_000), undefined)
    })
  })

  it('失败的那段单独重试，不和新消息并成一次调用', () => {
    withWork((work, _store, ids, add) => {
      const first = work.briefing(key, at + 120_000)
      assert.deepEqual(first?.ids, ids)
      work.wait(first as WorkBatch, 'provider_error')
      const fresh = add(2)
      const retry = work.briefing(key, at + 7_200_000)
      assert.deepEqual(retry?.ids, ids)
      work.finishStage(retry as WorkBatch, 'digest', at + 7_200_001, 'call-2')
      assert.deepEqual(work.briefing(key, at + 7_200_002)?.ids, fresh)
    })
  })

  it('再失败就把那段对半拆开', () => {
    withWork((work, _store, ids) => {
      const first = work.briefing(key, at + 120_000)
      work.wait(first as WorkBatch, 'deadline')
      const second = work.briefing(key, at + 7_200_000)
      assert.deepEqual(second?.ids, ids)
      work.wait(second as WorkBatch, 'deadline')
      assert.deepEqual(work.briefing(key, at + 10_800_000)?.ids, ids.slice(0, 2))
    })
  })

  it('重启或来源重连后，重试、拆分和放弃的状态都还在', () => {
    withWork((work, store, ids, add) => {
      const first = work.briefing(key, at + 120_000)
      work.wait(first as WorkBatch, 'provider_error')
      // 重启和来源重新挂上都会清掉可重试的等待原因。
      work.wake(owner, retryableWaits)
      const fresh = add(2)
      const retry = work.briefing(key, at + 7_200_000)
      assert.deepEqual(retry?.ids, ids, '失败的那段仍单独重试，不和新消息并在一起')
      assert.deepEqual(work.briefing(key, at + 7_200_000, true)?.ids, fresh)
      work.wait(retry as WorkBatch, 'provider_error')
      work.wake(owner, retryableWaits)
      assert.deepEqual(work.briefing(key, at + 10_800_000)?.ids, ids.slice(0, 2), '重启也不让重试次数清零')
      assert.equal(store.rawDb.prepare('SELECT max(digest_tries) t FROM reading_items').get()!.t, 2)
    })
  })

  it('放弃过的那段重启后仍然放弃，提示也只留一条', () => {
    withWork((work, store, ids) => {
      for (let round = 0; round < 4; round += 1) {
        const job = work.briefing(key, at + 120_000 + round)
        work.wait(job as WorkBatch, 'provider_error')
        work.wake(owner, retryableWaits)
      }
      const note = () => store.rawDb.prepare("SELECT event,recorded FROM reading_findings WHERE kind='unread'").all()
      const after = work.briefing(key, at + 600_000)
      assert.ok(after && !after.ids.includes(ids[0]!), '用尽次数的那段不再重试')
      assert.deepEqual(note().map(r => r.event), [ids[0]])
      const recorded = note()[0]!.recorded
      work.wake(owner, retryableWaits)
      const again = work.briefing(key, at + 900_000)
      assert.ok(!again?.ids.includes(ids[0]!), '重启后不会再捡回放弃的那段')
      assert.deepEqual(note().map(r => r.recorded), [recorded], '提示只报一次，不是每天一条')
    })
  })

  it('重试次数用尽就放弃那一段，并在简报里留下说明', () => {
    withWork((work, store, ids) => {
      for (let round = 0; round < 4; round += 1) {
        const job = work.briefing(key, at + 120_000 + round)
        assert.ok(job, '第 ' + round + ' 轮仍应重试')
        assert.ok(job.ids.includes(ids[0]!), '每轮都从失败窗口的头部重试')
        work.wait(job, 'provider_error')
      }
      const after = work.briefing(key, at + 600_000)
      assert.ok(after && !after.ids.includes(ids[0]!), '用尽次数的那段不再重试')
      const state = store.rawDb.prepare('SELECT digest_wait,digest_at FROM reading_items WHERE event=?').get(ids[0]!)!
      assert.equal(state.digest_wait, 'unreadable')
      assert.equal(state.digest_at, null)
      const notes = store.rawDb.prepare("SELECT event,summary FROM reading_findings WHERE kind='unread'").all()
      assert.equal(notes.length, 1)
      assert.equal(notes[0]!.event, ids[0])
      assert.match(String(notes[0]!.summary), /没能读完/u)
    })
  })

  it('已经摘读过的消息不再重复进入简报', () => {
    withWork((work, _store, ids) => {
      const first = work.briefing(key, at + 120_000)
      work.finishStage(first as WorkBatch, 'digest', at + 130_000, 'call-1')
      assert.equal(work.briefing(key, at + 7_200_000), undefined)
      assert.equal(ids.length, 3)
    })
  })
})

describe('重启后的判断重试', () => {
  it('一次调用失败的直聊消息，重启后重新送判', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'reading-restart-'))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
    const clock = new VirtualClock(at)
    const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
    const direct: ChatScope = { ...scope, stream: dm, session: dm, direct: true }
    const laneAt = { scope: laneKey(direct), version }
    store.directory(dm, { ref: dm, kind: 'dm', title: 'DM' }, new Date(at).toISOString())
    const id = msg('d1')
    const row: Change = { id, kind: 'message.created', stream: dm, author: peer, authorKind: 'human', isSelf: false,
      occurredAt: new Date(at).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '今天能把报告发我吗？' }] }] } }
    store.ingest('feishu-cli', row, dm, true, new Date(at).toISOString(), me)
    const work = new ReadingWork(store.rawDb)
    work.put({ key: laneAt.scope, scope: direct, client }, version, id, '', row.occurredAt, at, true, true, 'direct')
    const boot = () => {
      const worker = new ChatWorker(store, clock,
        { scopeFor: (c, o, s) => c === 'feishu-cli' && o === me && s === dm ? direct : undefined },
        { 'feishu-cli': client }, () => true)
      t.after(() => worker.stop())
      worker.start()
      worker.registered('feishu-cli', me, dm, version)
    }
    boot()
    const judging = () => work.next(laneAt, { idleMs: 4_000, size: 40 }, at + 60_000)
      .filter(job => job.stage === 'judge' && job.ids.includes(id)).length
    assert.equal(judging(), 1)
    work.wait({ ...laneAt, stage: 'judge', lane: 'live', due: at, priority: 0, ids: [id] }, 'provider_error')
    assert.equal(judging(), 0)
    // 真实启动顺序：先 start，来源随后挂上会话。
    boot()
    assert.equal(judging(), 1)
  })
})

// 一天一次的简报截到当天，重试过的那段消息比这期简报早一天以上。
describe('重试窗口的简报行', () => {
  const zone = 'Asia/Shanghai'
  const cut = Date.parse('2026-12-11T01:00:00.000Z')
  const day = 24 * 60 * 60 * 1000

  it('重试成功后，上一天那段消息的简报行照样显示，并带上消息当天的日期', () => {
    const placed = issueDate(cut, cut - 60_000, cut - day - 3_600_000, true, zone)
    assert.deepEqual(placed, { date: '12月10日' })
  })

  it('没重试过的旧消息仍然不进这期简报', () => {
    assert.equal(issueDate(cut, cut - 60_000, cut - day - 3_600_000, false, zone), undefined)
  })

  it('当天的消息不加日期，记录过早或时间在截点之后的都不进来', () => {
    assert.deepEqual(issueDate(cut, cut - 60_000, cut - 3_600_000, false, zone), { date: null })
    assert.equal(issueDate(cut, cut - 2 * day, cut - 3_600_000, true, zone), undefined)
    assert.equal(issueDate(cut, cut - 60_000, cut + 60_000, true, zone), undefined)
  })
})
