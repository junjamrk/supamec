import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatItem, ChatLine, ChatScope } from '../derive/chat-intake.ts'
import { formatRef, type Change } from '../domain.ts'
import { chatEpisodeId } from '../perception/ingest/disentangler.ts'
import type { UserSessionConnector } from '../ports.ts'
import { DispatchEvidence } from '../reading/evidence.ts'
import { wakePages } from '../reading/twin.ts'
import { changeWatch, listWatches, wakeReason } from '../reading/wake.ts'
import { ReadingWork } from '../reading/work.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner'
const stream = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'group_1' })
const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const at = '2026-12-23T10:15:00+08:00'

function reasons(texts: readonly string[]) {
  const store = new Store(':memory:')
  try {
    return texts.map(text => wakeReason(store, { owner, stream, text, at, now: Date.parse(at),
      timeZone: 'Asia/Shanghai', own: false, direct: false, mentions: [], account: me, replyToOwner: false }))
  } finally { store.close() }
}

describe('群消息唤醒', () => {
  it('闲聊里的到达时间不算期限，交给简报', () => {
    const chatter = ['我十分钟后到', '外卖半小时后到', '两小时后下楼抽烟', '五分钟后楼下集合喝咖啡',
      '15分钟后到楼下，先占座', '今天中午吃啥']
    assert.deepEqual(reasons(chatter), chatter.map(() => 'briefing'))
  })

  it('这个会话里有两小时内到期的事项时立刻送判，到期更晚的按窗口读', () => {
    const now = Date.parse(at)
    for (const [hours, reason] of [[1, 'deadline'], [5, 'open']] as const) {
      const store = new Store(':memory:')
      try {
        new UnifiedMatterLedger(store.rawDb, { nowMs: () => now }).upsertMatter({ owner, title: '交件', primarySessionId: stream,
          dueAtMs: now + hours * 3_600_000, nowMs: now })
        assert.equal(wakeReason(store, { owner, stream, text: '我这边好了', at, now, timeZone: 'Asia/Shanghai', own: false,
          direct: false, mentions: [], account: me, replyToOwner: false }), reason)
      } finally { store.close() }
    }
  })
})

describe('关注词', () => {
  const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
  const withStore = (run: (store: Store) => void) => {
    const store = new Store(':memory:')
    try { run(store) } finally { store.close() }
  }
  const wake = (store: Store, text: string, author = me) => wakeReason(store, { owner, stream, text, at,
    now: Date.parse(at), timeZone: 'Asia/Shanghai', own: false, direct: false, mentions: [], account: me,
    author, replyToOwner: false })

  it('记下名字后，提到它的消息会送判，取消后不再送', () => {
    withStore(store => {
      for (const name of ['报价', '合同', '李伟', '蓝桥']) assert.equal(changeWatch(store.rawDb, owner, 'add', name).ok, true)
      const texts = ['报价出来了，比上周高 10%', '合同对方已经退回来了', '李伟说他明天请假', '蓝桥清单有变']
      assert.deepEqual(texts.map(text => wake(store, text)), ['watch', 'watch', 'watch', 'watch'])
      assert.equal(changeWatch(store.rawDb, owner, 'remove', '蓝桥').ok, true)
      assert.notEqual(wake(store, texts[3]!), 'watch')
      assert.equal(changeWatch(store.rawDb, owner, 'remove', '蓝桥').ok, false)
    })
  })

  it('太短或敏感的名字不保存', () => {
    withStore(store => {
      assert.equal(changeWatch(store.rawDb, owner, 'add', '点').ok, false)
      assert.deepEqual(listWatches(store.rawDb, owner), [])
    })
  })

  it('盯人时，这个人自己发的消息也要送判', () => {
    withStore(store => {
      store.participant({ ref: peer, displayName: '李伟', kind: 'human' }, at)
      changeWatch(store.rawDb, owner, 'add', '李伟')
      assert.equal(wake(store, '明天请假', peer), 'watch')
      assert.equal(wake(store, '明天请假'), 'briefing')
    })
  })
})

describe('唤醒时带进来的卡片', () => {
  const group = stream
  const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
  const other = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
  const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })
  const client = { archiveAccess: 'private' } as unknown as UserSessionConnector
  const base: ChatScope = { owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: group,
    aliases: [], sensitivity: 'normal', session: 'feishu:group:1' }

  it('来自未定级会话的任务标题会提高这次判断的级别', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reading-twin-'))
    const store = new Store(join(dir, 'state.sqlite'))
    try {
      const groupLane: ChatLane = { key: 'lane-group', scope: base, client }
      const dmLane: ChatLane = { key: 'lane-dm', scope: { ...base, stream: dm, session: 'feishu:dm:1',
        sensitivity: 'unknown', direct: true }, client }
      const work = new ReadingWork(store.rawDb)
      store.rawDb.prepare(`INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at)
        VALUES('same',?,'东风',?,?)`).run(owner, Date.parse(at), Date.parse(at))
      const lines: ChatLine[] = []
      for (const [lane, id, text] of [[groupLane, 'g1', '群内同步'], [dmLane, 'd1', '请检查东风项目']] as const) {
        store.directory(lane.scope.stream, { ref: lane.scope.stream, kind: lane.scope.direct ? 'dm' : 'group',
          title: 'C' }, at)
        const row: Change = { id: msg(id), kind: 'message.created', stream: lane.scope.stream, author: other,
          authorKind: 'human', isSelf: false, occurredAt: at,
          content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
        store.ingest('feishu-cli', row, lane.scope.stream, true, at, me)
        work.put(lane, 'v1', row.id, '', at, Date.parse(at), true, !!lane.scope.direct, 'open')
        lines.push({ id: row.id, at, own: false, author: other, mentions: [], text })
        store.rawDb.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,
          audience_scope,start_ts,end_ts,event_refs_json,clean_digest,disentangle_mode,created_at)
          VALUES(?,?,'same','im_subthread',?,'direct',?,?,?,'待核实文字','hard_anchor',?)`)
          .run(chatEpisodeId(owner, { accountId: me, stream: lane.scope.stream, eventId: row.id }), owner,
            lane.scope.stream, Date.parse(at), Date.parse(at), JSON.stringify([row.id]), Date.parse(at))
      }
      const item: ChatItem = { peer: other, anchor: msg('d1'), data: { id: 'card-dm', state: 'pending_me',
        direction: 'owe_other', conclusion: '请检查东风项目', pendingSince: at } as ChatItem['data'] }
      const sources = {
        readingLane: (_who: string, key: string) => key === dmLane.key ? dmLane : groupLane,
        async access(lane: ChatLane) { return { version: 'v1', kind: lane.scope.direct ? 'dm' : 'group' } },
        async projected(lane: ChatLane) { return new Map(lane === dmLane ? [[item.data.id, item]] : []) },
      }
      const evidence = new DispatchEvidence(store, () => true, async () => true, () => {})
      const material = await wakePages(store, sources, groupLane, 'v1', lines[0]!, [], evidence, () => new Date(at))
      assert.deepEqual(material.context.cards?.map(card => card.title), ['请检查东风项目'])
      assert.equal(material.sensitivity, 'unknown')
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})
