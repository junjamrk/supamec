import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { DeclarativeSourceRegistry, generateSetupForm, normalizeDeclaredItem, validateSourceConfig, validateSourceDeclaration } from '../connectors/declarative-source.ts'
import { GenericSourceDrivers, httpPollSourceDeclaration } from '../connectors/generic-sources.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { TrustIsolatedInboxWorkerPool } from '../connectors/inbox-worker-pool.ts'
import { effectiveAutonomyForSource } from '../connectors/matter-bridge.ts'
import { createRegisterMcpSourceTool, isVerifiedReadOnlyMcpTool, McpSourceService, type McpClientFactory } from '../connectors/mcp-source.ts'
import { assertSafeRemoteUrl, isPrivateOrLoopbackHost, isSafeRegexPattern } from '../connectors/network-safety.ts'
import { startLoopbackOAuthFlow } from '../connectors/oauth-pkce.ts'
import { ObservationRunner } from '../connectors/observation-runner.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { SourceService } from '../connectors/source-service.ts'
import { SourceStore } from '../connectors/source-store.ts'
import { UnifiedInbox } from '../connectors/unified-inbox.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import type { McpSourceMapping, SourceDeclaration, TrustDomain, WarmAgentSessionDescriptor } from '../contracts/plan-to-nine.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { formatRef, type Change } from '../domain.ts'
import { UsageLedger } from '../model/usage.ts'
import type { UserSessionConnector } from '../ports.ts'
import { pendingSleepCatchUps, seedAutomations } from '../proactivity/automation-catalog.ts'
import { evaluateCronCatchUp } from '../proactivity/scheduler/cron.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { OutboxScheduler, parseQuietHoursSpec } from '../proactivity/scheduler/outbox-scheduler.ts'
import { runFullRetentionPass } from '../proactivity/scheduler/retention-bridge.ts'
import { TimerService } from '../proactivity/scheduler/timers.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { readingPolicy } from '../reading/policy.ts'
import { isImmediateWakeReason, wakePlan } from '../reading/wake.ts'
import { ReadingWork } from '../reading/work.ts'
import type { SecretVault } from '../security/vault.ts'
import { sessionMessageDigests, sessionMessages, sessionStreams } from '../sessions/streams.ts'
import { ensureUnifiedInboxTimersSourcesSchema } from '../storage/migrations/098-unified-inbox-timers-sources.ts'
import { ObservationStore } from '../storage/observations.ts'
import { Store } from '../storage/store.ts'
import { CaffeinateService } from '../../launchd/caffeinate.ts'
import { getLaunchAgentStatus, installLaunchAgent, renderLaunchdPlist, uninstallLaunchAgent } from '../../launchd/service.ts'
import { GitHubReadConnector } from '../../packs/github/connector.ts'
import { createGitHubSetup } from '../../packs/github/setup.ts'
import { createGitHubSource } from '../../packs/github/source.ts'
import { createFeishuCliTransport } from '../../packs/feishu/connectors/feishu-cli/connector.ts'
import { CalendarReadConnector, createCalendarSource, createIcsCalendarTransport, parseIcalBuddyText, parseIcsFeed } from '../../packs/office-sources/calendar.ts'
import { createDingTalkSource } from '../../packs/office-sources/dingtalk.ts'
import { createLarkCliSource } from '../../packs/office-sources/lark-cli.ts'
import { createHimalayaMailTransport, createJmapMailTransport, createMailSource, MailReadConnector, type MailMessageItem } from '../../packs/office-sources/mail.ts'
import { createSlackSetup } from '../../packs/slack/setup.ts'
import { TelegramUserConnector } from '../../packs/telegram/connector.ts'
import { hasTelegramRuntime, telegramRuntimeStatus } from '../../packs/telegram/index.ts'
import type { TelegramApi } from '../../packs/telegram/api.ts'

const OWNER = 'owner'
const BASE_MS = Date.parse('2026-12-24T09:00:00.000Z')

function memoryVault(): SecretVault & { readonly map: Map<string, string> } {
  const map = new Map<string, string>()
  return { map, getSecret: k => map.get(k) ?? null, setSecret: (k, v) => { map.set(k, v) }, deleteSecret: k => map.delete(k), hasSecret: k => map.has(k) }
}

const msgText = (text: string) => ({ blocks: [{ type: 'text' as const, spans: [{ type: 'text' as const, text }] }] })
const mailItem = (id: string, threadId: string, ms: number, o: Partial<MailMessageItem> = {}): MailMessageItem => ({
  id, threadId, subject: `Subj ${id}`, from: `${id}@x.com`, to: [], snippet: id,
  receivedAtIso: new Date(ms).toISOString(), unread: true, replied: false, archived: false, lifecycleStatus: 'new', ...o,
})
const warmDescriptor = (td: TrustDomain, now: number): WarmAgentSessionDescriptor => ({
  warmSessionId: `w:${td.domainId}`, owner: OWNER, role: 'inbox_worker', lane: 'fast_cached_wire_rpc',
  runtimeId: 'test', nativeSessionId: null, trustDomainId: td.domainId, state: 'warm_idle',
  authority: { workspacePermission: 'read_only', canDelegate: false, maxDelegatedWorkspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal' },
  createdAtMs: now, lastTurnAtMs: null,
})

describe('Track B: Unified Inbox, Trust-Isolated Pool, Zero-LLM Chatter, Timers, Outbox, Retention & Sleep Catch-Up', () => {
  it('B1: unifies all 6 event kinds with dedupe, peer-reply non-escalation, CAS cursors & atomic ObservationRunner baseline', async () => {
    const store = new Store(':memory:')
    try {
      ensureUnifiedInboxTimersSourcesSchema(store.rawDb)
      const inbox = new UnifiedInbox(store.rawDb, { nowMs: () => BASE_MS })
      const trusted: TrustDomain = { domainId: 'dm:trusted', trusted: true, localOnly: false, sensitivity: 'normal', sourceId: 'feishu' }
      const untrusted: TrustDomain = { domainId: 'mcp:untrusted', trusted: false, localOnly: false, sensitivity: 'unknown', sourceId: 'mcp.jira' }

      const first = inbox.enqueue({ owner: OWNER, sourceId: 'mcp.jira', externalId: 'PROJ-42', revision: 'v1', trustDomain: untrusted, occurredAtMs: BASE_MS, payload: { kind: 'poll_item', itemId: 'PROJ-42', status: 'new', ref: 'jira:PROJ-42', title: 'Fix billing' } })
      const dup = inbox.enqueue({ owner: OWNER, sourceId: 'mcp.jira', externalId: 'PROJ-42', revision: 'v1', trustDomain: untrusted, occurredAtMs: BASE_MS, payload: { kind: 'poll_item', itemId: 'PROJ-42', status: 'new', ref: 'jira:PROJ-42', title: 'Fix billing' } })
      const noColA = inbox.enqueue({ owner: OWNER, sourceId: 'mcp.jira', externalId: 'a@rev:b', revision: '', trustDomain: untrusted, occurredAtMs: BASE_MS + 100, payload: { kind: 'observation_v1', itemId: 'obs-1', status: 'new', entityRef: 'jira:a', title: 'Obs', summary: 'obs', fields: {} } })
      const noColB = inbox.enqueue({ owner: OWNER, sourceId: 'mcp.jira', externalId: 'a', revision: 'b', trustDomain: untrusted, occurredAtMs: BASE_MS + 200, payload: { kind: 'webhook', deliveryId: 'wh-1', eventType: 'updated', signatureVerified: true, body: {} } })
      const appEv = inbox.enqueue({ owner: OWNER, sourceId: 'app.stocks', externalId: 'alert-1', revision: '1', trustDomain: trusted, occurredAtMs: BASE_MS + 2_000, payload: { kind: 'app_event', appId: 'stocks', eventName: 'price_drop', summary: 'AAPL alert' } })
      const timerEv = inbox.enqueue({ owner: OWNER, sourceId: 'timer:reminder', externalId: 'tmr-1', revision: '1', trustDomain: trusted, occurredAtMs: BASE_MS + 3_000, payload: { kind: 'timer_due', timerId: 'tmr-1', timerKind: 'reminder', scheduledForMs: BASE_MS, firedAtMs: BASE_MS + 3_000, delayedByMs: 3_000, coalescedMissCount: 1 } })

      const ownerRef = formatRef({ platform: 'feishu', tenant: 't', kind: 'participant', nativeId: 'owner' })
      const aliceRef = formatRef({ platform: 'feishu', tenant: 't', kind: 'participant', nativeId: 'alice' })
      const bobRef = formatRef({ platform: 'feishu', tenant: 't', kind: 'participant', nativeId: 'bob' })
      const grpRef = formatRef({ platform: 'feishu', tenant: 't', kind: 'conversation', nativeId: 'grp1' })
      const aliceMsg = formatRef({ platform: 'feishu', tenant: 't', kind: 'message', nativeId: 'm_alice' })
      const bobMsg = formatRef({ platform: 'feishu', tenant: 't', kind: 'message', nativeId: 'm_bob' })
      store.ingest('feishu', { id: aliceMsg, stream: grpRef, kind: 'message.created', author: aliceRef, authorKind: 'human', isSelf: false, occurredAt: new Date(BASE_MS).toISOString(), conversationKind: 'group', content: msgText('lunch?') }, grpRef, true, new Date(BASE_MS).toISOString(), ownerRef)
      const peerReply = inbox.enqueueChatChange({ owner: OWNER, sourceId: 'feishu', ownerRef, change: { id: bobMsg, stream: grpRef, kind: 'message.created', author: bobRef, authorKind: 'human', isSelf: false, occurredAt: new Date(BASE_MS + 500).toISOString(), conversationKind: 'group', replyTo: aliceMsg, content: msgText('sure!') } })
      assert.equal(peerReply.entry.payload.kind === 'chat_change' && peerReply.entry.payload.mentionsOrRepliesToOwner, false)
      assert.deepEqual([first.deduplicated, dup.deduplicated, noColA.deduplicated, noColB.deduplicated, appEv.deduplicated, timerEv.deduplicated], [false, true, false, false, false, false])
      assert.equal(inbox.inspectBacklog(OWNER).queuedCount, 6)

      // Monotonic + CAS equal-watermark cursor.
      const c1 = inbox.advanceCursor({ owner: OWNER, sourceId: 'mcp.jira', cursor: 'page1', watermarkMs: BASE_MS + 5_000, nowMs: BASE_MS })
      const c3 = inbox.advanceCursor({ owner: OWNER, sourceId: 'mcp.jira', cursor: 'page3', watermarkMs: BASE_MS + 5_000, expectedCursor: c1.cursor, expectedGeneration: c1.generation, nowMs: BASE_MS + 5 })
      assert.equal(c3.cursor, 'page3')
      assert.equal(inbox.advanceCursor({ owner: OWNER, sourceId: 'mcp.jira', cursor: 'page2', watermarkMs: BASE_MS + 5_000, expectedCursor: c1.cursor, expectedGeneration: c1.generation, nowMs: BASE_MS + 10 }).cursor, 'page3')

      // Atomic ObservationRunner baseline: 2nd scan must never enqueue baseline-suppressed items.
      const obsClock = new VirtualClock(BASE_MS)
      const obsSource = {
        protocol: 'observation.v1' as const, tenant: 't1', installation: 'inst1', grantVersion: 'g1',
        archive: 'private' as const, initialSync: 'baseline_only' as const, pollIntervalMs: 60_000,
        async read() { return { items: [{ subject: 'obs:item1', revision: 'r1', observedAt: new Date(BASE_MS - 1_000).toISOString(), title: 'Hist', fields: { status: 'new' } }], gaps: [] } },
      }
      const obsRunner = new ObservationRunner(obsClock, obsSource, new ObservationStore(store, OWNER, 'obs.test', obsSource), async () => {}, () => {}, { store: inbox, owner: OWNER, sourceId: 'obs.test' })
      await obsRunner.start()
      await obsClock.advanceBy(60_000)
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM inbox_entries WHERE source_id = 'obs.test'").get()?.n, 0)
      await obsRunner.stop()
    } finally { store.close() }
  })

  it('B2 + B8: 1,000 group messages trigger 0 judge calls, all survive retention & preserve direct=1/needs_owner deep work', () => {
    const store = new Store(':memory:')
    try {
      const work = new ReadingWork(store.rawDb)
      const groupStream = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'noisy_group' })
      const me = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'me' })
      const peer = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'participant', nativeId: 'chatter_peer' })
      store.directory(groupStream, { ref: groupStream, kind: 'group', title: 'Noisy Chat' }, new Date(BASE_MS).toISOString())
      store.openLoops.upsertLoop({ owner: OWNER, direction: 'i_owe', state: 'pending_me', dedupeKey: 'seed:loop:1', kind: 'follow_up', title: 'Deploy v2', stream: groupStream, sourceRef: 'seed:loop:1', nowMs: BASE_MS - 60_000 })
      const lane: ChatLane = { key: 'lane-noisy-group', scope: { owner: OWNER, project: 'demo', connector: 'feishu-cli', sessionOwner: me, stream: groupStream, aliases: [], sensitivity: 'normal', session: 'feishu:group:noisy' }, client: { archiveAccess: 'private' } as unknown as UserSessionConnector }

      const directMsg = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'direct_pending_deep' })
      const ownerMsg = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: 'needs_owner_pending_deep' })
      for (const [idx, [id, direct]] of ([[directMsg, true], [ownerMsg, false]] as const).entries()) {
        const ts = BASE_MS - 10_000 + idx * 1_000, tsIso = new Date(ts).toISOString()
        store.ingest('feishu-cli', { id, stream: groupStream, kind: 'message.created', author: peer, authorKind: 'human', isSelf: false, occurredAt: tsIso, conversationKind: 'group', content: msgText('Need owner') }, groupStream, true, tsIso, me)
        work.put(lane, 'v1', id, '', tsIso, ts, true, direct, 'reply')
        store.rawDb.prepare('UPDATE reading_items SET judged_at = ?, projected_at = ?, judgment = ? WHERE event = ?').run(ts + 100, ts + 200, JSON.stringify({ needs_owner: !direct }), id)
      }

      let lastMsgId = directMsg
      for (let i = 0; i < 1_000; i++) {
        const msgId = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: `chatter_${i}` })
        lastMsgId = msgId
        const ts = BASE_MS + i * 500, tsIso = new Date(ts).toISOString(), text = `哈哈中午吃什么 #${i}`
        store.ingest('feishu-cli', { id: msgId, stream: groupStream, kind: 'message.created', author: peer, authorKind: 'human', isSelf: false, occurredAt: tsIso, conversationKind: 'group', content: msgText(text) }, groupStream, true, tsIso, me)
        const plan = wakePlan(store, { owner: OWNER, stream: groupStream, session: 'feishu:group:noisy', text, at: tsIso, now: ts, own: false, direct: false, mentions: [], account: me, author: peer, replyToOwner: false })
        assert.equal(plan.reason, 'open')
        assert.equal(plan.immediate, false)
        assert.equal(isImmediateWakeReason(plan.reason), false)
        work.put(lane, 'v1', msgId, '', tsIso, ts, true, false, plan.reason)
      }

      const jobs = work.next({ scope: lane.key, version: 'v1' }, { size: 10, idleMs: 0 }, BASE_MS + 15 * 60_000)
      assert.equal(jobs.filter(j => j.stage === 'judge').length, 0)
      const digestJobs = jobs.filter(j => j.stage === 'digest')
      assert.equal(digestJobs.length, 1)
      assert.equal(digestJobs[0]!.ids.length, 1_000)

      work.finding({ scope: lane.key, version: 'v1' }, { id: lastMsgId, kind: 'task', summary: 'Approve deploy', quote: 'deploy', related: null }, BASE_MS + 15 * 60_000, 'call-digest-1')
      work.finishStage(digestJobs[0]!, 'digest', BASE_MS + 15 * 60_000, 'call-digest-1')
      const postDigestJobs = work.next({ scope: lane.key, version: 'v1' }, { size: 10, idleMs: 0 }, BASE_MS + 15 * 60_000)
      assert.ok(postDigestJobs.some(j => j.stage === 'deep' && j.ids.includes(directMsg)))
      assert.ok(postDigestJobs.some(j => j.stage === 'graph' && j.ids.includes(lastMsgId)))
      assert.equal(work.get({ scope: lane.key, version: 'v1' }, lastMsgId)?.judgment?.needs_owner, true)

      // S-1: housekeeping never deletes a message, however busy or old the group is.
      const count = () => Number(store.rawDb.prepare('SELECT COUNT(*) AS n FROM events WHERE stream = ?').get(groupStream)?.n)
      assert.equal(count(), 1_002)
      runFullRetentionPass(store.rawDb, OWNER, BASE_MS + 400 * 86_400_000)
      assert.equal(count(), 1_002)
      assert.ok(store.rawDb.prepare('SELECT 1 FROM events WHERE id = ?').get(directMsg))
      assert.ok(store.rawDb.prepare('SELECT 1 FROM events WHERE id = ?').get(ownerMsg))
      // E2E #8 + #135.6: same-day clock ("10:30前") wakes immediately; >2h, past-tense ("10分钟前已经发了"), and future ISO stay windowed!
      const tzAt = '2026-12-23T10:15:00+08:00'
      const wk = (text: string) => wakePlan(store, { owner: OWNER, stream: groupStream, text, at: tzAt, now: Date.parse(tzAt), timeZone: 'Asia/Shanghai', own: false, direct: false, mentions: [], account: me, replyToOwner: false })
      assert.equal(wk('10:30前发我').reason, 'deadline')
      assert.deepEqual(['18:00前发我', '10分钟前已经发了', '2026-12-24T10:30:00+08:00 之前提交'].map(t => wk(t).immediate), [false, false, false])
    } finally { store.close() }
  })

  it('B2 + #3/#7/#9/#10: trust-isolated pool, live policy & lease isolation, async warm retry, wake timer & explicit requeue', async () => {
    const store = new Store(':memory:')
    try {
      let now = BASE_MS
      const inbox = new UnifiedInbox(store.rawDb, { nowMs: () => now, policy: { coalesceWindowMs: 1_000, maxConcurrentTrustDomains: 2 } })
      const decisionLog = new DecisionLogStore(store.rawDb, { nowMs: () => now })
      const historyDmDomain: TrustDomain = { domainId: 'history:trusted:dm', trusted: true, localOnly: false, sensitivity: 'normal', sourceId: 'feishu' }
      const liveTrustedDm: TrustDomain = { domainId: 'live:trusted:dm', trusted: true, localOnly: false, sensitivity: 'normal', sourceId: 'feishu' }
      const untrustedGrp: TrustDomain = { domainId: 'live:untrusted:grp', trusted: false, localOnly: false, sensitivity: 'unknown', sourceId: 'feishu' }

      inbox.enqueue({ owner: OWNER, sourceId: 'feishu', externalId: 'hist-dm-1', revision: '1', trustDomain: historyDmDomain, occurredAtMs: now - 3_600_000, receivedAtMs: now - 5_000, priority: 25, payload: { kind: 'chat_change', streamRef: 'ref:feishu/t/conversation/dm0', authorRef: 'ref:feishu/t/participant/a', conversationKind: 'dm', changeKind: 'message.created', isSelf: false, mentionsOrRepliesToOwner: false, plainExcerpt: 'Old DM' } })
      inbox.enqueue({ owner: OWNER, sourceId: 'feishu', externalId: 'untrusted-1', revision: '1', trustDomain: untrustedGrp, occurredAtMs: now - 2_000, receivedAtMs: now - 4_000, priority: 10, payload: { kind: 'poll_item', itemId: 'u1', status: 'new', ref: 'ref:u1', title: 'Untrusted' } })

      let releaseSlowHistory!: () => void
      const slowGate = new Promise<void>(resolve => { releaseSlowHistory = resolve })
      const completionOrder: string[] = []
      const warmSessionsUsed = new Map<string, string>()

      const pool = new TrustIsolatedInboxWorkerPool({
        inbox, owner: OWNER, maxLanes: 4, reserveUrgentLane: true, nowMs: () => now, decisionLog,
        processBatch(lease, lane) {
          warmSessionsUsed.set(`${lease.trustDomain.domainId}:${lease.trustDomain.localOnly}`, lane.warmSessionKey)
          if (lease.trustDomain.domainId === untrustedGrp.domainId) throw new Error('sync_throw_recovery_check')
          return (async () => {
            if (lease.trustDomain.domainId === historyDmDomain.domainId) await slowGate
            completionOrder.push(lease.trustDomain.domainId)
            return { processedEntryIds: lease.entries.map(e => e.inboxId) }
          })()
        },
      })
      assert.deepEqual([pool.snapshot().maxLanes, pool.pump({ bypassCoalesce: true })], [2, 1])
      inbox.enqueue({ owner: OWNER, sourceId: 'feishu', externalId: 'dm-urgent-1', revision: '1', trustDomain: liveTrustedDm, occurredAtMs: now, receivedAtMs: now, priority: 0, payload: { kind: 'chat_change', streamRef: 'ref:feishu/t/conversation/dm1', authorRef: 'ref:feishu/t/participant/boss', conversationKind: 'dm', changeKind: 'message.created', isSelf: false, mentionsOrRepliesToOwner: true, plainExcerpt: 'Urgent' } })
      assert.equal(pool.pump({ bypassCoalesce: true }), 1)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(completionOrder, ['live:trusted:dm']); releaseSlowHistory(); await pool.drain({ bypassCoalesce: true })
      inbox.enqueue({ owner: OWNER, sourceId: 'feishu', externalId: 'dm-local-toggle', revision: '1', trustDomain: { ...liveTrustedDm, localOnly: true, sensitivity: 'l4' }, occurredAtMs: now + 100, receivedAtMs: now + 100, priority: 0, payload: { kind: 'poll_item', itemId: 'lt1', status: 'new', ref: 'ref:lt1', title: 'Local toggle' } })
      const postToggle = await pool.drain({ bypassCoalesce: true }); await pool.stop()
      assert.deepEqual([postToggle.activeLanes, postToggle.entriesProcessed], [0, 3])
      assert.notEqual(warmSessionsUsed.get('live:trusted:dm:false'), warmSessionsUsed.get('live:trusted:dm:true'))
      let warmAttempts = 0
      const retryPool = new TrustIsolatedInboxWorkerPool({ inbox, owner: OWNER, maxLanes: 2, nowMs: () => now, ensureWarmSession: async (td) => { if (++warmAttempts === 1) throw new Error('transient_warm_boot'); return warmDescriptor(td, now) }, processBatch: async (lease) => ({ processedEntryIds: lease.entries.map(e => e.inboxId) }) })
      const warmEntry = inbox.enqueue({ owner: OWNER, sourceId: 'feishu', externalId: 'warm-retry-1', revision: '1', trustDomain: { ...liveTrustedDm, domainId: 'live:trusted:warm-retry' }, occurredAtMs: now + 200, receivedAtMs: now + 200, priority: 0, payload: { kind: 'poll_item', itemId: 'wr1', status: 'new', ref: 'ref:wr1', title: 'Warm retry' } })
      retryPool.pump({ bypassCoalesce: true }); await new Promise(r => setTimeout(r, 20))
      assert.equal(inbox.getEntry(warmEntry.entry.inboxId)?.status, 'queued')
      now += 2_000; await retryPool.drain({ bypassCoalesce: true }); await retryPool.stop()
      assert.equal(inbox.getEntry(warmEntry.entry.inboxId)?.status, 'processed')

      // #3 leaseNextDomainBatch separates localOnly=true vs false on identical domainId+batchWindowKey + live declared_sources policy on chat SourceRunner!
      const isoInbox = new UnifiedInbox(store.rawDb, { nowMs: () => now, policy: { coalesceWindowMs: 0 } })
      isoInbox.enqueue({ owner: OWNER, sourceId: 'slack.user', externalId: 'iso-a', revision: '1', trustDomain: { domainId: 'chat:slack:dm1', trusted: true, localOnly: false, sensitivity: 'normal', sourceId: 'slack.user' }, batchWindowKey: 'win:1', occurredAtMs: now, receivedAtMs: now, priority: 0, payload: { kind: 'poll_item', itemId: 'ia', status: 'new', ref: 'r:ia', title: 'Cloud' } })
      isoInbox.enqueue({ owner: OWNER, sourceId: 'slack.user', externalId: 'iso-b', revision: '1', trustDomain: { domainId: 'chat:slack:dm1', trusted: true, localOnly: true, sensitivity: 'l4', sourceId: 'slack.user' }, batchWindowKey: 'win:1', occurredAtMs: now + 1, receivedAtMs: now + 1, priority: 0, payload: { kind: 'poll_item', itemId: 'ib', status: 'new', ref: 'r:ib', title: 'Local' } })
      const isoLease = isoInbox.leaseNextDomainBatch({ owner: OWNER, nowMs: now, bypassCoalesce: true })!
      assert.equal(isoLease.entries.length, 1, 'lease must never mix localOnly=true and localOnly=false (#3)')
      isoInbox.commitBatch({ leaseId: isoLease.leaseId, processedEntryIds: isoLease.entries.map(e => e.inboxId), completedAtMs: now })

      // Shared singleton + #7 explicit requeue without wake audit & renewSourceSubscription error + #9 auto wake timer!
      const servicesBag: Record<string, unknown> = {}
      const rt1 = resolveInboxSourceRuntime(servicesBag, () => new InboxSourceRuntime({ db: store.rawDb, owner: OWNER, nowMs: () => now, inboxPolicy: { coalesceWindowMs: 25 } }))
      rt1.inbox.enqueue({ owner: OWNER, sourceId: 'timer:renewal', externalId: 'ren-1', revision: '1', trustDomain: liveTrustedDm, occurredAtMs: now, receivedAtMs: now, payload: { kind: 'timer_due', timerId: 'ren-1', timerKind: 'subscription_renewal', scheduledForMs: now - 5_000, firedAtMs: now, delayedByMs: 5_000, coalescedMissCount: 1 } })
      await rt1.workerPool.drain({ bypassCoalesce: true, maxCycles: 2 })
      assert.equal(store.rawDb.prepare("SELECT status FROM inbox_entries WHERE external_id = 'ren-1'").get()?.status, 'queued')

      const vault = memoryVault()
      const processedIds: string[] = [], timerKinds: string[] = []
      let holdFirstOnce = true
      const rt2 = resolveInboxSourceRuntime(servicesBag, () => { throw new Error('must reuse singleton') }, {
        vault,
        onInboxProcessed: (lease) => {
          if (holdFirstOnce && lease.entries.some(e => e.externalId === 'hold-me')) {
            holdFirstOnce = false
            return { processedEntryIds: [], mergeToNextWindowIds: lease.entries.map(e => e.inboxId) }
          }
          processedIds.push(...lease.entries.map(e => e.externalId))
        },
        onTimerDue: (entry) => { if (entry.payload.kind === 'timer_due') timerKinds.push(entry.payload.timerKind) },
      })
      assert.equal(rt2, rt1)
      await assert.rejects(rt2.renewSourceSubscription('missing.source', now), /missing or disabled/u, 'missing renewal target must throw (#7)')
      const held = rt2.inbox.enqueue({ owner: OWNER, sourceId: 'app.hold', externalId: 'hold-me', revision: '1', trustDomain: { ...liveTrustedDm, domainId: 'live:trusted:hold' }, occurredAtMs: now, receivedAtMs: now, priority: 0, payload: { kind: 'app_event', appId: 'hold', eventName: 'ev', summary: 'Hold' } })
      await rt2.workerPool.drain({ bypassCoalesce: true, maxCycles: 1 })
      assert.equal(rt2.inbox.getEntry(held.entry.inboxId)?.status, 'queued', 'explicit mergeToNextWindowIds must requeue (#7)')
      assert.equal(store.rawDb.prepare('SELECT COUNT(*) AS n FROM decision_logs WHERE inbox_id = ?').get(held.entry.inboxId)?.n, 0)

      // #3 Live declared_sources policy update on Slack chat connector immediately flips trusted/localOnly on next chat message!
      const slOwner = formatRef({ platform: 'slack', tenant: 'T1', kind: 'participant', nativeId: 'U1' })
      const slPeer = formatRef({ platform: 'slack', tenant: 'T1', kind: 'participant', nativeId: 'U2' })
      const slDm = formatRef({ platform: 'slack', tenant: 'T1', kind: 'conversation', nativeId: 'D1' })
      const slClock = new VirtualClock(now)
      let slMsgs: Change[] = [{ id: formatRef({ platform: 'slack', tenant: 'T1', kind: 'message', nativeId: 'm1' }), stream: slDm, kind: 'message.created', author: slPeer, authorKind: 'human', isSelf: false, occurredAt: new Date(now).toISOString(), conversationKind: 'dm', content: msgText('hi') }]
      let slGrant = 'sl-g1'
      let slBackfillCalls = 0
      const fakeSlackConn: UserSessionConnector = {
        archiveAccess: 'private',
        me: async () => ({ owner: slOwner, grantVersion: slGrant }), status: async () => ({ link: 'online' }),
        resolve: async r => r, streams: async () => ({ items: [slDm], gaps: [] }),
        conversation: async r => ({ ref: r, kind: 'dm', title: 'Peer' }), probe: async () => ({ live: 'push', history: 'range', actions: {} }),
        async *watch(_c, sig) { await new Promise<void>(r => { if (!sig || sig.aborted) r(); else sig.addEventListener('abort', () => r(), { once: true }) }) },
        backfill: async () => { slBackfillCalls++; return { items: slMsgs, gaps: [] } },
        write: async () => ({ state: 'unsupported' }), reconcile: async () => ({ state: 'unknown' }), revoke: async () => {},
      }
      rt2.registry.ensureBuiltinRegistered(OWNER, { id: 'slack.user', platform: 'slack', name: 'Slack', version: '1.0.0', origin: 'builtin', transport: 'builtin_connector', configFields: [], itemSchema: { idField: 'id', statusField: 'status', refField: 'ref' }, risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'Slack' }, trusted: true, localOnly: false, sessionProjection: { unit: 'per-stream', surface: 'builtin:conversation', supportsOutboundReply: true, supportedActions: [] } }, { trusted: true, localOnly: false, nowMs: now })
      rt2.registry.recordHistoryConsent(OWNER, 'slack.user', 'approved', { maxLookbackDays: 7, maxItems: 50, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: true }, now)
      rt2.registry.updatePolicy(OWNER, 'slack.user', { trusted: false, localOnly: true }, now)
      const slRunner = new SourceRunner('slack', fakeSlackConn, slClock, store, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: rt2, trustedSource: true, localOnlySource: false })
      try {
        await slRunner.refresh()
        const slRow = store.rawDb.prepare("SELECT trust_domain_json FROM inbox_entries WHERE source_id = 'slack.user' AND kind = 'chat_change' LIMIT 1").get() as { trust_domain_json: string }
        const slTd = JSON.parse(slRow.trust_domain_json) as TrustDomain
        assert.deepEqual([slTd.trusted, slTd.localOnly], [false, true], 'live declared_sources policy must override stale connector flags (#3)')
        // #137: Account switch (new grantVersion) resets consent to 'pending' AND approving on already-connected push source runs bounded backfill!
        slGrant = 'sl-g2'; slBackfillCalls = 0
        await slRunner.refresh()
        assert.deepEqual([rt2.registry.get(OWNER, 'slack.user')?.historyConsentStatus, slBackfillCalls], ['pending', 0], 'grant switch must reset consent to pending (#137)')
        rt2.registry.recordHistoryConsent(OWNER, 'slack.user', 'approved', { maxLookbackDays: 7, maxItems: 5, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: true }, now + 5_000)
        await slRunner.refresh()
        assert.equal(slBackfillCalls, 1, 'approving consent on already-connected push source must trigger bounded backfill (#137)')
      } finally { await slRunner.stop() }

      // #9/#6 Non-urgent app_event AND local_file arrival auto-wake via workerPool.scheduleNextWake() without drain/tick!
      const wakeDir = mkdtempSync(join(tmpdir(), 'plan9-wake-'))
      const wakeRt = new InboxSourceRuntime({ db: store.rawDb, owner: 'owner_wake', nowMs: () => Date.now(), inboxPolicy: { coalesceWindowMs: 25 } })
      const wokenIds: string[] = []
      try {
        wakeRt.configure({ vault: memoryVault(), onInboxProcessed: (lease) => { wokenIds.push(...lease.entries.map(e => e.externalId)) } })
        const wakeTs = Date.now()
        wakeRt.inbox.enqueue({ owner: 'owner_wake', sourceId: 'app.timer', externalId: 'auto-wake-1', revision: '1', trustDomain: { ...liveTrustedDm, domainId: 'app:wake' }, occurredAtMs: wakeTs, receivedAtMs: wakeTs, priority: 10, payload: { kind: 'app_event', appId: 'stocks', eventName: 'tick', summary: 'Auto wake' } })
        wakeRt.notifyEnqueued()
        const jsonlPath = join(wakeDir, 'feed.jsonl')
        writeFileSync(jsonlPath, JSON.stringify({ id: 'file-1', status: 'new', ref: 'f:1', title: 'File ev', occurredAt: new Date(wakeTs + 5).toISOString() }) + '\n')
        wakeRt.registry.register({ owner: 'owner_wake', declaration: { id: 'generic.watchfile', platform: 'file', name: 'File', version: '1.0.0', origin: 'generic', transport: 'local_file', configFields: [{ key: 'filePath', label: 'Path', kind: 'file_path', required: true, secret: false }], itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'occurredAt' }, risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'File' }, trusted: false, localOnly: false, sessionProjection: { unit: 'per-connection', surface: 'builtin:feed', supportsOutboundReply: false, supportedActions: [] } }, config: { filePath: jsonlPath } })
        wakeRt.registry.recordHistoryConsent('owner_wake', 'generic.watchfile', 'approved', { maxLookbackDays: 7, maxItems: 5, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: true }, wakeTs)
        wakeRt.genericDrivers.readLocalFileSource('owner_wake', 'generic.watchfile')
        await new Promise(r => setTimeout(r, 100))
        assert.ok(wokenIds.includes('auto-wake-1') && wokenIds.includes('file-1'), 'coalesced app_event & local_file arrival must auto-wake (#9/#6)')
      } finally { await wakeRt.stop(); rmSync(wakeDir, { recursive: true, force: true }) }

      now += 6_000
      rt2.inbox.enqueue({ owner: OWNER, sourceId: 'timer:rem', externalId: 'rem-late', revision: '1', trustDomain: liveTrustedDm, occurredAtMs: now, receivedAtMs: now, payload: { kind: 'timer_due', timerId: 'rem-late', timerKind: 'reminder', scheduledForMs: now - 10_000, firedAtMs: now, delayedByMs: 10_000, coalescedMissCount: 1 } })
      await rt2.workerPool.drain({ bypassCoalesce: true })
      assert.ok(timerKinds.includes('subscription_renewal'))
      assert.ok(processedIds.includes('ren-1'))
      assert.equal(rt2.outbox.list(OWNER).find(i => i.coalesceKey === 'timer:rem-late')?.urgent, false)
      await rt2.stop()
    } finally { store.close() }
  })

  it('B3-B7 + #14: catch-up, schedule edit survival, live per-item screen-lock/quiet-hours, concurrent throttle, quotas & launchd', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan9-b-'))
    const store = new Store(':memory:')
    try {
      const db = store.rawDb
      const scheduler = new RoutineScheduler(db, { nowMs: () => BASE_MS })
      const inbox = new UnifiedInbox(db, { nowMs: () => BASE_MS })
      const timers = new TimerService(db, { nowMs: () => BASE_MS })
      let screenLocked = true, outboxNow = BASE_MS
      const outbox = new OutboxScheduler(db, {
        nowMs: () => outboxNow, isScreenLocked: () => screenLocked, claimLeaseTtlMs: 10_000,
        policy: { throttleWindowMs: 30_000, maxInterruptsPerDay: 2, quietHours: { startMinuteOfDay: 22 * 60, endMinuteOfDay: 7 * 60, timeZone: 'UTC' } },
      })
      const decisionLog = new DecisionLogStore(db, { nowMs: () => BASE_MS })

      assert.equal(evaluateCronCatchUp('@every 2m', Date.parse('2026-12-31T10:15:00.000Z'), Date.parse('2026-12-01T00:00:00.000Z'), 'UTC', { maxCatchUpWindowMs: 40 * 86_400_000 }).occurrenceIso, '2026-12-31T10:14:00.000Z')
      const day1Start = Date.parse('2026-12-20T00:00:00.000Z')
      db.prepare(`INSERT OR IGNORE INTO agent_specs(spec_id, owner, name, role, runtime_id, model, sandbox_tier, max_sensitivity, system_prompt, tools_json, created_at, updated_at)
        VALUES('chief', ?, 'Chief', 'chief', 'internal', 'default', 'seatbelt_ro', 'normal', 'Chief', '[]', ?, ?)`).run(OWNER, day1Start, day1Start)
      const seeded = seedAutomations(scheduler, { owner: OWNER, chiefSpecId: 'chief', timeZone: 'UTC', nowMs: day1Start })

      const wakeMs = Date.parse('2026-12-23T11:30:00.000Z')
      outboxNow = wakeMs
      assert.ok(pendingSleepCatchUps(scheduler, OWNER, wakeMs).some(c => c.builtin === 'dream' && c.coalescedMissCount >= 3))
      assert.equal((await scheduler.runCronTick(OWNER, wakeMs, { timeZone: 'UTC', onTrigger: () => ({ state: 'completed', result: 'ok' }) })).filter(t => t.executed && t.catchUp).length, 3)
      assert.equal((await scheduler.runCronTick(OWNER, wakeMs + 60_000, { timeZone: 'UTC', onTrigger: () => ({ state: 'completed', result: 'ok' }) })).filter(t => t.executed).length, 0)

      const briefing = seeded.find(r => r.match?.builtin === 'briefing')!
      scheduler.updateRoutine(briefing.routineId, { scheduleExpr: '10:30', nowMs: wakeMs + 120_000 })
      scheduler.updateRoutine(briefing.routineId, { match: { builtin: 'briefing', timeZone: 'UTC', prompt: 'Updated prompt' }, nowMs: wakeMs + 150_000 })
      assert.equal((await scheduler.runCronTick(OWNER, wakeMs + 180_000, { timeZone: 'UTC', onTrigger: () => ({ state: 'completed', result: 'ok' }) })).filter(t => t.executed).length, 0)

      timers.schedule({ timerId: 'tmr-f1', owner: OWNER, kind: 'reminder', matterId: 'm-old', dueAtMs: wakeMs - 30 * 60_000, timeZone: 'UTC', nowMs: wakeMs - 60 * 60_000 })
      assert.throws(() => timers.schedule({ timerId: 'tmr-f1', owner: 'other-owner', kind: 'reminder', dueAtMs: wakeMs }), /different owner/u, 'cross-owner timer_id overwrite rejected (#137)')
      assert.equal(timers.schedule({ timerId: 'tmr-f1', owner: OWNER, kind: 'follow_up', matterId: 'm-1', dueAtMs: wakeMs - 30 * 60_000, timeZone: 'Asia/Singapore', instructions: 'Check', nowMs: wakeMs - 35 * 60_000 }).kind, 'follow_up')
      assert.equal(timers.fireDueTimers(OWNER, inbox, wakeMs)[0]!.delayedByMs, 30 * 60_000)

      const q1 = outbox.enqueue({ owner: OWNER, recipientKey: 'owner-mac', kind: 'reminder', coalesceKey: 'k1', payload: { text: 'Ping 1' }, scheduledForMs: wakeMs, nowMs: wakeMs })
      outbox.enqueue({ owner: OWNER, recipientKey: 'owner-mac', kind: 'reminder', coalesceKey: 'k2', payload: { text: 'Ping 2' }, scheduledForMs: wakeMs, nowMs: wakeMs })
      assert.equal((await outbox.drainReady(OWNER, async () => ({ ok: true }), wakeMs)).heldLocked.length, 2)

      screenLocked = false
      outbox.setScreenLocked(OWNER, false, wakeMs + 5_000)
      outboxNow = wakeMs + 5_000
      let releaseSlowDeliver!: () => void
      const slowDeliverGate = new Promise<void>(resolve => { releaseSlowDeliver = resolve })
      const deliveredKeys: string[] = []
      const d1 = outbox.drainReady(OWNER, async item => { deliveredKeys.push(item.deliveryIdempotencyKey); if (item.entryId === q1.item.entryId) await slowDeliverGate; return { ok: true } }, outboxNow)
      await new Promise(r => setTimeout(r, 15))
      const r2 = await outbox.drainReady(OWNER, async item => { deliveredKeys.push(item.deliveryIdempotencyKey); return { ok: true } }, outboxNow + 15_000)
      releaseSlowDeliver()
      const r1 = await d1
      assert.equal(deliveredKeys.length, 1); assert.equal(r1.dispatched.length + r2.dispatched.length, 1)
      screenLocked = true
      const qRelock = outbox.enqueue({ owner: OWNER, recipientKey: 'other-mac', kind: 'reminder', payload: { text: 'After relock' }, scheduledForMs: outboxNow + 40_000, nowMs: outboxNow + 40_000 })
      assert.ok((await outbox.drainReady(OWNER, async () => ({ ok: true }), outboxNow + 40_000)).heldLocked.includes(qRelock.item.entryId))
      screenLocked = false
      const capPass = await outbox.drainReady(OWNER, async () => ({ ok: true }), outboxNow + 45_000)
      assert.deepEqual([capPass.dispatched.length, capPass.throttled.length], [1, 1])
      assert.deepEqual(parseQuietHoursSpec('22:00-08:30', 'UTC'), { startMinuteOfDay: 22 * 60, endMinuteOfDay: 8 * 60 + 30, timeZone: 'UTC' })
      outbox.updatePolicy({ maxInterruptsPerDay: 10 })
      const qLockA = outbox.enqueue({ owner: OWNER, recipientKey: 'lock-a', kind: 'reminder', payload: { text: 'A' }, scheduledForMs: outboxNow + 50_000, nowMs: outboxNow + 50_000 })
      const qLockB = outbox.enqueue({ owner: OWNER, recipientKey: 'lock-b', kind: 'reminder', payload: { text: 'B' }, scheduledForMs: outboxNow + 50_000, nowMs: outboxNow + 50_000 })
      const midLock = await outbox.drainReady(OWNER, async item => { if (item.entryId === qLockA.item.entryId) screenLocked = true; return { ok: true } }, outboxNow + 50_000)
      assert.equal(midLock.dispatched.length, 1); assert.ok(midLock.heldLocked.includes(qLockB.item.entryId))
      decisionLog.append({ owner: OWNER, kind: 'undo', occurredAtMs: wakeMs - 500, sessionId: 'sess-down', sessionAutonomyLevel: 'auto_undo' })
      assert.equal(decisionLog.buildWeeklyReport(OWNER, wakeMs - 86_400_000, wakeMs).calibrations[0]?.recommendedLevel, 'ask')
      const defaults = readingPolicy.parse({})
      assert.equal(Math.floor(defaults.estimatedCalls * defaults.subscriptionPercent / 100), 90)
      const ledger = new UsageLedger({ db, owner: OWNER, now: () => wakeMs })
      ledger.limits.update({ dailyEvents: 1 })
      assert.ok('reserved' in ledger.limits.admit({ sourceKind: 'local', provider: 'ollama', model: 'qwen', bound: 1, context: { origin: 'reading', purpose: 'conversation', lane: 'live', stage: 'judge', session: 's1', source: 'feishu' } }))
      db.prepare(`INSERT INTO model_usage(id,owner,day,at,origin,purpose,sourceKind,provider,model,lane,stage,outcome,reserved,charged) VALUES('u1',?, ?, ?, 'reading','conversation','local','ollama','qwen','live','judge','ok',1,1)`).run(OWNER, ledger.day(), wakeMs)
      assert.deepEqual(ledger.limits.admit({ sourceKind: 'local', provider: 'ollama', model: 'qwen', bound: 1, context: { origin: 'reading', purpose: 'conversation', lane: 'live', stage: 'judge', session: 's1', source: 'feishu' } }), { blocked: 'limit' })

      const plistPath = join(dir, 'com.supamec.engine.plist')
      let loaded = false
      const fakeRunner = async (_cmd: string, args: readonly string[]) => args[0] === 'bootstrap' ? (loaded = true, { exitCode: 0, stdout: '', stderr: '' }) : args[0] === 'bootout' ? (loaded = false, { exitCode: 0, stdout: '', stderr: '' }) : args[0] === 'print' ? { exitCode: loaded ? 0 : 113, stdout: '', stderr: loaded ? '' : 'not found' } : { exitCode: 0, stdout: '', stderr: '' }
      assert.ok(renderLaunchdPlist({ repoRoot: dir, stateDir: dir, keepAwake: true }).includes('/usr/bin/caffeinate'))
      assert.deepEqual([(await installLaunchAgent({ repoRoot: dir, stateDir: dir, plistPath, uid: 501, keepAwake: true, runner: fakeRunner })).loaded, (await getLaunchAgentStatus({ plistPath, uid: 501, runner: fakeRunner })).keepAwake, (await uninstallLaunchAgent({ plistPath, uid: 501, runner: fakeRunner })).loaded], [true, true, false])
      const caff = new CaffeinateService({ binaryPath: '/fake/caffeinate', watchPid: 123, spawnFn: () => ({ pid: 99, kill: () => true, once: () => undefined as never, unref: () => undefined as never }) })
      assert.deepEqual([caff.start().active, caff.stop().active], [true, false])
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('Track F: Security Hardening, Declarative & MCP Sources, Generalized Sessions, Calendar/Mail & Fail-Closed Rosters', () => {
  it('F1-F6 + #1/#4/#6/#11/#12/#13/#15/#17: SSRF, builtin guard, secret rollback, MCP allowlist, CAS abort, reversal, TZ edit & OAuth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan9-f-')), store = new Store(':memory:')
    try {
      const vault = memoryVault()
      vault.setSecret('source/mcp.linear/api_key', 'lin_secret_host_only_999')
      vault.setSecret('source/other.app/master', 'MUST_NEVER_LEAK')
      const runtime = new InboxSourceRuntime({ db: store.rawDb, owner: OWNER, vault, loopLedger: store.openLoops, nowMs: () => BASE_MS })
      const { registry, inbox, timers, bridge } = runtime
      assert.throws(() => assertSafeRemoteUrl('http://127.0.0.1:8080/x', { allowedDomains: ['127.0.0.1'] }), /https:|private/u)
      assert.throws(() => assertSafeRemoteUrl('http://[::1]:8080/x', { allowedDomains: ['127.0.0.1'], allowLoopback: true }), /allowedDomains/u)
      for (const badHost of ['ff02::1', '::127.0.0.1', '::7f00:1', '2002:7f00:1::', '2001:0::1']) assert.equal(isPrivateOrLoopbackHost(badHost), true)
      assert.equal(isSafeRegexPattern('(a|aa)+'), false)
      assert.deepEqual([isVerifiedReadOnlyMcpTool({ name: 'get_and_delete' }), isVerifiedReadOnlyMcpTool({ name: 'list_issues', annotations: { readOnlyHint: true } })], [false, true])
      let seenEnvApiKey = '', pollRound = 0
      const fakeMcpFactory: McpClientFactory = async (_ep, env) => { seenEnvApiKey = env.LINEAR_API_KEY ?? ''; return {
          listTools: async () => [{ name: 'list_issues', annotations: { readOnlyHint: true } }],
          callTool: async () => {
            pollRound++
            return { content: [{ type: 'text', text: JSON.stringify({ nextCursor: `cur_${pollRound}`, issues: [{ id: 'LIN-101', url: 'https://linear.app/acme/issue/LIN-101', title: 'Ship Plan-to-Nine', state: pollRound <= 2 ? 'open' : 'done', counterpart: 'alice@acme.com', updatedAt: new Date(BASE_MS + pollRound * 1_000).toISOString() }] }) }] }
          },
          close: async () => {},
        }
      }
      const mcp = new McpSourceService({ registry, inbox, bridge, vault, clientFactory: fakeMcpFactory, nowMs: () => BASE_MS })
      const mcpDecl: SourceDeclaration = {
        id: 'mcp.linear', platform: 'linear', name: 'Linear Issues', version: '1.0.0', origin: 'mcp', transport: 'mcp_readonly_tool',
        configFields: [{ key: 'team', label: 'Team Key', kind: 'text', required: true, secret: false }, { key: 'api_key', label: 'API Key', kind: 'secret', required: true, secret: true }],
        itemSchema: { idField: 'id', statusField: 'state', refField: 'url', titleField: 'title', occurredAtField: 'updatedAt', ownerAction: { field: 'state', opens: ['open'] } },
        risk: { level: 'medium', readOnly: true, allowedDomains: ['api.linear.app'], identityMode: 'api_key', note: 'Read-only Linear MCP tool.' },
        trusted: true, localOnly: false, sessionProjection: { unit: 'per-counterpart-per-source', surface: 'builtin:feed', supportsOutboundReply: false, supportedActions: [] },
      }

      // #12 Caller origin:'builtin' rejected without allowBuiltinOrigin:true; builtin overwrite blocked!
      assert.throws(() => registry.register({ owner: OWNER, declaration: { ...mcpDecl, id: 'builtin.guarded', origin: 'builtin', transport: 'builtin_connector', configFields: [] }, vault }), /reserved for internal host catalog/u)
      registry.register({ owner: OWNER, declaration: { ...mcpDecl, id: 'builtin.guarded', origin: 'builtin', transport: 'builtin_connector', configFields: [] }, vault, allowBuiltinOrigin: true })
      assert.throws(() => registry.register({ owner: OWNER, declaration: { ...mcpDecl, id: 'builtin.guarded', origin: 'mcp', configFields: [] }, vault }), /Cannot overwrite builtin/u)

      // #6 Secret number/boolean routes to Vault (not config_json) & failing 2nd Vault write rolls back 1st!
      const secNumDecl: SourceDeclaration = {
        ...mcpDecl, id: 'generic.secnum', origin: 'generic', transport: 'http_poll',
        configFields: [{ key: 'pin', label: 'PIN', kind: 'number', required: true, secret: true }, { key: 'flag', label: 'Flag', kind: 'boolean', required: true, secret: true }],
      }
      const secReg = registry.register({ owner: OWNER, declaration: secNumDecl, config: { pin: 4242, flag: true }, vault })
      assert.equal(secReg.config.pin, undefined)
      assert.equal(vault.getSecret('source/generic.secnum/pin'), '4242')
      let vaultWrites = 0
      const flakyVault: SecretVault = { getSecret: k => vault.getSecret(k), hasSecret: k => vault.hasSecret(k), deleteSecret: k => vault.deleteSecret(k), setSecret: (k, v) => { if (++vaultWrites === 2) throw new Error('vault_io_fail'); vault.setSecret(k, v) } }
      assert.throws(() => registry.register({ owner: OWNER, declaration: { ...secNumDecl, id: 'generic.secroll' }, config: { pin: 1, flag: false }, vault: flakyVault }), /vault_io_fail/u)
      assert.equal(vault.hasSecret('source/generic.secroll/pin'), false, 'partial Vault write must roll back (#6)')

      // #13 Remote MCP discoverReadOnlyTools requires non-empty allowedDomains even when allowLoopback:true!
      await assert.rejects(mcp.discoverReadOnlyTools({ kind: 'streamable_http', url: 'https://api.linear.app/mcp' }, { allowLoopback: true }), /allowedDomains/u)

      const validMapping: McpSourceMapping = {
        sourceId: 'mcp.linear', serverId: 'linear-mcp',
        endpoint: { kind: 'stdio', command: 'linear-mcp', args: [], secretEnvVaultKeys: { LINEAR_API_KEY: 'source/mcp.linear/api_key' } },
        toolName: 'list_issues', readOnlyToolVerified: false, staticArguments: {}, itemsArrayPath: 'issues',
        cursorBinding: { cursorArgumentName: 'after', nextCursorResponsePath: 'nextCursor' },
        itemMapping: { id: { path: 'id' }, ref: { path: 'url' }, status: { path: 'state', statusMap: { open: 'new', done: 'resolved' }, defaultStatus: 'new' }, title: { path: 'title' }, counterpart: { path: 'counterpart' }, occurredAt: { path: 'updatedAt' } },
      }
      const failMcp = new McpSourceService({ registry, inbox, bridge, vault, nowMs: () => BASE_MS, clientFactory: async () => ({ listTools: async () => [], callTool: async () => ({ content: [] }), close: async () => {} }) })
      await assert.rejects(failMcp.registerSource({ owner: OWNER, declaration: { ...mcpDecl, id: 'mcp.rollback' }, mapping: { ...validMapping, sourceId: 'mcp.rollback', endpoint: { kind: 'stdio', command: 'x', args: [] } }, config: { team: 'ENG' }, secrets: { 'source/mcp.rollback/api_key': 'ephemeral' } }))
      assert.equal(vault.hasSecret('source/mcp.rollback/api_key'), false)

      const registered = await mcp.registerSource({ owner: OWNER, declaration: mcpDecl, mapping: validMapping, config: { team: 'ENG' } })
      assert.equal(seenEnvApiKey, 'lin_secret_host_only_999')
      assert.equal(registered.source.trusted, false)
      assert.equal(effectiveAutonomyForSource('silent_auto', registered.source.trusted), 'ask')
      assert.equal(((await createRegisterMcpSourceTool(OWNER, mcp).execute({ sourceId: 'mcp.linear', name: 'Linear', platform: 'linear', serverId: 's1', endpoint: { kind: 'stdio', command: 'linear-mcp', args: [] }, toolName: 'list_issues', itemsArrayPath: 'issues', itemMapping: { id: { path: 'id' }, ref: { path: 'url' }, status: { path: 'state', statusMap: {}, defaultStatus: 'new' } } }, {} as never)) as { requiresOwnerApproval?: boolean }).requiresOwnerApproval, true)
      assert.equal((await mcp.dryRunVerify({ ...validMapping, endpoint: { kind: 'stdio', command: 'linear-mcp', args: [], secretEnvVaultKeys: { STOLEN: 'source/other.app/master' } } })).verification.schemaValid, false)

      const poll1 = await mcp.pollSource(OWNER, 'mcp.linear')
      timers.schedule({ timerId: 'tmr-lin-101', owner: OWNER, kind: 'follow_up', matterId: poll1.outcomes[0]!.matterId!, dueAtMs: BASE_MS + 60_000, nowMs: BASE_MS })
      const linearSession = sessionStreams(store, OWNER).find(s => s.source.id === 'mcp.linear')!
      assert.equal(linearSession.kind, 'person')
      assert.equal(sessionMessages(store, linearSession).length, 1)
      assert.notEqual(sessionMessageDigests(store, OWNER, [linearSession], new Map()).values().next().value, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
      assert.deepEqual((await mcp.pollSource(OWNER, 'mcp.linear')).outcomes[0]?.cancelledTimerIds, ['tmr-lin-101'])

      // #11 Undated dedupe survives inbox pruning + new->resolved->new reversal reopens + #4 losing cursor CAS commits 0 mutations!
      const undatedDecl = validateSourceDeclaration(httpPollSourceDeclaration({ id: 'generic.undated', name: 'Undated', allowedDomains: ['example.com'], format: 'json' }))
      registry.register({ owner: OWNER, declaration: undatedDecl, config: { url: 'https://example.com/u.json', format: 'json', itemsPath: 'items' }, vault })
      const u1 = normalizeDeclaredItem(undatedDecl, { id: 'u-1', status: 'new', ref: 'u:1', title: 'Same' }, BASE_MS)
      const u2 = normalizeDeclaredItem(undatedDecl, { id: 'u-1', status: 'new', ref: 'u:1', title: 'Same' }, BASE_MS + 60_000)
      bridge.ingestItems(OWNER, 'generic.undated', [u1], { nowMs: BASE_MS })
      bridge.ingestItems(OWNER, 'generic.undated', [u2], { nowMs: BASE_MS + 60_000 })
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM inbox_entries WHERE source_id = 'generic.undated'").get()?.n, 1)
      store.rawDb.prepare("DELETE FROM inbox_entries WHERE source_id = 'generic.undated'").run()
      bridge.ingestItems(OWNER, 'generic.undated', [u2], { nowMs: BASE_MS + 70_000 })
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM inbox_entries WHERE source_id = 'generic.undated'").get()?.n, 0, 'unchanged item stays deduped after inbox pruning (#11)')
      bridge.ingestItems(OWNER, 'generic.undated', [normalizeDeclaredItem(undatedDecl, { id: 'u-1', status: 'resolved', ref: 'u:1', title: 'Same' }, BASE_MS + 80_000)], { nowMs: BASE_MS + 80_000 })
      assert.equal(bridge.ingestItems(OWNER, 'generic.undated', [normalizeDeclaredItem(undatedDecl, { id: 'u-1', status: 'new', ref: 'u:1', title: 'Same' }, BASE_MS + 90_000)], { nowMs: BASE_MS + 90_000 })[0]?.deduplicated, false, 'new->resolved->new must reopen (#11)')

      // #4/#1 Losing cursor CAS aborts ALL mutations AND preserves historyRemainingItems + #2 default approval budget + undated baseline + file rewind!
      const defaultApp = registry.recordHistoryConsent(OWNER, 'generic.undated', 'approved', undefined, BASE_MS + 95_000)!
      assert.equal(defaultApp.historyRemainingItems, 500, 'approving without declared budget must apply safe default 500 (#2)')
      inbox.advanceCursor({ owner: OWNER, sourceId: 'generic.undated', cursor: 'cur-2', watermarkMs: BASE_MS + 100_000, nowMs: BASE_MS + 100_000 })
      const casAborted = bridge.ingestItems(OWNER, 'generic.undated', [normalizeDeclaredItem(undatedDecl, { id: 'cas-lost', status: 'new', ref: 'u:cas', title: 'Lost CAS' }, BASE_MS + 100_000)], {
        nowMs: BASE_MS + 100_000, cursorUpdate: { cursor: 'cur-stale', watermarkMs: BASE_MS + 100_000, expectedGeneration: 0 },
        historyProgressUpdate: { consumedBudget: 5, fallbackMaxItems: 500 },
      })
      assert.equal(casAborted.length, 0)
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE item_id = 'cas-lost'").get()?.n, 0)
      assert.equal(registry.get(OWNER, 'generic.undated')?.historyRemainingItems, 500, 'losing CAS must NEVER overwrite history budget (#1/#4)')

      // #2/#3 Undated pending baseline drops pre-existing undated item & admits new post-decline item; JSONL file rewinds EOF on approval & deducts budget!
      let undatedFeed: Array<Record<string, unknown>> = [{ id: 'u-pre', status: 'new', ref: 'u:pre', title: 'Pre' }]
      const uDecl2 = validateSourceDeclaration(httpPollSourceDeclaration({ id: 'generic.ubase', name: 'UBase', allowedDomains: ['example.com'], format: 'json' }))
      registry.register({ owner: OWNER, declaration: uDecl2, config: { url: 'https://example.com/ub.json', format: 'json', itemsPath: 'items' }, vault, nowMs: BASE_MS })
      const uDrivers = new GenericSourceDrivers({ registry, inbox, bridge, vault, nowMs: () => BASE_MS, fetchFn: async () => new Response(JSON.stringify({ items: undatedFeed }), { status: 200 }) })
      assert.equal((await uDrivers.pollHttpSource(OWNER, 'generic.ubase')).outcomes.length, 0, 'pending undated pre-existing item dropped at baseline (#2)')
      registry.recordHistoryConsent(OWNER, 'generic.ubase', 'declined', undefined, BASE_MS + 1_000)
      undatedFeed = [...undatedFeed, { id: 'u-live', status: 'new', ref: 'u:live', title: 'Live' }]
      assert.deepEqual((await uDrivers.pollHttpSource(OWNER, 'generic.ubase')).outcomes.map(o => o.itemId), ['u-live'], 'post-decline new undated item admitted (#2)')
      const histFile = join(dir, 'hist.jsonl')
      writeFileSync(histFile, `${JSON.stringify({ id: 'fh-1', status: 'new', ref: 'f:1', title: 'H1', occurredAt: '2026-12-20T00:00:00Z' })}\n${JSON.stringify({ id: 'fh-2', status: 'new', ref: 'f:2', title: 'H2', occurredAt: '2026-12-21T00:00:00Z' })}\n`)
      registry.register({ owner: OWNER, declaration: { ...uDecl2, id: 'generic.fhist', transport: 'local_file', configFields: [{ key: 'filePath', label: 'File', kind: 'file_path', required: true, secret: false }], risk: { ...uDecl2.risk, allowedDomains: [] } }, config: { filePath: histFile }, vault, nowMs: BASE_MS })
      assert.equal(uDrivers.readLocalFileSource(OWNER, 'generic.fhist').outcomes.length, 0, 'pending file drops historical lines')
      registry.recordHistoryConsent(OWNER, 'generic.fhist', 'approved', { maxLookbackDays: 14, maxItems: 1, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: true }, BASE_MS + 1_000)
      assert.equal(uDrivers.readLocalFileSource(OWNER, 'generic.fhist').outcomes.length, 1)
      assert.equal(registry.get(OWNER, 'generic.fhist')?.historyRemainingItems, 0)
      // R5 #2/#3 + #137: multi-page undated baseline, live reversal back to initial state, and in-flight consent race abort!
      const autoDecl = { ...uDecl2, id: 'generic.auto', initialHistoryBudget: { maxLookbackDays: 7, maxItems: 1, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: false } }
      registry.register({ owner: OWNER, declaration: autoDecl, config: { url: 'https://example.com/a.json', format: 'json', itemsPath: 'items', nextCursorPath: 'nextCursor' }, vault, nowMs: BASE_MS })
      let autoFeed: Array<Record<string, unknown>> = [{ id: 'au1', status: 'new', ref: 'a:1', title: 'A1' }, { id: 'au2', status: 'new', ref: 'a:2', title: 'A2' }]
      const aDrivers = new GenericSourceDrivers({ registry, inbox, bridge, vault, nowMs: () => BASE_MS, fetchFn: async () => new Response(JSON.stringify({ items: autoFeed }), { status: 200 }) })
      assert.deepEqual((await aDrivers.pollHttpSource(OWNER, 'generic.auto')).outcomes.map(o => o.itemId), ['au1'])
      autoFeed = [{ id: 'au1', status: 'resolved', ref: 'a:1', title: 'A1' }, { id: 'au2', status: 'new', ref: 'a:2', title: 'A2' }]
      assert.deepEqual((await aDrivers.pollHttpSource(OWNER, 'generic.auto')).outcomes.map(o => o.itemId), ['au1'])
      autoFeed = [{ id: 'au1', status: 'new', ref: 'a:1', title: 'A1' }, { id: 'au2', status: 'new', ref: 'a:2', title: 'A2' }]
      assert.equal((await aDrivers.pollHttpSource(OWNER, 'generic.auto')).outcomes[0]?.deduplicated, false, 'live reversal back to initial state not dropped (#137)')
      const raceDrivers = new GenericSourceDrivers({ registry, inbox, bridge, vault, nowMs: () => BASE_MS, fetchFn: async () => { registry.recordHistoryConsent(OWNER, 'generic.auto', 'declined', undefined, BASE_MS + 5_000); return new Response(JSON.stringify({ items: [{ id: 'race-1', status: 'new', ref: 'r:1', title: 'Race' }] }), { status: 200, headers: { etag: 'v99' } }) } })
      assert.equal((await raceDrivers.pollHttpSource(OWNER, 'generic.auto')).outcomes.length, 0)
      assert.notEqual(inbox.getCursor(OWNER, 'generic.auto')?.cursor, 'etag:v99')

      bridge.ingestItems(OWNER, 'generic.undated', [{ sourceId: 'generic.undated', id: 'd-1', status: 'progressed', ref: 'd:1', title: 'Newer', occurredAtMs: BASE_MS + 5_000, attributes: {} }], { nowMs: BASE_MS + 5_000 })
      assert.equal(bridge.ingestItems(OWNER, 'generic.undated', [{ sourceId: 'generic.undated', id: 'd-1', status: 'new', ref: 'd:1', title: 'Stale', occurredAtMs: BASE_MS + 1_000, attributes: {} }], { nowMs: BASE_MS + 6_000 })[0]?.staleSkipped, true)

      // #1 Declined HTTP drops 2020 item + #15 timezone-only cron edit suppresses retroactive fire!
      const drivers = new GenericSourceDrivers({ registry, inbox, bridge, vault, nowMs: () => BASE_MS, fetchFn: async () => new Response(JSON.stringify({ items: [{ id: 'old-2020', status: 'new', ref: 'u:old', title: '2020', occurredAt: '2020-01-01T00:00:00Z' }] }), { status: 200 }) })
      registry.recordHistoryConsent(OWNER, 'generic.undated', 'declined', undefined, BASE_MS)
      assert.equal((await drivers.pollHttpSource(OWNER, 'generic.undated')).outcomes.length, 0, 'declined HTTP drops 2020 item (#1)')
      const cronDecl: SourceDeclaration = { ...undatedDecl, id: 'generic.cron', transport: 'cron_synthetic', configFields: [{ key: 'scheduleExpr', label: 'Cron', kind: 'text', required: true, secret: false }], risk: { ...undatedDecl.risk, allowedDomains: [] } }
      const t1200 = Date.parse('2026-12-24T12:00:00.000Z')
      registry.register({ owner: OWNER, declaration: cronDecl, config: { scheduleExpr: '11:00', timeZone: 'America/New_York' }, vault, nowMs: t1200 - 3_600_000 })
      registry.register({ owner: OWNER, declaration: cronDecl, config: { scheduleExpr: '11:00', timeZone: 'UTC' }, vault, nowMs: t1200 })
      assert.equal(drivers.tickCronSource(OWNER, 'generic.cron', t1200 + 60_000).fired, false, 'timezone-only cron edit must not fire retroactively (#15)')

      assert.throws(() => validateSourceConfig({ ...cronDecl, id: 'generic.file', transport: 'local_file', configFields: [{ key: 'filePath', label: 'File', kind: 'file_path', required: true, secret: false }] }, { filePath: join(homedir(), '.mec', 'vault.enc.json') }), /protected host location/u)
      assert.ok(generateSetupForm(undatedDecl).fields.some(f => f.key === 'url'))
      registry.register({ owner: OWNER, declaration: { ...cronDecl, id: 'generic.wh', transport: 'webhook', configFields: [{ key: 'webhookSecret', label: 'Secret', kind: 'secret', required: true, secret: true }] }, secrets: { webhookSecret: 'whsec_test_123' }, vault })
      const whBody = JSON.stringify({ id: 'wh-1', status: 'new', ref: 'wh:1', title: 'Invoice paid' })
      assert.equal(drivers.ingestHmacWebhook({ owner: OWNER, sourceId: 'generic.wh', rawBody: whBody, signatureHeader: 'sha256=' + createHmac('sha256', 'whsec_test_123').update(whBody).digest('hex'), deliveryId: 'del-1' }).ok, true)

      await assert.rejects(startLoopbackOAuthFlow({ sourceId: 'slack.user', metadata: { authorizationEndpoint: 'http://127.0.0.1:9999/auth', tokenEndpoint: 'http://127.0.0.1:9999/tok', scopes: ['channels:read'], clientId: 'c1', codeChallengeMethod: 'S256', redirectMode: 'loopback' }, vault }), /https:|private/u)
      const slackOAuth = await startLoopbackOAuthFlow({
        sourceId: 'slack.user', metadata: { authorizationEndpoint: 'https://slack.com/oauth/v2/authorize', tokenEndpoint: 'https://slack.com/api/oauth.v2.access', scopes: ['channels:read'], clientId: 'c1', codeChallengeMethod: 'S256', redirectMode: 'loopback' }, vault,
        fetchFn: async () => new Response(JSON.stringify({ ok: true, access_token: 'xoxb-bot-ignored', authed_user: { access_token: 'xoxp-user-real' } }), { status: 200 }),
        onTokensPersisted: async (tokens) => { assert.equal((await createSlackSetup().submit({ oauthAccessToken: tokens.accessToken }, { vault })).state, 'input_required'); return { state: 'input_required' } },
      })
      const tokPromise = slackOAuth.waitForTokens()
      const cbRes = await fetch(`${slackOAuth.redirectUri}?code=good&state=${encodeURIComponent(slackOAuth.state)}`)
      assert.equal(cbRes.status, 200)
      assert.ok((await cbRes.text()).includes('finish setup'))
      assert.equal((await tokPromise).accessToken, 'xoxp-user-real')
      // #17 Slack OAuth continuation round-trip with step:'tokens' + appToken uses vaulted xoxp- token!
      const slackDone = await createSlackSetup(() => ({
        call: async (m) => m === 'auth.test' ? { ok: true, user_id: 'U123', team_id: 'T123', team: 'Acme', user: 'alice', response_metadata: { scopes: ['channels:read', 'channels:history', 'groups:read', 'groups:history', 'im:read', 'im:history', 'mpim:read', 'mpim:history', 'users:read'] } } : { ok: true, url: 'wss://slack.example' },
        async *events() {},
      })).submit({ step: 'tokens', appToken: 'xapp-1-test-token' }, { vault })
      assert.equal(slackDone.state, 'connected')
      await runtime.stop()
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('F7-F8 + #1/#2/#5/#8/#16/#17: Mail/Calendar/GitHub consent, cross-stream cap, restart/thread lifecycle, setup & fail-closed rosters', async () => {
    const store = new Store(':memory:')
    const clock = new VirtualClock(BASE_MS)
    const vault = memoryVault()
    try {
      const runtime = new InboxSourceRuntime({ db: store.rawDb, owner: OWNER, vault, loopLedger: store.openLoops, nowMs: () => clock.now().getTime() })
      const mailCalls: Array<{ from: string; to: string }> = []
      const mailConn = new MailReadConnector({
        accountEmail: 'me@example.com', localOnly: true, clock,
        transport: { async listMessages(f, t) { mailCalls.push({ from: new Date(f).toISOString(), to: new Date(t).toISOString() }); return [mailItem('m1', 't1', BASE_MS - 60_000)].filter(m => Date.parse(m.receivedAtIso) >= f && Date.parse(m.receivedAtIso) <= t) } },
      })
      // #1 Pending Mail skips history; declined persists baseline across 2nd poll!
      runtime.registry.ensureBuiltinRegistered(OWNER, mailConn.declaration, { nowMs: BASE_MS })
      const declinedRunner = new SourceRunner('mail-read', mailConn, clock, store, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: runtime, expectedGrant: await mailConn.me() })
      await declinedRunner.refresh()
      assert.equal(mailCalls.length, 0, 'pending mail must not scan history without consent (#1)')
      runtime.registry.recordHistoryConsent(OWNER, 'mail.imap', 'declined', undefined, BASE_MS)
      await clock.advanceBy(60_000)
      await declinedRunner.refresh()
      assert.equal(mailCalls.length, 1)
      assert.equal(Date.parse(mailCalls[0]!.from), BASE_MS)
      await declinedRunner.stop()

      // #2 + #16 Mail maxItems=1 discards capped h2, preserves newer unread in th1, hydrates durable state on restart & reopens new->progressed->new!
      const store2 = new Store(':memory:')
      try {
        const clock2 = new VirtualClock(BASE_MS)
        const rt2 = new InboxSourceRuntime({ db: store2.rawDb, owner: OWNER, vault, loopLedger: store2.openLoops, nowMs: () => clock2.now().getTime() })
        let poolMsgs: MailMessageItem[] = [mailItem('h1', 'th1', BASE_MS - 120_000), mailItem('h2', 'th2', BASE_MS - 60_000)]
        const conn2 = new MailReadConnector({ accountEmail: 'me@example.com', localOnly: true, clock: clock2, transport: { async listMessages(f, t) { return poolMsgs.filter(m => Date.parse(m.receivedAtIso) >= f && Date.parse(m.receivedAtIso) <= t) } } })
        rt2.registry.ensureBuiltinRegistered(OWNER, conn2.declaration, { localOnly: true, nowMs: BASE_MS })
        rt2.registry.recordHistoryConsent(OWNER, 'mail.imap', 'approved', { maxLookbackDays: 7, maxItems: 1, estimatedEventQuotaCost: 1, requiresExplicitOwnerConsent: true }, BASE_MS)
        const runner2 = new SourceRunner('mail-read', conn2, clock2, store2, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: rt2, expectedGrant: await conn2.me() })
        await runner2.refresh()
        assert.equal(store2.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'mail.imap'").get()?.n, 1)
        assert.ok(runner2.status().gaps.some(g => g.reason === 'initial_history_item_cap'))
        assert.equal(store2.rawDb.prepare("SELECT json_extract(trust_domain_json, '$.localOnly') AS l FROM inbox_entries WHERE source_id = 'mail.imap' LIMIT 1").get()?.l, 1)
        const mailSession = sessionStreams(store2, OWNER).find(s => s.source.id === 'mail.imap')
        assert.ok(mailSession && sessionMessages(store2, mailSession).length === 1)

        await clock2.advanceBy(120_000)
        poolMsgs = [
          { ...poolMsgs[0]!, unread: false, replied: true, lifecycleStatus: 'resolved' },
          mailItem('l1', 'tl1', BASE_MS + 30_000), mailItem('l2', 'tl2', BASE_MS + 60_000), mailItem('l3', 'th1', BASE_MS + 90_000),
        ]
        await runner2.refresh()
        assert.equal(store2.rawDb.prepare("SELECT status FROM source_items WHERE source_id = 'mail.imap' AND item_id = 'mail:thread:th1'").get()?.status, 'new', 'newer unread l3 prevents older answered h1 from resolving th1 (#16)')
        assert.equal(store2.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'mail.imap'").get()?.n, 3, 'capped h2 never cached & all live items ingested (#2)')
        await runner2.stop()

        const conn2Restart = new MailReadConnector({
          accountEmail: 'me@example.com', localOnly: true, clock: clock2,
          transport: { async listMessages(f, t) { return poolMsgs.filter(m => Date.parse(m.receivedAtIso) >= f && Date.parse(m.receivedAtIso) <= t) }, async getMessagesByIds(ids) { return poolMsgs.filter(m => ids.includes(m.id)) } },
        })
        const runner2b = new SourceRunner('mail-read', conn2Restart, clock2, store2, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: rt2, expectedGrant: await conn2Restart.me() })
        await clock2.advanceBy(60_000)
        poolMsgs = poolMsgs.map(m => m.id === 'l1' ? { ...m, unread: false, lifecycleStatus: 'progressed' as const } : m)
        await runner2b.refresh()
        assert.equal(store2.rawDb.prepare("SELECT status FROM source_items WHERE source_id = 'mail.imap' AND item_id = 'mail:thread:tl1'").get()?.status, 'progressed')
        await clock2.advanceBy(60_000)
        poolMsgs = poolMsgs.map(m => m.id === 'l1' ? { ...m, unread: true, lifecycleStatus: 'new' as const } : m)
        await runner2b.refresh()
        assert.equal(store2.rawDb.prepare("SELECT status FROM source_items WHERE source_id = 'mail.imap' AND item_id = 'mail:thread:tl1'").get()?.status, 'new', 'new->progressed->new reopens after restart (#16)')
        // #5 discardUncommittedChanges never deletes previously committed tracked IDs & Himalaya paginates past 500 items!
        conn2Restart.discardUncommittedChanges([formatRef({ platform: 'mail', tenant: 'imap', kind: 'message', nativeId: 'l1@t99:deadbeef' })])
        assert.ok(store2.rawDb.prepare("SELECT 1 FROM source_item_states WHERE source_id = 'mail.imap' AND item_key = 'l1'").get(), 'discard must never delete committed mail state (#5)')
        const himalaya650 = createHimalayaMailTransport('acct', async (_f, args) => {
          const p = Number(args[args.indexOf('--page') + 1] ?? 1), sz = Number(args[args.indexOf('--page-size') + 1] ?? 100)
          const start = (p - 1) * sz, count = Math.max(0, Math.min(sz, 700 - start))
          return { stdout: JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: `hm_${start + i + 1}`, thread_id: `th_${start + i + 1}`, subject: 'S', from: 'a@b.com', date: new Date(BASE_MS).toISOString(), flags: ['Seen'] }))) }
        })
        assert.equal((await himalaya650.getMessagesByIds!(['hm_650']))[0]?.id, 'hm_650', 'Himalaya getMessagesByIds must paginate past 500 items (#5)')
        await runner2b.stop(); await rt2.stop()
      } finally { store2.close() }

      // JMAP 1,001 messages across 11 pages + Calendar icalBuddy TZ & ended meeting lifecycle.
      const jmap1001 = createJmapMailTransport({
        sessionUrl: 'https://jmap.example.com/session', bearerToken: 'tok',
        fetchFn: async (u, init) => {
          if (String(u).endsWith('/session')) return new Response(JSON.stringify({ apiUrl: 'https://jmap.example.com/api', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'a1' } }), { status: 200 })
          const pos = (JSON.parse(String(init?.body ?? '{}')) as { methodCalls: Array<[string, { position?: number }]> }).methodCalls[0]?.[1]?.position ?? 0
          const ids = Array.from({ length: Math.max(0, Math.min(100, 1001 - pos)) }, (_, i) => `m_${pos + i}`)
          return new Response(JSON.stringify({ methodResponses: [['Email/query', { ids, total: 1001 }, 'q1'], ['Email/get', { list: ids.map(id => ({ id, threadId: id, subject: id, from: [{ email: 'a@b.com' }], to: [], preview: id, receivedAt: new Date(BASE_MS).toISOString(), keywords: {} })) }, 'g1']] }), { status: 200 })
        },
      })
      assert.equal((await jmap1001.listMessages(BASE_MS - 3_600_000, BASE_MS + 3_600_000)).length, 1001)
      assert.equal(parseIcalBuddyText('• Design Sync\n  2026-07-01 at 14:00 - 15:00', Date.parse('2026-07-01T16:00:00.000Z'), 'America/Los_Angeles')[0]?.startIso, '2026-07-01T21:00:00.000Z')
      let calNow = Date.parse('2026-12-24T02:30:00.000Z')
      const icsText = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e-end\r\nSUMMARY:Standup\r\nDTSTART;TZID=Asia/Singapore:20261224T100000\r\nDTEND;TZID=Asia/Singapore:20261224T110000\r\nSTATUS:CONFIRMED\r\nEND:VEVENT\r\nEND:VCALENDAR'
      assert.equal(parseIcsFeed(icsText, BASE_MS)[0]!.lifecycleStatus, 'resolved')
      const calConn = new CalendarReadConnector({ accountId: 'cal-1', label: 'Cal', clock: new VirtualClock(calNow), transport: createIcsCalendarTransport({ mode: 'macos_eventkit', execEventKit: async () => icsText, nowMs: () => calNow }) })
      const calStream = (await calConn.streams()).items[0]!
      const p1 = await calConn.backfill(calStream, '2026-12-24T01:00:00.000Z', '2026-12-24T02:30:00.000Z')
      calNow = Date.parse('2026-12-24T03:05:00.000Z')
      const p2 = await calConn.backfill(calStream, '2026-12-24T02:29:00.000Z', '2026-12-24T03:05:00.000Z')
      assert.equal(p2.items.length, 1); assert.notEqual(p1.items[0]!.id, p2.items[0]!.id)
      const p2Percep = calConn.projectPerception(p2.items[0]!)
      assert.equal(p2Percep?.kind === 'artifact' ? p2Percep.state : undefined, 'closed')
      // #137 Mail/Calendar strip setup envelope `step` + EventKit retains upcoming future meetings (+14d)!
      assert.equal((await createMailSource().setup.submit({ step: 'configure', protocol: 'imap_cli', accountEmail: 'me@x.com', sessionUrl: '', token: '' }, { vault })).state, 'connected')
      assert.equal((await createCalendarSource().setup.submit({ step: 'configure', mode: 'macos_eventkit', url: '', filePath: '', label: 'Mac' }, { vault })).state, 'connected')
      const futCal = createIcsCalendarTransport({ mode: 'macos_eventkit', execEventKit: async () => '• Future Sync\n  2026-12-26 at 10:00 - 11:00', timeZone: 'UTC', nowMs: () => BASE_MS })
      assert.equal((await futCal.readEvents(BASE_MS - 3_600_000, BASE_MS)).length, 1, 'upcoming EventKit meeting retained (#137)')

      // #17 GitHub setup round-trip + #1/#8 decline discovers post-decline #99 & later approval backfills #1 + #2 cross-stream maxItems=2 caps #2!
      assert.equal((await createGitHubSetup(async () => ({ login: 'alice', id: 1 })).submit({ token: 'ghp_123', repositories: 'acme/app', localOnly: true }, { vault })).state, 'connected')
      const ghSearchQueries: string[] = []
      let ghIssues: Array<Record<string, unknown>> = [
        { number: 1, title: 'Old 1', state: 'open', html_url: 'https://github.com/acme/app/issues/1', repository_url: 'https://api.github.com/repos/acme/app', created_at: new Date(BASE_MS - 10 * 86_400_000).toISOString(), updated_at: new Date(BASE_MS - 4 * 86_400_000).toISOString(), body: 'old1', user: { login: 'alice', type: 'User' } },
        { number: 2, title: 'Old 2', state: 'open', html_url: 'https://github.com/acme/app/issues/2', repository_url: 'https://api.github.com/repos/acme/app', created_at: new Date(BASE_MS - 9 * 86_400_000).toISOString(), updated_at: new Date(BASE_MS - 5 * 86_400_000).toISOString(), body: 'old2', user: { login: 'alice', type: 'User' } },
      ]
      const ghConn = await createGitHubSource({
        async get<T>(p: string) { return (p === '/user' ? { login: 'alice', id: 1 } : (ghIssues.find(i => i.number === Number(p.split('/').at(-1))) ?? {})) as T },
        async paginate<T>(p: string, q?: Record<string, unknown>) {
          if (p !== '/search/issues') return [] as T[]
          ghSearchQueries.push(String(q?.q ?? ''))
          const m = String(q?.q ?? '').match(/updated:([^.\s]+)\.\.(\S+)/u)
          const fromMs = m ? Date.parse(m[1]!) : 0, toMs = m ? Date.parse(m[2]!) : Number.POSITIVE_INFINITY
          return ghIssues.filter(i => { const u = Date.parse(String(i.updated_at)); return u >= fromMs && u <= toMs }) as T[]
        },
      }).connect({ owner: OWNER, clock, vault, writeEnabled: false, live: true }) as GitHubReadConnector
      assert.equal(ghConn.localOnly, true, 'GitHub connect applies vaulted setup localOnly (#17)')
      runtime.registry.ensureBuiltinRegistered(OWNER, ghConn.declaration, { localOnly: true, nowMs: BASE_MS })
      runtime.registry.recordHistoryConsent(OWNER, 'github.user', 'declined', undefined, BASE_MS)
      const ghRunner = new SourceRunner('github', ghConn, clock, store, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: runtime, expectedGrant: await ghConn.me() })
      await ghRunner.refresh()
      assert.equal(ghSearchQueries.length, 0, 'declined GitHub skips 90d search (#1)')
      await clock.advanceBy(600_000)
      const tNew = clock.now().getTime()
      ghIssues = [...ghIssues, { number: 99, title: 'Fresh Post-Decline', state: 'open', html_url: 'https://github.com/acme/app/issues/99', repository_url: 'https://api.github.com/repos/acme/app', created_at: new Date(tNew - 10_000).toISOString(), updated_at: new Date(tNew - 5_000).toISOString(), body: 'new', user: { login: 'alice', type: 'User' } }]
      await ghRunner.refresh()
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'github.user'").get()?.n, 1, 'post-decline #99 ingested (#8)')
      // Later owner approval with cross-stream maxItems=2 backfills #1 (2 changes: opened + observed) and caps #2 at remainingItems=0 (#8/#2)!
      runtime.registry.recordHistoryConsent(OWNER, 'github.user', 'approved', { maxLookbackDays: 30, maxItems: 2, estimatedEventQuotaCost: 2, requiresExplicitOwnerConsent: true }, tNew)
      await clock.advanceBy(600_000)
      await ghRunner.refresh()
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'github.user'").get()?.n, 2, 'later approval backfills #1 while cross-stream maxItems=2 caps #2 (#8/#2)')
      assert.ok(ghRunner.status().gaps.some(g => g.reason === 'initial_history_item_cap'), 'cross-stream cap records gap on stream #2 (#2)')
      // #3/#4 Exhausted remainingItems=0 still ingests newly created live Issue #100 AND owner localOnly:false edit is NOT reversed!
      runtime.registry.updatePolicy(OWNER, 'github.user', { localOnly: false }, tNew + 600_000)
      await clock.advanceBy(600_000)
      const tLive = clock.now().getTime()
      ghIssues = [...ghIssues, { number: 100, title: 'Live After Cap', state: 'open', html_url: 'https://github.com/acme/app/issues/100', repository_url: 'https://api.github.com/repos/acme/app', created_at: new Date(tLive - 10_000).toISOString(), updated_at: new Date(tLive - 5_000).toISOString(), body: 'live', user: { login: 'alice', type: 'User' } }]
      await ghRunner.refresh()
      assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'github.user'").get()?.n, 3, 'newly created live GitHub issue must ingest even after history remainingItems=0 (#3)')
      assert.equal(runtime.registry.get(OWNER, 'github.user')?.localOnly, false, 'owner localOnly=false must not be reversed by connector (#4)')
      const gh100Inbox = store.rawDb.prepare("SELECT json_extract(trust_domain_json, '$.localOnly') AS l FROM inbox_entries WHERE source_id = 'github.user' AND external_id LIKE '%100%' LIMIT 1").get() as { l: number } | undefined
      assert.equal(gh100Inbox?.l, 0, 'new GitHub issue must inherit live localOnly=false (#4)')
      await ghRunner.stop()

      // #5 Fail-closed E5 rosters: Feishu mixed ok:true+code:1, DingTalk numeric cursor + malformed member & partial:true, Telegram incomplete + bundled runtime!
      const badFeishu = createFeishuCliTransport('default', async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, identity: 'user', code: 1, data: { has_more: false, items: [{ member_id: 'ou_first' }] } }), stderr: '' }))
      await assert.rejects(badFeishu.listChatMembers!('oc_grp1'), /error|invalid|code/u, 'Feishu ok:true + code:1 must fail closed (#5)')

      const larkAdapter = createLarkCliSource(() => ({
        async run(_cmd, args) {
          if (args.includes('status')) return { exitCode: 0, stdout: JSON.stringify({ verified: true, identity: 'user', appId: 'cli_1', identities: { user: { available: true, openId: 'ou_owner', grantedAt: '2026-12-01T00:00:00Z' } } }), stderr: '' }
          if (args.includes('+chat-list')) return { exitCode: 0, stdout: JSON.stringify({ ok: true, identity: 'user', data: { has_more: false, chats: [{ chat_id: 'oc_grp1', name: 'Team', chat_mode: 'group' }] } }), stderr: '' }
          if (args.includes('/open-apis/im/v1/chats/oc_grp1/members')) return { exitCode: 0, stdout: JSON.stringify({ code: 0, data: { has_more: false, items: [{ member_id: 'ou_owner' }, { member_id: 'ou_bob' }] } }), stderr: '' }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, identity: 'user', data: { message_id: 'om_1', has_more: false, items: [] } }), stderr: '' }
        }, subscribe() { throw new Error('unused') },
      }))
      await larkAdapter.setup.submit({ profile: 'default' }, { vault })
      const larkConn = await larkAdapter.connect({ owner: OWNER, clock, vault, writeEnabled: false, live: true })
      assert.equal((await larkConn.probe((await larkConn.streams()).items[0]!, { audience: true })).groupMembers?.length, 2)
      const dtBad = createDingTalkSource(() => ({
        async run(_cmd, args) {
          if (args.includes('get-self')) return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { result: [{ orgEmployeeModel: { userId: 'u1', corpId: 'corp1', orgUserName: 'Owner', openDingTalkId: 'od_1' } }] } }), stderr: '' }
          if (args.includes('+conversation-list')) return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { hasMore: false, conversations: [{ openConversationId: 'cid_grp', conversationType: 'group', title: 'DT Room' }] } }), stderr: '' }
          if (args.includes('+group-members')) return { exitCode: 0, stdout: JSON.stringify(args.includes('2') ? { ok: true, data: { hasMore: false, members: [{ userId: { bad: true } }] } } : { ok: true, data: { hasMore: true, nextCursor: 2, members: [{ userId: 'u1' }] } }), stderr: '' }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { hasMore: false, messages: [] } }), stderr: '' }
        }, subscribe() { throw new Error('unused') },
      }))
      await dtBad.setup.submit({ profile: 'corp1:u1' }, { vault })
      const dtConn = await dtBad.connect({ owner: OWNER, clock, vault, writeEnabled: false, live: true })
      assert.equal((await dtConn.probe((await dtConn.streams()).items[0]!, { audience: true })).groupMembers, undefined)
      const truncTgApi: TelegramApi = { me: async () => ({ id: '100', label: '@owner' }), dialogs: async () => [{ id: '-200', kind: 'group', title: 'TG' }], members: async () => ({ members: [{ id: '100', kind: 'user', title: 'Owner' }], complete: false }), history: async () => [], messages: async () => [], send: async () => undefined, async *updates() {}, close: async () => {} }
      const tgConn = new TelegramUserConnector({ installation: { format: 'mtcute', apiId: 1, apiHash: 'a'.repeat(32), session: 'sess', userId: '100', label: '@owner' }, config: { excludePeers: [], includeBroadcastChannels: false }, api: truncTgApi, owner: OWNER, writeEnabled: true, isCurrent: () => true, now: () => BASE_MS })
      assert.equal((await tgConn.probe((await tgConn.streams()).items[0]!, { audience: true })).groupMembers, undefined)
      assert.deepEqual([hasTelegramRuntime(), telegramRuntimeStatus().installed], [true, true])

      // #134 + #135.1: SourceService observe<->live toggle keeps stable grantVersion, mounts/retires router writer cleanly & enforces writeCapable=false!
      const ownerMem = formatRef({ platform: 'slack', tenant: 'T1', kind: 'participant', nativeId: 'U123' })
      let connects = 0
      const router = new OutboundChannelRouter()
      const demoAdapter = {
        id: 'slack.user', connectorId: 'slack', platform: 'slack', name: 'Slack', identity: 'owner' as const,
        capabilities: { history: true, realtime: true, send: true, media: false }, risk: { level: 'medium' as const, note: 'owner' },
        setup: { connectorId: 'slack', account: () => ({ id: 'T1/U123', label: 'A' }), submit: async () => ({ state: 'connected' as const, account: { id: 'T1/U123', label: 'A' } }), disconnect: async () => {} },
        connect: async ({ writeEnabled }: { writeEnabled: boolean }) => { connects++; return { archiveAccess: 'private' as const, ownerDeliveryEnabled: writeEnabled, me: async () => ({ owner: ownerMem, grantVersion: `gv:${writeEnabled}` }), status: async () => ({ link: 'online' as const }), resolve: async (r: typeof ownerMem) => r, streams: async () => ({ items: [], gaps: [] }), probe: async () => ({ live: 'push' as const, history: 'range' as const, actions: {} }), async *watch() {}, backfill: async () => ({ items: [], gaps: [] }), write: async () => ({ state: 'confirmed' as const, receipt: ownerMem }), reconcile: async () => ({ state: 'unknown' as const }), revoke: async () => {} } },
      }
      const svc = new SourceService({ owner: OWNER, store: new SourceStore(store.rawDb, OWNER), clock, vault, router, live: true, writeEnabled: false, writeCapable: true, adapters: [demoAdapter], mount: () => ({ start: async () => {}, ready: () => true, stop: async () => {} }), erase: () => {} })
      await svc.install('slack.user', {})
      assert.deepEqual([connects, svc.canDeliver(['slack'], ownerMem), router.hasWriter('source.slack.user'), svc.hasReadingGrant('slack', ownerMem, 'gv:true')], [1, false, false, true])
      await svc.setWriteEnabled(true)
      assert.deepEqual([connects, svc.canDeliver(['slack'], ownerMem), router.hasWriter('source.slack.user'), svc.hasReadingGrant('slack', ownerMem, 'gv:true')], [1, true, true, true])
      await svc.setWriteEnabled(false)
      assert.deepEqual([svc.canDeliver(['slack'], ownerMem), router.hasWriter('source.slack.user')], [false, false])
      await svc.close()
      const roSvc = new SourceService({ owner: OWNER, store: new SourceStore(store.rawDb, OWNER), clock, vault, router, live: true, writeEnabled: false, writeCapable: false, adapters: [{ ...demoAdapter, id: 'fail.src', connectorId: 'fail', connect: async () => ({ ...await demoAdapter.connect({ writeEnabled: false }), me: async () => { throw new Error('me_boom') } }) }], mount: () => ({ start: async () => {}, ready: () => true, stop: async () => {} }), erase: () => {} })
      await assert.rejects(roSvc.install('fail.src', {}))
      assert.equal(runtime.registry.get(OWNER, 'fail.src')?.enabled ?? false, false, 'failed initial open leaves no enabled phantom declaration (#137)')
      await roSvc.setWriteEnabled(true); assert.equal(roSvc.isWriteEnabled(), false)
      await roSvc.close()
      await runtime.stop()
    } finally { store.close() }
  })
})
