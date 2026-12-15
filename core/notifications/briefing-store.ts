import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Clock } from '../clock.ts'
import type { Obligation } from '../domain.ts'
import type { PersonalLedger } from '../personal/ledger.ts'
import type { SavedDecision } from '../watch/repository.ts'
import { briefingMigration } from '../storage/migrations/index.ts'
import { briefingSlots, type BriefingSchedule } from './briefing-time.ts'

export { briefingMigration }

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
