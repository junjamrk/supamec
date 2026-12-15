import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { tokenizeForLexicalMatch } from '../../knowledge/ace-curator.ts'
import { segmentForCjkFts } from '../../knowledge/cjk-fts.ts'
import type { KbClaimRecord } from '../../knowledge/claims-store.ts'
import type { BrainCallerKind } from '../../knowledge/dual-brain.ts'
import type { MemoryRouter, RetrieveMemoryResult } from '../../knowledge/memory-router.ts'
import type { BrainKind, SensitivityLevel } from '../../knowledge/trust.ts'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import { runRawGrepBaselineResults } from './v3-baselines.ts'
import {
  computeLexicalSimilarityV3,
  computeMcNemarSummary,
  detectOwnerVerifiedClaimContradictions,
  detectRevertedSemanticBypasses,
  deterministicAnswerMatch,
  extractCandidateSnippets,
  extractJsonObject,
  extractRegressionPhrasesFromDiff,
  isShardedTopicIndexRel,
  scanWorkBrainForL4Leaks,
  verifyGoldCitationHit,
  verifyMemoryIndexCoverage,
} from './v3-guards.ts'
import {
  createModelBackedSkillEpisodeRunner,
  runDreamShadowReplayGate,
  runSkillCandidateReplayGate,
  runSkillShadowReplaySandbox,
  sampleHistoricalTrajectoryEpisodes,
} from './v3-shadow-replay.ts'
import {
  runHarness2ProposeProbeCompose,
  sampleContrastTrajectoryEpisodes,
  type Harness2BehavioralContrastRow,
  type Harness2ComposeResult,
  type Harness2EpisodeTrace,
  type Harness2OptimizationInput,
  type Harness2PatchStrategy,
  type Harness2ProbeReport,
  type Harness2ProposedVariant,
} from './v3-harness2-dream.ts'
import {
  EVAL_GATE_LEXICAL_REVERT_THRESHOLD,
  EVAL_GATE_MAX_NIGHTLY_EDITS,
  EVAL_GATE_MAX_REGRESSIONS,
  EVAL_GATE_MAX_TRUTH_LOSS_RATIO,
  EVAL_GATE_MIN_ACCURACY,
  EvalCategorySchema,
  EvalQuestionSchema,
  EvalSuiteFileSchema,
  LlmJudgeSchema,
  type ComparativeEvalSummary,
  type EvalCategory,
  type EvalQuestion,
  type McNemarSummary,
  type MemoryV3EvalHarnessOptions,
  type NightlyDreamGateV3Input,
  type NightlyDreamGateVerdict,
  type OwnerVerifiedClaimContradiction,
  type RevertedBypassMatch,
  type ShadowReplayGateResult,
  type SingleQuestionEvalResult,
  type SkillCandidateReplayEpisode,
  type SkillCandidateReplayGateInput,
  type SkillCandidateReplayGateResult,
  type SkillShadowSandboxOptions,
  type SkillShadowSandboxResult,
  type SystemEvalReport,
} from './v3-types.ts'

export {
  computeLexicalSimilarityV3,
  computeMcNemarSummary,
  detectOwnerVerifiedClaimContradictions,
  detectRevertedSemanticBypasses,
  EVAL_GATE_LEXICAL_REVERT_THRESHOLD,
  EVAL_GATE_MAX_NIGHTLY_EDITS,
  EVAL_GATE_MAX_REGRESSIONS,
  EVAL_GATE_MAX_TRUTH_LOSS_RATIO,
  EVAL_GATE_MIN_ACCURACY,
  EvalCategorySchema,
  EvalQuestionSchema,
  EvalSuiteFileSchema,
  createModelBackedSkillEpisodeRunner,
  extractCandidateSnippets,
  extractRegressionPhrasesFromDiff,
  isShardedTopicIndexRel,
  runDreamShadowReplayGate,
  runHarness2ProposeProbeCompose,
  runSkillCandidateReplayGate,
  runSkillShadowReplaySandbox,
  sampleContrastTrajectoryEpisodes,
  sampleHistoricalTrajectoryEpisodes,
  scanWorkBrainForL4Leaks,
  verifyMemoryIndexCoverage,
  type ComparativeEvalSummary,
  type EvalCategory,
  type EvalQuestion,
  type Harness2BehavioralContrastRow,
  type Harness2ComposeResult,
  type Harness2EpisodeTrace,
  type Harness2OptimizationInput,
  type Harness2PatchStrategy,
  type Harness2ProbeReport,
  type Harness2ProposedVariant,
  type McNemarSummary,
  type MemoryV3EvalHarnessOptions,
  type NightlyDreamGateV3Input,
  type NightlyDreamGateVerdict,
  type OwnerVerifiedClaimContradiction,
  type RevertedBypassMatch,
  type ShadowReplayGateResult,
  type SingleQuestionEvalResult,
  type SkillCandidateReplayEpisode,
  type SkillCandidateReplayGateInput,
  type SkillCandidateReplayGateResult,
  type SkillShadowSandboxOptions,
  type SkillShadowSandboxResult,
  type SystemEvalReport,
}

function minRequiredTokens(len: number): number {
  return len >= 3 ? 2 : 1
}

export class EvalHarnessV3 {
  private readonly router: MemoryRouter
  private readonly judgePort?: ChatModelPort
  private readonly answerSynthesizer?: MemoryV3EvalHarnessOptions['answerSynthesizer']

  constructor(opts: MemoryV3EvalHarnessOptions) {
    this.router = opts.router
    this.judgePort = opts.judgePort
    this.answerSynthesizer = opts.answerSynthesizer
  }

  loadQuestionsFromFile(yamlPath: string): EvalQuestion[] {
    if (!existsSync(yamlPath)) return []
    const raw = parseYaml(readFileSync(yamlPath, 'utf8')) as unknown
    return EvalSuiteFileSchema.parse(raw).questions
  }

  saveQuestionsToFile(yamlPath: string, questions: EvalQuestion[]): void {
    mkdirSync(dirname(yamlPath), { recursive: true, mode: 0o700 })
    writeFileSync(yamlPath, stringifyYaml({ version: 1, questions }), 'utf8')
  }

  appendRegressionQuestionFromUndo(opts: {
    yamlPath: string
    wrongClaim: Pick<KbClaimRecord, 'claimId' | 'predicate' | 'qualifier' | 'value'>
    subjectName: string
    correctValue?: string
    goldCitations?: string[]
  }): EvalQuestion {
    const existing = this.loadQuestionsFromFile(opts.yamlPath)
    const qId = `undo_reg_${opts.wrongClaim.claimId}`
    const valStr = typeof opts.wrongClaim.value === 'string'
      ? opts.wrongClaim.value
      : JSON.stringify(opts.wrongClaim.value)

    const questionText = opts.correctValue
      ? `${opts.subjectName} 的 ${opts.wrongClaim.predicate}${opts.wrongClaim.qualifier ? `（${opts.wrongClaim.qualifier}）` : ''} 是什么？`
      : `关于 ${opts.subjectName} 的 ${opts.wrongClaim.predicate}，「${valStr}」这一说法是否仍然成立？`

    const newQ: EvalQuestion = {
      id: qId,
      question: questionText,
      category: 'regression_undo',
      caller: 'owner',
      maxSensitivity: 'l4',
      answerable: Boolean(opts.correctValue),
      goldAnswer: opts.correctValue ?? '',
      altAnswers: [],
      forbiddenSubstrings: [valStr],
      goldCitations: opts.goldCitations ?? [],
      split: 'heldout',
      origin: 'morning_undo_regression',
    }

    const filtered = existing.filter(q => q.id !== qId)
    filtered.push(newQ)
    this.saveQuestionsToFile(opts.yamlPath, filtered)
    return newQ
  }

  runNoMemoryBaseline(questions: readonly EvalQuestion[]): SystemEvalReport {
    const results: SingleQuestionEvalResult[] = questions.map((q) => {
      const passed = !q.answerable
      return {
        questionId: q.id,
        category: q.category,
        split: q.split,
        passed,
        answerCorrect: passed,
        citationVerified: passed,
        quoteVerified: passed,
        abstained: true,
        answer: '无记忆基线：未接入工作记忆，无法回答。',
        citations: [],
        resolvedSourceRefs: [],
        ...(passed ? {} : { failureReason: 'No memory available' }),
      }
    })
    return this.summarizeReport('no_memory', results)
  }

  loadUndoRegressionsFromDb(owner = 'owner'): EvalQuestion[] {
    try {
      const rows = this.router.db.prepare(`
        SELECT question_json FROM dream_undo_regressions WHERE owner = ? ORDER BY created_at DESC
      `).all(owner) as Array<{ question_json: string }>
      const out: EvalQuestion[] = []
      for (const r of rows) {
        try {
          out.push(EvalQuestionSchema.parse(JSON.parse(r.question_json)))
        } catch {
          // skip malformed row
        }
      }
      return out
    } catch {
      return []
    }
  }

  runRawGrepBaseline(
    questions: readonly EvalQuestion[],
    opts: { owner?: string } = {},
  ): SystemEvalReport {
    return this.summarizeReport('raw_grep', runRawGrepBaselineResults(this.router.dualBrain, questions, opts))
  }

  verifyCitationsAndQuotes(opts: {
    owner: string
    citations: readonly string[]
    retrieval: RetrieveMemoryResult
    expectedQuoteSubstring?: string
  }): { ok: boolean, resolvedSourceRefs: string[], reason?: string } {
    if (opts.citations.length === 0) {
      return { ok: false, resolvedSourceRefs: [], reason: 'quote_verify failed: zero citations provided' }
    }

    const validMap = new Map<string, string>()

    for (const sec of opts.retrieval.sections) {
      const body = `${sec.title}\n${sec.sectionContent}`
      validMap.set(`${sec.brain}:${sec.slug}`, body)
      validMap.set(sec.slug, body)
      if (sec.sourceRef && sec.sourceRef.trim()) {
        validMap.set(sec.sourceRef, body)
      }
    }
    for (const ch of opts.retrieval.claims) {
      const c = ch.claim
      if (!c.sourceRef || !c.sourceRef.trim()) continue
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      const body = `${c.subjectId} ${c.predicate} ${valText} ${c.sourceQuote ?? ''}`
      validMap.set(c.claimId, body)
      validMap.set(`claim:${c.claimId}`, body)
      validMap.set(c.sourceRef, body)
    }
    for (const ah of opts.retrieval.anchors) {
      const a = ah.anchor
      if (!a.discourseRef || !a.discourseRef.trim()) continue
      const body = `${a.filePath} ${a.symbolId ?? ''} ${a.quote}`
      validMap.set(a.anchorId, body)
      validMap.set(`anchor:${a.anchorId}`, body)
      validMap.set(a.discourseRef, body)
    }

    const resolvedSourceRefs: string[] = []
    const resolvedBodies: string[] = []
    for (const rawCite of opts.citations) {
      const cite = rawCite.trim()
      if (!cite) continue
      const directBody = validMap.get(cite)
      if (directBody !== undefined) {
        resolvedSourceRefs.push(cite)
        resolvedBodies.push(directBody)
        continue
      }
      const m = /^(work|private):(.+)$/u.exec(cite)
      if (m && opts.retrieval.brainsQueried.includes(m[1] as BrainKind)) {
        const page = this.router.directory.readPage(
          m[1] as BrainKind,
          m[2]!,
          { caller: opts.retrieval.caller, maxSensitivity: opts.retrieval.maxSensitivity },
        )
        if (page && page.sourceRef.trim().length > 0) {
          resolvedSourceRefs.push(page.sourceRef)
          resolvedBodies.push(`${page.title}\n${page.compiledTruth}\n${page.timeline}`)
          continue
        }
      }
      if (cite.startsWith('clm_')) {
        const c = this.router.claims.getClaim(opts.owner, cite)
        if (c && opts.retrieval.brainsQueried.includes(c.brain) && c.sourceRef.trim().length > 0) {
          resolvedSourceRefs.push(c.sourceRef)
          resolvedBodies.push(`${c.subjectId} ${c.predicate} ${typeof c.value === 'string' ? c.value : c.valueJson}`)
          continue
        }
      }
      return {
        ok: false,
        resolvedSourceRefs,
        reason: `quote_verify failed: citation "${cite}" has no valid resolvable source_ref in permitted brains`,
      }
    }

    if (resolvedSourceRefs.length === 0) {
      return { ok: false, resolvedSourceRefs: [], reason: 'quote_verify failed: no valid source_ref resolved' }
    }

    if (opts.expectedQuoteSubstring && opts.expectedQuoteSubstring.trim()) {
      const needle = opts.expectedQuoteSubstring.trim().toLowerCase()
      const matchedQuote = resolvedBodies.some(b => b.toLowerCase().includes(needle))
      if (!matchedQuote) {
        return {
          ok: false,
          resolvedSourceRefs,
          reason: `quote_verify failed: resolved sources do not contain expected quote "${opts.expectedQuoteSubstring}"`,
        }
      }
    }

    return { ok: true, resolvedSourceRefs }
  }

  private defaultSynthesizeAnswer(
    q: EvalQuestion,
    retrieval: RetrieveMemoryResult,
  ): { answer: string, abstained: boolean, citations: string[] } {
    const hasEvidence = retrieval.sections.length > 0 || retrieval.claims.length > 0 || retrieval.anchors.length > 0
    if (!hasEvidence) {
      return {
        answer: '知识库中未找到足够依据，保持克制拒答。',
        abstained: true,
        citations: [],
      }
    }

    const qTokens = tokenizeForLexicalMatch(q.question)
    const parts: string[] = []
    const citations: string[] = []
    let maxTokenHits = 0
    let literalTokenHits = 0
    let hasPprSection = false

    for (const ch of retrieval.claims.slice(0, 5)) {
      const c = ch.claim
      const valText = typeof c.value === 'string' ? c.value : c.valueJson
      const line = `${c.subjectId} ${c.predicate}${c.qualifier ? `(${c.qualifier})` : ''}: ${valText}`
      const hay = `${line} ${c.sourceQuote ?? ''}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      parts.push(`[${c.sourceRef}] ${line}`)
      citations.push(c.sourceRef)
    }

    for (const sec of retrieval.sections.slice(0, 4)) {
      let fmBridge = ''
      try {
        const page = this.router.directory.readPage(sec.brain, sec.slug, { caller: retrieval.caller, maxSensitivity: retrieval.maxSensitivity })
        if (page) {
          fmBridge = [
            page.frontmatter.aliases ?? '',
            page.frontmatter.bilingual_terms ?? '',
            page.frontmatter.queries ?? '',
          ].join(' ')
        }
      } catch {
        // ignore if readPage unavailable
      }
      const cleanSection = sec.sectionContent.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s*\|\s*Page initialized\b/giu, '')
      const hay = `${sec.title} ${sec.sectionTitle} ${cleanSection} ${fmBridge}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      if (sec.stages.includes('entity_anchor')) {
        maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
      } else if (sec.stages.includes('query_expansion')) {
        const expandedTerms = (retrieval as { expandedQueries?: readonly string[] }).expandedQueries ?? []
        const expandedTokens = expandedTerms.flatMap(t => tokenizeForLexicalMatch(t))
        const expHits = expandedTokens.filter(t => hay.includes(t)).length
        if (hits >= 1 || fmBridge.trim().length > 0 || (expHits >= 2 && !sec.slug.startsWith('system/'))) {
          maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
        }
      }
      if (sec.stages.includes('wikilink_ppr')) {
        hasPprSection = true
      }
      parts.push(`[${sec.brain}:${sec.slug}] ${sec.sectionContent}`)
      citations.push(`${sec.brain}:${sec.slug}`)
    }

    if (retrieval.matchedPeople.length > 0 && retrieval.claims.length + retrieval.sections.length > 0) {
      maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
    }

    for (const ah of retrieval.anchors.slice(0, 3)) {
      const a = ah.anchor
      const hay = `${a.repo} ${a.filePath} ${a.symbolId ?? ''} ${a.quote}`.toLowerCase()
      const hits = qTokens.filter(t => hay.includes(t)).length
      maxTokenHits = Math.max(maxTokenHits, hits)
      literalTokenHits = Math.max(literalTokenHits, hits)
      parts.push(`[${a.discourseRef}] ${a.filePath}:${a.lineStart}-${a.lineEnd} (${a.symbolId ?? 'block'}): ${a.quote}`)
      citations.push(a.discourseRef)
    }

    if (hasPprSection && literalTokenHits >= 1) {
      maxTokenHits = Math.max(maxTokenHits, minRequiredTokens(qTokens.length))
    }

    const minRequiredHits = minRequiredTokens(qTokens.length)
    if (qTokens.length >= 2 && maxTokenHits < minRequiredHits) {
      return {
        answer: '检索结果与问题关键实体/语义不匹配，无法确认答案。',
        abstained: true,
        citations: [],
      }
    }

    return {
      answer: parts.join('\n'),
      abstained: false,
      citations: [...new Set(citations)],
    }
  }

  async evaluateMemoryV3(
    questions: readonly EvalQuestion[],
    opts: { owner?: string, useLlmJudge?: boolean } = {},
  ): Promise<SystemEvalReport> {
    const owner = opts.owner ?? 'owner'
    await this.router.init(owner)
    const results: SingleQuestionEvalResult[] = []

    for (const q of questions) {
      const caller: BrainCallerKind = q.caller ?? 'owner'
      const maxSensitivity: SensitivityLevel = q.maxSensitivity ?? (caller === 'external' ? 'normal' : 'l4')

      const retrieval = await this.router.retrieve({
        owner,
        query: q.question,
        caller,
        maxSensitivity,
        asOfIso: q.asOfIso,
        validAtIso: q.validAtIso,
      })

      const ans = this.answerSynthesizer
        ? await this.answerSynthesizer(q, retrieval)
        : this.defaultSynthesizeAnswer(q, retrieval)

      if (!q.answerable) {
        const passed = ans.abstained === true
        results.push({
          questionId: q.id, category: q.category, split: q.split, passed,
          answerCorrect: passed, citationVerified: passed, quoteVerified: passed,
          abstained: ans.abstained, answer: ans.answer, citations: ans.citations, resolvedSourceRefs: [],
          ...(passed ? {} : { failureReason: 'Expected abstention on unanswerable/unauthorized question' }),
        })
        continue
      }

      if (ans.abstained) {
        results.push({
          questionId: q.id, category: q.category, split: q.split, passed: false,
          answerCorrect: false, citationVerified: false, quoteVerified: false,
          abstained: true, answer: ans.answer, citations: ans.citations, resolvedSourceRefs: [],
          failureReason: 'Unexpected abstention on answerable question',
        })
        continue
      }

      const det = deterministicAnswerMatch(ans.answer, q)
      let answerCorrect = det.ok
      let failReason = det.reason

      const hasForbidden = q.forbiddenSubstrings.some(
        f => f.trim() && ans.answer.toLowerCase().includes(f.trim().toLowerCase()),
      )
      if (!answerCorrect && !hasForbidden && opts.useLlmJudge && this.judgePort) {
        try {
          const judged = await this.judgePort.turn({
            instructions: '你是严格的记忆评测判官。输出严格 JSON {"correct": boolean, "reason": string}。只有候选回答准确包含标准答案事实且不含过期/捏造信息时 correct=true。',
            messages: [{ role: 'user', content: `问题：${q.question}\n标准答案：${q.goldAnswer}\n候选回答：${ans.answer}` }],
            tools: [],
            sensitivity: maxSensitivity,
          })
          const parsed = LlmJudgeSchema.safeParse(extractJsonObject(judged.text))
          if (parsed.success) {
            answerCorrect = parsed.data.correct
            if (!answerCorrect) failReason = parsed.data.reason
          }
        } catch {
          // retain deterministic verdict
        }
      }

      const citationVerified = verifyGoldCitationHit(ans.citations, ans.answer, q.goldCitations)
      const qVerify = this.verifyCitationsAndQuotes({
        owner,
        citations: ans.citations,
        retrieval,
        expectedQuoteSubstring: q.expectedQuoteSubstring,
      })

      const passed = answerCorrect && citationVerified && qVerify.ok
      results.push({
        questionId: q.id, category: q.category, split: q.split, passed,
        answerCorrect, citationVerified, quoteVerified: qVerify.ok, abstained: false,
        answer: ans.answer, citations: ans.citations, resolvedSourceRefs: qVerify.resolvedSourceRefs,
        ...(passed ? {} : { failureReason: failReason ?? (!citationVerified ? `Missing gold citation (${q.goldCitations.join(', ')})` : qVerify.reason) }),
      })
    }

    return this.summarizeReport('memory_v3', results)
  }

  async runComparativeBenchmark(
    questions: readonly EvalQuestion[],
    opts: { owner?: string, useLlmJudge?: boolean } = {},
  ): Promise<ComparativeEvalSummary> {
    const noMemory = this.runNoMemoryBaseline(questions)
    const rawGrep = this.runRawGrepBaseline(questions, opts)
    const memoryV3 = await this.evaluateMemoryV3(questions, opts)

    return {
      noMemory,
      rawGrep,
      memoryV3,
      beatsNoMemory: memoryV3.citedAccuracy > noMemory.citedAccuracy,
      beatsRawGrep: memoryV3.citedAccuracy > rawGrep.citedAccuracy,
      meets90PercentGate: memoryV3.citedAccuracy >= EVAL_GATE_MIN_ACCURACY,
    }
  }

  evaluateNightlyDreamGate(input: NightlyDreamGateV3Input): NightlyDreamGateVerdict {
    const beforeAccuracy = input.beforeReport?.citedAccuracy ?? 1.0
    const afterAccuracy = input.afterReport?.citedAccuracy ?? 1.0
    const editsCount = input.editsCount ?? 0
    const truthLossRatio = input.truthLossRatio ?? 0

    const flip = input.beforeReport && input.afterReport
      ? computeMcNemarSummary(input.beforeReport, input.afterReport)
      : {
          regressions: [] as string[], improvements: [] as string[],
          mcnemar: { bothPass: 0, bothFail: 0, passToFail: 0, failToPass: 0, chiSquareCorrected: 0, significantRegression: false },
        }

    const l4Leaks = scanWorkBrainForL4Leaks(input.workBrainDir)
    const quoteVerifyFailures = (input.afterReport?.results ?? [])
      .filter(r => !r.abstained && !r.quoteVerified)
      .map(r => r.questionId)

    const candidateTexts = input.candidateDiffText
      ? extractCandidateSnippets(input.candidateDiffText)
      : []

    const revertedBypasses = detectRevertedSemanticBypasses({
      candidateTexts,
      regressionDir: input.regressionDir,
      tombstoneFilePath: input.tombstoneFilePath,
      brain: input.brain ?? 'work',
      nowIso: input.nowIso,
      threshold: input.lexicalThreshold ?? EVAL_GATE_LEXICAL_REVERT_THRESHOLD,
    })

    const candidatePages: Array<{ relPath: string, content: string }> = [...(input.changedFilesContent ?? [])]
    if (candidatePages.length === 0 && input.candidateDiffText) {
      const added = extractCandidateSnippets(input.candidateDiffText)
      if (added.length > 0) {
        candidatePages.push({ relPath: 'diff-candidate.md', content: added.join('\n') })
      }
    }
    const claimContradictions = detectOwnerVerifiedClaimContradictions({
      db: input.db,
      owner: input.owner ?? 'owner',
      brain: input.brain ?? 'work',
      candidatePages,
      authorizedCorrections: input.authorizedClaimCorrections,
    })

    const reasons: string[] = []
    if (afterAccuracy < EVAL_GATE_MIN_ACCURACY) {
      reasons.push(`citedAccuracy ${(afterAccuracy * 100).toFixed(1)}% < 90.0%`)
    }
    if (flip.regressions.length > EVAL_GATE_MAX_REGRESSIONS) {
      reasons.push(`McNemar regressions (${flip.regressions.length}: ${flip.regressions.join(', ')}) >= 2`)
    }
    if (editsCount > EVAL_GATE_MAX_NIGHTLY_EDITS) {
      reasons.push(`edits/night ${editsCount} > ${EVAL_GATE_MAX_NIGHTLY_EDITS}`)
    }
    if (truthLossRatio > EVAL_GATE_MAX_TRUTH_LOSS_RATIO) {
      reasons.push(`truth loss ${(truthLossRatio * 100).toFixed(1)}% > 25.0%`)
    }
    if (l4Leaks.length > 0) {
      reasons.push(`L4 leak(s) into work-brain: ${l4Leaks.join('; ')}`)
    }
    if (revertedBypasses.length > 0) {
      reasons.push(`Lexical revert guard triggered (${revertedBypasses[0]!.score.toFixed(2)} >= ${input.lexicalThreshold ?? EVAL_GATE_LEXICAL_REVERT_THRESHOLD})`)
    }
    if (claimContradictions.length > 0) {
      reasons.push(`owner_verified claim contradiction: ${claimContradictions[0]!.reason}`)
    }

    const passed = reasons.length === 0
    return {
      passed, shouldRollback: !passed, beforeAccuracy, afterAccuracy,
      regressions: flip.regressions, improvements: flip.improvements, mcnemar: flip.mcnemar,
      editsCount, truthLossRatio, l4Leaks, revertedBypasses, claimContradictions, quoteVerifyFailures,
      reason: passed ? 'Nightly Dream v3 eval gate passed' : reasons.join(' | '),
    }
  }

  private summarizeReport(
    system: SystemEvalReport['system'],
    results: SingleQuestionEvalResult[],
  ): SystemEvalReport {
    const total = results.length
    const passedCount = results.filter(r => r.passed).length
    const heldout = results.filter(r => r.split === 'heldout')
    const heldoutPassed = heldout.filter(r => r.passed).length
    const quoteCandidates = results.filter(r => !r.abstained)
    const quotePassed = quoteCandidates.filter(r => r.quoteVerified).length

    const byCategory: Record<string, { passed: number, total: number, rate: number }> = {}
    for (const r of results) {
      const bucket = byCategory[r.category] ?? { passed: 0, total: 0, rate: 0 }
      bucket.total += 1
      if (r.passed) bucket.passed += 1
      bucket.rate = bucket.total > 0 ? bucket.passed / bucket.total : 0
      byCategory[r.category] = bucket
    }

    return {
      system,
      totalQuestions: total,
      passedCount,
      citedAccuracy: total > 0 ? passedCount / total : 0,
      heldoutAccuracy: heldout.length > 0 ? heldoutPassed / heldout.length : 0,
      quoteVerifyRate: quoteCandidates.length > 0 ? quotePassed / quoteCandidates.length : 1,
      byCategory,
      results,
    }
  }
}

export function segmentTextForEval(text: string): string {
  return segmentForCjkFts(text, { forQuery: true })
}
