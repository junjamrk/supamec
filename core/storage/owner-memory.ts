import { ClaimsStore } from '../knowledge/claims-store.ts'
import { brainForMemory, normalizeSensitivity, type BrainKind, type SensitivityLevel } from '../knowledge/trust.ts'
import type { DatabaseSync } from 'node:sqlite'
import { stableId } from './record-keys.ts'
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
  writeCompatMemory?(input: OwnerMemoryWrite): { applied: true, record: OwnerMemoryRecord }
  undoCompatMemory?(owner: string, id: string, at: number): OwnerMemoryRecord | null
  listCompatMemory?(owner: string, opts?: { section?: MemorySection; project?: string; includeReverted?: boolean }): OwnerMemoryRecord[]
}

export type MemorySection = 'user' | 'soul' | 'memory' | 'fact'

export type MemoryOrigin = 'owner_local' | 'im_inferred' | 'agent_inferred' | 'system_observation'

/** Only the owner writes the owner's memory. Any other writer keeps its own note (MemoryRouter.writeNote). */
export interface OwnerMemoryWrite {
  owner: string
  section: MemorySection
  project?: string
  key: string
  value: string
  reason?: string
  sourceRef?: string
  origin: 'owner_local'
  /** The writer's choice. Without it the memory is kept in the private brain. */
  brain?: BrainKind
  at: number
}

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
  /** The brain that keeps it. Rows from before the brains existed do not say. */
  brain?: 'private' | 'work'
  sensitivity?: SensitivityLevel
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
    brain: r.brain === 'work' ? 'work' : 'private',
    sensitivity: normalizeSensitivity(r.sensitivity),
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

  writeMemory(input: OwnerMemoryWrite): { applied: true, record: OwnerMemoryRecord } {
    const project = (input.project ?? 'global').trim() || 'global'
    const key = input.key.trim()
    const value = input.value.trim()
    if (!key || !value) throw new Error('Memory key and value must be non-empty')
    if (this.ownerMemoryWritesRetired || this.memoryRouter) {
      if (this.memoryRouter?.writeCompatMemory) {
        return this.memoryRouter.writeCompatMemory({ ...input, project, key, value })
      }
      const id = stableId('mem', [input.owner, input.section, project, key])
      const sourceRef = input.sourceRef ?? 'owner:local'
      const claimSubject = `${project}:${input.section}:${key}`
      const brain = brainForMemory({ section: input.section, project, brain: input.brain })
      if (this.memoryRouter?.write) {
        void this.memoryRouter.write({
          owner: input.owner,
          brain,
          subjectId: claimSubject,
          predicate: input.section === 'fact' ? 'status_note' : 'preference',
          qualifier: key,
          value,
          sourceRef,
          sourceQuote: input.reason ?? value,
          trustTag: 'owner_verified',
          sensitivity: brain === 'private' ? 'l4' : 'normal',
          at: input.at,
        })
      } else {
        const claims = this.claims()
        if (!claims) throw new Error('Missing claims store')
        withStoreSavepoint(this.db, () => claims.writeCompatibilityRecord({
          owner: input.owner, id, subject: claimSubject, key, value, at: input.at, sourceRef,
          brain,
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
}
