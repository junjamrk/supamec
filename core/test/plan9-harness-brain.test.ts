import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'
import { deflateSync } from 'node:zlib'
import { z } from 'zod'
import { handleSuperAgentRoute, type SuperAgentApiDeps } from '../api/agent-routes.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { ContextAssembler, resolveChiefTurnToolsAndIndexes } from '../chief/context-assembler.ts'
import { scopeChiefContext } from '../chief/dispatch.ts'
import { classifyChiefIntent, evaluateChiefBeforeToolCall, IntentRouter } from '../chief/intent-router.ts'
import { collectAcpSessionToolEvents } from '../chief/stages/loop-execution.ts'
import { createClueChiefTools } from '../chief/tools/desk-tools.ts'
import { createHarnessChiefTools } from '../chief/tools/harness-tools.ts'
import { toModelToolSpecs } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { HarnessAgentLoop } from '../harness/agent-loop.ts'
import { seedChiefSpec } from '../harness/chief-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { defaultAssistantDescription, hasHelperBinding } from '../harness/helper-spec.ts'
import { reviewChildWork } from '../harness/verifier-evidence.ts'
import { readShareableAboutYouMarkdown, syncShareableAboutYouToWorkBrain } from '../knowledge/about-you.ts'
import { buildDistilledSkillCandidates, distillSkillCandidatesAsync, loadRefinedSkillMarkdownFromDb } from '../knowledge/curator/skill-distiller.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { EvolutionService } from '../knowledge/evolution/service.ts'
import { buildChiefFixedTurnContextEnvelope, formatChiefFixedTurnContextPrompt } from '../knowledge/fixed-context-data.ts'
import { containsSecret, convertDocument } from '../knowledge/ingest/document.ts'
import { extractPdfDocument } from '../knowledge/ingest/pdf.ts'
import { MemoryRouter } from '../knowledge/memory/router.ts'
import { nightlyScope } from '../knowledge/nightly-scope.ts'
import { PreferenceView } from '../knowledge/preferences/view.ts'
import { scopePrefix } from '../knowledge/scope.ts'
import { formatSessionAttachedDocumentsPrompt, indexDocument, listDocuments } from '../knowledge/scoped-documents.ts'
import { learningCodingHooks } from '../learning/coding-hooks.ts'
import { ReplayCoordinator, runRecordedSkillEpisode, type SkillPublisher } from '../learning/replay-coordinator.ts'
import { LearningService } from '../learning/service.ts'
import { dispatchTasks } from '../perception/clues/task-dispatch.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { SkillLoader } from '../skills/loader.ts'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import { Store } from '../storage/store.ts'
import { fingerprint, TaskLines } from '../storage/task-lines.ts'
import { runMemoryBenchmarkComparison } from '../tools/eval/memory-bench.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const OWNER = 'owner'
const TOKEN = 'owner-secret-token-plan9'

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { env, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# Test Repo\n', 'utf8')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-repo', scripts: { test: 'true' } }), 'utf8')
  execFileSync('git', ['-C', dir, 'add', '.'], { env, stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { env, stdio: 'ignore' })
}

function makeSimplePdf(text: string): Uint8Array {
  const compressed = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text.replace(/([()\\])/gu, '\\$1')}) Tj ET`, 'latin1'))
  const head = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`, 'latin1')
  return new Uint8Array(Buffer.concat([head, compressed, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')]))
}

function makeReversedMultiFontIndirectKidsPdf(): Uint8Array {
  // /F1 has ToUnicode (<0041> -> α); /F2 has NO ToUnicode so <42> must decode as plain 'B' (never inheriting /F1's CMap!); /Kids is indirect object 11 0 R!
  const cmap1 = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0001> <FFFF> endcodespacerange 1 beginbfchar <0041> <03B1> endbfchar endcmap end end'
  const [p1, p2, c1] = ['BT /F1 12 Tf (PageOne ) Tj <0041> Tj /F2 12 Tf <42> Tj ET', 'BT /F2 12 Tf (PageTwo ) Tj <42> Tj ET', cmap1].map(s => deflateSync(Buffer.from(s, 'latin1')))
  const flate = (n: number, b: Buffer) => Buffer.concat([Buffer.from(`${n} 0 obj\n<< /Filter /FlateDecode /Length ${b.length} >>\nstream\n`, 'latin1'), b, Buffer.from('\nendstream\nendobj\n', 'latin1')])
  return new Uint8Array(Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids 11 0 R /Count 2 >>\nendobj\n11 0 obj\n[4 0 R 3 0 R]\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 7 0 R >>\nendobj\n4 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F2 6 0 R >> >> /Contents 8 0 R >>\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /ToUnicode 9 0 R >>\nendobj\n6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1'),
    flate(7, p1!), flate(8, p2!), flate(9, c1!), Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
  ]))
}

async function callApi(deps: SuperAgentApiDeps, method: string, rawUrl: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
  const req = Object.assign(Readable.from(payload.length > 0 ? [payload] : []), {
    method, url: rawUrl, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:7788', origin: 'http://127.0.0.1:7788', authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) },
  }) as unknown as IncomingMessage
  let status = 200
  const chunks: Buffer[] = []
  const res = {
    writeHead(code: number) { status = code; return this }, setHeader() { return this },
    write(c: Buffer | string) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true },
    end(c?: Buffer | string) { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return this },
  } as unknown as ServerResponse
  const parsedUrl = new URL(rawUrl, 'http://127.0.0.1:7788')
  const handled = await handleSuperAgentRoute(req, res, parsedUrl.pathname.split('/').map(p => decodeURIComponent(p)), parsedUrl, { owner: OWNER, token: TOKEN, canView: () => true }, deps)
  assert.equal(handled, true, `Route not handled: ${method} ${rawUrl}`)
  const text = Buffer.concat(chunks).toString('utf8')
  return { status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
}

describe('Plan-to-Nine Track G & I · Dynamic Harness Orchestrator, Closed-Loop Skills & Sovereign Brain', () => {
  it('G1 + G3 + G4 + G6: Native mat_* DAG + finish HOST_FACTS gate, accept_edits worktree confinement, pause/resume queue drain & HTTP Cockpit', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-g1-g6-'))
    const store = new Store(':memory:')
    const clock = new VirtualClock(new Date('2026-12-24T00:00:00Z'))
    ensureBrainMemoryControlsSchema(store.rawDb)
    try {
      const repoDir = join(tmp, 'repo')
      initTempGitRepo(repoDir)

      let skipWriteOnNextWorktree = false
      let emitFinishCall = false
      const engine = new HarnessEngine({
        store: store.harness, appStore: store,
        workspace: { owner: OWNER, root: () => repoDir },
        modelPort: {
          model: 'test/internal-v1',
          async turn(req) {
            const hasFinish = (req.tools ?? []).some(t => t.name === 'finish')
            const alreadyCalledTool = req.messages.some(m => m.role === 'tool')
            if (emitFinishCall && hasFinish && !alreadyCalledTool) {
              return {
                text: '', model: 'test/internal-v1',
                toolCalls: [{ callId: 'fc_1', name: 'finish', argumentsJson: JSON.stringify({ status: 'ok' }) }],
                latencyMs: 3, usage: { inputTokens: 80, outputTokens: 20, cachedInputTokens: 0, totalTokens: 100 },
              }
            }
            const last = req.messages.at(-1)
            const textPrompt = typeof (last && 'content' in last ? last.content : '') === 'string' ? String((last as { content: string }).content) : ''
            await new Promise(r => setTimeout(r, 10))
            return {
              text: `Completed: ${textPrompt.slice(0, 60)}`, model: 'test/internal-v1', toolCalls: [], latencyMs: 4,
              usage: { inputTokens: 100, outputTokens: 30, cachedInputTokens: 0, totalTokens: 130 },
            }
          },
        },
      })
      assert.equal(engine.maxConcurrentSessions, 16)

      const origPrep = (engine as unknown as { core: import('../harness/types.ts').HarnessCoreState }).core.worktreePreparer
      ;(engine as unknown as { core: { worktreePreparer: typeof origPrep } }).core.worktreePreparer = (opts) => {
        const wt = origPrep(opts)
        if (!skipWriteOnNextWorktree && wt.usedGitWorktree) {
          writeFileSync(join(wt.worktreePath, 'README.md'), `# Test Repo\nverified:${opts.sessionId}\n`, 'utf8')
        }
        return wt
      }

      // G4/G7: Canonical `accept_edits` permission creates writable `worktree` assistant (`#4`)
      const spec = store.harness.upsertAgentSpec({ specId: 'spec_builder', owner: OWNER, name: 'Builder', role: 'engineer', runtimeId: 'internal', model: '', defaultCwd: repoDir, sandboxTier: 'seatbelt_rw', workspacePermission: 'accept_edits' })
      assert.equal(hasHelperBinding(spec), true)
      assert.equal(spec.workspaceMode, 'worktree')
      assert.ok(spec.description?.includes('isolated Git worktree'))
      const renamed = store.harness.upsertAgentSpec({ specId: 'spec_builder', owner: OWNER, name: 'Builder', role: 'reviewer', runtimeId: 'internal', model: '', defaultCwd: repoDir, sandboxTier: 'seatbelt_rw', workspacePermission: 'accept_edits' })
      assert.ok(renamed.description?.includes('reviewer'))

      // G1: Native `mat_*` card IDs + `frameId` + `inboxSourceRuntime.matterLedger` fallback + `order`/`wait` DAG (`#3`)
      const [cardA, cardB, cardC, baseVersion] = ['mat_step_a', 'mat_step_b', 'mat_step_c', fingerprint(['b', 'v1'])]
      let boardState = 'open'
      ;(store.context.services as { inboxSourceRuntime?: unknown }).inboxSourceRuntime = {
        matterLedger: {
          listMatters: (_o: string, f?: { clueFrameId?: string }) =>
            boardState === 'done' || (f?.clueFrameId && f.clueFrameId !== 'clue_rel') ? [] : [
              { matterId: cardA, title: 'Step A', status: 'pending_owner', clueFrameId: 'clue_rel' },
              { matterId: cardB, title: 'Step B', status: 'pending_owner', clueFrameId: 'clue_rel' },
              { matterId: cardC, title: 'Step C', status: 'waiting_other', clueFrameId: 'clue_rel' },
            ],
          listRelations: () => [{ fromMatterId: cardA, toMatterId: cardB, kind: 'order' }, { fromMatterId: cardB, toMatterId: cardC, kind: 'wait' }],
          evaluateReadiness: (_o: string, id: string) => ({ matterId: id, canStart: id !== cardC, waitingOnMatterIds: id === cardC ? [cardB] : [], predecessorOrderMatterIds: [], conflictMatterIds: [] }),
        },
      }
      const loadBoard = async () => ({
        version: baseVersion, needsOwner: [] as string[],
        cards: boardState === 'done' ? [] : [
          { id: cardA, title: 'Step A', readiness: 'ready' as const, waitingFor: [] as string[], unverifiedWait: false, frameId: 'clue_rel' },
          { id: cardB, title: 'Step B', readiness: 'ready' as const, waitingFor: [] as string[], unverifiedWait: false, frameId: 'clue_rel' },
          { id: cardC, title: 'Step C', readiness: 'waiting' as const, waitingFor: [cardB], unverifiedWait: false, frameId: 'clue_rel' },
        ],
        lines: [{ from: cardA, to: cardB, kind: 'order' as const }, { from: cardB, to: cardC, kind: 'wait' as const }],
      })

      const receipt = await dispatchTasks(store, engine, OWNER, { requestId: '11111111-1111-4111-8111-111111111111', baseVersion, frameId: 'clue_rel', assistantId: spec.specId }, clock.now(), loadBoard as never)
      assert.equal(receipt.tasks.length, 3)
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline && !store.harness.listTasks(receipt.runId).every(t => t.status === 'done')) await new Promise(r => setTimeout(r, 25))
      assert.ok(store.harness.listTasks(receipt.runId).every(t => t.status === 'done'))
      boardState = 'done'
      const replayReceipt = await dispatchTasks(store, engine, OWNER, { requestId: '11111111-1111-4111-8111-111111111111', baseVersion, frameId: 'clue_rel', assistantId: spec.specId }, clock.now(), loadBoard as never)
      assert.equal(replayReceipt.runId, receipt.runId)
      delete (store.context.services as { inboxSourceRuntime?: unknown }).inboxSourceRuntime

      // `#2`: Structured `finish` contract on writable task WITHOUT diff MUST NOT bypass HOST_FACTS!
      skipWriteOnNextWorktree = true
      emitFinishCall = true
      const unverifiedRun = engine.startRun({ owner: OWNER, title: 'Finish HOST_FACTS Gate', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: repoDir, sandboxTier: 'seatbelt_ro' } })
      const unverifiedBatch = await engine.spawn({
        runId: unverifiedRun.run.runId, parentSessionId: unverifiedRun.rootSession!.sessionId, source: 'agent', agentSpecId: spec.specId, mode: 'tasks', autoStart: false,
        tasks: [{ taskId: 't_write_empty', title: 'Finish without diff', dependsOn: [] }, { taskId: 't_downstream', title: 'Must stay locked', dependsOn: ['t_write_empty'] }],
      })
      skipWriteOnNextWorktree = false
      await engine.launchSession(unverifiedBatch.sessions[0]!.sessionId, { prompt: 'Call finish without writing files', assignedTaskId: 't_write_empty', outputSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } })
      await engine.waitForSessionIdle(unverifiedBatch.sessions[0]!.sessionId, 3_000)
      emitFinishCall = false
      assert.equal(store.harness.getSession(unverifiedBatch.sessions[0]!.sessionId)!.state, 'blocked')
      assert.match(store.harness.getSession(unverifiedBatch.sessions[0]!.sessionId)!.blockedReason ?? '', /HOST_FACTS verification missing/u)
      assert.notEqual(store.harness.getTask('t_write_empty')!.status, 'done')
      assert.equal(store.harness.getTask('t_downstream')!.status, 'open')

      // Writable non-git fail-closed across BOTH `inherit` and `microvm` (`#107.1`)
      const nonGitDir = join(tmp, 'non-git-folder')
      mkdirSync(nonGitDir, { recursive: true })
      const nonGitRun = engine.startRun({ owner: OWNER, title: 'Non-Git Fail Closed', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: nonGitDir, sandboxTier: 'seatbelt_rw' } })
      for (const wm of ['inherit', 'microvm'] as const) {
        await assert.rejects(
          () => engine.spawn({ runId: nonGitRun.run.runId, parentSessionId: nonGitRun.rootSession!.sessionId, mode: 'single', role: 'engineer', sandboxTier: 'seatbelt_rw', workspaceMode: wm, prompt: 'Mutate outside git worktree' }),
          (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'sandbox_violation',
        )
      }

      // `#5` + `#9`: Concurrency=1 slot admission + paused-run queued launch drains cleanly on resumeRun without "already executing"
      let activeConcurrent = 0
      let maxObservedConcurrent = 0
      const serialEngine = new HarnessEngine({
        store: store.harness, appStore: store, maxConcurrentSessions: 1,
        workspace: { owner: OWNER, root: () => repoDir },
        modelPort: {
          model: 'test/serial',
          async turn(req) {
            activeConcurrent += 1
            maxObservedConcurrent = Math.max(maxObservedConcurrent, activeConcurrent)
            await new Promise(r => setTimeout(r, 20))
            activeConcurrent -= 1
            const msg = String((req.messages.at(-1) as { content?: string })?.content ?? '')
            return { text: `ok:${msg}`, model: 'test/serial', toolCalls: [], latencyMs: 5, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, totalTokens: 15 } }
          },
        },
      })
      const serialRun = serialEngine.startRun({ owner: OWNER, title: 'Serial Cap 1', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: repoDir, sandboxTier: 'seatbelt_ro' } })
      await serialEngine.pauseRun(serialRun.run.runId, 'Hold')
      const sBatch = await serialEngine.spawn({ runId: serialRun.run.runId, parentSessionId: serialRun.rootSession!.sessionId, mode: 'n', count: 3, role: 'researcher', sandboxTier: 'seatbelt_ro', autoStart: false })
      await Promise.all(sBatch.sessions.map((s, i) => serialEngine.launchSession(s.sessionId, { prompt: `Slice-${i}` })))
      await serialEngine.resumeRun(serialRun.run.runId)
      await Promise.all(sBatch.sessions.map(s => serialEngine.waitForSessionIdle(s.sessionId, 3_000)))
      assert.equal(maxObservedConcurrent, 1)
      assert.ok(sBatch.sessions.every((s, i) => store.harness.getSession(s.sessionId)?.summary?.includes(`ok:Slice-${i}`)))

      // HTTP `/api/harness/runs/:id/{cockpit,pause,resume,budget}` & writable `POST /api/harness/specs` contract (`#107.5b`)
      const apiDeps: SuperAgentApiDeps = { store, clock, caps: {} as never, owner: OWNER, authToken: TOKEN, harness: engine }
      const httpSpecRes = await callApi(apiDeps, 'POST', '/api/harness/specs', { spec_id: 'http_writer', name: 'HTTP Writer', role: 'coder', runtime_id: 'internal', workspace_permission: 'accept_edits' })
      assert.equal(httpSpecRes.status, 200)
      assert.equal((httpSpecRes.json.spec as { sandboxTier: string }).sandboxTier, 'seatbelt_rw')
      const ckRun = engine.startRun({ owner: OWNER, title: 'HTTP Cockpit Run', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: repoDir, sandboxTier: 'seatbelt_ro' } })
      const rid = ckRun.run.runId
      assert.equal((await callApi(apiDeps, 'POST', `/api/harness/runs/${rid}/pause`, { reason: 'Audit' })).status, 200)
      assert.equal(((await callApi(apiDeps, 'GET', `/api/harness/runs/${rid}/cockpit`)).json.cockpit as { stage: string }).stage, 'paused')
      assert.equal((await callApi(apiDeps, 'POST', `/api/harness/runs/${rid}/resume`, {})).status, 200)
      store.harness.recordSessionTurnUsage(ckRun.rootSession!.sessionId, { turnsDelta: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 50, totalTokens: 150, costUsd: 1.5 })
      assert.equal(((await callApi(apiDeps, 'POST', `/api/harness/runs/${rid}/budget`, { budgetCeilingUsd: 1.0 })).json.cockpit as { cost: { budgetExceeded: boolean } }).cost.budgetExceeded, true)
      const clearedCost = ((await callApi(apiDeps, 'POST', `/api/harness/runs/${rid}/budget`, { budgetCeilingUsd: null })).json.cockpit as { cost: { budgetCeilingUsd: number | null; budgetExceeded: boolean } }).cost
      assert.equal(clearedCost.budgetCeilingUsd, null)
      assert.equal(clearedCost.budgetExceeded, false)
      await engine.stopRun(rid, 'Done')
      assert.ok((await callApi(apiDeps, 'POST', `/api/harness/runs/${rid}/pause`, {})).status >= 400)
      await serialEngine.shutdownActiveExecutions()
      await engine.shutdownActiveExecutions()
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('G2 + G5 + A3 + A4 + C6: Cached-token engine resume, retry, heartbeat-immune stall detector, HTTP /api/chief/ask 4+1 & sensitivity filter', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-g2-g5-'))
    const store = new Store(':memory:')
    const clock = new VirtualClock(new Date('2026-12-24T01:00:00Z'))
    ensureBrainMemoryControlsSchema(store.rawDb)
    try {
      const repoDir = join(tmp, 'repo')
      initTempGitRepo(repoDir)

      // 1. `#6`: Cached-token discount across BOTH HarnessAgentLoop.resume() AND engine.resumeSession (`prepareSessionBudget`)!
      let turnIdx = 0
      const makeCachedLoop = (abortOnTurn3: boolean) => {
        const loop = new HarnessAgentLoop({
          sessionId: 'sess_cached_resume', model: 'test/cached', systemPrompt: 'Cached prefix',
          durableStore: store.harness, maxTurns: 8, budgetTokens: 32_000,
          modelPort: {
            model: 'test/cached',
            async turn() {
              turnIdx += 1
              return {
                text: turnIdx >= 5 ? 'Done 5 cached turns' : '', model: 'test/cached',
                toolCalls: turnIdx < 5 ? [{ callId: `tc_${turnIdx}`, name: 'ping', argumentsJson: '{}' }] : [],
                latencyMs: 3, usage: { inputTokens: 16_200, cachedInputTokens: 16_000, outputTokens: 250, totalTokens: 16_450 },
              }
            },
          },
          beforeToolCall: async () => { if (abortOnTurn3 && turnIdx === 3) { loop.abort(); return { block: true, reason: 'pause' } } return undefined },
          tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} }, replay: 'safe', execute: async () => ({ ok: true }) }],
        })
        return loop
      }
      const runForLoop = store.harness.createRun({ owner: OWNER, title: 'Cached Resume', budgetTokens: 32_000, nowMs: clock.now().getTime() })
      store.harness.createSession({
        sessionId: 'sess_cached_resume', runId: runForLoop.runId, runtimeId: 'internal', role: 'worker',
        cwd: repoDir, sandboxTier: 'seatbelt_ro', budgetTokens: 32_000, bootEpoch: 'boot_1', nowMs: clock.now().getTime(),
      })
      const part1 = await makeCachedLoop(true).run('Start cached work')
      const part2 = await makeCachedLoop(false).resume()
      assert.equal(part2.stoppedReason, 'completed')
      assert.ok((part1.totalTokens ?? 0) + (part2.totalTokens ?? 0) > 80_000)

      // Persist >80k raw usedTokens (with 80k cachedInputTokens) onto session and verify `engine.resumeSession` does NOT false-block!
      store.harness.recordSessionTurnUsage('sess_cached_resume', { turnsDelta: 5, inputTokens: 81_000, cachedInputTokens: 80_000, outputTokens: 1_250, totalTokens: 82_250 })

      // 2. Transient 503 retries ONCE via resume(), while deterministic "Unknown model" does NOT retry
      let mode: 'transient' | 'deterministic' | 'ok' = 'ok'
      let attempts = 0
      const engine = new HarnessEngine({
        store: store.harness, appStore: store, workspace: { owner: OWNER, root: () => repoDir }, nowMs: () => clock.now().getTime(),
        modelPort: {
          model: 'test/retry',
          async turn() {
            attempts += 1
            if (mode === 'transient' && attempts === 1) throw new Error('503 service temporarily overloaded')
            if (mode === 'deterministic') throw new Error('Unknown model: bad-model-id')
            return { text: 'Recovered cleanly', model: 'test/retry', toolCalls: [], latencyMs: 3, usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60 } }
          },
        },
      })
      await engine.resumeSession('sess_cached_resume', { prompt: 'Follow-up turn on cached session' })
      await engine.waitForSessionIdle('sess_cached_resume', 3_000)
      assert.equal(store.harness.getSession('sess_cached_resume')!.blockedReason, null, 'prepareSessionBudget must discount cached tokens on resume')

      mode = 'transient'; attempts = 0
      const started = engine.startRun({ owner: OWNER, title: 'Retry & Stall', rootSession: { runtimeId: 'internal', role: 'chief_coordinator', cwd: repoDir, sandboxTier: 'seatbelt_rw' } })
      const w1 = (await engine.spawn({ runId: started.run.runId, parentSessionId: started.rootSession!.sessionId, mode: 'single', role: 'engineer', workspaceMode: 'worktree', prompt: 'Unique prompt', autoStart: true })).sessions[0]!
      await engine.waitForSessionIdle(w1.sessionId, 3_000)
      assert.equal(store.harness.getSession(w1.sessionId)!.state, 'waiting')
      assert.equal(store.harness.loadTranscript(w1.sessionId).filter(m => m.role === 'user').length, 1)

      mode = 'deterministic'; attempts = 0
      const w2 = (await engine.spawn({ runId: started.run.runId, parentSessionId: started.rootSession!.sessionId, mode: 'single', role: 'researcher', sandboxTier: 'seatbelt_ro', prompt: 'Deterministic', autoStart: true })).sessions[0]!
      await engine.waitForSessionIdle(w2.sessionId, 3_000)
      assert.equal(attempts, 1)
      assert.equal(store.harness.getSession(w2.sessionId)!.state, 'blocked')

      // 3. `#7`: Synthetic `heartbeat:*` does NOT reset `lastProgressAt` and a session with no process frees `hasLiveExec`; a live silent process keeps running.
      const dummyChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
      dummyChild.unref()
      const liveBuild = store.harness.createSession({
        sessionId: 'sess_live_pid', runId: started.run.runId, parentSessionId: started.rootSession!.sessionId,
        depth: 1, kind: 'worker', runtimeId: 'codex', model: 'codex', role: 'builder',
        workspaceMode: 'inherit', cwd: repoDir, sandboxTier: 'seatbelt_rw', bootEpoch: engine.bootEpoch,
        state: 'running', hasLiveExec: true, pid: dummyChild.pid ?? null, nowMs: clock.now().getTime(),
      })
      const deadOrphan = store.harness.createSession({
        sessionId: 'sess_dead_pid', runId: started.run.runId, parentSessionId: started.rootSession!.sessionId,
        depth: 1, kind: 'worker', runtimeId: 'codex', model: 'codex', role: 'orphan',
        workspaceMode: 'inherit', cwd: repoDir, sandboxTier: 'seatbelt_ro', bootEpoch: engine.bootEpoch,
        state: 'running', hasLiveExec: true, pid: null, nowMs: clock.now().getTime(),
      })
      await clock.advanceBy(120_000)
      ;(engine as unknown as { core: import('../harness/types.ts').HarnessCoreState }).core.recordProgress(deadOrphan.sessionId, 'heartbeat:1')
      engine.detectStalls(started.run.runId)
      assert.equal(store.harness.getSession(liveBuild.sessionId)!.state, 'running')
      assert.equal(store.harness.getSession(deadOrphan.sessionId)!.state, 'blocked', 'heartbeat:* must not mask stalled session')
      assert.equal(store.harness.getSession(deadOrphan.sessionId)!.hasLiveExec, false, 'Stalled session must clear hasLiveExec slot')
      await clock.advanceBy(200_000)
      assert.deepEqual(engine.detectStalls(started.run.runId).quietSessions.map(s => s.sessionId), [liveBuild.sessionId])
      assert.equal(engine.detectStalls(started.run.runId).quietSessions.length, 0, 'one silence is reported once')
      assert.equal(store.harness.getSession(liveBuild.sessionId)!.state, 'running')
      assert.equal(dummyChild.exitCode ?? dummyChild.signalCode, null, 'a live silent build must not be killed')
      dummyChild.kill('SIGKILL')
      store.harness.updateSession(liveBuild.sessionId, { state: 'stopped', hasLiveExec: false, pid: null }, clock.now().getTime())

      writeFileSync(join(repoDir, 'inherit-verified.txt'), 'ok\n', 'utf8')
      const inheritReview = await reviewChildWork((engine as unknown as { core: import('../harness/types.ts').HarnessCoreState }).core, started.run.runId, [deadOrphan.sessionId])
      assert.ok(inheritReview.evidence.some(e => e.kind === 'diff' && e.files.includes('inherit-verified.txt')))

      // 4. Approval gate + ACP sibling isolation + sensitivity filter + HTTP `/api/chief/ask` 4+1 context (`#10`)
      const policyGate = new UnifiedPolicyGate(store.rawDb)
      policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: 'capture_win', effect: 'require_approval' })
      const gateTool = [{ name: 'capture_win', description: 'Cap', inputSchema: {} as never, readOnly: true, execute: () => ({}) }]
      assert.equal((await evaluateChiefBeforeToolCall({
        toolName: 'capture_win', args: { id: 1 }, owner: OWNER, sessionId: started.rootSession!.sessionId, runId: started.run.runId,
        turnTools: gateTool, hasCanonicalQueryKb: true, turnTaintTags: new Set(), policyGate, durableStore: store.harness,
        now: () => clock.now().getTime(), onApprovalBlocked: () => {}, onAbortLoop: () => {},
      }))?.block, true)
      const pending = store.harness.approvals.listPending({ runId: started.run.runId, sessionId: started.rootSession!.sessionId })
      store.harness.approvals.decide(pending[0]!.approvalId, 'approved', clock.now().getTime(), 'ok')
      assert.equal(await evaluateChiefBeforeToolCall({
        toolName: 'capture_win', args: { id: 1 }, owner: OWNER, sessionId: started.rootSession!.sessionId, runId: started.run.runId,
        turnTools: gateTool, hasCanonicalQueryKb: true, turnTaintTags: new Set(), policyGate, durableStore: store.harness,
        now: () => clock.now().getTime(), onApprovalBlocked: () => assert.fail('Must consume grant'), onAbortLoop: () => {},
      }), undefined)

      const preSeq = store.harness.listEvents(started.run.runId).reduce((m, e) => Math.max(m, e.seq), 0)
      store.harness.appendEvent({ runId: started.run.runId, sessionId: w1.sessionId, kind: 'mcp.tool_end', payload: { toolCallId: 'sib_1', toolName: 'sibling_tool', isError: false }, nowMs: clock.now().getTime() })
      store.harness.appendEvent({ runId: started.run.runId, sessionId: started.rootSession!.sessionId, kind: 'mcp.tool_end', payload: { toolCallId: 'own_1', toolName: 'chief_own_tool', isError: false }, nowMs: clock.now().getTime() })
      const acpCalls: Array<{ turn: number; name: string; args: Record<string, unknown>; ok: boolean; elapsedMs: number; summary: string }> = []
      collectAcpSessionToolEvents({ durableStore: store.harness, runId: started.run.runId, sessionId: started.rootSession!.sessionId, afterSeq: preSeq, recordedCallIds: new Set(), toolCalls: acpCalls })
      assert.deepEqual(acpCalls.map(c => c.name), ['chief_own_tool'])

      const secretStream = 'ref:im/chat/conversation/l4_secret_room' as Ref
      const publicStream = 'ref:im/chat/conversation/public_eng' as Ref
      store.rawDb.prepare(`INSERT INTO events(id, stream, kind, data, plain_text, occurred_at, recorded_at) VALUES ('ev_sec', ?, 'message', '{"text":"TOP_SECRET_MERGER"}', 'TOP_SECRET_MERGER', '2026-12-24T01:00:00Z', '2026-12-24T01:00:00Z')`).run(secretStream)
      store.rawDb.prepare(`INSERT INTO events(id, stream, kind, data, plain_text, occurred_at, recorded_at) VALUES ('ev_pub', ?, 'message', '{"text":"PUBLIC_RELEASE_READY"}', 'PUBLIC_RELEASE_READY', '2026-12-24T01:00:00Z', '2026-12-24T01:00:00Z')`).run(publicStream)
      ;(store.context.services as { matterLedger?: unknown }).matterLedger = {
        listMatters: () => [
          { matterId: 'm_pub', title: 'Public Release Plan', status: 'pending_owner', clueFrameId: 'frame_pub', primarySessionId: publicStream, sessionIds: [publicStream] },
          { matterId: 'm_l4', title: 'L4 Secret Acquisition', status: 'pending_owner', clueFrameId: 'frame_l4', primarySessionId: secretStream, sessionIds: [secretStream] },
        ],
        listRelations: () => [{ fromMatterId: 'm_pub', toMatterId: 'm_l4', kind: 'wait' }],
        evaluateReadiness: (_o: string, id: string) => ({
          matterId: id, canStart: false, waitingOnMatterIds: id === 'm_pub' ? ['m_l4'] : [],
          predecessorOrderMatterIds: [], conflictMatterIds: [],
          ...(id === 'm_pub' ? { pausedBecause: '因「L4 Secret Acquisition」未完成而暂缓' } : {}),
        }),
      }
      const inspectClues = createClueChiefTools().find(t => t.name === 'inspect_clue_frames')!
      const extClues = await inspectClues.execute({}, {
        owner: OWNER, origin: 'im_inferred', maxSensitivity: 'normal',
        streamSensitivity: s => (s === secretStream ? 'l4' : 'normal'), excludedStreams: () => [secretStream],
        store, clock, outboundGate: {} as never,
      }) as { cards: Array<{ matterId: string }>; lines: unknown[] }
      assert.deepEqual(extClues.cards.map(c => c.matterId), ['m_pub'])
      assert.equal(extClues.lines.length, 0)
      assert.equal(JSON.stringify(extClues).includes('L4 Secret Acquisition'), false, 'Hidden predecessor title must never leak in pausedBecause')
      assert.equal(buildChiefFixedTurnContextEnvelope({
        owner: OWNER, store, activeStream: secretStream,
        access: { caller: 'external', maxSensitivity: 'normal', streamSensitivity: s => (s === secretStream ? 'l4' : 'normal'), excludedStreams: () => [secretStream] },
      }).envelope.recentMessages.length, 0)

      // `#10`: HTTP `POST /api/chief/ask` forwards `stream` -> Block 4, `counterpartRef` -> Block 2, and `chiefFocus` -> Block 5!
      store.claims.reconcileClaim({ owner: OWNER, brain: 'work', subjectId: 'people/dana-chen', predicate: 'current_role', value: 'SRE Director', trustTag: 'owner_verified', sensitivity: 'normal', sourceRef: 'c:1' })
      let seenChiefPrompt = ''
      const chief = new ChiefAgent({
        model: 'test/chief-http',
        async turn(req) {
          seenChiefPrompt = JSON.stringify(req.messages)
          return { text: 'Ack', model: 'test/chief-http', toolCalls: [], latencyMs: 2, usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 5, totalTokens: 25 } }
        },
      })
      const chiefHttpRes = await callApi(
        { store, clock, caps: {} as never, owner: OWNER, authToken: TOKEN, chief, streamSensitivity: () => 'normal' },
        'POST', '/api/chief/ask',
        { question: 'Status?', stream: publicStream, counterpartRef: 'people/dana-chen', chiefFocus: { kind: 'app', targetId: 'app.stock-desk', title: 'Stock Desk' } },
      )
      assert.equal(chiefHttpRes.status, 200)
      assert.ok(seenChiefPrompt.includes('SRE Director') && seenChiefPrompt.includes('PUBLIC_RELEASE_READY') && seenChiefPrompt.includes('app.stock-desk'))
      delete (store.context.services as { matterLedger?: unknown }).matterLedger

      // 5. G2 + I8 + `#9` seeded Chief default skills visibility
      assert.equal(classifyChiefIntent({ question: '跨多个来源调研架构方案并修改文件' }).mode, 'fast_path')
      assert.equal('shouldSpawn' in new IntentRouter().recommendHarnessPlan(classifyChiefIntent({ question: 'hi' })), false)
      const skillLoader = new SkillLoader({ stateDir: join(tmp, 'state'), home: join(tmp, 'home') })
      const seededChief = seedChiefSpec(store.harness, OWNER, 'test/chief-http', clock.now().getTime())
      assert.equal((await callApi({ store, clock, caps: {} as never, owner: OWNER, authToken: TOKEN, harness: engine }, 'PATCH', `/api/harness/specs/${seededChief.specId}`, { description: 'Updated Chief bio' })).status, 200)
      assert.equal(store.harness.hasConfiguredAgentSkills(seededChief.specId), false, 'Metadata PATCH on Chief must preserve skills_json = NULL')
      const scopedChief = scopeChiefContext({ owner: OWNER, origin: 'owner_local', store, clock, outboundGate: {} as never, skillLoader }, store.harness.getAgentSpec(seededChief.specId), true)
      assert.ok((await scopedChief.baseCtx.skillLoader!.listSkills!()).some(s => s.name === 'dynamic-harness-orchestration'), 'Default seeded Chief must see installed orchestration skills')

      const toolPlane = new UnifiedToolPlane()
      toolPlane.register({
        name: 'computer_use', description: 'GUI', inputSchema: z.object({ action: z.string() }),
        readOnly: false, replay: 'unsafe', toolKind: 'chief', source: 'core',
        category: 'external_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe',
        execute: () => ({ ok: true }),
      })
      const baseTools = createHarnessChiefTools()
      const localTools = await resolveChiefTurnToolsAndIndexes({
        baseTools, baseToolSpecs: toModelToolSpecs(baseTools),
        baseCtx: { owner: OWNER, origin: 'owner_local', store, clock, outboundGate: {} as never, skillLoader },
        toolRegistry: toolPlane, getRunId: () => started.run.runId, turnTaintTags: new Set(),
      })
      assert.equal(localTools.turnTools.some(t => t.name === 'computer_use'), true)
      assert.equal(localTools.turnTools.some(t => t.name === 'harness_spawn'), true, 'harness_spawn must stay executable in turnTools')
      assert.equal(new ContextAssembler().buildStablePrefix({ toolNames: localTools.turnTools.map(t => t.name) }).includes('harness_spawn'), false)
      assert.equal((await resolveChiefTurnToolsAndIndexes({
        baseTools, baseToolSpecs: toModelToolSpecs(baseTools),
        baseCtx: { owner: OWNER, origin: 'im_inferred', store, clock, outboundGate: {} as never },
        toolRegistry: toolPlane, getRunId: () => started.run.runId, turnTaintTags: new Set(),
      })).turnTools.some(t => t.name === 'computer_use'), false)
      assert.ok(defaultAssistantDescription({ name: 'codex', role: 'coder', runtimeId: 'codex' }).includes('Codex'))
      const tl = new TaskLines(store.rawDb, OWNER)
      const [c1, c2, bv] = [fingerprint(['x', '1']), fingerprint(['x', '2']), fingerprint(['v'])]
      tl.edit({ requestId: '22222222-2222-4222-8222-222222222222', baseVersion: bv, action: 'link', from: c1, to: c2, kind: 'wait' }, bv, new Set([c1, c2]), clock.now().getTime())
      assert.equal(tl.list().length, 1)
      await engine.shutdownActiveExecutions()
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('G8 + I8: Strictly disjoint train/holdout trajectory distillation promoted via production runRecordedSkillEpisode & rollback', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-g8-replay-'))
    const store = new Store(':memory:')
    let nowMs = Date.parse('2026-12-24T01:30:00Z')
    const dualBrain = new DualBrainKB({ baseDir: join(tmp, 'brains'), store, nowMs: () => nowMs })
    const memRouter = new MemoryRouter({ store, dualBrain, nowMs: () => nowMs })
    try {
      await memRouter.init(OWNER)
      const stateDir = join(tmp, 'state')
      const learnedDir = join(stateDir, 'skills')
      const skillLoader = new SkillLoader({ stateDir, home: join(tmp, 'home') })
      const publisher: SkillPublisher = {
        publish({ name, markdown, revision }) {
          const dir = join(learnedDir, name)
          mkdirSync(dir, { recursive: true })
          const p = join(dir, 'SKILL.md')
          writeFileSync(p, markdown, 'utf8')
          skillLoader.reload()
          return { revision, path: p }
        },
        rollback(name, _revision, beforeRemoval) {
          beforeRemoval?.()
          rmSync(join(learnedDir, name), { recursive: true, force: true })
          skillLoader.reload()
        },
      }
      const learning = new LearningService({ db: store.rawDb, nowMs: () => nowMs })
      const hooks = learningCodingHooks(learning, { claims: memRouter.claims })

      // Record 7 distinct `(runId, sessionId)` verified episodes -> 1 training run + 6 strictly disjoint held-out episodes!
      for (let i = 1; i <= 7; i += 1) {
        const ctx = { owner: OWNER, runId: `run_ep_${i}`, sessionId: `sess_ep_${i}` }
        const ev = [
          { kind: 'diff' as const, subject: `harness:${ctx.runId}/${ctx.sessionId}`, observedAt: nowMs + i * 100, source: `diff:${i}`, diffIdentity: `d_${i}`, files: [`src/mod_${i}.ts`] },
          { kind: 'test_run' as const, subject: `harness:${ctx.runId}/${ctx.sessionId}`, observedAt: nowMs + i * 100, source: `test:${i}`, command: 'npm test', exitCode: 0, rerunByHost: true as const },
        ]
        hooks.onTurnEvidence?.(ctx, ev)
        if (i === 1) hooks.onTurnEvidence?.(ctx, ev)
      }

      memRouter.claims.recordLearningSignal({
        owner: OWNER, kind: 'harness_trajectory', brain: 'private', sensitivity: 'l4', scopeKey: 'coding:coder',
        payload: { runId: 'run_l4_priv', sessionId: 'sess_l4_priv', goal: 'L4_PRIVATE_TRAJECTORY_MARKER_99', taskCategory: 'code_change', verified: true, verdict: 'verified', outcome: 'success', steps: ['Apply scoped changes inside isolated worktree', 'Verify host test command `npm test` exits 0'], stepCount: 2 },
      })
      const seenComposePrompts: string[] = []
      const drafts = buildDistilledSkillCandidates({ claims: memRouter.claims, owner: OWNER, brain: 'work', db: store.rawDb, nowMs })
      const candidates = await distillSkillCandidatesAsync({
        claims: memRouter.claims, owner: OWNER, brain: 'work', db: store.rawDb, nowMs, includeMarkdown: true, enableHarness2Compose: true,
        triageModel: { model: 'test/triage', async turn(req) { const s = JSON.stringify(req.messages); seenComposePrompts.push(s); const text = (req.instructions ?? '').includes('HARNESS2_PROPOSE') ? '{}' : drafts[0]!.slug; return { text, model: 'test/triage', toolCalls: [], latencyMs: 1, usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, totalTokens: 12 } } } },
      })
      assert.equal(seenComposePrompts.some(p => p.includes('L4_PRIVATE_TRAJECTORY_MARKER_99')), false, 'Harness2 compose must never leak private L4 trajectories')
      assert.ok(loadRefinedSkillMarkdownFromDb(store.rawDb, OWNER, candidates[0]!.slug, drafts[0]!.sourceRunKeys ?? []), 'Refined draft must persist in pack_kv_state')
      assert.equal(candidates.length, 1)
      assert.equal(candidates[0]!.runCount, 7)
      assert.equal(candidates[0]!.state, 'proposed')
      const trainSet = new Set(drafts[0]!.trainingRunKeys ?? [])
      const holdoutKeys = (drafts[0]!.episodes ?? []).map(e => e.runKey)
      assert.equal(trainSet.size, 1)
      assert.equal(holdoutKeys.length, 6)
      assert.equal(holdoutKeys.some(k => trainSet.has(k)), false, 'Held-out replay episodes must have ZERO overlap with training runs')

      // Fail-closed without runner on isolated store
      const noRunnerDb = new Store(':memory:')
      const noRunnerClaims = new MemoryRouter({ store: noRunnerDb, dualBrain, nowMs: () => nowMs }).claims
      const noRunnerHooks = learningCodingHooks(new LearningService({ db: noRunnerDb.rawDb, nowMs: () => nowMs }), { claims: noRunnerClaims })
      for (let i = 1; i <= 7; i += 1) {
        noRunnerHooks.onTurnEvidence?.({ owner: OWNER, runId: `nr_${i}`, sessionId: `ns_${i}` }, [
          { kind: 'diff' as const, subject: `harness:nr_${i}/ns_${i}`, observedAt: nowMs + i, source: `d:${i}`, diffIdentity: `d_${i}`, files: [`src/m_${i}.ts`] },
          { kind: 'test_run' as const, subject: `harness:nr_${i}/ns_${i}`, observedAt: nowMs + i, source: `t:${i}`, command: 'npm test', exitCode: 0, rerunByHost: true as const },
        ])
      }
      assert.equal((await new ReplayCoordinator({
        db: noRunnerDb.rawDb, owner: OWNER, learning: new LearningService({ db: noRunnerDb.rawDb, nowMs: () => nowMs }),
        evolution: new EvolutionService({ db: noRunnerDb.rawDb, owner: OWNER, claimsStore: noRunnerClaims, skillLoader, nowMs: () => nowMs }),
        skillPublisher: publisher, nowMs: () => nowMs,
      }).run()).promoted, 0)
      noRunnerDb.close()

      // Production `runRecordedSkillEpisode` evaluates held-out trajectories out of the box!
      const evoLive = new EvolutionService({ db: store.rawDb, owner: OWNER, claimsStore: memRouter.claims, skillLoader, skillEpisodeRunner: runRecordedSkillEpisode, nowMs: () => nowMs })
      const coordLive = new ReplayCoordinator({ db: store.rawDb, owner: OWNER, learning, evolution: evoLive, skillPublisher: publisher, nowMs: () => nowMs })
      const promotedReport = await coordLive.run()
      assert.equal(promotedReport.promoted, 1)

      const slug = candidates[0]!.slug
      const publishedFile = join(learnedDir, slug, 'SKILL.md')
      assert.equal(existsSync(publishedFile), true)
      assert.ok(readFileSync(publishedFile, 'utf8').includes('status: active'))

      nowMs += 5_000
      const rolled = learning.rollback({ owner: OWNER, generationId: promotedReport.generations[0]!, reason: 'Regression', nowMs })
      assert.equal(rolled.generation.action, 'rollback')
      assert.equal(existsSync(publishedFile), false)
      assert.equal(evoLive.isSkillTombstoned(OWNER, slug, nowMs).tombstoned, true)
      assert.equal((await coordLive.run()).promoted, 0)
    } finally {
      dualBrain.close()
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('I1-I9: Zero-scrape L4/soul isolation, cross-owner documents/* guard, multipart L4 import, FK forget + tombstones, True Pause & Bench uplift', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'plan9-track-i-'))
    const store = new Store(':memory:')
    const clock = new VirtualClock(new Date('2026-12-24T02:00:00Z'))
    let nowMs = clock.now().getTime()
    const dualBrain = new DualBrainKB({ baseDir: join(tmp, 'brains'), store, nowMs: () => nowMs })
    const memRouter = new MemoryRouter({ store, dualBrain, nowMs: () => nowMs })
    const apiDeps: SuperAgentApiDeps = { store, clock, caps: {} as never, owner: OWNER, authToken: TOKEN, dualBrain, memoryRouter: memRouter }

    try {
      // Seed raw owner_memory + owner_memory_revisions FK row BEFORE memRouter.init to verify FK-safe forget & public-only raw read
      store.rawDb.prepare(`INSERT INTO owner_memory(id, owner, section, project, key, value, revision, status, source_ref, updated_at) VALUES ('om_tz', ?, 'user', 'global', 'timezone', 'Asia/Shanghai (UTC+8)', 1, 'active', 'owner_local', ?), ('om_fgt', ?, 'fact', 'global', 'cobalt_note', 'Cobalt Cache legacy note', 1, 'active', 'owner_local', ?), ('om_hist', ?, 'fact', 'global', 'edited_note', 'BenignCurrentNote', 2, 'active', 'owner_local', ?)`).run(OWNER, nowMs, OWNER, nowMs, OWNER, nowMs)
      if (store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='owner_memory_revisions'").get()) {
        store.rawDb.prepare(`INSERT OR IGNORE INTO owner_memory_revisions(memory_id, revision, value, status, source_ref, recorded_at) VALUES ('om_fgt', 1, 'Cobalt Cache legacy note', 'active', 'owner_local', ?), ('om_hist', 1, 'HistoricalSecretRev77', 'active', 'owner_local', ?), ('om_hist', 2, 'BenignCurrentNote', 'active', 'owner_local', ?)`).run(nowMs, nowMs, nowMs)
      }
      await memRouter.init(OWNER)

      // 1. `#11`: Even after memRouter.init overrides store.ownerMemory, `human.md`, `soul.md`, L4 claims & contested claims NEVER leak!
      await dualBrain.writePage({ brain: 'private', slug: 'system/human', title: 'Human', compiledTruth: '- name: Private Cedar\n- safe_locker_note: 49-12-88', sensitivity: 'l4', caller: 'owner', nowMs })
      await dualBrain.writePage({ brain: 'private', slug: 'system/soul', title: 'Soul', compiledTruth: '- inner_vow: Whispering Pine', sensitivity: 'l4', caller: 'owner', nowMs })
      memRouter.claims.reconcileClaim({ owner: OWNER, brain: 'private', subjectId: 'owner', predicate: 'fact', qualifier: 'l4_secret_fact', value: 'HiddenVault77', trustTag: 'owner_verified', sensitivity: 'l4', sourceRef: 'p:l4' })
      await dualBrain.flushBrainWrites()

      const ownerVerifiedRole = memRouter.claims.reconcileClaim({ owner: OWNER, brain: 'work', subjectId: 'owner', predicate: 'role', value: 'Principal Systems Architect', trustTag: 'owner_verified', sensitivity: 'normal', sourceRef: 'owner:manual' }).claim!
      const contestedClaim = memRouter.claims.reconcileClaim({ owner: OWNER, brain: 'work', subjectId: 'owner', predicate: 'preference', qualifier: 'contested_editor', value: 'Emacs Only', trustTag: 'agent_consolidated', sensitivity: 'normal', sourceRef: 'conv:0' }).claim!
      memRouter.claims.updateClaim(OWNER, contestedClaim.claimId, { status: 'contested' })

      await syncShareableAboutYouToWorkBrain({
        owner: OWNER, store, claims: memRouter.claims, dualBrain,
        findings: [
          { subjectId: 'owner', predicate: 'role', value: 'Principal Systems Architect', occurredAtIso: '2026-12-01T00:00:00Z', sourceRef: 'conv:role' },
          { subjectId: 'people/alex-rivera', predicate: 'current_role', value: 'Backend Lead', occurredAtIso: '2026-11-01T00:00:00Z', sourceRef: 'conv:1' },
        ],
        nowMs,
      })
      assert.equal(memRouter.claims.getClaim(OWNER, ownerVerifiedRole.claimId)?.trustTag, 'owner_verified')

      nowMs += 60_000
      const secondSync = await syncShareableAboutYouToWorkBrain({
        owner: OWNER, store, claims: memRouter.claims, dualBrain,
        findings: [{ subjectId: 'people/alex-rivera', predicate: 'current_role', value: 'VP of Infrastructure', occurredAtIso: '2026-12-20T00:00:00Z', sourceRef: 'conv:2' }],
        nowMs,
      })
      assert.equal(secondSync.supersededClaimIds.length, 1)

      assert.equal(dualBrain.readPage('work', 'system/about-you', 'external')?.trustTag, 'agent_consolidated')
      const aboutMd = readShareableAboutYouMarkdown({ owner: OWNER, store, dualBrain })
      assert.ok(aboutMd.includes('Asia/Shanghai') && aboutMd.includes('Principal Systems Architect'))
      for (const forbidden of ['Private Cedar', '49-12-88', 'Whispering Pine', 'HiddenVault77', 'Emacs Only']) {
        assert.equal(aboutMd.includes(forbidden), false, `Forbidden L4/contested leak in about-you: ${forbidden}`)
      }

      const fixedEnv = buildChiefFixedTurnContextEnvelope({
        owner: OWNER, store, dualBrain, memoryRouter: memRouter, counterpartRef: 'people/alex-rivera',
        chiefFocus: { kind: 'app', targetId: 'app.portfolio', title: 'Portfolio', activeTabId: 'positions', editAppRequested: true },
      })
      const prompt4Plus1 = formatChiefFixedTurnContextPrompt(fixedEnv.envelope, fixedEnv.attachedDocsPrompt)
      assert.ok(prompt4Plus1.includes('[Block 1 · About You]') && prompt4Plus1.includes('[Block 2 · Counterparty]') && prompt4Plus1.includes('[Block 5 · Selected Surface Focus]'))
      assert.ok(new ContextAssembler().assemble({ question: 'Edit app', fixedContextText: prompt4Plus1 }).dynamicTail.includes('app.portfolio'))

      store.rawDb.prepare(`INSERT INTO events(id, stream, kind, data, plain_text, occurred_at, recorded_at) VALUES ('ev_q1', 'work:room:q', 'message', '{}', 'queued', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')`).run()
      store.rawDb.prepare(`INSERT INTO reading_items(owner, scope, version, event, source, member, stream, session, revision, rubric, occurred, received, lane) VALUES (?, 'chat', 'v1', 'ev_q1', 'slack', 'm1', 'work:room:q', 'work:group:q', 'r1', 'v1', '2026-12-24T00:00:00Z', 1000, 'live')`).run(OWNER)
      assert.equal(nightlyScope(store, OWNER, 'work').reference('work:room:q'), true)

      // 2. `#17` + `#125.7`: Strict Bearer/env/compound doc placeholders + PDF bomb + indirect `/Kids` + non-ToUnicode font isolation
      assert.equal(containsSecret('Authorization: Bearer <YOUR_TOKEN>, token = "${API_TOKEN}", token = "demo-placeholder", api_key = "test-api-key"'), false)
      assert.equal(containsSecret('Authorization: Bearer your_live_secret_token_9988776655'), true, 'Prefix-matched Bearer your_... real secret must be blocked')
      assert.equal(containsSecret('api_key = "my_prod_9x8y7z6w5v4u3t2s1r"'), true)

      const bombCompressed = deflateSync(Buffer.alloc(9 * 1024 * 1024, 0x41))
      assert.throws(() => extractPdfDocument(new Uint8Array(Buffer.concat([
        Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Filter /FlateDecode /Length ${bombCompressed.length} >>\nstream\n`, 'latin1'),
        bombCompressed, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
      ]))))

      const multiFontText = extractPdfDocument(makeReversedMultiFontIndirectKidsPdf()).text
      assert.ok(multiFontText.indexOf('PageTwo') >= 0 && multiFontText.indexOf('PageTwo') < multiFontText.indexOf('PageOne'))
      assert.ok(multiFontText.includes('α') && multiFontText.includes('B'), 'Font /F2 without ToUnicode must decode <42> as B, never inheriting /F1 CMap')

      // 3. `#12`: Cross-owner `documents/*` isolation in global retrieval & `pageSlug` forget + HTTP `/api/brain/*`
      const otherBrainDoc = indexDocument(dualBrain.workAdapter, 'other_owner', { kind: 'brain' }, {
        path: 'other-secret.md', title: 'OtherOwnerGlobalDoc', chunks: [{ text: 'UniqueCrossOwnerMarker7788 in other_owner global brain.', startLine: 1, endLine: 1 }],
      }, nowMs)
      memRouter.invalidateCache()
      const crossRetrieve = await memRouter.retrieve({ owner: OWNER, query: 'UniqueCrossOwnerMarker7788', caller: 'owner', maxSensitivity: 'normal' })
      assert.equal(crossRetrieve.sections.length, 0, 'Global retrieval must never leak another owner documents/* upload')
      const crossForgetSlug = `${scopePrefix('other_owner', { kind: 'brain' })}${otherBrainDoc.id}/0001`
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { pageSlug: crossForgetSlug })).status, 403)
      assert.equal(listDocuments(dualBrain.workAdapter.getDatabase(), 'other_owner', { kind: 'brain' }).length, 1)

      // `#125.5`: Human-readable `people/<slug>` pages (`PUT` + `GET /api/memory/pages/work/people/su-qing` + `MemoryDirectory.search`)
      assert.equal((await callApi(apiDeps, 'PUT', '/api/memory/pages/work/people/su-qing', { title: 'Su Qing', compiledTruth: 'Leads Infra Mesh Platform.', trustTag: 'agent_dreamed' })).status, 200)
      assert.equal((await callApi(apiDeps, 'GET', '/api/memory/pages/work/people/su-qing')).status, 200)
      assert.ok((await memRouter.directory.search({ query: 'Infra Mesh Platform', caller: 'owner', maxSensitivity: 'l4' })).hits.some(h => h.slug === 'people/su-qing'))

      const pdfBytes = makeSimplePdf('QuantumMesh zero-copy RDMA transport runs on UDP port 9440 with token = "demo-placeholder".')
      const upRes = await callApi(apiDeps, 'POST', '/api/brain/documents', { scope: { kind: 'brain' }, source: { kind: 'file', path: 'guides/quantum-mesh.pdf', mediaType: 'application/pdf', data: Buffer.from(pdfBytes).toString('base64') } })
      assert.equal(upRes.status, 200)
      const docId = ((upRes.json.page as { id: string }).id)
      assert.ok(JSON.stringify((await callApi(apiDeps, 'POST', '/api/brain/ask', { scope: { kind: 'brain' }, query: 'QuantumMesh 9440' })).json).includes('9440'))
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { documentId: docId })).status, 200)
      assert.equal((await callApi(apiDeps, 'POST', '/api/brain/documents', { scope: { kind: 'brain' }, source: { kind: 'file', path: 'guides/quantum-mesh.pdf', mediaType: 'application/pdf', data: Buffer.from(pdfBytes).toString('base64') } })).status, 409, 'Active doc:<id> tombstone must block re-importing forgotten document')
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { query: 'HistoricalSecretRev77' })).status, 200)
      if (store.rawDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='owner_memory_revisions'").get()) {
        assert.equal(store.rawDb.prepare("SELECT 1 FROM owner_memory_revisions WHERE value LIKE '%HistoricalSecretRev77%'").get(), undefined, 'Forgotten historical revision must be purged independently')
      }

      const sessDoc = convertDocument({ path: 'sla.md', bytes: new TextEncoder().encode('# SLA\n' + 'Sev-1 target 15m. '.repeat(60)) })
      indexDocument(dualBrain.workAdapter, OWNER, { kind: 'session', sessionId: 'work:person:p1' }, { path: 'sla.md', title: sessDoc.title, chunks: sessDoc.chunks }, nowMs)
      assert.ok(formatSessionAttachedDocumentsPrompt(dualBrain.workAdapter.getDatabase(), OWNER, 'work:person:p1', 180).length <= 180)

      // 4. `#13`, `#14`, `#15`: Styles, multipart L4 import isolation, stale-parent claim edit rejection, FK forget + tombstone re-import block
      const longStyle = 'Open technical updates with a one-sentence executive verdict, cite exact file paths and commit SHAs, separate verified host facts from hypotheses, avoid filler pleasantries, and end with concrete rollback contingencies and owner action items.'
      await callApi(apiDeps, 'PUT', '/api/memory/styles', { scopeKind: 'channel', scopeId: 'slack', styleText: 'Brevity' })
      await callApi(apiDeps, 'PUT', '/api/memory/styles', { scopeKind: 'channel', scopeId: 'slack', styleText: 'Bullets', append: true })
      assert.ok((((await callApi(apiDeps, 'PUT', '/api/memory/styles', { scopeKind: 'channel', scopeId: 'slack', styleText: 'Brevity', append: true })).json.style as { styleText: string }).styleText).includes('Bullets'))
      await callApi(apiDeps, 'PUT', '/api/memory/styles', { scopeKind: 'session', scopeId: 'slack:group:eng', styleText: longStyle })
      assert.ok(memRouter.resolveSpeakingStyle(OWNER, { sessionId: 'slack:group:eng' }).includes(longStyle))

      // `#14`: Long >18k-char L4 note (secret only in head, benign tail) routes ALL split parts to `private-brain` (`0` work pages)!
      const longL4Note = `Header key sk-ant-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890\n` + 'Benign architecture paragraph without keywords.\n'.repeat(420)
      const l4MultiImp = await callApi(apiDeps, 'POST', '/api/memory/import', {
        format: 'markdown', targetBrain: 'auto', payload: [{ title: 'Long Secret Architecture', content: longL4Note }],
      })
      assert.equal(l4MultiImp.status, 200)
      assert.ok((l4MultiImp.json.slugs as string[]).length >= 2)
      assert.ok((l4MultiImp.json.slugs as string[]).every(s => s.startsWith('private:')), 'Every split part of an L4 note must route to private-brain')

      const impRes = await callApi(apiDeps, 'POST', '/api/memory/import', {
        format: 'claude', targetBrain: 'work',
        payload: { memories: [{ title: 'Cobalt Cache', content: 'Cobalt Cache v1 uses 64 virtual nodes.' }, { title: 'Cobalt Cache!', content: 'Cobalt Cache v2 adds ring replication.' }] },
      })
      assert.equal(impRes.json.importedPages, 2)

      // `#13`: Claim edit preserves `legacy_claim_json` & rejects editing already-superseded parent claim!
      const createdClaim = memRouter.claims.reconcileClaim({
        owner: OWNER, brain: 'work', subjectId: 'service:cobalt', predicate: 'status', qualifier: 'port',
        value: '7001', trustTag: 'owner_verified', sensitivity: 'normal', sourceRef: 'manual:1',
      }).claim!
      store.rawDb.prepare('UPDATE kb_claims SET legacy_claim_json = ? WHERE claim_id = ?').run(JSON.stringify({ revision: 'proj_restricted_1' }), createdClaim.claimId)
      const patchRes = await callApi(apiDeps, 'PATCH', `/api/memory/claims/${createdClaim.claimId}`, { value: '7002' })
      assert.equal(patchRes.status, 200)
      const patchedClaimId = (patchRes.json.claim as { claimId: string }).claimId
      const preservedRow = store.rawDb.prepare('SELECT legacy_claim_json FROM kb_claims WHERE claim_id = ?').get(patchedClaimId) as { legacy_claim_json: string | null }
      assert.equal(preservedRow.legacy_claim_json, JSON.stringify({ revision: 'proj_restricted_1' }))
      assert.throws(() => memRouter.claims.updateClaim(OWNER, createdClaim.claimId, { value: '7003' }), /non-active/iu)

      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { claimId: patchedClaimId })).status, 200)
      assert.equal(memRouter.claims.reconcileClaim({
        owner: OWNER, brain: 'work', subjectId: 'service:cobalt', predicate: 'status', qualifier: 'port',
        value: '7002', trustTag: 'owner_verified', sensitivity: 'normal', sourceRef: 'readd:1',
      }).action, 'NOOP')

      const lcmRun = store.harness.createRun({ owner: OWNER, title: 'LCM', nowMs })
      store.harness.createSession({ sessionId: 'sess_lcm', runId: lcmRun.runId, runtimeId: 'internal', role: 'worker', cwd: tmp, sandboxTier: 'seatbelt_ro', bootEpoch: 'b1', nowMs })
      store.rawDb.prepare(`INSERT INTO summary_nodes(node_id, session_id, level, parent_id, child_ids_json, summary_text, token_count, metadata_json, start_seq, end_seq, created_at) VALUES ('sum_1', 'sess_lcm', 0, NULL, '[]', 'Cobalt Cache ring\nKeep this line', 12, '{}', 1, 2, ?)`).run(nowMs)
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { query: 'Cobalt Cache' })).status, 200)
      assert.equal((store.rawDb.prepare("SELECT summary_text FROM summary_nodes WHERE node_id = 'sum_1'").get() as { summary_text: string }).summary_text.includes('Cobalt Cache'), false)
      // `#15`: Re-importing forgotten 'Cobalt Cache' is blocked by `memory_forget_tombstones`!
      const reImp = await callApi(apiDeps, 'POST', '/api/memory/import', {
        format: 'claude', targetBrain: 'work', payload: { memories: [{ title: 'Cobalt Cache', content: 'Cobalt Cache v1 uses 64 virtual nodes.' }] },
      })
      assert.equal(reImp.json.importedPages, 0, 'Active forget tombstone must block re-importing forgotten page')

      // 5. `#16`: True Pause blocks `/api/memory/forget`, `/api/memory/inspect`, `/api/brain/documents`, direct `ClaimsStore.getClaim` & `PreferenceView.retract`
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/pause', { paused: true, reason: 'Privacy freeze' })).status, 200)
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/claims', { brain: 'work', subjectId: 'owner', predicate: 'fact', value: 'blocked' })).status, 409)
      assert.equal((await callApi(apiDeps, 'POST', '/api/memory/forget', { query: 'anything' })).status, 409)
      assert.deepEqual(((await callApi(apiDeps, 'GET', '/api/memory/inspect')).json.claims), [])
      assert.deepEqual(((await callApi(apiDeps, 'GET', '/api/brain/documents')).json.items), [])
      assert.equal(memRouter.claims.getClaim(OWNER, ownerVerifiedRole.claimId), null)
      assert.throws(() => new PreferenceView(store.rawDb).retract(OWNER, 'pref_1'), /paused/iu)
      assert.equal(readShareableAboutYouMarkdown({ owner: OWNER, store, dualBrain }), '')
      assert.equal((await memRouter.retrieve({ owner: OWNER, query: 'Alex Rivera', caller: 'owner', maxSensitivity: 'l4' })).sections.length, 0)
      await callApi(apiDeps, 'POST', '/api/memory/pause', { paused: false })

      // 6. I6 Warm-boot skip-reindex + I7 Dual-mode Memory Benchmark comparison & positive macOS NLEmbedding semantic uplift
      let warmReindexes = 0
      const warmKb = new DualBrainKB({ baseDir: join(tmp, 'brains'), store, nowMs: () => nowMs })
      const origReindex = warmKb.reindexBrain.bind(warmKb)
      warmKb.reindexBrain = async (b) => { warmReindexes += 1; return origReindex(b) }
      await warmKb.init()
      assert.equal(warmReindexes, 0)
      warmKb.close()

      const comparison = await runMemoryBenchmarkComparison()
      assert.equal(comparison.meetsReleaseBar, true)
      assert.equal(comparison.embeddingFree.abstentionAccuracy, 1)
      assert.equal(comparison.macOsNlEmbedding.abstentionAccuracy, 1)
      if (process.platform === 'darwin') {
        assert.ok(comparison.delta.recallAt5 > 0, `Expected positive macOS NLEmbedding recall@5 uplift, got ${JSON.stringify(comparison.delta)}`)
      }
    } finally {
      dualBrain.close()
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
