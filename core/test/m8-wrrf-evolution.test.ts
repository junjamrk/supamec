import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { createApi } from '../api/router.ts'
import { createKbChiefTools } from '../chief/tools/kb-tools.ts'
import { emitChiefPostTurnSignals } from '../chief/intent-router.ts'
import { AnchorIndex } from '../knowledge/anchors.ts'
import { CjkFtsIndex } from '../knowledge/cjk-fts.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import { memfsGitEnv } from '../knowledge/memfs.ts'
import { MemoryAttributionLedger } from '../knowledge/memory/attribution.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { PageIndex } from '../knowledge/memory/page-index.ts'
import { ProposalApplier } from '../knowledge/proposal-applier.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import type { SandboxCommandRunner } from '../runtime/sandbox.ts'
import { Store } from '../storage/store.ts'
import { runSkillShadowReplaySandbox } from '../tools/eval/eval-harness-v3.ts'
import { runSkillPromotionGate } from '../learning/skill-gate.ts'
import { promoteSkillCandidateWithGate } from '../knowledge/curator/skill-distiller.ts'
import type { OutcomeEvidence } from '../evidence/outcome.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) return false
  const p = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return p.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(p.stderr ?? '')
})()

const nestedSandboxRunner: SandboxCommandRunner | undefined = NESTED_SEATBELT
  ? async (cmd, args, opts) => {
      const inner = cmd.endsWith('sandbox-exec') && args[0] === '-f' ? { bin: args[2]!, argv: args.slice(3) } : { bin: cmd, argv: [...args] }
      const r = spawnSync(inner.bin, inner.argv, { cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: opts.timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
      return { exitCode: r.status ?? (r.error ? 1 : 0), stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    }
  : undefined

function makeRouterFixture(t: { after: (fn: () => void) => void }, opts: {
  doc2QueryModel?: { model: string; turn: (req: unknown) => Promise<{ text: string }> }
  triageModel?: { model: string; firstParty?: boolean; turn: (req: unknown) => Promise<{ text: string }> }
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'm8-wrrf-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const router = new MemoryRouter({
    store,
    dualBrainOptions: {
      baseDir: join(dir, 'kb'),
      ...(opts.doc2QueryModel ? { doc2QueryModel: opts.doc2QueryModel as never } : {}),
    },
    ...(opts.triageModel ? { triageModel: opts.triageModel as never } : {}),
  })
  return { dir, store, router, db: (store as unknown as { db: DatabaseSync }).db }
}

describe('M8: 4-Way Vectorless WRRF, Causal Self-Evolution, Dreaming & Read-Only Shadow Eval', () => {
  it('ranks each requested source using fresh owner-scoped outcomes across storage versions', (t) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec(`CREATE TABLE memory_attributions (
      attribution_id TEXT PRIMARY KEY, owner TEXT, brain TEXT, source_kind TEXT, source_id TEXT,
      conversation_id TEXT, outcome TEXT, created_at INTEGER
    )`)
    const ledger = new MemoryAttributionLedger(db)
    const base = { owner: OWNER, brain: 'work', sourceKind: 'claim' } as const
    ledger.recordOutcome({ ...base, sourceId: 'a', outcome: 'rejected' })
    ledger.recordOutcome({ ...base, sourceId: 'b', outcome: 'used_implicit', weight: 0.5 })
    ledger.recordOutcome({ ...base, owner: 'other', sourceId: 'a', outcome: 'used_approved' })
    ledger.recordOutcome({ ...base, sourceKind: 'page', sourceId: 'a', outcome: 'used_approved' })
    const before = ledger.getReliabilities(OWNER, 'claim', ['a', 'b'])
    assert.equal(before.get('a')?.beta, 3)
    assert.equal(before.get('a')?.alpha, 2)
    assert.equal(before.get('b')?.alpha, 2.5)
    db.exec('ALTER TABLE memory_attributions ADD COLUMN weight REAL')
    ledger.recordOutcome({ ...base, sourceId: 'b', outcome: 'used_approved', weight: 1.5 })
    const after = ledger.getReliabilities(OWNER, 'claim', ['b', 'b'])
    assert.deepEqual([...after.keys()], ['b'])
    assert.equal(after.get('b')?.alpha, 4)
    assert.equal(after.get('b')?.sampleCount, 1.5)
    assert.equal(after.get('b')?.totalLogged, 2)
  })

  it('credits a short page reference only when it identifies one retrieved page', () => {
    const targets = [
      { brain: 'work', sourceKind: 'page', sourceId: 'work:docs/shared' },
      { brain: 'private', sourceKind: 'page', sourceId: 'private:docs/shared' },
      { brain: 'work', sourceKind: 'page', sourceId: 'work:docs/unique' },
    ] as const
    const ledger = new MemoryAttributionLedger(null)
    const record = (answerText: string, explicitCitations?: string[]) =>
      ledger.recordCitedOutcomes({ owner: OWNER, targets, answerText, explicitCitations, outcome: 'used_approved' }).map(r => r.sourceId)
    assert.deepEqual(record('docs/shared [[docs/shared]]'), [])
    assert.deepEqual(record('', ['docs/shared', '[[docs/shared]]']), [])
    assert.deepEqual(record('[[work:docs/shared]]'), ['work:docs/shared'])
    assert.deepEqual(record('kb:private/docs/shared'), ['private:docs/shared'])
    assert.deepEqual(record('', ['work/docs/shared']), ['work:docs/shared'])
    assert.deepEqual(record('[[docs/unique]]'), ['work:docs/unique'])
    assert.deepEqual(record('docs/unique'), ['work:docs/unique'])
  })

  it('1. 4-Way WRRF (1.6/1.4/1.1/1.1, k=60): Doc2Query persistence, trigram CJK FTS, Anchor context healing, PageIndex tools, PPR & cached rewrite', async (t) => {
    let doc2QueryCalls = 0
    let rewriteCalls = 0
    const { dir, store, router, db } = makeRouterFixture(t, {
      doc2QueryModel: {
        model: 'test-doc2query',
        async turn() {
          doc2QueryCalls += 1
          return { text: JSON.stringify({ queries: ['熔断回退方案', 'circuit breaker fallback latency'], bilingual_terms: ['熔断', 'backoff'] }) }
        },
      },
      triageModel: {
        model: 'test-triage',
        firstParty: true,
        async turn() {
          rewriteCalls += 1
          return { text: JSON.stringify({ terms: ['量子熔断回退'] }) }
        },
      },
    })
    await router.init(OWNER)

    // Write pages with typed [[wikilink|relation]] -> triggers write-time Doc2Query persisted in kb_doc2query
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'architecture/breaker-guide',
      title: 'Gateway Resilience Guide',
      compiledTruth: 'Primary gateway enforces strict retry caps and exponential backoff during upstream saturation. Related: [[architecture/quantum-fallback|depends_on]]',
      timelineEntry: 'Verified exponential backoff behavior in production.',
      sensitivity: 'normal',
      trustTag: 'owner_verified',
    })
    await router.dualBrain.writePage({
      brain: 'work',
      slug: 'architecture/quantum-fallback',
      title: 'Quantum Circuit Fallback',
      compiledTruth: '量子熔断回退策略：连续失败三次立即切换只读缓存节点。',
      timelineEntry: '连续失败三次自动降级到只读缓存。',
      sensitivity: 'normal',
      trustTag: 'owner_verified',
    })

    assert.equal(doc2QueryCalls, 2)
    const d2qRow = db.prepare('SELECT queries_json FROM kb_doc2query WHERE brain = ? AND slug = ?').get('work', 'architecture/breaker-guide') as { queries_json: string } | undefined
    assert.ok(d2qRow)
    assert.ok(d2qRow.queries_json.includes('熔断回退方案'))

    // Reindex retains persisted kb_doc2query expansions
    await router.dualBrain.reindexBrain('work')
    const hitByDoc2Query = await router.retrieve({
      owner: OWNER,
      caller: 'owner',
      query: '熔断回退方案',
      brains: ['work'],
    })
    assert.ok(hitByDoc2Query.sections.some(h => h.slug === 'architecture/breaker-guide'), 'Persisted Doc2Query must enable bilingual recall even after reindex')

    // CjkFtsIndex trigram + Intl.Segmenter recall for partial CJK substring
    const workAdapterDb = (router.dualBrain.adapterFor('work') as unknown as { getDatabase?: () => DatabaseSync }).getDatabase?.()
    assert.ok(workAdapterDb)
    const fts = new CjkFtsIndex(workAdapterDb)
    const trigramHits = fts.search('熔断回退', { limit: 5 })
    assert.ok(trigramHits.length >= 1)

    // Lane 4: low-confidence (< minConfidence) triggers at most 1 triageModel rewrite & caches in kb_query_rewrites + LRU
    const lowConf1 = await router.retrieve({
      owner: OWNER,
      caller: 'owner',
      query: 'xqzv999',
      brains: ['work'],
      minConfidence: 0.99,
    })
    assert.equal(rewriteCalls, 1)
    assert.ok((lowConf1.expandedQueries ?? []).length >= 1)
    assert.ok(lowConf1.sections.some(h => h.slug === 'architecture/quantum-fallback'))

    const rwRow = db.prepare('SELECT terms_json FROM kb_query_rewrites WHERE query = ?').get('xqzv999') as { terms_json: string } | undefined
    assert.ok(rwRow && rwRow.terms_json.includes('量子熔断回退'))

    await router.retrieve({ owner: OWNER, caller: 'owner', query: 'xqzv999', brains: ['work'], minConfidence: 0.99 })
    assert.equal(rewriteCalls, 1, 'Second identical low-confidence query must hit persistent/LRU rewrite cache')

    // Lane 3: PageIndex whole-section grep + memory_tree_nav & memory_grep chief tools
    const grepHits = router.directory.grep('work', 'backoff', { caller: 'owner', maxSensitivity: 'l4' }, { limit: 10 }).map(entry => entry.hit)
    assert.ok(grepHits.length >= 1)
    assert.ok(grepHits[0]!.sectionContent.includes('exponential backoff'))

    const kbTools = createKbChiefTools()
    const navTool = kbTools.find(tl => tl.name === 'memory_tree_nav')!
    const grepTool = kbTools.find(tl => tl.name === 'memory_grep')!
    assert.ok(navTool && grepTool)

    const toolClock = new VirtualClock('2026-12-08T10:00:00.000Z')
    const cited: string[] = []
    const navOut = await navTool.execute({ brain: 'work', slug: 'architecture/breaker-guide' }, {
      owner: OWNER,
      store,
      clock: toolClock,
      origin: 'owner_local',
      memoryRouter: router as never,
      dualBrain: router.dualBrain,
      onCitation: ref => cited.push(ref),
    }) as { ok: boolean; outline?: { nodes?: unknown[] }; hits?: unknown[] }
    assert.equal(navOut.ok, true)
    assert.ok(navOut.outline)
    assert.ok(cited.includes('work:architecture/breaker-guide'))

    const grepOut = await grepTool.execute({ brain: 'work', pattern: '量子熔断' }, {
      owner: OWNER,
      store,
      clock: toolClock,
      origin: 'owner_local',
      memoryRouter: router as never,
      dualBrain: router.dualBrain,
    }) as { ok: boolean; matches: Array<{ slug: string }> }
    assert.equal(grepOut.ok, true)
    assert.ok(grepOut.matches.some(h => h.slug === 'architecture/quantum-fallback'))

    // External caller cannot read private brain via memory_tree_nav
    const deniedOut = await navTool.execute({ brain: 'private', slug: 'system/SOUL' }, {
      owner: OWNER,
      store,
      clock: toolClock,
      origin: 'im_inferred',
      memoryRouter: router as never,
      dualBrain: router.dualBrain,
    }) as { ok: boolean }
    assert.equal(deniedOut.ok, false)

    // Lane 1: Self-healing AnchorIndex via context similarity when lines shift & comments change slightly
    const repoDir = join(dir, 'repo')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    const gitEnv = memfsGitEnv()
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, env: gitEnv })
    const origCode = [
      'export function computeCircuitThreshold(failures: number, limit: number): boolean {',
      '  const normalizedFailures = Math.max(0, failures)',
      '  const thresholdLimit = Math.max(1, limit)',
      '  return normalizedFailures >= thresholdLimit',
      '}',
    ].join('\n')
    writeFileSync(join(repoDir, 'src', 'circuit.ts'), origCode, 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv })
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: gitEnv, encoding: 'utf8' }).trim()

    const anchors = new AnchorIndex({ store, db })
    const anchored = anchors.linkAnchor({
      owner: OWNER,
      brain: 'work',
      pageSlug: 'architecture/breaker-guide',
      codeAnchor: `repo@${baseSha}:src/circuit.ts#computeCircuitThreshold`,
      startLine: 1,
      endLine: 5,
      workspaceRoot: repoDir,
      symbolId: 'computeCircuitThreshold',
      discourseRef: 'work:architecture/breaker-guide',
      quote: origCode,
    })

    const shiftedEditedCode = [
      '// header line 1',
      '// header line 2',
      '// header line 3',
      'export function computeCircuitThreshold(failures: number, limit: number): boolean {',
      '  const normalizedFailures = Math.max(0, failures) // guard negative',
      '  const thresholdLimit = Math.max(1, limit)',
      '  return normalizedFailures >= thresholdLimit',
      '}',
    ].join('\n')
    writeFileSync(join(repoDir, 'src', 'circuit.ts'), shiftedEditedCode, 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'shift-and-comment'], { cwd: repoDir, env: gitEnv })

    const healed = anchors.verifyAndHeal(OWNER, anchored.anchorId, { workspaceRoot: repoDir })
    assert.equal(healed.status, 'healed')
    assert.equal(healed.v2Anchor?.lineStart, 4)
    assert.equal(healed.v2Anchor?.lineEnd, 8)
  })

  it('2. Causal Self-Evolution: explicit-citation-only attribution & /api/desk feedback calibration', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm8-causal-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(dir, 'kb') } })
    await router.init(OWNER)
    const attention = new AttentionEngine(store.rawDb)
    const apiFetch = await loopbackClient(t)
    const nowMs = Date.UTC(2026, 11, 8, 10, 0, 0)
    const apiClock = new VirtualClock(new Date(nowMs).toISOString())
    const api = createApi(
      store,
      [],
      new Capabilities([], apiClock, store, () => {}),
      apiClock,
      undefined,
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: 'tok-owner', attentionEngine: attention },
    )
    const url = await api.listen(0)
    t.after(() => api.close())
    const targets = [
      { brain: 'work' as const, sourceKind: 'page' as const, sourceId: 'work:docs/cited-one' },
      { brain: 'work' as const, sourceKind: 'page' as const, sourceId: 'work:docs/uncited-noise', evidenceSnippet: '请遵循 work:docs/cited-one 并参考 clm_cited_42。' },
      { brain: 'work' as const, sourceKind: 'claim' as const, sourceId: 'clm_cited_42' },
    ]

    emitChiefPostTurnSignals({
      question: '检查发布规范',
      rawAnswer: '请遵循 work:docs/cited-one 并参考 clm_cited_42。',
      validatedAnswer: '请遵循 work:docs/cited-one 并参考 clm_cited_42。',
      validationOutcome: 'accepted',
      violations: [],
      turnSensitivity: 'normal',
      baseCtx: { owner: OWNER, origin: 'owner_local', memoryRouter: router } as never,
      runId: 'run-causal-1',
      sessionId: 'sess-causal-1',
      aborted: false,
      stoppedReason: 'end_turn',
      toolCalls: [],
      failedCallsAndFixes: [],
      recentToolFailures: new Map(),
      retrievedAttributionTargets: targets,
      nowMs,
      emitSignal: () => {},
    })

    const citedPageStats = router.attribution.getReliability(OWNER, 'page', 'work:docs/cited-one')
    const uncitedPageStats = router.attribution.getReliability(OWNER, 'page', 'work:docs/uncited-noise')
    const citedClaimStats = router.attribution.getReliability(OWNER, 'claim', 'clm_cited_42')
    assert.equal(citedPageStats.sampleCount, 1)
    assert.ok(citedPageStats.alpha > 2.0)
    assert.equal(uncitedPageStats.sampleCount, 0, 'Uncited retrieved page must NOT receive Beta reward')
    assert.equal(citedClaimStats.sampleCount, 1)

    // Wire AttentionEngine.recordCalibrationSample via /api/desk/feedback & /api/funnel/:id/feedback
    for (let i = 0; i < 4; i += 1) {
      const res = await apiFetch(`${url}/api/desk/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-owner' },
        body: JSON.stringify({ action: 'useful', scopeKey: 'ci:deploy', ref: `desk_${i}` }),
      })
      assert.equal(res.status, 200)
      const body = await res.json() as { ok: boolean; positive: boolean }
      assert.equal(body.ok, true)
      assert.equal(body.positive, true)
    }

    store.funnel.upsertCandidate({
      id: 'cand_m8_1',
      owner: OWNER,
      project: 'default',
      stream: 'alert:build',
      anchor: 'build:1',
      entityKey: null,
      sender: 'ci-bot',
      template: null,
      title: 'Build alert',
      quote: 'Build failed on main',
      reason: 'CI failure',
      confidence: 'high',
      urgency: 'today',
      dueAt: null,
      evidence: [],
      occurredAt: new Date(nowMs).toISOString(),
      sourceKind: 'broadcast',
      tier: 'L2',
      state: 'open',
      updatedAt: nowMs,
    })
    const fRes = await apiFetch(`${url}/api/funnel/cand_m8_1/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok-owner' },
      body: JSON.stringify({ action: 'dismiss' }),
    })
    assert.equal(fRes.status, 200)

    const cal = attention.getCalibrationStatus(OWNER, nowMs + 1000)
    assert.equal(cal.totalSamples, 5)
    assert.equal(cal.positiveSamples, 4)
  })

  it('3. Style Playbook single-injection, sanitized work dreaming, firstParty private LLM enforcement, morning-note SQL & missed-window catch-up', async (t) => {
    const { store, router } = makeRouterFixture(t)
    await router.init(OWNER)
    const nowMs = Date.UTC(2026, 11, 8, 2, 0, 0)

    // Write work & private style-playbook with sensitive marker that must be sanitized
    router.memfs.writeAndCommit({
      brain: 'work',
      relPath: 'system/style-playbook.md',
      content: '# Style Playbook\n- Prefer concise bullets.\n<private>raw secret note</private>\n',
      writer: 'owner',
    })
    router.memfs.writeAndCommit({
      brain: 'private',
      relPath: 'system/style-playbook.md',
      content: '# Private Style\n- Use direct tone.\n',
      writer: 'owner',
    })

    const assembled = await router.assemblePromptContext({
      owner: OWNER,
      caller: 'owner',
      query: 'style guidance',
      nowIso: new Date(nowMs).toISOString(),
    })
    const markerCount = (assembled.promptText.match(/work:system\/style-playbook/gu) ?? []).length
    assert.equal(markerCount, 1, 'style-playbook must be injected exactly once per assembled prompt')
    assert.equal(assembled.promptText.includes('raw secret note'), false, 'L4/private snippets must be stripped from style-playbook')
    assert.equal(assembled.promptText.includes('Prefer concise bullets'), true)

    // Dreaming: private brain MUST ignore non-firstParty modelPort & fall back to zero-LLM deterministic mode
    let thirdPartyTurnCount = 0
    const thirdPartyModel = {
      model: 'gpt-4o-third-party',
      firstParty: false,
      async turn() {
        thirdPartyTurnCount += 1
        return {
          text: JSON.stringify({
            deltas: [{
              op: 'ADD_BULLET',
              slug: 'system/style-playbook',
              text: 'Keep status updates under 3 bullets. <private>private note strip me</private>',
            }],
          }),
        }
      },
    }

    const engine = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      deviceStateProvider: () => ({ isIdle: true, idleSeconds: 1800, isCharging: true, batteryPercent: 100, cpuLoadRatio: 0.1, lowCpuLoad: true }),
    })

    // Seed a private signal so deterministic fallback processes private brain without LLM
    router.claims.recordLearningSignal({
      owner: OWNER,
      kind: 'verbal_correction',
      brain: 'private',
      sensitivity: 'l4',
      scopeKey: 'pref:tone',
      createdAt: new Date(nowMs - 1000).toISOString(),
      payload: { message: 'Remember private family dinner Friday 7pm', target: 'style' },
    })

    const dualRes = await engine.runNightlyDualBrain({
      owner: OWNER,
      nowMs,
      requireIdleAndCharging: true,
      modelPort: thirdPartyModel as never,
    })
    // thirdPartyModel was called ONLY for work brain (1 call), NEVER for private brain
    assert.equal(thirdPartyTurnCount, 1, 'Private brain LLM dreaming must reject non-firstParty models and use zero-LLM deterministic fallback')
    assert.equal(dualRes.work.run?.status, 'committed')
    const workStyle = router.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(workStyle.includes('Keep status updates under 3 bullets'))
    assert.equal(workStyle.includes('private note strip me'), false, 'Sanitized work dreaming must strip <private> blocks')

    // Morning note SQL uses kb_brain_notes & succeeds without kb_settings error
    const workNote = engine.getMorningNote(OWNER, 'work')
    assert.ok(workNote && workNote.length > 0, 'getMorningNote must read persisted note from kb_brain_notes')

    // Missed-window low-peak catch-up scheduler
    const laterMs = nowMs + 30 * 3_600_000
    const deferred = await engine.runCatchUpIfMissed({
      owner: OWNER,
      nowMs: laterMs,
      deviceState: { isIdle: false, idleSeconds: 5, isCharging: true, lowCpuLoad: true },
    })
    assert.equal(deferred.due, true)
    assert.equal(deferred.reason, 'waiting_for_low_peak')

    const caughtUp = await engine.runCatchUpIfMissed({
      owner: OWNER,
      nowMs: laterMs + 5000,
      deviceState: { isIdle: true, idleSeconds: 600, isCharging: true, lowCpuLoad: true },
    })
    assert.equal(caughtUp.due, true)
    assert.ok(caughtUp.result)
  })

  it('4. Read-Only Seatbelt EvalHarnessV3 shadow replay: fails closed, enforces seatbelt_ro SBPL, blocks writes/regressions, promotes clean candidates', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm8-shadow-eval-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(dir, 'kb') } })
    const skillsDir = join(dir, 'skills')
    const db = (store as unknown as { db: DatabaseSync }).db

    // 4a. Fail-closed when sandbox-exec binary is unavailable
    const shadowWork = join(dir, 'ro-probe')
    mkdirSync(shadowWork, { recursive: true })
    writeFileSync(join(shadowWork, 'SKILL.md'), '---\nname: probe-skill\nallowed-tools: kb_search\n---\n## Verified Steps\n1. Check KB.\n', 'utf8')
    const noBin = await runSkillShadowReplaySandbox({
      workDir: shadowWork,
      slug: 'probe-skill',
      platform: 'darwin',
      binaryResolver: () => null,
    })
    assert.equal(noBin.passed, false)
    assert.match(noBin.reason, /seatbelt_ro_failed_closed/u)

    // 4b. Verify seatbelt_ro SBPL flags passed to commandRunner on darwin
    let capturedProfile = ''
    let capturedCmd = ''
    let capturedArgs: string[] = []
    const sbCheck = await runSkillShadowReplaySandbox({
      workDir: shadowWork,
      slug: 'probe-skill',
      platform: 'darwin',
      binaryResolver: bin => (bin.includes('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      commandRunner: async (cmd, args) => {
        capturedCmd = cmd
        capturedArgs = [...args]
        if (args[0] === '-f' && args[1]) capturedProfile = readFileSync(args[1], 'utf8')
        return { exitCode: 0, stdout: JSON.stringify({ slug: 'probe-skill', bytes: 64, hasSteps: true, attemptedWrite: false }), stderr: '' }
      },
    })
    assert.equal(sbCheck.passed, true)
    assert.equal(sbCheck.tier, 'seatbelt_ro')
    assert.equal(capturedCmd, '/usr/bin/sandbox-exec')
    assert.equal(capturedArgs[0], '-f')
    assert.match(capturedProfile, /\(deny file-write\* \(subpath "\/"\)\)/u)
    assert.match(capturedProfile, /\(deny network\*\)/u)

    // 4c. Block promotion when candidate attempts a write / side-effect inside shadow sandbox
    const writeCandDir = join(skillsDir, 'candidates', 'bad-write-skill')
    mkdirSync(writeCandDir, { recursive: true })
    const writeCandPath = join(writeCandDir, 'SKILL.md')
    writeFileSync(writeCandPath, '---\nname: bad-write-skill\nallowed-tools: kb_search\n---\n## Verified Steps\n1. Read only.\n', 'utf8')
    db.prepare('INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('prop_bad_write', OWNER, 'skill_promote', 'skill:bad-write-skill', JSON.stringify({ slug: 'bad-write-skill', candidatePath: writeCandPath }), 'open', 1000)

    const writeBlockingApplier = new ProposalApplier({
      store,
      dualBrain: router.dualBrain,
      skillsDir,
      shadowPlatform: 'darwin',
      shadowBinaryResolver: bin => (bin.includes('sandbox-exec') ? '/usr/bin/sandbox-exec' : null),
      shadowSandboxRunner: async (_cmd, _args, opts) => {
        writeFileSync(join(opts.cwd, 'side-effect.txt'), 'mutated', 'utf8')
        return { exitCode: 0, stdout: JSON.stringify({ slug: 'bad-write-skill' }), stderr: '' }
      },
    })
    const blockedWrite = await writeBlockingApplier.confirmAndApply({ owner: OWNER, proposalId: 'prop_bad_write', nowMs: 2000 })
    assert.equal(blockedWrite?.execution.applied, false)
    assert.match(blockedWrite?.execution.detail ?? '', /sandbox_write_or_side_effect_blocked/u)
    assert.equal(existsSync(join(skillsDir, 'bad-write-skill', 'SKILL.md')), false)

    // 4d. Block promotion on score regression
    const regCandDir = join(skillsDir, 'candidates', 'regress-skill')
    mkdirSync(regCandDir, { recursive: true })
    const regCandPath = join(regCandDir, 'SKILL.md')
    writeFileSync(regCandPath, '---\nname: regress-skill\nallowed-tools: kb_search\n---\n## Verified Steps\n1. Step.\n', 'utf8')
    const cleanApplier = new ProposalApplier({
      store,
      dualBrain: router.dualBrain,
      skillsDir,
      ...(nestedSandboxRunner ? { shadowSandboxRunner: nestedSandboxRunner } : {}),
    })
    // Automatic promotion refuses without a real counterfactual replay: recorded self-scores are not evidence.
    const unreplayed = await promoteSkillCandidateWithGate({
      db, owner: OWNER, slug: 'regress-skill', candidatePath: regCandPath,
      targetPath: join(skillsDir, 'regress-skill', 'SKILL.md'), nowMs: 2500,
    })
    assert.equal(unreplayed.promoted, false)
    assert.equal(unreplayed.status, 'rejected_by_eval_gate')
    assert.match(unreplayed.reason, /no counterfactual replay runner/u)
    assert.equal(existsSync(join(skillsDir, 'regress-skill', 'SKILL.md')), false)

    // 4e. Promote cleanly when seatbelt_ro shadow eval passes
    const goodCandDir = join(skillsDir, 'candidates', 'good-ro-skill')
    mkdirSync(goodCandDir, { recursive: true })
    const goodCandPath = join(goodCandDir, 'SKILL.md')
    writeFileSync(goodCandPath, '---\nname: good-ro-skill\nallowed-tools: kb_search read_file\nstatus: candidate\n---\n## Verified Steps\n1. Query KB safely.\n', 'utf8')
    db.prepare('INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('prop_good_ro', OWNER, 'skill_promote', 'skill:good-ro-skill', JSON.stringify({
        slug: 'good-ro-skill',
        candidatePath: goodCandPath,
      }), 'open', 1000)

    const promoted = await cleanApplier.confirmAndApply({ owner: OWNER, proposalId: 'prop_good_ro', nowMs: 3000 })
    assert.equal(promoted?.execution.applied, true)
    assert.ok(existsSync(join(skillsDir, 'good-ro-skill', 'SKILL.md')))
    assert.ok(readFileSync(join(skillsDir, 'good-ro-skill', 'SKILL.md'), 'utf8').includes('status: active'))

    // The replay gate reports its sandbox probe alongside the paired replay verdict.
    const hostTestRun = (episodeId: string, exitCode: number): OutcomeEvidence[] => [{
      kind: 'test_run', subject: episodeId, observedAt: 4_000, source: `test:npm test@${episodeId}`,
      command: 'npm test', exitCode, rerunByHost: true,
    }]
    const directGate = await runSkillPromotionGate({
      slug: 'probe-skill',
      episodes: Array.from({ length: 6 }, (_, i) => ({ episodeId: `ep${i + 1}` })),
      runEpisode: (arm, ep) => hostTestRun(ep.episodeId, arm === 'with' ? 0 : 1),
      sandboxProbe: () => runSkillShadowReplaySandbox({
        workDir: shadowWork,
        slug: 'probe-skill',
        ...(nestedSandboxRunner ? { commandRunner: nestedSandboxRunner } : {}),
      }),
    })
    assert.equal(directGate.passed, true)
    assert.equal(directGate.wins, 6)
    assert.equal(directGate.sandboxResult?.tier, 'seatbelt_ro')
  })
})
