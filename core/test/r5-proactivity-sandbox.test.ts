import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { VoicePackService } from '../../packs/voice/index.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { agentSpecSchema } from '../harness/agent-spec.ts'
import { SANDBOX_PRIVILEGE_RANK } from '../harness/schema.ts'
import { HookBus } from '../hooks/bus.ts'
import { createApi } from '../api/router.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { simulatePolicy } from '../policy/simulator.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { OpenLoopsEngine } from '../proactivity/open-loops.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { ActiveWorkspaceSensor } from '../proactivity/workspace-sensor.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { resolveComputerProvider, resolveComputerProviderForTier } from '../runtime/adapter.ts'
import { PtyRuntimeAdapter } from '../runtime/pty-adapter.ts'
import { buildSeatbeltEgressProfile } from '../runtime/sandbox/seatbelt.ts'
import { SANDBOX_TIERS } from '../runtime/types.ts'
import { Store } from '../storage/store.ts'
import { createCaptureActiveWindowTool, detectToolEnvironment, initTools, runToolInitWizard } from '../tools/init.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'r5-test-owner-token'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin') return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

function makeMockAcpChild(): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  ;(child as unknown as { stdin: PassThrough }).stdin = stdin
  ;(child as unknown as { stdout: PassThrough }).stdout = stdout
  ;(child as unknown as { stderr: PassThrough }).stderr = stderr
  ;(child as unknown as { pid: number }).pid = 42424
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line) as { id?: number; method?: string }
        if (msg.id !== undefined && msg.method) {
          const res = msg.method === 'session/new' ? { sessionId: 'acp_sess_1' } : msg.method === 'initialize' ? { protocolVersion: 1 } : { stopReason: 'end_turn' }
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: res })}\n`)
        }
      } catch {}
    }
  })
  return child
}

describe('M4 R5 Proactivity, Sensors, Native Seatbelt Egress, Tool Init & Policy Sim', () => {
  it('UnifiedLoopLedger manages 8-state lifecycle, LoopLedgerPort, and unifies v2 obligations + watches', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-loops-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const nowMs = Date.parse('2026-12-07T08:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()

    // Seed obligation in open_loops via saveObligation with owner
    store.saveObligation({
      id: 'ob_legacy_1',
      owner: OWNER,
      direction: 'owe_other',
      entityKey: formatRef({ platform: 'lark', tenant: 't', kind: 'entity', nativeId: 'doc_1' }),
      state: 'pending_me',
      category: 'approval',
      conclusion: 'Approve Q4 infra budget',
      systemOfRecord: 'lark',
      pendingSince: new Date(nowMs - 10_000).toISOString(),
      evidence: [],
      streams: [],
      priority: 'P1',
      priorityReason: 'seed',
      history: [{ state: 'pending_me', occurredAt: new Date(nowMs - 10_000).toISOString(), reason: 'seed', evidence: [] }],
    } as Parameters<Store['saveObligation']>[0], new Date(nowMs - 10_000).toISOString(), nowIso)

    const ledger = new UnifiedLoopLedger(store.rawDb, { packKv: store.packKv, nowMs: () => nowMs })
    const openLoops = new OpenLoopsEngine(store.rawDb, { packKv: store.packKv, nowMs: () => nowMs })

    // 1. State machine: detected -> pre_researching -> pending_me -> answered_unverified -> done -> reopened
    const created = ledger.upsertRecord({
      owner: OWNER,
      dedupeKey: 'thread:dm_1:review',
      stream: 'dm_1',
      state: 'pending_me',
      unifiedState: 'detected',
      direction: 'i_owe',
      title: 'Review release checklist',
    })
    assert.equal(created.unifiedState, 'detected')
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'pre_researching').loop?.unifiedState, 'pre_researching')
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'pending_me').loop?.unifiedState, 'pending_me')
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'answered_unverified').loop?.unifiedState, 'answered_unverified')
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'done', { resolution: 'verified' }).loop?.unifiedState, 'done')
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'snoozed').ok, false)
    assert.equal(ledger.transitionState(OWNER, created.loopId, 'pending_me').loop?.unifiedState, 'pending_me')

    // 2. LoopLedgerPort + v2 unification
    const portRes = ledger.upsertLoop({
      owner: OWNER,
      kind: 'commitment',
      title: 'Share benchmark metrics',
      summary: 'Send p99 numbers to team',
      sourceRef: 'voice:mtg-1',
    })
    const unified = openLoops.listUnifiedLoops(OWNER)
    assert.ok(unified.some((l) => l.loopId === created.loopId))
    assert.ok(unified.some((l) => l.loopId === portRes.loopId))
    assert.ok(unified.some((l) => l.originSource === 'obligations' && l.loopId === 'v2_ob:ob_legacy_1'))
    assert.equal(ledger.resolveLoop(OWNER, portRes.loopId, 'sent'), true)
    assert.ok(!ledger.listOpenLoops(OWNER).some((l) => l.loopId === portRes.loopId))
  })

  it('DeferredAgencyCoordinator persists to deferred_agency_cards, hydrates across restart, and aborts via AbortController on owner reply', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-deferred-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const coord1 = new DeferredAgencyCoordinator(store)
    const nowMs = Date.parse('2026-12-07T09:00:00.000Z')
    const card = await coord1.process({
      owner: OWNER,
      conversationKey: 'conv_abc',
      conversationId: 'conv_abc',
      stream: 'conv_abc',
      title: 'Follow up with Alice',
      initiativeLevel: 4,
      sourceRef: 'msg_1',
      preDraftText: 'On it, checking logs now.',
      nowMs,
      runReadOnlyHelper: () => ({ evidence: ['log:123'], summary: 'Checked logs' }),
    })
    assert.ok(card)

    const coord2 = new DeferredAgencyCoordinator(store)
    const hydrated = coord2.hydratePendingCards(OWNER, nowMs + 1000)
    assert.equal(hydrated.length, 1)
    assert.equal(hydrated[0]?.cardId, card.cardId)
    assert.equal(hydrated[0]?.draftText, 'On it, checking logs now.')

    const hookBus = new HookBus()
    hookBus.subscribe('outbound.owner_replied', (p) => {
      coord2.cancelOnOwnerReply({ owner: p.owner, conversationId: p.conversationId, stream: p.stream, nowMs: p.repliedAt })
    })

    let observedSignal: AbortSignal | undefined
    const pendingResearch = coord2.process({
      owner: OWNER,
      conversationKey: 'conv_inflight',
      conversationId: 'conv_inflight',
      stream: 'conv_inflight',
      title: 'Deep investigation',
      initiativeLevel: 4,
      sourceRef: 'msg_2',
      timeoutMs: 10_000,
      nowMs: nowMs + 2000,
      runReadOnlyHelper: (ctx) => new Promise((resolve) => {
        observedSignal = ctx.signal
        ctx.signal.addEventListener('abort', () => resolve({ evidence: [] }), { once: true })
      }),
    })

    await new Promise((r) => setTimeout(r, 20))
    assert.ok(observedSignal && !observedSignal.aborted)
    await hookBus.emit('outbound.owner_replied', {
      owner: OWNER,
      stream: 'conv_inflight',
      conversationId: 'conv_inflight',
      repliedAt: nowMs + 2500,
    })
    const resultAfterCancel = await pendingResearch
    assert.equal(observedSignal?.aborted, true)
    assert.equal(resultAfterCancel, null)
    const row = store.deferredCards.getById(card.cardId)
    assert.equal(row?.status, 'open')
    coord2.dispose()
  })

  it('AttentionEngine v2 Bayesian net utility demotes low-utility non-P0 interrupts while bypassing P0 strictly', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-attention-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const nowMs = Date.parse('2026-12-07T02:00:00.000Z')
    const attention = new AttentionEngine(store.rawDb, {
      urgentCategories: () => ['oncall'],
      timeZone: 'Asia/Shanghai',
      calibrateDays: 0,
      nowMs: () => nowMs,
    })

    for (let i = 0; i < 5; i += 1) {
      attention.recordCalibrationSample(OWNER, false, { category: 'newsletter', senderId: 'bot_news', nowMs: nowMs - 10_000 + i })
    }

    const dec = attention.evaluate({
      owner: OWNER,
      category: 'newsletter',
      senderId: 'bot_news',
      intent: 'decision',
      vipWeight: 1.5,
      ddlHours: 1,
      confidence: 1,
      presence: { frontApp: 'Cursor', inMeeting: true, updatedAt: nowMs, canNotify: true, canNotifyAt: nowMs },
      now: nowMs,
    })
    assert.ok(dec.posteriorMean < 0.3)
    assert.ok(dec.netUtility < 0)
    assert.equal(dec.channel, 'digest')
    assert.ok(dec.suppressedBy.includes('negative_net_utility'))

    const p0 = attention.evaluate({
      owner: OWNER,
      category: 'oncall',
      severity: 'p0',
      intent: 'inform',
      isP0: true,
      presence: { frontApp: 'Cursor', inMeeting: true, locked: true, updatedAt: nowMs, canNotify: true, canNotifyAt: nowMs },
      now: nowMs,
    })
    assert.equal(p0.channel, 'interrupt')
  })

  it('HTTP routes cover Voice dual-track stream+ingest, ActiveWorkspaceSensor presence+window-capture, open-loops resolve, and Policy Simulator', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-http-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-07T09:00:00.000Z')
    const nowMs = clock.now().getTime()
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())

    const hookBus = new HookBus()
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => nowMs })
    const openLoops = new OpenLoopsEngine(store.rawDb, { packKv: store.packKv, nowMs: () => nowMs })
    const voiceService = new VoicePackService({ dualBrain, store, loopLedger: openLoops, nowMs: () => nowMs })
    const workspaceSensor = new ActiveWorkspaceSensor({ hookBus })
    store.context.services.workspaceSensor = workspaceSensor

    const toolPlane = new UnifiedToolPlane()
    initTools({ toolPlane, workspaceSensor, hookBus, owner: OWNER, detectEnvironment: false })
    const captureTool = toolPlane.getDescriptor('capture_active_window')
    assert.equal(captureTool?.defaultPolicy, 'require_approval')

    const sseEvents: Array<{ event: string; data: unknown }> = []
    workspaceSensor.configureTransport({
      hookBus,
      publishSse: (event, data) => sseEvents.push({ event, data }),
      hasConnectedClient: () => true,
    })

    const apiFetch = await loopbackClient(t)
    const api = createApi(store, [], new Capabilities([], clock, store, () => {}), clock, undefined, undefined, undefined, undefined, {
      authToken: OWNER_TOKEN,
      owner: OWNER,
      policyGate,
      openLoops,
      voiceService,
      dualBrain,
      toolRegistry: toolPlane,
      hookBus,
    })
    const addr = await api.listen(0)
    t.after(async () => { workspaceSensor.dispose(); await api.close() })

    const apiReq = async (method: string, path: string, body?: unknown) => {
      const resp = await apiFetch(`${addr}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${OWNER_TOKEN}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: resp.status, body: await resp.json() }
    }

    // 1. Voice streaming dual-track -> finalize via /api/voice/ingest
    const s1 = await apiReq('POST', '/api/voice/stream', {
      meetingId: 'mtg_r5_1',
      title: 'R5 Sync',
      track: 'self',
      seq: 1,
      startMs: 1000,
      text: "I'll publish the benchmark today",
    })
    assert.equal(s1.status, 200)
    const s2 = await apiReq('POST', '/api/voice/stream', {
      meetingId: 'mtg_r5_1',
      track: 'remote',
      speaker: 'Alice',
      seq: 1,
      startMs: 2500,
      text: 'I will review the PR before noon',
    })
    assert.equal(s2.status, 200)
    const fin = await apiReq('POST', '/api/voice/ingest', { meetingId: 'mtg_r5_1', fromStream: true })
    assert.equal(fin.status, 200)
    const finBody = fin.body as { result: { slug: string; openLoopsCreated: Array<{ loopId: string; direction: string }> } }
    assert.equal(finBody.result.slug, 'meetings/mtg_r5_1')
    assert.ok(finBody.result.openLoopsCreated.length >= 1)

    // 2. Open loops resolve alias
    const loopId = finBody.result.openLoopsCreated[0]!.loopId
    const resolved = await apiReq('POST', `/api/open-loops/${loopId}/resolve`, { reason: 'done_in_test' })
    assert.equal(resolved.status, 200)
    assert.equal((resolved.body as { loop: { state: string } }).loop.state, 'done')

    // 3. ActiveWorkspaceSensor + secret redaction + denied browser app + window capture roundtrip
    const presDenied = await apiReq('POST', '/api/presence', {
      frontApp: '1Password',
      sanitizedWindowTitle: 'Secret Vault sk-abcdef1234567890',
      activeRepoPath: '/Users/me/.ssh',
    })
    assert.equal(presDenied.status, 200)
    assert.equal((presDenied.body as { workspace: { allowedForWorkspaceContext: boolean; sanitizedWindowTitle: null } }).workspace.allowedForWorkspaceContext, false)
    assert.equal((presDenied.body as { workspace: { sanitizedWindowTitle: null } }).workspace.sanitizedWindowTitle, null)

    const presIde = await apiReq('POST', '/api/presence', {
      frontApp: 'Cursor',
      activeRepoPath: '/Users/me/repo',
      gitBranch: 'feat/m4',
      sanitizedWindowTitle: 'gate.ts Bearer tok_1234567890abcdef - aiu-spy',
    })
    assert.equal(presIde.status, 200)
    const presBody = presIde.body as { workspace: { allowedForWorkspaceContext: boolean; sanitizedWindowTitle: string; gitBranch: string } }
    assert.equal(presBody.workspace.allowedForWorkspaceContext, true)
    assert.equal(presBody.workspace.gitBranch, 'feat/m4')
    assert.ok(!presBody.workspace.sanitizedWindowTitle.includes('tok_1234567890abcdef'))

    const pendingCap = captureTool!.execute({ reason: 'Inspect test output', timeoutMs: 3000 }, { runId: 'cap_run_1', owner: OWNER, store })
    await new Promise((r) => setTimeout(r, 20))
    const reqEv = sseEvents.find((e) => e.event === 'capture_window.request')
    assert.ok(reqEv)
    const reqId = (reqEv.data as { requestId: string }).requestId
    const capAck = await apiReq('POST', '/api/presence/window-capture', {
      requestId: reqId,
      ok: true,
      appName: 'Cursor',
      windowTitle: 'terminal Bearer secret1234567890',
      ocrTextSnippet: 'PASS all tests',
    })
    assert.equal(capAck.status, 200)
    const capRes = (await pendingCap) as { ok: boolean; ocrTextSnippet: string; windowTitle: string }
    assert.equal(capRes.ok, true)
    assert.equal(capRes.ocrTextSnippet, 'PASS all tests')
    assert.ok(!capRes.windowTitle.includes('secret1234567890'))

    const offlineSensor = new ActiveWorkspaceSensor()
    const offlineRes = await offlineSensor.requestWindowCapture(OWNER, { reason: 'offline_test' })
    assert.equal(offlineRes.ok, false)
    assert.equal(offlineRes.errorCode, 'client_offline')
    const timeoutSensor = new ActiveWorkspaceSensor({ hasConnectedClient: () => true })
    const timeoutRes = await timeoutSensor.requestWindowCapture(OWNER, { timeoutMs: 60 })
    assert.equal(timeoutRes.ok, false)
    assert.equal(timeoutRes.errorCode, 'timeout')

    // 4. White-box policy simulator (tool & outbound modes) + PATCH /api/policy/dials intact
    const simTool = await apiReq('POST', '/api/policy/simulate', {
      mode: 'tool',
      toolName: 'capture_active_window',
      args: { reason: 'check' },
    })
    assert.equal(simTool.status, 200)
    assert.equal((simTool.body as { decision: string; egressAllowed: boolean }).decision, 'require_approval')

    policyGate.setDial(OWNER, 'chat:alice', 'sendMode', 'auto-silent', nowMs)
    const simOutbound = await apiReq('POST', '/api/policy/simulate', {
      mode: 'outbound',
      scopeKey: 'chat:alice',
      stream: 'chat:alice',
      text: 'Status update',
      trustTags: ['agent_dreamed'],
    })
    assert.equal(simOutbound.status, 200)
    const outBody = simOutbound.body as { loophole5TrustDowngrade: boolean; effectiveSendMode: string; allowedWithoutApproval: boolean; circuitBreakerRemainingQuota: number }
    assert.equal(outBody.loophole5TrustDowngrade, true)
    assert.equal(outBody.effectiveSendMode, 'default')
    assert.equal(outBody.allowedWithoutApproval, false)
    assert.equal(outBody.circuitBreakerRemainingQuota, 2)

    const dialPatch = await apiReq('PATCH', '/api/policy/dials', { scopeKey: 'owner', field: 'initiative', value: 2 })
    assert.equal(dialPatch.status, 200)
  })

  it('seatbelt_egress SBPL, Pty/Acp native execution without srt, Tool namespace conflicts, initTools, and vm-setup work cleanly', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-sandbox-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    assert.ok(SANDBOX_TIERS.includes('seatbelt_egress'))
    assert.equal(typeof SANDBOX_PRIVILEGE_RANK.seatbelt_egress, 'number')
    assert.equal(resolveComputerProviderForTier('seatbelt_egress').kind, 'local_seatbelt')
    assert.equal(agentSpecSchema.shape.sandboxTier.safeParse('seatbelt_egress').success, true)

    const sbpl = buildSeatbeltEgressProfile({
      cwd: dir,
      readOnly: true,
      udsProxySocketPath: '/tmp/egress.sock',
      loopbackProxyPort: 18080,
    })
    assert.match(sbpl, /\(deny network\*\)/)
    assert.match(sbpl, /\(allow network-outbound \(literal "\/tmp\/egress\.sock"\)\)/)
    assert.match(sbpl, /\(allow network-outbound \(remote ip "localhost:18080"\)\)/)
    assert.doesNotMatch(sbpl, /\(allow network\*\)/)

    const noSrtResolver = (bin: string) => (bin === 'srt' ? null : bin === '/usr/bin/sandbox-exec' || bin === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null)
    const pty = new PtyRuntimeAdapter({
      defaultCommand: '/bin/echo',
      platform: 'darwin',
      binaryResolver: noSrtResolver,
      nodePtyLoader: async () => null,
      ...(NESTED_SEATBELT ? { spawnFn: () => makeMockAcpChild() } : {}),
    })
    const ptyProbe = await pty.probe({ sandboxTier: 'seatbelt_egress', skipCanary: true })
    assert.equal(ptyProbe.available, true)
    assert.ok(ptyProbe.supportedTiers.includes('seatbelt_egress'))

    const ptyHandle = await pty.start({
      sessionId: 'pty_eg_1',
      runId: 'run_eg_1',
      cwd: dir,
      prompt: '',
      command: '/bin/echo',
      args: ['seatbelt_egress_ok'],
      sandboxTier: 'seatbelt_egress',
      loopbackProxyPort: 18080,
      skipCanary: NESTED_SEATBELT,
    })
    assert.equal(ptyHandle.appliedSandboxTier, 'seatbelt_egress')
    await pty.dispose(ptyHandle)

    const spawnedCmds: string[] = []
    const acp = new AcpRuntimeAdapter({
      defaultCommand: '/bin/echo',
      platform: 'darwin',
      binaryResolver: noSrtResolver,
      spawnFn: (cmd) => { spawnedCmds.push(cmd); return makeMockAcpChild() },
    })
    const acpHandle = await acp.start({
      sessionId: 'acp_eg_1',
      runId: 'run_eg_2',
      cwd: dir,
      prompt: '',
      command: '/bin/echo',
      sandboxTier: 'seatbelt_egress',
      udsProxySocketPath: join(dir, 'egress.sock'),
      skipCanary: true,
    })
    assert.equal(acpHandle.appliedSandboxTier, 'seatbelt_egress')
    assert.equal(spawnedCmds[0], '/usr/bin/sandbox-exec')
    await acp.dispose(acpHandle)

    const plane = new UnifiedToolPlane()
    const mkTool = (name: string, source: 'core' | `pack:${string}`) => ({
      name,
      description: name,
      readOnly: true,
      source,
      inputSchema: z.object({}).strict(),
      execute: async () => ({ ok: true }),
    })
    plane.register(mkTool('search', 'pack:alpha'))
    const betaReg = plane.register(mkTool('search', 'pack:beta'))
    assert.equal(betaReg.name, 'beta.search')
    const coreReg = plane.register(mkTool('search', 'core'))
    assert.equal(coreReg.name, 'search')
    assert.equal(plane.getDescriptor('search')?.source, 'core')
    assert.equal(plane.getDescriptor('alpha.search')?.source, 'pack:alpha')
    assert.throws(() => plane.register(mkTool('search', 'core')), /Duplicate registered tool/)

    const wizardOut = runToolInitWizard({ stateDir: join(dir, 'aiu-state'), yes: true })
    assert.equal(wizardOut.written, true)
    const parsedCfg = JSON.parse(readFileSync(wizardOut.configPath, 'utf8')) as { tools: { capture_active_window: { defaultPolicy: string } } }
    assert.equal(parsedCfg.tools.capture_active_window.defaultPolicy, 'require_approval')
    assert.ok(detectToolEnvironment().recommendedPacks.includes('coding'))
    assert.equal(createCaptureActiveWindowTool().defaultPolicy, 'require_approval')
  })

  it('allows standalone simulatePolicy smoke check', () => {
    const res = simulatePolicy({
      policyGate: {
        resolveDials: () => ({
          sendMode: { value: 'default', source: 'factory', revision: 0 },
          initiative: { value: 1, source: 'factory', revision: 0 },
          allowAuto60s: { value: false, source: 'factory', revision: 0 },
          extra: {},
        }),
        evaluateToolCall: () => ({
          decision: 'require_approval',
          reason: 'default_require_approval',
          matchedRules: [],
          redLines: [],
          taintNarrowed: false,
          effectiveSendMode: 'default',
          dials: {
            sendMode: { value: 'default', source: 'factory', revision: 0 },
            initiative: { value: 1, source: 'factory', revision: 0 },
            allowAuto60s: { value: false, source: 'factory', revision: 0 },
            extra: {},
          },
        }),
        checkDisclosureRules: () => ({ blocked: false, redacted: false, redactedText: '', hits: [] }),
      } as never,
    }, { mode: 'tool', toolName: 'file_read' })
    assert.equal(res.mode, 'tool')
    assert.equal(res.decision, 'require_approval')
  })

  it('regression: UnifiedLoopLedger assigns waiting_other for waiting_for loops, preserves v2 conclusion titles, dedupes capability projections, and omits closed watches', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-reg-loops-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const nowMs = Date.parse('2026-12-07T10:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()

    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())
    const ledger = new UnifiedLoopLedger(store.rawDb, { packKv: store.packKv, nowMs: () => nowMs })
    const voice = new VoicePackService({ dualBrain, store, loopLedger: ledger, nowMs: () => nowMs })

    // 1. Voice dual-track (self vs remote): remote waiting_for commitment must become waiting_other, not pending_me
    await voice.ingestStreamChunk({
      owner: OWNER,
      meetingId: 'mtg_reg_dual',
      title: 'Reg Sync',
      selfSpeaker: 'Me',
      track: 'self',
      speaker: 'Me',
      seq: 1,
      startMs: 1000,
      text: "I'll send the spec tonight",
    })
    await voice.ingestStreamChunk({
      owner: OWNER,
      meetingId: 'mtg_reg_dual',
      track: 'remote',
      speaker: 'Bob',
      seq: 1,
      startMs: 2000,
      text: 'I will share the load report by Friday',
    })
    await voice.finalizeStreamedMeeting(OWNER, 'mtg_reg_dual', { nowMs })
    const voiceLoops = ledger.listUnifiedLoops(OWNER).filter((l) => l.sourceRef === 'voice:mtg_reg_dual')
    const selfLoop = voiceLoops.find((l) => l.kind === 'commitment')
    const remoteLoop = voiceLoops.find((l) => l.kind === 'waiting_for')
    assert.ok(selfLoop && remoteLoop)
    assert.equal(selfLoop.state, 'pending_me')
    assert.equal(remoteLoop.state, 'waiting_other')
    assert.equal(remoteLoop.unifiedState, 'waiting_other')

    // 2. Obligation conclusion title preserved & capability-projected open_loop deduplicated
    const entityRaw = formatRef({ platform: 'lark', tenant: 't', kind: 'entity', nativeId: 'doc_raw' })
    store.saveObligation({
      id: 'ob_raw_title',
      owner: OWNER,
      direction: 'owe_other',
      entityKey: entityRaw,
      state: 'pending_me',
      category: 'approval',
      conclusion: 'Approve Q4 infra budget',
      systemOfRecord: 'lark',
      pendingSince: nowIso,
      evidence: [],
      streams: [],
      priority: 'P1',
      priorityReason: 'seed',
      history: [{ state: 'pending_me', occurredAt: nowIso, reason: 'seed', evidence: [] }],
    } as Parameters<Store['saveObligation']>[0], nowIso, nowIso)

    const entityDup = formatRef({ platform: 'lark', tenant: 't', kind: 'entity', nativeId: 'doc_dup' })
    store.saveObligation({
      id: 'ob_dup_1',
      owner: OWNER,
      direction: 'owe_other',
      entityKey: entityDup,
      state: 'pending_me',
      category: 'approval',
      conclusion: 'Sign vendor SOW',
      systemOfRecord: 'lark',
      pendingSince: nowIso,
      evidence: [],
      streams: [],
      priority: 'P1',
      priorityReason: 'seed',
      history: [{ state: 'pending_me', occurredAt: nowIso, reason: 'seed', evidence: [] }],
    } as Parameters<Store['saveObligation']>[0], nowIso, nowIso)
    ledger.upsertRecord({
      owner: OWNER,
      stream: entityDup,
      dedupeKey: `cap:approval:${entityDup}`,
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Sign vendor SOW',
      entityKeys: [entityDup],
      nowMs,
    })

    // 3. Closed watch must not surface as active waiting_other loop
    ledger.upsertRecord({
      loopId: 'watch:watch_closed_reg',
      owner: OWNER,
      stream: 'pr:99',
      dedupeKey: 'legacy:watches:' + OWNER + ':watch_closed_reg',
      state: 'done',
      unifiedState: 'done',
      kind: 'watch',
      direction: 'waiting_on',
      title: 'Closed watch',
      entityKey: 'pr:99',
      originSource: 'watches',
      originId: 'watch_closed_reg',
      nowMs,
    })

    const allUnified = ledger.listUnifiedLoops(OWNER)
    const rawItem = allUnified.find((l) => l.loopId === 'v2_ob:ob_raw_title')
    assert.equal(rawItem?.title, 'Approve Q4 infra budget')
    const dupHits = allUnified.filter((l) => l.sourceRef === entityDup || l.stream === entityDup)
    assert.equal(dupHits.length, 1)
    assert.equal(allUnified.some((l) => l.loopId === 'watch:watch_closed_reg' && l.state !== 'done'), false)
  })

  it('regression: ToolRegistry rejects same-source duplicate registration even after cross-source auto-namespacing', () => {
    const plane = new UnifiedToolPlane()
    const mk = (name: string, source: 'pack:github' | 'mcp:linear') => ({
      name,
      description: name,
      readOnly: true,
      source,
      inputSchema: z.object({}).strict(),
      execute: async () => ({ ok: true }),
    })
    plane.register(mk('find', 'pack:github'))
    const renamed = plane.register(mk('find', 'mcp:linear'))
    assert.equal(renamed.name, 'linear.find')
    assert.throws(() => plane.register(mk('find', 'mcp:linear')), /Duplicate registered tool/)
  })

  it('regression: DeferredAgencyCoordinator expires hydrated open cards once expiresAt elapses', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-reg-exp-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const nowMs = Date.now()
    const coord1 = new DeferredAgencyCoordinator(store)
    await coord1.process({
      owner: OWNER,
      conversationKey: 'conv_reg_exp',
      stream: 'conv_reg_exp',
      title: 'Expiring card',
      initiativeLevel: 2,
      sourceRef: 'msg_exp',
      expiresAt: nowMs + 40,
      nowMs,
    })

    const coord2 = new DeferredAgencyCoordinator(store)
    const hydrated = coord2.hydratePendingCards(OWNER, nowMs + 5)
    assert.equal(hydrated.length, 1)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(coord2.getActiveCard(OWNER, 'conv_reg_exp'), null)
    coord2.dispose()
  })

  it('regression: ActiveWorkspaceSensor allows Antigravity, PtyRuntimeAdapter resolves seatbelt_egress, and simulatePolicy honors require_approval', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'r5-reg-misc-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const sensor = new ActiveWorkspaceSensor()
    const snap = sensor.ingestPresence(OWNER, {
      owner: OWNER,
      frontApp: 'Antigravity',
      focus: 'coding',
      inMeeting: false,
      micActive: false,
      charging: true,
      locked: false,
      idleSeconds: 0,
      canNotify: true,
      canNotifyAt: 1000,
      source: 'manual',
      sanitizedWindowTitle: 'aiu-spy — unified-loops.ts',
      updatedAt: 1000,
    })
    assert.equal(snap.allowedForWorkspaceContext, true)

    if (process.platform === 'darwin') {
      const provider = resolveComputerProvider({ runtimeId: 'pty', hasSrt: false, hasSeatbelt: true })
      assert.equal(provider.tier, 'seatbelt_egress')
      const pty = new PtyRuntimeAdapter({ defaultCommand: '/bin/echo' })
      const probe = await pty.probe({ sandboxTier: 'srt', skipCanary: true })
      assert.ok(probe.supportedTiers.includes('seatbelt_egress'))
    }

    const plane = new UnifiedToolPlane()
    plane.register(createCaptureActiveWindowTool())
    const sim = simulatePolicy({
      policyGate: new UnifiedPolicyGate(store.rawDb),
      db: store.rawDb,
      toolPlane: plane,
    }, { mode: 'tool', toolName: 'capture_active_window' })
    assert.equal(sim.mode, 'tool')
    if (sim.mode === 'tool') {
      assert.equal(sim.decision, 'require_approval')
    }
  })
})
