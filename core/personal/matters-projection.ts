import type { DatabaseSync } from 'node:sqlite'
import type { Obligation } from '../domain.ts'
import type { MatterRecord } from '../contracts/plan-to-nine.ts'
import { UnifiedMatterLedger } from './matters.ts'

export type ProjectedMatterObligation = Obligation & {
  owner: string
  project: string
  sourceTitle: { zh: string; en: string }
}

/**
 * Centralized Blocker #6 check: identifies source-backed matter origins whose visibility MUST
 * be gated by live source verification (never leaked through raw unified-matter projections
 * in PersonalLedger, Desk, or cross-app candidate retrieval!).
 */
export function isSourceBackedMatterOrigin(origin: string | null | undefined): boolean {
  return origin === 'chat'
    || origin === 'chat_signals'
    || origin === 'responsibility_loops'
    || origin === 'responsibility'
}

export function getMatterLegacyOrigin(db: DatabaseSync, owner: string, matterId: string): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()) return null
  const row = db.prepare(
    'SELECT legacy_origin FROM matters WHERE owner = ? AND matter_id = ? LIMIT 1',
  ).get(owner, matterId) as { legacy_origin?: string | null } | undefined
  return row?.legacy_origin ?? null
}

export function isNativeMatterVisible(
  db: DatabaseSync,
  owner: string,
  matter: MatterRecord,
  opts: {
    readonly legacyOrigin?: string | null
    readonly isMuted?: (query: { stream?: string | null; sender?: string | null }) => boolean
    readonly allowL4?: boolean
  } = {},
): boolean {
  const origin = opts.legacyOrigin !== undefined ? opts.legacyOrigin : getMatterLegacyOrigin(db, owner, matter.matterId)
  if (isSourceBackedMatterOrigin(origin)) return false
  if (opts.allowL4 === false && matter.category === 'life') return false
  if (opts.isMuted) {
    const streams = [matter.primarySessionId, ...matter.sessionIds].filter((s): s is string => Boolean(s))
    if (streams.some(s => opts.isMuted!({ stream: s }))) return false
    if (matter.counterpartRefs.some(cp => opts.isMuted!({ sender: String(cp) }))) return false
  }
  return true
}

/**
 * C1/E2 (Blocker #8 + Major #10):
 * - Looks up authoritative resolved/terminal statuses in `matters` so legacy chat/responsibility
 *   projections NEVER revive an already-resolved unified matter as pending!
 * - Projects ONLY native / verified unified matters into `PersonalLedger.read()`, NEVER leaking
 *   unverified `chat`/`responsibility_loops` rows when source verification failed or is incomplete!
 */
export function loadResolvedMatterStatuses(
  db: DatabaseSync,
  owner: string,
): Map<string, { status: 'resolved' | 'cancelled' | 'ignored'; resolvedAtMs: number }> {
  const resolved = new Map<string, { status: 'resolved' | 'cancelled' | 'ignored'; resolvedAtMs: number }>()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()) {
    return resolved
  }
  const rows = db.prepare(`
    SELECT matter_id, legacy_id, status, COALESCE(resolved_at_ms, updated_at_ms) AS at_ms
    FROM matters
    WHERE owner = ? AND status IN ('resolved', 'cancelled', 'ignored')
  `).all(owner) as Array<{ matter_id: string; legacy_id: string | null; status: string; at_ms: number }>
  for (const r of rows) {
    const entry = { status: r.status as 'resolved' | 'cancelled' | 'ignored', resolvedAtMs: Number(r.at_ms) }
    resolved.set(String(r.matter_id), entry)
    if (r.legacy_id) resolved.set(String(r.legacy_id), entry)
  }
  return resolved
}

export function listVerifiedNativeMatters(
  db: DatabaseSync,
  owner: string,
  opts: {
    readonly id?: string
    readonly includeResolvedSinceMs: number
    readonly nowMs: number
    readonly seenIds: ReadonlySet<string>
    readonly isMuted?: (query: { stream?: string | null; sender?: string | null }) => boolean
  },
): ProjectedMatterObligation[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matters'").get()) {
    return []
  }
  // Blocker #6 & #8: Distinguish native / external-source matters from source-backed legacy rows
  // (`chat`, `chat_signals`, `responsibility_loops`, `responsibility`) whose visibility is gated by source verification!
  const sourceOriginRows = db.prepare(
    'SELECT matter_id, legacy_origin FROM matters WHERE owner = ?',
  ).all(owner) as Array<{ matter_id: string; legacy_origin: string | null }>
  const originById = new Map(sourceOriginRows.map(r => [String(r.matter_id), r.legacy_origin]))

  const matterLedger = new UnifiedMatterLedger(db, { nowMs: () => opts.nowMs })
  const rawMatters: readonly MatterRecord[] = opts.id
    ? (() => { const m = matterLedger.getMatter(owner, opts.id); return m ? [m] : [] })()
    : matterLedger.listMatters(owner, { includeResolvedSinceMs: opts.includeResolvedSinceMs })

  const projected: ProjectedMatterObligation[] = []
  for (const m of rawMatters) {
    if (opts.seenIds.has(m.matterId)) continue
    if (!isNativeMatterVisible(db, owner, m, { legacyOrigin: originById.get(m.matterId) ?? null, isMuted: opts.isMuted })) {
      continue
    }
    const mappedState: Obligation['state'] =
      m.status === 'resolved' || m.status === 'cancelled' ? 'done'
        : m.status === 'ignored' ? 'ignored'
          : m.status === 'snoozed' ? 'snoozed'
            : m.status === 'waiting_other' ? 'waiting_other'
              : 'pending_me'
    const createdIso = new Date(m.createdAtMs).toISOString()
    const updatedIso = new Date(m.updatedAtMs).toISOString()
    const entityKey = String(m.entityRefs[0] ?? `matter:${m.matterId}`)
    const streamRefs = m.sessionIds.filter(s => s.startsWith('ref:')) as Obligation['streams']
    const evidence = m.evidence.map(ev => ({ kind: 'observation' as const, ref: String(ev.ref) }))
    const priority: 'P0' | 'P1' | 'P2' | 'P3' =
      m.urgency === 'high' ? 'P0' : m.urgency === 'low' ? 'P3' : 'P2'
    const baseFields = {
      id: m.matterId,
      owner,
      project: m.clueFrameId ?? 'default',
      entityKey,
      systemOfRecord: m.sourceIds[0] ?? 'matters',
      sourceTitle: { zh: '事项账本', en: 'Matters' },
      category: m.category === 'life' ? 'life' : 'request',
      direction: (m.status === 'waiting_other' ? 'owed_by_other' : 'owe_other') as Obligation['direction'],
      conclusion: m.title,
      pendingSince: createdIso,
      ...(m.dueAtMs != null ? { dueAt: new Date(m.dueAtMs).toISOString() } : {}),
      priority,
      priorityReason: m.summary || m.title,
      streams: streamRefs,
      evidence,
      history: [{
        state: mappedState,
        occurredAt: m.resolvedAtMs != null ? new Date(m.resolvedAtMs).toISOString() : updatedIso,
        reason: m.summary || m.title,
        evidence,
      }],
    }
    projected.push(
      mappedState === 'done'
        ? { ...baseFields, state: 'done', resolution: { kind: 'manual', ref: m.matterId } }
        : mappedState === 'snoozed'
          ? {
              ...baseFields,
              state: 'snoozed',
              resumeState: 'pending_me',
              until: { time: new Date(m.snoozedUntilMs ?? (opts.nowMs + 3_600_000)).toISOString() },
            }
          : { ...baseFields, state: mappedState },
    )
  }
  return projected
}
