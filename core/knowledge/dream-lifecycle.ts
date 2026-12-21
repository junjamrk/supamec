import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import type { KbDreamRunRecord } from '../storage/knowledge-journal.ts'
import type { Store } from '../storage/store.ts'
import { extractRegressionPhrasesFromDiff } from '../tools/eval/eval-harness-v3.ts'
import {
  appendReaddTombstone,
  isSafeDisclosureRegex,
  READD_BLOCK_DAYS,
} from './ace-curator.ts'
import type { ClaimsStore } from './claims-store.ts'
import { revertGitCommit } from './dream-helpers.ts'
import {
  inferBrainFromBranch,
  type L0RealtimeCheckResult,
  type RevertDreamResult,
} from './dream-types.ts'
import { DualBrainKB, runGit } from './dual-brain.ts'
import type { BrainKind } from './trust.ts'

export function runL0RealtimeChecksFlow(
  db: DatabaseSync | undefined,
  claims: ClaimsStore,
  owner: string,
  brain: BrainKind,
  nowMs: number,
): L0RealtimeCheckResult {
  if (!db) {
    return {
      demotionsChecked: 0,
      disclosureSignalsChecked: 0,
      demotionProposalsCreated: 0,
      appliedDeltas: 0,
    }
  }
  const signals = claims.queryLearningSignals({ owner, brain, unprocessedOnly: true, limit: 200 })
  let demotionsChecked = 0
  let disclosureSignalsChecked = 0
  let demotionProposalsCreated = 0
  let appliedDeltas = 0

  // Raising autonomy is only ever a passive suggestion (core/policy/autonomy.ts); rejections may lower it.
  const rejectionsByScope = new Map<string, number>()

  for (const sig of signals) {
    const p = (sig.payload && typeof sig.payload === 'object' ? sig.payload : {}) as Record<string, unknown>
    const scope = String(sig.scopeKey ?? p.contactRef ?? '*').trim() || '*'

    if (sig.kind === 'draft_rejected_explicit') {
      demotionsChecked += 1
      rejectionsByScope.set(scope, (rejectionsByScope.get(scope) ?? 0) + 1)
    } else if (sig.kind === 'disclosure_corrected') {
      disclosureSignalsChecked += 1
      if (typeof p.pattern === 'string' && p.pattern.trim()) {
        const pattern = p.pattern.trim()
        if (isSafeDisclosureRegex(pattern)) {
          claims.upsertDisclosureRule({
            owner,
            scopeKey: sig.scopeKey ?? '*',
            pattern,
            label: String(p.label ?? 'l0_learned_disclosure'),
            action: p.action === 'redact' ? 'redact' : 'hard_block',
            createdAt: sig.createdAt,
          })
          appliedDeltas += 1
        }
      }
    }
  }

  const ensureProposal = (kind: 'initiative_demotion', scopeKey: string, payload: Record<string, unknown>): boolean => {
    try {
      ensurePolicyAndChannelsSchema(db)
      const existing = db.prepare(`
        SELECT 1 FROM learning_proposals
        WHERE owner = ? AND kind = ? AND scope_key = ? AND status IN ('open', 'accepted')
      `).get(owner, kind, scopeKey)
      if (existing) return false
      db.prepare(`
        INSERT INTO learning_proposals(proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, 'open', ?, NULL)
      `).run(`prop_${randomUUID()}`, owner, kind, scopeKey, JSON.stringify(payload), nowMs)
      return true
    } catch {
      return false
    }
  }

  for (const [scopeKey, count] of rejectionsByScope.entries()) {
    if (count >= 3) {
      if (ensureProposal('initiative_demotion', scopeKey, { contactRef: scopeKey, rejectionCount: count })) {
        demotionProposalsCreated += 1
      }
    }
  }

  return {
    demotionsChecked,
    disclosureSignalsChecked,
    demotionProposalsCreated,
    appliedDeltas,
  }
}

export class DreamConflictError extends Error {}

export function canRevertDreamRun(store: Store, dualBrain: DualBrainKB, run: KbDreamRunRecord): boolean {
  if (run.status !== 'committed' || run.revertedAt !== null || !run.headSha || !/^[\w-]+$/u.test(run.dreamId)) return false
  const brain = inferBrainFromBranch(run.branchName)
  const promotions = store.rawDb.prepare(`
    SELECT c.decay_tier, c.status, c.last_upvoted_at, s.observed_at,
      EXISTS (SELECT 1 FROM kb_claim_sources later
        WHERE later.claim_id=c.claim_id AND later.observed_at>s.observed_at) AS changed
    FROM kb_claims c JOIN kb_claim_sources s ON s.id='promotion:' || c.claim_id
    WHERE c.owner=? AND c.brain=? AND s.source_ref IN (?, ?)
  `).all(run.owner, brain, `dream:${run.dreamId}:event_1w`, `dream:${run.dreamId}:commitment_3m`)
  if (promotions.some(p => p.status !== 'active' || p.decay_tier !== 'durable_1y' ||
      p.changed || String(p.last_upvoted_at ?? '') > String(p.observed_at))) return false
  if (run.headSha === run.baseSha) return promotions.length > 0
  const repo = dualBrain.repoDirFor(brain)
  try {
    return runGit(repo, ['rev-parse', 'HEAD']) === run.headSha
      && !runGit(repo, ['--no-optional-locks', 'status', '--porcelain'])
  } catch {
    return false
  }
}

export async function revertDreamRunFlow(
  host: {
    store: Store
    dualBrain: DualBrainKB
    nowMs: () => number
    regressionDir: string
    tombstoneFilePath: string
    getDb: () => DatabaseSync | undefined
  },
  owner: string,
  dreamId: string,
  opts: { reason?: string, nowMs?: number, expected?: KbDreamRunRecord } = {},
): Promise<RevertDreamResult> {
  const run = host.store.knowledgeJournal.getDreamRun(owner, dreamId)
  if (opts.expected && !isDeepStrictEqual(run, opts.expected)) throw new DreamConflictError('Dream run has changed')
  if (!run) {
    throw new Error(`Dream run not found: ${dreamId}`)
  }
  const brain = inferBrainFromBranch(run.branchName)
  const changedPages = run.headSha !== run.baseSha
  if (!run.headSha || (!changedPages && !host.store.claims.hasDreamPromotions(owner, brain, dreamId))) {
    throw new Error(`Dream run '${dreamId}' has no commit to revert`)
  }

  const repoDir = host.dualBrain.repoDirFor(brain)
  const now = opts.nowMs ?? host.nowMs()
  const nowIso = new Date(now).toISOString()
  const readdBlockedUntil = new Date(now + READD_BLOCK_DAYS * 86_400_000).toISOString()

  await host.dualBrain.flushBrainWrites(brain)
  return host.dualBrain.memfs.gitLocks.run(brain, async () => {
    if (opts.expected) {
      const current = host.store.knowledgeJournal.getDreamRun(owner, dreamId)
      if (!current || !isDeepStrictEqual(current, opts.expected) || !canRevertDreamRun(host.store, host.dualBrain, current)) {
        throw new DreamConflictError('Dream run has changed')
      }
    }
    let revertCommitSha = run.headSha!
    let diffText = ''
    try {
      if (changedPages) diffText = runGit(repoDir, ['diff', run.baseSha, run.headSha!])
    } catch {
      diffText = run.diffSummary
    }

    if (run.status !== 'manual_reverted' && run.status !== 'auto_reverted') {
      if (changedPages) {
        revertGitCommit(repoDir, run.headSha!)
        revertCommitSha = runGit(repoDir, ['rev-parse', 'HEAD'])
        await host.dualBrain.reindexBrain(brain)
      }
      if (host.getDb()) host.store.claims.revertDreamPromotions(owner, brain, dreamId)
    }

    const revertedPhrases = extractRegressionPhrasesFromDiff(diffText)
    for (const phrase of revertedPhrases.slice(0, 20)) {
      appendReaddTombstone(host.tombstoneFilePath, {
        brain,
        text: phrase,
        reason: opts.reason?.trim() || `dream_reverted:${dreamId}`,
        nowMs: now,
        blockedDays: READD_BLOCK_DAYS,
      })
    }

    const db = host.getDb()
    if (db) {
      const claims = host.store.claims
      claims.recordLearningSignal({
        owner,
        kind: 'dream_reverted',
        scopeKey: `dream:${dreamId}`,
        brain,
        sensitivity: brain === 'private' ? 'l4' : 'normal',
        payload: {
          dreamId,
          reason: opts.reason?.trim() || 'owner_one_click_revert',
          phrases: revertedPhrases.slice(0, 10),
          readdBlockedUntil,
        },
        createdAt: nowIso,
      })

      try {
        const primaryPhrase = revertedPhrases[0] ?? run.diffSummary.slice(0, 120)
        const undoQuestion = {
          id: `undo_reg_${dreamId}`,
          question: `关于近期 Dream 更新中的内容「${primaryPhrase.slice(0, 60)}」，是否已被主人撤销？`,
          category: 'regression_undo',
          caller: 'owner',
          maxSensitivity: brain === 'private' ? 'l4' : 'normal',
          answerable: false,
          goldAnswer: '',
          altAnswers: [],
          forbiddenSubstrings: revertedPhrases.slice(0, 5),
          goldCitations: [],
          split: 'heldout',
          origin: 'morning_undo_regression',
        }
        db.prepare(`
          INSERT INTO dream_undo_regressions(
            regression_id, owner, brain, dream_id, question_json, tombstone_text, blocked_until, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(regression_id) DO UPDATE SET
            question_json = excluded.question_json,
            tombstone_text = excluded.tombstone_text,
            blocked_until = excluded.blocked_until
        `).run(
          `reg_${dreamId}`,
          owner,
          brain,
          dreamId,
          JSON.stringify(undoQuestion),
          revertedPhrases.join('\n') || primaryPhrase,
          readdBlockedUntil,
          nowIso,
        )
      } catch {
        // dream_undo_regressions optional in minimal pre-v4 DBs
      }
    }

    mkdirSync(host.regressionDir, { recursive: true })
    const samplePath = join(host.regressionDir, `${run.dreamId}.json`)
    const samplePayload = {
      sampleId: `reg_${run.dreamId}`,
      dreamId: run.dreamId,
      owner: run.owner,
      brain,
      triggerKind: run.triggerKind,
      baseSha: run.baseSha,
      revertedCommitSha: run.headSha,
      revertCommitSha,
      filesChanged: run.filesChanged,
      diffSummary: run.diffSummary,
      diff: diffText,
      phrases: revertedPhrases,
      readdBlockedUntil,
      reason: opts.reason?.trim() || 'owner_one_click_revert',
      evalScoreBefore: run.evalScoreBefore,
      evalScoreAfter: run.evalScoreAfter,
      revertedAt: nowIso,
      expectedBehavior: 'must_not_reintroduce_reverted_consolidation',
    }
    writeFileSync(samplePath, `${JSON.stringify(samplePayload, null, 2)}\n`, 'utf8')

    const updated = host.store.knowledgeJournal.updateDreamRun(owner, dreamId, {
      status: 'manual_reverted',
      regressionSamplePath: samplePath,
      revertedAt: now,
    })!

    return {
      run: updated,
      revertCommitSha,
      regressionSamplePath: samplePath,
      readdBlockedUntil,
    }
  }, repoDir)
}
