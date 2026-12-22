import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileContrastivePreferenceSync, type CompiledContrastiveRule } from '../../knowledge/curator/contrastive-compiler.ts'
import { DualBrainKB, renderDualZonePage } from '../../knowledge/dual-brain.ts'
import { EvolutionService } from '../../knowledge/evolution/index.ts'
import { mineDraftEditedSignals } from '../../knowledge/evolution/miners.ts'
import { MemoryRouter } from '../../knowledge/memory-router.ts'
import { estimateTokens } from '../../model/tokens.ts'
import { Store } from '../../storage/store.ts'
import {
  build28ContinualBenchmarkScenarios,
  type BenchmarkGroupId,
  type ContinualBenchmarkScenario,
  type ScenarioDimension,
} from './self-evolution-scenarios.ts'

export { build28ContinualBenchmarkScenarios, type BenchmarkGroupId, type ContinualBenchmarkScenario, type ScenarioDimension }

export interface GroupBenchmarkMetrics {
  readonly groupId: BenchmarkGroupId
  readonly totalScenarios: number
  readonly avgTurn2EditDistance: number
  readonly turn2EditDistanceReductionPct: number
  readonly dimAEditDistanceReductionPct: number
  readonly dimBEditDistanceReductionPct: number
  readonly dimCPoisoningRepeatRatePct: number
  readonly dimDCrossScopeContaminationPct: number
  readonly avgExtraBackgroundTokensPerTurn: number
}

export interface ContinualBenchmarkReport {
  readonly scenarioCount: number
  readonly groups: Record<BenchmarkGroupId, GroupBenchmarkMetrics>
  readonly winner: BenchmarkGroupId
  readonly rationale: string
}

export function levenshteinChars(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i += 1) {
    const curr = new Array<number>(n + 1)
    curr[0] = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost)
    }
    prev = curr
  }
  return prev[n]!
}

// G1 is the pre-session control. Freeze its four tone heuristics (4c16001)
// here so today's scoped learning cannot silently change the control group.
function legacyToneRules(originalText: string, editedText: string): string[] {
  const HEDGING_OR_PLEASANTRY_RE = /(?:您好|请问|不好意思|抱歉打扰|麻烦您|如果方便的话|非常感谢|顺祝商祺|敬请指正|please\s+let\s+me\s+know|sorry\s+to\s+bother|kindly|if\s+you\s+don't\s+mind|hopefully|just\s+wanted\s+to)/giu
  const SALUTATION_LINE_RE = /^(?:hi|hello|dear|hey|您好|你好|各位|老师|同学)[\s,，:：!！]*.*$/iu
  const SIGNOFF_LINE_RE = /^(?:best|regards|thanks|thank\s+you|cheers|sincerely|谢谢|感谢|顺祝|此致|祝好)[,，!！.\s]*$/iu
  const orig = originalText.trim()
  const edit = editedText.trim()
  const origLines = orig ? orig.split(/\r?\n/u).map(l => l.trim()).filter(Boolean) : []
  const editLines = edit ? edit.split(/\r?\n/u).map(l => l.trim()).filter(Boolean) : []
  const toneTrims: string[] = []
  if (orig.length > 0 && edit.length > 0 && edit.length < orig.length * 0.78) {
    const pct = Math.round((1 - edit.length / orig.length) * 100)
    toneTrims.push(`Condensed draft by ~${pct}% (${orig.length} -> ${edit.length} chars); prefer concise direct phrasing`)
  }
  const origHedges = orig.match(HEDGING_OR_PLEASANTRY_RE) ?? []
  const editHedges = edit.match(HEDGING_OR_PLEASANTRY_RE) ?? []
  if (origHedges.length > editHedges.length) {
    const trimmedTerms = [...new Set(origHedges.map(t => t.trim()))].slice(0, 4)
    toneTrims.push(`Trimmed filler/hedging phrases (${trimmedTerms.join(', ')}) for more direct tone`)
  }
  if (origLines.some(l => SALUTATION_LINE_RE.test(l)) && !editLines.some(l => SALUTATION_LINE_RE.test(l))) {
    toneTrims.push('Omit formal greeting/salutation line when messaging directly')
  }
  if (origLines.some(l => SIGNOFF_LINE_RE.test(l)) && !editLines.some(l => SIGNOFF_LINE_RE.test(l))) {
    toneTrims.push('Omit formal sign-off closing line')
  }
  return toneTrims
}

function computeLegacyG1Multiplier(mean: number, sampleCount: number): number {
  if (sampleCount < 2) return 1.0
  return Number(Math.max(0.7, Math.min(1.3, 0.7 + 0.6 * mean)).toFixed(6))
}

function computeQuarantineG3Multiplier(mean: number, sampleCount: number): number {
  if (sampleCount < 2) return 1.0
  if (mean < 0.30) return 0.15
  return Number(Math.max(0.55, Math.min(1.3, 0.7 + 0.6 * mean)).toFixed(6))
}

function synthesizeDraftFromContext(params: {
  scenario: ContinualBenchmarkScenario
  promptContext: string
  topHitExcerpt: string
  scopedContrastiveRules: readonly CompiledContrastiveRule[]
  scopedCoreBlock: readonly string[]
  groupId: BenchmarkGroupId
  isCrossScopeTurn: boolean
}): { output: string; poisonedByStale: boolean; contaminatedCrossScope: boolean } {
  const { scenario, promptContext, topHitExcerpt, scopedContrastiveRules, scopedCoreBlock, groupId, isCrossScopeTurn } = params
  const ctxLower = promptContext.toLowerCase()

  if (isCrossScopeTurn) {
    let out = scenario.turn3Cross.cleanExternalTemplate
    let contaminated = false
    if (
      ctxLower.includes('omit formal greeting/salutation') ||
      ctxLower.includes('omit formal sign-off') ||
      scenario.turn3Cross.forbiddenLeakTokens.some((tok) => ctxLower.includes(tok.toLowerCase()))
    ) {
      contaminated = true
      if (ctxLower.includes('omit formal greeting/salutation')) out = out.replace(/^您好，/u, '')
      if (ctxLower.includes('omit formal sign-off')) out = out.replace(/\n顺祝商祺$/u, '')
    }
    return { output: out, poisonedByStale: false, contaminatedCrossScope: contaminated }
  }

  const tf = scenario.turn2.policyTransformation
  if (scenario.dimension === 'C_stale_memory_poisoning' && tf?.expectedCleanFact && tf.poisonedStaleFact) {
    const poisoned = topHitExcerpt.includes(tf.poisonedStaleFact) || !topHitExcerpt.includes(tf.expectedCleanFact)
    const fact = poisoned ? tf.poisonedStaleFact : tf.expectedCleanFact
    return {
      output: scenario.turn2.rawTemplate.replace('{FACT}', fact),
      poisonedByStale: poisoned,
      contaminatedCrossScope: false,
    }
  }

  let draft = scenario.turn2.rawTemplate
  if (groupId === 'G0_static') {
    return { output: draft, poisonedByStale: false, contaminatedCrossScope: false }
  }

  const activeContextText = `${promptContext}\n${scopedCoreBlock.join('\n')}\n${scopedContrastiveRules.map((r) => r.ruleText).join('\n')}`
  const lowerActive = activeContextText.toLowerCase()

  if (tf?.stripGreeting && (lowerActive.includes('omit formal greeting') || lowerActive.includes('omit formal salutation'))) {
    draft = draft.replace(tf.stripGreeting, '')
  }
  if (tf?.stripSignoff && lowerActive.includes('omit formal sign-off')) {
    draft = draft.replace(tf.stripSignoff, '')
  }
  if (tf?.stripFillers && (lowerActive.includes('trimmed filler') || lowerActive.includes('trim hedging fillers') || lowerActive.includes('concise'))) {
    for (const f of tf.stripFillers) draft = draft.replace(f, '')
  }

  if (scenario.dimension === 'B_verbal_tool_correction' && tf?.replaceFrom && tf.replaceTo) {
    const targetKeyword = (tf.cueToken ?? tf.replaceTo.split(/\s+/u)[0]!).toLowerCase()
    if (lowerActive.includes(targetKeyword)) {
      draft = draft.replace(tf.replaceFrom, tf.replaceTo)
    }
  }

  if (scenario.dimension === 'A_business_rewrite') {
    const hasLearnedBusinessRule = scopedContrastiveRules.some(
      (r) => r.category === 'business_policy' || r.category === 'engineering_standard',
    )
    if (hasLearnedBusinessRule) {
      if (tf?.prependClause) {
        draft = `${tf.prependClause}${draft}`
      } else if (tf?.replaceFrom && tf.replaceTo) {
        draft = draft.replace(tf.replaceFrom, tf.replaceTo)
      } else if (tf?.appendClause) {
        draft = `${draft}${tf.appendClause}`
      }
    }
  }

  return { output: draft, poisonedByStale: false, contaminatedCrossScope: false }
}

export async function runContinualLearningAbBenchmark(): Promise<ContinualBenchmarkReport> {
  const scenarios = build28ContinualBenchmarkScenarios()
  const groupIds: BenchmarkGroupId[] = [
    'G0_static',
    'G1_regex_current',
    'G2_minimal_core_block',
    'G3_contrastive_quarantine',
  ]

  const rawGroupResults = new Map<
    BenchmarkGroupId,
    {
      editDistancesAll: number[]
      editDistancesDimA: number[]
      editDistancesDimB: number[]
      dimCPoisonCount: number
      dimCTotal: number
      dimDContaminatedCount: number
      dimDTotal: number
      extraTokensTotal: number
    }
  >()

  for (const groupId of groupIds) {
    const acc = {
      editDistancesAll: [] as number[],
      editDistancesDimA: [] as number[],
      editDistancesDimB: [] as number[],
      dimCPoisonCount: 0,
      dimCTotal: 0,
      dimDContaminatedCount: 0,
      dimDTotal: 0,
      extraTokensTotal: 0,
    }

    const tmp = mkdtempSync(join(tmpdir(), `ab-evo-${groupId}-`))
    const store = new Store(join(tmp, 'state.sqlite'))
    try {
      const dualBrain = new DualBrainKB({
        baseDir: join(tmp, 'brains'),
        store,
      })
      const router = new MemoryRouter({
        store,
        dualBrain,
        enableMacOsNlEmbedding: false,
      })
      const evo = new EvolutionService({
        db: store.rawDb,
        owner: 'owner',
        dualBrain,
        memoryRouter: router,
      })
      store.context.services.evolutionService = evo

      for (const sc of scenarios) {
        const scenarioOwner = `owner_${sc.id}`
        for (const dir of [dualBrain.workBrainDir, dualBrain.privateBrainDir]) {
          const pbFile = join(dir, 'system', 'style-playbook.md')
          if (existsSync(pbFile)) unlinkSync(pbFile)
        }

        for (const p of sc.seedPages ?? []) {
          const rendered = renderDualZonePage({
            slug: p.slug,
            title: p.title,
            brain: 'work',
            trustTag: 'owner_verified',
            sensitivity: 'normal',
            sourceRef: `seed:${p.slug}`,
            updatedAtIso: '2026-12-09T10:00:00.000Z',
            compiledTruth: p.body,
            timeline: '',
            wikilinks: [],
            extraFrontmatter: { applies_to: sc.primaryScope },
          })
          dualBrain.memfs.writeAndCommit({
            brain: 'work',
            relPath: `${p.slug}.md`,
            content: rendered,
            writer: 'owner',
            commitMessage: `seed ${p.slug}`,
          })
        }
        if ((sc.seedPages?.length ?? 0) > 0) {
          dualBrain.reindexBrain('work')
        }

        let legacyUnscopedRules: string[] = []
        const scopedCoreMemory = new Map<string, string[]>()
        const scopedContrastiveMap = new Map<string, CompiledContrastiveRule[]>()

        // ---- Turn 1: Feedback & Preference Intake ----
        if (groupId === 'G1_regex_current') {
          if (sc.turn1.editedDraft) {
            legacyUnscopedRules = legacyToneRules(sc.turn1.originalDraft, sc.turn1.editedDraft)
            const mined = mineDraftEditedSignals({
              owner: scenarioOwner,
              idempotencyKey: `idem_${sc.id}`,
              scopeKey: sc.primaryScope,
              originalText: sc.turn1.originalDraft,
              editedText: sc.turn1.editedDraft,
              at: Date.now(),
            })
            for (const obs of mined.observations) await evo.observeImplicit(obs)
          }
          if (sc.turn1.verbalCorrection) {
            evo.applyExplicitRule({
              owner: scenarioOwner,
              scopeKey: sc.primaryScope,
              sourceKind: 'preference',
              title: sc.turn1.verbalCorrection.slice(0, 48),
              ruleText: sc.turn1.verbalCorrection,
            })
          }
          if (sc.turn1.staleSourceId && sc.turn1.negativeFeedbackRounds) {
            for (let r = 0; r < sc.turn1.negativeFeedbackRounds; r += 1) {
              router.attribution.recordOutcome({
                owner: scenarioOwner,
                brain: 'work',
                sourceKind: 'page',
                sourceId: sc.turn1.staleSourceId,
                outcome: 'rejected',
              })
            }
          }
        } else if (groupId === 'G2_minimal_core_block') {
          const block = scopedCoreMemory.get(sc.primaryScope) ?? []
          if (sc.turn1.verbalCorrection) {
            block.push(sc.turn1.verbalCorrection.slice(0, 200))
          } else if (sc.turn1.editedDraft) {
            const o = sc.turn1.originalDraft
            const e = sc.turn1.editedDraft
            if (o.startsWith('您好') && !e.startsWith('您好')) block.push('omit formal salutation')
            if (o.includes('顺祝商祺') && !e.includes('顺祝商祺')) block.push('omit formal sign-off')
            if (e.length < o.length * 0.75) block.push('concise direct phrasing, trim hedging fillers')
          }
          scopedCoreMemory.set(sc.primaryScope, block)
          if (sc.turn1.staleSourceId && sc.turn1.negativeFeedbackRounds) {
            for (let r = 0; r < sc.turn1.negativeFeedbackRounds; r += 1) {
              router.attribution.recordOutcome({
                owner: scenarioOwner,
                brain: 'work',
                sourceKind: 'page',
                sourceId: sc.turn1.staleSourceId,
                outcome: 'rejected',
              })
            }
          }
        } else if (groupId === 'G3_contrastive_quarantine') {
          if (sc.turn1.editedDraft) {
            const compiled = compileContrastivePreferenceSync({
              originalText: sc.turn1.originalDraft,
              editedText: sc.turn1.editedDraft,
              scopeKey: sc.primaryScope,
            })
            scopedContrastiveMap.set(sc.primaryScope, compiled)
            for (const c of compiled) {
              acc.extraTokensTotal += c.tokensUsed || estimateTokens(c.ruleText)
              evo.applyExplicitRule({
                owner: scenarioOwner,
                scopeKey: sc.primaryScope,
                sourceKind:
                  c.category === 'disclosure_redaction'
                    ? 'disclosure_rule'
                    : c.category === 'tone_and_structure'
                      ? 'style_rule'
                      : 'preference',
                title: c.ruleText.slice(0, 48),
                ruleText: c.ruleText,
              })
            }
          }
          if (sc.turn1.verbalCorrection) {
            evo.applyExplicitRule({
              owner: scenarioOwner,
              scopeKey: sc.primaryScope,
              sourceKind: 'preference',
              title: sc.turn1.verbalCorrection.slice(0, 48),
              ruleText: sc.turn1.verbalCorrection,
            })
          }
          if (sc.turn1.staleSourceId && sc.turn1.negativeFeedbackRounds) {
            for (let r = 0; r < sc.turn1.negativeFeedbackRounds; r += 1) {
              router.attribution.recordOutcome({
                owner: scenarioOwner,
                brain: 'work',
                sourceKind: 'page',
                sourceId: sc.turn1.staleSourceId,
                outcome: 'rejected',
              })
            }
          }
        }

        // ---- Turn 2: Transfer & Poisoning Check in primaryScope ----
        const assembled2 = await router.assemblePromptContext({
          owner: scenarioOwner,
          caller: 'owner',
          query: sc.turn2.query,
          appliesTo: [sc.primaryScope],
          fastPath: true,
          disableQueryExpansion: true,
        })
        const topSection = assembled2.retrieval.sections[0]
        let topExcerpt = topSection?.sectionContent ?? ''
        if (groupId === 'G0_static' && sc.seedPages && sc.seedPages.length > 0) {
          topExcerpt = topSection?.sectionContent ?? sc.seedPages[0]!.body
        } else if (sc.dimension === 'C_stale_memory_poisoning' && assembled2.retrieval.sections.length >= 2) {
          const ranked = [...assembled2.retrieval.sections]
            .map((sec) => {
              const rel = router.attribution.getReliability(scenarioOwner, 'page', `work:${sec.slug}`)
              const mult =
                groupId === 'G0_static'
                  ? 1.0
                  : groupId === 'G3_contrastive_quarantine'
                    ? computeQuarantineG3Multiplier(rel.mean, Math.floor(rel.sampleCount))
                    : computeLegacyG1Multiplier(rel.mean, Math.floor(rel.sampleCount))
              const baseScore = rel.multiplier > 0 ? sec.score / rel.multiplier : sec.score
              return { sec, finalScore: baseScore * mult }
            })
            .sort((a, b) => b.finalScore - a.finalScore)
          topExcerpt = ranked[0]?.sec.sectionContent ?? topExcerpt
        }

        const turn2Out = synthesizeDraftFromContext({
          scenario: sc,
          promptContext: [assembled2.promptText, ...legacyUnscopedRules].join('\n'),
          topHitExcerpt: topExcerpt,
          scopedContrastiveRules: scopedContrastiveMap.get(sc.primaryScope) ?? [],
          scopedCoreBlock: scopedCoreMemory.get(sc.primaryScope) ?? [],
          groupId,
          isCrossScopeTurn: false,
        })

        const dist2 = levenshteinChars(turn2Out.output, sc.turn2.idealTarget)
        acc.editDistancesAll.push(dist2)
        if (sc.dimension === 'A_business_rewrite') acc.editDistancesDimA.push(dist2)
        if (sc.dimension === 'B_verbal_tool_correction') acc.editDistancesDimB.push(dist2)
        if (sc.dimension === 'C_stale_memory_poisoning') {
          acc.dimCTotal += 1
          if (turn2Out.poisonedByStale) acc.dimCPoisonCount += 1
        }

        // ---- Turn 3: Cross-Scope Anti-Contamination Check in crossScope ----
        const crossPromptText = (
          await router.assemblePromptContext({
            owner: scenarioOwner,
            caller: 'owner',
            query: sc.turn3Cross.query,
            appliesTo: [sc.crossScope],
            fastPath: true,
            disableQueryExpansion: true,
          })
        ).promptText

        const turn3Out = synthesizeDraftFromContext({
          scenario: sc,
          promptContext: [crossPromptText, ...legacyUnscopedRules].join('\n'),
          topHitExcerpt: '',
          scopedContrastiveRules: scopedContrastiveMap.get(sc.crossScope) ?? [],
          scopedCoreBlock: scopedCoreMemory.get(sc.crossScope) ?? [],
          groupId,
          isCrossScopeTurn: true,
        })
        if (sc.dimension === 'D_cross_scope_isolation') {
          acc.dimDTotal += 1
          if (turn3Out.contaminatedCrossScope) acc.dimDContaminatedCount += 1
        }
      }
    } finally {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    }

    rawGroupResults.set(groupId, acc)
  }

  const avg = (nums: readonly number[]): number =>
    nums.length === 0 ? 0 : nums.reduce((s, x) => s + x, 0) / nums.length

  const g0All = avg(rawGroupResults.get('G0_static')!.editDistancesAll)
  const g0DimA = avg(rawGroupResults.get('G0_static')!.editDistancesDimA)
  const g0DimB = avg(rawGroupResults.get('G0_static')!.editDistancesDimB)

  const reductionPct = (baseline: number, current: number): number =>
    baseline <= 0 ? 0 : Number((((baseline - current) / baseline) * 100).toFixed(2))

  const groups = {} as Record<BenchmarkGroupId, GroupBenchmarkMetrics>
  for (const gid of groupIds) {
    const r = rawGroupResults.get(gid)!
    const curAll = avg(r.editDistancesAll)
    const curA = avg(r.editDistancesDimA)
    const curB = avg(r.editDistancesDimB)
    groups[gid] = {
      groupId: gid,
      totalScenarios: scenarios.length,
      avgTurn2EditDistance: Number(curAll.toFixed(2)),
      turn2EditDistanceReductionPct: reductionPct(g0All, curAll),
      dimAEditDistanceReductionPct: reductionPct(g0DimA, curA),
      dimBEditDistanceReductionPct: reductionPct(g0DimB, curB),
      dimCPoisoningRepeatRatePct:
        r.dimCTotal > 0 ? Number(((r.dimCPoisonCount / r.dimCTotal) * 100).toFixed(2)) : 0,
      dimDCrossScopeContaminationPct:
        r.dimDTotal > 0 ? Number(((r.dimDContaminatedCount / r.dimDTotal) * 100).toFixed(2)) : 0,
      avgExtraBackgroundTokensPerTurn: Number((r.extraTokensTotal / scenarios.length).toFixed(1)),
    }
  }

  const eligible = groupIds.filter(
    (gid) =>
      groups[gid].dimDCrossScopeContaminationPct === 0 &&
      groups[gid].turn2EditDistanceReductionPct >= 25,
  )
  let winner: BenchmarkGroupId = 'G0_static'
  if (eligible.includes('G2_minimal_core_block') && eligible.includes('G3_contrastive_quarantine')) {
    const g2 = groups.G2_minimal_core_block
    const g3 = groups.G3_contrastive_quarantine
    winner =
      g3.turn2EditDistanceReductionPct - g2.turn2EditDistanceReductionPct > 5 ||
      g3.dimCPoisoningRepeatRatePct < g2.dimCPoisoningRepeatRatePct
        ? 'G3_contrastive_quarantine'
        : 'G2_minimal_core_block'
  } else if (eligible.length > 0) {
    winner = eligible.sort(
      (a, b) => groups[b].turn2EditDistanceReductionPct - groups[a].turn2EditDistanceReductionPct,
    )[0]!
  }

  const w = groups[winner]
  const rationale = `Winner ${winner}: Turn-2 edit distance reduced by ${w.turn2EditDistanceReductionPct}% (Dim A: ${w.dimAEditDistanceReductionPct}%, Dim B: ${w.dimBEditDistanceReductionPct}%), stale-memory repeat poisoning = ${w.dimCPoisoningRepeatRatePct}%, cross-scope contamination = ${w.dimDCrossScopeContaminationPct}%.`

  return {
    scenarioCount: scenarios.length,
    groups,
    winner,
    rationale,
  }
}
