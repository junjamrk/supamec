import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import type { ModelPort, UserSessionConnector } from '../ports.ts'

const owner = 'owner'
const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'peer' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })
const version = 'v1'
const start = Date.parse('2026-12-23T02:00:00.000Z')

const scope: ChatScope = { owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: dm,
  aliases: [], sensitivity: 'unknown', session: 'feishu:dm:1', direct: true, timeZone: 'Asia/Shanghai' }

const client: UserSessionConnector = {
  archiveAccess: 'private',
  async me() { return { owner: me, grantVersion: version } },
  async resolve() { return dm },
  async streams() { return { items: [dm], gaps: [] } },
  async conversation() { return { ref: dm, kind: 'dm', title: 'DM 1' } },
  async probe() { return { live: 'none', history: 'range', actions: {} } },
  async status() { return { link: 'online' } },
  async *watch() {},
  async backfill() { return { items: [], gaps: [] } },
  async write() { return { state: 'unsupported' } },
  async reconcile() { return { state: 'unknown' } },
  async revoke() {},
  async confirmMessages(_who: string, rows: readonly Change[]) { return new Set(rows.map(row => row.id)) },
} as unknown as UserSessionConnector

type Labels = Record<string, string | boolean>
type Judge = { questions: string[]; candidates: (string | undefined)[] }

/** 回放结构化答案，并记录产品实际提出的问题和候选事项。 */
function harness(labelsFor: (text: string) => Labels) {
  const judged: Judge[] = []
  const model: ModelPort = {
    model: 'spy',
    async generate(request) {
      const context = JSON.parse(request.context) as {
        items?: { id: string; evidence: string }[]
        questions?: Record<string, unknown>
        evidence?: { text?: string }
      }
      if (context.items && context.questions) {
        const keys = Object.keys(context.questions)
        for (const item of context.items) {
          const line = JSON.parse(item.evidence) as { text: string; A?: string; B?: string }
          judged.push({ questions: keys, candidates: [line.A, line.B] })
        }
        return request.output.parse({ items: context.items.map(item => {
          const line = JSON.parse(item.evidence) as { text: string }
          const labels = labelsFor(line.text)
          return { id: item.id, answers: Object.fromEntries(keys.map(key => [key, labels[key] ?? false])) }
        }) })
      }
      const text = context.evidence?.text ?? ''
      return request.output.parse({ summary: text.slice(0, 40), quote: text, dueAt: null, replyText: null })
    },
  }
  return { judged, model }
}

async function conversation(labelsFor: (text: string) => Labels,
  run: (ctx: { send: (text: string, live?: boolean, own?: boolean,
      before?: (event: Ref, at: number) => void) => Promise<void>
    store: import('../storage/store.ts').Store; judged: Judge[] }) => Promise<void>) {
  const { Store } = await import('../storage/store.ts')
  const dir = mkdtempSync(join(tmpdir(), 'reading-candidates-'))
  const store = new Store(join(dir, 'state.sqlite'))
  const clock = new VirtualClock(start)
  const { judged, model } = harness(labelsFor)
  const worker = new ChatWorker(store, clock,
    { scopeFor: (c, o, s) => c === 'feishu-cli' && o === me && s === dm ? scope : undefined, model },
    { 'feishu-cli': client }, () => true)
  try {
    store.directory(dm, { ref: dm, kind: 'dm', title: 'DM 1' }, new Date(start).toISOString())
    worker.registered('feishu-cli', me, dm, version)
    worker.start()
    let seq = 0
    const send = async (text: string, live = true, own = false, before?: (event: Ref, at: number) => void) => {
      seq += 1
      const at = clock.now().toISOString()
      const row: Change = { id: msg('m' + seq), kind: 'message.created', stream: dm, author: own ? me : peer,
        authorKind: 'human', isSelf: own, occurredAt: at,
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
      before?.(row.id, clock.now().getTime())
      store.ingest('feishu-cli', row, dm, live, at, me)
      worker.received('feishu-cli', me, row, clock.now().getTime(), version)
      worker.consider({ connector: 'feishu-cli', member: me, version, stream: dm, event: row.id, live }, clock.now().getTime())
      await clock.advanceBy(130_000)
    }
    await run({ send, store, judged })
  } finally {
    await worker.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const promise: Labels = { commitment: true, urgency: 'normal', same_matter: 'none', progress: 'unrelated', relation: 'none' }
const done: Labels = { urgency: 'normal', same_matter: 'A', progress: 'done', relation: 'none' }
const request: Labels = { needs_owner: true, urgency: 'normal', same_matter: 'none', progress: 'unrelated', relation: 'none' }

describe('停机后恢复的消息', () => {
  it('能关闭事项，并且提出了办完与否的问题', async () => {
    await conversation(text => text.includes('发你了') ? done : promise, async ({ send, store, judged }) => {
      await send('清单我待会发你')
      const key = { scope: laneKey(scope), version }
      assert.deepEqual(store.chats.signals(key.scope, version).map(row => row.signal.kind), ['commitment'])
      judged.length = 0
      await send('清单发你了', false)
      assert.ok(judged.length, '恢复的消息也要送判')
      assert.ok(judged.every(row => row.questions.includes('progress')), JSON.stringify(judged))
      assert.deepEqual(store.chats.signals(key.scope, version).map(row => row.signal.kind),
        ['commitment', 'resolution'])
    })
  })

  it('恢复的消息不会起草回复', async () => {
    await conversation(text => text.includes('发你了') ? { ...done, should_speak: true } : promise,
      async ({ send, store }) => {
        await send('清单我待会发你')
        await send('清单发你了', false)
        const drafts = store.rawDb.prepare('SELECT draft FROM reading_items WHERE draft IS NOT NULL').all()
        assert.deepEqual(drafts, [])
      })
  })
})

describe('候选的顺序', () => {
  it('两件未了结时仍先给最近的一件，说清楚事由不改变字母', async () => {
    await conversation(text => text.includes('已经发你了') ? { ...done, same_matter: 'B' } : promise,
      async ({ send, store, judged }) => {
        for (const subject of ['合同', '发票']) await send(subject + '我待会发你')
        const key = { scope: laneKey(scope), version }
        assert.equal(store.chats.signals(key.scope, version).length, 2)
        judged.length = 0
        await send('合同已经发你了')
        assert.deepEqual(judged.at(-1)?.candidates.map(title => title?.slice(0, 2)), ['发票', '合同'],
          '甲是最近的一件，乙是较早的那件' + JSON.stringify(judged))
        const closed = store.chats.signals(key.scope, version).filter(row => row.signal.kind === 'resolution')
        assert.equal(closed.length, 1)
        const contract = store.chats.signals(key.scope, version).find(row => row.signal.summary.startsWith('合同我'))
        assert.equal(closed[0]?.signal.item, contract?.signal.item)
      })
  })
})

describe('三件以上未了结', () => {
  it('说清楚事由时，较早的那件也能被认出并关闭', async () => {
    await conversation(text => text.includes('已经发你了') ? { ...done, same_matter: 'B' } : promise, async ({ send, store, judged }) => {
      for (const subject of ['合同', '发票', '行程单']) await send(subject + '我待会发你')
      const key = { scope: laneKey(scope), version }
      assert.equal(store.chats.signals(key.scope, version).length, 3)
      judged.length = 0
      await send('合同已经发你了')
      assert.ok(judged.some(row => row.candidates.some(title => title?.includes('合同'))), JSON.stringify(judged))
      const closed = store.chats.signals(key.scope, version).filter(row => row.signal.kind === 'resolution')
      assert.equal(closed.length, 1)
      const contract = store.chats.signals(key.scope, version).find(row => row.signal.summary.startsWith('合同我'))
      assert.equal(closed[0]?.signal.item, contract?.signal.item)
    })
  })
})

/** 本人在产品里亲手发出、并经来源回读确认的那一条。 */
function ownerSend(store: import('../storage/store.ts').Store, event: Ref, text: string, at: number) {
  const key = 'intent-' + event
  const draft = store.outbound.saveDraftIntent({
    owner, idempotencyKey: key, project: 'session/' + scope.session, draftRevision: 1,
    sourceRef: JSON.stringify(['session', scope.session, 'request-1']),
    target: dm, targetKind: 'dm', op: { kind: 'send', text },
    knowledgeRevisions: [], audience: [peer], grantVersion: version, provenance: [],
    redLines: [], audienceWarnings: [],
    sourceReply: { head: 'head-1' },
  }, at)
  store.outbound.markApproved(owner, key, { draftRevision: draft.draftRevision,
    knowledgeRevisions: draft.knowledgeRevisions, audience: draft.audience, grantVersion: draft.grantVersion }, at)
  store.outbound.markSubmitted(owner, key, at)
  store.outbound.markOutcome(owner, key, { state: 'confirmed', receipt: event,
    evidence: { kind: 'read_back', version: version, reference: event } }, at)
}

describe('本人在产品里发出的回复', () => {
  it('和在聊天软件里打的同一句话一样能关单', async () => {
    await conversation(text => text.includes('发你了') ? done : request, async ({ send, store, judged }) => {
      await send('请把灰鲸清单发给我')
      const key = { scope: laneKey(scope), version }
      assert.deepEqual(store.chats.signals(key.scope, version).map(row => row.signal.kind), ['request'])
      judged.length = 0
      await send('灰鲸清单发你了', true, true, (event, at) => {
        store.echoRegistry.record({ owner, messageId: event, stream: dm, text: '灰鲸清单发你了',
          sourceIntentId: 'intent-' + event, sendChannel: 'session', createdAt: at })
        ownerSend(store, event, '灰鲸清单发你了', at)
      })
      assert.ok(judged.length, '本人自己发出的那条也要判进度')
      assert.deepEqual(store.chats.signals(key.scope, version).map(row => row.signal.kind),
        ['request', 'resolution'])
    })
  })
})
