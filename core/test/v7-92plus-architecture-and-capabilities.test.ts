import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { IntentRouter } from '../chief/intent-router.ts'
import { VirtualClock } from '../clock.ts'
import { createEngine } from '../main.ts'
import {
  analyzeDraftEditDiff,
  distillSemanticStyleFromCorrectionAsync,
} from '../knowledge/curator/style-learner.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { filterImplicitlyGroundedTargets } from '../knowledge/memory/attribution.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import { signWebhookPayload } from '../security/webhook.ts'
import { Store } from '../storage/store.ts'
import {
  createPersonalOpsPack,
  detectCalendarConflicts,
} from '../../packs/personal-ops/index.ts'
import { loopbackClient } from './loopback.ts'

describe('V7 >= 9.2+ Architecture, Semantic Routing, Continual Learning & Cross-Scenario Upgrades', () => {
  it('1. IntentRouter avoids retrospective read-only DAG false positives & ordinary conjunction swarm false positives while consulting triageModel on mixed echoes', async () => {
    const router = new IntentRouter()

    // Retrospective read-only status queries mentioning past refactors/deploys stay fast_path offline
    const retroRefactor = router.classify({ question: '帮我查一下上次重构后的生产状态' })
    assert.equal(retroRefactor.mode, 'fast_path')
    assert.ok(retroRefactor.signals.includes('retrospective_readonly_inspection'))
    assert.ok(retroRefactor.confidence < 0.86, 'Mixed write-echo read query must not short-circuit triageModel')

    const retroDeploy = router.classify({ question: '看看昨天部署后的线上日志和指标情况' })
    assert.equal(retroDeploy.mode, 'fast_path')

    // Ordinary >=28-char Chinese sentence with "和" does NOT falsely trigger parallel_readonly_swarm
    const singleConfigQuestion = router.classify({
      question: '请问这个配置文件里的超时参数和重试次数默认值分别是多少呢？',
    })
    assert.equal(singleConfigQuestion.mode, 'fast_path')

    // True multi-domain research with coordinating conjunction DOES trigger parallel_readonly_swarm
    const multiDomainSwarm = router.classify({
      question: '帮我梳理当前代码仓库分支提交、知识库文档方案以及线上待办进展的全貌',
    })
    assert.equal(multiDomainSwarm.mode, 'parallel_readonly_swarm')

    // Mixed read/write echo consults semantic triageModel when available instead of short-circuiting
    let triageCalled = 0
    const mockTriage = {
      model: 'internal/triage',
      firstParty: true,
      async generate<T>(): Promise<T> {
        triageCalled += 1
        return {
          mode: 'fast_path',
          confidence: 0.96,
          reason: 'verified read-only production health check',
          requiresVerification: false,
          suggestedSubagentCount: 0,
        } as unknown as T
      },
    }
    const semanticOverride = await router.classifyAsync(
      { question: '帮我查一下上次重构后的生产状态' },
      {
        triageModel: mockTriage,
        sensitivity: 'normal',
      },
    )
    assert.equal(triageCalled, 1)
    assert.equal(semanticOverride.mode, 'fast_path')
    assert.ok(semanticOverride.signals.includes('triage_semantic_classified'))
  })

  it('2. Self-Evolution: semantic draft-edit distillation, evidence/risk structural detectors, bilingual paraphrase attribution, and wake-from-sleep catch-up Dream', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v7-92plus-evolution-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    // 2a. Evidence anchor & risk/rollback structural principles
    const structDiff = analyzeDraftEditDiff(
      '我们已经优化了网关接口性能，今晚可以发版。',
      '我们已经优化了网关接口性能（详见 PR #412，压测 P99 从 180ms 降至 45ms）。前提是灰度观察 30 分钟，回滚方案：一键切回旧路由。',
    )
    assert.equal(structDiff.isInstanceSpecificOnly, false)
    assert.ok(structDiff.structuralPrinciples.some(p => p.includes('links, PR/commit refs, or explicit metric evidence')))
    assert.ok(structDiff.structuralPrinciples.some(p => p.includes('preconditions, risk boundaries, or rollback/fallback')))

    // 2b. Nuanced semantic edit (`isInstanceSpecificOnly`) distilled asynchronously via triageModel into dual-brain playbook
    const store = new Store(join(tmp, 'state.sqlite'))
    t.after(() => store.close())
    const dualBrain = new DualBrainKB({ baseDir: join(tmp, 'brains'), store })
    await dualBrain.init()

    const observedPrinciples: string[] = []
    const distilled = await distillSemanticStyleFromCorrectionAsync({
      owner: 'owner_v7',
      kind: 'draft_edited',
      scopeKey: 'project:core',
      originalText: '这个模块可能是因为下游超时才报错的，估计问题不大。',
      editedText: '根因已确认为下游连接池耗尽而非偶发抖动，我今天下班前闭环连接池扩容。',
      memfs: dualBrain.memfs,
      onObservation: (p) => observedPrinciples.push(p),
      triageModel: {
        model: 'internal/style-triage',
        firstParty: true,
        async generate<T>(): Promise<T> {
          return {
            isGeneralizablePrinciple: true,
            principles: [
              'Replace speculative root-cause guessing with verified causal statements and explicit personal ownership',
            ],
          } as unknown as T
        },
      },
      nowMs: Date.parse('2026-12-09T12:00:00.000Z'),
    })
    assert.equal(distilled.updated, true)
    assert.equal(observedPrinciples.length, 1)
    const workPlaybook = dualBrain.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(workPlaybook.includes('Replace speculative root-cause guessing'))

    // L4 guard blocks third-party triageModel on semantic style distillation
    let externalTriageLeak = 0
    await distillSemanticStyleFromCorrectionAsync({
      owner: 'owner_v7',
      kind: 'draft_edited',
      originalText: '先发第一版方案',
      editedText: '先发经过法务复核的正式版方案',
      sensitivity: 'l4',
      firstParty: false,
      memfs: dualBrain.memfs,
      triageModel: {
        model: 'external/mini',
        async generate<T>(): Promise<T> {
          externalTriageLeak += 1
          return { isGeneralizablePrinciple: true, principles: ['Should never run'] } as unknown as T
        },
      },
    })
    assert.equal(externalTriageLeak, 0)

    // 2c. Bilingual paraphrase-resilient memory attribution (English KB page -> Chinese paraphrased answer)
    const grounded = filterImplicitlyGroundedTargets(
      [
        {
          brain: 'work' as const,
          sourceKind: 'page' as const,
          sourceId: 'work:runbooks/gateway-postmortem',
          evidenceSnippet: 'Incident postmortem root cause: token bucket rate limiter quota exhausted during canary rollout.',
        },
        {
          brain: 'work' as const,
          sourceKind: 'page' as const,
          sourceId: 'work:hr/holiday-calendar',
          evidenceSnippet: 'Annual public holiday schedule and office pantry restock.',
        },
      ],
      {
        answerText: '根据之前的线上故障复盘结论，灰度发布期间报错的根因是限流令牌桶配额耗尽。',
      },
    )
    assert.equal(grounded.length, 1)
    assert.equal(grounded[0]!.sourceId, 'work:runbooks/gateway-postmortem')

    // 2d. Wake-from-Sleep / Overdue Catch-Up Dream + Migration 046 structured `layer` column
    let batteryPct = 15
    let charging = false
    const dreamEngine = new DreamEngine({
      store,
      dualBrain,
      nowMs: () => Date.parse('2026-12-10T09:00:00.000Z'),
      deviceStateProvider: () => ({
        isIdle: false,
        idleSeconds: 12, // User just opened laptop lid (not idle for 15m!)
        isCharging: charging,
        charging,
        batteryPercent: batteryPct,
      }),
      defaultConsolidate: async (ctx) => {
        ctx.writeWorktreePage({
          slug: 'projects/catchup-note',
          title: 'Wake Catch-Up Consolidated Note',
          compiledTruth: '- Consolidated overdue memory after laptop wake.',
        })
      },
    })

    // Unplugged < 25% battery is protected
    const lowBat = await dreamEngine.runWakeOrOverdueCatchUp({ owner: 'owner_v7' })
    assert.equal(lowBat.nightlyTriggered, false)
    assert.equal(lowBat.skippedReason, 'low_battery_unplugged')

    // Healthy battery (72% unplugged) after overnight sleep runs overdue L2_nightly + L3_weekly catch-up
    batteryPct = 72
    const caughtUp = await dreamEngine.runWakeOrOverdueCatchUp({ owner: 'owner_v7' })
    assert.equal(caughtUp.nightlyTriggered, true)
    assert.equal(caughtUp.weeklyTriggered, true)
    assert.ok(store.ops.getLastDreamRunAt('owner_v7', 'L2_nightly', { brain: 'work' }) !== null)
    assert.ok(store.ops.getLastDreamRunAt('owner_v7', 'L3_weekly') !== null)
  })

  it('3. EgressBroker defaults to selective credentials_only MITM in daemon and propagates full multi-toolchain CA env', (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v7-92plus-egress-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const daemon = createSuperAgentDaemon({
      config: {
        owner: 'owner_egress',
        stateDir: join(tmp, 'state'),
        apiPort: 0,
        egress: {
          allowedDomains: ['api.github.com', 'registry.npmjs.org'],
          secrets: [
            {
              id: 'gh_sec',
              hostPattern: 'api.github.com',
              vaultKey: 'github/token',
              targetHeader: 'Authorization',
              headerPrefix: 'Bearer ',
            },
          ],
        },
      },
      binaryProber: () => null,
      token: 'v7-egress-token-0001',
      hasModelCredentials: () => false,
    })

    assert.equal(daemon.config.egress.tlsMitm, 'credentials_only')
    const certPath = daemon.egressBroker.writeCaCertFile(join(tmp, 'certs'))
    const proxyEnv = daemon.egressBroker.getLoopbackProxyEnv({ caCertPath: certPath })
    assert.equal(proxyEnv.CURL_CA_BUNDLE, certPath)
    assert.equal(proxyEnv.REQUESTS_CA_BUNDLE, certPath)
    assert.equal(proxyEnv.CARGO_HTTP_CAINFO, certPath)
    assert.equal(proxyEnv.DENO_CERT, certPath)

    const sanitized = sanitizeChildEnv({
      baseEnv: {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-must-be-stripped',
        AWS_SECRET_ACCESS_KEY: 'aws-must-be-stripped',
      },
      caCertPath: certPath,
    })
    assert.equal(sanitized.CURL_CA_BUNDLE, certPath)
    assert.equal(sanitized.REQUESTS_CA_BUNDLE, certPath)
    assert.equal(sanitized.CARGO_HTTP_CAINFO, certPath)
    assert.equal(sanitized.DENO_CERT, certPath)
    assert.equal(sanitized.OPENAI_API_KEY, undefined)
    assert.equal(sanitized.AWS_SECRET_ACCESS_KEY, undefined)
  })

  it('4. Cross-Scenario personal-ops pack (Calendar conflicts, R5/R6 redlines, Mail->Loops triage,HMAC webhook) & hot /api/packs toggle', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'v7-92plus-personal-ops-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    // 4a. Calendar conflict detection
    const conflicts = detectCalendarConflicts([
      {
        eventId: 'ev1',
        title: 'Architecture Review',
        startIso: '2026-12-10T10:00:00.000Z',
        endIso: '2026-12-10T11:00:00.000Z',
        attendees: ['alice@example.com'],
      },
      {
        eventId: 'ev2',
        title: 'Customer Escalation Sync',
        startIso: '2026-12-10T10:30:00.000Z',
        endIso: '2026-12-10T11:15:00.000Z',
        attendees: ['bob@example.com'],
      },
    ])
    assert.equal(conflicts.length, 1)
    assert.equal(conflicts[0]!.overlapMinutes, 30)

    // 4b. ChannelWriter R5 commitment & R6 large_audience redlines
    const pack = createPersonalOpsPack({ largeAudienceThreshold: 4 })
    const calWriter = pack.channelWriters!.find(w => w.channelId === 'calendar_invite')!
    const blockedInvite = await calWriter.redlineCheck!({
      channel: 'calendar_invite',
      kind: 'create_event',
      target: 'team@example.com',
      payload: { title: 'All-Hands', attendees: ['a@x', 'b@x', 'c@x', 'd@x'] },
      redLines: [],
    })
    assert.equal(blockedInvite.blocked, true)
    assert.deepEqual(blockedInvite.redLines, ['commitment', 'large_audience'])

    // 4c. Live Engine HTTP /api/packs available listing, hot enable/disable, and HMAC webhook -> open_loops
    const request = await loopbackClient(t)
    const clock = new VirtualClock('2026-12-10T08:00:00.000Z')
    const token = 'v7-owner-token-92plus'
    const whSecret = 'whsec_personal_ops_92plus'
    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath: join(tmp, 'engine.sqlite'),
      apiPort: 0,
      security: {
        webhookSecrets: { 'personal-ops': whSecret },
      },
      personalAccess: {
        owner: 'owner_ops',
        token,
        canView: () => true,
        knowledge: { canRead: () => true, canCorrect: () => true },
      },
    })
    const baseUrl = await engine.start()
    t.after(async () => { await engine.stop() })
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const listBefore = await request(`${baseUrl}/api/packs`, { headers: authHeaders }).then(r => r.json()) as {
      items: Array<{ id: string; enabled: boolean }>
      available: Array<{ id: string; enabled: boolean }>
    }
    assert.ok(listBefore.available.some(p => p.id === 'personal-ops' && p.enabled === false))

    // Hot-enable personal-ops pack at runtime via HTTP
    const enableRes = await request(`${baseUrl}/api/packs/personal-ops/enable`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(enableRes.status, 200)
    assert.ok(engine.toolRegistry()?.get('calendar_agenda_read'))
    assert.ok(engine.toolRegistry()?.get('mail_inbox_triage'))
    assert.ok(engine.toolRegistry()?.get('ops_clip_to_kb_and_loop'))
    assert.equal(engine.channelRouter()?.hasWriter('calendar_invite'), true)
    const routineId = 'personal-ops.morning_agenda'
    const routine = () => engine.routineScheduler()?.getRoutine(routineId)
    assert.equal(routine()?.state, 'active')
    assert.equal(routine()?.agentSpecId, 'personal-ops-chief')

    // Send HMAC-SHA256 actionable mail webhook into personal-ops -> verifies open_loops projection
    const bodyStr = JSON.stringify({
      kind: 'mail_thread',
      threadId: 'th_q4_contract',
      subject: 'Q4 Partnership Contract Sign-off',
      from: 'partner@acme.example',
      snippet: 'Please confirm the updated SLA clause before Friday.',
      actionRequired: true,
    })
    const signed = signWebhookPayload({
      secret: whSecret,
      body: bodyStr,
      timestampSec: Math.floor(clock.now().getTime() / 1000),
    })
    const whRes = await request(`${baseUrl}/api/webhooks/personal-ops`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signed.headers,
        'x-mec-event-id': 'deliv_001',
      },
      body: bodyStr,
    })
    assert.equal(whRes.status, 200)

    const loopsRes = await request(`${baseUrl}/api/open-loops`, { headers: authHeaders }).then(r => r.json()) as {
      items: Array<{ title: string; state: string }>
    }
    assert.ok(loopsRes.items.some(l => l.title.includes('Q4 Partnership Contract Sign-off') && l.state === 'pending_me'))

    // Hot-disable personal-ops pack -> unregisters its tools cleanly
    const disableRes = await request(`${baseUrl}/api/packs/personal-ops/disable`, {
      method: 'POST',
      headers: authHeaders,
    })
    assert.equal(disableRes.status, 200)
    assert.equal(engine.toolRegistry()?.get('calendar_agenda_read'), undefined)
    assert.equal(engine.channelRouter()?.hasWriter('calendar_invite'), false)
    assert.equal(routine()?.state, 'paused')
    await engine.stop()
    const restarted = await engine.start()
    assert.equal(engine.channelRouter()?.hasWriter('calendar_invite'), false)
    assert.equal(routine()?.state, 'paused')
    for (let i = 0; i < 2; i++) {
      const res = await request(restarted + '/api/packs/personal-ops/enable', { method: 'POST', headers: authHeaders })
      assert.equal(res.status, 200)
    }
    assert.equal(routine()?.state, 'active')
    assert.equal(engine.routineScheduler()?.listRoutines('owner_ops').filter(r => r.routineId === routineId).length, 1)
    await engine.stop()
    await engine.start()
    assert.ok(engine.toolRegistry()?.get('calendar_agenda_read'))
    assert.equal(engine.channelRouter()?.hasWriter('calendar_invite'), true)
    assert.equal(routine()?.state, 'active')
  })
})
