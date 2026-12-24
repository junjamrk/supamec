import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { createChiefTools } from '../chief/tools.ts'
import { loopbackClient } from './loopback.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { formatRef, type Ref } from '../domain.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError, OutboundStore } from '../outbound/intents.ts'
import { DEFAULT_SEND_LEVEL } from '../outbound/send-plan.ts'
import { FACTORY_DEFAULTS, UnifiedPolicyGate } from '../policy/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { evaluateProactiveTrigger } from '../proactivity/engine.ts'
import { wireProactivitySubsystems } from '../bootstrap/proactivity.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { DreamEngine } from '../knowledge/dream.ts'
import { ScenarioPackRegistry } from '../../packs/types.ts'
import { autoEnableDetectedPacks, DEFAULT_ENABLED_PACKS } from '../../packs/index.ts'
import {
  createFeishuPack,
  createStreamingFeishuConnector,
  FeishuCliSource,
  type LarkxStreamTransport,
} from '../../packs/feishu/index.ts'
import { Store } from '../storage/store.ts'

function gitRun(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('M9: Streaming Feishu, Voice PCM & Event, Proactivity/Attention/Outbound initiative=3 & agent Drafts', () => {
  it('1. enables default packs [coding, research, github] (voice is frozen, opt-in) and auto-adds personal-ops when icalBuddy is detected', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm9-packs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    assert.deepEqual(DEFAULT_ENABLED_PACKS, ['coding', 'research', 'github', 'work'])

    const daemonWithoutCalendar = createSuperAgentDaemon({
      config: { owner: 'owner_m9', stateDir: join(dir, 's1'), apiPort: 0 },
      binaryProber: () => null,
      token: 'm9-test-token-0001',
      hasModelCredentials: () => false,
    })
    assert.deepEqual(daemonWithoutCalendar.packsEnabled, ['coding', 'research', 'github', 'work'])

    const daemonWithCalendar = createSuperAgentDaemon({
      config: { owner: 'owner_m9', stateDir: join(dir, 's2'), apiPort: 0 },
      binaryProber: (bin) => (bin === 'icalBuddy' ? '/usr/local/bin/icalBuddy' : null),
      token: 'm9-test-token-0002',
      hasModelCredentials: () => false,
    })
    assert.deepEqual(daemonWithCalendar.packsEnabled, ['coding', 'research', 'github', 'work', 'personal-ops'])

    const reg = new ScenarioPackRegistry()
    const detected = autoEnableDetectedPacks(reg, {
      enabledPackIds: DEFAULT_ENABLED_PACKS,
      binaryProber: (bin) => (bin === 'icalBuddy' ? '/opt/bin/icalBuddy' : null),
    })
    assert.ok(detected.includes('personal-ops'))
    assert.ok(reg.get('personal-ops'))
  })

  it('2. wires streaming FeishuReadConnector (larkx push + backfill) into SensorBus with verified feishu-cli fallback', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm9-feishu-stream-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const chatId = '700100200300'
    const selfId = '100001'
    const peerId = '100002'
    let larkxOnline = true
    let pushResolved = false
    let pushArmed = false
    let releasePush!: () => void
    const pushGate = new Promise<void>((resolve) => { releasePush = resolve })

    const fakeLarkxTransport: LarkxStreamTransport = {
      async me() {
        if (!larkxOnline) throw new Error('larkx offline')
        return { hasLogin: true, account: 'work', region: 'feishu', userId: selfId }
      },
      async chats() {
        if (!larkxOnline) throw new Error('larkx offline')
        return [{ chatId, type: 1, name: 'Alice DM', lastPosition: 0 }]
      },
      async history(targetChatId, opts) {
        if (!larkxOnline) throw new Error('larkx offline')
        if (targetChatId !== chatId) return []
        const nowSec = Math.floor(Date.now() / 1000)
        const rows = [
          {
            msg_id: '790000000001',
            chat_id: chatId,
            position: 1,
            sender_id: peerId,
            sender_name: 'Alice',
            sender_type: 'user',
            create_time: String(nowSec - 60),
            msg_type_name: 'TEXT',
            content: JSON.stringify({ text: 'Backfilled message from larkx: 请帮忙确认下今天上线安排？' }),
          },
          ...(pushArmed
            ? [{
                msg_id: '790000000002',
                chat_id: chatId,
                position: 2,
                sender_id: peerId,
                sender_name: 'Alice',
                sender_type: 'user',
                create_time: String(nowSec - 5),
                msg_type_name: 'TEXT',
                content: JSON.stringify({ text: 'Live push message from larkx: 请你确认发布时间？' }),
              }]
            : []),
        ]
        if (typeof opts?.start === 'number') {
          const count = opts.count ?? 100
          return rows.filter(r => r.position >= opts.start! && r.position < opts.start! + count) as never
        }
        const count = opts?.count ?? 1
        return rows.slice(-count) as never
      },
      async messages() {
        return []
      },
      async *listen(opts) {
        await pushGate
        pushArmed = true
        yield {
          chatId,
          messageId: '790000000002',
          position: 2,
        } as never
        pushResolved = true
        await new Promise<void>((resolve) => {
          if (opts?.signal?.aborted) { resolve(); return }
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }

    const fakeCliSource = new FeishuCliSource(
      { tenant: 'local', profile: 'work', appId: 'cli_app_1', openId: 'ou_self_1' },
      {
        async status() {
          return { appId: 'cli_app_1', openId: 'ou_self_1', grantedAt: '2026-12-08T00:00:00Z', available: true }
        },
        async listChats() {
          return { items: [{ chatId: 'oc_cli_room_1', kind: 'dm', title: 'Alice CLI DM' }] }
        },
        async exactHistory(cid, fromMs, toMs) {
          return {
            items: [{
              message_id: 'om_cli_fallback_1',
              chat_id: cid,
              create_time: String(Math.min(toMs, Math.max(fromMs, 1_765_000_010_000))),
              msg_type: 'text',
              sender: { id: 'ou_peer_1', id_type: 'open_id', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'Verified feishu-cli fallback message' }) },
            }],
          }
        },
      },
    )

    // Test failover helper directly first
    const streaming = createStreamingFeishuConnector({
      tenant: 'local',
      account: 'work',
      home: dir,
      python: 'python3',
      region: 'feishu',
      userId: selfId,
      roomIds: [chatId],
      transport: fakeLarkxTransport,
      lease: () => () => {},
      fallbackCli: fakeCliSource,
    })
    assert.equal((await streaming.status()).link, 'online')
    assert.equal((await streaming.probe(formatRef({ platform: 'feishu', tenant: 'local', kind: 'conversation', nativeId: chatId }))).live, 'push')

    const { owner: member, grantVersion } = await streaming.me()
    // Flip larkx offline -> fails over to verified feishu-cli fallback!
    larkxOnline = false
    const fbStatus = await streaming.status()
    assert.equal(fbStatus.link, 'degraded')
    const cliStreams = await streaming.streams()
    assert.ok(cliStreams.items.some(r => r.includes('oc_cli_room_1')))
    const fbBackfill = await streaming.backfill(
      cliStreams.items[0]!,
      '2025-12-01T00:00:00.000Z',
      '2026-12-31T00:00:00.000Z',
    )
    assert.equal(fbBackfill.items.length, 1)
    assert.equal(fbBackfill.items[0]?.id.includes('om_cli_fallback_1'), true)

    // Wire live larkx transport via createFeishuPack into createSuperAgentDaemon -> SensorBus
    larkxOnline = true
    const feishuStreamingPack = createFeishuPack({ larkxTransport: fakeLarkxTransport })
    const streamRef = formatRef({ platform: 'feishu', tenant: 'local', kind: 'conversation', nativeId: chatId })
    const pushed = formatRef({ platform: 'feishu', tenant: 'local', kind: 'message', nativeId: '790000000002' })
    let oldCalls = 0, judgments = 0
    const daemon = createSuperAgentDaemon({
      packs: [feishuStreamingPack],
      triageModel: {
        model: 'fake-m9-triage',
        async generate() {
          oldCalls++
          throw new Error('No implicit reading through the legacy triage model')
        },
      },
      config: {
        owner: 'owner_m9',
        tenant: 'local',
        stateDir: join(dir, 'daemon'),
        apiPort: 0,
        packs: { enabled: ['feishu'], config: {} },
        connectors: {
          feishu: {
            larkx: { account: 'work', home: dir, python: 'python3', region: 'feishu', userId: selfId, roomIds: [chatId] },
            cli: { enabled: false },
          },
        },
        proactivity: { quietHours: '00:00-00:00', allowP0Breakthrough: true, briefingTimes: [], briefingEnabled: false },
      },
      token: 'm9-feishu-token-1234',
      hasModelCredentials: () => false,
    })
    assert.ok(daemon.connectors.includes('feishu-read'))
    const baseUrl = await daemon.start()
    try {
      const ambient = daemon.ambientEngagement()!
      ambient.setGroupPolicy('owner_m9', streamRef, { groupPolicy: 'every_message' })
      releasePush()
      const deadline = Date.now() + 3_000
      while (!pushResolved && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      // Production SensorBus inboundDebounceMs defaults to 2500ms for persistent SQLite daemons
      let loopsJson: { items: Array<{ title: string }> } = { items: [] }
      const flushDeadline = Date.now() + 5_000
      while (Date.now() < flushDeadline) {
        await ambient.evaluateRoom('owner_m9', streamRef, { force: true })
        const loopsRes = await request(`${baseUrl}/api/open-loops`, {
          headers: { 'X-Mec-Token': 'm9-feishu-token-1234' },
        })
        assert.equal(loopsRes.status, 200)
        loopsJson = await loopsRes.json() as { items: Array<{ title: string }> }
        if (loopsJson.items.some(item => item.title.includes('Live push message from larkx'))) break
        // 09 §4.12：未指定阅读方时保留待判。只对实际推送且授权相同的消息提供夹具判断。
        const observed = ambient.getObservation('owner_m9', streamRef, pushed)
        if (observed?.reason === 'waiting_for_reader') {
          assert.equal(observed.status, 'observed')
          assert.deepEqual(observed.grant, { connector: 'feishu-read', member, version: grantVersion })
          ambient.resumePending('owner_m9')
          const result = await ambient.evaluateRoom('owner_m9', streamRef, {
            force: true,
            judge(batch) {
              const message = batch.find(item => item.eventId === pushed)
              if (!message) return null
              judgments++
              return { engage: true, reason: 'Feishu message requires owner confirmation',
                triggerEventId: message.eventId, sorEvidenceRefs: [message.eventId], replyText: '收到，下午 3 点确认' }
            },
          })
          assert.deepEqual(result.promotedIds, [pushed])
        }
        await new Promise(r => setTimeout(r, 150))
      }
      assert.ok(pushResolved, 'Fake LarkxStreamTransport.listen should have pushed into SourceRunner -> SensorBus')
      assert.equal(oldCalls, 0)
      assert.equal(judgments, 1)
      assert.equal(ambient.getObservation('owner_m9', streamRef, pushed)?.status, 'received')
      assert.ok(loopsJson.items.length >= 1, 'Streaming Feishu push/backfill should project open loops through SensorBus')
      assert.ok(loopsJson.items.some(item => item.title.includes('Live push message from larkx')))
    } finally {
      releasePush()
      await daemon.stop()
    }
  })

  it('4. emits voice.transcript.ready on /api/voice/ingest and dispatches voice.meeting_summary routine', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'm9-voice-event-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const token = 'm9-voice-token-1234'
    const daemon = createSuperAgentDaemon({
      config: {
        owner: 'owner_m9',
        stateDir: join(dir, 'state'),
        apiPort: 0,
        packs: { enabled: ['coding', 'research', 'voice'], config: {} },
        proactivity: { quietHours: '23:00-08:00', allowP0Breakthrough: true, briefingTimes: [], briefingEnabled: false },
      },
      token,
      hasModelCredentials: () => false,
    })
    const url = await daemon.start()
    try {
      const ac = new AbortController()
      const sseRes = await request(`${url}/api/events`, {
        headers: { 'X-Mec-Token': token },
        signal: ac.signal,
      })
      assert.equal(sseRes.status, 200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuffer = ''
      const readLoop = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            sseBuffer += decoder.decode(value, { stream: true })
            if (sseBuffer.includes('voice.transcript.ready')) break
          }
        } catch {
          // Aborted cleanly
        }
      })()

      const ingestRes = await request(`${url}/api/voice/ingest`, {
        method: 'POST',
        headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meetingId: 'mtg_m9_1',
          title: 'M9 Architecture Sync',
          startedAtIso: '2026-12-08T10:00:00.000Z',
          segments: [{ speaker: 'owner_m9', track: 'self', startMs: 1000, text: 'I will finalize M9 today.' }],
        }),
      })
      assert.equal(ingestRes.status, 200)

      await Promise.race([readLoop, new Promise(r => setTimeout(r, 1500))])
      ac.abort()
      assert.match(sseBuffer, /voice\.transcript\.ready/)
      assert.equal(sseBuffer.includes('voice.ingested'), false)
    } finally {
      await daemon.stop()
    }
  })

  it('5. enforces initiative=3 defaults, stylePlaybook interpolation, attentionDecision.channel fidelity, and agent draft legality', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm9-proactivity-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-08T03:00:00.000Z')
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    assert.equal(FACTORY_DEFAULTS.initiative, 3)
    assert.equal(FACTORY_DEFAULTS.autonomyLevel, 'ask')
    assert.equal(DEFAULT_SEND_LEVEL, 'ask')

    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const policyGate = new UnifiedPolicyGate(db, { nowMs: () => clock.now().getTime() })
    assert.equal(policyGate.resolveDials('owner_m9').initiative.value, 3)

    // attentionDecision.channel respected directly: silent & decide/digest
    const attention = new AttentionEngine(db, { nowMs: () => clock.now().getTime() })
    const silentDec = evaluateProactiveTrigger(store, {
      owner: 'owner_m9',
      trigger: 'event',
      tier: 'L1',
      groupKey: 'bot-room',
      ref: 'ev-bot',
      title: 'Bot noise',
      isBot: true,
      nowMs: clock.now().getTime(),
    }, { attentionEngine: attention, enforceCalibration: false })
    assert.equal(silentDec.action, 'silent')

    const lockedDec = evaluateProactiveTrigger(store, {
      owner: 'owner_m9',
      trigger: 'event',
      tier: 'L1',
      groupKey: 'locked-room',
      ref: 'ev-lock',
      title: 'Screen locked notice',
      someoneBlocked: true,
      nowMs: clock.now().getTime(),
    }, {
      attentionEngine: attention,
      enforceCalibration: false,
      presence: { locked: true, updatedAt: clock.now().getTime(), canNotify: true, canNotifyAt: clock.now().getTime() },
    })
    assert.equal(lockedDec.action, 'defer_to_digest')
    assert.equal(lockedDec.attention?.channel, 'decide')

    // stylePlaybook interpolation in proactivity.ts (sanitized, no private tags)
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => clock.now().getTime() })
    t.after(() => dualBrain.close())
    await dualBrain.writePage({
      brain: 'work',
      slug: 'system/style-playbook',
      title: 'Style Playbook',
      compiledTruth: '- Concise bullet points\n<private_memory>secret-token</private_memory>',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      caller: 'owner',
      nowMs: clock.now().getTime(),
    })
    const memoryRouter = new MemoryRouter({ store, dualBrain, nowMs: () => clock.now().getTime() })
    await memoryRouter.init('owner_m9')
    const dreamEngine = new DreamEngine({ store, dualBrain, nowMs: () => clock.now().getTime() })

    let capturedSpawnArgs: Record<string, unknown> | undefined
    const proactivity = wireProactivitySubsystems({
      options: {
        dbPath: ':memory:',
        connectors: {},
        capabilities: [],
        clock,
      } as never,
      config: {
        owner: 'owner_m9',
        policy: { knowledgeEnabled: true, settings: () => ({ version: 'v4', privateEnabled: true }), canRead: () => true, readSource: async () => null },
        chief: {
          model: {
            model: 'Aiden/chief',
            async turn() {
              return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 }, model: 'Aiden/chief', latencyMs: 1 }
            },
          },
          defaultProject: 'P',
        },
      },
      store,
      ownerForKnowledge: 'owner_m9',
      packRegistry: new ScenarioPackRegistry(),
      policyGate,
      dualBrain,
      memoryRouter,
      dreamEngine,
      refs: {
        api: undefined,
        activeConnectors: {},
        sources: [],
        caps: undefined,
        worker: undefined,
        verifyBriefing: undefined,
        chats: undefined,
        documents: undefined,
        discovery: undefined,
        dualBrain,
        tempBrainsDir: undefined,
        tempAgentsDir: undefined,
        harness: {
          store: {
            getAgentSpec: () => ({ specId: 'pre-research-worker' }),
            readBoardMessages: () => [{ body: 'Draft summary body' }],
          },
          startRun: () => ({ run: { runId: 'run_style_1' } }),
          defineAgent: () => {},
          spawn: async (args: Record<string, unknown>) => {
            capturedSpawnArgs = args
            return { sessions: [{ sessionId: 'sess_style_1' }] }
          },
          waitForSessionIdle: async () => {},
          stopRun: async () => {},
        } as never,
        harnessTools: undefined,
        chief: undefined,
        outboundGate: undefined,
        specSync: undefined,
        skillLoader: undefined,
        mcpClientHub: undefined,
        packRegistry: undefined,
        sensorBus: undefined,
        workspaceWatcher: undefined,
        stallTimer: undefined,
        routineTimer: undefined,
        maintenanceTimer: undefined,
        maybeRunDeferredAgency: undefined,
      },
      getCardRouter: () => undefined,
      getOutboundGate: () => undefined,
    })

    proactivity.maybeRunDeferredAgency({
      stream: 'ref:feishu/local/conversation/dm1',
      title: 'Please confirm schedule',
      sourceRef: 'ref:feishu/local/message/m1',
      atMs: clock.now().getTime(),
    })
    await new Promise(r => setTimeout(r, 80))
    assert.ok(String(capturedSpawnArgs?.stylePlaybook ?? '').includes('Concise bullet points'))
    assert.equal(String(capturedSpawnArgs?.stylePlaybook ?? '').includes('secret-token'), false)
    const cards = proactivity.deferredAgency.listActiveCardsForConversation('owner_m9', 'ref:feishu/local/conversation/dm1')
    assert.equal(cards.length, 1)
    assert.ok(cards[0]!.draftText?.includes('Concise bullet points'))
    assert.equal(cards[0]!.draftText?.includes('secret-token'), false)

    // desk-tools create_draft uses initiatedBy='agent' without owner spoofing, allowed at initiative=3, blocked at initiative=1
    const outboundStore = new OutboundStore(db)
    outboundStore.registerChannel({ channelId: 'manual', packId: 'core', kind: 'im', displayName: 'Manual', requiresRedlineCheck: true })
    const gate = new OutboundGate({
      store: outboundStore,
      breaker: new AutoSendBreaker(db),
      clock,
      policyGate,
      connector: { async write() { return { state: 'unsupported' } }, async reconcile() { return { state: 'unknown' } } },
    })
    const dm: Ref = 'ref:feishu/local/conversation/dm1'
    const peer: Ref = 'ref:feishu/local/participant/u2'
    let capturedInitiator: string | undefined
    const origCreateDraft = gate.createDraft.bind(gate)
    gate.createDraft = (input) => {
      capturedInitiator = input.initiatedBy
      return origCreateDraft(input)
    }

    const createDraftTool = createChiefTools().find(tool => tool.name === 'create_draft')!
    const agentRes = createDraftTool.execute(
      { target: dm, targetKind: 'dm', text: 'Agent-initiated draft', sourceRef: 'ref:feishu/local/message/m2', audience: [peer] },
      { owner: 'owner_m9', store, clock, origin: 'agent_inferred', outboundGate: gate },
    ) as { ok: boolean; state: string; sent: boolean }
    assert.equal(capturedInitiator, 'agent')
    assert.equal(agentRes.ok, true)
    assert.equal(agentRes.state, 'draft')
    assert.equal(agentRes.sent, false)

    // Unauthorized background write still throws 403 p1_manual_only even at initiative=3
    assert.throws(
      () => gate.createDraft({
        owner: 'owner_m9',
        initiatedBy: 'background',
        project: 'P',
        sourceRef: 'bg/1',
        target: dm,
        targetKind: 'dm',
        op: { kind: 'send', text: 'bg' },
        knowledgeRevisions: [],
        audience: [peer],
        grantVersion: 'g1',
      }),
      err => err instanceof OutboundError && err.status === 403 && err.code === 'p1_manual_only',
    )

    // Explicit dial initiative=1 enforces P1 manual-only gating for initiatedBy='agent'
    policyGate.setDial('owner_m9', 'owner', 'initiative', 1, clock.now().getTime())
    assert.throws(
      () => gate.createDraft({
        owner: 'owner_m9',
        initiatedBy: 'agent',
        project: 'P',
        sourceRef: 'ag/blocked',
        target: dm,
        targetKind: 'dm',
        op: { kind: 'send', text: 'blocked in p1' },
        knowledgeRevisions: [],
        audience: [peer],
        grantVersion: 'g1',
      }),
      err => err instanceof OutboundError && err.status === 403 && err.code === 'p1_manual_only',
    )
  })
})
