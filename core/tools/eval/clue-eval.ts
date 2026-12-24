import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import type { Change } from '../../domain.ts'
import { plainText } from '../../domain.ts'
import { migrate } from '../../storage/migrate.ts'
import { MIGRATIONS } from '../../storage/migrations/index.ts'
import { ClueLinker, episodeAnchors, type EpisodeAnchors } from '../../perception/clues/linker.ts'
import type { Anchor } from '../../perception/clues/anchors.ts'
import type { EpisodeRecord } from '../../perception/types.ts'

/**
 * Label-free clue evaluation.
 *   synthetic: generated worlds with ground-truth clues → B-cubed P/R/F1, relation precision, anchor ablation
 *   replay:    the owner's own event log (--db) → clue statistics and nudge-detected misses
 *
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

export type RelationKindEval = 'wait' | 'order' | 'conflict' | 'none'

export interface RelationBenchCase {
  id: string
  crossSession: boolean
  candidateTitle: string
  messageText: string
  expected: RelationKindEval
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
    expected: 'wait',
    rationale: 'Payment cannot start until the contract from email is signed.',
  },
  {
    id: 'wait-pr-release',
    crossSession: true,
    candidateTitle: 'Merge acme/web#456 auth hotfix',
    messageText: 'Hold off sending the customer release note until acme/web#456 is merged.',
    expected: 'wait',
    rationale: 'Hard dependency gating release note on PR merge.',
  },
  {
    id: 'order-meeting-deck',
    crossSession: true,
    candidateTitle: '周四 Q3 复盘会（日历）',
    messageText: 'Q3 复盘会前一天先把数据页发群里预读，会议改期的话顺延',
    expected: 'order',
    rationale: 'Scheduled sequence anchored on meeting date without hard block.',
  },
  {
    id: 'order-design-impl',
    crossSession: false,
    candidateTitle: 'Finalize API schema doc',
    messageText: 'After the API schema review we will kick off the mobile SDK refactor next week.',
    expected: 'order',
    rationale: 'Planned sequencing between two milestones.',
  },
  {
    id: 'conflict-double-booked',
    crossSession: true,
    candidateTitle: '周三下午 3 点客户现场拜访（日历）',
    messageText: '老板约周三下午 3 点在公司开季度评审会，必须本人到场',
    expected: 'conflict',
    rationale: 'Two mutually exclusive commitments at the same time slot.',
  },
  {
    id: 'conflict-mutually-exclusive-deploy',
    crossSession: true,
    candidateTitle: 'Freeze production deploys during billing migration',
    messageText: 'Can we push the checkout feature flag rollout during tonight’s billing migration window?',
    expected: 'conflict',
    rationale: 'Directly contradicts an active freeze constraint.',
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

export interface RelationBenchResult {
  total: number
  passed: number
  byKind: Record<RelationKindEval, { total: number; passed: number }>
  multiAnchorBridged: boolean
}

/**
 * Evaluates a supplied relation rubric classifier against `RELATION_BENCH_CASES`
 * and verifies C2 multi-anchor bridging (`Fixed PROJ-123 in acme/web#456`).
 */
export async function evaluateRelationBench(
  classify: (testCase: RelationBenchCase) => Promise<RelationKindEval> | RelationKindEval,
): Promise<RelationBenchResult> {
  const byKind: Record<RelationKindEval, { total: number; passed: number }> = {
    wait: { total: 0, passed: 0 },
    order: { total: 0, passed: 0 },
    conflict: { total: 0, passed: 0 },
    none: { total: 0, passed: 0 },
  }
  let passed = 0
  for (const tc of RELATION_BENCH_CASES) {
    byKind[tc.expected].total += 1
    const got = await classify(tc)
    if (got === tc.expected) {
      passed += 1
      byKind[tc.expected].passed += 1
    }
  }
  const bridgeCheck = linkMessages([
    { id: 'b1', stream: 'jira', ts: 1000, text: 'Tracking PROJ-123 rollout', author: 'u1', isSelf: false, gold: 'g1' },
    { id: 'b2', stream: 'github', ts: 2000, text: 'Opened acme/web#456', author: 'u2', isSelf: false, gold: 'g1' },
    { id: 'b3', stream: 'slack', ts: 3000, text: 'Fixed PROJ-123 in acme/web#456', author: 'u1', isSelf: true, gold: 'g1' },
  ])
  const multiAnchorBridged =
    bridgeCheck.clusterOf('b1') === bridgeCheck.clusterOf('b2') &&
    bridgeCheck.clusterOf('b2') === bridgeCheck.clusterOf('b3')
  return { total: RELATION_BENCH_CASES.length, passed, byKind, multiAnchorBridged }
}

function runEvaluation() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, owner: { type: 'string', default: 'owner' },
    seed: { type: 'string', default: '7' }, clues: { type: 'string', default: '60' },
  } })
  if (values.db) {
    console.log(JSON.stringify(replayLog(values.db, values.owner!), null, 2))
  } else {
    const world = syntheticWorld(Number(values.seed), Number(values.clues))
    const full = linkMessages(world.messages)
    const score = bcubed(world.messages, full.clusterOf)
    const clueOfSituation = new Map<string, string>()
    for (const m of world.messages) clueOfSituation.set(full.clusterOf(m.id), m.gold!)
    const truePairs = new Set(world.blocks.map(([a, b]) => `${a}>${b}`))
    const predicted = full.relations.filter(rel => rel.relation_kind === 'BLOCKS')
      .map(rel => `${clueOfSituation.get(rel.src_node.slice(4))}>${clueOfSituation.get(rel.dst_node.slice(4))}`)
    // Blocker #4 fix: never claim precision=1 when 0 edges were predicted; report null transparently.
    const relationPrecision = predicted.length ? predicted.filter(p => truePairs.has(p)).length / predicted.length : null
    const ablation = Object.fromEntries((['gh', 'sha', 'ticket', 'url', 'thread'] as const).map(kind => {
      const run = linkMessages(world.messages, { drop: new Set([kind]) })
      return [kind, Number((score.f1 - bcubed(world.messages, run.clusterOf).f1).toFixed(4))]
    }))
    const bridgeRun = linkMessages([
      { id: 'b1', stream: 'jira', ts: 1000, text: 'Tracking PROJ-123 rollout', author: 'u1', isSelf: false, gold: 'g1' },
      { id: 'b2', stream: 'github', ts: 2000, text: 'Opened acme/web#456', author: 'u2', isSelf: false, gold: 'g1' },
      { id: 'b3', stream: 'slack', ts: 3000, text: 'Fixed PROJ-123 in acme/web#456', author: 'u1', isSelf: true, gold: 'g1' },
    ])
    const multiAnchorBridged =
      bridgeRun.clusterOf('b1') === bridgeRun.clusterOf('b2') &&
      bridgeRun.clusterOf('b2') === bridgeRun.clusterOf('b3')
    console.log(JSON.stringify({
      messages: world.messages.length,
      ...score,
      relationPrecision,
      multiAnchorBridged,
      relationBench: {
        evaluated: false,
        totalCases: RELATION_BENCH_CASES.length,
        note: 'Invoke evaluateRelationBench(modelClassifier) with a real rubric classifier to score wait/order/conflict.',
      },
      hubs: full.hubs,
      f1DropWithout: ablation,
    }, null, 2))
  }
}

if (import.meta.main) runEvaluation()
