import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { createCodingPack } from '../../packs/coding/index.ts'
import { PerceptionEngine } from '../perception/engine.ts'
import { formatRef } from '../domain.ts'
import { HookBus } from '../hooks/bus.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { scanOutboundDrift } from '../outbound/drift-guard.ts'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'
import { ToolPolicyBlockedError } from '../tools/registry.ts'

describe('V6 Architecture Finalization: Single-Source Schema Convergence & Sealed Test Guard', () => {
  it('1. Migration 045 losslessly backfills situation_loops/situation_claims into open_loops/kb_claims and physically drops duplicate tables', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v6-mig-045-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'upgrade.sqlite'))
    t.after(() => db.close())

    const pre045 = MIGRATIONS.filter((m) => Number(m.id.slice(0, 3)) <= 44)
    migrate(db, pre045)

    const t1 = Date.parse('2026-12-09T08:00:00.000Z')
    const t2 = Date.parse('2026-12-09T09:00:00.000Z')

    db.prepare(`
      INSERT INTO situations (
        situation_id, owner, brain, title, lifecycle, synthesized_context, context_revision,
        max_sensitivity, first_seen_at, last_activity_at
      ) VALUES ('sit_v6_1', 'alice', 'work', 'Checkout Migration', 'active', '', 1, 'normal', ?, ?)
    `).run(t1, t2)

    db.prepare(`
      INSERT INTO situation_loops (
        loop_id, owner, situation_id, stream_id, audience_scope, dedupe_key,
        state, direction, priority, category, title, source_quote, source_ref,
        counterparty_id, claimed_by_peer_id, resolution, due_at, opened_at, updated_at, closed_at
      ) VALUES
        ('loop_legacy_1', 'alice', 'sit_v6_1', 'oc_eng', 'group:oc_eng', 'req:oc_eng:sit_v6_1',
         'peer_claimed', 'i_owe', 'P1', 'request', 'Fix checkout retry', 'Please fix checkout retry', 'msg_1',
         'ou_pm', 'ou_bob', 'peer_claimed_by:ou_bob', NULL, ?, ?, ?),
        ('loop_legacy_2', 'alice', 'sit_v6_1', 'dm_pm', 'dm:dm_pm', 'req:dm_pm:sit_v6_1',
         'pending_me', 'i_owe', 'P0', 'commitment', 'Confirm rollout SLA', 'Confirm rollout SLA today', 'msg_2',
         'ou_pm', NULL, NULL, ?, ?, ?, NULL)
    `).run(t1, t2, t2, t2 + 3_600_000, t1, t2)

    db.prepare(`
      INSERT INTO situation_claims (
        claim_id, owner, brain, situation_id, subject_id, predicate, topic_key, value_text,
        cardinality, trust_tag, sensitivity, audience_scope, status, supersedes_id,
        t_valid_from, t_valid_to, t_recorded_at, t_expired_at,
        source_ref, source_quote, holder_id, confidence, reinforcement_count, readd_blocked_until
      ) VALUES
        ('clm_old_1', 'alice', 'work', 'sit_v6_1', 'checkout', 'decision', 'retry_window', 'retry 3s',
         'single', 'sor_authoritative', 'normal', 'group:oc_eng', 'superseded', NULL,
         ?, ?, ?, ?, 'doc_v1', 'retry 3s', NULL, 0.9, 0, NULL),
        ('clm_new_2', 'alice', 'work', 'sit_v6_1', 'checkout', 'decision', 'retry_window', 'retry 8s',
         'single', 'owner_verified', 'normal', 'group:oc_eng', 'active', 'clm_old_1',
         ?, NULL, ?, NULL, 'doc_v2', 'retry 8s', NULL, 1.0, 2, NULL)
    `).run(t1, t2, t1, t2, t2, t2)

    // Run full V6 migrations (045-v6-single-source-convergence)
    migrate(db, MIGRATIONS)

    const dupTables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('situation_loops', 'situation_claims')")
      .all()
    assert.deepEqual(dupTables, [], 'Duplicate physical tables situation_loops & situation_claims must be dropped in V6')

    const engine = new PerceptionEngine({ db, defaultOwner: 'alice' })
    t.after(() => engine.close())

    // Opening the engine must preserve the migrated schema
    const dupAfterEngine = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('situation_loops', 'situation_claims')")
      .all()
    assert.deepEqual(dupAfterEngine, [])

    const loops = engine.graph.loops.listLoops('alice', { situationId: 'sit_v6_1' })
    assert.equal(loops.length, 2)
    const peerLoop = loops.find((l) => l.loopId === 'loop_legacy_1')
    const p0Loop = loops.find((l) => l.loopId === 'loop_legacy_2')
    assert.equal(peerLoop?.state, 'peer_claimed')
    assert.equal(peerLoop?.claimedByPeerId, 'ou_bob')
    assert.equal(p0Loop?.state, 'pending_me')
    assert.equal(p0Loop?.priority, 'P0')

    const activeClaims = engine.graph.claims.queryClaims({ owner: 'alice', situationIds: ['sit_v6_1'] })
    assert.equal(activeClaims.length, 1)
    assert.equal(activeClaims[0]?.claimId, 'clm_new_2')
    assert.equal(activeClaims[0]?.value, 'retry 8s')
    assert.equal(activeClaims[0]?.trustTag, 'owner_verified')

    const drift = scanOutboundDrift({
      db,
      owner: 'alice',
      situationId: 'sit_v6_1',
      text: '我们将按照 retry 3s 配置上线。',
    })
    assert.ok(drift)
    assert.equal(drift.oldValue, 'retry 3s')
    assert.equal(drift.newValue, 'retry 8s')
  })

  it('2. PerceptionBridge executes single-source writes (zero double-write or N+1 situation loop re-upserts)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v6-single-write-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let now = Date.parse('2026-12-09T10:00:00.000Z')
    const owner = 'owner_v6'
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attention = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const claims = new ClaimsStore(store.rawDb, () => now)

    let upsertCalls = 0
    const origUpsert = openLoops.upsertRecord.bind(openLoops)
    openLoops.upsertRecord = ((input) => {
      upsertCalls += 1
      return origUpsert(input)
    }) as typeof openLoops.upsertRecord

    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner,
      openLoops,
      attentionEngine: attention,
      claimsStore: claims,
      clockMs: () => now,
    })
    t.after(() => bridge.close())

    const reg = await bridge.registerOwnerVerified({
      owner,
      brain: 'work',
      kind: 'todo',
      subjectId: 'svc:payment',
      topicKey: 'gateway_timeout',
      value: '5000ms',
      title: 'Lock payment gateway timeout to 5000ms',
      streamId: 'oc_pay',
    })
    assert.equal(upsertCalls, 1, 'Owner-verified todo must write open_loops exactly once')
    assert.equal(reg.situationClaim?.claimId, reg.kbClaimId, 'Claim ID must be identical single row in kb_claims')

    const totalClaimsCount = (store.rawDb.prepare('SELECT COUNT(*) AS c FROM kb_claims WHERE owner = ?').get(owner) as { c: number }).c
    const totalLoopsCount = (store.rawDb.prepare('SELECT COUNT(*) AS c FROM open_loops WHERE owner = ?').get(owner) as { c: number }).c
    assert.equal(totalClaimsCount, 1)
    assert.equal(totalLoopsCount, 1)

    upsertCalls = 0
    now += 1000
    const dmStream = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'dm_v6' })
    const ing1 = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      cardMeta: { actionableForOwner: true, terminalState: 'open', entityKey: 'rollout:1' },
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_dm_1' }),
        stream: dmStream, conversationKind: 'dm',
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_alice' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '麻烦帮我确认下灰度放量方案？拍板：超时设为 6s' }] }] },
      },
    })
    assert.equal(upsertCalls, 1, 'Inbound request must write open_loops exactly once (no post-commit projection double-write)')
    assert.equal(ing1.projectedLoopIds.length, 1)
    assert.deepEqual(ing1.projectedClaimIds, [], 'A quoted decision alone cannot create a claim')
    const situation = ing1.assimilatedSituations[0]
    assert.ok(situation)
    const recorded = bridge.engine.graph.claims.reconcile({
      owner, situationId: situation.situationId, subjectId: situation.situationId, topicKey: 'timeout',
      sourceRef: 'm_dm_1', value: '6s', predicate: 'decision', sourceQuote: '超时设为 6s',
      audienceScope: `dm:${dmStream}`, occurredAtMs: now,
    })
    assert.ok(recorded.claim)
    assert.deepEqual(bridge.engine.graph.claims.queryClaims({ owner, situationIds: [situation.situationId] })
      .map(claim => claim.claimId), [recorded.claim.claimId])
    assert.equal(upsertCalls, 1)

    // Follow-up non-loop informational message in same DM situation must NOT re-upsert existing loops
    upsertCalls = 0
    now += 1000
    const followUp = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: true,
      row: {
        replyTo: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_dm_1' }),
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_dm_2' }),
        stream: dmStream, conversationKind: 'dm',
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_alice' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '补充一下监控链接看板说明' }] }] },
      },
    })
    assert.equal(followUp.assimilatedSituations[0]?.situationId, situation.situationId)
    assert.deepEqual(followUp.projectedLoopIds, [])
    assert.deepEqual(followUp.projectedClaimIds, [])
    assert.equal(upsertCalls, 0, 'Non-loop message in existing situation must perform zero redundant loop upserts')
  })

  it('3. Sealed Test & Config Guard blocks coding-worker tampering on existing *.test.ts & tsconfig.json while allowing TDD new tests and explicit owner policy unlock', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'v6-sealed-guard-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoDir = join(dir, 'repo')
    mkdirSync(join(repoDir, 'src'), { recursive: true })

    const prodPath = join(repoDir, 'src', 'math.ts')
    const existingTestPath = join(repoDir, 'src', 'math.test.ts')
    const tsconfigPath = join(repoDir, 'tsconfig.json')

    const originalTestContent = "import assert from 'node:assert/strict'\nassert.equal(1 + 1, 2)\n"
    const originalTsconfigContent = '{\n  "compilerOptions": { "strict": true }\n}\n'

    writeFileSync(prodPath, 'export const sum = (a: number, b: number) => a - b\n', 'utf8')
    writeFileSync(existingTestPath, originalTestContent, 'utf8')
    writeFileSync(tsconfigPath, originalTsconfigContent, 'utf8')

    const store = new Store(join(dir, 'policy.sqlite'))
    t.after(() => store.close())
    ensurePolicyAndChannelsSchema(store.rawDb)
    const policyGate = new UnifiedPolicyGate(store.rawDb)
    // Grant standard coding write tools (`accept_edits` style) — must NOT bypass sealed test guard!
    for (const toolName of ['file_edit', 'apply_patch', 'run_in_sandbox']) {
      policyGate.upsertToolRule({
        owner: 'alice',
        scopeLevel: 'tool',
        targetPattern: toolName,
        effect: 'always_allow',
      })
    }

    const pack = createCodingPack({
      defaultWorkspaceRoot: repoDir,
      allowedWorkspaceRoots: [repoDir],
      policyGate,
    })
    const hookBus = new HookBus()
    for (const hook of pack.hooks ?? []) {
      hookBus.register(hook)
    }

    const fileEditTool = pack.tools.find((x) => x.name === 'file_edit')!
    const applyPatchTool = pack.tools.find((x) => x.name === 'apply_patch')!
    const runInSandboxTool = pack.tools.find((x) => x.name === 'run_in_sandbox')!

    const workerCtx = {
      owner: 'alice',
      sessionId: 'sess_worker_1',
      source: 'agent',
      isAgentTurn: true,
      role: 'coder',
      agentSpecId: 'coding-worker',
      policyGate,
    }

    // 3a. Blocked via HookBus (`beforeToolCall`) AND direct tool execution on existing *.test.ts
    const hookTestBlock = await hookBus.emitBeforeToolCall({
      toolName: 'file_edit',
      args: { path: 'src/math.test.ts', oldText: '2', newText: '0' },
      owner: 'alice',
      sessionId: 'sess_worker_1',
      cwd: repoDir,
      source: 'agent',
      role: 'coder',
      agentSpecId: 'coding-worker',
    })
    assert.equal(hookTestBlock.blocked, true)
    assert.match(hookTestBlock.reason ?? '', /SEALED_TEST_GUARD/)

    assert.throws(
      () => fileEditTool.execute({ path: 'src/math.test.ts', oldText: '2', newText: '0' }, workerCtx as never),
      (err: unknown) => err instanceof ToolPolicyBlockedError && /SEALED_TEST_GUARD/.test(err.message),
    )
    assert.equal(readFileSync(existingTestPath, 'utf8'), originalTestContent)

    // 3b. Blocked on existing tsconfig.json via both file_edit and apply_patch (including deletion +++ /dev/null)
    assert.throws(
      () =>
        fileEditTool.execute(
          { path: 'tsconfig.json', oldText: '"strict": true', newText: '"strict": false' },
          workerCtx as never,
        ),
      /SEALED_TEST_GUARD/,
    )
    const deleteTestPatch = [
      '--- a/src/math.test.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      "-import assert from 'node:assert/strict'",
      '-assert.equal(1 + 1, 2)',
      '',
    ].join('\n')
    assert.throws(
      () => applyPatchTool.execute({ patch: deleteTestPatch }, workerCtx as never),
      /SEALED_TEST_GUARD/,
    )
    assert.equal(readFileSync(tsconfigPath, 'utf8'), originalTsconfigContent)
    assert.equal(readFileSync(existingTestPath, 'utf8'), originalTestContent)

    // 3c. Blocked on shell side-doors in run_in_sandbox (`rm`, `sed -i`, shell redirection `>`),
    //     while legitimate test runner execution (`node --test src/math.test.ts`) is NOT blocked by hook!
    const shellRedirectBlock = await hookBus.emitBeforeToolCall({
      toolName: 'run_in_sandbox',
      args: { command: 'sh', args: ['-c', 'echo "{}" > tsconfig.json'] },
      owner: 'alice',
      sessionId: 'sess_worker_1',
      cwd: repoDir,
      source: 'agent',
    })
    assert.equal(shellRedirectBlock.blocked, true)
    assert.match(shellRedirectBlock.reason ?? '', /SEALED_TEST_GUARD/)

    assert.throws(
      () => runInSandboxTool.execute({ command: 'rm', args: ['src/math.test.ts'] }, workerCtx as never),
      /SEALED_TEST_GUARD/,
    )

    const legitimateTestRun = await hookBus.emitBeforeToolCall({
      toolName: 'run_in_sandbox',
      args: { command: 'node', args: ['--test', 'src/math.test.ts'] },
      owner: 'alice',
      sessionId: 'sess_worker_1',
      cwd: repoDir,
      source: 'agent',
    })
    assert.equal(legitimateTestRun.blocked, false)

    // 3d. Production code edits AND brand-new TDD test file creation ARE allowed!
    const prodEditRes = await fileEditTool.execute(
      { path: 'src/math.ts', oldText: 'a - b', newText: 'a + b' },
      workerCtx as never,
    )
    assert.equal((prodEditRes as { ok: boolean }).ok, true)

    const createNewTestPatch = [
      '--- /dev/null',
      '+++ b/src/new-feature.test.ts',
      '@@ -0,0 +1,2 @@',
      "+import assert from 'node:assert/strict'",
      '+assert.equal(2 + 3, 5)',
      '',
    ].join('\n')
    const newTestHook = await hookBus.emitBeforeToolCall({
      toolName: 'apply_patch',
      args: { patch: createNewTestPatch },
      owner: 'alice',
      sessionId: 'sess_worker_1',
      cwd: repoDir,
      source: 'agent',
    })
    assert.equal(newTestHook.blocked, false)
    const patchRes = await applyPatchTool.execute({ patch: createNewTestPatch }, workerCtx as never)
    assert.deepEqual((patchRes as { created: string[] }).created, ['src/new-feature.test.ts'])

    // Once created on disk, subsequent unapproved modification of src/new-feature.test.ts is now sealed too!
    assert.throws(
      () => fileEditTool.execute({ path: 'src/new-feature.test.ts', oldText: '5', newText: '999' }, workerCtx as never),
      /SEALED_TEST_GUARD/,
    )

    // 3e. Explicit owner policy rule (`targetPattern: 'sealed_test_mutation'`) cleanly unlocks authorized updates
    policyGate.upsertToolRule({
      owner: 'alice',
      scopeLevel: 'tool',
      targetPattern: 'sealed_test_mutation',
      effect: 'always_allow',
    })
    const authorizedHook = await hookBus.emitBeforeToolCall({
      toolName: 'file_edit',
      args: { path: 'src/math.test.ts', oldText: '2', newText: '2' },
      owner: 'alice',
      sessionId: 'sess_worker_1',
      cwd: repoDir,
      source: 'agent',
    })
    assert.equal(authorizedHook.blocked, false)
    const authorizedEdit = await fileEditTool.execute(
      { path: 'src/math.test.ts', oldText: '1 + 1, 2', newText: '2 + 2, 4' },
      workerCtx as never,
    )
    assert.equal((authorizedEdit as { ok: boolean }).ok, true)
    assert.match(readFileSync(existingTestPath, 'utf8'), /2 \+ 2, 4/)
  })
})
