import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import type { Change } from '../domain.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { Answer, Answers, DecisionRequest } from '../reading/decision.ts'
import { AsyncEventQueue } from '../runtime/adapter.ts'
import type { ReadingModels } from '../reading/models.ts'
import type { Extraction, ReadingContext } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'
import { upsertPresenceCurrent } from '../storage/retention.ts'
import { loopbackClient } from './loopback.ts'
import { readingSource } from './reading-source-fixture.ts'

export interface ReaderCall { purpose: string, instruction: string, evidence: string, output: Extraction<unknown>['output'] }

/** A direct conversation with "Peer", and a group they share, whose messages the test sends one by one. */
function directConversation(clock: VirtualClock) {
  const source = readingSource('', 'dm')
  const group = source.room.replace(/oc_chat_1$/u, 'oc_group_1') as Change['stream']
  const sent: Change[] = []
  const live = new AsyncEventQueue<Change>()
  const connector = source.adapter.connect(undefined as never) as unknown as Record<string, unknown>
  Object.assign(connector, {
    deliveryMode: 'push', 
    watch: (_cursor: unknown, signal?: AbortSignal) => { signal?.addEventListener('abort', () => live.close()); return live },
    historyHead: async () => sent.length,
    backfill: async (stream?: string) => ({ items: sent.filter(row => !stream || row.stream === stream), gaps: [] }),
    streams: async () => ({ items: [...new Set([source.room, ...sent.map(row => row.stream)])], gaps: [] }),
    conversation: async (ref: string) => ({ ref, kind: ref === group ? 'group' : 'dm', title: ref === group ? 'Test group' : 'Test conversation', members: [source.me, source.peer] }),
  })
  source.adapter.connect = () => connector as never
  /** `room: 'group'` sends to the group they share. Anything else given replaces that part of the message. */
  const say = (from: 'peer' | 'owner', text: string, { room = 'dm', ...extra }: Partial<Change> & { room?: 'dm' | 'group' } = {}) => {
    const stream = room === 'group' ? group : source.room
    const n = sent.length + 1
    const id = source.msgRef.replace(/om_1$/u, `om_${n}`) as Change['id']
    const change: Change = {
      id, kind: 'message.created', stream, author: from === 'peer' ? source.peer : source.me, authorKind: 'human',
      isSelf: from === 'owner', occurredAt: clock.now().toISOString(), cursor: JSON.stringify([stream, n, id]),
      // In a group, a message that asks the owner names them.
      content: { blocks: [{ type: 'text', spans: [...(room === 'group' ? [{ type: 'mention' as const, ref: source.me, label: '@Owner' }] : []), { type: 'text', text }] }] }, ...extra,
    }
    sent.push(change)
    live.push(change)
    return id
  }
  return { ...source, say }
}

/** The judge's answers for a chat message: a question needs a reply, everything else is worth knowing. */
function judge(request: DecisionRequest): Answers {
  const bool = (value: boolean): Answer => ({ type: 'boolean', value, probabilityTrue: null })
  const choice = (value: string): Answer => ({ type: 'choice', choice: value, probabilities: null })
  return Object.fromEntries(request.items.map(({ id, evidence }) => {
    const asks = String((JSON.parse(evidence) as { text?: string }).text).endsWith('?')
    return [id, {
      needs_owner: bool(asks), should_speak: bool(asks), worth_knowing: bool(!asks), commitment: bool(false), answered: bool(false),
      urgency: choice('normal'), same_matter: choice('none'),
    }]
  }))
}

/**
 * Core booted from `createSuperAgentDaemon` with default settings and an agent Chief (no model key).
 * Only the reader's answers are scripted; that is where the owner's own agent would run.
 */
export async function bootBrain(t: TestContext, answer: (call: ReaderCall) => unknown) {
  const stateDir = mkdtempSync(join(tmpdir(), 'supamec-brain-'))
  const calls: ReaderCall[] = []
  const clock = new VirtualClock('2026-12-24T09:00:00.000Z')
  const conversation = directConversation(clock)
  const daemon = createSuperAgentDaemon({
    config: { stateDir, apiPort: 0, observeOnly: false }, sourceAdapters: [conversation.adapter], clock,
  })
  const url = await daemon.start()
  t.after(async () => {
    await daemon.stop()
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const request = await loopbackClient(t)
  const harness = daemon.harness()!
  const store = (daemon.dreamEngine() as unknown as { store: Store }).store
  const { owner } = daemon.config
  const choice = { kind: 'program', id: 'claude-code', model: '' } as const
  const reader = {
    describe: () => ({ choice, local: false, judge: 'scripted', format: 'cli', available: true }),
    pool: () => ({ sourceKind: 'subscription', program: 'claude-code' }),
    quality: { feedback() {} },
    async close() {},
    async decide(request: DecisionRequest) {
      return { status: 'answered', judge: 'scripted', answers: judge(request), call: 'call', usage: { model: 'scripted', input: 1, output: 1, cached: 0 } }
    },
    decisionCount: (request: DecisionRequest) => request.items.length,
    digestCount: (count: number) => count,
    async extract(task: Extraction<unknown>, ctx: ReadingContext) {
      if (ctx.stillAllowed?.() === false) return { status: 'unavailable', reason: 'permission' }
      const call = { purpose: task.purpose, instruction: task.instruction, evidence: JSON.stringify(task.evidence), output: task.output }
      calls.push(call)
      const answers = task.output.parse(await answer(call))
      return { status: 'answered', judge: 'scripted', answers, call: 'call', usage: { model: 'scripted', input: 1, output: 1, cached: 0 } }
    },
  } as unknown as ReadingModels
  const spec = harness.store.getAgentSpec(chiefSpecId(owner))!
  harness.store.upsertAgentSpec({ ...spec, runtimeId: 'acp:claude-code', model: '' })
  const api = async (path: string, init: { method?: string, body?: unknown } = {}) => {
    const response = await request(`${url}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const body = await response.json() as Record<string, any>
    if (!response.ok) throw Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
    return body
  }
  /** Makes the reader available, as finishing sign-in to an agent program does. */
  const connectReader = () => { store.context.services.readingModels = reader }
  /** Presses Run on the built-in upkeep job while the Mac is in use. */
  const runNightly = async () => {
    upsertPresenceCurrent(store.rawDb, { owner, idleSeconds: 0, charging: true, updatedAt: clock.now().getTime() })
    const routine = daemon.routineScheduler()!.listRoutines(owner).find(row => row.match?.builtin === 'dream')!
    const run = await api(`/api/routines/${routine.routineId}/run`, { body: {} })
    const failed = daemon.routineScheduler()!.listRuns(owner, routine.routineId)[0]
    if (failed?.state !== 'completed' && failed?.state !== 'idle') throw Error(JSON.stringify(failed))
    return run
  }
  const connectConversation = () => api(`/api/sources/${conversation.adapter.id}/install`, { body: {} })
  /** Lets background work run, moving the clock a second at a time. */
  const eventually = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 400; i += 1) {
      if (check()) return
      await clock.advanceBy(1_000)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw Error(`timed out waiting for ${what}`)
  }
  return { url, request, eventually, clock, conversation, connectConversation, runNightly, daemon, store, owner, harness, calls, api, reader, connectReader, stateDir }
}
