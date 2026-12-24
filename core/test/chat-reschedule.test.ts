import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseGroundedDeadline } from '../derive/chat-intake-deadline.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import { formatRef, type Change } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import { dueFollowUps } from '../reading/follow-up.ts'
import { ReadingWork, type WorkBatch } from '../reading/work.ts'
import type { Judgment } from '../reading/rubric.ts'
import type { SessionRecord } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { Store } from '../storage/store.ts'

const OFFSET: Record<string, string> = {
  'Asia/Shanghai': '+08:00', 'America/New_York': '-05:00', 'America/Los_Angeles': '-08:00', 'Europe/London': '+00:00',
}

function wall(iso: string, timeZone: string) {
  const parts = new Map(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).map(p => [p.type, p.value]))
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')} ${parts.get('hour')}:${parts.get('minute')}`
}

// 消息时刻用所在时区的墙上时间表述，期望值与时区无关。
const TABLE: Record<string, [string, string | null][]> = {
  '2026-12-23 10:00': [
    ['周报延后到今晚8点，抱歉', '2026-12-23 20:00'],
    ['改到今晚8点', '2026-12-23 20:00'],
    ['改到晚上8点', '2026-12-23 20:00'],
    ['会议推迟到明天早上9点', '2026-12-24 09:00'],
    ['改到明早9点', '2026-12-24 09:00'],
    ['评审改到明天上午9点半', '2026-12-24 09:30'],
    ['评审改到周五上午10点', '2026-12-25 10:00'],
    ['明天的评审改到下午3点', '2026-12-24 15:00'],
    ['评审从下午3点改到5点', '2026-12-23 17:00'],
    ['会议改到3点', '2026-12-23 15:00'],
    ['会议改到5点', '2026-12-23 17:00'],
    ['下午的会改到4点半', '2026-12-23 16:30'],
    ['改到26号上午10点', '2026-12-26 10:00'],
    ['评审改到12月25日上午10点', '2026-12-25 10:00'],
    ['评审改到下周二上午9点', '2026-12-29 09:00'],
    ['改到后天14:00', '2026-12-25 14:00'],
    ['提前到今天上午11点', '2026-12-23 11:00'],
    ['延后1小时', null],
    ['推迟半小时', null],
    ['改期待定，晚点通知', null],
    // 只说了日子没说时刻：按本文件的下班前惯例落在当天 18 点。
    ['周报改到周五', '2026-12-25 18:00'],
    ['周报推迟到下周一', '2026-12-28 18:00'],
    ['改到12月25日', '2026-12-25 18:00'],
    ['推迟到月底', '2026-12-31 18:00'],
    ['评审改到明天', '2026-12-24 18:00'],
    // 前半句点了原来的日子也一样要改期，只有点了原来的时刻才留空。
    ['原定周五，改到周四', '2026-12-24 18:00'],
    ['周报从今天改到周五', '2026-12-25 18:00'],
    ['周报从周三改到周五', '2026-12-25 18:00'],
    ['原定周五，改到下周一', '2026-12-28 18:00'],
    ['下午3点的会改到周五', null],
    ['周五下午3点的会改到下周一', null],
    // 「晚上12点」是那一天结束时的零点，「中午12点」仍是正午。
    ['改到今晚12点', '2026-12-24 00:00'],
    ['改到晚上12点', '2026-12-24 00:00'],
    ['改到明晚12点', '2026-12-25 00:00'],
    ['改到24点', '2026-12-24 00:00'],
    ['改到今晚0点', '2026-12-24 00:00'],
    ['改到明晚0点', '2026-12-25 00:00'],
    ['改到中午12点', '2026-12-23 12:00'],
    ['改到明天下午12点半', '2026-12-24 12:30'],
    ['改到明天0点', '2026-12-24 00:00'],
    ['改到明天零点', '2026-12-24 00:00'],
    ['改到0点', '2026-12-24 00:00'],
    ['改到今天0点', null],
    ['改到明天12点，晚点再细说', '2026-12-24 12:00'],
    ['改到十二点半', '2026-12-23 12:30'],
    // 「凌晨」说的是接下来的那个凌晨，当天的已经过去了。
    ['改到凌晨1点', '2026-12-24 01:00'],
    ['改到明天凌晨2点', '2026-12-24 02:00'],
    // 大后天、下下周要先于后天、下周认出来。
    ['改到大后天下午两点', '2026-12-26 14:00'],
    ['改到大后天', '2026-12-26 18:00'],
    ['改到下下周三下午3点', '2027-01-06 15:00'],
    ['改到下下周一', '2027-01-04 18:00'],
    ['改到下周三下午3点', '2026-12-30 15:00'],
  ],
  '2026-12-23 22:30': [
    ['改到今晚8点', null],
    ['周报延后到今晚8点，抱歉', null],
    ['会议改到3点', null],
    ['改到明早9点', '2026-12-24 09:00'],
    ['评审改到明天上午9点半', '2026-12-24 09:30'],
    ['评审改到周五上午10点', '2026-12-25 10:00'],
    ['周报改到周五', '2026-12-25 18:00'],
    ['改到今晚12点', '2026-12-24 00:00'],
    ['改到今晚0点', '2026-12-24 00:00'],
    ['改到凌晨1点', '2026-12-24 01:00'],
  ],
  '2026-11-30 17:30': [
    ['改到今晚8点', '2026-11-30 20:00'],
    ['改到明早9点', '2026-12-01 09:00'],
    ['评审改到周五上午10点', '2026-12-04 10:00'],
    ['会议改到8点', '2026-11-30 20:00'],
    ['评审改到下周二上午9点', '2026-12-08 09:00'],
    ['改到26号上午10点', '2026-12-26 10:00'],
    ['改到今晚12点', '2026-12-01 00:00'],
    ['改到大后天上午10点', '2026-12-03 10:00'],
    ['改到下下周三下午3点', '2026-12-16 15:00'],
    ['推迟到月底', '2026-11-30 18:00'],
  ],
  // 跨年：日子换年，月底已经过去就不记期限。
  '2026-12-31 23:30': [
    ['改到明天下午3点', '2027-01-01 15:00'],
    ['改到今晚12点', '2027-01-01 00:00'],
    ['改到凌晨1点', '2027-01-01 01:00'],
    ['改到大后天下午2点', '2027-01-03 14:00'],
    ['改到下下周三下午3点', '2027-01-13 15:00'],
    ['推迟到月底', null],
  ],
}

describe('改期时间', () => {
  it('校验模型提议的 ISO 改期时刻，未给有效 ISO 时留空（零正则臆测）', () => {
    const at = '2026-12-23T10:00:00+08:00'
    assert.equal(parseGroundedDeadline(at, '周报延后到今晚8点，抱歉', null, 'Asia/Shanghai', true).dueAt, null)
    const accepted = parseGroundedDeadline(at, '周报延后到今晚8点，抱歉', '2026-12-23T20:00:00+08:00', 'Asia/Shanghai', true)
    assert.equal(accepted.dueAt && wall(accepted.dueAt, 'Asia/Shanghai'), '2026-12-23 20:00')
    const crossYear = parseGroundedDeadline('2026-12-31T23:30:00+08:00', '改到明天下午3点', '2027-01-01T15:00:00+08:00', 'Asia/Shanghai', true)
    assert.equal(crossYear.dueAt && wall(crossYear.dueAt, 'Asia/Shanghai'), '2027-01-01 15:00')
  })

  it('改期时间永远不早于发话时刻', () => {
    const at = '2026-12-23T10:00:00+08:00'
    assert.equal(parseGroundedDeadline(at, '昨天下午', '2026-12-22T15:00:00+08:00', 'Asia/Shanghai', true).dueAt, null)
  })

  it('模型给出的新时刻也必须晚于发话时刻', () => {
    const at = '2026-12-23T10:00:00+08:00'
    const stale = '2026-12-23T01:00:00.000Z'
    assert.equal(parseGroundedDeadline(at, '延后1小时', stale, 'Asia/Shanghai', true).dueAt, null)
    assert.equal(parseGroundedDeadline(at, '改到今晚8点', '2026-12-23T12:00:00.000Z', 'Asia/Shanghai', true).dueAt, '2026-12-23T12:00:00.000Z')
    assert.equal(parseGroundedDeadline(at, '改到明天某个时候', '2026-12-24T02:00:00.000Z', 'Asia/Shanghai', true).dueAt,
      '2026-12-24T02:00:00.000Z')
    // Reject impossible calendar dates (e.g. 2027-02-31) and mark unrelated dates in message as 'inferred' (#137.1).
    assert.equal(parseGroundedDeadline(at, '截止 2027-02-31', null, 'Asia/Shanghai').dueAt, null)
    assert.equal(parseGroundedDeadline(at, '截止 2027-02-31', '2027-02-31T10:00:00Z', 'Asia/Shanghai').dueAt, null)
    const unrelatedDate = parseGroundedDeadline(at, '按 2026-12-01 会议纪要下周完成', '2026-12-30T10:00:00Z', 'Asia/Shanghai')
    assert.equal(unrelatedDate.basis, 'inferred')
    const matchedDate = parseGroundedDeadline(at, '请在 2026-12-30 前提交', '2026-12-30T18:00:00+08:00', 'Asia/Shanghai')
    assert.equal(matchedDate.basis, 'explicit')
  })
})

const owner = 'owner'
const session = 'feishu:dm:1'
const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
const event = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'm1' })
const client = { archiveAccess: 'private' } as unknown as UserSessionConnector

type Seed = { text: string, at: string, dueAt: string | null, progress?: 'rescheduled' }

function followUps(store: Store, seed: Seed, now: number) {
  const scope: ChatScope = { owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: dm,
    aliases: [], sensitivity: 'unknown', session, direct: true, timeZone: 'Asia/Shanghai' }
  const lane: ChatLane = { key: 'lane', scope, client }
  const version = 'v1'
  const key = { scope: lane.key, version }
  store.context.services.readingLane = () => lane
  new SessionPreferences(store.rawDb).apply({ owner, id: session, kind: 'person' } as SessionRecord,
    { level: 'silent_auto' }, Date.parse(seed.at) - 1_000)
  const row: Change = { id: event, kind: 'message.created', stream: dm, author: peer, authorKind: 'human',
    isSelf: false, occurredAt: seed.at, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: seed.text }] }] } }
  store.directory(dm, { ref: dm, kind: 'dm', title: 'DM' }, seed.at)
  store.ingest('feishu-cli', row, dm, true, seed.at, me)
  const work = new ReadingWork(store.rawDb)
  work.put(lane, version, event, '', seed.at, Date.parse(seed.at), true, true, 'direct')
  const judgment: Judgment = { needs_owner: false, worth_knowing: false, commitment: true, urgency: 'normal',
    same_matter: 'none', answered: false, should_speak: false }
  work.accept(key, event, judgment, [], 'judge', 'call', Date.parse(seed.at), null)
  const job: WorkBatch = { ...key, stage: 'deep', lane: 'live', due: 0, priority: 0, ids: [event] }
  work.finishStage(job, 'deep', Date.parse(seed.at), 'call')
  store.chats.save(lane.key, version, { root: event, proofs: [], signal: {
    id: 'sig', anchor: event, item: 'item-1', peer, kind: 'commitment', summary: seed.text, quote: seed.text,
    dueAt: seed.dueAt, at: seed.at, model: 'judge', promptVersion: 'conversation-1',
    ...(seed.progress ? { progress: seed.progress } : {}),
  } })
  return [...dueFollowUps(store, work, owner, now)].map(found => found.action.kind)
}

describe('到期提醒', () => {
  const at = '2026-12-23T09:30:00+08:00'
  const inAnHour = Date.parse(at) + 3_600_000
  const withStore = (run: (store: Store) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'reschedule-followup-'))
    const store = new Store(join(dir, 'state.sqlite'))
    try { run(store) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  }

  it('不因设定时就已过期的到期时间催办', () => {
    withStore(store => assert.deepEqual(
      followUps(store, { text: '周报我今天上午8点发你', at, dueAt: '2026-12-23T00:00:00.000Z' }, inAnHour), []))
  })

  it('到期时间晚于发话时刻才催办', () => {
    withStore(store => assert.deepEqual(
      followUps(store, { text: '周报我今天中午12点发你', at, dueAt: '2026-12-23T04:00:00.000Z' },
        Date.parse('2026-12-23T04:30:00.000Z')), ['reminder']))
  })

  it('“延后到”同样走核对新时间，不走催办', () => {
    withStore(store => assert.deepEqual(
      followUps(store, { text: '周报延后到今晚8点，抱歉', at, dueAt: null, progress: 'rescheduled' },
        Date.parse(at) + 600_000), ['time']))
  })
})
