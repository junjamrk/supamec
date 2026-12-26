import { ABOUT_YOU_SLUG } from '../knowledge/about-you.ts'
import type { DreamEngine } from '../knowledge/dream.ts'
import { DreamConflictError } from '../knowledge/dream-lifecycle.ts'
import { inferBrainFromBranch } from '../knowledge/dream-types.ts'
import { toEvolutionRuleApiView } from '../knowledge/evolution/helpers.ts'
import type { EvolutionService } from '../knowledge/evolution/service.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import { SkillConflictError } from '../skills/publication.ts'
import type { KbDreamRunRecord } from '../storage/knowledge-journal.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import type { Store } from '../storage/store.ts'
import { activityId, activityKeys, currentKey, LearningFeedError } from './feed-index.ts'
import type { FeedKey, LearningFeedItem } from './feed-model.ts'
import { artifactTitle, describePublication } from './feed-publication.ts'
import { GenerationLedger, LearningGenerationError } from './generations.ts'
import type { LearningService } from './service.ts'
import { LearningLedger } from './store.ts'

export { LearningFeedError }

interface FeedPorts {
  owner: string
  store: Store
  learning?: LearningService
  evolution: EvolutionService
  policyGate?: Pick<UnifiedPolicyGate, 'resolveLearningProposal'>
  dreamEngine?: Pick<DreamEngine, 'getDreamDiff' | 'canRevertDreamRun' | 'revertDreamRun'>
}

type Undo =
  | { action: NonNullable<LearningFeedItem['undo']>, apply: () => boolean }
  | { action: 'revert', dream: KbDreamRunRecord }
type Display = Omit<LearningFeedItem, keyof FeedKey | 'id' | 'canUndo' | 'undo'>
type Entry = { item: LearningFeedItem, undo?: Undo }

const receiptKey = (key: FeedKey) => `learning_feed_undo:${key.source}:${key.sourceId}`
const previewLength = 8192

function text(...fields: unknown[]): string {
  const field = fields.find(value => typeof value === 'string' && value.trim())
  return typeof field === 'string' ? field.trim().slice(0, 800) : ''
}

/** The pages a run changed, by the names the owner knows them by. Git's own statistics stay in the diff. */
function changedPages(files: readonly string[]): string {
  return files.filter(file => file.endsWith('.md') && !/(?:^|\/)(?:MEMORY|SOUL|INDEX)\.md$/u.test(file))
    .map(file => file === `${ABOUT_YOU_SLUG}.md` ? '关于你' : file.slice(file.lastIndexOf('/') + 1, -'.md'.length).replaceAll('-', ' ')).join('、')
}

export class LearningFeed {
  private readonly ports: FeedPorts
  private readonly ledger: LearningLedger
  private readonly generations: GenerationLedger

  constructor(ports: FeedPorts) {
    this.ports = ports
    this.ledger = ports.learning?.ledger ?? new LearningLedger(ports.store.rawDb)
    this.generations = ports.learning?.generations ?? new GenerationLedger(ports.store.rawDb, this.ledger)
  }

  list({ nowMs, limit = 50, cursor }: { nowMs: number, limit?: number, cursor?: string }) {
    const { store, owner } = this.ports
    return withStoreSavepoint(store.rawDb, () => {
      const keys = activityKeys(store.rawDb, owner, limit + 1, cursor)
      const items = keys.slice(0, limit).map(key => this.entry(key, nowMs).item)
      return { items, nextCursor: keys.length > limit ? items.at(-1)?.id ?? null : null }
    })
  }

  confirm(id: string, nowMs: number): void {
    const { owner, store, policyGate } = this.ports
    withStoreSavepoint(store.rawDb, () => {
      const key = currentKey(store.rawDb, owner, id)
      if (key.source !== 'proposal' || !policyGate) throw new LearningFeedError('conflict')
      const { item } = this.entry(key, nowMs)
      if (item.id !== id || item.state !== 'proposed') throw new LearningFeedError('conflict')
      policyGate.resolveLearningProposal(owner, key.sourceId, 'accepted', nowMs)
    })
  }

  async undo({ id, nowMs }: { id: string, nowMs: number }): Promise<void> {
    const { store, owner, dreamEngine } = this.ports
    try {
      const dream = withStoreSavepoint(store.rawDb, () => {
        const key = currentKey(store.rawDb, owner, id)
        const { item, undo } = this.entry(key, nowMs)
        if (item.id !== id || !undo) throw new LearningFeedError('conflict')
        if ('dream' in undo) return undo.dream

        const receipt = { id, source: key.source, sourceId: key.sourceId, action: undo.action, at: nowMs }
        store.packKv.set(owner, 'kb', `${receiptKey(key)}:${id}`, receipt, nowMs)
        if (!undo.apply()) throw new LearningFeedError('conflict')
      })
      if (dream) {
        if (!dreamEngine) throw new LearningFeedError('conflict')
        // The engine owns the asynchronous brain lock, journal and regression sample.
        await dreamEngine.revertDreamRun(owner, dream.dreamId, {
          reason: 'learning_feed_undo', nowMs, expected: dream,
        })
      }
    } catch (error) {
      if (error instanceof LearningGenerationError || error instanceof SkillConflictError || error instanceof DreamConflictError) {
        throw new LearningFeedError('conflict')
      }
      throw error
    }
  }

  private entry(key: FeedKey, nowMs: number): Entry {
    const { owner, store, learning, evolution, policyGate, dreamEngine } = this.ports
    const { sourceId } = key
    const describe = (version: unknown, view: Display, undo?: Undo): Entry => ({
      item: {
        ...key, ...view, id: activityId(key, owner, [version, undo?.action]),
        canUndo: !!undo, undo: undo?.action ?? null,
      },
      undo,
    })

    switch (key.source) {
      case 'proposal': {
        const proposal = store.ops.getLearningProposal(sourceId)
        if (!proposal || proposal.owner !== owner) break
        const { status, payload, kind, scopeKey } = proposal
        const slug = kind === 'skill_promote' ? text(payload.slug) : undefined
        return describe(proposal, {
          kind: 'proposal', scopeKey, status, skillSlug: slug,
          state: status === 'open' ? 'proposed' : status === 'dismissed' ? 'undone'
            : kind === 'initiative_demotion' && payload.nextLevel !== undefined ? 'applied' : 'confirmed',
          title: text(payload.title, slug, payload.label, kind),
          summary: text(payload.summary, payload.description, payload.proposedChange, payload.reason, scopeKey),
        }, status === 'open' && policyGate ? {
          action: 'dismiss', apply: () => policyGate.resolveLearningProposal(owner, sourceId, 'dismissed', nowMs).status === 'dismissed',
        } : undefined)
      }
      case 'preference': {
        const pref = store.preferences.get(owner, sourceId)
        if (!pref) break
        const retracted = pref.retractedAt !== null
        const retractions = store.packKv.list(owner, 'kb', receiptKey(key) + ':').length
        return describe([pref, retractions], {
          kind: 'preference', title: pref.statement, summary: pref.subjectRef, brain: pref.brain,
          status: retracted ? 'retracted' : 'active', state: retracted ? 'undone' : 'applied',
        }, retracted ? undefined : {
          action: 'retract', apply: () => store.preferences.retract(owner, sourceId, nowMs)?.retractedAt === nowMs,
        })
      }
      case 'dream': {
        const run = store.knowledgeJournal.getDreamRun(owner, sourceId)
        if (!run) break
        const brain = inferBrainFromBranch(run.branchName)
        const changed = !!run.headSha && run.headSha !== run.baseSha
        let diff: string | undefined
        if (dreamEngine && (!changed || [run.baseSha, run.headSha].every(sha => sha && /^[a-f0-9]{40,64}$/u.test(sha)))) {
          try { diff = dreamEngine.getDreamDiff(owner, sourceId).diff } catch { /* The journal outlives Git history. */ }
        }
        // A run that only refreshed its own index learned nothing, so it belongs to the history.
        const applied = run.status === 'committed' && (run.pagesUpdated > 0 || store.claims.hasDreamPromotions(owner, brain, sourceId))
        return describe(run, {
          kind: 'dream', status: run.status, title: run.layer || run.triggerKind, summary: changedPages(run.filesChanged), brain,
          state: applied ? 'applied' : run.status.endsWith('_reverted') ? 'undone' : 'inactive',
          pagesUpdated: run.pagesUpdated, filesChanged: run.filesChanged,
          ...(diff !== undefined ? { diff: diff.slice(0, previewLength), diffTruncated: diff.length > previewLength } : {}),
        }, applied && diff !== undefined && (!changed || diff) && dreamEngine?.canRevertDreamRun(run)
          ? { action: 'revert', dream: run } : undefined)
      }
      case 'task': {
        const task = this.ledger.getTask(owner, sourceId)
        if (!task) break
        const view = { title: task.taskKind, summary: task.audience, status: task.verdict }
        return describe(view, { ...view, kind: 'task', state: 'inactive' })
      }
      case 'artifact': {
        const artifact = this.ledger.getArtifact(owner, sourceId)
        if (!artifact) break
        const { body, status } = artifact
        return describe(artifact, {
          kind: body.kind === 'skill' || body.kind === 'rule' ? body.kind : 'artifact',
          title: artifactTitle(artifact), summary: text(artifact.gate?.reason, artifact.topic),
          scopeKey: artifact.audience, status, state: status === 'candidate' ? 'candidate' : 'inactive',
          ...(body.kind === 'skill' ? { skillSlug: body.slug } : {}),
        })
      }
      case 'rule': {
        const rule = evolution.store.getRule(owner, sourceId)
        if (!rule) break
        const { title, summary, scopeKey, status, skillSlug, sourceKind } = toEvolutionRuleApiView(rule)
        const safe = status === 'active' && !rule.payload.replayGeneration
          && (sourceKind === 'preference' || sourceKind === 'skill_candidate')
        return describe(rule, {
          kind: sourceKind === 'skill_candidate' ? 'skill' : 'rule', ruleId: sourceId, skillSlug,
          title, summary, status, scopeKey,
          state: status === 'probation' ? 'candidate' : status === 'tombstoned' ? 'undone' : 'applied',
        }, safe ? {
          action: 'revert', apply: () => evolution.undoRule(owner, sourceId, nowMs)?.status === 'tombstoned',
        } : undefined)
      }
      case 'generation': {
        const generation = this.generations.get(owner, sourceId)
        if (!generation) break
        const { view, version, eligible } = describePublication(store.rawDb, this.ledger, evolution, generation,
          !!learning && this.generations.canRollback(generation, nowMs))
        return describe(version, view, eligible && learning ? {
          action: 'rollback',
          apply: () => learning.rollback({
            owner, generationId: sourceId, reason: 'learning_feed_undo', nowMs,
          }).generation.revertsSeq === generation.seq,
        } : undefined)
      }
    }
    throw new LearningFeedError('not_found')
  }
}
