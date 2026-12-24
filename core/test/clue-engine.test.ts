import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { anchorsFromRefs, extractAnchors, isStaticHub, normalizeUrl } from '../perception/clues/anchors.ts'
import { consolidateClues } from '../perception/clues/consolidation.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { ClueView } from '../perception/clues/view.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { ClueLinker, episodeAnchors } from '../perception/clues/linker.ts'
import type { EpisodeRecord } from '../perception/types.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { bcubed, evaluateRelationBench, linkMessages, RELATION_BENCH_CASES, syntheticWorld } from '../tools/eval/clue-eval.ts'

function db() {
  const d = new DatabaseSync(':memory:')
  migrate(d, MIGRATIONS)
  return d
}

function episode(id: string, text: string, stream = 's1', ts = 1_000, extra: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    episodeId: id, owner: 'me', situationId: null, sourceKind: 'im_subthread', streamId: stream, audienceScope: `group:${stream}`,
    sensitivity: 'normal', startTs: ts, endTs: ts, participantIds: ['u1'], eventRefs: [`ev-${id}`], ackActors: [], cleanDigest: text,
    disentangleMode: 'hard_anchor', anchors: episodeAnchors([{ text, threadRootId: null, replyToEventId: null }]), ...extra,
  }
}

function situation(d: DatabaseSync, id: string, ts: number) {
  d.prepare('INSERT INTO situations(situation_id, owner, title, first_seen_at, last_activity_at) VALUES (?,?,?,?,?)').run(id, 'me', id, ts, ts)
}

it('lists only the open loops of this owner and clue, with the same state as the ledger', () => {
  const d = db()
  try {
    situation(d, 'sitA', 1_000)
    const loops = new UnifiedLoopLedger(d).situations
    const view = new ClueView(d, new ClueIndex(d), loops)
    const insert = (key: string, owner: string, situationId: string, state: 'waiting_other' | 'done') => loops.upsertLoop({
      owner, situationId, dedupeKey: key, state, streamId: 's1', audienceScope: 'group:s1',
      direction: 'waiting_on', title: key, sourceQuote: 'private', sourceRef: key, timestampMs: 1_100,
    })
    const { loopId } = insert('report', 'me', 'sitA', 'waiting_other')
    insert('closed', 'me', 'sitA', 'done')
    insert('other', 'me', 'sitB', 'waiting_other')
    insert('foreign', 'peer', 'sitA', 'waiting_other')
    const expected = [{ loopId, title: 'report', state: 'waiting_other', direction: 'waiting_on' }]
    assert.deepEqual(view.list('me')[0]?.openLoops, expected)
    assert.deepEqual(view.detail('me', 'sitA')?.openLoops, expected)
    assert.equal(view.detail('peer', 'sitA'), null)
  } finally { d.close() }
})

describe('hard anchors', () => {
  it('extracts issues, PRs, commits, tickets and message ids and normalizes links', () => {
    const found = extractAnchors('See https://github.com/Acme/App/pull/42?utm_source=x, acme/app#42, fix in 3f9a2c1d and OPS-17. <abc123@mail.acme.io>')
    assert.deepEqual(new Set(found), new Set(['gh:acme/app#42', 'sha:3f9a2c1', 'ticket:OPS-17', 'msgid:abc123@mail.acme.io']))
    assert.equal(normalizeUrl('https://www.docs.acme.io/spec/a/?b=2&a=1&utm_medium=m'), 'url:docs.acme.io/spec/a?a=1&b=2')
  })

  it('ignores standards that look like tickets and hex words without digits', () => {
    assert.deepEqual(extractAnchors('UTF-8 and ISO-8601 and deadbeefcafe'), [])
  })

  it('treats org and home pages as hubs but not deep links', () => {
    assert.equal(isStaticHub('url:github.com/acme'), true)
    assert.equal(isStaticHub('url:docs.acme.io'), true)
    assert.equal(isStaticHub('url:docs.acme.io/spec/clue-7-abc'), false)
  })

  it('maps declared refs, including thread roots, to anchors', () => {
    assert.deepEqual(new Set(anchorsFromRefs(['ref:github/github.com/message/acme%2Fapp%2342%2Fopened', 'ABCDEF1234'])),
      new Set(['thread:ref:github/github.com/message/acme%2Fapp%2342%2Fopened', 'sha:abcdef1']))
  })

  it('separates blockers and predecessors from identity anchors', () => {
    const sentence = 'Working on OPS-1, blocked by OPS-2; follow-up to acme/app#9'
    const guessed = episodeAnchors([{ text: sentence }])
    assert.deepEqual(guessed, { identity: [], blocks: [], follows: [], threads: [] })
    const r = { identity: anchorsFromRefs(['OPS-1']), blocks: anchorsFromRefs(['OPS-2']), follows: anchorsFromRefs(['acme/app#9']) }
    assert.deepEqual(r.identity, ['ticket:OPS-1'])
    assert.deepEqual(r.blocks, ['ticket:OPS-2'])
    assert.deepEqual(r.follows, ['gh:acme/app#9'])
  })
})

describe('clue linker', () => {
  it('joins episodes in different streams that share an anchor without creating retired situation_edges BLOCKS', () => {
    const d = db()
    const linker = new ClueLinker(d)
    situation(d, 'sitA', 1_000)
    linker.commitEpisode(episode('a', 'deploying OPS-9'), 'sitA', [])
    situation(d, 'sitB', 2_000)
    linker.commitEpisode(episode('b', 'unrelated OPS-5', 's3', 2_000), 'sitB', [])
    const found = linker.resolve(episode('c', 'is OPS-9 done?', 's2', 3_000))
    assert.equal(found?.situationId, 'sitA')
    linker.commitEpisode(episode('d', 'OPS-9 is blocked by OPS-5', 's2', 4_000, {
      anchors: { identity: ['ticket:OPS-9'], blocks: ['ticket:OPS-5'], follows: [], threads: [] },
    }), 'sitA', [])
    const edge = d.prepare(`SELECT src_node, dst_node FROM situation_edges WHERE relation_kind='BLOCKS'`).get()
    assert.equal(edge, undefined)
  })

  it('merges two clues proven identical by a later bridging message and keeps an alias', () => {
    const d = db()
    const linker = new ClueLinker(d)
    situation(d, 'sitA', 1_000)
    linker.commitEpisode(episode('a', 'OPS-1 rollout'), 'sitA', [])
    situation(d, 'sitB', 2_000)
    linker.commitEpisode(episode('b', 'acme/app#7 review', 's2', 2_000), 'sitB', [])
    const body = 'acme/app#7 implements OPS-1'
    assert.equal(linker.resolve(episode('c', body, 's3', 3_000)), null)
    const bridge = episode('c', body, 's3', 3_000, {
      anchors: { identity: anchorsFromRefs(['acme/app#7', 'OPS-1']), blocks: [], follows: [], threads: [] },
    })
    const found = linker.resolve(bridge)!
    assert.equal(found.situationId, 'sitA')
    assert.deepEqual(found.merge, ['sitB'])
    linker.commitEpisode(bridge, found.situationId, found.merge)
    assert.equal(linker.index.find('me', 'sitB'), 'sitA')
    const row = d.prepare(`SELECT lifecycle FROM situations WHERE situation_id='sitB'`).get() as { lifecycle: string }
    assert.equal(row.lifecycle, 'collapsed')
  })

  it('never merges situations the owner split apart', () => {
    const d = db()
    const linker = new ClueLinker(d)
    situation(d, 'sitA', 1)
    situation(d, 'sitB', 2)
    d.prepare('INSERT INTO blocked_edge_tombstones(owner, node_a, node_b, created_at) VALUES (?,?,?,?)').run('me', 'sit:sitA', 'sit:sitB', 0)
    assert.equal(linker.index.union('me', 'sitA', 'sitB', 'test', 3), false)
    assert.equal(linker.index.find('me', 'sitB'), 'sitB')
  })

  it('stops linking through an anchor once it spreads across many streams', () => {
    const d = db()
    const linker = new ClueLinker(d)
    for (let i = 0; i < 9; i++) {
      situation(d, `sit${i}`, i)
      linker.commitEpisode(episode(`e${i}`, 'docs at https://wiki.acme.io/handbook/onboarding-guide', `room${i}`, i), `sit${i}`, [])
    }
    assert.equal(linker.index.isHub('me', 'url:wiki.acme.io/handbook/onboarding-guide'), true)
    assert.equal(linker.resolve(episode('x', 'see https://wiki.acme.io/handbook/onboarding-guide', 'room99', 100)), null)
  })

  it('nightly consolidation merges clues that share an anchor recorded out of order', () => {
    const d = db()
    const linker = new ClueLinker(d)
    situation(d, 'sitA', 1)
    situation(d, 'sitB', 2)
    linker.index.record('me', 'sit:sitA', ['ticket:OPS-3'], 's1', 1)
    linker.index.record('me', 'sit:sitB', ['ticket:OPS-3'], 's2', 2)
    const report = consolidateClues(d, linker.index, 'me', 10)
    assert.equal(report.merged, 1)
    assert.equal(linker.index.find('me', 'sitB'), 'sitA')
  })
})

describe('clue evaluation harness', () => {
  it('is perfectly precise on a synthetic world and loses recall when anchors are ablated', () => {
    const world = syntheticWorld(3, 20)
    const full = bcubed(world.messages, linkMessages(world.messages).clusterOf)
    const ablated = bcubed(world.messages, linkMessages(world.messages, { drop: new Set(['gh', 'sha', 'ticket', 'url', 'thread']) }).clusterOf)
    assert.equal(full.precision, 1)
    assert.ok(full.recall > ablated.recall)
  })

  it('keeps separate clues separate when a weekly report names all of them', () => {
    const at = (id: string, text: string, ts: number) => ({ id, stream: id, ts, text, author: 'u', isSelf: false, gold: id })
    const { clusterOf } = linkMessages([
      at('a', 'OPS-1 rollout', 1), at('b', 'acme/app#7 review', 2), at('c', 'OPS-9 budget', 3),
      at('weekly', 'This week: OPS-1 done, acme/app#7 in review, OPS-9 blocked by OPS-1', 4),
    ])
    assert.equal(new Set(['a', 'b', 'c', 'weekly'].map(clusterOf)).size, 4)
  })

  it('asks the live relation question and scores each kind, direction included', async () => {
    const asked: string[] = []
    const model = { model: 'stand-in', generate: async (req: { context: string }) => {
      asked.push(req.context)
      const { items, questions } = JSON.parse(req.context) as { items: { id: string }[]; questions: Record<string, { type: string }> }
      return { items: items.map(({ id }) => ({ id, answers: Object.fromEntries(Object.entries(questions)
        .map(([name, q]) => [name, name === 'relation' ? 'wait_A' : name === 'progress' ? 'unrelated' : name === 'same_matter' ? 'none' : name === 'urgency' ? 'low' : q.type === 'boolean' ? false : 'none'])) })) }
    } } as unknown as Parameters<typeof evaluateRelationBench>[0]
    const result = await evaluateRelationBench(model)
    assert.ok(asked[0]!.includes('This task cannot start until A is done.'))
    assert.equal(result.total, RELATION_BENCH_CASES.length)
    assert.equal(result.passed, RELATION_BENCH_CASES.filter(c => c.expected === 'wait_A').length)
    assert.ok(result.missed.some(m => m.expected === 'blocks_A'), 'the opposite direction is a miss')
  })
})
