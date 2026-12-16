import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from '../clock.ts'
import type { GradedFunnelView } from '../derive/funnel.ts'
import type { Obligation } from '../domain.ts'
import type { PersonalLedger } from '../personal-ledger.ts'
import {
  AttentionEngine,
  formatAttentionDay,
  type CoalescedDigestSummary,
} from '../proactivity/attention.ts'
import {
  buildGradedDigest,
  inferDigestSlot,
  type DigestSlot,
} from '../proactivity/engine.ts'
import type { Store } from '../storage/store.ts'
import type { SavedDecision } from '../watch/repository.ts'
import { briefingSlots, type BriefingSchedule } from './briefing-time.ts'

export const briefingMigration = {
  id: '023-private-briefings',
  dependsOn: ['009-watch'],
  sql: `
  CREATE TABLE briefing_cursors(owner TEXT PRIMARY KEY,cut INTEGER NOT NULL,initialized INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE briefing_baselines(owner TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,priority TEXT NOT NULL,PRIMARY KEY(owner,id));
  CREATE TABLE briefing_runs(owner TEXT PRIMARY KEY,slot INTEGER NOT NULL,since INTEGER NOT NULL,cut INTEGER NOT NULL,zone TEXT NOT NULL,items TEXT NOT NULL);
  CREATE TABLE briefing_watches(owner TEXT NOT NULL,occurrence TEXT NOT NULL,PRIMARY KEY(owner,occurrence));`,
}

// Keep exact original DDL for briefing_runs (`PRIMARY KEY(owner, slot)`)!
briefingMigration.sql = `
  CREATE TABLE briefing_cursors(owner TEXT PRIMARY KEY,cut INTEGER NOT NULL,initialized INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE briefing_baselines(owner TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,priority TEXT NOT NULL,PRIMARY KEY(owner,id));
  CREATE TABLE briefing_runs(owner TEXT NOT NULL,slot INTEGER NOT NULL,since INTEGER NOT NULL,cut INTEGER NOT NULL,zone TEXT NOT NULL,items TEXT NOT NULL,
    PRIMARY KEY(owner,slot));
  CREATE TABLE briefing_watches(owner TEXT NOT NULL,occurrence TEXT NOT NULL,PRIMARY KEY(owner,occurrence));`

type Group = 'added' | 'escalated' | 'completed'
type LedgerRef = { group: Group; id: string; revision: string }
type FocusRef = { group: 'watch'; id: number }
type Entry = LedgerRef | FocusRef
type Item = NonNullable<Awaited<ReturnType<PersonalLedger['read']>>['detail']>
type Checked = { decision: SavedDecision; valid: () => boolean }
type Check = (id: number) => Promise<Checked | undefined>
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const revision = (row: Item) => hash([row.id, row.state, row.priority, row.history, row.conclusion])
const occurrence = (decision: SavedDecision) => hash([decision.watchId, decision.reminderCycle ?? ''])
const priorityRank: Record<Obligation['priority'], number> = { P0: 0, P1: 1, P2: 2, P3: 3 }
const compareID = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const changedAt = (row: Item) => Date.parse(row.history.at(-1)?.occurredAt ?? '')
type Baseline = { state: string; priority: Obligation['priority'] }

export function changeGroup(
  before: Baseline | undefined,
  row: Pick<Obligation, 'state' | 'priority'>,
): Group | undefined {
  if (row.state === 'done') return before?.state === 'done' ? undefined : 'completed'
  if (row.state !== 'pending_me' && row.state !== 'waiting_other') return
  if (!before || before.state === 'done') return 'added'
  if (
    priorityRank[row.priority] < priorityRank[before.priority] ||
    (before.state === 'waiting_other' && row.state === 'pending_me')
  ) {
    return 'escalated'
  }
}

export class BriefingStore {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }
  get rawDb(): DatabaseSync {
    return this.db
  }
  open(owner: string, now: number) {
    this.db.prepare('INSERT OR IGNORE INTO briefing_cursors(owner,cut) VALUES (?,?)').run(owner, now)
    return Number(this.db.prepare('SELECT cut FROM briefing_cursors WHERE owner=?').get(owner)!.cut)
  }
  pending(owner: string) {
    return this.db
      .prepare(
        `SELECT d.id FROM watches w JOIN decisions d ON d.watch_id=w.id AND d.generation=w.generation
      WHERE w.owner=? AND d.id=(SELECT MAX(x.id) FROM decisions x WHERE x.watch_id=w.id)
      AND json_extract(d.data,'$.choice')='digest' ORDER BY d.id`,
      )
      .all(owner)
      .map((row) => Number(row.id))
  }
  commit(
    owner: string,
    slot: number,
    since: number,
    cut: number,
    rows: Item[],
    checks: Checked[],
    zone: string,
    complete = true,
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const cursor = this.db.prepare('SELECT cut,initialized FROM briefing_cursors WHERE owner=?').get(owner)!
      if (![slot, since, cut].every(Number.isSafeInteger) || cut < slot) throw Error('Invalid briefing window')
      if (Number(cursor.cut) === since && slot > since) {
        const refs: Entry[] = []
        const find = this.db.prepare('SELECT state,priority FROM briefing_baselines WHERE owner=? AND id=?')
        const save = this.db.prepare(
          'INSERT INTO briefing_baselines VALUES (?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET state=excluded.state,priority=excluded.priority',
        )
        const ordered = complete
          ? rows.toSorted(
              (a, b) =>
                priorityRank[a.priority] - priorityRank[b.priority] ||
                changedAt(b) - changedAt(a) ||
                compareID(a.id, b.id),
            )
          : []
        for (const row of ordered) {
          if (row.owner !== owner) throw Error('Briefing owner mismatch')
          const changed = changedAt(row)
          if (!Number.isFinite(changed) || changed > cut) continue
          const before = find.get(owner, row.id) as Baseline | undefined
          const group = changeGroup(before, row)
          if (group && (cursor.initialized || changed >= since)) {
            refs.push({ group, id: row.id, revision: revision(row) })
          }
          save.run(owner, row.id, row.state, row.priority)
        }
        for (const check of checks) {
          if (check.decision.owner !== owner || check.decision.asOf > cut || !check.valid()) continue
          if (
            this.db
              .prepare('INSERT OR IGNORE INTO briefing_watches VALUES (?,?)')
              .run(owner, occurrence(check.decision)).changes
          ) {
            refs.push({ group: 'watch', id: check.decision.id })
          }
        }
        if (refs.length) {
          const previous = this.db
            .prepare('SELECT items FROM briefing_runs WHERE owner=? AND slot=?')
            .get(owner, slot)
          const combined = previous ? [...(JSON.parse(String(previous.items)) as Entry[]), ...refs] : refs
          this.db
            .prepare(
              `INSERT INTO briefing_runs VALUES (?,?,?,?,?,?) ON CONFLICT(owner,slot)
            DO UPDATE SET items=excluded.items,cut=excluded.cut`,
            )
            .run(owner, slot, since, cut, zone, JSON.stringify(combined))
        }
        if (complete) this.db.prepare('UPDATE briefing_cursors SET cut=?,initialized=1 WHERE owner=?').run(cut, owner)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async recent(owner: string, ledger: PersonalLedger, clock: Clock, check: Check) {
    const runs = this.db
      .prepare('SELECT slot,since,cut,zone,items FROM briefing_runs WHERE owner=? ORDER BY slot DESC LIMIT 12')
      .all(owner)
    if (!runs.length) return []
    const oldest = Number(runs.at(-1)!.since)
    const windowsWithRefs = runs.map((run) => ({
      timeZone: String(run.zone),
      slot: Number(run.slot),
      since: Number(run.since),
      cut: Number(run.cut),
      refs: JSON.parse(String(run.items)) as Entry[],
    }))
    const hasItems = windowsWithRefs.some((run) => run.refs.some((ref) => ref.group !== 'watch'))
    const view = hasItems ? await ledger.read(owner, clock.now(), undefined, oldest) : undefined
    const current = new Map(view ? Object.values(view.groups).flat().map((row) => [row.id, row] as const) : [])
    const windows = []
    for (const { refs, ...window } of windowsWithRefs) {
      const items: { group: Group; item: Item }[] = []
      const watches: Checked[] = []
      for (const ref of refs) {
        if (ref.group === 'watch') {
          const visible = await check(ref.id)
          if (visible) watches.push(visible)
        } else {
          const row = current.get(ref.id)
          if (row?.owner === owner && revision(row) === ref.revision) items.push({ group: ref.group, item: row })
        }
      }
      windows.push({ ...window, items, watches })
    }
    return windows
      .map((w) => ({ ...w, watches: w.watches.filter((check) => check.valid()).map((c) => c.decision) }))
      .filter((w) => w.items.length || w.watches.length)
  }
}

export function scheduleBriefings(
  owner: string,
  clock: Clock,
  settings: BriefingSchedule,
  store: BriefingStore,
  ledger: PersonalLedger,
  check: Check,
  drain: () => Promise<void>,
  onError?: (error: unknown) => void,
) {
  let stopped = false
  let cancel: (() => void) | undefined
  let active: Promise<void> | undefined
  const now = () => clock.now().getTime()
  let since = store.open(owner, now())
  function arm(at: number) {
    if (!stopped) {
      cancel = clock.schedule(Math.min(2_147_483_647, Math.max(0, at - now())), () => {
        active = tick()
        return active
      })
    }
  }
  async function tick() {
    let retry = false
    try {
      const slots = briefingSlots(now(), settings)
      if (slots.latest > since) {
        await drain()
        const scanAt = clock.now()
        const { groups, verificationIncomplete } = await ledger.read(owner, scanAt, undefined, since)
        retry = verificationIncomplete
        const checks: Checked[] = []
        for (const id of store.pending(owner)) {
          const valid = await check(id)
          if (valid) checks.push(valid)
        }
        if (stopped) return
        store.commit(
          owner,
          slots.latest,
          since,
          scanAt.getTime(),
          Object.values(groups).flat(),
          checks,
          settings.timeZone,
          !verificationIncomplete,
        )
        since = store.open(owner, now())
      }
    } catch (error) {
      retry = true
      onError?.(error)
    } finally {
      if (!stopped) arm(retry ? now() + 900_000 : briefingSlots(Math.max(now(), since), settings).next)
    }
  }
  return {
    start() {
      active = tick()
      return active
    },
    async stop() {
      stopped = true
      cancel?.()
      await active
    },
  }
}

// =============================================================================
// UnifiedBriefing Pipeline (v3): Merges BriefingStore + GradedDigest + Dream +
// LearningProposals + HarnessRuns + DataGaps + Scenario Triggers + SSE Emission
// =============================================================================

export type BriefingScenarioTrigger =
  | 'morning_first_open'
  | 'return_after_30m'
  | 'post_meeting'

export type BriefingTriggerKind =
  | 'scheduled_morning'
  | 'scheduled_noon'
  | 'scheduled_evening'
  | BriefingScenarioTrigger
  | 'manual'

export interface UnifiedBriefingItem {
  id: string
  title: string
  project: string
  category: string
  priority?: string
  disposition: 'interrupt' | 'ledger' | 'brief'
  dueAt: string | null
  reason?: string
  changeKind?: 'added' | 'escalated' | 'completed'
}

export interface UnifiedBriefingDreamRun {
  dreamId: string
  triggerKind: string
  status: string
  branchName: string
  baseSha: string
  headSha: string | null
  pagesUpdated: number
  diffSummary: string
  diffRef: string
  revertRef: string
  createdAt: number
}

export interface UnifiedBriefingLearningProposal {
  proposalId: string
  source: 'learning_proposals' | 'review_learnings'
  kind: string
  scopeKey: string
  status: string
  summary: string
  payload: Record<string, unknown>
  createdAt: number
}

export interface UnifiedBriefingHarnessRun {
  runId: string
  title: string
  state: string
  originStream: string | null
  updatedAt: number
}

export interface UnifiedBriefingDataGaps {
  openGaps: Array<{
    connector: string
    stream?: string
    from: string
    to: string
    reason: string
  }>
  deadLetterBatches: Array<{
    id: number
    scope: string
    attempts: number
    lastError: string
    updatedAt: number
  }>
  sensitivityBlocked: number
}

export interface UnifiedBriefingMorningNote {
  dreamId: string | null
  triggerKind: string | null
  status: string | null
  pagesUpdated: number
  diffSummary: string
  diffRef: string | null
  revertRef: string | null
  keepAction: string | null
  undoAction: string | null
  pendingProposals: number
}

export interface UnifiedBriefingPlanes {
  inbox: UnifiedBriefingItem[]
  brief: UnifiedBriefingItem[]
  suppressedCount: number
  suppressed: Array<{
    id: string
    title: string
    project: string
    reason: string
  }>
}

export interface UnifiedBriefing {
  version: '3.0'
  briefingId: string
  sequence: number
  contentHash: string
  owner: string
  trigger: BriefingTriggerKind
  slot: DigestSlot
  generatedAt: string
  timeZone: string
  sections: {
    pending_me: UnifiedBriefingItem[]
    waiting_other: UnifiedBriefingItem[]
    completed: UnifiedBriefingItem[]
    funnel_brief: UnifiedBriefingItem[]
    coalesced_attention: CoalescedDigestSummary
    kb_dream_runs: UnifiedBriefingDreamRun[]
    learning_proposals: UnifiedBriefingLearningProposal[]
    harness_runs: UnifiedBriefingHarnessRun[]
    data_gaps: UnifiedBriefingDataGaps
  }
  planes?: UnifiedBriefingPlanes
  morningNote?: UnifiedBriefingMorningNote | null
  summaryLine?: string | null
  counts: {
    pending_me: number
    waiting_other: number
    completed: number
    funnel_brief: number
    coalesced_attention: number
    kb_dream_runs: number
    learning_proposals: number
    harness_runs: number
    open_gaps: number
    dead_letter_batches: number
    sensitivity_blocked: number
  }
  text: string
}

export interface UnifiedBriefingSseEvent {
  event: 'briefing.updated'
  id: string
  retry: number
  data: UnifiedBriefing
}

export function formatBriefingSseFrame(ev: UnifiedBriefingSseEvent): string {
  return `id: ${ev.id}\nevent: ${ev.event}\nretry: ${ev.retry}\ndata: ${JSON.stringify(ev.data)}\n\n`
}

export function detectBriefingScenarioTrigger(input: {
  nowMs: number
  timeZone?: string
  lastOpenAtMs?: number | null
  lastActivityAtMs?: number | null
  recentMeetingEndedAtMs?: number | null
}): BriefingScenarioTrigger | null {
  const tz = input.timeZone ?? 'Asia/Shanghai'
  if (
    input.recentMeetingEndedAtMs != null &&
    input.nowMs >= input.recentMeetingEndedAtMs &&
    input.nowMs - input.recentMeetingEndedAtMs <= 30 * 60_000
  ) {
    return 'post_meeting'
  }
  if (
    input.lastActivityAtMs != null &&
    input.nowMs - input.lastActivityAtMs >= 30 * 60_000
  ) {
    const slot = inferDigestSlot(input.nowMs, tz)
    if (
      slot === 'morning' &&
      (input.lastOpenAtMs == null ||
        formatAttentionDay(input.lastOpenAtMs, tz) !== formatAttentionDay(input.nowMs, tz))
    ) {
      return 'morning_first_open'
    }
    return 'return_after_30m'
  }
  const slot = inferDigestSlot(input.nowMs, tz)
  if (
    slot === 'morning' &&
    (input.lastOpenAtMs == null ||
      formatAttentionDay(input.lastOpenAtMs, tz) !== formatAttentionDay(input.nowMs, tz))
  ) {
    return 'morning_first_open'
  }
  return null
}

function scrubBriefingText(text: string): string {
  return text
    .replace(/（默认归入\s*L[0-3]\s*待核）/gu, '（简报待核）')
    .replace(/\b[LT][0-3]\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function slotToScheduledTrigger(slot: DigestSlot): BriefingTriggerKind {
  switch (slot) {
    case 'morning':
      return 'scheduled_morning'
    case 'noon':
      return 'scheduled_noon'
    case 'evening':
      return 'scheduled_evening'
  }
}

export interface BuildUnifiedBriefingInput<T extends Obligation & { project?: string }> {
  store: Store
  owner: string
  now?: Date
  funnel: GradedFunnelView<T>
  slot?: DigestSlot
  trigger?: BriefingTriggerKind
  timeZone?: string
  attentionEngine?: AttentionEngine
  ledgerAdditions?: {
    pending_me?: UnifiedBriefingItem[]
    waiting_other?: UnifiedBriefingItem[]
    completed?: UnifiedBriefingItem[]
  }
  sequence?: number
}

export function buildUnifiedBriefing<T extends Obligation & { project?: string }>(
  input: BuildUnifiedBriefingInput<T>,
): UnifiedBriefing {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const timeZone = input.timeZone ?? 'Asia/Shanghai'
  const slot = input.slot ?? inferDigestSlot(nowMs, timeZone)
  const trigger = input.trigger ?? slotToScheduledTrigger(slot)

  const graded = buildGradedDigest(input.store, input.owner, now, input.funnel, { slot, timeZone })
  const db = (input.store as unknown as { db?: DatabaseSync }).db
  const hasTable = (name: string) =>
    Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))

  const pendingMeMap = new Map<string, UnifiedBriefingItem>()
  for (const i of graded.sections.interrupt) {
    pendingMeMap.set(i.id, {
      id: i.id,
      title: i.title,
      project: i.project,
      category: i.category,
      disposition: 'interrupt',
      dueAt: i.dueAt,
      reason: i.reason,
    })
  }
  for (const i of graded.sections.ledger.pending_me) {
    if (!pendingMeMap.has(i.id)) {
      pendingMeMap.set(i.id, {
        id: i.id,
        title: i.title,
        project: i.project,
        category: i.category,
        disposition: 'ledger',
        dueAt: i.dueAt,
      })
    }
  }
  for (const extra of input.ledgerAdditions?.pending_me ?? []) {
    if (!pendingMeMap.has(extra.id)) pendingMeMap.set(extra.id, extra)
  }
  const pending_me = [...pendingMeMap.values()]

  const waitingMap = new Map<string, UnifiedBriefingItem>()
  for (const i of graded.sections.ledger.waiting_other) {
    waitingMap.set(i.id, {
      id: i.id,
      title: i.title,
      project: i.project,
      category: i.category,
      disposition: 'ledger',
      dueAt: i.dueAt,
    })
  }
  for (const extra of input.ledgerAdditions?.waiting_other ?? []) {
    if (!waitingMap.has(extra.id)) waitingMap.set(extra.id, extra)
  }
  const waiting_other = [...waitingMap.values()]

  const completedMap = new Map<string, UnifiedBriefingItem>()
  for (const doneItem of input.funnel.done_today) {
    completedMap.set(doneItem.id, {
      id: doneItem.id,
      title: scrubBriefingText(doneItem.conclusion),
      project: doneItem.project ?? 'default',
      category: doneItem.category,
      priority: doneItem.priority,
      disposition: 'ledger',
      dueAt: doneItem.dueAt ?? null,
      changeKind: 'completed',
    })
  }
  for (const extra of input.ledgerAdditions?.completed ?? []) {
    if (!completedMap.has(extra.id)) completedMap.set(extra.id, extra)
  }
  const completed = [...completedMap.values()]

  const funnel_brief: UnifiedBriefingItem[] = input.funnel.dispositions.brief.map((b) => ({
    id: b.id,
    title: scrubBriefingText(b.title),
    project: b.project,
    category: b.category,
    disposition: 'brief',
    dueAt: b.dueAt ?? null,
    ...(b.reason ? { reason: scrubBriefingText(b.reason) } : {}),
  }))

  const day = formatAttentionDay(nowMs, timeZone)
  const attention = input.attentionEngine ?? (db ? new AttentionEngine(db, { timeZone }) : undefined)
  const coalesced_attention: CoalescedDigestSummary = attention
    ? attention.getCoalescedDigestSummary(input.owner, day)
    : { day, totalCount: 0, byScope: [], entries: [] }

  const kb_dream_runs: UnifiedBriefingDreamRun[] = input.store.superAgent
    .listDreamRuns(input.owner, { limit: 10 })
    .map((d) => ({
      dreamId: d.dreamId,
      triggerKind: d.triggerKind,
      status: d.status,
      branchName: d.branchName,
      baseSha: d.baseSha,
      headSha: d.headSha,
      pagesUpdated: d.pagesUpdated,
      diffSummary: scrubBriefingText(d.diffSummary),
      diffRef: `/api/kb/dream/${encodeURIComponent(d.dreamId)}/diff`,
      revertRef: `/api/kb/dream/${encodeURIComponent(d.dreamId)}/revert`,
      createdAt: d.createdAt,
    }))

  const learning_proposals: UnifiedBriefingLearningProposal[] = []
  if (db && hasTable('learning_proposals')) {
    const propRows = db
      .prepare(
        `SELECT proposal_id, kind, scope_key, payload_json, status, created_at
         FROM learning_proposals
         WHERE owner = ? AND status = 'open'
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all(input.owner)
    for (const r of propRows) {
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(String(r.payload_json ?? '{}')) as Record<string, unknown>
      } catch {
        payload = {}
      }
      learning_proposals.push({
        proposalId: String(r.proposal_id),
        source: 'learning_proposals',
        kind: String(r.kind),
        scopeKey: String(r.scope_key),
        status: String(r.status),
        summary: scrubBriefingText(`${String(r.kind)} (${String(r.scope_key)})`),
        payload,
        createdAt: Number(r.created_at),
      })
    }
  }
  for (const rl of input.store.superAgent.listLearnings(input.owner, 'pending').slice(0, 20)) {
    learning_proposals.push({
      proposalId: rl.id,
      source: 'review_learnings',
      kind: `memory:${rl.section}`,
      scopeKey: rl.project,
      status: rl.status,
      summary: scrubBriefingText(`${rl.key}: ${rl.proposedValue}`),
      payload: {
        section: rl.section,
        key: rl.key,
        proposedValue: scrubBriefingText(rl.proposedValue),
        reason: scrubBriefingText(rl.reason),
      },
      createdAt: rl.createdAt,
    })
  }

  const harness_runs: UnifiedBriefingHarnessRun[] = []
  if (db && hasTable('runs')) {
    const runRows = db
      .prepare(
        `SELECT run_id, title, state, origin_stream, updated_at
         FROM runs
         WHERE owner = ?
         ORDER BY updated_at DESC LIMIT 10`,
      )
      .all(input.owner)
    for (const r of runRows) {
      harness_runs.push({
        runId: String(r.run_id),
        title: scrubBriefingText(String(r.title)),
        state: String(r.state),
        originStream: r.origin_stream == null ? null : String(r.origin_stream),
        updatedAt: Number(r.updated_at),
      })
    }
  }

  const openGaps = input.store.allGaps().map((g) => ({
    connector: g.connector,
    ...(g.stream ? { stream: g.stream } : {}),
    from: g.from,
    to: g.to,
    reason: g.reason,
  }))
  const deadLetterBatches = input.store.superAgent.listDeadLetters().map((d) => ({
    id: d.id,
    scope: d.scope,
    attempts: d.attempts,
    lastError: d.lastError,
    updatedAt: d.updatedAt,
  }))
  const data_gaps: UnifiedBriefingDataGaps = {
    openGaps,
    deadLetterBatches,
    sensitivityBlocked: input.funnel.counts.sensitivity_blocked,
  }

  const sections: UnifiedBriefing['sections'] = {
    pending_me,
    waiting_other,
    completed,
    funnel_brief,
    coalesced_attention,
    kb_dream_runs,
    learning_proposals,
    harness_runs,
    data_gaps,
  }

  const counts: UnifiedBriefing['counts'] = {
    pending_me: pending_me.length,
    waiting_other: waiting_other.length,
    completed: completed.length,
    funnel_brief: funnel_brief.length,
    coalesced_attention: coalesced_attention.totalCount,
    kb_dream_runs: kb_dream_runs.length,
    learning_proposals: learning_proposals.length,
    harness_runs: harness_runs.length,
    open_gaps: openGaps.length,
    dead_letter_batches: deadLetterBatches.length,
    sensitivity_blocked: data_gaps.sensitivityBlocked,
  }

  const contentHash = hash({ owner: input.owner, trigger, slot, sections })
  const sequence = input.sequence ?? 1
  const briefingId = `ubr_${createHash('sha256').update(`${input.owner}|${trigger}|${sequence}|${contentHash}`).digest('hex').slice(0, 16)}`

  const latestDream = kb_dream_runs[0] ?? null
  const morningNote: UnifiedBriefingMorningNote | null =
    latestDream || learning_proposals.length > 0
      ? {
          dreamId: latestDream?.dreamId ?? null,
          triggerKind: latestDream?.triggerKind ?? null,
          status: latestDream?.status ?? null,
          pagesUpdated: latestDream?.pagesUpdated ?? 0,
          diffSummary:
            latestDream?.diffSummary
            ?? `${learning_proposals.length} 条待确认学习/权限提议`,
          diffRef: latestDream?.diffRef ?? null,
          revertRef: latestDream?.revertRef ?? null,
          keepAction: latestDream ? `/api/kb/dream/${encodeURIComponent(latestDream.dreamId)}/keep` : null,
          undoAction: latestDream?.revertRef ?? null,
          pendingProposals: learning_proposals.length,
        }
      : null

  const dismissedAndMuted = [
    ...input.store.superAgent.listCandidates(input.owner, { state: 'dismissed', limit: 25 }),
    ...input.store.superAgent.listCandidates(input.owner, { state: 'muted', limit: 25 }),
  ]
  const planes: UnifiedBriefingPlanes = {
    inbox: [...pending_me],
    brief: [...funnel_brief, ...waiting_other, ...completed],
    suppressedCount: input.funnel.counts.suppress,
    suppressed: dismissedAndMuted.map((s) => ({
      id: s.id,
      title: scrubBriefingText(s.title),
      project: s.project,
      reason: scrubBriefingText(s.reason),
    })),
  }

  const defaultSummaryLine = scrubBriefingText(
    `[${slot}] 待你处理 ${pending_me.length} · 等他人 ${waiting_other.length} · 简报 ${funnel_brief.length} · 梦境演进 ${kb_dream_runs.length} · 待确认提议 ${learning_proposals.length}`,
  )

  const textLines: string[] = [
    graded.text,
    ...(completed.length > 0 ? [`已完成 ${completed.length} 项`] : []),
    ...(coalesced_attention.totalCount > 0
      ? [`折叠合并通知 ${coalesced_attention.totalCount} 条（覆盖 ${coalesced_attention.byScope.length} 个主题）`]
      : []),
    ...(kb_dream_runs.length > 0
      ? [`知识梦境演进 ${kb_dream_runs.length} 次（最新：${kb_dream_runs[0]!.status} / ${kb_dream_runs[0]!.diffRef}）`]
      : []),
    ...(learning_proposals.length > 0
      ? [`学习/权限提议 ${learning_proposals.length} 条待确认`]
      : []),
    ...(harness_runs.length > 0
      ? [`Harness 运行 ${harness_runs.length} 个（最新：${harness_runs[0]!.title} [${harness_runs[0]!.state}]）`]
      : []),
  ]

  return {
    version: '3.0',
    briefingId,
    sequence,
    contentHash,
    owner: input.owner,
    trigger,
    slot,
    generatedAt: now.toISOString(),
    timeZone,
    sections,
    planes,
    morningNote,
    summaryLine: defaultSummaryLine,
    counts,
    text: textLines.join('\n'),
  }
}

export async function buildUnifiedBriefingAsync<T extends Obligation & { project?: string }>(
  input: BuildUnifiedBriefingInput<T> & {
    summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
  },
): Promise<UnifiedBriefing> {
  const base = buildUnifiedBriefing(input)
  if (!input.summarize) return base
  try {
    const raw = await input.summarize(base)
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const cleaned = scrubBriefingText(raw.split(/\r?\n/)[0] ?? raw)
      if (cleaned.length > 0) {
        return { ...base, summaryLine: cleaned }
      }
    }
  } catch {
    // Grounded deterministic summary remains in place if optional LLM summarizer fails.
  }
  return base
}

export function ensureUnifiedBriefingsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS unified_briefings (
      briefing_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      slot TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      generated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_unified_briefings_owner_time
      ON unified_briefings(owner, generated_at_ms DESC, sequence DESC);
  `)
}

export class UnifiedBriefingService {
  private readonly listeners = new Set<(ev: UnifiedBriefingSseEvent) => void>()
  private readonly history: UnifiedBriefing[] = []
  private readonly lastHashByOwner = new Map<string, string>()
  private readonly sequenceByOwner = new Map<string, number>()
  private readonly onNotify?: (briefing: UnifiedBriefing) => void
  private readonly db?: DatabaseSync
  private readonly summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined

  constructor(opts: {
    db?: DatabaseSync
    onNotify?: (briefing: UnifiedBriefing) => void
    summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
  } = {}) {
    this.db = opts.db
    this.onNotify = opts.onNotify
    this.summarize = opts.summarize
    if (this.db) {
      ensureUnifiedBriefingsSchema(this.db)
      this.hydrateFromDb()
    }
  }

  private hydrateFromDb(): void {
    if (!this.db) return
    const rows = this.db.prepare(`
      SELECT owner, sequence, content_hash, payload_json
      FROM unified_briefings
      ORDER BY generated_at_ms DESC, sequence DESC
      LIMIT 100
    `).all()
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.payload_json)) as UnifiedBriefing
        this.history.push(parsed)
        const owner = String(row.owner)
        if (!this.lastHashByOwner.has(owner)) {
          this.lastHashByOwner.set(owner, String(row.content_hash))
        }
        const seq = Number(row.sequence)
        if (seq > (this.sequenceByOwner.get(owner) ?? 0)) {
          this.sequenceByOwner.set(owner, seq)
        }
      } catch {
        // Ignore corrupt historical row
      }
    }
  }

  private persistBriefing(briefing: UnifiedBriefing): void {
    if (!this.db) return
    const generatedAtMs = Date.parse(briefing.generatedAt) || Date.now()
    this.db.prepare(`
      INSERT OR REPLACE INTO unified_briefings(
        briefing_id, owner, trigger_kind, slot, sequence, content_hash, payload_json, generated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      briefing.briefingId,
      briefing.owner,
      briefing.trigger,
      briefing.slot,
      briefing.sequence,
      briefing.contentHash,
      JSON.stringify(briefing),
      generatedAtMs,
    )
  }

  subscribe(listener: (ev: UnifiedBriefingSseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private commitCandidate(
    owner: string,
    nextSeq: number,
    candidate: UnifiedBriefing,
    opts: { forceEmit?: boolean } = {},
  ): { briefing: UnifiedBriefing; emitted: boolean } {
    const prevHash = this.lastHashByOwner.get(owner)

    if (!opts.forceEmit && prevHash === candidate.contentHash && this.history.length > 0) {
      const latest = this.history.find((b) => b.owner === owner) ?? candidate
      return { briefing: latest, emitted: false }
    }

    this.sequenceByOwner.set(owner, nextSeq)
    this.lastHashByOwner.set(owner, candidate.contentHash)
    this.history.unshift(candidate)
    if (this.history.length > 100) {
      this.history.length = 100
    }
    this.persistBriefing(candidate)

    const sseEvent: UnifiedBriefingSseEvent = {
      event: 'briefing.updated',
      id: candidate.briefingId,
      retry: 3_000,
      data: candidate,
    }
    for (const listener of this.listeners) {
      listener(sseEvent)
    }
    this.onNotify?.(candidate)

    return { briefing: candidate, emitted: true }
  }

  emit<T extends Obligation & { project?: string }>(
    input: BuildUnifiedBriefingInput<T>,
    opts: { forceEmit?: boolean } = {},
  ): { briefing: UnifiedBriefing; emitted: boolean } {
    const prevSeq = this.sequenceByOwner.get(input.owner) ?? 0
    const nextSeq = prevSeq + 1
    const candidate = buildUnifiedBriefing({ ...input, sequence: nextSeq })
    return this.commitCandidate(input.owner, nextSeq, candidate, opts)
  }

  async emitAsync<T extends Obligation & { project?: string }>(
    input: BuildUnifiedBriefingInput<T> & {
      summarize?: (briefing: UnifiedBriefing) => Promise<string | null | undefined> | string | null | undefined
    },
    opts: { forceEmit?: boolean } = {},
  ): Promise<{ briefing: UnifiedBriefing; emitted: boolean }> {
    const prevSeq = this.sequenceByOwner.get(input.owner) ?? 0
    const nextSeq = prevSeq + 1
    const summarize = input.summarize ?? this.summarize
    const candidate = await buildUnifiedBriefingAsync({
      ...input,
      sequence: nextSeq,
      ...(summarize ? { summarize } : {}),
    })
    return this.commitCandidate(input.owner, nextSeq, candidate, opts)
  }

  recent(owner?: string, limit = 20): UnifiedBriefing[] {
    const max = Math.max(1, limit)
    if (this.db) {
      const rows = owner
        ? this.db.prepare(`
            SELECT payload_json FROM unified_briefings
            WHERE owner = ?
            ORDER BY generated_at_ms DESC, sequence DESC
            LIMIT ?
          `).all(owner, max)
        : this.db.prepare(`
            SELECT payload_json FROM unified_briefings
            ORDER BY generated_at_ms DESC, sequence DESC
            LIMIT ?
          `).all(max)
      const persisted = rows
        .map((r) => {
          try {
            return JSON.parse(String(r.payload_json)) as UnifiedBriefing
          } catch {
            return null
          }
        })
        .filter((b): b is UnifiedBriefing => b !== null)
      if (persisted.length > 0) return persisted
    }
    const filtered = owner ? this.history.filter((b) => b.owner === owner) : this.history
    return filtered.slice(0, max)
  }
}
