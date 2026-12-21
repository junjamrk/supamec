import { z } from 'zod'
import { streamSchema, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { LearningSignalRecord } from './claims-store.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'

const source = z.object({
  runId: z.string().nullish(),
  idempotencyKey: z.string().nullish(),
  stream: z.string().nullish(),
  sessionId: z.string().nullish(),
  eventId: z.string().nullish(),
  sourceRef: z.string().nullish(),
})

// The queue alone can authorize conversation text. A nightly job has neither the
// connector's message grant nor a reservation against that conversation's lane.
export function nightlyScope(
  store: Store, owner: string, brain: BrainKind, sensitivity?: (stream: Ref) => SensitivityLevel,
) {
  const db = store.rawDb
  const queued = new Set<string>()
  // The source stores the original stream on each event. The queue uses its canonical room.
  const rooms = db.prepare('SELECT 1 FROM stream_alias WHERE alias=?')
  const origin = db.prepare("SELECT stream,json_extract(data,'$.author') author FROM events WHERE id=?")
  const run = db.prepare('SELECT origin_stream,origin_ref FROM runs WHERE owner=? AND run_id=?')
  const head = db.prepare('SELECT max(rowid) AS id FROM reading_items')
  const added = db.prepare(`SELECT DISTINCT stream,session FROM reading_items NOT INDEXED
    WHERE owner=? AND rowid>? AND rowid<=?`)
  const included = new Set<string>()
  let last = 0
  function refresh() {
    const end = Number(head.get()?.id ?? 0)
    if (end === last) return
    for (const row of added.iterate(owner, end < last ? 0 : last, end)) {
      queued.add(String(row.stream))
      queued.add(String(row.session))
      queued.add('session/' + String(row.session))
    }
    last = end
  }
  refresh()
  function permitted(ref: string) {
    if (queued.has(ref) || rooms.get(ref) || store.funnel.isMuted(owner, { stream: ref, sender: ref })) return false
    const parsed = streamSchema.safeParse(ref)
    return brain === 'private' || !parsed.success || sensitivity?.(parsed.data) !== 'l4'
  }
  function reference(ref: string | null | undefined) {
    if (!ref) return true
    const event = origin.get(ref)
    const refs = [ref, event?.stream, event?.author].filter((value): value is string => typeof value === 'string')
    if (!refs.every(permitted)) return false
    for (const item of refs) included.add(item)
    return true
  }
  function trajectory(runId: string) {
    const row = run.get(owner, runId)
    return !row || [row.origin_stream, row.origin_ref].every(item => typeof item !== 'string' || reference(item))
  }
  function signal(record: LearningSignalRecord) {
    if (record.owner !== owner || (brain === 'work' && record.sensitivity === 'l4')) return false
    const parsed = source.safeParse(record.payload)
    if (!parsed.success || !reference(record.scopeKey)) return false
    const { runId, idempotencyKey, ...refs } = parsed.data
    if (!Object.values(refs).every(reference) || (runId && !trajectory(runId))) return false
    if (!idempotencyKey) return true
    const intent = store.outbound.getIntent(owner, idempotencyKey)
    return !!intent && reference(intent.target) &&
      (brain === 'private' || !intent.provenance.some(entry => entry.sensitivity === 'l4'))
  }
  function current() {
    refresh()
    for (const ref of included) if (!permitted(ref)) return false
    return true
  }
  return { reference, trajectory, signal, current }
}

export type NightlyScope = ReturnType<typeof nightlyScope>
