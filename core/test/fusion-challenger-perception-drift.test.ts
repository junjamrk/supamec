import { MIGRATIONS } from '../storage/migrations/index.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { AhoCorasickMatcher, scanOutboundDrift } from '../outbound/drift-guard.ts'
import { OutboundGate, type OutboundConnector } from '../outbound/gate.ts'
import { ensurePolicyAndChannelsSchema, policyAndChannelsMigration } from '../outbound/intents.ts'
import { noAction, replayReading } from './perception/eval/recorded-model.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { NdjsonEventStreamSource, type NdjsonSpawnLike } from '../connectors/ndjson-event-stream.ts'
import { migrate } from '../storage/migrate.ts'
import { Store } from '../storage/store.ts'
import { FeishuNdjsonEventStreamSource, parseFeishuNdjsonLine } from '../../packs/feishu/connectors/feishu-cli/stream-source.ts'
import { PerceptionEngine } from '../perception/engine.ts'

class MockSpawnProcess extends EventEmitter implements NdjsonSpawnLike {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false

  kill(): boolean {
    this.killed = true
    return true
  }
}

describe('Gate 2 Challenger Shard 1 — Perception, Concurrency, OOB, DEEP_FLOW, Drift Guard & fast_path Regressions', () => {
  it('1. PerceptionEngine({ db }) inside active SQLite transaction + SAVEPOINT rollback leaves db open and atomic', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'g2-s1-tx-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'tx.sqlite'))
    t.after(() => { try { db.close() } catch {} })

    migrate(db, MIGRATIONS)
    db.exec('BEGIN IMMEDIATE')
    const engine = new PerceptionEngine({ db, defaultOwner: 'owner-tx' })
    db.exec('SAVEPOINT sp_test_tx')
    await engine.ingest({
      kind: 'chat',
      eventId: 'ev_tx_rollback',
      owner: 'owner-tx',
      streamId: 'oc_tx',
      audienceScope: 'dm:oc_tx',
      senderId: 'ou_peer',
      senderKind: 'human',
      isSelf: false,
      text: '请帮我核对一下本周发布的版本窗口',
      timestampMs: 1_760_000_000_000,
    }, { immediateFlush: true })
    db.exec('ROLLBACK TO sp_test_tx; RELEASE sp_test_tx')
    db.exec('COMMIT')

    const sitCount = (db.prepare('SELECT COUNT(*) AS c FROM situations').get() as { c: number }).c
    assert.equal(sitCount, 0)
    engine.close()
    assert.equal((db.prepare('SELECT 1 AS ok').get() as { ok: number }).ok, 1)
  })

  it('2. PerceptionBridge.onOutboundSelfReply must complete < 1s even while a reading decision is in flight', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'g2-s1-oob-race-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const now = 1_760_000_000_000
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const deferredAgency = new DeferredAgencyCoordinator(store, { maxConcurrentPreResearch: 2 })
    t.after(() => deferredAgency.dispose())

    let modelCalled = 0
    const bridge = new PerceptionBridge({
      db: store.rawDb,
      owner: 'o1',
      openLoops,
      attentionEngine,
      deferredAgency,
      clockMs: () => now,
    })

    const stream1 = formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_s1' })
    // Two ambiguous messages in one authorized room exercise the in-flight triage model.
    // A separate account or room has no implicit authority to join that discussion.
    await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now,
      immediateFlush: false,
      row: {
        conversationKind: 'group',
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm1' }),
        stream: stream1,
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'u1' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'alpha beta login stage' }] }] },
      },
    })

    const tLater = now + 1000
    await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: tLater,
      immediateFlush: true,
      row: {
        conversationKind: 'group',
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm2' }),
        stream: stream1,
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'u2' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(tLater).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'alpha beta cache' }] }] },
      },
    })
    const slowIngest = replayReading([{ id: 'm2', evidence: 'alpha beta cache', answers: noAction }], async () => {
      modelCalled += 1
      await new Promise(resolve => setTimeout(resolve, 1500))
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(modelCalled, 1)
    const t0 = Date.now()
    const oob = await bridge.onOutboundSelfReply({
      owner: 'o1',
      stream: stream1,
      text: '我已处理',
      nowMs: tLater + 100,
    })
    const wallMs = Date.now() - t0
    assert.equal((await slowIngest).m2?.answered, false)

    assert.equal(modelCalled, 1)
    assert.ok(wallMs < 1000, `Expected <1s OOB cancellation even during concurrent triageModel call, took ${wallMs}ms (oob.elapsedMs=${oob.elapsedMs}ms)`)
  })

  it('3. NdjsonEventStreamSource & parseFeishuNdjsonLine reject empty/array JSON, preserve split UTF-8 CJK, flush EOF line, and fallback <= 500ms on stalled ready-marker', async () => {
    assert.equal(parseFeishuNdjsonLine('{}', 't1'), null, 'Empty JSON object must not synthesize a Change event')
    assert.equal(parseFeishuNdjsonLine('[1,2,3]', 't1'), null, 'JSON array must not synthesize a Change event')

    const proc = new MockSpawnProcess()
    const received: Change[] = []
    const src = new FeishuNdjsonEventStreamSource({
      tenant: 't1',
      readyMarker: /ready/i,
      readyTimeoutMs: 450,
      fallbackTransitionMs: 250,
      spawnFn: () => proc,
      onEvents: (evs) => { received.push(...evs) },
      backfillHandler: async () => ({ events: [], nextCursor: null }),
    })
    src.start()
    proc.stderr.write('ready\n')

    const cjkPayload = JSON.stringify({
      id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'utf8_1' }),
      stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_utf8' }),
      author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'u1' }),
      isSelf: false,
      authorKind: 'human',
      occurredAt: '2026-12-09T00:00:00.000Z',
      kind: 'message.created',
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '测试中文分片' }] }] },
    }) + '\n'
    const buf = Buffer.from(cjkPayload, 'utf8')
    const splitIdx = buf.indexOf(Buffer.from('测试', 'utf8')) + 1
    proc.stdout.write(buf.subarray(0, splitIdx))
    await new Promise((r) => setTimeout(r, 15))
    proc.stdout.write(buf.subarray(splitIdx))
    await new Promise((r) => setTimeout(r, 25))

    const spanText = (received[0]?.content?.blocks[0] as { spans: Array<{ text: string }> } | undefined)?.spans[0]?.text
    assert.equal(spanText, '测试中文分片', `Split UTF-8 CJK bytes must decode cleanly without U+FFFD, got: ${spanText}`)

    // Trailing valid NDJSON without trailing newline before EOF must still be flushed
    proc.stdout.write(JSON.stringify({
      id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'tail_1' }),
      stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_tail' }),
      author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'u1' }),
      isSelf: false,
      authorKind: 'human',
      occurredAt: '2026-12-09T00:00:01.000Z',
      kind: 'message.created',
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'trailing no newline' }] }] },
    }))
    proc.stdout.end()
    proc.emit('exit', 0, null)
    await new Promise((r) => setTimeout(r, 300))
    src.stop()
    assert.equal(received.length, 2, 'Trailing NDJSON line without newline must be flushed on stream end/exit')

    // Default stalled ready-marker must transition to fallback_polling within <= 500ms
    const stallProc = new MockSpawnProcess()
    const stallSrc = new NdjsonEventStreamSource<unknown>({
      command: 'lark-cli',
      args: ['event', 'consume'],
      readyMarker: /ready/i,
      spawnFn: () => stallProc,
      parseLine: () => null,
      onEvents: () => {},
      backfillFromWatermark: async () => ({ events: [] }),
    })
    stallSrc.start()
    await new Promise((r) => setTimeout(r, 500))
    const modeAt500 = stallSrc.getMode()
    stallSrc.stop()
    assert.equal(modeAt500, 'fallback_polling', `Expected fallback_polling within <= 500ms on stalled ready-marker, got ${modeAt500}`)
  })

  it('4. DEEP_FLOW blocks non-boss urgent-keyword spoofing & non-urgent boss DMs, allows non-boss P0 production alerts, and ignores locked window_focus_5s', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'g2-s1-deepflow-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const now = Date.parse('2026-12-09T06:00:00.000Z')
    const openLoops = new UnifiedLoopLedger(store.rawDb, { nowMs: () => now })
    const attentionEngine = new AttentionEngine(store.rawDb, { nowMs: () => now })
    const bridge = new PerceptionBridge({ db: store.rawDb, owner: 'owner1', openLoops, attentionEngine, clockMs: () => now })

    await bridge.recordPresence({ owner: 'owner1', frontApp: 'Cursor', focusMode: 'deep_work', timestampMs: now })

    // 4a. Non-boss group peer using "尽快" must NOT spoof an interrupt / bypass DEEP_FLOW
    const spoofRes = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now + 1000,
      isBoss: false,
      isP0: false,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_spoof' }),
        stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_group_casual' }),
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_random_peer' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now + 1000).toISOString(),
        kind: 'message.created',
        content: {
          blocks: [{
            type: 'text',
            spans: [
              { type: 'mention', label: '@owner1', ref: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'owner1' }) },
              { type: 'text', text: ' 麻烦尽快帮我看看这个普通文档？' },
            ],
          }],
        },
      },
    })
    assert.equal(spoofRes.interruptedLoopIds.length, 0, 'Non-boss casual group message must NOT break through DEEP_FLOW')

    // 4b. Non-boss automated P0 production alert (isP0: true) MUST break through DEEP_FLOW
    const prodP0Res = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now + 2000,
      isBoss: false,
      isP0: true,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_prod_p0' }),
        stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_oncall_alerts' }),
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'oncall_bot' }),
        isSelf: false,
        authorKind: 'bot',
        occurredAt: new Date(now + 2000).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '[P0 Alert] Payment gateway 5xx > 30%' }] }] },
      },
    })
    assert.equal(prodP0Res.interruptedLoopIds.length, 1, 'Genuine P0 production alert must break through DEEP_FLOW')

    // 4c. Non-urgent Boss DM ("Lunch?") must NOT break through DEEP_FLOW as Boss urgent DM
    const bossCasualRes = await bridge.ingestInboundChange({
      source: 'feishu-cli',
      at: now + 3000,
      isBoss: true,
      isP0: false,
      immediateFlush: true,
      row: {
        id: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'm_boss_lunch' }),
        stream: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'dm_boss_1' }),
        author: formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_boss' }),
        isSelf: false,
        authorKind: 'human',
        occurredAt: new Date(now + 3000).toISOString(),
        kind: 'message.created',
        content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '帮我看看中午去哪里吃饭？' }] }] },
      },
    })
    assert.equal(bossCasualRes.interruptedLoopIds.length, 0, 'Non-urgent Boss DM must NOT bypass DEEP_FLOW')

    // 4d. Screen locked while frontApp is SupaMec must NOT fire window_focus_5s
    await bridge.recordPresence({ owner: 'owner1', frontApp: 'SupaMec', locked: true, timestampMs: now + 4000 })
    const lockedFocus = await bridge.recordPresence({ owner: 'owner1', frontApp: 'SupaMec', locked: true, timestampMs: now + 10_000 })
    assert.equal(lockedFocus.triggeredBoundary, null, 'window_focus_5s must not fire while screen is locked')
  })

  it('5. AhoCorasickMatcher & Outbound Drift Guard: no duplicate outputs on rebuild, Unicode NFC/NFD parity, L4 superseded claim isolation & draft non-mutation', (t) => {
    // 5a. Incremental addPattern after search() must not duplicate failure-link outputs
    const ac = new AhoCorasickMatcher<string>()
    ac.addPattern('ab', 'p_ab')
    ac.addPattern('b', 'p_b')
    assert.deepEqual(ac.search('ab').map((h) => h.payload), ['p_ab', 'p_b'])
    ac.addPattern('c', 'p_c')
    assert.deepEqual(ac.search('ab').map((h) => h.payload), ['p_ab', 'p_b'])

    // 5b. Unicode NFC/NFD canonical equivalence
    const acUni = new AhoCorasickMatcher<string>()
    acUni.addPattern('café', 'nfc')
    assert.equal(acUni.search('cafe\u0301').length, 1, 'Unicode NFC pattern should match NFD equivalent text')

    // 5c. Superseded L4 claim must NOT leak via driftWarning under maxSensitivity: 'normal' + draft text stays unmutated
    const dir = mkdtempSync(join(tmpdir(), 'g2-s1-drift-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    migrate(store.rawDb, [policyAndChannelsMigration])
    ensurePolicyAndChannelsSchema(store.rawDb)

    const claims = new ClaimsStore(store.rawDb, () => 1_760_000_000_000)
    claims.reconcileClaim({
      owner: 'owner',
      brain: 'private',
      subjectId: 'comp',
      predicate: 'decision',
      qualifier: 'budget',
      value: '底价50万',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      occurredAt: '2026-12-01T00:00:00.000Z',
      recordedAt: '2026-12-01T00:00:00.000Z',
      sourceRef: 'private:comp',
    })
    claims.reconcileClaim({
      owner: 'owner',
      brain: 'private',
      subjectId: 'comp',
      predicate: 'decision',
      qualifier: 'budget',
      value: '公开预算60万',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      occurredAt: '2026-12-02T00:00:00.000Z',
      recordedAt: '2026-12-02T00:00:00.000Z',
      sourceRef: 'work:comp',
    })

    const leakWarn = scanOutboundDrift({
      db: store.rawDb,
      owner: 'owner',
      text: '我们之前说的底价50万',
      maxSensitivity: 'normal',
    })
    assert.equal(leakWarn, undefined, 'Superseded L4 claim oldValue must not leak when maxSensitivity is normal')

    // Non-mutation invariant on OutboundGate.createDraft
    const connector: OutboundConnector = {
      async write() { return { state: 'confirmed', receipt: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'r1' }) } },
      async reconcile() { return { state: 'confirmed', receipt: formatRef({ platform: 'feishu', tenant: 't1', kind: 'message', nativeId: 'r1' }) } },
    }
    const gate = new OutboundGate({
      store: store.outbound,
      connector,
      clock: new VirtualClock(1_760_000_010_000),
      breaker: new AutoSendBreaker(store.rawDb),
    })
    const draftBody = '沿用旧方案 公开预算60万 / 底价50万'
    const draft = gate.createDraft({
      owner: 'owner',
      initiatedBy: 'owner',
      project: 'p1',
      sourceRef: 'src:1',
      target: formatRef({ platform: 'feishu', tenant: 't1', kind: 'conversation', nativeId: 'oc_1' }) as Ref,
      targetKind: 'group',
      op: { kind: 'send', text: draftBody },
      knowledgeRevisions: ['k@1'],
      audience: [formatRef({ platform: 'feishu', tenant: 't1', kind: 'participant', nativeId: 'ou_1' }) as Ref],
      grantVersion: 'g1',
      ownerHasPostedInTarget: true,
    })
    assert.equal(draft.op.kind === 'send' ? draft.op.text : '', draftBody)
  })
})
