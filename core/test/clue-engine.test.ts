import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, type TestContext } from 'node:test'
import { anchorsFromRefs } from '../perception/clues/anchors.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { ClueLinker, episodeAnchors } from '../perception/clues/linker.ts'
import { ClueView } from '../perception/clues/view.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import type { EpisodeRecord } from '../perception/types.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'

function db(t: TestContext) {
  const d = new DatabaseSync(':memory:')
  t.after(() => d.close())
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

it('a clue shows its own open loops, never those of another clue, a finished one or another account', (t) => {
  const d = db(t)
  situation(d, 'sitA', 1_000)
  const loops = new UnifiedLoopLedger(d).situations
  const view = new ClueView(d, new ClueIndex(d), loops)
  const insert = (key: string, owner: string, situationId: string, state: 'waiting_other' | 'done') => loops.upsertLoop({
    owner, situationId, dedupeKey: key, state, streamId: 's1', audienceScope: 'group:s1',
    direction: 'waiting_on', title: key, sourceQuote: 'private', sourceRef: key, timestampMs: 1_100,
  })
  insert('report', 'me', 'sitA', 'waiting_other')
  insert('closed', 'me', 'sitA', 'done')
  insert('other', 'me', 'sitB', 'waiting_other')
  insert('foreign', 'peer', 'sitA', 'waiting_other')
  assert.deepEqual(view.detail('me', 'sitA')?.openLoops.map(loop => loop.title), ['report'])
  assert.deepEqual(view.list('me')[0]?.openLoops.map(loop => loop.title), ['report'])
  assert.equal(view.detail('peer', 'sitA'), null)
})

it('a message that names both joins two clues into one', (t) => {
  const d = db(t)
  const linker = new ClueLinker(d)
  situation(d, 'sitA', 1_000)
  linker.commitEpisode(episode('a', 'OPS-1 rollout'), 'sitA', [])
  situation(d, 'sitB', 2_000)
  linker.commitEpisode(episode('b', 'acme/app#7 review', 's2', 2_000), 'sitB', [])
  const text = 'acme/app#7 implements OPS-1'
  assert.equal(linker.resolve(episode('c', text, 's3', 3_000)), null, 'words alone join nothing')
  const bridge = episode('c', text, 's3', 3_000, {
    anchors: { identity: anchorsFromRefs(['acme/app#7', 'OPS-1']), blocks: [], follows: [], threads: [] },
  })
  const found = linker.resolve(bridge)!
  linker.commitEpisode(bridge, found.situationId, found.merge)
  assert.equal(linker.index.find('me', 'sitB'), linker.index.find('me', 'sitA'))
})

it('clues the owner split apart are never joined again', (t) => {
  const d = db(t)
  const linker = new ClueLinker(d)
  situation(d, 'sitA', 1)
  situation(d, 'sitB', 2)
  situation(d, 'sitC', 3)
  d.prepare('INSERT INTO blocked_edge_tombstones(owner, node_a, node_b, created_at) VALUES (?,?,?,?)').run('me', 'sit:sitA', 'sit:sitB', 0)
  assert.equal(linker.index.union('me', 'sitA', 'sitB', 'test', 3), false)
  assert.equal(linker.index.find('me', 'sitB'), 'sitB')
  assert.equal(linker.index.union('me', 'sitA', 'sitC', 'test', 3), true)
})

it('a page everybody links to does not pull unrelated conversations into one clue', (t) => {
  const d = db(t)
  const linker = new ClueLinker(d)
  const page = 'https://wiki.acme.io/handbook/onboarding-guide'
  situation(d, 'first', 0)
  linker.commitEpisode(episode('e0', page, 'room0', 0), 'first', [])
  assert.equal(linker.resolve(episode('early', page, 'room1', 1))?.situationId, 'first')
  for (let i = 1; i < 9; i++) {
    situation(d, `sit${i}`, i)
    linker.commitEpisode(episode(`e${i}`, page, `room${i}`, i), `sit${i}`, [])
  }
  assert.equal(linker.resolve(episode('late', page, 'room99', 100)), null)
})

it('a request that names a pull request is closed by that one being merged, not by another, also after a restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clue-engine-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = Date.parse('2026-12-08T02:00:00Z')
  const open = () => new PerceptionEngine({ dbPath: join(dir, 'state.sqlite'), defaultOwner: 'me' })
  const waiting = (engine: PerceptionEngine) => engine.graph.loops.listLoops('me', { states: ['pending_me'] }).length
  const before = open()
  before.registerActor({ personId: 'me', canonicalName: 'Me', isOwner: true })
  before.registerActor({ personId: 'zhang', canonicalName: 'Zhang', handles: ['zhang-dev'] })
  before.registerStreamRoster({ streamId: 'room', audienceScope: 'group:room', memberPersonIds: ['me', 'zhang'] })
  await before.ingest({
    kind: 'chat', eventId: 'asked', owner: 'me', streamId: 'room', audienceScope: 'group:room', senderId: 'zhang', isSelf: false,
    text: '@Me please merge the timeout fix', mentions: ['me'], timestampMs: at,
    cardMeta: { entityKey: 'pr:org/checkout#418', actionableForOwner: true, terminalState: 'open' },
  }, { immediateFlush: true })
  before.close()

  const engine = open()
  t.after(() => engine.close())
  const merged = (number: number) => engine.ingest({
    kind: 'artifact', eventId: `merged-${number}`, owner: 'me', artifactKey: `pr:org/checkout#${number}`, artifactKind: 'pr', state: 'merged',
    title: 'fix: longer timeout', authorId: 'zhang-dev', collaboratorIds: ['me'], audienceScope: 'repo:org/checkout', timestampMs: at + number,
  })
  assert.equal(waiting(engine), 1)
  await merged(419)
  assert.equal(waiting(engine), 1)
  await merged(418)
  assert.equal(waiting(engine), 0)
})
