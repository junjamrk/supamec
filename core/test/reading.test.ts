import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { parseGroundedDeadline } from '../derive/chat-intake-deadline.ts'
import type { ChatItem, ChatLine, ChatScope } from '../derive/chat-intake.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { chatEpisodeId } from '../perception/episode-ids.ts'
import type { ModelPort, UserSessionConnector } from '../ports.ts'
import { DispatchEvidence } from '../reading/evidence.ts'
import { dueFollowUps } from '../reading/follow-up.ts'
import { progressAction } from '../reading/progress.ts'
import { wakePages } from '../reading/twin.ts'
import { changeWatch, wakeReason } from '../reading/wake.ts'
import { ReadingWork, retryableWaits, type WorkBatch } from '../reading/work.ts'
import type { SessionRecord } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner', version = 'v1'
const start = Date.parse('2026-12-23T02:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind, nativeId })
const dm = ref('conversation', 'dm_1'), group = ref('conversation', 'group_1')
const me = ref('participant', 'me'), peer = ref('participant', 'peer')

const client = {
  archiveAccess: 'private',
  async me() { return { owner: me, grantVersion: version } },
  async resolve() { return dm },
  async conversation() { return { ref: dm, kind: 'dm', title: 'C' } },
  async probe() { return { live: 'none', history: 'range', actions: {} } },
  async status() { return { link: 'online' } },
  async confirmMessages(_who: string, rows: readonly Change[]) { return new Set(rows.map(row => row.id)) },
} as unknown as UserSessionConnector
const scopeOf = (stream: Ref, extra: Partial<ChatScope> = {}): ChatScope => ({
  owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream, aliases: [], sensitivity: 'unknown',
  session: stream === dm ? 'feishu:dm:1' : 'feishu:group:1', direct: stream === dm, timeZone: 'Asia/Shanghai', ...extra,
})

function opened(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  for (const [stream, kind] of [[dm, 'dm'], [group, 'group']] as const) store.directory(stream, { ref: stream, kind, title: 'C' }, iso(start))
  return store
}
function message(id: string, stream: Ref, text: string, at: number, author = peer): Change {
  return { id: ref('message', id), kind: 'message.created', stream, author, authorKind: 'human', isSelf: author === me, occurredAt: iso(at),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
}
const storeMessage = (store: Store, row: Change, live = true) => store.ingest('feishu-cli', row, row.stream, live, row.occurredAt, me)

function worker(t: TestContext, store: Store, clock: VirtualClock, model?: ModelPort) {
  const scope = scopeOf(dm)
  const created = new ChatWorker(store, clock, { scopeFor: (_c, _o, stream) => stream === dm ? scope : undefined, ...(model && { model }) }, { 'feishu-cli': client }, () => true)
  t.after(() => created.stop())
  return created
}

describe('messages that arrive late, after Core was off', () => {
  type Labels = Record<string, string | boolean>
  const promised: Labels = { commitment: true, urgency: 'normal', same_matter: 'none', progress: 'unrelated', relation: 'none' }
  const sent: Labels = { urgency: 'normal', same_matter: 'A', progress: 'done', relation: 'none' }

  /** A direct conversation read by an agent that gives the answers in `labels`. */
  function conversation(t: TestContext, labels: (text: string) => Labels) {
    const store = opened(t), clock = new VirtualClock(start)
    const offered: (string | undefined)[][] = []
    const reader = worker(t, store, clock, {
      model: 'scripted',
      async generate(request) {
        const context = JSON.parse(request.context) as { items?: { id: string; evidence: string }[]; questions?: object; evidence?: { text?: string } }
        if (!context.items || !context.questions) {
          const text = context.evidence?.text ?? ''
          return request.output.parse({ summary: text, quote: text, dueAt: null, replyText: null })
        }
        return request.output.parse({ items: context.items.map(({ id, evidence }) => {
          const line = JSON.parse(evidence) as { text: string; A?: string; B?: string }
          offered.push([line.A, line.B])
          return { id, answers: Object.fromEntries(Object.keys(context.questions!).map(key => [key, labels(line.text)[key] ?? false])) }
        }) })
      },
    })
    reader.registered('feishu-cli', me, dm, version)
    reader.start()
    let count = 0
    return {
      offered,
      signals: () => store.chats.signals(laneKey(scopeOf(dm)), version).map(row => row.signal),
      async say(text: string, live = true) {
        const now = clock.now().getTime(), row = message('m' + ++count, dm, text, now)
        storeMessage(store, row, live)
        reader.received('feishu-cli', me, row, now, version)
        reader.consider({ connector: 'feishu-cli', member: me, version, stream: dm, event: row.id, live }, now)
        await clock.advanceBy(130_000)
      },
    }
  }

  it('close the matter they finish', async t => {
    const { say, signals } = conversation(t, text => text.includes('发你了') ? sent : promised)
    await say('清单我待会发你')
    assert.deepEqual(signals().map(row => row.kind), ['commitment'])
    await say('清单发你了', false)
    assert.deepEqual(signals().map(row => row.kind), ['commitment', 'resolution'])
  })

  it('an older matter is still recognised when newer ones are open', async t => {
    const { say, signals, offered } = conversation(t, text => text.includes('已经发你了') ? { ...sent, same_matter: 'B' } : promised)
    for (const subject of ['合同', '发票', '行程单']) await say(subject + '我待会发你')
    offered.length = 0
    await say('合同已经发你了')
    assert.ok(offered.some(titles => titles.some(title => title?.includes('合同'))), JSON.stringify(offered))
    const contract = signals().find(row => row.summary.startsWith('合同我'))
    assert.deepEqual(signals().filter(row => row.kind === 'resolution').map(row => row.item), [contract?.item])
  })
})

it('a matter closes only on words the responsible person really wrote in that message', () => {
  const item = (id: string, conclusion: string, anchor: Ref) => ({ anchor, peer, urgency: 'normal',
    data: { id, state: 'waiting_other', direction: 'owed_by_other', conclusion, pendingSince: iso(start - 60_000) } }) as unknown as ChatItem
  const contract = item('contract', '蓝桥合同', ref('message', 'm1')), report = item('report', '周报数据', ref('message', 'm3'))
  const close = ({ author = peer, text = '蓝桥合同签完发你了', quote = '签完发你了', from = ref('message', 'm2'), open = [contract] }: {
    author?: Ref; text?: string; quote?: string; from?: Ref; open?: ChatItem[]
  }) => {
    const line: ChatLine = { id: ref('message', 'm2'), authorKind: 'human', own: false, text, author, at: iso(start), mentions: [] }
    return progressAction(line, { type: 'choice', choice: 'done', probabilities: null, ...(quote && { citations: [{ itemId: from, quote }] }) },
      { item: 'contract', event: contract.anchor, scope: 'lane', version }, open)?.refersTo
  }
  assert.equal(close({}), 'contract')
  assert.equal(close({ quote: '' }), undefined, 'no quote')
  assert.equal(close({ quote: '原文里没有的话' }), undefined, 'invented quote')
  assert.equal(close({ from: contract.anchor }), undefined, 'quoted from another message')
  assert.equal(close({ author: ref('participant', 'other') }), undefined, 'someone else said it')
  assert.equal(close({ text: '发你了', quote: '发你了', open: [contract, report] }), undefined, 'it could be either')
})

describe('reading that failed', () => {
  /** Three group messages waiting for the next briefing. */
  function waiting(t: TestContext) {
    const store = opened(t), work = new ReadingWork(store.rawDb)
    const lane: ChatLane = { key: 'lane', scope: scopeOf(group), client }
    const ids = [0, 1, 2].map(i => {
      const at = start + i * 1_000, row = message('m' + i, group, '请整理蓝桥说明书', at)
      storeMessage(store, row)
      work.put(lane, version, row.id, '', row.occurredAt, at, true, false, 'briefing', start + 60_000)
      return row.id
    })
    return { store, ids, wait: (job: WorkBatch, reason: Parameters<ReadingWork['wait']>[1]) => work.wait(job, reason),
      next: (minutes: number) => work.briefing({ scope: lane.key, version }, start + minutes * 60_000),
      // What a restart and a reconnected source both do.
      restart: () => work.wake(owner, retryableWaits) }
  }

  it('is tried again for the same messages, whatever went wrong', t => {
    for (const reason of ['provider_error', 'deadline', 'invalid_response'] as const) {
      const { ids, next, wait } = waiting(t)
      const first = next(2)!
      assert.deepEqual(first.ids, ids)
      wait(first, reason)
      assert.deepEqual(next(120)?.ids, ids, reason)
    }
  })

  it('is given up after four tries, across restarts, and the briefing says so once', t => {
    const { store, ids, next, wait, restart } = waiting(t)
    for (let round = 0; round < 4; round++) {
      const job = next(2 + round)
      assert.ok(job?.ids.includes(ids[0]!), 'try ' + (round + 1))
      wait(job!, 'provider_error')
      restart()
    }
    for (const minutes of [10, 20]) {
      assert.ok(!next(minutes)?.ids.includes(ids[0]!))
      restart()
    }
    assert.deepEqual(store.rawDb.prepare("SELECT event FROM reading_findings WHERE kind='unread'").all().map(row => row.event), [ids[0]])
  })

  it('leaves a direct message to be judged again after a restart', t => {
    const store = opened(t), clock = new VirtualClock(start), work = new ReadingWork(store.rawDb)
    const scope = scopeOf(dm), key = { scope: laneKey(scope), version }
    const row = message('d1', dm, '今天能把报告发我吗？', start)
    storeMessage(store, row)
    work.put({ key: key.scope, scope, client }, version, row.id, '', row.occurredAt, start, true, true, 'direct')
    const boot = () => {
      const reader = worker(t, store, clock)
      reader.start()
      reader.registered('feishu-cli', me, dm, version)
    }
    const waitingToBeJudged = () => work.next(key, { idleMs: 4_000, size: 40 }, start + 60_000).some(job => job.stage === 'judge' && job.ids.includes(row.id))
    boot()
    assert.equal(waitingToBeJudged(), true)
    work.wait({ ...key, stage: 'judge', lane: 'live', due: start, priority: 0, ids: [row.id] }, 'provider_error')
    assert.equal(waitingToBeJudged(), false)
    boot()
    assert.equal(waitingToBeJudged(), true)
  })
})

it('a name the owner asked to watch wakes the reader, in the text or as the sender, until they take it back', t => {
  const store = opened(t)
  store.participant({ ref: peer, displayName: '李伟', kind: 'human' }, iso(start))
  const wake = (text: string, author = ref('participant', 'other')) => wakeReason(store, { owner, stream: group, text, at: iso(start), now: start,
    own: false, direct: false, mentions: [], account: me, author, replyToOwner: false })
  assert.deepEqual([wake('蓝桥清单有变'), wake('明天请假', peer)], ['briefing', 'briefing'])
  changeWatch(store.rawDb, owner, 'add', '蓝桥')
  changeWatch(store.rawDb, owner, 'add', '李伟')
  assert.deepEqual([wake('蓝桥清单有变'), wake('明天请假', peer), wake('明天请假')], ['watch', 'watch', 'briefing'])
  changeWatch(store.rawDb, owner, 'remove', '蓝桥')
  assert.equal(wake('蓝桥清单有变'), 'briefing')
})

it('material from a conversation nobody has classified makes the whole question as private as that conversation', async t => {
  const store = opened(t), work = new ReadingWork(store.rawDb)
  const groupLane: ChatLane = { key: 'lane-group', scope: scopeOf(group, { sensitivity: 'normal' }), client }
  const dmLane: ChatLane = { key: 'lane-dm', scope: scopeOf(dm), client }
  const lines: ChatLine[] = []
  store.rawDb.prepare("INSERT INTO situations(situation_id,owner,title,first_seen_at,last_activity_at) VALUES('same',?,'东风',?,?)").run(owner, start, start)
  for (const [lane, id, text] of [[groupLane, 'g1', '群内同步'], [dmLane, 'd1', '请检查东风项目']] as const) {
    const { stream } = lane.scope, row = message(id, stream, text, start)
    storeMessage(store, row)
    work.put(lane, version, row.id, '', row.occurredAt, start, true, stream === dm, 'open')
    lines.push({ id: row.id, at: row.occurredAt, own: false, author: peer, mentions: [], text })
    store.rawDb.prepare(`INSERT INTO situation_episodes(episode_id,owner,situation_id,source_kind,stream_id,audience_scope,start_ts,end_ts,
      event_refs_json,clean_digest,disentangle_mode,created_at) VALUES(?,?,'same','im_subthread',?,'direct',?,?,?,'x','hard_anchor',?)`)
      .run(chatEpisodeId(owner, { accountId: me, stream, eventId: row.id }), owner, stream, start, start, JSON.stringify([row.id]), start)
  }
  const card = { peer, anchor: ref('message', 'd1'), data: { id: 'card', state: 'pending_me', direction: 'owe_other', conclusion: '请检查东风项目', pendingSince: iso(start) } } as ChatItem
  const ask = (cards: ChatItem[]) => wakePages(store, {
    readingLane: (_who: string, key: string) => key === dmLane.key ? dmLane : groupLane,
    async access(lane: ChatLane) { return { version, kind: lane === dmLane ? 'dm' : 'group' } },
    async projected(lane: ChatLane) { return new Map(lane === dmLane ? cards.map(item => [item.data.id, item]) : []) },
  }, groupLane, version, lines[0]!, [], new DispatchEvidence(store, () => true, async () => true, () => {}), () => new Date(start))
  const withCard = await ask([card])
  assert.deepEqual(withCard.context.cards?.map(item => item.title), ['请检查东风项目'])
  assert.equal(withCard.sensitivity, 'unknown')
})

describe('times said in a conversation', () => {
  const at = '2026-12-23T09:30:00+08:00'

  it('a deadline is never earlier than the message that sets it', () => {
    const due = (proposed: string) => parseGroundedDeadline(at, '改到今晚8点', proposed, 'Asia/Shanghai', true).dueAt
    assert.equal(due('2026-12-23T12:00:00.000Z'), '2026-12-23T12:00:00.000Z')
    assert.equal(due('2026-12-23T01:00:00.000Z'), null)
  })

  it('a promise is chased when its time has passed, but not when that time was already past as it was made', t => {
    const chased = (dueAt: string, now: string) => {
      const store = opened(t), work = new ReadingWork(store.rawDb), said = Date.parse(at)
      const scope = scopeOf(dm), lane: ChatLane = { key: 'lane', scope, client }, key = { scope: lane.key, version }
      store.context.services.readingLane = () => lane
      new SessionPreferences(store.rawDb).apply({ owner, id: scope.session, kind: 'person' } as SessionRecord, { level: 'silent_auto' }, said - 1_000)
      const row = message('m1', dm, '周报我发你', said)
      storeMessage(store, row)
      work.put(lane, version, row.id, '', row.occurredAt, said, true, true, 'direct')
      work.accept(key, row.id, { needs_owner: false, worth_knowing: false, commitment: true, urgency: 'normal', same_matter: 'none', answered: false, should_speak: false }, [], 'judge', 'call', said, null)
      work.finishStage({ ...key, stage: 'deep', lane: 'live', due: 0, priority: 0, ids: [row.id] }, 'deep', said, 'call')
      store.chats.save(lane.key, version, { root: row.id, proofs: [], signal: { id: 'sig', anchor: row.id, item: 'item', peer, kind: 'commitment',
        summary: '周报', quote: '周报', dueAt, at: row.occurredAt, model: 'judge', promptVersion: 'conversation-1' } })
      return [...dueFollowUps(store, work, owner, Date.parse(now))].map(found => found.action.kind)
    }
    assert.deepEqual(chased('2026-12-23T04:00:00.000Z', '2026-12-23T04:30:00.000Z'), ['reminder'])
    assert.deepEqual(chased('2026-12-23T00:00:00.000Z', '2026-12-23T02:30:00.000Z'), [])
  })
})
