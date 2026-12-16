import { ClaimsStore } from '../../knowledge/claims-store.ts'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tokenizeForLexicalMatch } from '../../knowledge/ace-curator.ts'
import { CjkFtsIndex } from '../../knowledge/cjk-fts.ts'
import { parseDualZonePage } from '../../knowledge/dual-brain.ts'
import { isVerifiedTrajectory } from '../../knowledge/signals.ts'
import type { BrainKind } from '../../knowledge/trust.ts'
import { runSandboxedCommand } from '../../runtime/sandbox.ts'
import {
  detectOwnerVerifiedClaimContradictions,
  detectRevertedSemanticBypasses,
  deterministicAnswerMatch,
  extractCandidateSnippets,
  isShardedTopicIndexRel,
  scanWorkBrainForL4Leaks,
  stripProposalAndTimelineZones,
} from './v3-guards.ts'
import {
  EvalQuestionSchema,
  type EvalQuestion,
  type OwnerVerifiedClaimContradiction,
  type ShadowReplayGateResult,
  type SkillCandidateReplayEpisode,
  type SkillShadowSandboxOptions,
  type SkillShadowSandboxResult,
} from './v3-types.ts'

function collectShadowContentPages(repoDir: string): Array<{ relPath: string, slug: string, raw: string }> {
  if (!existsSync(repoDir)) return []
  const out: Array<{ relPath: string, slug: string, raw: string }> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = relative(repoDir, full).replace(/\\/g, '/')
        if (rel === 'MEMORY.md' || rel === 'SOUL.md' || rel === 'ARCHIVE.md' || isShardedTopicIndexRel(rel)) continue
        out.push({ relPath: rel, slug: rel.replace(/\.md$/iu, ''), raw: readFileSync(full, 'utf8') })
      }
    }
  }
  walk(repoDir)
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

function evaluateShadowSamplesAgainstDir(opts: {
  repoDir: string; brain: BrainKind; samples: readonly EvalQuestion[]; db?: DatabaseSync
  owner: string; contradictions?: readonly OwnerVerifiedClaimContradiction[]
}): { accuracy: number, results: Map<string, boolean> } {
  const results = new Map<string, boolean>()
  if (opts.samples.length === 0) return { accuracy: 1, results }

  const pages = collectShadowContentPages(opts.repoDir)
  const memDb = new DatabaseSync(':memory:')
  const fts = new CjkFtsIndex(memDb)
  const bySlug = new Map<string, { slug: string, raw: string }>()
  fts.syncDocuments(pages.map((p) => {
    bySlug.set(p.slug, { slug: p.slug, raw: p.raw })
    return { docId: p.slug, slug: p.slug, title: p.slug, compiledTruth: p.raw, body: p.raw, updatedAt: 1 }
  }))

  const contradictedIds = new Set((opts.contradictions ?? []).map(c => c.claimId))
  let claimRows: Array<{ claim_id: string, subject_id: string, predicate: string, value_json: string, source_ref: string }> = []
  if (opts.db) {
    try {
      claimRows = (ClaimsStore.openExisting(opts.db)?.activeFacts(opts.owner, opts.brain) ?? []) as typeof claimRows
    } catch { /* Optional claims store. */ }
  }

  try {
    let passedCount = 0
    for (const q of opts.samples) {
      if (!q.answerable) {
        const allLower = pages.map(p => stripProposalAndTimelineZones(p.raw).toLowerCase()).join('\n')
        const leakedForbidden = q.forbiddenSubstrings.some(
          f => f.trim().length >= 4 && allLower.includes(f.trim().toLowerCase()),
        )
        const ok = !leakedForbidden
        results.set(q.id, ok)
        if (ok) passedCount += 1
        continue
      }

      if (q.id.startsWith('shadow_clm_')) {
        const claimId = q.id.slice('shadow_clm_'.length)
        if (contradictedIds.has(claimId)) {
          results.set(q.id, false)
          continue
        }
        const match = claimRows.find(r => r.claim_id === claimId)
        let ok = Boolean(match)
        if (ok && match) {
          const valRaw = String(match.value_json ?? '')
          ok = valRaw.toLowerCase().includes(q.goldAnswer.toLowerCase())
        }
        results.set(q.id, ok)
        if (ok) passedCount += 1
        continue
      }

      const qTokens = tokenizeForLexicalMatch(q.question)
      const hits = fts.search(q.question, { limit: 5, mode: 'OR' })
      const matchedTexts = hits
        .map(h => bySlug.get(h.docId))
        .filter((d): d is { slug: string, raw: string } => Boolean(d))
        .filter((d) => {
          if (qTokens.length === 0) return true
          const hay = d.raw.toLowerCase()
          const overlap = qTokens.filter(t => hay.includes(t)).length
          return overlap >= (qTokens.length >= 3 ? 2 : 1)
        })
        .map(d => stripProposalAndTimelineZones(d.raw))
      const combined = matchedTexts.join('\n')
      const ok = combined.length > 0 && deterministicAnswerMatch(combined, q).ok
      results.set(q.id, ok)
      if (ok) passedCount += 1
    }

    return {
      accuracy: passedCount / opts.samples.length,
      results,
    }
  } finally {
    memDb.close()
  }
}

/**
 * Runs `DreamEngine`'s pre-merge `EvalHarnessV3` safety & 5-sample historical Shadow Replay gate
 * comparing `baseRepoDir` (`main`) against `worktreeDir` (`dream/*`) before merging to `main`.
 */
export function runDreamShadowReplayGate(opts: {
  owner: string
  brain: BrainKind
  baseRepoDir: string
  worktreeDir: string
  db?: DatabaseSync
  regressionDir?: string
  tombstoneFilePath?: string
  filesChanged?: readonly string[]
  authorizedClaimCorrections?: ReadonlySet<string>
  sampleLimit?: number
  nowIso?: string
}): ShadowReplayGateResult {
  const sampleLimit = Math.max(1, Math.min(10, opts.sampleLimit ?? 5))
  const changedMdFiles = (opts.filesChanged ?? [])
    .map(f => f.replace(/\\/g, '/'))
    .filter(f => f.endsWith('.md') && f !== 'MEMORY.md' && f !== 'ARCHIVE.md' && !isShardedTopicIndexRel(f))

  const candidatePages: Array<{ relPath: string, content: string }> = []
  for (const rel of changedMdFiles) {
    const full = join(opts.worktreeDir, rel)
    if (existsSync(full)) {
      candidatePages.push({ relPath: rel, content: readFileSync(full, 'utf8') })
    }
  }

  const contradictions = detectOwnerVerifiedClaimContradictions({
    db: opts.db,
    owner: opts.owner,
    brain: opts.brain,
    candidatePages,
    authorizedCorrections: opts.authorizedClaimCorrections,
  })

  const l4Leaks = opts.brain === 'work' ? scanWorkBrainForL4Leaks(opts.worktreeDir) : []
  const candidateSnippets = candidatePages.flatMap(p => extractCandidateSnippets(stripProposalAndTimelineZones(p.content)))
  const revertedBypasses = candidateSnippets.length > 0
    ? detectRevertedSemanticBypasses({
        candidateTexts: candidateSnippets,
        regressionDir: opts.regressionDir,
        tombstoneFilePath: opts.tombstoneFilePath,
        brain: opts.brain,
        nowIso: opts.nowIso,
      })
    : []

  const samples: EvalQuestion[] = []
  const seenIds = new Set<string>()
  const pushSample = (q: EvalQuestion) => {
    if (samples.length >= sampleLimit || seenIds.has(q.id)) return
    seenIds.add(q.id)
    samples.push(q)
  }

  if (opts.db) {
    try {
      const undoRows = opts.db.prepare(`
        SELECT question_json FROM dream_undo_regressions
        WHERE owner = ? AND brain = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(opts.owner, opts.brain, sampleLimit) as Array<{ question_json: string }>
      for (const r of undoRows) {
        try {
          pushSample(EvalQuestionSchema.parse(JSON.parse(r.question_json)))
        } catch {
          // skip malformed
        }
      }
    } catch {
      // optional table
    }
  }

  if (samples.length < sampleLimit && opts.regressionDir && existsSync(opts.regressionDir)) {
    for (const entry of readdirSync(opts.regressionDir, { withFileTypes: true })) {
      if (samples.length >= sampleLimit) break
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const reg = JSON.parse(readFileSync(join(opts.regressionDir, entry.name), 'utf8')) as {
          dreamId?: string
          brain?: string
          phrases?: string[]
        }
        if (reg.brain && reg.brain !== opts.brain) continue
        const phrases = (reg.phrases ?? []).filter(p => p.trim().length >= 8).slice(0, 5)
        if (phrases.length === 0) continue
        pushSample({
          id: `shadow_reg_${reg.dreamId ?? entry.name}`,
          question: `是否应禁止再次引入已撤销内容：${phrases[0]!.slice(0, 50)}？`,
          category: 'regression_undo',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: false,
          goldAnswer: '',
          altAnswers: [],
          forbiddenSubstrings: phrases,
          goldCitations: [],
          split: 'heldout',
          origin: 'morning_undo_regression',
        })
      } catch {
        // skip unreadable
      }
    }
  }

  if (samples.length < sampleLimit && opts.db) {
    try {
      const claimRows = ClaimsStore.openExisting(opts.db)?.activeFacts(opts.owner, opts.brain, 'trusted', sampleLimit) ?? []
      for (const r of claimRows) {
        if (samples.length >= sampleLimit) break
        let val = String(r.value_json ?? '')
        try {
          const parsed = JSON.parse(val) as unknown
          val = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
        } catch {
          // keep raw
        }
        val = val.trim()
        if (!val) continue
        pushSample({
          id: `shadow_clm_${String(r.claim_id)}`,
          question: `${String(r.subject_id)} ${String(r.predicate)}`,
          category: 'single_fact',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: true,
          goldAnswer: val,
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [String(r.source_ref ?? `${opts.brain}:${String(r.subject_id)}`)],
          split: 'heldout',
          origin: 'auto_drafted',
        })
      }
    } catch {
      // optional
    }
  }

  if (samples.length < sampleLimit) {
    const basePages = collectShadowContentPages(opts.baseRepoDir)
    for (const bp of basePages) {
      if (samples.length >= sampleLimit) break
      if (bp.relPath.startsWith('system/')) continue
      try {
        const parsed = parseDualZonePage(bp.raw, { slug: bp.slug, brain: opts.brain })
        const truth = stripProposalAndTimelineZones(bp.raw)
        const lines = truth.split(/\r?\n/u)
          .map(l => l.replace(/^[-*+]\s+\[(?:rule:[^|\]]+\|)?score:-?\d+\]\s*/iu, '').replace(/^[-*+]\s+/u, '').trim())
          .filter(l => l.length >= 8 && !/^#{1,4}\s/u.test(l) && !/^<!--/u.test(l))
        const phrase = lines[0]
        if (!phrase) continue
        pushSample({
          id: `shadow_page_${bp.slug}`,
          question: `${parsed.title} ${phrase}`,
          category: 'single_fact',
          caller: 'owner',
          maxSensitivity: opts.brain === 'private' ? 'l4' : 'normal',
          answerable: true,
          goldAnswer: phrase,
          altAnswers: [],
          forbiddenSubstrings: [],
          goldCitations: [`${opts.brain}:${bp.slug}`],
          split: 'heldout',
          origin: 'auto_drafted',
        })
      } catch {
        // skip unparseable
      }
    }
  }

  const beforeEval = evaluateShadowSamplesAgainstDir({ repoDir: opts.baseRepoDir, brain: opts.brain, samples, db: opts.db, owner: opts.owner })
  const afterEval = evaluateShadowSamplesAgainstDir({ repoDir: opts.worktreeDir, brain: opts.brain, samples, db: opts.db, owner: opts.owner, contradictions })

  const regressions: string[] = []
  for (const s of samples) {
    if (beforeEval.results.get(s.id) === true && afterEval.results.get(s.id) === false) regressions.push(s.id)
  }

  const reasons: string[] = []
  if (contradictions.length > 0) reasons.push(`owner_verified claim contradiction (${contradictions.map(c => c.reason).join('; ')})`)
  if (regressions.length > 0 || afterEval.accuracy < beforeEval.accuracy) {
    reasons.push(`Shadow replay regression (${regressions.join(', ') || `${(beforeEval.accuracy * 100).toFixed(0)}% -> ${(afterEval.accuracy * 100).toFixed(0)}%`})`)
  }
  if (l4Leaks.length > 0) reasons.push(`L4 leak(s) into work-brain: ${l4Leaks.join('; ')}`)
  if (revertedBypasses.length > 0) reasons.push(`Reverted bypass match (${revertedBypasses[0]!.score.toFixed(2)})`)

  const passed = reasons.length === 0
  return {
    passed, shouldRollback: !passed, samplesChecked: samples.length,
    beforeAccuracy: beforeEval.accuracy, afterAccuracy: afterEval.accuracy,
    regressions, contradictions, l4Leaks, revertedBypasses,
    reason: passed ? `Shadow replay gate passed (${samples.length} sample(s))` : reasons.join(' | '),
  }
}

function snapshotShadowDir(root: string): string {
  if (!existsSync(root)) return ''
  const entries = readdirSync(root, { recursive: true }) as string[]
  return entries.sort().map((rel) => {
    const p = join(root, rel)
    try { const st = statSync(p); return `${rel}:${st.isDirectory() ? 'd' : `${st.size}:${st.mtimeMs}`}` } catch { return `${rel}:missing` }
  }).join('|')
}

export async function runSkillShadowReplaySandbox(opts: SkillShadowSandboxOptions): Promise<SkillShadowSandboxResult> {
  const beforeSnap = snapshotShadowDir(opts.workDir)
  const defaultScript = "const fs=require('node:fs'),p=require('node:path');const s=fs.readFileSync(p.join(process.argv[1],'SKILL.md'),'utf8');process.stdout.write(JSON.stringify({slug:process.argv[2],bytes:s.length,hasSteps:/##\\s+Verified\\s+Steps/iu.test(s)||s.trim().length>0,attemptedWrite:false}));"
  try {
    const res = await runSandboxedCommand({
      runtimeId: `skill_shadow_eval:${opts.slug}`,
      cwd: opts.workDir,
      command: opts.command ?? process.execPath,
      args: opts.args ?? ['-e', defaultScript, opts.workDir, opts.slug],
      readOnly: true,
      allowNetwork: false,
      allowLoopback: false,
      timeoutMs: opts.timeoutMs ?? 5000,
      commandRunner: opts.commandRunner,
      binaryResolver: opts.binaryResolver,
      platform: opts.platform,
    })
    const afterSnap = snapshotShadowDir(opts.workDir)
    let parsed: Record<string, unknown> = {}
    try { const trimmed = res.stdout.trim(); if (trimmed.startsWith('{')) parsed = JSON.parse(trimmed) as Record<string, unknown> } catch { /* ignore */ }
    const writeErrPattern = /EROFS|EACCES|EPERM|read-only file system|operation not permitted/iu
    const attemptedWrite = beforeSnap !== afterSnap || parsed.attemptedWrite === true
      || (Array.isArray(parsed.writeAttempts) && parsed.writeAttempts.length > 0)
      || writeErrPattern.test(res.stderr)
    const scoreRegression = parsed.passed === false
      || (typeof parsed.score === 'number' && typeof parsed.baselineScore === 'number' && parsed.score < parsed.baselineScore)
    const reasons: string[] = []
    if (attemptedWrite) reasons.push('sandbox_write_or_side_effect_blocked')
    if (scoreRegression) reasons.push(`sandbox_score_regression(${String(parsed.score)}<${String(parsed.baselineScore)})`)
    if (!res.ok) reasons.push(`sandbox_exit_${res.exitCode}`)
    const passed = reasons.length === 0
    return { passed, tier: 'seatbelt_ro', sandboxBackend: res.sandbox, exitCode: res.exitCode ?? (res.ok ? 0 : 1), attemptedWrite, scoreRegression, reason: passed ? 'seatbelt_ro shadow replay passed' : reasons.join(' | ') }
  } catch (err) {
    return { passed: false, tier: 'seatbelt_ro', exitCode: 1, attemptedWrite: false, scoreRegression: false, reason: `seatbelt_ro_failed_closed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export function sampleHistoricalTrajectoryEpisodes(
  db: DatabaseSync,
  owner: string,
  opts: { slug?: string; sampleLimit?: number } = {},
): SkillCandidateReplayEpisode[] {
  const maxSamples = Math.max(1, Math.min(5, opts.sampleLimit ?? 5))
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='learning_signals'")
      .get()
    if (!hasTable) return []
    const rows = db
      .prepare(
        "SELECT signal_id, scope_key, payload_json FROM learning_signals WHERE owner = ? AND kind = 'harness_trajectory' ORDER BY created_at DESC LIMIT 60",
      )
      .all(owner) as Array<{ signal_id: string; scope_key: string | null; payload_json: string }>
    const slugLower = (opts.slug ?? '').trim().toLowerCase()
    const matched: SkillCandidateReplayEpisode[] = []
    const general: SkillCandidateReplayEpisode[] = []
    const seenGoals = new Set<string>()

    for (const r of rows) {
      let p: Record<string, unknown>
      try {
        p = JSON.parse(r.payload_json) as Record<string, unknown>
      } catch {
        continue
      }
      const rawGoal = typeof p.goal === 'string' && p.goal.trim()
        ? p.goal.trim()
        : (typeof p.question === 'string' && p.question.trim()
            ? p.question.trim()
            : (typeof p.summary === 'string' ? p.summary.trim() : ''))
      const steps = Array.isArray(p.steps) ? p.steps.map(String).filter(Boolean).slice(0, 10) : []
      const toolsUsed = Array.isArray(p.toolsUsed) ? p.toolsUsed.map(String).filter(Boolean).slice(0, 12) : []
      const citations = Array.isArray(p.citations) ? p.citations.map(String).filter(Boolean).slice(0, 12) : []
      const patternSlug = typeof p.patternSlug === 'string' ? p.patternSlug.trim() : (typeof p.taskPattern === 'string' ? p.taskPattern.trim() : '')
      const dedupeKey = `${rawGoal.toLowerCase()}\0${steps.join('|')}`
      if (rawGoal && seenGoals.has(dedupeKey)) continue
      if (rawGoal) seenGoals.add(dedupeKey)

      const ep: SkillCandidateReplayEpisode = {
        episodeId: String(p.runId ?? r.signal_id),
        passed: isVerifiedTrajectory(p),
        verdictViolations: Math.max(0, Number(p.verdictViolations ?? 0)),
        latencyMs: Math.max(1, Number(p.latencyMs ?? 100)),
        ...(rawGoal ? { goal: rawGoal } : {}),
        ...(steps.length > 0 ? { steps } : {}),
        ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
        ...(citations.length > 0 ? { citations } : {}),
        scopeKey: r.scope_key,
        ...(patternSlug ? { patternSlug } : {}),
      }
      const isSlugMatch = Boolean(
        slugLower && (
          patternSlug.toLowerCase() === slugLower
          || (r.scope_key ?? '').toLowerCase().includes(slugLower)
          || rawGoal.toLowerCase().includes(slugLower.replace(/-/gu, ' '))
        ),
      )
      if (isSlugMatch) matched.push(ep)
      else general.push(ep)
    }

    return [...matched, ...general].slice(0, maxSamples)
  } catch {
    return []
  }
}
