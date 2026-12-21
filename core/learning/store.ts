import type { DatabaseSync } from 'node:sqlite'
import {
  evidenceId, evidenceTier, judgeEvidence, outcomeEvidenceSchema,
  type OutcomeEvidence, type Verdict,
} from '../evidence/outcome.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import {
  learningArtifactBodySchema, learningArtifactId,
  type LearningArtifactBody, type LearningArtifactKind, type LearningArtifactRecord, type LearningArtifactStatus,
} from './artifacts.ts'

export type TaskVerdictState = Verdict['state']

export interface LearningTaskRecord {
  owner: string
  taskId: string
  taskKind: string
  audience: string
  /** Recorded inputs, replayable without touching the live source. */
  input: Record<string, unknown>
  /** Model/agent/runtime chosen for this task, when a bandit picked one. */
  arm: string | null
  verdict: TaskVerdictState
  recordedAt: number
  judgedAt: number | null
}

export interface StoredEvidence {
  evidenceId: string
  taskId: string
  tier: 'machine' | 'behavior' | 'unverified'
  source: string
  observedAt: number
  evidence: OutcomeEvidence
}

type TaskRow = {
  owner: string, task_id: string, task_kind: string, audience: string, input_json: string,
  arm: string | null, verdict: string, recorded_at: number, judged_at: number | null,
}
type EvidenceRow = {
  evidence_id: string, task_id: string, tier: string, source: string, payload_json: string, observed_at: number,
}
type ArtifactRow = {
  owner: string, artifact_id: string, kind: string, topic: string, audience: string, body_json: string,
  source_tasks_json: string, status: string, gate_json: string | null, created_at: number, updated_at: number,
}

function toTask(row: TaskRow): LearningTaskRecord {
  return {
    owner: row.owner, taskId: row.task_id, taskKind: row.task_kind, audience: row.audience,
    input: JSON.parse(row.input_json) as Record<string, unknown>, arm: row.arm,
    verdict: row.verdict as TaskVerdictState, recordedAt: row.recorded_at, judgedAt: row.judged_at,
  }
}

function toArtifact(row: ArtifactRow): LearningArtifactRecord {
  return {
    owner: row.owner, artifactId: row.artifact_id, kind: row.kind as LearningArtifactKind, topic: row.topic,
    audience: row.audience, body: learningArtifactBodySchema.parse(JSON.parse(row.body_json)),
    sourceTasks: JSON.parse(row.source_tasks_json) as string[], status: row.status as LearningArtifactStatus,
    gate: row.gate_json ? JSON.parse(row.gate_json) as Record<string, unknown> : null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

/**
 * Recorded tasks, the evidence that judged them, and the artifacts that lineage justifies.
 * Nothing here decides promotion; it only keeps the facts a gate can be re-run against.
 */
export class LearningLedger {
  private readonly db: DatabaseSync
  private readonly nowMs: () => number

  constructor(db: DatabaseSync, nowMs: () => number = () => Date.now()) {
    this.db = db
    this.nowMs = nowMs
  }

  recordTask(input: {
    owner: string, taskId: string, taskKind: string, audience: string,
    input: Record<string, unknown>, arm?: string, exposedArtifactIds?: readonly string[], nowMs?: number,
  }): LearningTaskRecord {
    const at = input.nowMs ?? this.nowMs()
    return withStoreSavepoint(this.db, () => {
      this.db.prepare(`
        INSERT INTO learning_tasks(owner, task_id, task_kind, audience, input_json, arm, verdict, recorded_at, judged_at)
        VALUES(?, ?, ?, ?, ?, ?, 'unverified', ?, NULL)
        ON CONFLICT(owner, task_id) DO UPDATE SET
          task_kind = excluded.task_kind, audience = excluded.audience,
          input_json = excluded.input_json, arm = excluded.arm
      `).run(input.owner, input.taskId, input.taskKind, input.audience, JSON.stringify(input.input), input.arm ?? null, at)
      for (const artifactId of new Set(input.exposedArtifactIds ?? [])) {
        this.db.prepare(
          'INSERT OR IGNORE INTO learning_exposures(owner, task_id, artifact_id) VALUES(?, ?, ?)',
        ).run(input.owner, input.taskId, artifactId)
      }
      return this.getTask(input.owner, input.taskId)!
    })
  }

  /** Folds new evidence into the task's verdict. Machine failure always wins over a later claim. */
  recordEvidence(owner: string, taskId: string, evidence: readonly OutcomeEvidence[]): Verdict {
    return withStoreSavepoint(this.db, () => {
      if (!this.getTask(owner, taskId)) throw new Error(`Unknown learning task: ${taskId}`)
      for (const raw of evidence) {
        const parsed = outcomeEvidenceSchema.parse(raw)
        this.db.prepare(`
          INSERT OR IGNORE INTO learning_evidence(owner, evidence_id, task_id, kind, tier, source, payload_json, observed_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        `).run(owner, evidenceId(parsed), taskId, parsed.kind, evidenceTier(parsed), parsed.source,
          JSON.stringify(parsed), parsed.observedAt)
      }
      const all = this.evidenceForTask(owner, taskId).map(e => e.evidence)
      const verdict = judgeEvidence(all)
      this.db.prepare('UPDATE learning_tasks SET verdict = ?, judged_at = ? WHERE owner = ? AND task_id = ?')
        .run(verdict.state, this.nowMs(), owner, taskId)
      return verdict
    })
  }

  getTask(owner: string, taskId: string): LearningTaskRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_tasks WHERE owner = ? AND task_id = ?')
      .get(owner, taskId) as TaskRow | undefined
    return row ? toTask(row) : null
  }

  listTasks(owner: string, opts: { taskKind?: string, verdict?: TaskVerdictState, limit?: number } = {}): LearningTaskRecord[] {
    const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)))
    const rows = this.db.prepare(`
      SELECT * FROM learning_tasks
      WHERE owner = ? AND (? IS NULL OR task_kind = ?) AND (? IS NULL OR verdict = ?)
      ORDER BY recorded_at ASC, task_id ASC LIMIT ?
    `).all(owner, opts.taskKind ?? null, opts.taskKind ?? null, opts.verdict ?? null, opts.verdict ?? null, limit) as TaskRow[]
    return rows.map(toTask)
  }

  evidenceForTask(owner: string, taskId: string): StoredEvidence[] {
    const rows = this.db.prepare(
      'SELECT * FROM learning_evidence WHERE owner = ? AND task_id = ? ORDER BY observed_at ASC, evidence_id ASC',
    ).all(owner, taskId) as EvidenceRow[]
    return rows.map(row => ({
      evidenceId: row.evidence_id, taskId: row.task_id, tier: row.tier as StoredEvidence['tier'],
      source: row.source, observedAt: row.observed_at,
      evidence: outcomeEvidenceSchema.parse(JSON.parse(row.payload_json)),
    }))
  }

  /**
   * Distinct machine-evidence sources across the given tasks. Two test runs of the same
   * command at the same commit are one source, not two.
   */
  independentMachineSources(owner: string, taskIds: readonly string[]): string[] {
    const sources = new Set<string>()
    for (const taskId of new Set(taskIds)) {
      for (const row of this.evidenceForTask(owner, taskId)) {
        if (row.tier === 'machine') sources.add(row.source)
      }
    }
    return [...sources].sort()
  }

  exposedArtifacts(owner: string, taskId: string): string[] {
    const rows = this.db.prepare('SELECT artifact_id FROM learning_exposures WHERE owner = ? AND task_id = ?')
      .all(owner, taskId) as Array<{ artifact_id: string }>
    return rows.map(r => r.artifact_id).sort()
  }

  upsertArtifact(input: {
    owner: string, kind: LearningArtifactKind, topic: string, audience: string, body: LearningArtifactBody,
    sourceTasks: readonly string[], status?: LearningArtifactStatus, gate?: Record<string, unknown>, nowMs?: number,
  }): LearningArtifactRecord {
    const body = learningArtifactBodySchema.parse(input.body)
    if (body.kind !== input.kind) throw new Error('Artifact kind and body disagree')
    const artifactId = learningArtifactId({ kind: input.kind, topic: input.topic, audience: input.audience, body })
    const at = input.nowMs ?? this.nowMs()
    return withStoreSavepoint(this.db, () => {
      const existing = this.getArtifact(input.owner, artifactId)
      if (existing && (body.kind === 'rule' || body.kind === 'skill') &&
          (existing.status === 'active' || existing.status === 'retired')) return existing
      const sourceTasks = [...new Set([...(existing?.sourceTasks ?? []), ...input.sourceTasks])].sort()
      this.db.prepare(`
        INSERT INTO learning_artifacts(owner, artifact_id, kind, topic, audience, body_json, source_tasks_json,
          status, gate_json, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, artifact_id) DO UPDATE SET
          body_json = excluded.body_json, source_tasks_json = excluded.source_tasks_json,
          gate_json = COALESCE(excluded.gate_json, learning_artifacts.gate_json), updated_at = excluded.updated_at
      `).run(input.owner, artifactId, input.kind, input.topic, input.audience, JSON.stringify(body),
        JSON.stringify(sourceTasks), existing?.status ?? input.status ?? 'candidate',
        input.gate ? JSON.stringify(input.gate) : null, existing?.createdAt ?? at, at)
      return this.getArtifact(input.owner, artifactId)!
    })
  }

  getArtifact(owner: string, artifactId: string): LearningArtifactRecord | null {
    const row = this.db.prepare('SELECT * FROM learning_artifacts WHERE owner = ? AND artifact_id = ?')
      .get(owner, artifactId) as ArtifactRow | undefined
    return row ? toArtifact(row) : null
  }

  listArtifacts(owner: string, opts: {
    status?: LearningArtifactStatus, kind?: LearningArtifactKind, topic?: string, limit?: number,
  } = {}): LearningArtifactRecord[] {
    const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)))
    const rows = this.db.prepare(`
      SELECT * FROM learning_artifacts
      WHERE owner = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR kind = ?) AND (? IS NULL OR topic = ?)
      ORDER BY topic ASC, created_at ASC, artifact_id ASC LIMIT ?
    `).all(owner, opts.status ?? null, opts.status ?? null, opts.kind ?? null, opts.kind ?? null,
      opts.topic ?? null, opts.topic ?? null, limit) as ArtifactRow[]
    return rows.map(toArtifact)
  }

  /** Status moves belong to a generation; callers outside the generation ledger only set gate results. */
  setArtifactStatus(owner: string, artifactId: string, status: LearningArtifactStatus, nowMs?: number): void {
    this.db.prepare('UPDATE learning_artifacts SET status = ?, updated_at = ? WHERE owner = ? AND artifact_id = ?')
      .run(status, nowMs ?? this.nowMs(), owner, artifactId)
  }

  recordGateResult(owner: string, artifactId: string, gate: Record<string, unknown>, nowMs?: number): void {
    this.db.prepare('UPDATE learning_artifacts SET gate_json = ?, updated_at = ? WHERE owner = ? AND artifact_id = ?')
      .run(JSON.stringify(gate), nowMs ?? this.nowMs(), owner, artifactId)
  }

  bindDecisionRule(owner: string, artifactId: string, ruleId: string): void {
    this.db.prepare(`UPDATE learning_artifacts SET body_json=json_set(body_json, '$.ruleId', ?)
      WHERE owner=? AND artifact_id=? AND kind='rule' AND status='active'`).run(ruleId, owner, artifactId)
  }

  /** Counters stay on the bullet so a harmful item can be demoted without re-deriving the page. */
  bumpBulletCounter(owner: string, artifactId: string, field: 'helpful' | 'harmful', nowMs?: number): LearningArtifactRecord | null {
    return withStoreSavepoint(this.db, () => {
      const existing = this.getArtifact(owner, artifactId)
      if (!existing || existing.body.kind !== 'playbook_bullet') return null
      const body = { ...existing.body, [field]: existing.body[field] + 1 }
      this.db.prepare('UPDATE learning_artifacts SET body_json = ?, updated_at = ? WHERE owner = ? AND artifact_id = ?')
        .run(JSON.stringify(body), nowMs ?? this.nowMs(), owner, artifactId)
      return this.getArtifact(owner, artifactId)
    })
  }

  /** Verified/failed counts per arm, recomputed from the ledger so corrections apply immediately. */
  armStats(owner: string, taskKind: string): Map<string, { wins: number, losses: number }> {
    const rows = this.db.prepare(`
      SELECT arm, verdict, COUNT(*) AS n FROM learning_tasks
      WHERE owner = ? AND task_kind = ? AND arm IS NOT NULL AND verdict IN ('verified', 'failed')
      GROUP BY arm, verdict
    `).all(owner, taskKind) as Array<{ arm: string, verdict: string, n: number }>
    const stats = new Map<string, { wins: number, losses: number }>()
    for (const row of rows) {
      const entry = stats.get(row.arm) ?? { wins: 0, losses: 0 }
      if (row.verdict === 'verified') entry.wins += Number(row.n)
      else entry.losses += Number(row.n)
      stats.set(row.arm, entry)
    }
    return stats
  }

  activeEntryCount(owner: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM learning_artifacts WHERE owner = ? AND status = 'active'")
      .get(owner) as { n: number }
    return Number(row.n)
  }
}
