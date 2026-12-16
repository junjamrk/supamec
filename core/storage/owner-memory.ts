import { randomUUID } from 'node:crypto'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { stableId } from './record-keys.ts'
import { ensureReviewLearningsOriginSupport } from './migrations/index.ts'
import { withStoreSavepoint } from './savepoint.ts'

export interface SuperAgentMemoryRouterPort {
  write?(input: {
    owner: string
    brain: 'private' | 'work'
    subjectId: string
    predicate: string
    qualifier?: string
    value: unknown
    sourceRef: string
    sourceQuote?: string
    trustTag?: string
    sensitivity?: string
    at?: number
  }): unknown
  writeCompatMemory?(input: {
    owner: string
    section: MemorySection
    project?: string
    key: string
    value: string
    reason?: string
    sourceRef?: string
    origin: MemoryOrigin
    at: number
  }): { applied: true, record: OwnerMemoryRecord } | { applied: false, proposal: ReviewLearningRecord }
  undoCompatMemory?(owner: string, id: string, at: number): OwnerMemoryRecord | null
  listCompatMemory?(owner: string, opts?: { section?: MemorySection; project?: string; includeReverted?: boolean }): OwnerMemoryRecord[]
}

export type MemorySection = 'user' | 'soul' | 'memory' | 'fact'

export type MemoryOrigin = 'owner_local' | 'im_inferred' | 'agent_inferred' | 'system_observation'

export interface OwnerMemoryRecord {
  id: string
  owner: string
  section: MemorySection
  project: string
  key: string
  value: string
  revision: number
  status: 'active' | 'reverted'
  sourceRef: string
  updatedAt: number
}

export interface ReviewLearningRecord {
  id: string
  owner: string
  section: MemorySection
  project: string
  key: string
  proposedValue: string
  reason: string
  sourceRef: string
  origin: MemoryOrigin
  status: 'pending' | 'accepted' | 'note_only' | 'dismissed'
  createdAt: number
  decidedAt: number | null
}

function mapClaimAsMemory(r: Record<string, unknown>, explicitId?: string): OwnerMemoryRecord {
  const subjectParts = String(r.subject_id ?? 'global').split(':')
  const project = subjectParts[0] || 'global'
  const rawSec = subjectParts[1]
  const section: MemorySection =
    rawSec === 'user' || rawSec === 'soul' || rawSec === 'memory' || rawSec === 'fact'
      ? rawSec
      : String(r.brain) === 'private' ? 'user' : 'fact'
  let val = String(r.value_json ?? '')
  try {
    const parsed = JSON.parse(val)
    val = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
  } catch { /* keep raw */ }
  const claimId = String(r.claim_id)
  const id = explicitId ?? (claimId.startsWith('claim_') ? claimId.slice(6) : claimId)
  return {
    id,
    owner: String(r.owner),
    section,
    project,
    key: String(r.qualifier || r.predicate),
    value: val,
    revision: 1,
    status: String(r.status) === 'retracted' || String(r.status) === 'superseded' ? 'reverted' : 'active',
    sourceRef: String(r.source_ref ?? ''),
    updatedAt: Date.parse(String(r.t_recorded_at ?? '')) || 0,
  }
}

function mapMemory(r: Record<string, unknown>): OwnerMemoryRecord {
  return {
    id: String(r.id),
    owner: String(r.owner),
    section: String(r.section) as MemorySection,
    project: String(r.project),
    key: String(r.key),
    value: String(r.value),
    revision: Number(r.revision),
    status: String(r.status) as 'active' | 'reverted',
    sourceRef: String(r.source_ref),
    updatedAt: Number(r.updated_at),
  }
}

function mapLearning(r: Record<string, unknown>): ReviewLearningRecord {
  return {
    id: String(r.id),
    owner: String(r.owner),
    section: String(r.section) as MemorySection,
    project: String(r.project),
    key: String(r.key),
    proposedValue: String(r.proposed_value),
    reason: String(r.reason),
    sourceRef: String(r.source_ref),
    origin: String(r.origin) as MemoryOrigin,
    status: String(r.status) as ReviewLearningRecord['status'],
    createdAt: Number(r.created_at),
    decidedAt: r.decided_at == null ? null : Number(r.decided_at),
  }
}

export class OwnerMemoryStore {
  private memoryRouter: SuperAgentMemoryRouterPort | null = null
  private ownerMemoryWritesRetired = false
  private readonly db: DatabaseSync

  private readonly sharedClaims: ClaimsStore | undefined

  /** `claims` is the Store's shared instance, so compatibility writes fire the same change hooks. */
  constructor(db: DatabaseSync, claims?: ClaimsStore) {
    this.db = db
    this.sharedClaims = claims
  }

  private claims(): ClaimsStore | undefined {
    return this.sharedClaims ?? ClaimsStore.openExisting(this.db)
  }

  attachMemoryRouter(router: SuperAgentMemoryRouterPort | null, options: { retireOwnerMemoryWrites?: boolean } = {}): void {
    this.memoryRouter = router
    if (options.retireOwnerMemoryWrites !== undefined) {
      this.ownerMemoryWritesRetired = options.retireOwnerMemoryWrites
    } else if (router) {
      this.ownerMemoryWritesRetired = true
    }
  }

  retireOwnerMemoryWrites(retired = true): void {
    this.ownerMemoryWritesRetired = retired
  }

  isOwnerMemoryWritesRetired(): boolean {
    return this.ownerMemoryWritesRetired
  }



  getLearning(owner: string, id: string): ReviewLearningRecord | null {
    const r = this.db.prepare('SELECT * FROM review_learnings WHERE owner=? AND id=?').get(owner, id)
    return r ? mapLearning(r) : null
  }

  listLearnings(owner: string, status: ReviewLearningRecord['status'] | 'all' = 'pending'): ReviewLearningRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM review_learnings
      WHERE owner = ? AND (? = 'all' OR status = ?)
      ORDER BY created_at DESC LIMIT 200
    `).all(owner, status, status)
    return rows.map(r => mapLearning(r))
  }

  proposeLearning(
    input: {
      owner: string
      section: MemorySection
      project?: string
      key: string
      proposedValue: string
      reason: string
      sourceRef: string
      origin: MemoryOrigin
      at: number
    },
  ): ReviewLearningRecord {
    if (input.origin === 'agent_inferred') {
      ensureReviewLearningsOriginSupport(this.db)
    }
    const id = `lrn_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const project = (input.project ?? 'global').trim() || 'global'
    this.db.prepare(`
      INSERT INTO review_learnings(id, owner, section, project, key, proposed_value, reason, source_ref, origin, status, created_at, decided_at)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,NULL)
    `).run(id, input.owner, input.section, project, input.key.trim(), input.proposedValue.trim(),
      input.reason.trim(), input.sourceRef.trim(), input.origin, input.at)
    return this.getLearning(input.owner, id)!
  }

  getMemory(owner: string, id: string): OwnerMemoryRecord | null {
    if (this.ownerMemoryWritesRetired || this.memoryRouter) {
      if (this.memoryRouter?.listCompatMemory) {
        return this.memoryRouter.listCompatMemory(owner, { includeReverted: true }).find(m => m.id === id) ?? null
      }
      const r = this.claims()?.compatibilityRecord(owner, id)
      return r ? mapClaimAsMemory(r, id) : null
    }
    const r = this.db.prepare('SELECT * FROM owner_memory WHERE owner=? AND id=?').get(owner, id)
    return r ? mapMemory(r) : null
  }

  listMemory(
    owner: string,
    opts: { section?: MemorySection, project?: string, includeReverted?: boolean } = {},
  ): OwnerMemoryRecord[] {
    if (this.ownerMemoryWritesRetired || this.memoryRouter) {
      if (this.memoryRouter?.listCompatMemory) {
        return this.memoryRouter.listCompatMemory(owner, opts)
      }
      const rows = this.claims()?.compatibilityRecords(owner, opts.includeReverted ?? false) ?? []
      return rows
        .map(r => mapClaimAsMemory(r))
        .filter(m => (!opts.section || m.section === opts.section) && (!opts.project || m.project === opts.project || m.project === 'global'))
    }
    const rows = this.db.prepare(`
      SELECT * FROM owner_memory
      WHERE owner = ?
        AND (? IS NULL OR section = ?)
        AND (? IS NULL OR project = ? OR project = 'global')
        AND (? = 1 OR status = 'active')
      ORDER BY section, project, key
    `).all(owner, opts.section ?? null, opts.section ?? null, opts.project ?? null, opts.project ?? null, opts.includeReverted ? 1 : 0)
    return rows.map(r => mapMemory(r))
  }

  writeMemory(
    input: {
      owner: string
      section: MemorySection
      project?: string
      key: string
      value: string
      reason?: string
      sourceRef?: string
      origin: MemoryOrigin
      at: number
    },
  ): { applied: true, record: OwnerMemoryRecord } | { applied: false, proposal: ReviewLearningRecord } {
    const project = (input.project ?? 'global').trim() || 'global'
    const key = input.key.trim()
    const value = input.value.trim()
    if (!key || !value) throw new Error('Memory key and value must be non-empty')
    if (input.origin !== 'owner_local') {
      const proposal = this.proposeLearning({
        owner: input.owner,
        section: input.section,
        project,
        key,
        proposedValue: value,
        reason: input.reason ?? '从消息上下文推断的候选偏好/事实（需本人确认后生效）',
        sourceRef: input.sourceRef ?? 'im:inferred',
        origin: input.origin,
        at: input.at,
      })
      return { applied: false, proposal }
    }
    if (this.ownerMemoryWritesRetired || this.memoryRouter) {
      if (this.memoryRouter?.writeCompatMemory) {
        return this.memoryRouter.writeCompatMemory({ ...input, project, key, value })
      }
      const id = stableId('mem', [input.owner, input.section, project, key])
      const sourceRef = input.sourceRef ?? 'owner:local'
      const claimSubject = `${project}:${input.section}:${key}`
      if (this.memoryRouter?.write) {
        void this.memoryRouter.write({
          owner: input.owner,
          brain: input.section === 'user' || input.section === 'soul' ? 'private' : 'work',
          subjectId: claimSubject,
          predicate: input.section === 'fact' ? 'status_note' : 'preference',
          qualifier: key,
          value,
          sourceRef,
          sourceQuote: input.reason ?? value,
          trustTag: 'owner_verified',
          sensitivity: input.section === 'user' || input.section === 'soul' ? 'l4' : 'normal',
          at: input.at,
        })
      } else {
        const claims = this.claims()
        if (!claims) throw new Error('Missing claims store')
        withStoreSavepoint(this.db, () => claims.writeCompatibilityRecord({
          owner: input.owner, id, subject: claimSubject, key, value, at: input.at, sourceRef,
          brain: input.section === 'user' || input.section === 'soul' ? 'private' : 'work',
          predicate: input.section === 'fact' ? 'status_note' : 'preference',
          quote: input.reason ?? value,
        }))
      }
      return {
        applied: true as const,
        record: {
          id,
          owner: input.owner,
          section: input.section,
          project,
          key,
          value,
          revision: 1,
          status: 'active',
          sourceRef,
          updatedAt: input.at,
        },
      }
    }
    return withStoreSavepoint(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM owner_memory WHERE owner=? AND section=? AND project=? AND key=?')
        .get(input.owner, input.section, project, key)
      const id = existing ? String(existing.id) : stableId('mem', [input.owner, input.section, project, key])
      const revision = existing ? Number(existing.revision) + 1 : 1
      const sourceRef = input.sourceRef ?? 'owner:local'
      if (existing) {
        this.db.prepare(`
          UPDATE owner_memory SET value=?, revision=?, status='active', source_ref=?, updated_at=? WHERE id=?
        `).run(value, revision, sourceRef, input.at, id)
      } else {
        this.db.prepare(`
          INSERT INTO owner_memory(id, owner, section, project, key, value, revision, status, source_ref, updated_at)
          VALUES (?,?,?,?,?,?,1,'active',?,?)
        `).run(id, input.owner, input.section, project, key, value, sourceRef, input.at)
      }
      this.db.prepare(`
        INSERT INTO owner_memory_revisions(memory_id, revision, value, status, reason, source_ref, recorded_at)
        VALUES (?,?,?,'active',?,?,?)
      `).run(id, revision, value, input.reason ?? '', sourceRef, input.at)
      return { applied: true as const, record: this.getMemory(input.owner, id)! }
    })
  }

  undoMemory(owner: string, id: string, at: number): OwnerMemoryRecord | null {
    if (this.ownerMemoryWritesRetired || this.memoryRouter) {
      if (this.memoryRouter?.undoCompatMemory) {
        return this.memoryRouter.undoCompatMemory(owner, id, at)
      }
      return withStoreSavepoint(this.db, () => {
        const claims = this.claims()
        const row = claims?.compatibilityRecord(owner, id, true)
        if (!row || !claims) return null
        claims.retractClaim(owner, String(row.claim_id), { atIso: new Date(at).toISOString(), readdBlockedDays: 0 })
        let parsedVal = String(row.value_json ?? '')
        try {
          const decoded = JSON.parse(parsedVal)
          parsedVal = typeof decoded === 'string' ? decoded : JSON.stringify(decoded)
        } catch {
          // Keep raw text fallback
        }
        return {
          id,
          owner,
          section: String(row.brain) === 'private' ? 'user' : 'fact',
          project: String(row.subject_id).split(':')[0] || 'global',
          key: String(row.qualifier || row.predicate),
          value: parsedVal,
          revision: 2,
          status: 'reverted',
          sourceRef: 'owner:undo',
          updatedAt: at,
        }
      })
    }
    return withStoreSavepoint(this.db, () => {
      const current = this.getMemory(owner, id)
      if (!current) return null
      const prev = this.db.prepare(`
        SELECT value, status FROM owner_memory_revisions
        WHERE memory_id = ? AND revision < ? ORDER BY revision DESC LIMIT 1
      `).get(id, current.revision)
      const nextRev = current.revision + 1
      const nextValue = prev ? String(prev.value) : current.value
      const nextStatus: 'active' | 'reverted' = prev ? (String(prev.status) as 'active' | 'reverted') : 'reverted'
      this.db.prepare('UPDATE owner_memory SET value=?, revision=?, status=?, updated_at=? WHERE id=?')
        .run(nextValue, nextRev, nextStatus, at, id)
      this.db.prepare(`
        INSERT INTO owner_memory_revisions(memory_id, revision, value, status, reason, source_ref, recorded_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(id, nextRev, nextValue, nextStatus, `undo revision ${current.revision}`, 'owner:undo', at)
      return this.getMemory(owner, id)
    })
  }

  decideLearning(
    owner: string,
    id: string,
    decision: 'accept' | 'note_only' | 'dismiss',
    at: number,
  ): { learning: ReviewLearningRecord, memory?: OwnerMemoryRecord } | null {
    return withStoreSavepoint(this.db, () => {
      const item = this.getLearning(owner, id)
      if (!item || item.status !== 'pending') return null
      const status: ReviewLearningRecord['status'] =
        decision === 'accept' ? 'accepted' : decision === 'note_only' ? 'note_only' : 'dismissed'
      this.db.prepare('UPDATE review_learnings SET status=?, decided_at=? WHERE owner=? AND id=?')
        .run(status, at, owner, id)
      let memory: OwnerMemoryRecord | undefined
      if (decision === 'accept' || decision === 'note_only') {
        const res = this.writeMemory({
          owner,
          section: decision === 'note_only' ? 'memory' : item.section,
          project: item.project,
          key: item.key,
          value: item.proposedValue,
          reason: `Approved from review_learnings/${id}: ${item.reason}`,
          sourceRef: item.sourceRef,
          origin: 'owner_local',
          at,
        })
        if (res.applied) memory = res.record
      }
      return { learning: this.getLearning(owner, id)!, ...(memory ? { memory } : {}) }
    })
  }
}
