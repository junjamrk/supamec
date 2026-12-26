import { z } from 'zod'
import { isLocalOnlyStream } from '../connectors/local-only.ts'
import { streamSchema, type Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { LearningSignalRecord } from './claims-store.ts'
import { forgottenSourceToken, isContentOrSlugTombstoned } from './claims-store/mutations.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'

const source = z.object({
  runId: z.string().nullish(),
  idempotencyKey: z.string().nullish(),
  stream: z.string().nullish(),
  sessionId: z.string().nullish(),
  eventId: z.string().nullish(),
  sourceRef: z.string().nullish(),
})

export const texts = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(texts) : []

/** Whether this agent session has read something private, which raises its level for good. */
export const isPrivateSession = (store: Store, sessionId: string) => store.harness.getSession(sessionId)?.maxSensitivity === 'l4'

// The queue alone can authorize conversation text. A nightly job has neither the
// connector's message grant nor a reservation against that conversation's lane.
export function nightlyScope(
  store: Store, owner: string, brain: BrainKind, sensitivity?: (stream: Ref) => SensitivityLevel, nowMs = Date.now(),
) {
  const db = store.rawDb
  const nowIso = new Date(nowMs).toISOString()
  const forgottenSource = db.prepare(`SELECT 1 FROM memory_forget_tombstones WHERE owner=? AND normalized_token=? AND readd_blocked_until>?
    AND EXISTS (SELECT 1 FROM json_each(brains_json) WHERE value=?)`)
  const origin = db.prepare("SELECT stream,json_extract(data,'$.author') author FROM events WHERE id=?")
  const run = db.prepare('SELECT origin_stream,origin_ref FROM runs WHERE owner=? AND run_id=?')
  const included = new Set<string>()
  function permitted(ref: string) {
    if (store.funnel.isMuted(owner, { stream: ref, sender: ref })) return false
    if (forgottenSource.get(owner, forgottenSourceToken(ref), nowIso, brain)) return false
    if (brain === 'private') return true
    // An issue or a person of a source kept on this Mac has no conversation to look up.
    if (isLocalOnlyStream(db, owner, ref)) return false
    const parsed = streamSchema.safeParse(ref)
    return !parsed.success || sensitivity?.(parsed.data) !== 'l4'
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
    if (!parsed.success || forgotten(record.payload) || !reference(record.scopeKey)) return false
    const { runId, idempotencyKey, ...refs } = parsed.data
    if (!Object.values(refs).every(reference) || (runId && !trajectory(runId))) return false
    if (brain === 'work' && refs.sessionId && isPrivateSession(store, refs.sessionId)) return false
    if (!idempotencyKey) return true
    const intent = store.outbound.getIntent(owner, idempotencyKey)
    return !!intent && reference(intent.target) &&
      (brain === 'private' || !intent.provenance.some(entry => entry.sensitivity === 'l4'))
  }
  /** Whether any text of this record states something the owner forgot. */
  function forgotten(record: unknown) {
    return isContentOrSlugTombstoned(db, owner, brain, { text: texts(record).join('\n'), nowIso })
  }
  function current() {
    for (const ref of included) if (!permitted(ref)) return false
    return true
  }
  return { reference, trajectory, signal, forgotten, current }
}

export type NightlyScope = ReturnType<typeof nightlyScope>
