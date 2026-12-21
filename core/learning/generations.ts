import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import type { LearningArtifactRecord } from './artifacts.ts'
import { requireSkillReplay, type SkillReplay } from './replay-coordinator.ts'
import type { LearningLedger, StoredEvidence } from './store.ts'

/** A generation may retire at most this share of the active set on evidence alone. */
export const SHRINK_FLOOR_RATIO = 0.2
/** Publishing is rate limited so a bad night cannot rewrite everything. */
export const PUBLISH_VALVE_WINDOW_MS = 3_600_000
export const PUBLISH_VALVE_MAX = 3
/** One-click undo stays available for 30 days. */
export const ROLLBACK_WINDOW_MS = 30 * 86_400_000

export interface GenerationRecord {
  owner: string
  seq: number
  generationId: string
  parentSeq: number | null
  action: 'publish' | 'rollback'
  reason: string
  added: string[]
  removed: string[]
  evidenceIds: string[]
  revertsSeq: number | null
  revertedBySeq: number | null
  entryCount: number
  createdAt: number
}

type GenerationRow = {
  owner: string, seq: number, generation_id: string, parent_seq: number | null, action: string, reason: string,
  added_json: string, removed_json: string, evidence_json: string, reverts_seq: number | null,
  reverted_by_seq: number | null, entry_count: number, created_at: number,
}

function toGeneration(row: GenerationRow): GenerationRecord {
  return {
    owner: row.owner, seq: row.seq, generationId: row.generation_id, parentSeq: row.parent_seq,
    action: row.action as GenerationRecord['action'], reason: row.reason,
    added: JSON.parse(row.added_json) as string[], removed: JSON.parse(row.removed_json) as string[],
    evidenceIds: JSON.parse(row.evidence_json) as string[], revertsSeq: row.reverts_seq,
    revertedBySeq: row.reverted_by_seq, entryCount: row.entry_count, createdAt: row.created_at,
  }
}

export class LearningGenerationError extends Error {
  readonly code: 'valve' | 'shrink_floor' | 'unknown_artifact' | 'unknown_generation' | 'expired' | 'already_reverted' | 'empty'
  constructor(code: LearningGenerationError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface LineageView {
  generation: GenerationRecord
  artifacts: LearningArtifactRecord[]
  evidence: StoredEvidence[]
}

export interface GenerationPublication {
  publish(generation: GenerationRecord, replay?: SkillReplay): void
  rollback(generation: GenerationRecord, nowMs: number): void
  isWithdrawn(generation: GenerationRecord): boolean
}

/**
 * Every published change is a generation with a parent, a diff and the evidence ids behind
 * it. Nothing is approved by a human and nothing is irreversible: a generation can always be
 * inspected, and rolled back within its window.
 */
export class GenerationLedger {
  private readonly db: DatabaseSync
  private readonly ledger: LearningLedger
  private readonly nowMs: () => number
  #publication?: GenerationPublication

  constructor(db: DatabaseSync, ledger: LearningLedger, nowMs: () => number = () => Date.now()) {
    this.db = db
    this.ledger = ledger
    this.nowMs = nowMs
  }

  bindPublication(publication: GenerationPublication): void {
    if (this.#publication) throw new Error('Publication already bound')
    this.#publication = publication
  }

  private head(owner: string): GenerationRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_generations WHERE owner = ? ORDER BY seq DESC LIMIT 1')
      .get(owner) as GenerationRow | undefined
    return row ? toGeneration(row) : null
  }

  private insert(input: Omit<GenerationRecord, 'generationId'> & { generationId?: string }): GenerationRecord {
    const generationId = input.generationId ?? `gen_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO learning_generations(owner, seq, generation_id, parent_seq, action, reason, added_json,
        removed_json, evidence_json, reverts_seq, reverted_by_seq, entry_count, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(input.owner, input.seq, generationId, input.parentSeq, input.action, input.reason,
      JSON.stringify(input.added), JSON.stringify(input.removed), JSON.stringify(input.evidenceIds),
      input.revertsSeq, input.entryCount, input.createdAt)
    return { ...input, generationId }
  }

  private requireArtifacts(owner: string, ids: readonly string[]): LearningArtifactRecord[] {
    return ids.map((artifactId) => {
      const artifact = this.ledger.getArtifact(owner, artifactId)
      if (!artifact) throw new LearningGenerationError('unknown_artifact', `Unknown learned artifact: ${artifactId}`)
      return artifact
    })
  }

  private machineEvidenceIds(owner: string, ids: readonly string[]): string[] {
    const found: string[] = []
    for (const evidenceId of new Set(ids)) {
      const row = this.db.prepare(
        "SELECT evidence_id FROM learning_evidence WHERE owner = ? AND evidence_id = ? AND tier = 'machine'",
      ).get(owner, evidenceId) as { evidence_id?: string } | undefined
      if (row?.evidence_id) found.push(row.evidence_id)
    }
    return found.sort()
  }

  publish(input: {
    owner: string
    added?: readonly string[]
    removed?: readonly string[]
    evidenceIds?: readonly string[]
    skill?: SkillReplay
    reason: string
    nowMs?: number
  }): GenerationRecord {
    const at = input.nowMs ?? this.nowMs()
    const owner = input.owner
    const added = [...new Set(input.added ?? [])].sort()
    const removed = [...new Set(input.removed ?? [])].sort().filter(id => !added.includes(id))
    if (added.length === 0 && removed.length === 0) {
      throw new LearningGenerationError('empty', 'A generation must add or remove at least one artifact')
    }
    return withStoreSavepoint(this.db, () => {
      const recent = this.db.prepare(
        "SELECT COUNT(*) AS n FROM learning_generations WHERE owner = ? AND action = 'publish' AND created_at > ?",
      ).get(owner, at - PUBLISH_VALVE_WINDOW_MS) as { n: number }
      if (Number(recent.n) >= PUBLISH_VALVE_MAX) {
        throw new LearningGenerationError('valve', `Publish valve: ${PUBLISH_VALVE_MAX} generations per hour`)
      }
      const artifacts = this.requireArtifacts(owner, [...added, ...removed])
      if (artifacts.some(a => a.kind === 'skill')) requireSkillReplay(this, input.skill)
      const activeBefore = this.ledger.activeEntryCount(owner)
      const allowance = Math.floor(activeBefore * SHRINK_FLOOR_RATIO)
      const evidenceIds = this.machineEvidenceIds(owner, input.evidenceIds ?? [])
      if (removed.length > allowance && evidenceIds.length === 0) {
        throw new LearningGenerationError(
          'shrink_floor',
          `Shrink floor: dropping ${removed.length} of ${activeBefore} entries needs machine evidence (free allowance ${allowance})`,
        )
      }
      for (const artifactId of added) this.ledger.setArtifactStatus(owner, artifactId, 'active', at)
      for (const artifactId of removed) this.ledger.setArtifactStatus(owner, artifactId, 'retired', at)
      const parent = this.head(owner)
      const generation = this.insert({
        owner, seq: (parent?.seq ?? 0) + 1, parentSeq: parent?.seq ?? null, action: 'publish',
        reason: input.reason.slice(0, 400), added, removed, evidenceIds, revertsSeq: null, revertedBySeq: null,
        entryCount: this.ledger.activeEntryCount(owner), createdAt: at,
      })
      this.#publication?.publish(generation, input.skill)
      return generation
    })
  }

  /** Inverts a generation's diff. The undo is itself a generation, so history never shrinks. */
  rollback(input: { owner: string, generationId: string, reason: string, nowMs?: number }): GenerationRecord {
    const at = input.nowMs ?? this.nowMs()
    return withStoreSavepoint(this.db, () => {
      const target = this.get(input.owner, input.generationId)
      if (!target) throw new LearningGenerationError('unknown_generation', `Unknown generation: ${input.generationId}`)
      if (target.action === 'rollback' || target.revertedBySeq !== null) {
        throw new LearningGenerationError('already_reverted', `Generation already rolled back: ${input.generationId}`)
      }
      if (at - target.createdAt > ROLLBACK_WINDOW_MS && !this.#publication?.isWithdrawn(target)) {
        throw new LearningGenerationError('expired', `Rollback window of 30 days expired for ${input.generationId}`)
      }
      for (const artifactId of target.added) this.ledger.setArtifactStatus(input.owner, artifactId, 'retired', at)
      for (const artifactId of target.removed) this.ledger.setArtifactStatus(input.owner, artifactId, 'active', at)
      const parent = this.head(input.owner)
      const generation = this.insert({
        owner: input.owner, seq: (parent?.seq ?? 0) + 1, parentSeq: parent?.seq ?? null, action: 'rollback',
        reason: input.reason.slice(0, 400), added: target.removed, removed: target.added,
        evidenceIds: target.evidenceIds, revertsSeq: target.seq, revertedBySeq: null,
        entryCount: this.ledger.activeEntryCount(input.owner), createdAt: at,
      })
      this.db.prepare('UPDATE learning_generations SET reverted_by_seq = ? WHERE owner = ? AND seq = ?')
        .run(generation.seq, input.owner, target.seq)
      if (!this.#publication && target.added.some(id => this.ledger.getArtifact(input.owner, id)?.gate?.revision)) {
        throw new LearningGenerationError('unknown_artifact', 'Skill publisher unavailable')
      }
      this.#publication?.rollback(target, at)
      return generation
    })
  }

  get(owner: string, generationId: string): GenerationRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_generations WHERE owner = ? AND generation_id = ?')
      .get(owner, generationId) as GenerationRow | undefined
    return row ? toGeneration(row) : null
  }

  list(owner: string, opts: { limit?: number } = {}): GenerationRecord[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 50)))
    const rows = this.db.prepare('SELECT * FROM learning_generations WHERE owner = ? ORDER BY seq DESC LIMIT ?')
      .all(owner, limit) as GenerationRow[]
    return rows.map(toGeneration)
  }

  /** Full lineage of one generation: its artifacts and the evidence rows those artifacts cite. */
  lineage(owner: string, generationId: string): LineageView | null {
    const generation = this.get(owner, generationId)
    if (!generation) return null
    const artifacts = [...generation.added, ...generation.removed]
      .map(artifactId => this.ledger.getArtifact(owner, artifactId))
      .filter((artifact): artifact is LearningArtifactRecord => artifact !== null)
    const seen = new Set<string>()
    const evidence: StoredEvidence[] = []
    for (const artifact of artifacts) {
      for (const taskId of artifact.sourceTasks) {
        for (const row of this.ledger.evidenceForTask(owner, taskId)) {
          if (seen.has(row.evidenceId)) continue
          seen.add(row.evidenceId)
          evidence.push(row)
        }
      }
    }
    return { generation, artifacts, evidence }
  }

  canRollback(generation: GenerationRecord, nowMs?: number): boolean {
    return generation.action === 'publish' && generation.revertedBySeq === null && (nowMs ?? this.nowMs()) - generation.createdAt <= ROLLBACK_WINDOW_MS
  }
}
