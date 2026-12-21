import type { DatabaseSync } from 'node:sqlite'
import type { OutcomeEvidence, Verdict } from '../evidence/outcome.ts'
import type { LearningArtifactBody, LearningArtifactKind, LearningArtifactRecord } from './artifacts.ts'
import { GenerationLedger, type GenerationRecord, type LineageView } from './generations.ts'
import { renderLearningTopicPage, type LearningTopicPage } from './pages.ts'
import { runPromotionGate, type PromotionGateResult } from './promotion.ts'
import type { CounterfactualRunner, ReplayCase } from './replay.ts'
import { requireSkillReplay, type SkillReplay } from './replay-coordinator.ts'
import { selectRoutingArm, type ArmChoice } from './bandit.ts'
import { LearningLedger } from './store.ts'
import type { VerificationTarget, VerifierRegistry } from './verifiers.ts'

/** Narrow view of `DualBrainKB.writePage` so learning never reaches into the knowledge base itself. */
export interface LearningPagePort {
  writePage(input: {
    brain: 'work' | 'private'
    slug: string
    title?: string
    compiledTruth?: string
    timelineEntry?: string
    appendTimeline?: boolean
    trustTag?: 'agent_dreamed'
    sensitivity?: 'normal' | 'l4'
    sourceRef?: string
    nowMs?: number
  }): unknown
}

export interface LearningServiceDeps {
  db: DatabaseSync
  nowMs?: () => number
  verifiers?: VerifierRegistry
  pagePort?: LearningPagePort
}

export interface PromoteResult {
  gate: PromotionGateResult
  generation: GenerationRecord | null
  page: LearningTopicPage | null
}

/**
 * One entry point for learning from verified outcomes: record a task, attach the evidence a
 * host verifier found, propose artifacts, and publish only what a replay-gated SPRT accepts.
 */
export class LearningService {
  readonly ledger: LearningLedger
  readonly generations: GenerationLedger
  private readonly verifiers?: VerifierRegistry
  private readonly pagePort?: LearningPagePort
  private readonly nowMs: () => number

  constructor(deps: LearningServiceDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now())
    this.ledger = new LearningLedger(deps.db, this.nowMs)
    this.generations = new GenerationLedger(deps.db, this.ledger, this.nowMs)
    this.verifiers = deps.verifiers
    this.pagePort = deps.pagePort
  }

  /** Runs the registered verifier for the task's kind. No verifier means no evidence and no learning. */
  async verifyAndRecord(owner: string, target: VerificationTarget): Promise<Verdict | null> {
    if (!this.verifiers) return null
    const evidence = await this.verifiers.verify(target)
    if (evidence.length === 0) return null
    return this.ledger.recordEvidence(owner, target.subject, evidence)
  }

  recordEvidence(owner: string, taskId: string, evidence: readonly OutcomeEvidence[]): Verdict {
    return this.ledger.recordEvidence(owner, taskId, evidence)
  }

  propose(input: {
    owner: string
    kind: LearningArtifactKind
    topic: string
    audience: string
    body: LearningArtifactBody
    sourceTasks: readonly string[]
    nowMs?: number
  }): LearningArtifactRecord {
    return this.ledger.upsertArtifact({ ...input, status: 'candidate' })
  }

  route(input: { owner: string, taskKind: string, arms: readonly string[], random?: () => number }): ArmChoice {
    return selectRoutingArm({ ledger: this.ledger, ...input })
  }

  /**
   * Gates a candidate and, when it passes, publishes it as a new generation. There is no human
   * approval step: the gate is the approval, and the generation is the undo.
   */
  async promote(input: {
    owner: string
    artifactId: string
    run?: CounterfactualRunner
    cases?: readonly ReplayCase[]
    skill?: SkillReplay
    reason?: string
    nowMs?: number
  }): Promise<PromoteResult> {
    const artifact = this.ledger.getArtifact(input.owner, input.artifactId)
    if (!artifact) throw new Error(`Unknown learned artifact: ${input.artifactId}`)
    if (artifact.kind === 'skill') throw new Error('Skill publication requires a replayed rule')
    if (input.skill) requireSkillReplay(this.generations, input.skill)
    const companion = input.skill && this.ledger.getArtifact(input.owner, input.skill.artifactId)
    if (input.skill && (!companion || companion.kind !== 'skill' || artifact.kind !== 'rule' ||
        companion.topic !== artifact.topic || companion.audience !== artifact.audience)) {
      throw new Error('Unbound skill and rule')
    }
    const candidates = companion ? [artifact, companion] : [artifact]
    if (candidates.some(a => a.status === 'active' || a.status === 'retired')) {
      throw new Error('A published revision cannot be proposed again')
    }
    const gate = await runPromotionGate({
      ledger: this.ledger, artifact,
      ...(input.run ? { run: input.run } : {}),
      ...(input.cases ? { cases: input.cases, maxCases: input.cases.length } : {}),
      ...(input.skill ? { skillGate: input.skill.gate } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    })
    if (companion && input.skill) {
      this.ledger.recordGateResult(input.owner, companion.artifactId, {
        promoted: gate.promoted, reason: gate.reason, replay: input.skill.gate, sources: gate.independentSources,
        sprt: input.skill.gate.sprt, checkedAt: input.nowMs ?? this.nowMs(),
      }, input.nowMs)
    }
    if (!gate.promoted) {
      const status = companion && !gate.replay?.losses && gate.sprt?.decision !== 'reject' ? 'candidate' : 'rejected'
      for (const candidate of candidates) this.ledger.setArtifactStatus(input.owner, candidate.artifactId, status, input.nowMs)
      return { gate, generation: null, page: null }
    }
    const evidenceIds = artifact.sourceTasks
      .flatMap(taskId => this.ledger.evidenceForTask(input.owner, taskId))
      .filter(row => row.tier === 'machine')
      .map(row => row.evidenceId)
    let generation: GenerationRecord
    try {
      generation = this.generations.publish({
        owner: input.owner, added: candidates.map(a => a.artifactId), evidenceIds, skill: input.skill,
        reason: input.reason ?? gate.reason, nowMs: input.nowMs,
      })
    } catch (error) {
      for (const candidate of candidates) {
        const current = this.ledger.getArtifact(input.owner, candidate.artifactId)
        if (current?.status === 'candidate' || current?.status === 'rejected') {
          this.ledger.recordGateResult(input.owner, candidate.artifactId, {
            ...current.gate, promoted: false, reason: 'Publication did not commit',
          }, input.nowMs)
        }
      }
      throw error
    }
    const page = this.syncTopicPage(input.owner, artifact.topic, artifact.audience, generation)
    return { gate, generation, page }
  }

  rollback(input: { owner: string, generationId: string, reason: string, nowMs?: number }): {
    generation: GenerationRecord
    pages: LearningTopicPage[]
  } {
    const reverted = this.generations.rollback(input)
    const topics = new Map<string, string>()
    for (const artifactId of [...reverted.added, ...reverted.removed]) {
      const artifact = this.ledger.getArtifact(input.owner, artifactId)
      if (artifact) topics.set(artifact.topic, artifact.audience)
    }
    const pages = [...topics].map(([topic, audience]) => this.syncTopicPage(input.owner, topic, audience, reverted))
    return { generation: reverted, pages }
  }

  lineage(owner: string, generationId: string): LineageView | null {
    return this.generations.lineage(owner, generationId)
  }

  /** Rebuilds a topic's compiled truth and appends the generation that changed it. */
  syncTopicPage(owner: string, topic: string, audience: string, generation?: GenerationRecord): LearningTopicPage {
    const artifacts = this.ledger.listArtifacts(owner, { topic })
    const page = renderLearningTopicPage({
      topic, audience, artifacts,
      ...(generation ? { generations: [generation] } : {}),
    })
    this.pagePort?.writePage({
      brain: page.brain,
      slug: page.slug,
      title: page.title,
      compiledTruth: page.compiledTruth,
      ...(page.timelineEntries[0] ? { timelineEntry: page.timelineEntries[0] } : {}),
      appendTimeline: true,
      trustTag: 'agent_dreamed',
      sensitivity: page.brain === 'private' ? 'l4' : 'normal',
      sourceRef: `learning:${topic}`,
      nowMs: this.nowMs(),
    })
    return page
  }
}
