import type { WakeReason } from './wake.ts'
import { adoption, type Adoption } from './decision-parts.ts'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Ref } from '../domain.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { unplacedLiveSQL, type ChatBatching } from '../storage/chat-intake.ts'
import type { Finding } from './window.ts'
import type { UnavailableReason } from './models.ts'
import { candidateKeys, judgment, rubricVersion, type Judgment } from './rubric.ts'

const ref = z.string().transform(value => value as Ref)
const candidates = z.array(z.object({ event: ref, scope: z.string(), version: z.string(), item: z.string().optional() })).max(candidateKeys.length)
export type Candidates = z.infer<typeof candidates>
export type ReadingLane = 'live' | 'history'
export type ReadingStage = 'judge' | 'deep' | 'digest' | 'graph'
export type WorkKey = { scope: string; version: string }
export type WorkBatch = WorkKey & { stage: ReadingStage; lane: ReadingLane; due: number; priority: number; newest?: number; ids: Ref[] }
type WaitReason = UnavailableReason | 'projection' | 'prerequisite'
const waitColumn = { judge: 'judge_wait', deep: 'deep_wait', digest: 'digest_wait', graph: 'graph_wait' }
/** 一次失败的调用不能让这段窗口从此消失。下一次简报或下一次启动重新取。 */
export const retryableWaits = ['provider_error', 'deadline', 'invalid_response'] as const
/** 同一段窗口最多送四次：整段一次，之后每次对半拆。再失败就放弃，不能把这个群的简报一直卡住。 */
const digestRetries = 4
/** How often one message may be asked about when its background keeps changing under the agent. */
const answerTries = 3
/** What a failed call leaves behind. It is tried again after these waits, and then stays until its source or reader changes. */
const failures: readonly WaitReason[] = [...retryableWaits, 'permission']
const retryWaits = [60_000, 5 * 60_000, 30 * 60_000]
type Retry = WorkKey & { id: Ref; stage: ReadingStage; reason: WaitReason; tries: number; at: number | null }

const taskSQL = `EXISTS(SELECT 1 FROM reading_findings f WHERE f.scope=reading_items.scope
  AND f.version=reading_items.version AND f.event=reading_items.event AND f.kind IN ('task','commitment'))`
const liveDeepSQL = `(direct=1 OR json_extract(judgment,'$.needs_owner') OR ${taskSQL})`

const exclusion = z.enum(['muted', 'withdrawn', 'unsupported', 'echo', 'renewed'])
const row = z.object({
  rules: exclusion.nullable(), wake_reason: z.string().nullable(),
  event: ref, revision: z.string(), received: z.number(), occurred: z.string(),
  direct: z.number(), lane: z.enum(['live', 'history']), session: z.string(), judge: z.string().nullable(),
  judgment: z.string().nullable().transform(value => value && judgment.parse(JSON.parse(value)) || null),
  adoption: z.string().nullable().transform(value => value ? adoption.parse(JSON.parse(value)) : undefined),
  candidates: z.string().nullable().transform(value => value ? candidates.parse(JSON.parse(value)) : []),
  judge_call: z.string().nullable(), projected_at: z.number().nullable(), judged_at: z.number().nullable(),
  draft: z.string().nullable(), deep_at: z.number().nullable(), digest_at: z.number().nullable(), linked_at: z.number().nullable(),
})
export type WorkItem = z.infer<typeof row>
function stageKey(job: WorkKey & { stage: ReadingStage }, id: Ref) { return JSON.stringify([job.scope, job.version, job.stage, id]) }
export function workOrder(a: WorkBatch, b: WorkBatch) {
  if (a.lane === 'history' && b.lane === 'history') {
    const recency = (b.newest ?? 0) - (a.newest ?? 0)
    if (recency !== 0) return recency
  }
  return a.priority - b.priority || a.due - b.due
}

/** Only references, decisions and receipts are retained. Evidence is re-authorized at each stage. */
export class ReadingWork {
  readonly db: DatabaseSync
  private readonly outdatedAnswers = new Map<string, number>()
  private readonly retries = new Map<string, Retry>()
  private readonly now?: () => number
  /** `now`: failed work of this queue is tried again by time, see `retryFailed`. */
  constructor(db: DatabaseSync, now?: () => number) { this.db = db; this.now = now }

  containsAny(owner: string, source: string, member: Ref, stream: string, ids: readonly Ref[]): boolean {
    return !!this.db.prepare(`SELECT 1 FROM reading_items WHERE owner=? AND source=? AND member=? AND stream=?
      AND event IN (SELECT value FROM json_each(?)) LIMIT 1`).get(owner, source, member, stream, JSON.stringify(ids))
  }

  /** Reconnect to the same account. Carry over the arrival, never an old grant's
   * permission, evidence, in-flight call or draft. The new reader verifies it afresh. */
  private renew(l: ChatLane, version: string) {
    const s = l.scope
    const pending = this.db.prepare(`SELECT version,event FROM reading_items
      WHERE scope=? AND owner=? AND source=? AND member=? AND stream=? AND version<>?
        AND lane='live' AND rules IS NULL AND deep_at IS NULL AND resolved_at IS NULL AND draft IS NULL
        AND ((judged_at IS NULL AND digest_at IS NULL) OR ${liveDeepSQL})`)
      .all(l.key, s.owner, s.connector, s.sessionOwner, s.stream, version)
    if (!pending.length) return
    const transfer = this.db.prepare(`INSERT INTO reading_items
      (owner,scope,version,event,source,member,stream,session,revision,rubric,occurred,received,lane,direct,wake_reason,next_digest)
      SELECT owner,scope,?,event,source,member,stream,session,revision,?,occurred,received,lane,direct,wake_reason,next_digest
        FROM reading_items WHERE scope=? AND version=? AND event=?
      ON CONFLICT(scope,version,event) DO UPDATE SET rules=NULL WHERE reading_items.rules='renewed'`)
    for (const previous of pending) {
      const key = { scope: l.key, version: String(previous.version) }, event = ref.parse(previous.event)
      transfer.run(version, rubricVersion, l.key, key.version, event)
      this.exclude(key, event, 'renewed')
    }
  }

  /** Every stored message gets its row. One that arrived live and is still in the inbox gets it from `put`, when it is taken from there. */
  register(l: ChatLane, version: string) {
    this.renew(l, version)
    const s = l.scope
    this.db.prepare(`INSERT OR IGNORE INTO reading_items
      (owner,scope,version,event,source,member,stream,session,revision,rubric,occurred,received,lane)
      SELECT ?,w.scope,w.version,w.event,?,?,?,?,COALESCE(CAST(json_extract(e.data,'$.rev') AS TEXT),''),?,
        w.occurred,w.received,'history'
      FROM chat_work w JOIN events e ON e.id=w.event
      LEFT JOIN (${unplacedLiveSQL}) a ON a.event=w.event AND a.connector=? AND a.member=? AND a.stream=?
      WHERE w.scope=? AND w.version=? AND w.done=0 AND a.status IS NULL`)
      .run(s.owner, s.connector, s.sessionOwner, s.stream, s.session ?? s.stream, rubricVersion,
        s.owner, l.key, s.connector, s.sessionOwner, s.stream, l.key, version)
    this.db.prepare(`UPDATE reading_items SET session=? WHERE scope=? AND version=? AND session<>?`)
      .run(s.session ?? s.stream, l.key, version, s.session ?? s.stream)
    // The initial poll may deliver changes before this lane is mounted.
    // Rank only persisted edits and recalls for this room. Missing remote
    // evidence is not a withdrawal, and model receipts remain untouched.
    // CROSS JOIN keeps the changes first so SQLite probes the work primary key.
    const stale = this.db.prepare(`WITH revisions AS (
      SELECT e.id, e.kind, e.data->>'target' AS target,
        row_number() OVER (PARTITION BY e.stream,e.data->>'target'
          ORDER BY e.kind='message.recalled' DESC,e.occurred_at DESC,e.rowid DESC) AS position
      FROM stream_alias a JOIN events e ON e.stream=a.alias
      JOIN message_withdrawals m ON m.target=e.data->>'target' AND m.stream=e.stream
      WHERE a.canonical=? AND e.kind IN ('message.edited','message.recalled')
    ), replaced AS (
      SELECT target AS event,target FROM revisions WHERE position=1
      UNION ALL SELECT id,target FROM revisions WHERE position>1 AND kind='message.edited'
    )
    SELECT w.event FROM replaced d CROSS JOIN reading_items w ON w.event=d.event
    JOIN message_receipts r ON r.event=d.target AND r.connector=w.source AND r.session_owner=w.member
    WHERE w.scope=? AND w.version=? AND w.stream=? AND w.source=? AND w.member=? AND w.rules IS NULL`)
      .all(s.stream, l.key, version, s.stream, s.connector, s.sessionOwner)
    for (const item of stale) this.exclude({ scope: l.key, version }, ref.parse(item.event), 'withdrawn')
  }

  put(l: ChatLane, version: string, event: Ref, revision: string, occurred: string, received: number, live: boolean, direct: boolean,
      reason?: WakeReason, digestAt?: number) {
    const s = l.scope
    // Fix wake.ts:56 openAt read-all leak (B2): group rooms waking solely for an open matter
    // are assigned to a single digest window instead of triggering per-message immediate judging.
    const effectiveDigestAt = digestAt ?? (
      live && !direct && (reason === 'open' || reason === 'clue')
        ? this.window({ scope: l.key, version, lane: 'live' }, received, 15 * 60_000)
        : undefined
    )
    this.db.prepare(`INSERT OR IGNORE INTO reading_items
      (owner,scope,version,event,source,member,stream,session,revision,rubric,occurred,received,lane,direct,wake_reason,next_digest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(s.owner, l.key, version, event, s.connector, s.sessionOwner, s.stream,
        s.session ?? s.stream, revision, rubricVersion, occurred, received, live ? 'live' : 'history', Number(direct), reason ?? null, effectiveDigestAt ?? null)
  }

  get(key: WorkKey, id: Ref) {
    const found = this.db.prepare('SELECT * FROM reading_items WHERE scope=? AND version=? AND event=?').get(key.scope, key.version, id)
    return found && row.parse(found)
  }

  next(key: WorkKey, batch: ChatBatching, now: number, embedded = false): WorkBatch[] {
    const jobs: WorkBatch[] = []
    const take = (stage: ReadingStage, condition: string, priority: number, size: number, order: string, window = 0) => {
      const pending = this.db.prepare(`SELECT event,received,next_digest,occurred,
        json_extract(judge_checkpoint,'$.call') part FROM reading_items WHERE
        scope=? AND version=? AND rules IS NULL AND ${waitColumn[stage]} IS NULL AND ${condition}
        ORDER BY ${order} LIMIT ?`).all(key.scope, key.version, size)
      const first = pending[0]
      if (!first) return
      const past = priority >= 10
      const due = stage === 'digest' ? Number(first.next_digest)
        : Number(first.received) + (past && stage === 'judge' ? batch.idleMs : pending.length >= size ? 0 : window)
      jobs.push({ ...key, lane: past ? 'history' : 'live', stage, priority, due,
        ...(past && { newest: Date.parse(String(first.occurred)) }),
        ids: pending.filter(item => (stage !== 'digest' || item.next_digest === first.next_digest)
          && (stage !== 'judge' || item.part === first.part)).map(item => String(item.event) as Ref) })
    }
    const oldest = 'received,occurred,event'
    take('judge', "lane='live' AND judged_at IS NULL AND (direct=1 OR wake_reason IN ('reply','deadline'))", 0, 1, oldest)
    take('judge', "lane='live' AND judged_at IS NULL AND direct=0 AND COALESCE(wake_reason,'') NOT IN ('briefing','open','clue','reply','deadline')", 2, batch.size, oldest, batch.idleMs)
    const recent = 'occurred DESC,event DESC'
    take('judge', "lane='history' AND judged_at IS NULL", 12, batch.size, recent)
    for (const past of [false, true]) {
      const prefix = (past ? "lane='history'" : "lane='live'") + ' AND judged_at IS NOT NULL AND '
      const order = past ? recent : oldest
      const priority = past ? 10 : 0
      const hasFinding = `EXISTS(SELECT 1 FROM reading_findings f WHERE f.scope=reading_items.scope
        AND f.version=reading_items.version AND f.event=reading_items.event AND f.kind <> 'unread')`
      const graphClause = past
        ? `${prefix}projected_at IS NULL AND (digest_at IS NOT NULL OR json_extract(judgment,'$.needs_owner')
        OR json_extract(judgment,'$.commitment') OR json_extract(judgment,'$.answered')
        OR json_extract(judgment,'$.same_matter')='none')`
        : `lane='live' AND projected_at IS NULL AND (
          (judged_at IS NOT NULL AND (digest_at IS NOT NULL OR json_extract(judgment,'$.needs_owner')
            OR json_extract(judgment,'$.commitment') OR json_extract(judgment,'$.answered')
            OR json_extract(judgment,'$.same_matter')='none'))
          OR (judged_at IS NULL AND digest_at IS NOT NULL AND ${hasFinding})
        )`
      take('graph', graphClause, priority + 3, batch.size, order)
      if (embedded) continue
      const deep = past ? taskSQL : liveDeepSQL
      const deepPrefix = past ? prefix : "lane='live' AND (judged_at IS NOT NULL OR (digest_at IS NOT NULL AND " + taskSQL + ')) AND '
      take('deep', deepPrefix + 'deep_at IS NULL AND resolved_at IS NULL AND ' + deep, priority + 1, 1, order)
      const digest = past ? prefix : "lane='live' AND (judged_at IS NOT NULL OR wake_reason IN ('briefing','open','clue')) AND "
      take('digest', digest + 'digest_at IS NULL AND next_digest IS NOT NULL', priority + 4, past ? 120 : -1, 'next_digest,' + order)
    }
    return jobs.sort((a,b) => Number(a.due > now) - Number(b.due > now) || workOrder(a,b))
  }

  // 一次取出本次简报截点之前的全部变化。不再逐条填充判断。
  // 失败过的那段自己重试，不和新消息并成一次调用，否则窗口只会越积越大。
  briefing(key: WorkKey, cut: number, onlyNew = false): WorkBatch | undefined {
    const pending = (clause: string, bind?: string) => this.db.prepare(`SELECT event,COALESCE(digest_tries,0) tries
        FROM reading_items WHERE scope=? AND version=? AND lane='live'
        AND rules IS NULL AND digest_at IS NULL AND received<=? AND ${clause}
        AND (wake_reason IN ('briefing','open','clue') OR judged_at IS NOT NULL)
        ORDER BY received,occurred,event`)
      .all(key.scope, key.version, cut, ...bind === undefined ? [] : [bind])
    const batch = (rows: readonly Record<string, unknown>[]): WorkBatch | undefined => rows.length
      ? { ...key, stage:'digest', lane:'live', due:cut, priority:4, ids: rows.map(r => String(r.event) as Ref) }
      : undefined
    if (!onlyNew) {
      // 认重试看的是失败次数，不是等待原因：重启和来源重连都会把等待原因清空。
      const failed = pending('digest_tries>0 AND (digest_wait IS NULL OR digest_wait IN (SELECT value FROM json_each(?)))',
        JSON.stringify(retryableWaits))
      const left = failed.findIndex(row => Number(row.tries) < digestRetries)
      const spent = left === -1 ? failed : failed.slice(0, left)
      if (spent.length) this.abandon(key, spent.map(row => String(row.event) as Ref), cut)
      const rest = failed.slice(spent.length)
      // 整段重试一次，之后每次把这段对半拆开，直到读完或放弃。
      if (rest.length) return batch(rest.slice(0, Math.ceil(rest.length / 2 ** (Number(rest[0]!.tries) - 1))))
    }
    return batch(pending('COALESCE(digest_tries,0)=0 AND digest_wait IS NULL'))
  }

  /** 放弃这一段：不再重试，并留下一条只说数量的记录，让简报里看得见这里没读完。 */
  private abandon(key: WorkKey, ids: readonly Ref[], at: number) {
    const stop = this.db.prepare(`UPDATE reading_items SET digest_wait='unreadable',pending_call=NULL
      WHERE scope=? AND version=? AND event=? AND rules IS NULL`)
    for (const id of ids) stop.run(key.scope, key.version, id)
    this.note(key, ids[0]!, at, '有 ' + ids.length + ' 条消息没能读完，需要自己看一下')
  }

  /** Tells the owner, in the conversation and the next briefing, what reading could not settle about a message. */
  note(key: WorkKey, id: Ref, at: number, text: string) {
    this.db.prepare(`INSERT INTO reading_findings(owner,scope,version,event,recorded,kind,summary,quote,target,call)
      SELECT owner,scope,version,event,?,'unread',?,'','',NULL FROM reading_items
      WHERE scope=? AND version=? AND event=? AND rules IS NULL
      ON CONFLICT(scope,version,event,kind,target) DO UPDATE SET summary=excluded.summary`)
      .run(at, text, key.scope, key.version, id)
  }

  window(job: WorkKey & { lane: ReadingLane }, at: number, interval: number) {
    if (job.lane === 'history') return at
    const row = this.db.prepare(`SELECT min(next_digest) due FROM reading_items WHERE scope=? AND version=?
      AND lane='live' AND rules IS NULL AND digest_at IS NULL AND next_digest>=?`).get(job.scope, job.version, at)
    return Number(row?.due ?? at + interval)
  }

  /**
   * When windowed digest (`open` / `clue` / `briefing`) uncovers actionable findings on an item that
   * skipped per-message judging, synthesize a grounded `Judgment` so downstream `graph` & `deep`
   * stages process those findings seamlessly without stranding them (B2).
   */
  private promoteDigestFindingJudgment(key: WorkKey, event: Ref, at: number, call?: string) {
    const existing = this.db.prepare(
      'SELECT judged_at, digest_at FROM reading_items WHERE scope=? AND version=? AND event=? AND rules IS NULL',
    ).get(key.scope, key.version, event) as { judged_at: number | null; digest_at: number | null } | undefined
    if (!existing || existing.judged_at !== null || existing.digest_at === null) return
    const kinds = (this.db.prepare(
      "SELECT DISTINCT kind FROM reading_findings WHERE scope=? AND version=? AND event=? AND kind <> 'unread'",
    ).all(key.scope, key.version, event) as Array<{ kind: string }>).map(r => String(r.kind))
    if (kinds.length === 0) return
    const hasTask = kinds.includes('task')
    const hasCommitment = kinds.includes('commitment')
    const derived: Judgment = {
      needs_owner: hasTask,
      worth_knowing: true,
      commitment: hasCommitment,
      urgency: hasTask || hasCommitment ? 'normal' : 'low',
      same_matter: 'none',
      answered: false,
      should_speak: false,
    }
    this.db.prepare(`UPDATE reading_items SET judgment=?,judge='digest',judged_at=?,judge_call=COALESCE(judge_call,?),
      projected_at=NULL WHERE scope=? AND version=? AND event=? AND rules IS NULL AND judged_at IS NULL`)
      .run(JSON.stringify(derived), at, call ?? null, key.scope, key.version, event)
  }

  // A later summary may improve the wording, but the original call discovered the fact.
  finding(key: WorkKey, fact: Finding, at: number, call?: string) {
    this.db.prepare(`INSERT INTO reading_findings(owner,scope,version,event,recorded,kind,summary,quote,target,call)
      SELECT owner,scope,version,event,?,?,?,?,?,? FROM reading_items WHERE scope=? AND version=? AND event=? AND rules IS NULL
      ON CONFLICT(scope,version,event,kind,target) DO UPDATE SET summary=excluded.summary,quote=excluded.quote,
        call=COALESCE(reading_findings.call,excluded.call)`)
      .run(at, fact.kind, fact.summary, fact.quote, fact.related ?? '', call ?? null, key.scope, key.version, fact.id)
    this.db.prepare('UPDATE reading_items SET projected_at=NULL WHERE scope=? AND version=? AND event=?')
      .run(key.scope, key.version, fact.id)
    this.promoteDigestFindingJudgment(key, fact.id, at, call)
  }

  findings(key: WorkKey, event: Ref) {
    return this.db.prepare(`SELECT kind,summary,target FROM reading_findings WHERE scope=? AND version=? AND event=?
      ORDER BY CASE kind WHEN 'task' THEN 0 WHEN 'commitment' THEN 1 WHEN 'change' THEN 2 ELSE 3 END`)
      .all(key.scope, key.version, event)
  }

  finishStage(job: WorkBatch, stage: 'deep' | 'digest', at: number, call: string) {
    const update = this.db.prepare(`UPDATE reading_items SET ${stage}_call=?,${stage}_at=?,${stage}_wait=NULL,
      pending_call=NULL WHERE scope=? AND version=? AND event=? AND rules IS NULL`)
    for (const id of job.ids) { update.run(call, at, job.scope, job.version, id); this.retries.delete(stageKey({ ...job, stage }, id)) }
    if (stage === 'digest') {
      for (const id of job.ids) this.promoteDigestFindingJudgment(job, id, at, call)
    }
  }

  resolved(job: WorkBatch, id: Ref, at: number) {
    this.db.prepare(`UPDATE reading_items SET resolved_at=?,deep_wait=NULL WHERE scope=? AND version=? AND event=?
      AND lane=? AND rules IS NULL AND deep_at IS NULL`).run(at, job.scope, job.version, id, job.lane)
  }

  projected(key: WorkKey, id: Ref, at: number) {
    this.db.prepare(`UPDATE reading_items SET projected_at=?,linked_at=COALESCE(linked_at,?),graph_wait=NULL
      WHERE scope=? AND version=? AND event=?`).run(at, at, key.scope, key.version, id)
  }

  /** `settled`: trying again would not help. */
  wait(job: WorkBatch, reason: WaitReason, { settled = false } = {}) {
    // 当天的摘读失败一次就记一次，次数用尽才由简报放弃这一段。
    const counted = job.stage === 'digest' && job.lane === 'live'
      && (retryableWaits as readonly string[]).includes(reason)
    const update = this.db.prepare(`UPDATE reading_items SET ${waitColumn[job.stage]}=?, pending_call=NULL
      ${counted ? ',digest_tries=COALESCE(digest_tries,0)+1' : ''} WHERE scope=? AND version=? AND event=? AND rules IS NULL`)
    for (const id of job.ids) update.run(reason, job.scope, job.version, id)
    // A briefing window that failed is taken up by the next briefing.
    if (!this.now || counted || !failures.includes(reason)) return
    for (const id of job.ids) {
      const key = stageKey(job, id), tries = this.retries.get(key)?.tries ?? 0
      const pause = settled ? undefined : retryWaits[tries]
      this.retries.set(key, { scope: job.scope, version: job.version, id, stage: job.stage, reason, tries: tries + 1,
        at: pause === undefined ? null : this.now() + pause })
    }
  }

  /** Puts back what failed long enough ago. Returns when the next one is due. */
  retryFailed(now: number): number | undefined {
    let next: number | undefined
    for (const retry of this.retries.values()) {
      if (retry.at === null) continue
      if (retry.at > now) { next = Math.min(next ?? retry.at, retry.at); continue }
      retry.at = null
      const column = waitColumn[retry.stage]
      this.db.prepare(`UPDATE reading_items SET ${column}=NULL WHERE scope=? AND version=? AND event=? AND ${column}=? AND rules IS NULL`)
        .run(retry.scope, retry.version, retry.id, retry.reason)
    }
    return next
  }

  /** Another reader or another setting: what failed before says nothing about it. */
  forgetFailures() { this.retries.clear() }

  /** Nothing in this conversation will be read, so each live message still to be read says why. */
  withhold(key: WorkKey, reason: WaitReason, batch: ChatBatching, now: number, embedded: boolean) {
    for (;;) {
      const jobs = this.next(key, batch, now, embedded).filter(job => job.lane === 'live' && (job.stage === 'judge' || job.stage === 'deep'))
      if (!jobs.length) return
      for (const job of jobs) this.wait(job, reason)
    }
  }

  /**
   * What this answer was based on changed while the agent was thinking. The message still needs one, so it is asked
   * again at once from the material as it is now. A withdrawn grant or a mute is found before anything is sent.
   */
  outdated(job: WorkBatch) {
    const spent: Ref[] = []
    for (const id of job.ids) {
      const key = stageKey(job, id)
      const tries = (this.outdatedAnswers.get(key) ?? 0) + 1
      if (tries < answerTries) this.outdatedAnswers.set(key, tries)
      else {
        this.outdatedAnswers.delete(key)
        spent.push(id)
      }
    }
    this.db.prepare(`UPDATE reading_items SET pending_call=NULL WHERE scope=? AND version=? AND event IN (SELECT value FROM json_each(?))`)
      .run(job.scope, job.version, JSON.stringify(job.ids))
    if (spent.length) this.wait({ ...job, ids: spent }, 'permission', { settled: true })
  }

  grantRestored(owner: string, source: string, member: Ref, version: string) {
    let changed = false
    for (const column of Object.values(waitColumn)) {
      const updates = this.db.prepare(`UPDATE reading_items SET ${column}=NULL
        WHERE owner=? AND source=? AND member=? AND version=? AND ${column}='permission' AND rules IS NULL`)
        .run(owner, source, member, version)
      if (updates.changes) changed = true
    }
    return changed
  }

  wake(owner: string, reasons: readonly WaitReason[], session?: string) {
    if (!reasons.length) return
    for (const column of Object.values(waitColumn)) {
      this.db.prepare(`UPDATE reading_items SET ${column}=NULL WHERE owner=? AND (? IS NULL OR session=?)
        AND ${column} IN (SELECT value FROM json_each(?))`).run(owner, session ?? null, session ?? null, JSON.stringify(reasons))
    }
  }

  exclude(key: WorkKey, id: Ref, rule: z.infer<typeof exclusion>) {
    this.db.prepare(`UPDATE reading_items SET rules=?,draft=NULL,pending_call=NULL,judge_checkpoint=NULL,
      judge_wait=NULL,deep_wait=NULL,digest_wait=NULL,graph_wait=NULL
      WHERE scope=? AND version=? AND event=?`).run(rule, key.scope, key.version, id)
    this.db.prepare('UPDATE chat_work SET done=1,retry_at=0 WHERE scope=? AND version=? AND event=?')
      .run(key.scope, key.version, id)
  }

  start(job: WorkBatch, call: string) {
    const save = this.db.prepare('UPDATE reading_items SET pending_call=? WHERE scope=? AND version=? AND event=? AND rules IS NULL')
    for (const id of job.ids) save.run(call, job.scope, job.version, id)
  }

  accept(key: WorkKey, id: Ref, result: Judgment, refs: Candidates, judge: string, call: string | undefined, at: number, next: number | null, partner?: Adoption) {
    // 同一轮可能要分批判断。只要消息在截止点前已入队且本轮还没有摘读，就属于原窗口。
    this.db.prepare(`UPDATE reading_items SET judgment=?,judge=?,judged_at=?,candidates=?,judge_call=?,judge_wait=NULL,
      next_digest=COALESCE((SELECT min(w.next_digest) FROM reading_items w
        WHERE reading_items.lane='live' AND w.scope=reading_items.scope AND w.version=reading_items.version
          AND w.lane='live' AND w.rules IS NULL AND w.digest_wait IS NULL AND w.digest_at IS NULL
          AND w.next_digest>=reading_items.received AND w.next_digest<?),?),
      pending_call=NULL,judge_checkpoint=NULL,adoption=? WHERE scope=? AND version=? AND event=? AND rules IS NULL AND judged_at IS NULL`)
      .run(JSON.stringify(result), judge, at, JSON.stringify(refs), call ?? null, next, next,
        partner ? JSON.stringify(partner) : null, key.scope, key.version, id)
    this.retries.delete(stageKey({ ...key, stage: 'judge' }, id))
  }
}
