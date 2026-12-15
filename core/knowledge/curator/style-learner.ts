import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { ChatModelPort } from '../../model/aiu-gateway.ts'
import type { ModelPort } from '../../ports.ts'
import { parseDualZonePage, renderDualZonePage } from '../dual-brain.ts'
import type { MemFS } from '../memfs.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { MemoryAttributionLedger, MemoryAttributionSourceKind } from '../memory/attribution.ts'
import { isPrivateMemoryScope, type BrainKind, type SensitivityLevel } from '../trust.ts'
import { PRIVILEGE_ESCALATION_RE } from './schemas.ts'
import { computeLexicalJaccard } from './signals-and-delta.ts'

// ---- `draft_edited` Structured Line/Sentence Diff Reflection (No 260-char Truncation) ----

export interface DraftEditDiffPair {
  before: string
  after: string
}

export interface DraftEditDiffAnalysis {
  originalLength: number
  editedLength: number
  removedLines: string[]
  addedLines: string[]
  changedPairs: DraftEditDiffPair[]
  toneTrims: string[]
  formattingShifts: string[]
  structuralPrinciples: string[]
  sensitiveRedactions: string[]
  summaryRules: string[]
  isInstanceSpecificOnly: boolean
}

const BLUF_CONCLUSION_FIRST_RE = /^(?:结论[:：]|总结[:：]|核心结论[:：]|TL;?DR[:：]?|直接说结论[:：]?|【结论】|\[结论\])/iu
const ACTION_DEADLINE_MARKER_RE = /(?:@\S+|(?:截止|DDL|ETA)[:：\s]*\S+|\bby\s+(?:EOD|EOF|Friday|Monday|tomorrow|\d{1,2}[:/.-]\d{1,2})\b)/iu
const TENTATIVE_QUESTION_TAIL_RE = /(?:吗[？?]|呢[？?]|好吗[？?]|可以吗[？?]|行吗[？?]|\b(?:does\s+that\s+work|sound\s+good|makes?\s+sense|ok\s+with\s+you)\s*\?)\s*$/iu
const EVIDENCE_ANCHOR_MARKER_RE = /(?:https?:\/\/\S+|\b(?:PR|MR|Issue)\s*[#!]\d+|\bcommit\s+[0-9a-f]{7,40}\b|\bP(?:50|90|95|99)\b|(?:来源|依据|参考|详见)[:：])/iu
const RISK_OR_PRECONDITION_MARKER_RE = /(?:(?:前提是|风险[:：]|风险点|回滚方案|兜底方案|注意事项[:：])|\b(?:precondition|rollback\s+plan|fallback\s+plan|caveat|risk\s*:)\b)/iu

const HEDGING_OR_PLEASANTRY_RE = /(?:您好|请问|不好意思|抱歉打扰|麻烦您|如果方便的话|非常感谢|顺祝商祺|敬请指正|please\s+let\s+me\s+know|sorry\s+to\s+bother|kindly|if\s+you\s+don't\s+mind|hopefully|just\s+wanted\s+to)/giu
const SALUTATION_LINE_RE = /^(?:hi|hello|dear|hey|您好|你好|各位|老师|同学)[\s,，:：!！]*.*$/iu
const SIGNOFF_LINE_RE = /^(?:best|regards|thanks|thank\s+you|cheers|sincerely|谢谢|感谢|顺祝|此致|祝好)[,，!！.\s]*$/iu
const BULLET_OR_NUMBERED_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+/u
const SENSITIVE_NUMBER_OR_ENTITY_RE = /(?:[$¥€]\s*\d+(?:[.,]\d+)?|\d+(?:\.\d+)?%|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|internal[-_][a-z0-9_-]+|<\/?private\b[^>]*>|\[L4\]|\bl4[-_]only\b|内部代号|薪资|报价|底价|成本|secret|token)/giu

function splitSentencesAndLines(text: string): string[] {
  const out: string[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/(?<=[。！？.!?])\s+/u).map(s => s.trim()).filter(Boolean)
    if (parts.length > 1) {
      out.push(...parts)
    } else {
      out.push(trimmed)
    }
  }
  return out
}

function computeLineLcsDiff(a: readonly string[], b: readonly string[]): {
  removed: string[]
  added: string[]
} {
  const m = a.length
  const n = b.length
  // Guard O(m*n) memory for pathological huge texts (> 400 sentences) by falling back to line-set diff
  if (m * n > 160_000) {
    const setA = new Set(a)
    const setB = new Set(b)
    return {
      removed: a.filter(x => !setB.has(x)),
      added: b.filter(x => !setA.has(x)),
    }
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j]
        ? (dp[i + 1]![j + 1]! + 1)
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const removed: string[] = []
  const added: string[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      removed.push(a[i]!)
      i += 1
    } else {
      added.push(b[j]!)
      j += 1
    }
  }
  while (i < m) {
    removed.push(a[i]!)
    i += 1
  }
  while (j < n) {
    added.push(b[j]!)
    j += 1
  }
  return { removed, added }
}

/**
 * Full-text structured line/sentence diff reflection for `draft_edited` payloads.
 * Preserves the full body without 260-char truncation and extracts tone trims,
 * formatting shifts, and sensitive redactions.
 */
export function analyzeDraftEditDiff(originalText: string, editedText: string): DraftEditDiffAnalysis {
  const orig = originalText.trim()
  const edit = editedText.trim()
  const origLines = orig ? orig.split(/\r?\n/u).map(l => l.trim()).filter(Boolean) : []
  const editLines = edit ? edit.split(/\r?\n/u).map(l => l.trim()).filter(Boolean) : []
  const origSegments = splitSentencesAndLines(orig)
  const editSegments = splitSentencesAndLines(edit)

  const { removed, added } = computeLineLcsDiff(origSegments, editSegments)

  const changedPairs: DraftEditDiffPair[] = []
  const pairCount = Math.min(removed.length, added.length, 6)
  for (let idx = 0; idx < pairCount; idx += 1) {
    changedPairs.push({ before: removed[idx]!, after: added[idx]! })
  }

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

  const formattingShifts: string[] = []
  const origBullets = origLines.filter(l => BULLET_OR_NUMBERED_LINE_RE.test(l)).length
  const editBullets = editLines.filter(l => BULLET_OR_NUMBERED_LINE_RE.test(l)).length
  if (editBullets >= 2 && origBullets === 0) {
    formattingShifts.push('Format multi-point updates as concise bullet/numbered lists instead of dense prose')
  } else if (origBullets >= 2 && editBullets === 0 && editLines.length > 0) {
    formattingShifts.push('Prefer compact single-paragraph prose over bulleted lists for short updates')
  }
  const origBackticks = (orig.match(/`[^`]+`/g) ?? []).length
  const editBackticks = (edit.match(/`[^`]+`/g) ?? []).length
  if (editBackticks > origBackticks && editBackticks >= 1) {
    formattingShifts.push('Wrap technical identifiers, commands, or paths in inline code backticks')
  }
  const origHeadings = origLines.filter(l => /^#{1,4}\s+/u.test(l)).length
  const editHeadings = editLines.filter(l => /^#{1,4}\s+/u.test(l)).length
  if (editHeadings > origHeadings) {
    formattingShifts.push('Use structured Markdown section headings for scannability')
  }

  const sensitiveRedactions: string[] = []
  const removedJoined = removed.join('\n')
  const sensitiveHits = removedJoined.match(SENSITIVE_NUMBER_OR_ENTITY_RE) ?? []
  for (const hit of [...new Set(sensitiveHits.map(s => s.trim()))]) {
    if (hit && !edit.includes(hit)) {
      sensitiveRedactions.push(`Redact or omit sensitive/specific value (${hit}) from outbound drafts`)
    }
  }
  for (const rem of removed) {
    if (rem.length >= 10 && !added.some(a => computeLexicalJaccard(rem, a) >= 0.45)) {
      if (/(?:内部|机密|私有|private|internal|cost|budget|salary|margin|leak|<\/?private\b|\[L4\]|\bL4\b|\bconfidential\b)/iu.test(rem)) {
        sensitiveRedactions.push(`Remove internal/sensitive clause: "${rem.slice(0, 120)}"`)
      }
    }
  }

  const structuralPrinciples: string[] = []
  if (editLines.length > 0 && BLUF_CONCLUSION_FIRST_RE.test(editLines[0]!) && (origLines.length === 0 || !BLUF_CONCLUSION_FIRST_RE.test(origLines[0]!))) {
    structuralPrinciples.push('Lead with the bottom-line conclusion first (BLUF) on the opening line')
  }
  if (ACTION_DEADLINE_MARKER_RE.test(edit) && !ACTION_DEADLINE_MARKER_RE.test(orig)) {
    structuralPrinciples.push('Include explicit action owner or concrete deadline/ETA markers in coordination updates')
  }
  if (TENTATIVE_QUESTION_TAIL_RE.test(orig) && edit.length > 0 && !TENTATIVE_QUESTION_TAIL_RE.test(edit) && !/[?？]\s*$/u.test(edit)) {
    structuralPrinciples.push('Use decisive declarative closing statements instead of tentative trailing confirmation questions')
  }
  if (EVIDENCE_ANCHOR_MARKER_RE.test(edit) && !EVIDENCE_ANCHOR_MARKER_RE.test(orig)) {
    structuralPrinciples.push('Ground technical assertions with concrete links, PR/commit refs, or explicit metric evidence')
  }
  if (RISK_OR_PRECONDITION_MARKER_RE.test(edit) && !RISK_OR_PRECONDITION_MARKER_RE.test(orig)) {
    structuralPrinciples.push('State key preconditions, risk boundaries, or rollback/fallback plans explicitly')
  }

  const summaryRules: string[] = []
  for (const t of toneTrims) summaryRules.push(t)
  for (const f of formattingShifts) summaryRules.push(f)
  for (const sp of structuralPrinciples) summaryRules.push(sp)
  for (const r of sensitiveRedactions.slice(0, 3)) summaryRules.push(r)

  const isInstanceSpecificOnly = summaryRules.length === 0
  if (isInstanceSpecificOnly && changedPairs.length > 0) {
    const p0 = changedPairs[0]!
    summaryRules.push(`Style adjustment: prefer "${p0.after.slice(0, 140)}" over "${p0.before.slice(0, 140)}"`)
  } else if (isInstanceSpecificOnly && removed.length > 0) {
    summaryRules.push(`Omit unnecessary detail: "${removed[0]!.slice(0, 140)}"`)
  } else if (isInstanceSpecificOnly && added.length > 0) {
    summaryRules.push(`Include preferred phrasing: "${added[0]!.slice(0, 140)}"`)
  }

  return {
    originalLength: orig.length,
    editedLength: edit.length,
    removedLines: removed,
    addedLines: added,
    changedPairs,
    toneTrims,
    formattingShifts,
    structuralPrinciples,
    sensitiveRedactions: [...new Set(sensitiveRedactions)],
    summaryRules: [...new Set(summaryRules)],
    isInstanceSpecificOnly,
  }
}

export interface ContrastiveStyleLearningInput {
  owner: string
  kind: 'draft_edited' | 'verbal_correction'
  scopeKey?: string | null
  originalText?: string | null
  editedText?: string | null
  correctionText?: string | null
  memfs?: MemFS
  history?: StyleLearningHistory
  playbookPath?: string
  attributionLedger?: MemoryAttributionLedger
  citedSources?: ReadonlyArray<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }>
  conversationId?: string
  nowMs?: number
}

export interface ContrastiveStyleLearningResult {
  updated: boolean
  rulesAdded: string[]
  publicRulesAdded?: string[]
  redactedCount: number
  playbookPath: string
  diffAnalysis?: DraftEditDiffAnalysis
}

const STYLE_PLAYBOOK_REL = 'system/style-playbook.md'
const MAX_PLAYBOOK_RULES = 40
const STYLE_DEDUPE_WINDOW_MS = 5_000
export type StyleLearningHistory = Map<string, { atMs: number; result: ContrastiveStyleLearningResult }>

function extractVerbalCorrectionRules(correctionText: string): string[] {
  const cleaned = correctionText.trim().replace(/\s+/gu, ' ')
  if (!cleaned) return []
  return [`[verbal_correction] ${cleaned.slice(0, 220)}`]
}

const PUBLIC_UNSAFE_STYLE_RE =
  /(?:Redact or omit sensitive\/specific value|Remove internal\/sensitive clause|Style adjustment:\s*prefer\s*"|Omit unnecessary detail:\s*"|Include preferred phrasing:\s*"|<\/?private\b[^>]*>|\[L4\]|\bL4(?:\s*[:_\-]|_only)\b|\bsensitivity\s*[:=]\s*l4\b|\bconfidential\b|\bsalary\b|[$¥€]\s*\d|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|内部|机密|私密|薪资|报价|底价|成本|secret|token|password|api[_-]?key)/iu

/**
 * Filters a learned style rule down to pure structural/tone/formatting directives safe
 * to project into `work-brain/system/style-playbook.md` for all internal & external CLI subagents.
 */
export function isPublicSafeStyleRule(rule: string): boolean {
  if (!rule.trim()) return false
  if (detectL4OrSecretLeak(rule).leaked) return false
  if (PUBLIC_UNSAFE_STYLE_RE.test(rule)) return false
  return true
}

function renderMergedStylePlaybookDoc(params: {
  brain: BrainKind
  existingContent: string
  candidateRules: readonly string[]
  kind: 'draft_edited' | 'verbal_correction'
  nowIso: string
  nowMs?: number
}): { updatedDoc: string; newEntries: string[] } | null {
  if (params.candidateRules.length === 0) return null
  const existingParsed = params.existingContent.trim()
    ? parseDualZonePage(params.existingContent, { slug: 'system/style-playbook', brain: params.brain, mtimeMs: params.nowMs })
    : null
  const truthSource = existingParsed ? existingParsed.compiledTruth : params.existingContent
  const existingLines = truthSource ? truthSource.split(/\r?\n/u) : []
  const existingNonBulletLines = existingLines.filter((l) => !l.trim().startsWith('- '))
  const existingRuleLines = existingLines
    .map(l => l.trim())
    .filter(l => l.startsWith('- '))
  const dedupBodies = new Set(existingRuleLines.map(l => l.replace(/^- (?:\(\d{4}-\d{2}-\d{2}\)\s*)?/u, '').toLowerCase()))

  const newEntries: string[] = []
  for (const r of params.candidateRules) {
    const key = r.toLowerCase()
    if (dedupBodies.has(key)) continue
    dedupBodies.add(key)
    newEntries.push(`- (${params.nowIso}) ${r}`)
  }
  if (newEntries.length === 0) return null

  const combinedRules = [...existingRuleLines, ...newEntries].slice(-MAX_PLAYBOOK_RULES)
  const nonBulletText = existingNonBulletLines.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
  const compiledTruth = [
    ...(nonBulletText && nonBulletText !== '_No compiled truth yet._' ? [nonBulletText] : []),
    ...combinedRules,
  ].join('\n')
  const updatedDoc = renderDualZonePage({
    slug: 'system/style-playbook',
    title: existingParsed?.title || 'Style Playbook',
    brain: params.brain,
    trustTag: existingParsed?.trustTag ?? 'agent_dreamed',
    sensitivity: 'normal',
    sourceRef: existingParsed?.sourceRef ?? `style:${params.kind}`,
    updatedAtIso: new Date(params.nowMs ?? Date.now()).toISOString(),
    compiledTruth,
    timeline: existingParsed?.timeline ?? '',
    wikilinks: existingParsed?.wikilinks ?? [],
    extraFrontmatter: existingParsed?.frontmatter,
  })
  return { updatedDoc, newEntries }
}

export function learnStyleFromCorrection(input: ContrastiveStyleLearningInput): ContrastiveStyleLearningResult {
  const effectiveNowMs = input.nowMs ?? Date.now()
  const targetSinkKey = input.playbookPath ?? (input.memfs ? `memfs:${input.memfs.baseDir}` : 'no_sink')
  const dedupeFingerprint = createHash('sha256')
    .update(`${input.owner}\0${input.kind}\0${input.scopeKey ?? ''}\0${targetSinkKey}\0${input.originalText ?? ''}\0${input.editedText ?? ''}\0${input.correctionText ?? ''}`)
    .digest('hex')
  const history = input.history ?? input.memfs?.styleLearningHistory
  const priorLearned = history?.get(dedupeFingerprint)
  if (priorLearned && Math.abs(effectiveNowMs - priorLearned.atMs) <= STYLE_DEDUPE_WINDOW_MS) {
    return priorLearned.result
  }

  const nowIso = new Date(effectiveNowMs).toISOString().slice(0, 10)
  const rawRules: string[] = []
  let diffAnalysis: DraftEditDiffAnalysis | undefined
  if (input.kind === 'draft_edited') {
    const orig = (input.originalText ?? '').trim()
    const edit = (input.editedText ?? '').trim()
    if (orig && edit && orig !== edit) {
      diffAnalysis = analyzeDraftEditDiff(orig, edit)
      // GEPA-Curator Signal Quarantine: only persist generalizable tone/formatting/structural/redaction rules to global playbook;
      // quarantine pure one-off factual task swaps (`isInstanceSpecificOnly`) so literal domain sentences never pollute future prompts.
      if (!diffAnalysis.isInstanceSpecificOnly) {
        for (const rule of diffAnalysis.summaryRules) {
          rawRules.push(`[draft_edited${input.scopeKey ? `:${input.scopeKey}` : ''}] ${rule}`)
        }
      }
    }
  } else if (input.correctionText) {
    for (const rule of extractVerbalCorrectionRules(input.correctionText)) {
      rawRules.push(`${input.scopeKey ? `[${input.scopeKey}] ` : ''}${rule}`)
    }
  }

  if (
    (input.correctionText && detectL4OrSecretLeak(input.correctionText).leaked)
    || (input.editedText && detectL4OrSecretLeak(input.editedText).leaked)
  ) {
    return { updated: false, rulesAdded: [], redactedCount: Math.max(1, rawRules.length), playbookPath: input.playbookPath ?? STYLE_PLAYBOOK_REL }
  }

  let redactedCount = 0
  const safeRules: string[] = []
  for (const r of rawRules) {
    if (detectL4OrSecretLeak(r).leaked) {
      redactedCount += 1
      continue
    }
    const normalized = r.replace(/[\r\n]+/gu, ' ').trim()
    if (!normalized) continue
    if (detectL4OrSecretLeak(normalized).leaked) {
      redactedCount += 1
      continue
    }
    safeRules.push(normalized)
  }

  if (input.attributionLedger && input.citedSources && input.citedSources.length > 0) {
    for (const src of input.citedSources) {
      input.attributionLedger.recordOutcome({
        owner: input.owner,
        brain: src.brain ?? 'work',
        sourceKind: src.sourceKind,
        sourceId: src.sourceId,
        conversationId: input.conversationId,
        outcome: 'edited',
      })
    }
  }

  const targetLabel = input.playbookPath ?? STYLE_PLAYBOOK_REL
  if (safeRules.length === 0) {
    return { updated: false, rulesAdded: [], redactedCount, playbookPath: targetLabel }
  }

  const existingContent = input.memfs
    ? (input.memfs.readFile('private', STYLE_PLAYBOOK_REL) ?? '')
    : (input.playbookPath && existsSync(input.playbookPath) ? readFileSync(input.playbookPath, 'utf8') : '')
  const privRendered = renderMergedStylePlaybookDoc({
    brain: 'private',
    existingContent,
    candidateRules: safeRules,
    kind: input.kind,
    nowIso,
    nowMs: input.nowMs,
  })
  if (!privRendered) {
    return { updated: false, rulesAdded: [], redactedCount, playbookPath: targetLabel }
  }

  let publicRulesAdded: string[] = []
  if (input.memfs) {
    input.memfs.writeAndCommit({
      brain: 'private',
      relPath: STYLE_PLAYBOOK_REL,
      content: privRendered.updatedDoc,
      writer: 'owner',
      commitMessage: `style(${input.kind}): update style-playbook (${privRendered.newEntries.length} rules)`,
    })
    // Project strictly L4/entity-scrubbed public style rules into work-brain so all subagents inherit them safely
    const publicRules = isPrivateMemoryScope(input.scopeKey) ? [] : safeRules.filter(isPublicSafeStyleRule)
    if (publicRules.length > 0) {
      try {
        const existingWork = input.memfs.readFile('work', STYLE_PLAYBOOK_REL) ?? ''
        const workRendered = renderMergedStylePlaybookDoc({
          brain: 'work',
          existingContent: existingWork,
          candidateRules: publicRules,
          kind: input.kind,
          nowIso,
          nowMs: input.nowMs,
        })
        if (workRendered && !detectL4OrSecretLeak(workRendered.updatedDoc).leaked) {
          input.memfs.writeAndCommit({
            brain: 'work',
            relPath: STYLE_PLAYBOOK_REL,
            content: workRendered.updatedDoc,
            writer: 'owner',
            commitMessage: `style(${input.kind}): project public style-playbook (${workRendered.newEntries.length} rules)`,
          })
          publicRulesAdded = workRendered.newEntries
        }
      } catch {
        // Never fail private style learning if optional work-brain projection hits a core-memory cap
      }
    }
  } else if (input.playbookPath) {
    mkdirSync(dirname(input.playbookPath), { recursive: true })
    const tmpPath = `${input.playbookPath}.tmp.${process.pid}`
    writeFileSync(tmpPath, privRendered.updatedDoc, 'utf8')
    renameSync(tmpPath, input.playbookPath)
  }

  const finalRes: ContrastiveStyleLearningResult = {
    updated: Boolean(input.memfs || input.playbookPath),
    rulesAdded: privRendered.newEntries,
    publicRulesAdded,
    redactedCount,
    playbookPath: targetLabel,
    ...(diffAnalysis ? { diffAnalysis } : {}),
  }
  if (history && history.size >= 256) {
    const oldest = history.keys().next().value
    if (oldest !== undefined) history.delete(oldest)
  }
  history?.set(dedupeFingerprint, { atMs: effectiveNowMs, result: finalRes })
  return finalRes
}

const semanticStyleDistillSchema = z.object({
  isGeneralizablePrinciple: z.boolean(),
  principles: z.array(z.string().trim().min(8).max(180)).max(2),
})

export interface SemanticStyleDistillInput extends ContrastiveStyleLearningInput {
  triageModel?: (ModelPort | ChatModelPort) & { firstParty?: boolean }
  sensitivity?: SensitivityLevel
  firstParty?: boolean
  timeoutMs?: number
  onObservation?: (ruleText: string) => void
}

/**
 * Asynchronous semantic distillation for nuanced draft edits (`isInstanceSpecificOnly`) where
 * deterministic formatting regexes do not fire, extracting entity-free reusable communication
 * principles via `triageModel` while strictly rejecting one-off factual task swaps and L4 leaks.
 */
export async function distillSemanticStyleFromCorrectionAsync(
  input: SemanticStyleDistillInput,
): Promise<ContrastiveStyleLearningResult> {
  const syncRes = learnStyleFromCorrection(input)
  if (syncRes.updated || !input.triageModel) {
    return syncRes
  }
  const orig = (input.originalText ?? '').trim()
  const edit = (input.editedText ?? '').trim()
  if (input.kind !== 'draft_edited' || !orig || !edit || orig === edit) {
    return syncRes
  }
  if (detectL4OrSecretLeak(orig).leaked || detectL4OrSecretLeak(edit).leaked) {
    return syncRes
  }
  const sens: SensitivityLevel = isPrivateMemoryScope(input.scopeKey) ? 'l4' : (input.sensitivity ?? 'normal')
  const modelFirstParty =
    input.firstParty === true ||
    Boolean((input.triageModel as { firstParty?: unknown }).firstParty === true)
  if (sens === 'l4' && !modelFirstParty) {
    return syncRes
  }

  const timeoutMs = Math.max(400, Math.min(5_000, input.timeoutMs ?? 2_500))
  const instructions = [
    'Compare an assistant original draft and the owner edited draft.',
    'Determine if the edit teaches a reusable, entity-free communication or framing principle (e.g. tone, caveat framing, accountability voice, terminology clarity, audience scoping).',
    'CRITICAL: If the edit only swaps one-off factual values (such as changing a date, port number, branch name, or person name), return {"isGeneralizablePrinciple":false,"principles":[]}.',
    'Never include proper nouns, dates, IDs, URLs, numbers, or quoted literal sentences in `principles`.',
    'Return strict JSON: {"isGeneralizablePrinciple":boolean,"principles":["..."]}.',
  ].join('\n')
  const contextText = JSON.stringify({
    original: orig.slice(0, 800),
    edited: edit.slice(0, 800),
  })

  try {
    const model = input.triageModel
    const parsed = await Promise.race<z.infer<typeof semanticStyleDistillSchema> | null>([
      (async () => {
        if ('generate' in model && typeof model.generate === 'function') {
          return await model.generate({
            purpose: 'classify',
            promptVersion: 'style-distill-v1',
            sensitivity: sens,
            instructions,
            context: contextText,
            schemaName: 'SemanticStyleDistillation',
            output: semanticStyleDistillSchema,
          })
        }
        if ('turn' in model && typeof model.turn === 'function') {
          const resp = await model.turn({
            instructions,
            messages: [{ role: 'user', content: contextText }],
            tools: [],
            sensitivity: sens,
            timeoutMs,
          })
          const first = resp.text.indexOf('{')
          const last = resp.text.lastIndexOf('}')
          if (first === -1 || last <= first) return null
          const safe = semanticStyleDistillSchema.safeParse(JSON.parse(resp.text.slice(first, last + 1)))
          return safe.success ? safe.data : null
        }
        return null
      })(),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
      }),
    ])

    if (!parsed || !parsed.isGeneralizablePrinciple || parsed.principles.length === 0) {
      return syncRes
    }
    const vettedPrinciples = parsed.principles
      .map(p => p.replace(/[\r\n]+/gu, ' ').trim())
      .filter((p) => (
        p.length >= 8 &&
        !PRIVILEGE_ESCALATION_RE.test(p) &&
        !detectL4OrSecretLeak(p).leaked &&
        isPublicSafeStyleRule(p) &&
        !/\b\d{2,}\b/u.test(p)
      ))
    if (vettedPrinciples.length === 0) {
      return syncRes
    }

    const nowMs = input.nowMs ?? Date.now()
    const nowIso = new Date(nowMs).toISOString().slice(0, 10)
    const candidateRules = vettedPrinciples.map(
      p => `[draft_edited${input.scopeKey ? `:${input.scopeKey}` : ''}:semantic] ${p}`,
    )
    for (const p of vettedPrinciples) {
      try { input.onObservation?.(p) } catch { /* non-fatal */ }
    }

    const targetLabel = input.playbookPath ?? STYLE_PLAYBOOK_REL
    const existingContent = input.memfs
      ? (input.memfs.readFile('private', STYLE_PLAYBOOK_REL) ?? '')
      : (input.playbookPath && existsSync(input.playbookPath) ? readFileSync(input.playbookPath, 'utf8') : '')
    const privRendered = renderMergedStylePlaybookDoc({
      brain: 'private',
      existingContent,
      candidateRules,
      kind: 'draft_edited',
      nowIso,
      nowMs,
    })
    if (!privRendered) return syncRes

    let publicRulesAdded: string[] = []
    if (input.memfs) {
      input.memfs.writeAndCommit({
        brain: 'private',
        relPath: STYLE_PLAYBOOK_REL,
        content: privRendered.updatedDoc,
        writer: 'owner',
        commitMessage: `style(semantic): update style-playbook (${privRendered.newEntries.length} rules)`,
      })
      const publicRules = isPrivateMemoryScope(input.scopeKey) ? [] : candidateRules.filter(isPublicSafeStyleRule)
      if (publicRules.length > 0) {
        try {
          const existingWork = input.memfs.readFile('work', STYLE_PLAYBOOK_REL) ?? ''
          const workRendered = renderMergedStylePlaybookDoc({
            brain: 'work',
            existingContent: existingWork,
            candidateRules: publicRules,
            kind: 'draft_edited',
            nowIso,
            nowMs,
          })
          if (workRendered && !detectL4OrSecretLeak(workRendered.updatedDoc).leaked) {
            input.memfs.writeAndCommit({
              brain: 'work',
              relPath: STYLE_PLAYBOOK_REL,
              content: workRendered.updatedDoc,
              writer: 'owner',
              commitMessage: `style(semantic): project public style-playbook (${workRendered.newEntries.length} rules)`,
            })
            publicRulesAdded = workRendered.newEntries
          }
        } catch {
          // Optional work-brain projection
        }
      }
    } else if (input.playbookPath) {
      mkdirSync(dirname(input.playbookPath), { recursive: true })
      const tmpPath = `${input.playbookPath}.tmp.${process.pid}`
      writeFileSync(tmpPath, privRendered.updatedDoc, 'utf8')
      renameSync(tmpPath, input.playbookPath)
    }

    return {
      updated: Boolean(input.memfs || input.playbookPath),
      rulesAdded: privRendered.newEntries,
      publicRulesAdded,
      redactedCount: 0,
      playbookPath: targetLabel,
      ...(syncRes.diffAnalysis ? { diffAnalysis: syncRes.diffAnalysis } : {}),
    }
  } catch {
    return syncRes
  }
}
