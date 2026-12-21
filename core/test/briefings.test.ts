import { it } from 'node:test'
import assert from 'node:assert/strict'
import { briefingSlots,briefingConfig } from '../notifications/briefing-time.ts'
import type { SavedDecision } from '../watch/repository.ts'
import { DatabaseSync } from 'node:sqlite'
import {
  BriefingStore,
  briefingMigration,
  buildUnifiedBriefing,
  changeGroup,
  detectBriefingScenarioTrigger,
  formatBriefingSseFrame,
  UnifiedBriefingService,
  type UnifiedBriefingSseEvent,
} from '../notifications/briefings.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import { VirtualClock } from '../clock.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFunnelView } from '../derive/funnel.ts'
import { formatRef, type Obligation } from '../domain.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AttentionEngine } from '../proactivity/attention.ts'
import { Store } from '../storage/store.ts'

it('schedules private local slots once through DST overlap and skips nonexistent wall minutes',()=>{
  const zone='America/New_York', ms=Date.parse
  const slots=(iso:string,times:string[],timeZone=zone)=>briefingSlots(ms(iso),{timeZone,times})
  const spring=slots('2024-03-10T07:00Z',['02:30'])
  assert.deepEqual(spring,{latest:ms('2024-03-09T07:30Z'),next:ms('2024-03-11T06:30Z')})
  const fold=slots('2024-11-03T06:00Z',['01:30'])
  assert.deepEqual(fold,{latest:ms('2024-11-03T05:30Z'),next:ms('2024-11-04T06:30Z')})
  assert.deepEqual(slots('2031-03-01T01:30Z',['09:30','14:00'],'Asia/Taipei'),{latest:ms('2031-03-01T01:30Z'),next:ms('2031-03-01T06:00Z')})
  assert.deepEqual(slots('2011-12-30T09:59Z',['09:00'],'Pacific/Apia'),
    {latest:ms('2011-12-29T19:00Z'),next:ms('2011-12-30T19:00Z')})
  assert.ok(!briefingConfig.safeParse({times:['09:30','09:30']}).success)
  assert.ok(!briefingConfig.safeParse({timeZone:'Mars/South'}).success)
})
it('classifies priority increases, role transitions and done only once',()=>{
  const pending={state:'pending_me',priority:'P2'} as const
  assert.equal(changeGroup(undefined,pending),'added')
  assert.equal(changeGroup({...pending,state:'waiting_other'},pending),'escalated')
  assert.equal(changeGroup({...pending,priority:'P3'},pending),'escalated')
  assert.equal(changeGroup({...pending,priority:'P0'},pending),undefined)
  assert.equal(changeGroup(pending,{...pending,state:'done'}),'completed')
  assert.equal(changeGroup({...pending,state:'done'},{...pending,state:'done'}),undefined)
  assert.equal(changeGroup(pending,{...pending,state:'snoozed'}),undefined)
})
it('atomically checkpoints empty windows and renders current evidence only for the recorded revision',async()=>{
  const db=new DatabaseSync(':memory:')
  try{
    db.exec(briefingMigration.sql)
    const s=new BriefingStore(db),clock=new VirtualClock(500),iso=(at:number)=>new Date(at).toISOString()
    let row={id:'o1',owner:'a',state:'pending_me',priority:'P2',conclusion:'private example',history:[{occurredAt:iso(101)}]} as NonNullable<Awaited<ReturnType<PersonalLedger['read']>>['detail']>
    let visible=true
    const ledger={read:async()=>({groups:{pending_me:visible?[row]:[]}})} as unknown as PersonalLedger
    const page=()=>s.recent('a',ledger,clock,async()=>undefined)
    assert.equal(s.open('a',100),100)
    assert.throws(()=>s.commit('a',199,100,175,[row],[],'UTC'),/window/)
    assert.throws(()=>s.commit('a',199,100,200,[{...row,owner:'b'}],[],'UTC'),/owner mismatch/)
    s.commit('a',199,100,200,[row],[],'UTC')
    s.commit('a',199,100,200,[row],[],'UTC')
    s.commit('a',299,200,300,[row],[],'UTC')
    assert.equal(s.open('a',350),300)
    assert.deepEqual((await page()).map(x=>x.items.map(i=>i.group)),[['added']])
    assert.ok(!String(db.prepare('SELECT items FROM briefing_runs').get()!.items).includes('private example'))
    assert.deepEqual(await s.recent('b',ledger,clock,async()=>undefined),[])
    visible=false;assert.deepEqual(await page(),[])
    visible=true;row={...row,priority:'P0'}
    assert.deepEqual(await page(),[])
    s.commit('a',399,300,400,[row],[],'UTC')
    assert.deepEqual((await page()).map(x=>x.items.map(i=>i.group)),[['escalated']])
  }finally{db.close()}
})

it('checks watch generation at commit and deduplicates the same occurrence across equivalent knowledge revisions',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec(briefingMigration.sql)
    const store=new BriefingStore(db)
    store.open('self',100)
    const decision={id:1,watchId:'w',owner:'self',asOf:110,knowledgeRefs:['claim@1']} as SavedDecision
    store.commit('self',150,100,150,[],[{decision,valid:()=>false}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,0)
    store.commit('self',200,150,200,[],[{decision,valid:()=>true}],'UTC',false)
    assert.equal(store.open('self',250),150)
    store.commit('self',200,150,200,[],[{decision,valid:()=>true}],'UTC')
    assert.equal(store.open('self',250),200)
    const revised={...decision,id:2,knowledgeRefs:['claim@2']}
    store.commit('self',300,200,300,[],[{decision:revised,valid:()=>true}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,1)
    store.commit('self',400,300,400,[],[{decision:{...revised,id:3,reminderCycle:'new-snooze'},valid:()=>true}],'UTC')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM briefing_runs').get()!.n,2)
  } finally { db.close() }
})

it('builds versioned UnifiedBriefing covering all Plane B/C/Harness/Gap sections, scenario triggers, and SSE emission', t => {
  const dir = mkdtempSync(join(tmpdir(), 'unified-briefing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())

  const db = (store as unknown as { db: DatabaseSync }).db
  const owner = 'alice'
  const dm = formatRef({ platform: 'feishu', tenant: 'demo', kind: 'conversation', nativeId: 'dm_1' })
  const msg = (id: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind: 'message', nativeId: id })
  const nowMs = Date.parse('2026-12-07T01:30:00.000Z') // 09:30 Asia/Shanghai
  const now = new Date(nowMs)

  // Seed kb_dream_runs
  store.knowledgeJournal.insertDreamRun({
    dreamId: 'dream_1',
    owner,
    triggerKind: 'nightly',
    branchName: 'dream/nightly-1',
    baseSha: 'abc1234',
    headSha: 'def5678',
    worktreePath: '/tmp/wt-dream-1',
    status: 'committed',
    pagesUpdated: 2,
    diffSummary: 'Updated release playbook and team DRI notes',
    filesChanged: ['release.md', 'team.md'],
    createdAt: nowMs - 3_600_000,
  })

  // Seed a review_learnings row from before assistant notes (no writer files new ones) + UnifiedPolicyGate learning_proposals
  store.rawDb.prepare("INSERT INTO review_learnings(id, owner, section, project, key, proposed_value, reason, source_ref, origin, status, created_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,NULL)")
    .run('lrn_brief_1', owner, 'fact', 'global', 'deploy_day', '每周四上线', '群消息多次提及', msg('m_learn'), 'im_inferred', nowMs - 1_800_000)
  const gate = new UnifiedPolicyGate(db, { nowMs: () => nowMs })
  for (let i = 0; i < 10; i += 1) {
    gate.recordLearningSignal({
      owner,
      kind: 'draft_approved_unmodified',
      scopeKey: dm,
      nowMs: nowMs - (10 - i) * 60_000,
    })
  }
  db.prepare("INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at) VALUES ('prop_brief_1', ?, 'initiative_demotion', ?, '{}', 'open', ?, NULL)").run(owner, dm, nowMs)

  // Seed harness_runs
  store.harness.createRun({
    runId: 'run_brief_1',
    owner,
    title: 'Investigate API Latency',
    originStream: dm,
  })

  // Seed gap + dead letter + coalesced attention entry
  store.gap('larkx', dm, { from: '2026-12-06T00:00:00.000Z', to: '2026-12-06T01:00:00.000Z', reason: 'timeout' }, now.toISOString())
  store.funnel.recordBatchFailure('scope_1', 'v1', [msg('e1')], 'parse_error', nowMs, 1)
  const attention = new AttentionEngine(db, { timeZone: 'Asia/Shanghai', nowMs: () => nowMs })
  attention.recordCoalescedDigest(owner, {
    scopeKey: dm,
    channel: 'digest',
    score: 6,
    title: '冷却期合并提醒：周报确认',
    ref: msg('m_coal'),
    reasons: ['冷却期内合并至摘要'],
    nowMs,
  })

  const obPending: Obligation & { project: string } = {
    id: 'ob_p1',
    direction: 'owe_other',
    category: 'request',
    conclusion: '确认上线窗口',
    systemOfRecord: 'chat',
    entityKey: 'ent_p1',
    pendingSince: '2026-12-07T00:30:00.000Z',
    evidence: [{ kind: 'event', ref: msg('1') }],
    streams: [dm],
    priority: 'P1',
    priorityReason: '临近上线',
    state: 'pending_me',
    history: [{ state: 'pending_me', occurredAt: '2026-12-07T00:30:00.000Z', reason: '收到请求', evidence: [{ kind: 'event', ref: msg('1') }] }],
    project: 'Core',
  }
  const obWaiting: Obligation & { project: string } = {
    id: 'ob_w1',
    direction: 'owed_by_other',
    category: 'waiting',
    conclusion: '等小明补测试报告',
    systemOfRecord: 'chat',
    entityKey: 'ent_w1',
    pendingSince: '2026-12-07T00:45:00.000Z',
    evidence: [{ kind: 'event', ref: msg('2') }],
    streams: [dm],
    priority: 'P2',
    priorityReason: '等待',
    state: 'waiting_other',
    history: [{ state: 'waiting_other', occurredAt: '2026-12-07T00:45:00.000Z', reason: '等待', evidence: [{ kind: 'event', ref: msg('2') }] }],
    project: 'Core',
  }
  const obDone: Obligation & { project: string } = {
    id: 'ob_d1',
    direction: 'owe_other',
    category: 'approval',
    conclusion: '审批权限申请',
    systemOfRecord: 'bpm',
    entityKey: 'ent_d1',
    pendingSince: '2026-12-06T08:00:00.000Z',
    evidence: [{ kind: 'manual', ref: 'ok' }],
    streams: [dm],
    priority: 'P2',
    priorityReason: '已完成',
    state: 'done',
    resolution: { kind: 'manual', ref: 'ok' },
    history: [{ state: 'done', occurredAt: '2026-12-07T01:00:00.000Z', reason: '已审批', evidence: [{ kind: 'manual', ref: 'ok' }] }],
    project: 'Core',
  }
  const candBrief = store.funnel.upsertCandidate({
    owner,
    project: 'Core',
    tier: 'L3',
    sourceKind: 'broadcast',
    stream: dm,
    anchor: null,
    entityKey: null,
    sender: null,
    template: null,
    title: '@所有人 填写年度反馈',
    quote: '',
    reason: '群广播待核',
    confidence: 'medium',
    urgency: 'soon',
    dueAt: null,
    evidence: [],
    occurredAt: '2026-12-07T01:00:00.000Z',
    updatedAt: nowMs,
  })
  const funnel = buildFunnelView([obPending, obWaiting, obDone], [candBrief], nowMs, 2)

  // Scenario trigger detection
  assert.equal(
    detectBriefingScenarioTrigger({ nowMs, timeZone: 'Asia/Shanghai', lastOpenAtMs: nowMs - 86_400_000 }),
    'morning_first_open',
  )
  assert.equal(
    detectBriefingScenarioTrigger({
      nowMs: Date.parse('2026-12-07T06:00:00.000Z'), // 14:00 +08:00
      timeZone: 'Asia/Shanghai',
      lastOpenAtMs: nowMs,
      lastActivityAtMs: Date.parse('2026-12-07T05:25:00.000Z'), // 35m idle
    }),
    'return_after_30m',
  )
  assert.equal(
    detectBriefingScenarioTrigger({
      nowMs,
      timeZone: 'Asia/Shanghai',
      recentMeetingEndedAtMs: nowMs - 5 * 60_000,
    }),
    'post_meeting',
  )

  const sseEvents: UnifiedBriefingSseEvent[] = []
  const notifiedIds: string[] = []
  const service = new UnifiedBriefingService({
    onNotify: (b) => notifiedIds.push(b.briefingId),
  })
  const unsub = service.subscribe((ev) => sseEvents.push(ev))

  const firstEmit = service.emit({
    store,
    owner,
    now,
    funnel,
    trigger: 'morning_first_open',
    timeZone: 'Asia/Shanghai',
    attentionEngine: attention,
  })
  assert.equal(firstEmit.emitted, true)
  assert.equal(firstEmit.briefing.version, '3.0')
  assert.equal(firstEmit.briefing.sequence, 1)
  assert.equal(firstEmit.briefing.trigger, 'morning_first_open')
  assert.equal(firstEmit.briefing.counts.pending_me, 1)
  assert.equal(firstEmit.briefing.counts.waiting_other, 1)
  assert.equal(firstEmit.briefing.counts.completed, 1)
  assert.equal(firstEmit.briefing.counts.funnel_brief, 1)
  assert.equal(firstEmit.briefing.counts.coalesced_attention, 1)
  assert.equal(firstEmit.briefing.counts.kb_dream_runs, 1)
  assert.equal(firstEmit.briefing.sections.kb_dream_runs[0]?.diffRef, '/api/kb/dream/dream_1/diff')
  assert.equal(firstEmit.briefing.sections.kb_dream_runs[0]?.revertRef, '/api/kb/dream/dream_1/revert')
  assert.equal(firstEmit.briefing.counts.learning_proposals, 1)
  assert.deepEqual(firstEmit.briefing.sections.learning_proposals.map(row => row.proposalId), ['prop_brief_1'])
  assert.equal(Object.hasOwn(firstEmit.briefing.counts, 'pending_learnings'), false)
  assert.equal(firstEmit.briefing.counts.harness_runs, 1)
  assert.equal(firstEmit.briefing.counts.open_gaps, 1)
  assert.equal(firstEmit.briefing.counts.dead_letter_batches, 1)
  assert.equal(firstEmit.briefing.counts.sensitivity_blocked, 2)
  assert.equal(sseEvents.length, 1)
  assert.equal(notifiedIds.length, 1)

  const frame = formatBriefingSseFrame(sseEvents[0]!)
  assert.match(frame, /^id: ubr_/m)
  assert.match(frame, /^event: briefing\.updated/m)
  assert.match(frame, /"version":"3\.0"/)

  // Identical state does not re-emit unless content changes or forceEmit
  const dupEmit = service.emit({
    store,
    owner,
    now,
    funnel,
    trigger: 'morning_first_open',
    timeZone: 'Asia/Shanghai',
    attentionEngine: attention,
  })
  assert.equal(dupEmit.emitted, false)
  assert.equal(sseEvents.length, 1)

  // Post-meeting scenario trigger produces a new emission
  const postMeeting = buildUnifiedBriefing({
    store,
    owner,
    now,
    funnel,
    trigger: 'post_meeting',
    timeZone: 'Asia/Shanghai',
    attentionEngine: attention,
  })
  assert.equal(postMeeting.trigger, 'post_meeting')
  unsub()
})
