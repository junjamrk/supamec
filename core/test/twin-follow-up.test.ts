import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { timerDue } from '../bootstrap/timer-due.ts'
import { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { laneKey } from '../derive/chat-lanes.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import type { ChatScope } from '../derive/chat-intake.ts'
import type { Change, Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import { decodeChat } from '../reading/codecs.ts'
import type { DecisionRequest } from '../reading/decision.ts'
import type { ReadingDraft } from '../reading/draft.ts'
import { ReadingWork } from '../reading/work.ts'
import type { SessionRecord } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { Store } from '../storage/store.ts'

const owner = 'owner', version = 'v1', hour = 3_600_000
const ref = (kind: string, id: string) => `ref:feishu/demo/${kind}/${id}` as Ref
const me = ref('participant', 'me'), peer = ref('participant', 'zhang'), dm = ref('conversation', 'dm')
const start = Date.parse('2026-12-20T02:00:00.000Z')

/** The owner spoke last and nobody answered. `agent` stands in for the program that answers prompts. */
async function unanswered(t: TestContext, last: string, agent: { waiting: boolean }) {
  const store = new Store(':memory:'), clock = new VirtualClock(start)
  t.after(() => store.close())
  store.directory(dm, { ref: dm, kind: 'dm', title: '张敏', members: [me, peer] }, new Date(start).toISOString())
  const scope: ChatScope = { owner, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: dm, aliases: [],
    sensitivity: 'normal', session: dm, direct: true, timeZone: 'Asia/Shanghai' }
  const client = { archiveAccess: 'private', me: async () => ({ owner: me, grantVersion: version }), probe: async () => ({ history: 'full' }),
    conversation: async () => ({ ref: dm, kind: 'dm' }),
    confirmMessages: async (_: Ref, rows: Change[]) => new Set(rows.map(row => row.id)) } as unknown as UserSessionConnector
  new SessionPreferences(store.rawDb).apply({ owner, id: dm, kind: 'person' } as SessionRecord, { level: 'auto_undo' }, start - hour)
  const work = new ReadingWork(store.rawDb), key = { scope: laneKey(scope), version }
  const say = (id: string, own: boolean, text: string, at: number) => {
    const row: Change = { id: ref('message', id), kind: 'message.created', conversationKind: 'dm', stream: dm, author: own ? me : peer,
      authorKind: 'human', isSelf: own, occurredAt: new Date(at).toISOString(), content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } }
    store.ingest('feishu-cli', row, dm, true, row.occurredAt, me)
    work.put({ key: key.scope, scope, client }, version, row.id, '', row.occurredAt, at, true, true, 'direct')
    work.accept(key, row.id, { needs_owner: false, worth_knowing: false, commitment: false, urgency: 'normal', same_matter: 'none',
      answered: false, should_speak: false }, [], 'judge', 'call', at, null)
    work.finishStage({ ...key, stage: 'deep', lane: 'live', due: 0, priority: 0, ids: [row.id] }, 'deep', at, 'call')
    return row.id
  }
  say('m1', false, '报价我这边在整理', start)
  const event = say('m2', true, last, start + 60_000)

  const asked: DecisionRequest[] = [], drafts: ReadingDraft[] = []
  store.context.services.readingModels = {
    describe: () => ({ available: true }),
    async decide(request: DecisionRequest) {
      asked.push(request)
      return { status: 'answered', judge: 'agent', call: 'c', usage: {}, answers: decodeChat(request, { items: [{ id: event,
        answers: { tracking: agent.waiting ? 'waiting_reply' : 'none', due: null },
        quotes: { tracking: agent.waiting ? [{ from: event, quote: last }] : [], due: [] } }] }) }
    },
    async extract() {
      return { status: 'answered', judge: 'agent', call: 'c', usage: { model: 'agent' },
        answers: { summary: '跟进报价', quote: last, dueAt: null, replyText: '张敏，报价整理得怎么样了？', replyRisk: 'clear' } }
    },
  } as never
  store.context.services.readingDraft = async draft => { drafts.push(draft); return 'draft-1' }
  const worker = new ChatWorker(store, clock, { scopeFor: (c, o, s) => c === 'feishu-cli' && o === me && s === dm ? scope : undefined },
    { 'feishu-cli': client }, () => true)
  t.after(() => worker.stop())
  worker.start()
  worker.registered('feishu-cli', me, dm, version)
  store.context.services.readingLane = (who, s, v) => worker.readingLane(who, s, v)
  return { store, clock, worker, asked, drafts }
}

it('chases the owner’s own question once it has gone unanswered, and only once', async t => {
  const lab = await unanswered(t, '报价麻烦发我一份', { waiting: true })
  await lab.worker.followUp(owner)
  assert.equal(lab.drafts.length, 0, 'too early')
  await lab.clock.advanceBy(49 * hour)
  await lab.worker.followUp(owner)
  assert.deepEqual(lab.drafts.map(d => [d.replyText, d.followUp?.kind]), [['张敏，报价整理得怎么样了？', 'reminder']])
  await lab.worker.followUp(owner)
  assert.equal(lab.drafts.length, 1)
})

it('does not chase a message that asked for nothing, and does not keep asking the agent about it', async t => {
  const lab = await unanswered(t, '好的，辛苦了', { waiting: false })
  await lab.clock.advanceBy(49 * hour)
  await lab.worker.followUp(owner)
  await lab.worker.followUp(owner)
  assert.deepEqual([lab.drafts.length, lab.asked.length], [0, 1])
})

it('is started by the clock alone: nobody answered, so a timer goes off and the question is asked', async t => {
  const lab = await unanswered(t, '报价麻烦发我一份', { waiting: true })
  const runtime = lab.store.context.services.inboxSourceRuntime = new InboxSourceRuntime({ db: lab.store.rawDb, owner, clock: lab.clock })
  t.after(() => runtime.stop())
  runtime.configure({ onTimerDue: timerDue({ store: lab.store, clock: lab.clock, ownerForKnowledge: owner, config: undefined, refs: { chats: lab.worker } } as never, runtime, () => {}) })
  const tick = async () => {
    await runtime.tick(lab.clock.now().getTime())
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve))
  }
  await tick()
  await lab.clock.advanceBy(47 * hour)
  await tick()
  assert.equal(lab.drafts.length, 0, 'too early')
  await lab.clock.advanceBy(2 * hour)
  await tick()
  assert.deepEqual(lab.drafts.map(d => d.followUp?.kind), ['reminder'])
  await lab.clock.advanceBy(72 * hour)
  await tick()
  assert.equal(lab.drafts.length, 1)
})
