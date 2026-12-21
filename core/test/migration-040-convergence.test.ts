import { voiceStyleFixture } from './voice-style-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { VoicePackService } from '../../packs/voice/index.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { ProposalApplier } from '../knowledge/proposal-applier.ts'
import { UnifiedBriefingService } from '../notifications/briefings.ts'
import { VirtualClock } from '../clock.ts'
import { buildDeskView, PersonalLedger } from '../personal/ledger.ts'
import { Capabilities } from '../capabilities.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import { DeferredAgencyCoordinator } from '../proactivity/deferred-agency.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { migrate } from '../storage/migrate.ts'
import {
  MIGRATIONS,
  runSingleTrackConvergenceBackfill,
} from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'
import { decideWatch, type SourceSnapshot, type Watch } from '../watch/decide.ts'

const OWNER = 'owner_m3'

function makeTestFunnel(owner: string) {
  return {
    owner,
    asOf: '2026-12-08T10:00:00.000Z',
    pending_me: [],
    waiting_other: [],
    done_today: [],
    life: [],
    candidates: [],
    dispositions: { interrupt: [], ledger: [], brief: [], suppress: [] },
    counts: { interrupt: 0, ledger: 0, brief: 0, suppress: 0, sensitivity_blocked: 0 },
  }
}

describe('M3 Single-Track Convergence (Migration 040 + UnifiedLoopLedger + BrainWriteQueue)', () => {
  it('backfills all 7 legacy tables into open_loops / policy_dials / quick_mutes idempotently', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const pre040 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 40)
      migrate(db, pre040)

      const now = Date.parse('2026-12-08T08:00:00.000Z')

      // 1. obligations
      db.prepare('INSERT INTO obligations (id, entity_key, state, data, source_updated_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('ob_1', 'feishu:msg/1', 'pending_me', JSON.stringify({ owner: OWNER, conclusion: 'Reply to Alice', dueAt: now + 3600_000 }), new Date(now).toISOString(), new Date(now).toISOString())

      // 2. personal_obligations (requires personal_source_reads + private_evidence FK)
      db.prepare('INSERT INTO personal_source_reads (id, owner, project, capability, entity_key, occurred_at, recorded_at) VALUES (1, ?, ?, ?, ?, ?, ?)')
        .run(OWNER, 'projA', 'lark-approval', 'ap_1', new Date(now).toISOString(), new Date(now).toISOString())
      db.prepare('INSERT INTO private_evidence (read_id, contract, grant_digest, fields) VALUES (1, ?, ?, ?)')
        .run('v1', 'gd', '{}')
      db.prepare('INSERT INTO personal_obligations (id, owner, project, capability, entity, type, phase, revision, ticket, changed, read_id, data) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1, ?)')
        .run('pob_1', OWNER, 'projA', 'lark-approval', 'ap_1', 'approval', 'pending_me', new Date(now).toISOString(), JSON.stringify({ title: 'Approve Q4 budget' }))

      // 3. watches
      db.prepare('INSERT INTO watches (id, owner, project, data, generation, changed_at) VALUES (?, ?, ?, ?, 1, ?)')
        .run('w_1', OWNER, 'projA', JSON.stringify({ subject: 'CI deploy', state: 'open', dueAt: now + 7200_000 }), now)

      // 4. funnel_candidates (1 active, 1 dismissed)
      db.prepare(`
        INSERT INTO funnel_candidates (id, owner, project, tier, source_kind, stream, anchor, entity_key, sender, template, title, quote, reason, confidence, urgency, due_at, state, evidence_json, occurred_at, updated_at)
        VALUES (?, ?, 'projA', 'L2', 'chat_low_conf', 'stream_1', 'anc_1', 'ent_1', 'bob', NULL, 'Follow up Bob', 'pls check', 'asked twice', 'medium', 'today', ?, 'open', '[]', ?, ?)
      `).run('fc_open', OWNER, new Date(now + 1800_000).toISOString(), new Date(now).toISOString(), now)
      db.prepare(`
        INSERT INTO funnel_candidates (id, owner, project, tier, source_kind, stream, anchor, entity_key, sender, template, title, quote, reason, confidence, urgency, due_at, state, evidence_json, occurred_at, updated_at)
        VALUES (?, ?, 'projA', 'L3', 'broadcast', 'stream_2', 'anc_2', 'ent_2', 'carol', NULL, 'Dismissed item', '', '', 'low', 'fyi', NULL, 'dismissed', '[]', ?, ?)
      `).run('fc_dismissed', OWNER, new Date(now).toISOString(), now)

      // 5. deferred_agency_cards (1 open)
      db.prepare(`
        INSERT INTO deferred_agency_cards (card_id, owner, conversation_key, conversation_id, stream, anchor_id, title, initiative_level, evidence_json, research_summary, draft_text, pre_research_dispatched, status, expires_at, metadata_json, created_at, updated_at)
        VALUES (?, ?, 'conv_1', 'cid_1', 'stream_da', 'msg_da', 'Deferred card title', 3, '["ev1"]', 'summary', 'draft reply', 1, 'open', ?, '{}', ?, ?)
      `).run('da_1', OWNER, now + 86_400_000, now, now)

      // 6. outbound_send_modes
      db.prepare('INSERT INTO outbound_send_modes (owner, contact_ref, category, initiative, send_mode, unmodified_14d_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(OWNER, 'contact_alice', 'general', 'proactive', 'auto-silent', 12, now)

      // 7. ignore_rules
      db.prepare("INSERT INTO ignore_rules (owner, id, project, version, status, predicate, description, origin, activated_at, updated_at) VALUES (?, 'ir_1', 'projA', 1, 'active', ?, 'Ignore bot spam', 'item_1', ?, ?)")
        .run(OWNER, JSON.stringify({ all: [{ field: 'sender', op: 'eq', value: 'bot' }] }), now, now)

      // Apply 040
      migrate(db, MIGRATIONS)
      // Second backfill run must be 100% idempotent
      runSingleTrackConvergenceBackfill(db)

      const migRow = db.prepare("SELECT id FROM schema_migrations WHERE id = '040-single-track-convergence'").get() as { id?: string } | undefined
      assert.equal(migRow?.id, '040-single-track-convergence')

      const loops = new UnifiedLoopLedger(db).listUnifiedLoops(OWNER)
      const ids = new Set(loops.map(l => l.loopId))
      assert.ok(ids.has('v2_ob:ob_1'))
      // 064 replaced 040's one-time `pob:` copy with the live responsibility loop (read via its view, not generic lists)
      assert.equal(ids.has('pob:pob_1'), false)
      assert.equal((db.prepare("SELECT phase FROM responsibility_loops WHERE id = 'pob_1'").get() as { phase?: string } | undefined)?.phase, 'pending_me')
      assert.ok(ids.has('watch:w_1'))
      assert.ok(ids.has('fc:fc_open'))
      assert.ok(ids.has('da:da_1'))
      assert.equal(ids.has('fc:fc_dismissed'), false)

      const daLoop = loops.find(l => l.loopId === 'da:da_1')!
      assert.equal(daLoop.kind, 'deferred_card')
      assert.equal(daLoop.conversationKey, 'conv_1')
      assert.equal((daLoop.preDraft as { draftText?: string } | null)?.draftText, 'draft reply')

      const dials = db.prepare('SELECT scope_key, field, value_json FROM policy_dials WHERE owner = ?').all(OWNER) as Array<{ scope_key: string; field: string; value_json: string }>
      // 061 folds the backfilled send-mode rows into one autonomy level; unearned auto-silent lands on ask
      assert.equal(dials.some(d => d.field === 'send_mode_policy' || d.field === 'sendMode'), false)
      assert.ok(dials.some(d => d.scope_key === 'contact:contact_alice' && d.field === 'autonomyLevel' && d.value_json === '"ask"'))
      assert.ok(dials.some(d => d.scope_key === 'contact:contact_alice' && d.field === 'initiative' && d.value_json === '2'))
      assert.ok(dials.some(d => d.scope_key === 'ignore_rule:ir_1' && d.field === 'rule'))

      const mutes = db.prepare('SELECT target FROM quick_mutes WHERE owner = ? AND active = 1').all(OWNER) as Array<{ target: string }>
      assert.equal(mutes.length, 1)

      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'open_loops'").all().map(r => String(r.name))
      assert.ok(indexes.includes('idx_open_loops_sla'))
      assert.ok(indexes.includes('idx_open_loops_entity'))
      assert.ok(indexes.includes('idx_open_loops_stream'))
    } finally {
      db.close()
    }
  })

  it('surfaces VoicePackService, AmbientEngagement, and DeferredAgency on Desk, /api/open-loops, and UnifiedBriefingService with zero legacy writes', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm3-consumers-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')

    // 1. VoicePackService -> open_loops
    const voice = new VoicePackService({ store, getReadingModels: () => voiceStyleFixture(store, { directions: ['i_owe'] }), nowMs: () => nowMs })
    await voice.ingestTranscript({
      meetingId: 'mtg_1',
      owner: OWNER,
      title: 'Sync Architecture',
      selfSpeaker: OWNER,
      startedAtIso: '2026-12-08T09:00:00.000Z',
      segments: [{ speaker: OWNER, track: 'self', startMs: 1000, text: 'I will send the design doc by tomorrow afternoon.' }],
    })

    // 2. AmbientEngagement -> open_loops
    const judge = new AmbientEngagement(store.rawDb, {
      quiescenceMs: 0,
      requireSorEvidence: false,
      nowMs: () => nowMs,
      judge: () => ({ engage: true, triggerEventId: 'ev_amb_1', reason: 'Owner directly asked to review PR', replyText: 'Will check PR #42' }),
    })
    judge.setGroupPolicy(OWNER, 'chat:room_1', { groupPolicy: 'every_message', nowMs })
    judge.observeMessage({
      owner: OWNER,
      stream: 'chat:room_1',
      eventId: 'ev_amb_1',
      senderId: 'alice',
      text: 'Could you review PR #42 today?',
      nowMs: nowMs - 1000,
    })
    const ambRes = await judge.evaluateRoom(OWNER, 'chat:room_1', { nowMs, force: true })
    assert.equal(ambRes.engaged, true)

    // 3. DeferredAgencyCoordinator -> open_loops
    const da = new DeferredAgencyCoordinator(store)
    t.after(() => da.dispose())
    await da.process({
      owner: OWNER,
      conversationKey: 'conv_da_1',
      stream: 'chat:room_da',
      title: 'Reply to vendor proposal',
      initiativeLevel: 2,
      sourceRef: 'msg_vendor_1',
      preDraftText: 'Thanks, we will review by Friday.',
      nowMs,
    })

    // Verify zero writes to legacy tables
    const db = store.rawDb
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM obligations').get() as { c: number }).c, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM funnel_candidates').get() as { c: number }).c, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM deferred_agency_cards').get() as { c: number }).c, 0)

    // Verify /api/open-loops ledger projection
    const openLoops = store.openLoops.listOpenLoops(OWNER)
    assert.ok(openLoops.some(l => l.sourceRef === 'voice:mtg_1'))
    assert.ok(openLoops.some(l => l.kind === 'ambient_triage' && l.sourceRef === 'ev_amb_1'))
    assert.ok(openLoops.some(l => l.kind === 'deferred_card'))

    // Verify /api/desk projection (buildDeskView)
    const desk = buildDeskView(store, OWNER, {
      groups: { snoozed: [], pending_me: [], waiting_other: [], done_today: [], life: [] },
      ignored: [],
      funnel: makeTestFunnel(OWNER) as unknown as Parameters<typeof buildDeskView>[2]['funnel'],
    })
    assert.ok(desk.pending_me.length >= 3, `Expected >= 3 desk cards, got ${desk.pending_me.length}`)

    // Verify UnifiedBriefingService enrichment
    const briefings = new UnifiedBriefingService({ db })
    const { briefing } = briefings.emit({
      store,
      owner: OWNER,
      now: new Date(nowMs),
      funnel: makeTestFunnel(OWNER) as unknown as Parameters<UnifiedBriefingService['emit']>[0]['funnel'],
    })
    assert.ok(briefing.sections.pending_me.length >= 3)
  })

  it('RoutineScheduler.collectSlaCandidates scans open_loops.sla_due_at and configurable default 24h/48h SLAs', t => {
    const dir = mkdtempSync(join(tmpdir(), 'm3-sla-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const baseMs = Date.parse('2026-12-08T00:00:00.000Z')
    store.openLoops.upsertRecord({
      owner: OWNER,
      dedupeKey: 'sla_explicit',
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Explicit SLA loop',
      slaDueAt: baseMs + 3_600_000,
      openedAt: baseMs,
      nowMs: baseMs,
    })
    store.openLoops.upsertRecord({
      owner: OWNER,
      dedupeKey: 'sla_default_me',
      state: 'pending_me',
      direction: 'i_owe',
      title: 'Default pending_me loop',
      openedAt: baseMs,
      nowMs: baseMs,
    })
    store.openLoops.upsertRecord({
      owner: OWNER,
      dedupeKey: 'sla_default_other',
      state: 'waiting_other',
      direction: 'owed_to_me',
      title: 'Default waiting_other loop',
      openedAt: baseMs,
      nowMs: baseMs,
    })

    const scheduler = new RoutineScheduler(store.rawDb, { nowMs: () => baseMs })
    const items = scheduler.collectSlaCandidates(OWNER)
    assert.equal(items.find(i => i.title === 'Explicit SLA loop')?.dueAtMs, baseMs + 3_600_000)
    assert.equal(items.find(i => i.title === 'Default pending_me loop')?.dueAtMs, baseMs + 24 * 3_600_000)
    assert.equal(items.find(i => i.title === 'Default waiting_other loop')?.dueAtMs, baseMs + 48 * 3_600_000)

    // policy_dials override
    const gate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => baseMs })
    gate.setDial(OWNER, 'sla_defaults', 'pending_me_sla_ms', 12 * 3_600_000, baseMs)
    const updatedItems = scheduler.collectSlaCandidates(OWNER)
    assert.equal(updatedItems.find(i => i.title === 'Default pending_me loop')?.dueAtMs, baseMs + 12 * 3_600_000)
  })

  it('retires SSH-signed Git Markdown convention gating in decideWatch', () => {
    const startMs = Date.parse('2026-12-08T00:00:00.000Z')
    const watch: Watch = {
      id: 'w_no_claims',
      owner: OWNER,
      project: 'proj',
      entity: 'ent/1',
      subject: 'reply',
      goalRef: 'dm/1',
      predicate: { kind: 'elapsed', anchor: 'sentAt' },
      requires: {},
    }
    const obs: SourceSnapshot = {
      ref: 'obs/1',
      owner: OWNER,
      project: 'proj',
      entity: 'ent/1',
      observedAt: startMs,
      recordedAt: startMs,
      freshUntil: startMs + 100 * 3_600_000,
      checkedAt: startMs + 25 * 3_600_000,
      closed: false,
      measures: { sentAt: startMs },
    }

    // Before default 24h pending_me SLA -> wait
    const waitDecision = decideWatch(
      watch,
      {
        asOf: startMs + 5 * 3_600_000,
        claims: [],
        observation: { ...obs, checkedAt: startMs + 5 * 3_600_000 },
        openLoop: { state: 'pending_me', direction: 'i_owe' },
        policy: { version: 'p1', privateEnabled: true },
        retryAfterMs: 60_000,
      },
      { kind: 'change', ref: 'trig/1', at: startMs + 5 * 3_600_000 },
    )
    assert.equal(waitDecision.choice, 'wait')

    // Past default 24h SLA with empty claims -> remind_owner (no SSH-signed convention required)
    const remindDecision = decideWatch(
      watch,
      {
        asOf: startMs + 25 * 3_600_000,
        claims: [],
        observation: obs,
        openLoop: { state: 'pending_me', direction: 'i_owe' },
        policy: { version: 'p1', privateEnabled: true },
        retryAfterMs: 60_000,
      },
      { kind: 'due', ref: 'trig/2', at: startMs + 25 * 3_600_000 },
    )
    assert.equal(remindDecision.choice, 'remind_owner')
  })

  it('wires ProposalApplier disclosure_rule and dials into UnifiedPolicyGate', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm3-applier-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => dualBrain.close())
    const policyGate = new UnifiedPolicyGate(store.rawDb)
    const applier = new ProposalApplier({ store, dualBrain, policyGate })

    const nowMs = Date.parse('2026-12-08T10:00:00.000Z')
    const discRes = await applier.applyProposal({
      proposalId: 'prop_disc',
      owner: OWNER,
      kind: 'disclosure_rule',
      scopeKey: 'chat:ext',
      payload: { pattern: '/SECRET_\\d+/', label: 'secret_id', action: 'redact' },
      status: 'accepted',
      createdAt: nowMs,
      resolvedAt: nowMs,
    }, { nowMs })
    assert.equal(discRes.applied, true)
    const check = policyGate.checkDisclosureRules(OWNER, 'Token SECRET_123 leaked', ['chat:ext'])
    assert.equal(check.redacted, true)
    assert.equal(check.redactedText, 'Token [REDACTED:secret_id] leaked')

    policyGate.setDial(OWNER, 'contact:alice', 'autonomyLevel', 'silent_auto', nowMs)

    const demoteRes = await applier.applyProposal({
      proposalId: 'prop_demote',
      owner: OWNER,
      kind: 'initiative_demotion',
      scopeKey: 'contact:alice',
      payload: { contactRef: 'alice', category: 'general' },
      status: 'accepted',
      createdAt: nowMs + 1000,
      resolvedAt: nowMs + 1000,
    }, { nowMs: nowMs + 1000 })
    assert.equal(demoteRes.applied, true)
    const resolvedAfterDemote = policyGate.resolveDials(OWNER, ['contact:alice'])
    assert.equal(resolvedAfterDemote.initiative.value, 0)
    assert.equal(resolvedAfterDemote.autonomyLevel.value, 'ask')
  })

  it('DualBrainKB queues git/index work via BrainWriteQueue, meets <15ms main-thread write latency, and drains on flushBrainWrites()', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'm3-brain-queue-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const kb = new DualBrainKB({ baseDir: join(dir, 'brains'), store })
    t.after(() => kb.close())

    await kb.init()

    const latenciesMs: number[] = []
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now()
      const res = await kb.writePage({
        brain: 'work',
        slug: `projects/bench-${i}`,
        title: `Bench ${i}`,
        compiledTruth: `Compiled truth entry ${i}`,
        timelineEntry: `Timeline ${i}`,
        trustTag: 'owner_verified',
        sensitivity: 'normal',
        nowMs: 1_700_000_000_000 + i * 1000,
      })
      latenciesMs.push(performance.now() - t0)
      assert.ok(readFileSync(res.filePath, 'utf8').includes(`Compiled truth entry ${i}`))
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b)
    const medianMs = sorted[Math.floor(sorted.length / 2)]!
    assert.ok(medianMs < 15, `Expected median writePage main-thread latency < 15ms, got ${medianMs.toFixed(2)}ms`)

    await kb.flushBrainWrites('work')

    const workMemory = readFileSync(join(dir, 'brains', 'work-brain', 'MEMORY.md'), 'utf8')
    assert.ok(workMemory.includes('[[projects/bench-7]]'))

    const gitStatus = execFileSync('git', ['-C', join(dir, 'brains', 'work-brain'), 'status', '--porcelain'], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    }).trim()
    assert.equal(gitStatus, '')
  })

  it('backfills ISO-8601 dueAt timestamps in 040, reads obligations from open_loops without obligations table, and keeps 1000-loop readDesk < 15ms', t => {
    // 1. ISO-8601 dueAt backfill across obligations, personal_obligations, watches, and funnel_candidates
    const isoDb = new DatabaseSync(':memory:')
    t.after(() => isoDb.close())
    migrate(isoDb, MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 40))

    const baseMs = Date.parse('2026-12-08T08:00:00.000Z')
    const dueIsoOb = '2026-12-09T10:30:00.500Z'
    const dueIsoPob = '2026-12-10T11:00:00Z'
    const dueIsoWatch = '2026-12-11T12:15:30+08:00'
    const dueIsoCand = '2026-12-12T09:00:00.000Z'

    isoDb.prepare('INSERT INTO obligations (id, entity_key, state, data, source_updated_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('ob_iso', 'ent_iso', 'pending_me', JSON.stringify({ owner: OWNER, conclusion: 'ISO ob', dueAt: dueIsoOb }), new Date(baseMs).toISOString(), new Date(baseMs).toISOString())
    isoDb.prepare('INSERT INTO personal_source_reads (id, owner, project, capability, entity_key, occurred_at, recorded_at) VALUES (1, ?, ?, ?, ?, ?, ?)')
      .run(OWNER, 'projA', 'cap', 'ent_pob', new Date(baseMs).toISOString(), new Date(baseMs).toISOString())
    isoDb.prepare('INSERT INTO private_evidence (read_id, contract, grant_digest, fields) VALUES (1, ?, ?, ?)')
      .run('v1', 'gd', '{}')
    isoDb.prepare('INSERT INTO personal_obligations (id, owner, project, capability, entity, type, phase, revision, ticket, changed, read_id, data) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1, ?)')
      .run('pob_iso', OWNER, 'projA', 'cap', 'ent_pob', 'approval', 'pending_me', new Date(baseMs).toISOString(), JSON.stringify({ title: 'ISO pob', dueAt: dueIsoPob }))
    isoDb.prepare('INSERT INTO watches (id, owner, project, data, generation, changed_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run('w_iso', OWNER, 'projA', JSON.stringify({ subject: 'ISO watch', state: 'open', dueAt: dueIsoWatch }), baseMs)
    isoDb.prepare(`
      INSERT INTO funnel_candidates (id, owner, project, tier, source_kind, stream, anchor, entity_key, sender, template, title, quote, reason, confidence, urgency, due_at, state, evidence_json, occurred_at, updated_at)
      VALUES (?, ?, 'projA', 'L2', 'chat_low_conf', 's_iso', 'a_iso', 'e_iso', 'bob', NULL, 'ISO cand', 'q', 'r', 'medium', 'today', ?, 'open', '[]', ?, ?)
    `).run('fc_iso', OWNER, dueIsoCand, new Date(baseMs).toISOString(), baseMs)

    migrate(isoDb, MIGRATIONS)
    const isoLedger = new UnifiedLoopLedger(isoDb)
    assert.equal(isoLedger.getUnifiedLoop('v2_ob:ob_iso')?.dueAt, Date.parse(dueIsoOb))
    assert.equal(isoLedger.getUnifiedLoop('v2_ob:ob_iso')?.slaDueAt, Date.parse(dueIsoOb))
    assert.equal(isoLedger.getUnifiedLoop('v2_ob:ob_iso')?.openedAt, baseMs)
    assert.equal(isoLedger.getUnifiedLoop('resp:pob_iso')?.dueAt, Date.parse(dueIsoPob))
    assert.equal(isoLedger.getUnifiedLoop('watch:w_iso')?.dueAt, Date.parse(dueIsoWatch))
    assert.equal(isoLedger.getUnifiedLoop('fc:fc_iso')?.dueAt, Date.parse(dueIsoCand))
    assert.equal(isoLedger.getUnifiedLoop('fc:fc_iso')?.openedAt, baseMs)

    // 2. MessageArchive.obligations queries open_loops and works even when obligations table does not exist
    const dir = mkdtempSync(join(tmpdir(), 'm3-desk-perf-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const streamRef = 'ref:test/t1/conversation/c1' as const
    const eventRef = 'ref:test/t1/message/m1' as const
    store.saveObligation({
      id: 'ob_archive_1',
      direction: 'owe_other',
      category: 'general',
      conclusion: 'Reply to event',
      systemOfRecord: 'chat',
      entityKey: 'ent/arch/1',
      state: 'pending_me',
      pendingSince: new Date(baseMs).toISOString(),
      evidence: [{ kind: 'event', ref: eventRef }],
      streams: [streamRef],
      priority: 'P1',
      priorityReason: 'direct mention',
      history: [],
    }, new Date(baseMs).toISOString(), new Date(baseMs).toISOString())
    store.rawDb.exec('DROP TABLE obligations;')
    assert.deepEqual(store.archive.obligations(eventRef, streamRef, () => true), ['ob_archive_1'])

    // 3. readDesk on 1,200 open_loops rows (1,000 commitments + 200 candidates) with quick_mutes preloaded (< 15ms p95)
    store.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        store.openLoops.upsertRecord({
          owner: OWNER,
          stream: `stream_perf_${i % 50}`,
          dedupeKey: `perf_dk_${i}`,
          state: i % 5 === 0 ? 'waiting_other' : 'pending_me',
          direction: i % 5 === 0 ? 'waiting_on' : 'i_owe',
          title: `Perf Loop ${i}`,
          kind: 'commitment',
          nowMs: baseMs,
        })
      }
      for (let i = 0; i < 200; i += 1) {
        store.funnel.upsertCandidate({
          owner: OWNER,
          project: 'projA',
          tier: 'L2',
          sourceKind: 'chat_low_conf',
          stream: `cstream_perf_${i % 20}`,
          anchor: `canc_${i}`,
          entityKey: `cent_${i}`,
          sender: `csender_${i}`,
          template: null,
          title: `Perf Cand ${i}`,
          quote: 'pls check',
          reason: 'asked twice',
          confidence: 'medium',
          urgency: 'today',
          dueAt: null,
          evidence: [],
          occurredAt: new Date(baseMs).toISOString(),
          updatedAt: baseMs,
        })
      }
    })
    store.funnel.addMute(OWNER, 'stream', 'stream_perf_0', 'Mute stream 0', baseMs)

    const personalLedger = new PersonalLedger(store, new Capabilities([], new VirtualClock(baseMs), store, () => {}))
    for (let i = 0; i < 3; i += 1) personalLedger.readDesk(OWNER, new Date(baseMs))
    const durations: number[] = []
    let lastDesk = personalLedger.readDesk(OWNER, new Date(baseMs))
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      lastDesk = personalLedger.readDesk(OWNER, new Date(baseMs))
      durations.push(performance.now() - t0)
    }
    durations.sort((a, b) => a - b)
    const p95 = durations[Math.floor(durations.length * 0.95)]!
    assert.ok(p95 < 15, `Expected readDesk p95 < 15ms on 1000 loops, got ${p95.toFixed(2)}ms`)
    assert.equal(lastDesk.pending_me.some(c => c.stream === 'stream_perf_0'), false)
    assert.equal(lastDesk.waiting_other.some(c => c.stream === 'stream_perf_0'), false)
  })
})
