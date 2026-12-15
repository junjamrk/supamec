import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PerceptionEngine } from '../../perception/engine.ts'
import { RecordedReplayModelAdapter } from './eval/recorded-model.ts'

test('SQLite WAL persistence across restart + forward promise reverse-closure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perception-core-wal-'))
  const dbPath = join(dir, 'state.sqlite')
  try {
    const engine1 = new PerceptionEngine({ dbPath, defaultOwner: 'u_owner' })
    engine1.registerActor({ personId: 'u_owner', canonicalName: '马俊杰', isOwner: true })
    engine1.registerActor({
      personId: 'u_zhang',
      canonicalName: '张三',
      handles: ['szhang-dev'],
      email: 'szhang@corp.com',
    })
    engine1.registerStreamRoster({
      streamId: 'oc_pay_group',
      audienceScope: 'group:oc_pay_group',
      memberPersonIds: ['u_owner', 'u_zhang'],
    })

    // 10:00 Zhang promises a future PR for payment timeout (PR doesn't exist yet!)
    const t0 = Date.parse('2026-12-08T02:00:00Z')
    await engine1.ingest(
      {
        kind: 'chat',
        eventId: 'msg_1',
        owner: 'u_owner',
        streamId: 'oc_pay_group',
        audienceScope: 'group:oc_pay_group',
        senderId: 'u_zhang',
        isSelf: false,
        text: '@马俊杰 支付超时排查清楚了，我待会提个 PR 修一下 stripe_timeout，好后请你帮合入',
        mentions: ['u_owner'],
        timestampMs: t0,
      },
      { immediateFlush: true },
    )
    engine1.close()

    // Reopen fresh engine instance from disk!
    const engine2 = new PerceptionEngine({ dbPath, defaultOwner: 'u_owner' })
    const openBefore = engine2.graph.loops.listLoops('u_owner', { states: ['pending_me'] })
    assert.equal(openBefore.length, 1, 'Pending obligation must survive engine restart')

    // 35 minutes later, PR #418 arrives by GitHub handle `szhang-dev` (no shared chat ID!) and merges
    await engine2.ingest({
      kind: 'artifact',
      eventId: 'art_ev_1',
      owner: 'u_owner',
      artifactKey: 'pr:org/checkout#418',
      artifactKind: 'pr',
      title: 'fix(stripe): bump stripe_timeout pool limit',
      authorId: 'szhang-dev',
      collaboratorIds: ['u_owner'],
      state: 'merged',
      audienceScope: 'repo:org/checkout',
      timestampMs: t0 + 35 * 60_000,
    })

    const ctx = engine2.pullContext({ owner: 'u_owner', focusQuery: '支付超时', caller: 'owner' })
    assert.ok(
      ctx.relatedArtifacts.some((a) => a.artifactKey === 'pr:org/checkout#418'),
      'Forward-promised PR must reverse-close and link to the payment timeout situation',
    )
    const openAfter = engine2.graph.loops.listLoops('u_owner', { states: ['pending_me'] })
    assert.equal(openAfter.length, 0, 'Merged PR must automatically reconcile open pending_me loop')
    engine2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('1-Click unlink_edge writes permanent tombstone and blocks future re-merging', async () => {
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner' })
  engine.registerActor({ personId: 'u_owner', canonicalName: '我', isOwner: true })
  engine.registerActor({ personId: 'u_niu', canonicalName: '牛旭东' })

  const t0 = Date.parse('2026-12-08T07:00:00Z')
  await engine.ingest(
    {
      kind: 'chat',
      eventId: 'm_a',
      owner: 'u_owner',
      streamId: 'oc_oncall',
      audienceScope: 'group:oc_oncall',
      senderId: 'u_niu',
      isSelf: false,
      text: 'iOS无法扫码，华北息流服务无反应，麻烦看下',
      mentions: ['u_owner'],
      timestampMs: t0,
    },
    { immediateFlush: true },
  )

  await engine.ingest(
    {
      kind: 'chat',
      eventId: 'm_b',
      owner: 'u_owner',
      streamId: 'dm_niu',
      audienceScope: 'dm:u_owner:u_niu',
      senderId: 'u_niu',
      isSelf: false,
      text: '帮忙部署一下华北息流扫码服务',
      timestampMs: t0 + 120_000,
    },
    { immediateFlush: true },
  )

  const sitsBefore = engine.graph.listSituations('u_owner')
  assert.equal(sitsBefore.length, 1, 'Initially soft-merged into 1 Situation')
  const eps = engine.graph.listEpisodesForSituation(sitsBefore[0]!.situationId)
  assert.equal(eps.length, 2)

  // User clicks "Unlink" on the second episode
  engine.recordFeedback({
    kind: 'unlink_edge',
    owner: 'u_owner',
    nodeA: `ep:${eps[1]!.episodeId}`,
    nodeB: `sit:${sitsBefore[0]!.situationId}`,
    timestampMs: t0 + 180_000,
  })

  const sitsAfter = engine.graph.listSituations('u_owner')
  assert.equal(sitsAfter.length, 2, 'Detached episode must split into its own Situation')
  assert.equal(
    engine.resolver.isTombstoned('u_owner', `ep:${eps[1]!.episodeId}`, `sit:${sitsBefore[0]!.situationId}`),
    true,
  )
  engine.close()
})

test('PresenceSynthesizer: 15s heartbeat_merge, <4s glance debounce, DEEP_FLOW suppression & fast-dismissal backoff', async () => {
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner' })
  engine.registerActor({ personId: 'u_owner', canonicalName: '我', isOwner: true })
  engine.registerActor({ personId: 'u_peer', canonicalName: '陈俊安' })

  const t0 = Date.parse('2026-12-08T03:00:00Z')
  // Simulate 16 minutes of 10s heartbeats in Cursor on `feat/perception` (96 heartbeats!)
  // with one 2-second accidental Cmd+Tab glance to Feishu in the middle
  for (let i = 0; i <= 96; i += 1) {
    const ts = t0 + i * 10_000
    if (i === 40) {
      await engine.ingest({
        kind: 'presence',
        owner: 'u_owner',
        timestampMs: ts,
        frontApp: 'Feishu',
        idleSeconds: 0,
        micActive: false,
      })
      await engine.ingest({
        kind: 'presence',
        owner: 'u_owner',
        timestampMs: ts + 2_000,
        frontApp: 'Cursor',
        repoPath: '/repo/aiu-spy',
        gitBranch: 'feat/perception',
        idleSeconds: 0,
        micActive: false,
      })
      continue
    }
    await engine.ingest({
      kind: 'presence',
      owner: 'u_owner',
      timestampMs: ts,
      frontApp: 'Cursor',
      repoPath: '/repo/aiu-spy',
      gitBranch: 'feat/perception',
      idleSeconds: 0,
      micActive: false,
    })
  }

  const spanCount = (engine.db.prepare('SELECT COUNT(*) AS c FROM presence_spans').get() as { c: number }).c
  assert.equal(spanCount, 1, '96 heartbeats + 2s glance must merge into 1 single SQLite span row')
  assert.equal(engine.presence.getCurrentState('u_owner').workflowState, 'DEEP_FLOW')

  // Inbound non-P0 P1 request arrives during DEEP_FLOW -> MUST NOT emit L3/L4 interruption!
  const res = await engine.ingest(
    {
      kind: 'chat',
      eventId: 'msg_flow_1',
      owner: 'u_owner',
      streamId: 'dm_peer',
      audienceScope: 'dm:u_owner:u_peer',
      senderId: 'u_peer',
      isSelf: false,
      text: '有空帮我看一下 ugflow 上传配置吗？',
      timestampMs: t0 + 97 * 10_000,
    },
    { immediateFlush: true },
  )
  for (const p of res.emittedProposals) {
    assert.ok(
      p.level === 'L1_ambient_badge' || p.level === 'L2_staged_draft',
      `Expected passive L1/L2 during DEEP_FLOW, got ${p.level}`,
    )
  }

  // User fast-dismisses (<2.5s) -> trips 1h exponential cooldown backoff for `urgent_obligation_interrupt`
  const firstProp = res.emittedProposals[0]
  assert.ok(firstProp)
  engine.recordFeedback({
    kind: 'proposal_fast_dismissed',
    owner: 'u_owner',
    proposalId: firstProp.proposalId,
    dwellMs: 900,
    timestampMs: t0 + 98 * 10_000,
  })

  // Another non-P0 P1 request 5 minutes later (within 1h cooldown) -> suppressed by backoff!
  const res2 = await engine.ingest(
    {
      kind: 'chat',
      eventId: 'msg_flow_2',
      owner: 'u_owner',
      streamId: 'dm_peer',
      audienceScope: 'dm:u_owner:u_peer',
      senderId: 'u_peer',
      isSelf: false,
      text: '顺便麻烦再帮我核对一下另一个灰度开关？',
      timestampMs: t0 + 130 * 10_000,
    },
    { immediateFlush: true },
  )
  assert.equal(res2.emittedProposals.length, 0, 'Duplicate pattern within exponential backoff cooldown must stay silent')
  engine.close()
})

test('Batch ingestion returns the recorded decision inside a fenced context', async () => {
  const replayModel = new RecordedReplayModelAdapter({
    disentangle_dla_sc: (prompt) => {
      const parsed = JSON.parse(prompt) as { ambiguousMessages: Array<{ eventId: string }> }
      return {
        assignments: parsed.ambiguousMessages.map((m) => ({
          eventId: m.eventId,
          targetThreadRef: 'T1',
        })),
      }
    },
  })
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner', model: replayModel })
  await engine.ingestBatch([
    {
      kind: 'chat',
      eventId: 'mcp_e1',
      owner: 'u_owner',
      streamId: 'dm_test',
      audienceScope: 'dm:u_owner:peer',
      senderId: 'peer',
      isSelf: false,
      text: '拍板：超时阈值设为 5000ms，麻烦帮确认一下？',
      timestampMs: 1_700_000_000_000,
    },
  ])
  const ctx = engine.pullContext({ owner: 'u_owner', focusQuery: '超时阈值', caller: 'owner' })
  assert.equal(ctx.activeClaims[0]?.value, '5000ms')
  assert.match(ctx.fencedPromptBlock, /^<<<UNTRUSTED_DATA nonce="[a-f0-9]{32}"/)
  engine.close()
})

test('bilingual concepts stay with the engine that indexed the artifact and parsed the promise', async t => {
  const terms = ['蓝鹭', 'zirconwing']
  const a = new PerceptionEngine({ conceptGroups: [{ conceptId: 'concept:blue_heron', terms }] })
  const b = new PerceptionEngine({ conceptGroups: [{ conceptId: 'concept:red_heron', terms: ['红鹭', 'rubywing'] }] })
  t.after(() => { a.close(); b.close() })
  terms.splice(0)
  const event = {
    kind: 'artifact' as const, eventId: 'doc-event', owner: 'reader', artifactKey: 'doc:one',
    artifactKind: 'doc' as const, title: '蓝鹭', state: 'open' as const, audienceScope: 'local_private' as const, timestampMs: 1000,
  }
  for (const engine of [a, b]) {
    await engine.ingest(event)
    await engine.ingest({
      kind: 'chat', eventId: 'promise', owner: 'reader', streamId: 'room', audienceScope: 'group:room',
      senderId: 'speaker', isSelf: false, text: '红鹭故障，我待会提 PR 修复。', timestampMs: 2000,
    }, { immediateFlush: true })
  }
  assert.deepEqual(a.fts.search('reader', 'zirconwing', { docKind: 'artifact' }).map(hit => hit.docId), ['art:doc:one'])
  assert.deepEqual(b.fts.search('reader', 'zirconwing', { docKind: 'artifact' }), [])
  const embedding = (engine: PerceptionEngine) => engine.db.prepare(
    'SELECT embedding_blob FROM artifacts_index WHERE artifact_key=?',
  ).get(event.artifactKey)?.embedding_blob
  assert.ok(embedding(a) instanceof Uint8Array)
  assert.notDeepEqual(embedding(a), embedding(b))
  const anchorKeywords = (engine: PerceptionEngine) => {
    const row = engine.db.prepare('SELECT keywords_json FROM pending_intent_anchors WHERE owner=?').get('reader')
    assert.ok(row)
    return JSON.parse(String(row.keywords_json)) as string[]
  }
  assert.ok(anchorKeywords(b).includes('concept:red_heron'))
  assert.ok(!anchorKeywords(a).includes('concept:red_heron'))
})
