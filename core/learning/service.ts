import type { DatabaseSync } from 'node:sqlite'
import type { OutcomeEvidence, Verdict } from '../evidence/outcome.ts'
import type { LearningArtifactBody, LearningArtifactKind, LearningArtifactRecord } from './artifacts.ts'
import { GenerationLedger, type GenerationRecord, type LineageView } from './generations.ts'
import { renderLearningTopicPage, type LearningTopicPage } from './pages.ts'
import { selectRoutingArm, type ArmChoice } from './bandit.ts'
import { LearningLedger } from './store.ts'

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
  pagePort?: LearningPagePort
}

/**
 * One entry point for learning from verified outcomes: record a task, attach the evidence a
 * host verifier found, and propose artifacts. The replay coordinator publishes what passes its gate.
 */
export class LearningService {
  readonly ledger: LearningLedger
  readonly generations: GenerationLedger
  private readonly pagePort?: LearningPagePort
  private readonly nowMs: () => number

  constructor(deps: LearningServiceDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now())
    this.ledger = new LearningLedger(deps.db, this.nowMs)
    this.generations = new GenerationLedger(deps.db, this.ledger, this.nowMs)
    this.pagePort = deps.pagePort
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
