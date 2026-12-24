import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import type { Change } from '../../domain.ts'
import { formatRef, plainText } from '../../domain.ts'
import type { ChatScope } from '../../derive/chat-intake.ts'
import type { ModelPort } from '../../ports.ts'
import { conversationRequest, embeddedDecision } from '../../reading/conversation.ts'
import { resolveStateDir } from '../../storage/paths.ts'
import { withEvaluationModel } from './usage.ts'
import { migrate } from '../../storage/migrate.ts'
import { MIGRATIONS } from '../../storage/migrations/index.ts'
import { ClueLinker, episodeAnchors, type EpisodeAnchors } from '../../perception/clues/linker.ts'
import type { Anchor } from '../../perception/clues/anchors.ts'
import type { EpisodeRecord } from '../../perception/types.ts'

/**
 * Label-free clue evaluation.
 *   synthetic: generated worlds with ground-truth clues → B-cubed P/R/F1, anchor ablation
 *   replay:    the owner's own event log (--db) → clue statistics and nudge-detected misses
 *   relations: wait, order and conflict judgements by a real model, asked the way Core asks them
 *
 *   npm run core:relation-eval -- --model <provider/model> [--state <dir>]
 *   node core/tools/eval/clue-eval.ts [--seed 7] [--clues 60]
 *   node core/tools/eval/clue-eval.ts --db ~/.supamec/supamec.sqlite --owner <ref>
 */

export interface EvalMessage {
  id: string, stream: string, ts: number, text: string, author: string, isSelf: boolean,
  threadRootId?: string, replyToId?: string, gold?: string,
}

type AnchorKind = 'gh' | 'sha' | 'ticket' | 'msgid' | 'url' | 'thread'

function filterAnchors(a: EpisodeAnchors, drop: ReadonlySet<AnchorKind>): EpisodeAnchors {
  const keep = (x: Anchor) => !drop.has(x.slice(0, x.indexOf(':')) as AnchorKind)
  return { identity: a.identity.filter(keep), blocks: a.blocks.filter(keep), follows: a.follows.filter(keep), threads: a.threads.filter(keep) }
}

/** Runs messages (one episode each, in time order) through the production clue linker. */
export function linkMessages(messages: readonly EvalMessage[], opts: { owner?: string, drop?: ReadonlySet<AnchorKind> } = {}) {
  const owner = opts.owner ?? 'owner'
  const db = new DatabaseSync(':memory:')
  migrate(db, MIGRATIONS)
  const linker = new ClueLinker(db)
  const insert = db.prepare(`INSERT INTO situations(situation_id, owner, title, first_seen_at, last_activity_at) VALUES (?,?,?,?,?)`)
  const assignment = new Map<string, string>()
  for (const m of [...messages].sort((a, b) => a.ts - b.ts)) {
    const anchors = filterAnchors(episodeAnchors([{ text: m.text, threadRootId: m.threadRootId ?? null, replyToEventId: m.replyToId ?? null }]),
      opts.drop ?? new Set())
    const episode: EpisodeRecord = {
      episodeId: `ep:${m.id}`, owner, situationId: null, sourceKind: 'im_subthread', streamId: m.stream,
      audienceScope: `group:${m.stream}`, sensitivity: 'normal', startTs: m.ts, endTs: m.ts, participantIds: [m.author],
      eventRefs: [m.id], ackActors: [], cleanDigest: m.text.slice(0, 200), disentangleMode: 'hard_anchor', anchors,
    }
    const resolved = linker.resolve(episode)
    let situationId = resolved?.situationId
    if (!situationId) {
      situationId = `sit_${m.id}`
      insert.run(situationId, owner, m.text.slice(0, 60), m.ts, m.ts)
    }
    linker.commitEpisode(episode, situationId, resolved?.merge ?? [])
    assignment.set(m.id, situationId)
  }
  const clusters = new Map([...assignment].map(([id, sit]) => [id, linker.index.find(owner, sit)]))
  const clusterOf = (id: string) => clusters.get(id)!
  const relations = db.prepare(`SELECT src_node, dst_node, relation_kind FROM situation_edges WHERE owner=? AND relation_kind IN ('BLOCKS','FOLLOWS')`)
    .all(owner) as Array<{ src_node: string, dst_node: string, relation_kind: string }>
  const hubs = (db.prepare('SELECT anchor, streams FROM clue_anchor_hubs WHERE owner=? ORDER BY streams DESC LIMIT 10').all(owner)) as
    Array<{ anchor: string, streams: number }>
  db.close()
  return { clusterOf, relations, hubs }
}

/** B-cubed precision/recall over messages with a gold clue. */
export function bcubed(messages: readonly EvalMessage[], clusterOf: (id: string) => string) {
  const gold = messages.filter(m => m.gold)
  const byPred = new Map<string, EvalMessage[]>(), byGold = new Map<string, EvalMessage[]>()
  for (const m of gold) {
    const p = clusterOf(m.id)
    byPred.set(p, [...(byPred.get(p) ?? []), m])
    byGold.set(m.gold!, [...(byGold.get(m.gold!) ?? []), m])
  }
  let precision = 0, recall = 0
  for (const m of gold) {
    const pred = byPred.get(clusterOf(m.id))!, truth = byGold.get(m.gold!)!
    const overlap = pred.filter(x => x.gold === m.gold).length
    precision += overlap / pred.length
    recall += overlap / truth.length
  }
  precision /= gold.length || 1
  recall /= gold.length || 1
  return { precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0 }
}

function rng(seed: number) {
  let s = seed >>> 0
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
}

/**
 * A world of clues spread over streams. Messages either cite one of the clue's anchors, continue a
 * native thread, or paraphrase (unlinkable by anchors: the recall ceiling for stage 0). Most clues
 * also get a source artifact declaring several anchors, as a forge PR does. A hub link (the org page)
 * is sprinkled across clues and some clues name another as a blocker.
 */
export function syntheticWorld(seed: number, clueCount: number): { messages: EvalMessage[], blocks: Array<[string, string]> } {
  const r = rng(seed)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
  const streams = Array.from({ length: Math.max(4, Math.round(clueCount / 4)) }, (_, i) => `stream-${i}`)
  const messages: EvalMessage[] = []
  const blocks: Array<[string, string]> = []
  const clueAnchors: string[][] = []
  let n = 0
  for (let c = 0; c < clueCount; c++) {
    const sha = Array.from({ length: 12 }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('').replace(/^\d/u, 'a')
    clueAnchors.push([`https://github.com/acme/app/pull/${100 + c}`, `acme/app#${100 + c}`, `${sha.slice(0, 7)}1`, `OPS-${200 + c}`,
      `https://docs.acme.io/spec/clue-${c}-${sha.slice(0, 6)}`])
  }
  for (let c = 0; c < clueCount; c++) {
    const home = pick(streams)
    const count = 4 + Math.floor(r() * 9)
    let root: EvalMessage | undefined
    for (let i = 0; i < count; i++) {
      const stream = i < count / 2 ? home : pick(streams)
      const roll = r()
      const hub = r() < 0.15 ? ' see https://github.com/acme' : ''
      const base = { id: `m${n++}`, stream, ts: c * 3_600_000 + i * 600_000, author: `u${Math.floor(r() * 9)}`, isSelf: r() < 0.2, gold: `clue-${c}` }
      let message: EvalMessage
      if (roll < 0.55) message = { ...base, text: `about ${pick(clueAnchors[c]!)}${hub}` }
      else if (roll < 0.8 && root && root.stream === stream) message = { ...base, text: `ok, makes sense${hub}`, threadRootId: root.id }
      else message = { ...base, text: `paraphrase of topic ${c}${hub}` }
      if (c > 0 && i === 1 && r() < 0.25) {
        const other = Math.floor(r() * c)
        message = { ...message, text: `${message.text}; blocked by ${clueAnchors[other]![3]}` }
        blocks.push([`clue-${c}`, `clue-${other}`])
      }
      root ??= message
      messages.push(message)
    }
    // Most clues have a source artifact (PR, ticket) that declares several of its anchors at once.
    if (r() < 0.7) {
      messages.push({ id: `m${n++}`, stream: `artifact-${c}`, ts: c * 3_600_000 + 300_000, author: 'forge', isSelf: false,
        gold: `clue-${c}`, text: clueAnchors[c]!.slice(0, 4).join(' ') })
    }
  }
  return { messages, blocks }
}

const NUDGE = /(?:any\s+update|status\s+on|ping\b|进展|怎么样了|有结果了吗|跟进一下|催一下)/iu
const COMMITMENT = /(?:\bi(?:'ll| will)\b|\blet me\b|我来|我会|我去|稍后|明天给|回头(?:给|发))/iu

/** Replays the owner's archived messages; misses are nudges that land on a clue holding an owner commitment. */
export function replayLog(dbPath: string, owner: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const rows = db.prepare(`SELECT data FROM events WHERE kind='message.created' ORDER BY occurred_at`).all() as Array<{ data: string }>
  db.close()
  const messages: EvalMessage[] = []
  for (const row of rows) {
    const change = JSON.parse(row.data) as Change
    if (!change.content) continue
    messages.push({ id: change.id, stream: change.stream, ts: Date.parse(change.occurredAt), text: plainText(change.content),
      author: change.author, isSelf: change.isSelf,
      ...(change.thread ? { threadRootId: change.thread } : {}), ...(change.replyTo ? { replyToId: change.replyTo } : {}) })
  }
  const { clusterOf, relations, hubs } = linkMessages(messages, { owner })
  const clusters = new Map<string, EvalMessage[]>()
  for (const m of messages) clusters.set(clusterOf(m.id), [...(clusters.get(clusterOf(m.id)) ?? []), m])
  const sizes = [...clusters.values()].map(c => c.length).sort((a, b) => b - a)
  let nudged = 0
  for (const members of clusters.values()) {
    const commitment = members.find(m => m.isSelf && COMMITMENT.test(m.text))
    if (commitment && members.some(m => !m.isSelf && m.ts > commitment.ts && NUDGE.test(m.text))) nudged++
  }
  return {
    messages: messages.length,
    clues: clusters.size,
    multiMessageClues: sizes.filter(s => s > 1).length,
    crossStreamClues: [...clusters.values()].filter(c => new Set(c.map(m => m.stream)).size > 1).length,
    largestClues: sizes.slice(0, 10),
    relations: relations.length,
    hubs,
    nudgedCommitments: nudged,
  }
}


type RelationLabel = 'none' | `${'wait' | 'blocks' | 'after' | 'before' | 'conflict'}_A`
type RelationKind = 'wait' | 'order' | 'conflict' | 'none'
const kindOf = (label: string): RelationKind => label.startsWith('wait') || label.startsWith('blocks') ? 'wait'
  : label.startsWith('after') || label.startsWith('before') ? 'order' : label.startsWith('conflict') ? 'conflict' : 'none'

export interface RelationBenchCase {
  id: string
  crossSession: boolean
  candidateTitle: string
  messageText: string
  /** The live answer: this message's task relative to candidate A. */
  expected: RelationLabel
  rationale: string
}

/**
 * Plan-to-Nine C3 declarative evaluation set covering all three causal task line types
 * (`wait`, `order`, `conflict`) plus `none`, including cross-session/cross-app pairs.
 */
export const RELATION_BENCH_CASES: readonly RelationBenchCase[] = [
  {
    id: 'wait-cross-app-contract-payment',
    crossSession: true,
    candidateTitle: '蓝桥合同签署（邮件）',
    messageText: '法务确认蓝桥合同签完盖章后再安排给对方打首付款',
    expected: 'wait_A',
    rationale: 'Payment cannot start until the contract from email is signed.',
  },
  {
    id: 'wait-pr-release',
    crossSession: true,
    candidateTitle: 'Merge acme/web#456 auth hotfix',
    messageText: 'Hold off sending the customer release note until acme/web#456 is merged.',
    expected: 'wait_A',
    rationale: 'Hard dependency gating release note on PR merge.',
  },
  {
    id: 'order-meeting-deck',
    crossSession: true,
    candidateTitle: '周四 Q3 复盘会（日历）',
    messageText: 'Q3 复盘会前一天先把数据页发群里预读，会议改期的话顺延',
    expected: 'before_A',
    rationale: 'Scheduled sequence anchored on meeting date without hard block.',
  },
  {
    id: 'order-design-impl',
    crossSession: false,
    candidateTitle: 'Finalize API schema doc',
    messageText: 'After the API schema review we will kick off the mobile SDK refactor next week.',
    expected: 'after_A',
    rationale: 'Planned sequencing between two milestones.',
  },
  {
    id: 'conflict-double-booked',
    crossSession: true,
    candidateTitle: '周三下午 3 点客户现场拜访（日历）',
    messageText: '老板约周三下午 3 点在公司开季度评审会，必须本人到场',
    expected: 'conflict_A',
    rationale: 'Two mutually exclusive commitments at the same time slot.',
  },
  {
    id: 'conflict-mutually-exclusive-deploy',
    crossSession: true,
    candidateTitle: 'Freeze production deploys during billing migration',
    messageText: 'Can we push the checkout feature flag rollout during tonight’s billing migration window?',
    expected: 'conflict_A',
    rationale: 'Directly contradicts an active freeze constraint.',
  },
  {
    id: 'blocks-access-first',
    crossSession: true,
    candidateTitle: 'Run the load test on staging',
    messageText: 'I still need to hand over the staging credentials. The load test cannot begin before that.',
    expected: 'blocks_A',
    rationale: 'The candidate cannot start until this message’s task is done.',
  },
  {
    id: 'blocks-seal-first',
    crossSession: true,
    candidateTitle: '寄出蓝桥合同原件',
    messageText: '公章今天下午我去盖，没盖之前原件先别寄',
    expected: 'blocks_A',
    rationale: 'Mailing the original is held until this task is done.',
  },
  {
    id: 'order-notes-after-review',
    crossSession: false,
    candidateTitle: '架构评审会',
    messageText: '评审会结束后麻烦把纪要整理一下，周五前给我就行',
    expected: 'after_A',
    rationale: 'Scheduled after the meeting.',
  },
  {
    id: 'conflict-two-versions',
    crossSession: true,
    candidateTitle: '首页改版沿用蓝色主视觉',
    messageText: '首页这次统一换成橙色主视觉，蓝色那版不要再做了',
    expected: 'conflict_A',
    rationale: 'Only one of the two can be carried out.',
  },
  {
    id: 'none-same-project-same-deadline',
    crossSession: true,
    candidateTitle: '周五前提交蓝桥项目周报',
    messageText: '周五前把蓝桥项目的会议室订好',
    expected: 'none',
    rationale: 'A shared project and deadline are not a relation.',
  },
  {
    id: 'none-unrelated-same-team',
    crossSession: true,
    candidateTitle: 'Order standing desks for Shanghai office',
    messageText: 'Can you review the Q4 hiring plan by Friday?',
    expected: 'none',
    rationale: 'Unrelated matters with no causal link.',
  },
  {
    id: 'none-same-matter-update',
    crossSession: true,
    candidateTitle: '蓝桥合同审批单',
    messageText: '蓝桥合同审批单我刚更新了附件版本',
    expected: 'none',
    rationale: 'Same matter update rather than a relation between two separate tasks.',
  },
]

/**
 * Asks a model the questions Core asks while reading a message, built by the same function, once per
 * case, and scores its `relation` answer. The direction counts: waiting on A is not blocking A.
 */
export async function evaluateRelationBench(model: ModelPort) {
  const byKind = Object.fromEntries((['wait', 'order', 'conflict', 'none'] as const).map(kind => [kind, { total: 0, passed: 0 }])) as
    Record<RelationKind, { total: number; passed: number }>
  const missed: { id: string; expected: string; got: string }[] = []
  const person = formatRef({ platform: 'eval', tenant: 'bench', kind: 'participant', nativeId: 'peer' })
  const owner = formatRef({ platform: 'eval', tenant: 'bench', kind: 'participant', nativeId: 'owner' })
  const stream = formatRef({ platform: 'eval', tenant: 'bench', kind: 'conversation', nativeId: 'room' })
  const scope: ChatScope = { owner: 'bench', project: 'bench', connector: 'eval', sessionOwner: owner, stream, aliases: [], sensitivity: 'normal' }
  for (const test of RELATION_BENCH_CASES) {
    const id = formatRef({ platform: 'eval', tenant: 'bench', kind: 'message', nativeId: test.id })
    const request = conversationRequest(scope, 'dm', [{
      line: { id, at: '2026-12-24T02:00:00.000Z', author: person, own: false, mentions: [], text: test.messageText },
      candidates: [test.candidateTitle], responsible: ['other'],
    }])
    const answers = await embeddedDecision(model, request, { source: 'eval', session: 'bench', lane: 'history', sensitivity: 'normal' })
    const relation = answers[id]?.relation
    const got = relation?.type === 'choice' ? relation.choice : 'none'
    const row = byKind[kindOf(test.expected)]
    row.total += 1
    if (got === test.expected) row.passed += 1
    else missed.push({ id: test.id, expected: test.expected, got })
  }
  return { total: RELATION_BENCH_CASES.length, passed: RELATION_BENCH_CASES.length - missed.length, byKind, missed }
}

async function runRelations(model: string | undefined, state: string | undefined) {
  if (!model) throw new Error('Usage: npm run core:relation-eval -- --model <provider/model> [--state <dir>]')
  const result = await withEvaluationModel({ role: 'triage', stateDir: resolveStateDir({ stateDir: state }), model }, evaluateRelationBench)
  console.log(JSON.stringify({ model, ...result }, null, 2))
}

async function runEvaluation() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, owner: { type: 'string', default: 'owner' },
    seed: { type: 'string', default: '7' }, model: { type: 'string' }, state: { type: 'string' }, relations: { type: 'boolean' },
    clues: { type: 'string', default: '60' },
  } })
  if (values.relations) await runRelations(values.model, values.state)
  else if (values.db) {
    console.log(JSON.stringify(replayLog(values.db, values.owner!), null, 2))
  } else {
    const world = syntheticWorld(Number(values.seed), Number(values.clues))
    const full = linkMessages(world.messages)
    const score = bcubed(world.messages, full.clusterOf)
    const ablation = Object.fromEntries((['gh', 'sha', 'ticket', 'url', 'thread'] as const).map(kind => {
      const run = linkMessages(world.messages, { drop: new Set([kind]) })
      return [kind, Number((score.f1 - bcubed(world.messages, run.clusterOf).f1).toFixed(4))]
    }))
    console.log(JSON.stringify({
      messages: world.messages.length,
      ...score,
      hubs: full.hubs,
      f1DropWithout: ablation,
    }, null, 2))
  }
}

if (import.meta.main) await runEvaluation()
