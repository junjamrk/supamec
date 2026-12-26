import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { evidenceId } from '../evidence/outcome.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { RunsAndSpecsStore } from '../harness/store/runs-and-specs.ts'
import { ClaimsStore } from '../knowledge/claims-store.ts'
import { PRIVILEGE_ESCALATION_RE } from '../knowledge/curator/schemas.ts'
import {
  buildDistilledSkillCandidates,
  isSafeContainedSkillSlug,
  loadRefinedSkillMarkdownFromDb,
  validateDistilledSkillTools,
  vetSkillDrafts,
} from '../knowledge/curator/skill-distiller.ts'
import type { EvolutionService, EvolutionReplay } from '../knowledge/evolution/service.ts'
import type { EvolutionRuleRecord } from '../knowledge/evolution/types.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs.ts'
import { parseSkillMarkdown } from '../skills/parse.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { learningArtifactId } from './artifacts.ts'
import type { GenerationLedger, GenerationRecord } from './generations.ts'
import type { LearningService } from './service.ts'
import { checkRepeatedSuccess, type SkillPromotionGateResult } from './skill-gate.ts'

export interface SkillPublisher {
  publish(input: { name: string, markdown: string, revision: string, source: 'learned' }): { revision: string, path: string }
  rollback(name: string, revision: string, beforeRemoval?: () => void): void
}

export interface ReplayCoordinatorOptions {
  db: DatabaseSync
  owner: string
  learning: LearningService
  evolution: EvolutionService
  skillPublisher: SkillPublisher
  specSync?: Pick<AgentSpecSyncService, 'syncDbToFile'>
  nowMs?: () => number
}

export interface ReplayReport {
  promoted: number
  generations: string[]
  skipped: number
  errors: { scopeKey: string, reason: string }[]
}

export interface SkillReplay {
  readonly artifactId: string
  readonly gate: SkillPromotionGateResult
}

// Only the in-flight replay can publish. A stored or caller-supplied verdict is not proof.
const issuer = Symbol('replay')
const TRAJECTORY_RULE_PREFIX = 'Verified trajectory skill: /'

class ActiveReplay implements SkillReplay {
  readonly artifactId: string
  readonly gate: SkillPromotionGateResult
  #deps?: ReplayCoordinatorOptions

  constructor(key: typeof issuer, deps: ReplayCoordinatorOptions, artifactId: string, gate: SkillPromotionGateResult) {
    if (key !== issuer) throw new Error('Skill publication requires machine replay')
    this.#deps = deps
    this.artifactId = artifactId
    this.gate = gate
    Object.freeze(this)
  }

  close() { this.#deps = undefined }

  static permits(target: GenerationLedger | EvolutionService['store'], replay: SkillReplay) {
    const deps = #deps in replay && replay.#deps
    return deps && (target === deps.learning.generations || target === deps.evolution.store)
  }
}

export function requireSkillReplay(target: GenerationLedger | EvolutionService['store'], replay?: SkillReplay): void {
  if (!replay || typeof replay !== 'object' || !ActiveReplay.permits(target, replay)) {
    throw new Error('Skill publication requires machine replay')
  }
}

export class ReplayCoordinator implements EvolutionReplay {
  private readonly deps: ReplayCoordinatorOptions
  private readonly now: () => number
  private pending: Promise<void> = Promise.resolve()

  constructor(deps: ReplayCoordinatorOptions) {
    this.deps = deps
    this.now = deps.nowMs ?? Date.now
    deps.db.prepare(`UPDATE learning_proposals SET status='dismissed', resolved_at=?
      WHERE owner=? AND kind='skill_promote' AND status='open'`).run(this.now(), deps.owner)
    deps.learning.generations.bindPublication({
      publish: (generation, replay) => this.#publish(generation, replay),
      rollback: (generation, at) => this.rollback(generation, at),
      isWithdrawn: generation => {
        const ruleId = this.linkedRule(generation)
        const rule = ruleId && deps.evolution.store.getRule(generation.owner, ruleId)
        return !!rule && rule.payload.replayGeneration === generation.generationId && rule.status === 'tombstoned'
      },
    })
    deps.evolution.replay = this
  }

  run(): Promise<ReplayReport> {
    const next = this.pending.then(() => this.replaySkills())
    this.pending = next.then(() => {}, () => {})
    return next
  }

  private async replaySkills(): Promise<ReplayReport> {
    const report: ReplayReport = { promoted: 0, generations: [], skipped: 0, errors: [] }
    await this.replayVerifiedTrajectorySkills(report)
    return report
  }

  private async replayVerifiedTrajectorySkills(report: ReplayReport): Promise<void> {
    const { db, owner, learning, evolution } = this.deps
    const claims = ClaimsStore.openExisting(db, this.now)
    if (!claims) return
    const at = this.now()
    const rawDrafts = buildDistilledSkillCandidates({
      claims,
      owner,
      brain: 'work',
      db,
      nowMs: at,
      evolutionService: evolution,
      namedOnly: true,
    })
    const drafts = vetSkillDrafts(
      { claims, owner, brain: 'work', db, nowMs: at, evolutionService: evolution },
      rawDrafts.map((d) => {
        const refinedMd = loadRefinedSkillMarkdownFromDb(db, owner, d.slug, d.sourceRunKeys ?? [])
        return refinedMd ? { ...d, skillMarkdown: refinedMd } : d
      }),
    )

    for (const candidate of drafts) {
      const scopeKey = `skill:${candidate.slug}`
      try {
        const { runIds, ...gate } = checkRepeatedSuccess({
          slug: candidate.slug, runs: candidate.runs ?? [], ...(candidate.lastFailedAt ? { lastFailedAt: candidate.lastFailedAt } : {}),
        })
        const checkedRuns = (candidate.runs ?? []).filter(run => runIds.includes(run.episode.episodeId))
        if (
          !isSafeContainedSkillSlug(candidate.slug)
          || !candidate.skillMarkdown
          || !gate.passed
          || evolution.isSkillTombstoned(owner, candidate.slug, at).tombstoned
          || !validateDistilledSkillTools(candidate.skillMarkdown).allowed
          || PRIVILEGE_ESCALATION_RE.test(candidate.skillMarkdown)
          || detectL4OrSecretLeak(candidate.skillMarkdown).leaked
          || parseSkillMarkdown(candidate.skillMarkdown).frontmatter.name !== candidate.slug
        ) {
          report.skipped += 1
          continue
        }

        const activeMarkdown = [
          candidate.skillMarkdown.replace(/^status:\s*candidate$/mu, 'status: active\npublished_on: repeated_success').trimEnd(),
          '', '## Why This Was Published', `- ${gate.reason}`, '',
        ].join('\n')
        const sourceTasks = [...runIds].sort()
        const ruleText = `${TRAJECTORY_RULE_PREFIX}${candidate.slug}`
        const common = {
          owner,
          topic: candidate.slug,
          audience: scopeKey,
          sourceTasks,
          nowMs: at,
        }
        const rule = learning.propose({
          ...common,
          kind: 'rule',
          body: { kind: 'rule', scopeKey, ruleText },
        })
        const skill = learning.propose({
          ...common,
          kind: 'skill',
          body: { kind: 'skill', slug: candidate.slug, markdown: activeMarkdown },
        })
        if ([rule, skill].some(a => a.status === 'retired' || a.status === 'active')) {
          report.skipped += 1
          continue
        }

        const evidenceIds: string[] = []
        withStoreSavepoint(db, () => {
          for (const { episode, machineEvidence } of checkedRuns) {
            if (!machineEvidence) continue
            if (!learning.ledger.getTask(owner, episode.episodeId)) {
              learning.ledger.recordTask({
                owner,
                taskId: episode.episodeId,
                taskKind: `trajectory:${candidate.slug}`,
                audience: scopeKey,
                input: { goal: episode.goal ?? '', steps: [...(episode.steps ?? [])], toolsUsed: [...(episode.toolsUsed ?? [])] },
                nowMs: machineEvidence.observedAt,
              })
            }
            learning.recordEvidence(owner, episode.episodeId, [machineEvidence])
            evidenceIds.push(evidenceId(machineEvidence))
          }
        })

        const regression = await evolution.runZeroRegressionCheck({
          owner,
          scopeKey,
          sourceKind: 'preference',
          ruleText,
          payload: { trajectorySkill: true, skillSlug: candidate.slug },
          nowMs: at,
        })
        if (!regression.passed) {
          for (const art of [rule, skill]) {
            learning.ledger.recordGateResult(owner, art.artifactId, {
              promoted: false,
              reason: regression.reason,
              checkedAt: at,
            }, at)
          }
          report.skipped += 1
          continue
        }

        for (const art of [rule, skill]) {
          learning.ledger.recordGateResult(owner, art.artifactId, {
            promoted: true,
            reason: gate.reason,
            replay: gate,
            checkedAt: at,
          }, at)
        }

        const replay = new ActiveReplay(issuer, this.deps, skill.artifactId, gate)
        try {
          const generation = learning.generations.publish({
            owner,
            added: [rule.artifactId, skill.artifactId],
            evidenceIds,
            skill: replay,
            reason: gate.reason,
            nowMs: at,
          })
          report.generations.push(generation.generationId)
          report.promoted += 1
        } finally {
          replay.close()
        }
      } catch (error) {
        report.errors.push({ scopeKey, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  #publish(generation: GenerationRecord, replay?: SkillReplay): void {
    const { learning, evolution, skillPublisher } = this.deps
    const { owner, generationId, createdAt } = generation
    const artifacts = generation.added.map(id => learning.ledger.getArtifact(owner, id))
    const skill = artifacts.find(a => a?.kind === 'skill')
    const rule = artifacts.find(a => a?.kind === 'rule')
    if (!skill && !rule) return
    if (owner !== this.deps.owner || skill?.body.kind !== 'skill' || rule?.body.kind !== 'rule' ||
        skill.gate?.revision || artifacts.length !== 2 || generation.removed.length ||
        replay?.artifactId !== skill.artifactId || !replay.gate.passed) throw new Error('Invalid publication')
    const { slug, markdown } = skill.body
    if (!isSafeContainedSkillSlug(slug) ||
        evolution.isSkillTombstoned(owner, slug, createdAt).tombstoned || !validateDistilledSkillTools(markdown).allowed ||
        PRIVILEGE_ESCALATION_RE.test(markdown) || detectL4OrSecretLeak(markdown).leaked ||
        parseSkillMarkdown(markdown).frontmatter.name !== slug) throw new Error('Unsafe or withdrawn skill')

    const { scopeKey, ruleText } = rule.body
    const key = { owner, scopeKey }
    if (scopeKey !== `skill:${slug}` || ruleText !== `${TRAJECTORY_RULE_PREFIX}${slug}` ||
        skill.artifactId !== learningArtifactId(skill) || rule.artifactId !== learningArtifactId(rule) ||
        skill.gate?.promoted !== true || rule.gate?.promoted !== true ||
        replay.gate.episodesChecked < 1 || !isDeepStrictEqual(rule.sourceTasks, skill.sourceTasks)) {
      throw new Error('Invalid workflow candidate or missing runs')
    }
    const evidence = new Set(generation.evidenceIds)
    for (const taskId of skill.sourceTasks) {
      const stored = learning.ledger.getTask(owner, taskId)
      const rows = learning.ledger.evidenceForTask(owner, taskId)
      if (!stored || stored.audience !== scopeKey || !rows.some(r => r.tier === 'machine' && evidence.has(r.evidenceId))) {
        throw new Error('Missing machine trajectory evidence for skill promotion')
      }
    }
    const ruleId = evolution.store.activateReplayedDecision({
      ...key, sourceKind: 'skill_candidate', ruleText, payload: { trajectorySkill: true, skillSlug: slug }, nowMs: createdAt,
    }, skill.sourceTasks.length, generation, replay)
    learning.ledger.bindDecisionRule(owner, rule.artifactId, ruleId)

    const published = skillPublisher.publish({ name: slug, markdown, revision: generationId, source: 'learned' })
    try {
      if (published.revision !== generationId) throw new Error('Unexpected published skill revision')
      learning.ledger.recordGateResult(owner, skill.artifactId, {
        ...skill.gate, revision: published.revision, path: published.path,
      }, createdAt)
    } catch (error) {
      skillPublisher.rollback(slug, published.revision)
      throw error
    }
    evolution.reloadSkills()
  }

  private linkedRule(generation: GenerationRecord): string | undefined {
    for (const id of generation.added) {
      const body = this.deps.learning.ledger.getArtifact(generation.owner, id)?.body
      if (body?.kind === 'rule') return body.ruleId
    }
  }

  private rollback(generation: GenerationRecord, at: number): void {
    const { learning, evolution, skillPublisher } = this.deps
    const { owner } = generation
    const artifacts = generation.added.map(id => learning.ledger.getArtifact(owner, id))
    const skill = artifacts.find(a => a?.kind === 'skill')
    if (!skill) return
    if (skill.body.kind !== 'skill' || skill.gate?.revision !== generation.generationId) {
      throw new Error('Invalid learned skill revision')
    }
    if (owner !== this.deps.owner) throw new Error('Wrong owner for skill rollback')
    const ruleId = this.linkedRule(generation)
    if (ruleId && evolution.store.getRule(owner, ruleId)?.status !== 'tombstoned') {
      evolution.blacklistRule(owner, ruleId, at, 'learning_rollback')
    }
    const { slug } = skill.body
    skillPublisher.rollback(slug, skill.gate.revision, () => {
      const specs = new RunsAndSpecsStore(this.deps.db)
      for (const spec of specs.listAgentSpecs(owner, { includeDeleted: true, includeDisabled: true })) {
        if (!spec.skills?.includes(slug)) continue
        specs.upsertAgentSpec({ ...spec, skills: spec.skills.filter(name => name !== slug), nowMs: at })
        if (spec.sourcePath && spec.deletedAt == null) {
          const synced = this.deps.specSync?.syncDbToFile(spec.specId)
          if (synced?.spec?.skills?.includes(slug)) throw new Error('AgentSpec changed during skill rollback')
        }
      }
    })
    evolution.reloadSkills()
  }

  revertRule(rule: EvolutionRuleRecord, nowMs: number): void {
    const { learning, owner } = this.deps
    const generationId = rule.payload.replayGeneration
    if (rule.owner !== owner || typeof generationId !== 'string') return
    const generation = learning.generations.get(owner, generationId)
    if (generation?.revertedBySeq !== null || this.linkedRule(generation) !== rule.ruleId) return
    learning.rollback({ owner, generationId, reason: 'evolution_rollback', nowMs })
  }
}
