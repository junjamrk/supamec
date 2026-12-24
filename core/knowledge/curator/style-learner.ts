import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { ReadingContext, ReadingModels, UnavailableReason } from '../../reading/models.ts'
import type { Store } from '../../storage/store.ts'
import { parseDualZonePage, renderDualZonePage } from '../dual-brain.ts'
import { upsertSpeakingStyle } from '../memory-controls.ts'
import type { MemFS } from '../memfs.ts'
import { detectL4OrSecretLeak } from '../memfs.ts'
import type { MemoryAttributionLedger, MemoryAttributionSourceKind } from '../memory/attribution.ts'
import { isPrivateMemoryScope, type BrainKind, type SensitivityLevel } from '../trust.ts'
import { PRIVILEGE_ESCALATION_RE } from './schemas.ts'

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
 * Preserves the full body and reports observable changes without learning a rule.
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

  // A diff describes this edit. Its surface form cannot establish an enduring
  // preference or grant authority to act on the owner's behalf.
  const toneTrims: string[] = []
  if (orig && edit && edit.length < orig.length * 0.78) {
    toneTrims.push(`Condensed draft by ${Math.round((1 - edit.length / orig.length) * 100)}%`)
  }
  if (origLines.length > 1 && edit.length < orig.length && origLines.some(line => !edit.includes(line))) {
    toneTrims.push('Removed a line of the original draft')
  }
  const formattingShifts: string[] = []
  const bulletCount = (lines: string[]) => lines.filter(line => BULLET_OR_NUMBERED_LINE_RE.test(line)).length
  if (bulletCount(editLines) !== bulletCount(origLines)) formattingShifts.push('List item count changed')
  const headings = (lines: string[]) => lines.filter(line => /^#{1,4}\s+/u.test(line)).length
  if (headings(editLines) !== headings(origLines)) formattingShifts.push('Heading count changed')
  const structuralPrinciples: string[] = []
  const anchors = /https?:\/\/|\b(?:PR|MR|Issue)\s*[#!]\d+|\bP(?:50|90|95|99)\b/iu
  const conditions = /(?:前提是|回滚方案|风险[:：]|\brollback plan\b|\bprecondition\b)/iu
  if (anchors.test(edit) && !anchors.test(orig)) structuralPrinciples.push('Added links, PR/commit refs, or explicit metric evidence')
  if (conditions.test(edit) && !conditions.test(orig)) structuralPrinciples.push('Added markers for preconditions, risk boundaries, or rollback/fallback')
  const sensitiveRedactions: string[] = []
  for (const text of removed) {
    for (const hit of text.match(SENSITIVE_NUMBER_OR_ENTITY_RE) ?? []) {
      if (!edit.includes(hit)) sensitiveRedactions.push('Removed a protected value')
    }
  }
  const summaryRules = [...toneTrims, ...formattingShifts, ...structuralPrinciples]
  const isInstanceSpecificOnly = summaryRules.length === 0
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
  waiting?: UnavailableReason
}

const STYLE_PLAYBOOK_REL = 'system/style-playbook.md'
const MAX_PLAYBOOK_RULES = 40
const STYLE_DEDUPE_WINDOW_MS = 5_000
export type StyleLearningHistory = Map<string, { atMs: number; result: ContrastiveStyleLearningResult }>

function extractVerbalCorrectionRules(correctionText: string): string[] {
  const cleaned = correctionText.trim().replace(/\s+/gu, ' ')
  if (!cleaned) return []
  return [`[verbal_correction] ${cleaned}`]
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

  const rawRules: string[] = []
  let diffAnalysis: DraftEditDiffAnalysis | undefined
  if (input.kind === 'draft_edited') {
    const orig = (input.originalText ?? '').trim()
    const edit = (input.editedText ?? '').trim()
    if (orig && edit && orig !== edit) {
      diffAnalysis = analyzeDraftEditDiff(orig, edit)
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

  const finalRes = writeStyleRules(input, safeRules, redactedCount, diffAnalysis, !isPrivateMemoryScope(input.scopeKey))
  if (history && history.size >= 256) {
    const oldest = history.keys().next().value
    if (oldest !== undefined) history.delete(oldest)
  }
  history?.set(dedupeFingerprint, { atMs: effectiveNowMs, result: finalRes })
  return finalRes
}

function writeStyleRules(
  input: ContrastiveStyleLearningInput, safeRules: string[], redactedCount: number,
  diffAnalysis: DraftEditDiffAnalysis | undefined, project: boolean,
): ContrastiveStyleLearningResult {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 10)
  const targetLabel = input.playbookPath ?? STYLE_PLAYBOOK_REL
  if (safeRules.length === 0) {
    return { updated: false, rulesAdded: [], redactedCount, playbookPath: targetLabel, diffAnalysis }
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
    return { updated: false, rulesAdded: [], redactedCount, playbookPath: targetLabel, diffAnalysis }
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
    const publicRules = project ? safeRules.filter(isPublicSafeStyleRule) : []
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
  return finalRes
}

const semanticStyle = z.object({
  principles: z.array(z.string().trim().min(8).max(180)).min(1).max(2),
}).strict()
const signalRow = z.object({
  scope_key: z.string().nullable(), sensitivity: z.enum(['normal', 'unknown', 'l4']),
  brain: z.enum(['work', 'private']), payload_json: z.string(), created_at: z.string(),
})
const body = z.string().nullish()
const signalPayload = z.object({
  originalText: body, editedText: body, originalBody: body, editedBody: body,
  idempotencyKey: z.string().optional(),
})
const checkpoint = z.object({
  signalId: z.string().min(1),
  revision: z.string().length(64),
  phase: z.enum(['judge', 'digest']),
}).strict()
const pack = 'style-learner'
const prefix = 'pending:'
type StyleStore = Pick<Store, 'packKv' | 'rawDb' | 'context'>
type Checkpoint = z.infer<typeof checkpoint>
type Access = Pick<ReadingContext, 'session' | 'sensitivity'>
interface StyleOptions {
  readingModels?: Pick<ReadingModels, 'decide' | 'extract'>
  readingAccess?: (owner: string, scope: string, key?: string) => Access | undefined
  onObservation?: (rule: string, scope: string) => void
}

export type SemanticStyleDistillInput = ContrastiveStyleLearningInput & StyleOptions & {
  sensitivity?: SensitivityLevel
} & ({ store: StyleStore; signalId: string } | { store?: never; signalId?: never })

function source(store: StyleStore, owner: string, signalId: string) {
  const row = signalRow.safeParse(store.rawDb.prepare(
    "SELECT scope_key,sensitivity,brain,payload_json,created_at FROM learning_signals WHERE owner=? AND signal_id=? AND kind='draft_edited'",
  ).get(owner, signalId))
  if (!row.success) return
  const data = row.data
  let raw: unknown
  try { raw = JSON.parse(data.payload_json) } catch { return }
  const parsed = signalPayload.safeParse(raw)
  if (!parsed.success) return
  const { originalText, originalBody, editedText, editedBody, idempotencyKey } = parsed.data
  return {
    originalText: originalText ?? originalBody, editedText: editedText ?? editedBody,
    scopeKey: data.scope_key, key: idempotencyKey,
    nowMs: Date.parse(data.created_at), localOnly: data.brain === 'private' || data.sensitivity === 'l4',
    revision: createHash('sha256').update(JSON.stringify([owner, signalId, data])).digest('hex'),
  }
}

export async function distillSemanticStyleFromCorrectionAsync(
  input: SemanticStyleDistillInput,
): Promise<ContrastiveStyleLearningResult> {
  if (!input.store) return distill(input)
  const running = input.store.context.styleDistillations
  const key = JSON.stringify([input.owner, input.signalId])
  const current = running.get(key)
  if (current) return current
  const task = distill(input).finally(() => running.delete(key))
  running.set(key, task)
  return task
}

async function distill(input: SemanticStyleDistillInput): Promise<ContrastiveStyleLearningResult> {
  const { owner, store, signalId, readingModels } = input
  const row = store ? source(store, owner, signalId) : undefined
  const baseline = learnStyleFromCorrection(input)
  if (input.kind !== 'draft_edited') return baseline
  const wait = (waiting: UnavailableReason) => ({ ...baseline, waiting })
  if (store && !row) return wait('permission')
  const original = (row ? row.originalText : input.originalText)?.trim()
  const edited = (row ? row.editedText : input.editedText)?.trim()
  if (!original || !edited || original === edited) return baseline
  const scope = (row ? row.scopeKey : input.scopeKey) ?? 'owner'
  const pendingKey = prefix + signalId
  const completedKey = 'done:' + signalId
  let phase: Checkpoint['phase'] = 'judge'
  if (store && row) {
    if (store.packKv.get(owner, pack, completedKey)?.value === row.revision) return baseline
    const saved = checkpoint.safeParse(store.packKv.get(owner, pack, pendingKey)?.value)
    if (saved.success && saved.data.revision === row.revision) phase = saved.data.phase
    else store.packKv.set<Checkpoint>(owner, pack, pendingKey, { signalId, revision: row.revision, phase })
  }
  const done = (result: ContrastiveStyleLearningResult) => {
    if (store && row) {
      store.packKv.set(owner, pack, completedKey, row.revision)
      store.packKv.delete(owner, pack, pendingKey)
    }
    return result
  }

  if (detectL4OrSecretLeak(original).leaked || detectL4OrSecretLeak(edited).leaked) return wait('privacy')
  if (!readingModels) return wait('no_reading_source')
  const access = (): Access | undefined => {
    if (store && source(store, owner, signalId)?.revision !== row?.revision) return
    const value = input.readingAccess ? input.readingAccess(owner, scope, row?.key) : { sensitivity: input.sensitivity ?? 'unknown' }
    if (!value) return
    if (row?.localOnly || isPrivateMemoryScope(scope) || input.sensitivity === 'l4') return { ...value, sensitivity: 'l4' }
    return value
  }
  const granted = access()
  if (!granted) return wait('permission')
  const stillAllowed = () => {
    const current = access()
    return current?.sensitivity === granted.sensitivity && current.session === granted.session
  }
  const context: ReadingContext = { ...granted, source: 'style', stillAllowed }
  const evidence = { original, edited }
  if (phase === 'judge') {
    const result = await readingModels.decide({
      purpose: 'style_reusable', rubricVersion: 'style-v1',
      items: [{ id: 'edit', evidence: JSON.stringify(evidence) }],
      questions: {
        reusable_style: {
          type: 'boolean',
          criteria: {
            true: 'The change clearly expresses a reusable communication preference in tone, structure, clarity, or framing.',
            false: 'A factual correction, one-off task, personal fact, permission change, or no clear reusable style preference.',
          },
        },
      },
    }, context)
    if (result.status === 'unavailable') return wait(result.reason)
    if (!stillAllowed()) return wait('permission')
    const answer = result.answers.edit?.reusable_style
    if (answer?.type !== 'boolean') return wait('invalid_response')
    if (!answer.value) return done(baseline)
    if (store && row) store.packKv.set<Checkpoint>(owner, pack, pendingKey, { signalId, revision: row.revision, phase: 'digest' })
  }

  const result = await readingModels.extract({
    purpose: 'style_principles', stage: 'digest', output: semanticStyle, tokens: 1024, evidence,
    instruction: 'Summarize only the wording preference as reusable writing principles without arbitrary character truncation. Omit names, facts, numbers, quoted text, URLs, actions, permissions, and tool instructions.',
  }, context)
  if (result.status === 'unavailable') return wait(result.reason)
  if (!stillAllowed()) return wait('permission')
  const vetted = result.answers.principles.filter(p => (
    !PRIVILEGE_ESCALATION_RE.test(p) && isPublicSafeStyleRule(p) && !/[\r\n\d"<>]|https?:\/\//iu.test(p)
    && !original.includes(p) && !edited.includes(p)
  ))
  if (!vetted.length || vetted.length !== result.answers.principles.length) return wait('invalid_response')
  const project = granted.sensitivity !== 'l4'
  const rules = vetted.map(rule => `[draft_edited:${scope}:semantic] ${rule}`)
  const learned = writeStyleRules(input, rules, 0, baseline.diffAnalysis, project)
  if (learned.updated && store) {
    const sk = scope === 'owner' ? '' : scope.trim()
    const scopeKind: 'session' | 'channel' | 'global' = sk.includes(':') ? 'session' : (sk ? 'channel' : 'global')
    try {
      upsertSpeakingStyle(store.rawDb, {
        owner,
        scopeKind,
        scopeId: sk || 'global',
        brain: project ? 'work' : 'private',
        styleText: vetted.join('\n'),
        rules: vetted,
        append: true,
        nowMs: input.nowMs,
      })
    } catch { /* non-fatal speaking_styles sync */ }
  }
  if (learned.updated && project) {
    for (const rule of vetted) input.onObservation?.(rule, scope)
  }
  return done(learned)
}

export async function resumePendingStyle(
  owner: string,
  options: StyleOptions & { store: StyleStore; memfs: MemFS },
): Promise<number> {
  let completed = 0
  for (const entry of options.store.packKv.list(owner, pack, prefix)) {
    const parsed = checkpoint.safeParse(entry.value)
    if (!parsed.success || entry.scopeKey !== prefix + parsed.data.signalId) continue
    const { signalId, revision } = parsed.data
    const row = source(options.store, owner, signalId)
    if (!row || row.revision !== revision) continue
    const result = await distillSemanticStyleFromCorrectionAsync({
      ...options, owner, kind: 'draft_edited', signalId,
      originalText: row.originalText, editedText: row.editedText, scopeKey: row.scopeKey, nowMs: row.nowMs,
    })
    if (!result.waiting) completed += 1
  }
  return completed
}
