import { matchesDecision } from './decision-rule.ts'
import {
  evaluateNonRegressingRuleGate, validateProposedRuleQuality,
  type NonRegressingEpisodeOutcome, type NonRegressingRuleGateInput, type NonRegressingRuleGateVerdict, type ProposedRuleQualityVerdict,
} from '../curator/contrastive-compiler.ts'
import type { AppliedRuleProvenance, AppliedRuleSnapshot } from '../../outbound/intent-types.ts'
import type { EvolutionService } from './service.ts'

export {
  evaluateNonRegressingRuleGate, validateProposedRuleQuality, type AppliedRuleProvenance, type AppliedRuleSnapshot,
  type NonRegressingEpisodeOutcome, type NonRegressingRuleGateInput, type NonRegressingRuleGateVerdict, type ProposedRuleQualityVerdict,
}

export type DraftEditAttributionKind = 'unchanged' | 'no_applied_rules' | 'instance_fact_change' | 'directive_override' | 'unattributed_edit'

export interface DraftEditAttributionResult {
  readonly editKind: DraftEditAttributionKind
  readonly violatedRules: AppliedRuleSnapshot[]
  readonly preservedRules: AppliedRuleSnapshot[]
  readonly beforeSkeleton: string
  readonly afterSkeleton: string
}

export interface ExternalReceiptProof {
  readonly state?: string; readonly receipt?: string; readonly proofKind?: string
  readonly evidence?: { readonly kind?: string; readonly reference?: string; readonly version?: string }
  readonly degraded?: boolean
}

export type EvolutionAdoptionRecorder = Pick<EvolutionService, 'recordApprovedFormat'>

export interface EvolutionRuleSnapshotLike {
  ruleId: string
  ruleText: string
  scopeKey: string
  sourceKind: string
  status: string
  updatedAt?: number
  decisionPolicy?: boolean
  distinctScopes?: readonly string[]
}

export interface ResolveDraftRuleProvenanceInput {
  readonly explicitRules?: readonly AppliedRuleSnapshot[]
  readonly injectedRules?: readonly AppliedRuleSnapshot[]
  readonly initiatedBy?: string
  readonly evolutionService?: EvolutionContextRuleReader
  readonly owner: string
  readonly scopes?: readonly (string | undefined)[]
  readonly defaultScopeKey?: string
  readonly draftText?: string
  readonly filterRule?: (rule: EvolutionRuleSnapshotLike) => boolean
}

export interface EvolutionContextRuleReader {
  listApplicableContextRules(owner: string, scopeKey?: string): ReadonlyArray<EvolutionRuleSnapshotLike>
  listApplicableRules?(owner: string, scopeKey: string): ReadonlyArray<EvolutionRuleSnapshotLike>
  listRules?(owner?: string, opts?: { limit?: number }): ReadonlyArray<EvolutionRuleSnapshotLike>
}

export interface ReceiptVerifiedRuleFeedbackInput {
  readonly evolutionService?: EvolutionAdoptionRecorder; readonly owner: string; readonly appliedRules?: readonly AppliedRuleSnapshot[]
  readonly finalText: string; readonly externalReceipt?: ExternalReceiptProof | null; readonly wasEdited: boolean
  readonly scopeKey?: string; readonly taskId?: string
}

export interface ReceiptVerifiedRuleFeedbackResult {
  readonly creditedRuleIds: string[]; readonly promotedRuleIds: string[]; readonly skippedRuleIds: Array<{ ruleId: string; reason: string }>
}

const RULE_META_STOPWORDS: readonly string[] = [
  'always', 'never', 'must', 'should', 'please', 'include', 'including', 'use', 'using',
  'keep', 'keeping', 'with', 'without', 'for', 'the', 'this', 'that', 'these', 'those', 'into',
  'from', 'when', 'whenever', 'where', 'before', 'after', 'every', 'each', 'all', 'any', 'only',
  'style', 'rule', 'rules', 'preference', 'reply', 'replies', 'draft', 'drafts',
  'message', 'messages', 'update', 'updates', 'response', 'responses', 'explicit', 'explicitly',
  'prefer', 'avoid', 'omit', 'omitting', 'ensure', 'make', 'sure', 'owner', 'format', 'formatted',
  'formatting', 'choose', 'verdict', 'even', 'look', 'looks', 'such', 'like', 'than', 'then',
  'else', 'otherwise', 'have', 'has', 'been', 'were', 'will', 'would', 'could', 'shall', 'need',
  'needs', 'require', 'required', 'state', 'write', 'send', 'give', 'provide', 'note', 'notes',
  'item', 'items', 'point', 'points', 'entry', 'entries', 'line', 'lines', 'text', 'body',
  'content', 'output', 'status',
]

const STRUCTURAL_META_TOKENS: readonly string[] = [
  'number', 'numbered', 'numbering', 'bullet', 'bullets', 'bulleted', 'list', 'lists',
  'prose', 'paragraph', 'paragraphs', 'single', 'under', 'two', 'three', 'one', 'single-line',
  'one-line', 'single-paragraph', 'markdown', 'heading', 'headings', 'backtick', 'backticks',
  'code', 'greeting', 'greetings', 'salutation', 'salutations', 'dear', 'hello', 'hey',
  'sign', 'off', 'sign-off', 'signoff', 'closing', 'valediction', 'regards', 'regard',
  'sincerely', 'cheers', 'best', 'wishes', 'kind', 'warm', 'thanks', 'thank',
  'concise', 'short', 'brief', 'terse', 'compact', 'formal', 'casual', 'tone', 'hedging', 'filler',
  'bluf', 'conclusion', 'first', 'lead', 'leading', 'start', 'starting', 'begin', 'beginning',
  'summary', 'executive', 'drop', 'skip', 'strip', 'remove',
]

const CJK_DIRECTIVE_STOPWORDS: readonly string[] = [
  '必须', '总是', '不要', '无需', '省略', '去掉', '免去', '不加', '禁止', '避免',
  '永远', '规则', '回复', '消息', '草稿', '包含', '使用', '保持', '确保', '以后', '每次',
]

const CJK_STRUCTURAL_TOKENS: readonly string[] = [
  '编号', '序号', '列表', '分点', '条目', '段落', '标题', '代码块', '问候', '寒暄', '称呼', '开头', '客套',
  '结尾', '落款', '署名', '顺祝商祺', '此致', '敬礼', '祝好', '简洁', '简短', '精简', '字数', '行数', '一句话',
  '结论先行', '先给结论', '语气', '风格',
]

const STYLE_OR_DIRECTIVE_TOKENS: readonly string[] = [
  'please', 'sorry', 'kindly', 'regards', 'sincerely', 'dear', 'hello', 'thanks',
  'conclusion', 'summary', 'tldr', 'blocker', 'blockers', 'rollback', 'risk',
  '您好', '你好', '抱歉', '不好意思', '麻烦', '顺祝商祺', '谢谢', '结论', '总结', '风险', '回滚',
]

const GENERIC_WORKPLACE_STOPWORDS: readonly string[] = [
  'sync', 'syncs', 'weekly', 'daily', 'monthly', 'quarterly', 'design', 'meeting', 'meetings',
  'standup', 'standups', 'room', 'rooms', 'team', 'teams', 'status', 'update', 'updates',
  'message', 'messages', 'email', 'emails', 'report', 'reports', 'gate', 'gates', 'tag', 'tags',
  'check', 'checks', 'proceed', 'block', 'blocks', 'item', 'items', 'task', 'tasks', 'review', 'reviews',
  'note', 'notes', 'summary', 'summaries', 'agenda', 'schedule', 'channel', 'thread', 'group',
]

const COMPOUND_META_EXCLUSIONS: readonly string[] = [
  'sign-off', 'sign-offs', 'single-line', 'one-line', 'single-paragraph', 'two-line',
  'non-regressing', 'read-only', 'auto-silent', 'auto-60s', 'first-party', 'third-party',
]
const SELF_CHECK_PROOF_KINDS: readonly string[] = [
  'chief_self_check', 'self_check', 'model_self_check', 'model_self_eval', 'internal_self_check', 'unverified',
]

function collectMatchingEvolutionRules(
  evolutionService: EvolutionContextRuleReader,
  owner: string,
  scopes: readonly (string | undefined)[],
  filterRule?: (rule: EvolutionRuleSnapshotLike) => boolean,
): EvolutionRuleSnapshotLike[] {
  const scopeSet = new Set<string>(['global'])
  let hasNonGlobalScope = false
  for (const raw of scopes) {
    const clean = raw?.trim()
    if (clean) {
      scopeSet.add(clean)
      if (clean !== 'global') hasNonGlobalScope = true
    }
  }
  const seen = new Set<string>()
  const out: EvolutionRuleSnapshotLike[] = []
  const consider = (rule: EvolutionRuleSnapshotLike) => {
    if (rule.status !== 'active' && rule.status !== 'probation') return
    if (rule.decisionPolicy || rule.sourceKind === 'skill_candidate') return
    if (filterRule && !filterRule(rule)) return
    const ruleId = rule.ruleId.trim()
    if (!ruleId || seen.has(ruleId)) return
    seen.add(ruleId)
    out.push(rule)
  }
  for (const scope of scopeSet) {
    for (const rule of evolutionService.listApplicableContextRules(owner, scope)) consider(rule)
    for (const rule of evolutionService.listApplicableRules?.(owner, scope) ?? []) consider(rule)
  }
  if (evolutionService.listRules) {
    for (const rule of evolutionService.listRules(owner, { limit: 250 })) {
      const matchesScope =
        rule.scopeKey === 'global'
        || scopeSet.has(rule.scopeKey)
        || (hasNonGlobalScope && rule.scopeKey === 'owner')
        || Boolean(rule.distinctScopes?.some(ds => scopeSet.has(ds)))
      if (matchesScope) consider(rule)
    }
  }
  return out
}

export function resolveDraftRuleProvenance(opts: ResolveDraftRuleProvenanceInput): AppliedRuleSnapshot[] {
  const fallbackScope = (opts.defaultScopeKey ?? opts.scopes?.find(s => Boolean(s?.trim())) ?? 'owner').trim() || 'owner'
  const cleanDraftText = opts.draftText?.trim()
  const effProv = (ruleText: string, cand: AppliedRuleProvenance): AppliedRuleProvenance =>
    cand !== 'explicit_generation' || (cleanDraftText && !doesTextDemonstrateRule(ruleText, cleanDraftText))
      ? 'scope_at_creation' : 'explicit_generation'
  const seen = new Set<string>()
  const out: AppliedRuleSnapshot[] = []
  const pushSnap = (item: {
    ruleId?: string; ruleText?: string; scopeKey?: string; sourceKind?: string
    statusAtGeneration?: string; ruleRevision?: number; provenance: AppliedRuleProvenance
  }) => {
    const ruleId = (item.ruleId ?? '').trim()
    if (!ruleId || seen.has(ruleId)) return
    seen.add(ruleId)
    const ruleText = (item.ruleText ?? '').trim()
    out.push({
      ruleId, ruleText, scopeKey: (item.scopeKey || fallbackScope).trim() || 'owner',
      ...(item.sourceKind ? { sourceKind: item.sourceKind } : {}),
      ...(item.statusAtGeneration ? { statusAtGeneration: item.statusAtGeneration } : {}),
      ...(item.ruleRevision !== undefined ? { ruleRevision: item.ruleRevision } : {}),
      provenance: effProv(ruleText, item.provenance),
    })
  }

  if (opts.explicitRules !== undefined) {
    for (const item of opts.explicitRules) pushSnap({ ...item, provenance: item.provenance ?? 'explicit_generation' })
    return out
  }
  const matched = opts.evolutionService
    ? collectMatchingEvolutionRules(opts.evolutionService, opts.owner, opts.scopes ?? [], opts.filterRule) : []
  if (opts.injectedRules !== undefined) {
    const matchedById = new Map(matched.map(r => [r.ruleId.trim(), r]))
    for (const seed of opts.injectedRules) {
      const live = matchedById.get((seed.ruleId ?? '').trim())
      pushSnap({
        ruleId: seed.ruleId, ruleText: seed.ruleText || live?.ruleText, scopeKey: seed.scopeKey || live?.scopeKey,
        sourceKind: seed.sourceKind ?? live?.sourceKind, statusAtGeneration: seed.statusAtGeneration ?? live?.status,
        ruleRevision: seed.ruleRevision ?? live?.updatedAt, provenance: seed.provenance ?? 'explicit_generation',
      })
    }
    for (const rule of matched) {
      pushSnap({
        ruleId: rule.ruleId, ruleText: rule.ruleText, scopeKey: rule.scopeKey, sourceKind: rule.sourceKind,
        statusAtGeneration: rule.status, ruleRevision: rule.updatedAt, provenance: 'scope_at_creation',
      })
    }
    return out
  }
  // Finding the same text in the room after generation cannot establish that the generator saw it.
  for (const rule of matched) {
    pushSnap({
      ruleId: rule.ruleId, ruleText: rule.ruleText, scopeKey: rule.scopeKey, sourceKind: rule.sourceKind,
      statusAtGeneration: rule.status, ruleRevision: rule.updatedAt, provenance: 'scope_at_creation',
    })
  }
  return out
}

export function collectExplicitGenerationRules(params: {
  evolutionService?: EvolutionContextRuleReader; owner: string; scopes: readonly (string | undefined)[]
  seedRules?: readonly AppliedRuleSnapshot[]; draftText?: string; filterRule?: (rule: EvolutionRuleSnapshotLike) => boolean
}): AppliedRuleSnapshot[] {
  return resolveDraftRuleProvenance({
    injectedRules: params.seedRules, initiatedBy: 'agent', evolutionService: params.evolutionService,
    owner: params.owner, scopes: params.scopes, draftText: params.draftText, filterRule: params.filterRule,
  })
}

export function snapshotAppliedRulesAtGeneration(params: {
  explicitRules?: readonly AppliedRuleSnapshot[]; initiatedBy?: string; evolutionService?: EvolutionContextRuleReader
  owner: string; scopeKey?: string; draftText?: string
}): AppliedRuleSnapshot[] {
  const cleanScope = params.scopeKey?.trim()
  return resolveDraftRuleProvenance({
    explicitRules: params.explicitRules, initiatedBy: params.initiatedBy, evolutionService: params.evolutionService,
    owner: params.owner, defaultScopeKey: cleanScope, draftText: params.draftText,
    scopes: cleanScope ? ['global', cleanScope] : ['global'],
  })
}

function splitLeadingStructureMarker(rawLine: string): { marker: string; rest: string } {
  const trimmed = rawLine.trim()
  if (!trimmed) return { marker: '', rest: '' }
  const heading = /^(#{1,6})\s+(.*)$/u.exec(trimmed)
  if (heading) return { marker: `<H${heading[1]!.length}> `, rest: heading[2]! }
  const numbered = /^(?:\d+[.)]|[(（[【]\d+[)）\]】])\s+(.*)$/u.exec(trimmed)
  if (numbered) return { marker: '<LIST_NUM> ', rest: numbered[1]! }
  const bullet = /^[-*+•]\s+(.*)$/u.exec(trimmed)
  if (bullet) return { marker: '<LIST_BUL> ', rest: bullet[1]! }
  return { marker: '', rest: trimmed }
}

export function maskVolatileInstanceFacts(text: string): string {
  const lines = text
    .trim()
    .split(/\r?\n/u)
    .map(l => l.trim())
    .filter(l => l.length > 0)

  const maskedLines = lines.map((line) => {
    const { marker, rest } = splitLeadingStructureMarker(line)
    const maskedBody = rest
      .replace(/https?:\/\/\S+/giu, '<URL>')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '<EMAIL>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, '<ID>')
      .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/giu, '<DATE>')
      .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/gu, '<DATE>')
      .replace(/\d{1,2}月\d{1,2}[日号]/gu, '<DATE>')
      .replace(/(?:今天|明天|后天|昨天|前天|本周[一二三四五六日天末]?|下周[一二三四五六日天末]?|上周[一二三四五六日天末]?|周[一二三四五六日天末]|星期[一二三四五六日天])/gu, '<DAY>')
      .replace(/\b(?:today|tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/giu, '<DAY>')
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?\b/giu, '<TIME>')
      .replace(/\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)\b/giu, '<TIME>')
      .replace(/\d{1,2}点(?:\d{1,2}分|半|整)?/gu, '<TIME>')
      .replace(/\bv\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?\b/giu, '<VER>')
      .replace(/#\d+\b/gu, '<REF>')
      .replace(/\b[0-9a-f]{7,40}\b/giu, '<HASH>')
      .replace(/[$¥€£]\s*\d+(?:[.,]\d+)?(?:\s*[kmb万亿])?/giu, '<AMT>')
      .replace(/\b\d+(?:[.,]\d+)?%?/gu, '<NUM>')
      .replace(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/giu, '<NUM>')
      .replace(/\s+/gu, ' ')
      .trim()
      .toLowerCase()
    return `${marker}${maskedBody}`
  })

  return maskedLines.join('\n')
}

function isEntityOrIdentifierToken(rawOriginal: string): boolean {
  const cleaned = rawOriginal.replace(/^[([{'"“‘]+|[.,;:!?，。；：！？)\]}'"”’]+$/gu, '')
  if (!cleaned) return false
  const lower = cleaned.toLowerCase()
  if (STYLE_OR_DIRECTIVE_TOKENS.includes(lower)) return false
  if (cleaned.startsWith('@') || cleaned.startsWith('#')) return true
  if (/^[A-Z][A-Za-z0-9_-]*$/u.test(cleaned)) return true
  if (/^[A-Za-z0-9]+[_/-][A-Za-z0-9_/-]+$/u.test(cleaned)) return true
  if (/\d/u.test(cleaned)) return true
  return false
}

function isSingleEntitySwapPreservingSkeleton(beforeText: string, afterText: string): boolean {
  const bLines = beforeText.trim().split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  const aLines = afterText.trim().split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  if (bLines.length === 0 || bLines.length !== aLines.length) return false

  let totalDiffs = 0
  let totalTokens = 0
  for (let idx = 0; idx < bLines.length; idx += 1) {
    const bSplit = splitLeadingStructureMarker(bLines[idx]!)
    const aSplit = splitLeadingStructureMarker(aLines[idx]!)
    if (bSplit.marker !== aSplit.marker) return false

    const bPunct = (bSplit.rest.match(/[.,;:!?()[\]【】（）—，。；：！？]/gu) ?? []).join('')
    const aPunct = (aSplit.rest.match(/[.,;:!?()[\]【】（）—，。；：！？]/gu) ?? []).join('')
    if (bPunct !== aPunct) return false

    const bOrigToks = bSplit.rest.split(/\s+/u).filter(Boolean)
    const aOrigToks = aSplit.rest.split(/\s+/u).filter(Boolean)
    if (bOrigToks.length < 4 || bOrigToks.length !== aOrigToks.length) return false

    const bMaskToks = maskVolatileInstanceFacts(bSplit.rest).split(/\s+/u).filter(Boolean)
    const aMaskToks = maskVolatileInstanceFacts(aSplit.rest).split(/\s+/u).filter(Boolean)
    if (bMaskToks.length !== aMaskToks.length || bMaskToks.length !== bOrigToks.length) return false

    totalTokens += bMaskToks.length
    for (let t = 0; t < bMaskToks.length; t += 1) {
      if (bMaskToks[t] !== aMaskToks[t]) {
        totalDiffs += 1
        if (!isEntityOrIdentifierToken(bOrigToks[t]!) || !isEntityOrIdentifierToken(aOrigToks[t]!)) {
          return false
        }
      }
    }
  }

  return totalDiffs > 0 && totalDiffs <= Math.max(1, Math.floor(totalTokens * 0.25))
}

const GREETING_LINE_RE =
  /^(?:hi|hello|dear|hey|good\s+(?:morning|afternoon|evening)|greetings|您好|你好|尊敬的|各位|大家好)(?:$|[\s,，:：!！.。])/iu
const SIGNOFF_LINE_RE =
  /^(?:best(?:\s+regards|\s+wishes)?|kind\s+regards|warm\s+regards|regards|sincerely|cheers|thanks(?:\s+again|\s+so\s+much|\s+a\s+lot)?|thank\s+you|many\s+thanks|yours(?:\s+truly|\s+sincerely|\s+faithfully)?|respectfully|顺祝商祺|敬请指正|此致|敬礼|祝好|顺颂时祺|谢谢|多谢)(?:$|[\s,，!！.。—-])/iu
const INLINE_SIGNOFF_TAIL_RE =
  /(?:[,，.。!！—-]\s*|^)(?:best\s+regards|kind\s+regards|warm\s+regards|sincerely|顺祝商祺|此致\s*敬礼|祝好)(?:[,，\s]+[\w\u4e00-\u9fff-]{1,24})?[.!！]?$/iu

function hasClosingSignoff(lines: readonly string[]): boolean {
  if (lines.length === 0) return false
  const last = lines[lines.length - 1]!
  if (SIGNOFF_LINE_RE.test(last) || INLINE_SIGNOFF_TAIL_RE.test(last)) return true
  if (lines.length >= 2) {
    const prev = lines[lines.length - 2]!
    const isShortSignatureLine = last.split(/\s+/u).length <= 4 && last.length <= 32 && !/[.!?。！？]$/u.test(last)
    if (isShortSignatureLine && SIGNOFF_LINE_RE.test(prev)) return true
  }
  return false
}

function countStructureFeatures(text: string) {
  const lines = text.trim().split(/\r?\n/u).map(l => l.trim()).filter(Boolean)
  const numberedLines = lines.filter(l => /^(?:\d+[.)]|[(（[【]\d+[)）\]】])\s+/u.test(l)).length
  const bulletLines = lines.filter(l => /^[-*+•]\s+/u.test(l)).length
  const headingLines = lines.filter(l => /^#{1,6}\s+/u.test(l)).length
  const backticks = (text.match(/`[^`]+`/gu) ?? []).length
  const hasGreeting = lines.length > 0 && GREETING_LINE_RE.test(lines[0]!)
  const hasSignoff = hasClosingSignoff(lines)
  return { lines, lineCount: lines.length, numberedLines, bulletLines, headingLines, backticks, hasGreeting, hasSignoff }
}

export function classifyDraftEditAttribution(params: {
  beforeText: string
  afterText: string
  appliedRules?: readonly AppliedRuleSnapshot[]
}): DraftEditAttributionResult {
  const candidates = [...(params.appliedRules ?? [])].filter(r => Boolean(r.ruleId?.trim()))
  const beforeClean = params.beforeText.trim()
  const afterClean = params.afterText.trim()
  const beforeSkeleton = maskVolatileInstanceFacts(beforeClean)
  const afterSkeleton = maskVolatileInstanceFacts(afterClean)

  if (beforeClean === afterClean) {
    return { editKind: 'unchanged', violatedRules: [], preservedRules: candidates, beforeSkeleton, afterSkeleton }
  }
  if ((beforeSkeleton.length > 0 && beforeSkeleton === afterSkeleton) || isSingleEntitySwapPreservingSkeleton(beforeClean, afterClean)) {
    return { editKind: 'instance_fact_change', violatedRules: [], preservedRules: candidates, beforeSkeleton, afterSkeleton }
  }
  if (candidates.length === 0) {
    return { editKind: 'no_applied_rules', violatedRules: [], preservedRules: [], beforeSkeleton, afterSkeleton }
  }

  const violatedRules: AppliedRuleSnapshot[] = []
  const preservedRules: AppliedRuleSnapshot[] = []
  for (const rule of candidates) {
    // Editing towards an instruction or revising facts while retaining the format
    // does not reject that instruction. Both checks share the approval predicate.
    if (demonstrates(rule.ruleText, beforeClean, 'format') && !demonstrates(rule.ruleText, afterClean, 'shape')) violatedRules.push(rule)
    else preservedRules.push(rule)
  }
  return { editKind: violatedRules.length > 0 ? 'directive_override' : 'unattributed_edit', violatedRules, preservedRules, beforeSkeleton, afterSkeleton }
}

function isVerifiedExternalReceipt(receipt: ExternalReceiptProof | null | undefined): boolean {
  if (!receipt || receipt.degraded === true) return false
  if (receipt.proofKind && SELF_CHECK_PROOF_KINDS.includes(receipt.proofKind.trim().toLowerCase())) return false
  if (receipt.evidence && receipt.evidence.kind !== 'read_back') return false
  if (receipt.state !== 'confirmed' && receipt.state !== 'receipt_verified') return false
  const hasReceiptId = typeof receipt.receipt === 'string' && receipt.receipt.trim().length > 0
  const hasReadBackRef = receipt.evidence?.kind === 'read_back' && Boolean(receipt.evidence.reference?.trim())
  return hasReceiptId || hasReadBackRef
}

function isRuleContradictedByFinalText(ruleText: string, finalText: string): boolean {
  const cleanFinal = finalText.trim()
  if (!cleanFinal) return true
  const rLower = ruleText.toLowerCase()
  const feat = countStructureFeatures(cleanFinal)
  if ((/\b(?:omit|no|avoid|never)\s+(?:formal\s+)?(?:greeting|salutation)/iu.test(rLower) || /不要(?:问候|寒暄)/u.test(rLower)) && feat.hasGreeting) return true
  if ((/\b(?:omit|no|avoid|never)\s+(?:formal\s+)?sign-?off/iu.test(rLower) || /不要(?:落款|结尾客套)/u.test(rLower)) && feat.hasSignoff) return true
  if (/\b(?:single[- ]line|one[- ]line)\b/iu.test(rLower) && feat.lineCount > 1) return true
  if (/\bunder\s+two\s+lines\b/iu.test(rLower) && feat.lineCount > 2) return true
  return false
}

function singularizeLatinWord(tok: string): string {
  return tok.endsWith('s') && tok.length > 3 && !tok.endsWith('ss') ? tok.slice(0, -1) : tok
}

interface ExtractedRuleProfile {
  readonly compoundIdentifiers: string[]
  readonly domainBigrams: string[]
  readonly salientWords: string[]
  readonly cjkConcepts: string[]
}

function extractRuleProfile(ruleText: string, opts: { excludeStructuralMeta: boolean }): ExtractedRuleProfile {
  const metaStopSet = new Set<string>([
    ...RULE_META_STOPWORDS,
    ...(opts.excludeStructuralMeta ? STRUCTURAL_META_TOKENS : []),
  ])
  const genericSingleStopSet = new Set<string>([
    ...metaStopSet,
    ...GENERIC_WORKPLACE_STOPWORDS,
  ])
  const stripped = ruleText
    .replace(/^\[(?:active|probation|owner_locked|tombstoned|candidate|style_rule|preference|disclosure_rule)(?::[^\[\]\n]{1,60})?\]\s*/iu, '')
    .toLowerCase()

  const compoundSet = new Set<string>()
  let proseOnly = stripped

  const compoundExcl = new Set(COMPOUND_META_EXCLUSIONS)
  for (const m of stripped.matchAll(/\[[a-z0-9]+(?:[_-][a-z0-9]+)+\]/gu)) compoundSet.add(m[0]!)
  proseOnly = proseOnly.replace(/\[[a-z0-9]+(?:[_-][a-z0-9]+)+\]/gu, ' ')
  for (const m of proseOnly.matchAll(/\b([a-z][a-z0-9_-]*)=([a-z0-9_.-]+)\b/gu)) {
    const [full, lhs, rhs] = [m[0]!, m[1]!, m[2]!]
    compoundSet.add(full)
    if (/[_-]/u.test(lhs!) && !compoundExcl.has(lhs!)) compoundSet.add(lhs!)
    if ((/[_-]/u.test(rhs!) || /[a-z]/u.test(rhs!)) && rhs!.length >= 3 && !compoundExcl.has(rhs!)) compoundSet.add(rhs!)
  }
  proseOnly = proseOnly.replace(/\b[a-z][a-z0-9_-]*=[a-z0-9_.-]+\b/gu, ' ')
  for (const m of proseOnly.matchAll(/\b[a-z0-9]+(?:[_-][a-z0-9]+)+\b/gu)) {
    const tok = m[0]!
    if (!compoundExcl.has(tok) && !metaStopSet.has(tok)) compoundSet.add(tok)
  }
  proseOnly = proseOnly.replace(/\b[a-z0-9]+(?:[_-][a-z0-9]+)+\b/gu, ' ')

  const salientSet = new Set<string>()
  const orderedProseWords: Array<{ word: string; isMeta: boolean; isGeneric: boolean }> = []
  for (const m of proseOnly.matchAll(/\b[a-z][a-z0-9]{1,32}\b/gu)) {
    const raw = m[0]!
    const norm = singularizeLatinWord(raw)
    const isMeta = metaStopSet.has(raw) || metaStopSet.has(norm)
    const isGeneric = isMeta || genericSingleStopSet.has(raw) || genericSingleStopSet.has(norm)
    orderedProseWords.push({ word: norm, isMeta, isGeneric })
    if (!isGeneric && norm.length >= 3) {
      salientSet.add(norm)
    }
  }

  const bigramSet = new Set<string>()
  for (let i = 0; i + 1 < orderedProseWords.length; i += 1) {
    const [w1, w2] = [orderedProseWords[i]!, orderedProseWords[i + 1]!]
    if (w1.isMeta || w2.isMeta) continue
    if (w1.isGeneric && w2.isGeneric && !(w1.word === 'next' || w2.word === 'step')) continue
    if (w1.word.length >= 3 && w2.word.length >= 3) {
      bigramSet.add(`${w1.word} ${w2.word}`)
    }
  }
  if (/\bnext\s+steps?\b/iu.test(proseOnly)) {
    bigramSet.add('next step')
  }

  const cjkStops = [
    ...CJK_DIRECTIVE_STOPWORDS,
    '会议', '周会', '例会', '同步', '群里', '房间', '团队', '状态', '更新', '通知', '邮件', '报告', '任务',
    ...(opts.excludeStructuralMeta ? CJK_STRUCTURAL_TOKENS : []),
  ]
  const cjkSet = new Set<string>()
  for (const m of proseOnly.matchAll(/[\u3400-\u9fff]{2,16}/gu)) {
    let seg = m[0]!
    for (const sw of cjkStops) seg = seg.split(sw).join(' ')
    for (const piece of seg.split(/\s+/u)) {
      const clean = piece.replace(/^[的了在中对把将和与及或]+|[的了在中对把将和与及或]+$/gu, '')
      if (clean.length >= 2) cjkSet.add(clean)
    }
  }

  return {
    compoundIdentifiers: [...compoundSet],
    domainBigrams: [...bigramSet],
    salientWords: [...salientSet],
    cjkConcepts: [...cjkSet],
  }
}

function doesTextMatchRuleProfile(profile: ExtractedRuleProfile, cleanFinal: string, isStructural: boolean): boolean {
  const lowerFinal = cleanFinal.toLowerCase()

  if (profile.compoundIdentifiers.length > 0) {
    for (const cid of profile.compoundIdentifiers) {
      if (cid.startsWith('[') && cid.endsWith(']')) {
        if (lowerFinal.includes(cid)) return true
      } else {
        const escaped = cid.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
        if (new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?=$|[^a-z0-9_-])`, 'iu').test(lowerFinal)) return true
      }
    }
    return false
  }

  const hasAnyDomainConcept =
    profile.domainBigrams.length > 0 || profile.salientWords.length > 0 || profile.cjkConcepts.length > 0
  if (!hasAnyDomainConcept) {
    return isStructural
  }

  for (const cjk of profile.cjkConcepts) {
    if (cleanFinal.includes(cjk)) return true
  }

  const finalCompoundFree = lowerFinal
    .replace(/\[[a-z0-9]+(?:[_-][a-z0-9]+)+\]/gu, ' ')
    .replace(/\b[a-z0-9]+(?:[_-][a-z0-9]+)+\b/gu, ' ')
  const finalOrderedWords: string[] = []
  const finalSalientFound = new Set<string>()
  for (const m of finalCompoundFree.matchAll(/\b[a-z][a-z0-9]{1,32}\b/gu)) {
    const norm = singularizeLatinWord(m[0]!)
    finalOrderedWords.push(norm)
    if (profile.salientWords.includes(norm)) finalSalientFound.add(norm)
  }
  const finalBigrams = new Set<string>()
  for (let i = 0; i + 1 < finalOrderedWords.length; i += 1) {
    finalBigrams.add(`${finalOrderedWords[i]!} ${finalOrderedWords[i + 1]!}`)
  }
  for (const bg of profile.domainBigrams) {
    if (finalBigrams.has(bg)) return true
  }

  if (finalSalientFound.size >= 2) return true
  if (profile.salientWords.length === 1 && profile.domainBigrams.length === 0 && finalSalientFound.size === 1) {
    return true
  }
  return false
}

export function doesTextDemonstrateRule(ruleText: string, finalText: string): boolean {
  return demonstrates(ruleText, finalText, 'content')
}

function demonstrates(ruleText: string, finalText: string, mode: 'content' | 'format' | 'shape'): boolean {
  const cleanRule = ruleText.trim()
  const cleanFinal = finalText.trim()
  if (!cleanRule || !cleanFinal || isRuleContradictedByFinalText(cleanRule, cleanFinal)) return false
  if (/\b(?:when|if|unless|otherwise)\b|如果|则|当.+时|=>|→/iu.test(cleanRule)) {
    return mode === 'content' && matchesDecision(cleanRule, cleanFinal)
  }
  const rLower = cleanRule.toLowerCase()
  const feat = countStructureFeatures(cleanFinal)

  const isNegativeDirective =
    /\b(?:omit|avoid|no|never|without|drop|skip|strip|remove)\b|(?:不要|无需|省略|去掉|免去|不加|禁止)/iu.test(rLower)
  const isGreetingRule =
    /\b(?:greeting|greetings|salutation|salutations|dear|hello)\b|(?:问候|寒暄|称呼|开头(?:问候|寒暄|称呼|客套))/iu.test(rLower)
  const isSignoffRule =
    /\b(?:sign[- ]?off|signoff|closing\s+salutation|valediction|regards|sincerely|cheers|best\s+(?:regards|wishes))\b|(?:结尾|落款|署名|顺祝商祺|此致|敬礼|祝好)/iu.test(rLower)
  const isAntiListRule =
    /\b(?:prose|single[- ]paragraph|no\s+bullet|avoid\s+(?:bullet|list))\b|(?:不要列表|段落)/iu.test(rLower)
  const isNumberingRule =
    !isAntiListRule && (/\b(?:number|numbered|numbering)\b|\b1[.)]\s*2[.)]|(?:编号|序号)/iu.test(rLower))
  const isBulletOrListRule =
    !isAntiListRule && (/\b(?:bullet|bullets|bulleted|list|lists)\b|(?:列表|分点|条目)/iu.test(rLower))
  const isMarkdownRule =
    /\b(?:markdown|heading|headings|backtick|backticks)\b|(?:标题|代码块)/iu.test(rLower)
  const isConcisenessOrLineCapRule =
    /\b(?:concise|short|brief|terse|compact|single[- ]line|one[- ]line|two\s+lines|under\s+\w+\s+lines)\b|(?:简洁|简短|精简|字数|行数|一句话)/iu.test(rLower)
  const isLeadOrBlufRule =
    /\b(?:bluf|conclusion\s+first|lead\s+with|start\s+with\s+(?:a\s+)?(?:bluf|summary|conclusion))\b|(?:结论先行|先给结论)/iu.test(rLower)

  const isStructuralRule =
    isGreetingRule || isSignoffRule || isAntiListRule || isNumberingRule
    || isBulletOrListRule || isMarkdownRule || isConcisenessOrLineCapRule || isLeadOrBlufRule

  if (isStructuralRule) {
    if (isGreetingRule && (isNegativeDirective ? feat.hasGreeting : !feat.hasGreeting)) return false
    if (isSignoffRule && (isNegativeDirective ? feat.hasSignoff : !feat.hasSignoff)) return false
    if (isAntiListRule && feat.numberedLines + feat.bulletLines > 0) return false
    if (isNumberingRule && (isNegativeDirective ? feat.numberedLines > 0 : feat.numberedLines < 1)) return false
    if (!isNumberingRule && isBulletOrListRule) {
      const listTotal = feat.numberedLines + feat.bulletLines
      if (isNegativeDirective ? listTotal > 0 : listTotal < 1) return false
    }
    if (isMarkdownRule) {
      const wantsHeading = /\bheadings?\b|标题/iu.test(rLower)
      const wantsCode = /\bbackticks?\b|代码块/iu.test(rLower)
      const count = wantsHeading && !wantsCode ? feat.headingLines : (!wantsHeading && wantsCode ? feat.backticks : feat.headingLines + feat.backticks)
      if (isNegativeDirective ? count > 0 : count < 1) return false
    }
    if (isConcisenessOrLineCapRule) {
      if ((/\b(?:single[- ]line|one[- ]line)\b|一句话/iu.test(rLower)) && feat.lineCount > 1) return false
      if (/\b(?:under\s+two\s+lines|two\s+lines)\b/iu.test(rLower) && feat.lineCount > 2) return false
      if (feat.lineCount > 4 || cleanFinal.length > 320) return false
    }
    if (isLeadOrBlufRule && /\bbluf\b/iu.test(rLower)) {
      if (!/^(?:bluf\b|summary\b|tldr\b|conclusion\b|结论)/iu.test(feat.lines[0] ?? '') && !/\bbluf\b/iu.test(cleanFinal)) {
        return false
      }
    }
    if (mode === 'shape') return true
    const domainProfile = extractRuleProfile(cleanRule, { excludeStructuralMeta: true })
    return doesTextMatchRuleProfile(domainProfile, cleanFinal, true)
  }

  if (mode !== 'content') return false
  const contentProfile = extractRuleProfile(cleanRule, { excludeStructuralMeta: false })
  return doesTextMatchRuleProfile(contentProfile, cleanFinal, false)
}

export function recordReceiptVerifiedRuleFeedback(input: ReceiptVerifiedRuleFeedbackInput): ReceiptVerifiedRuleFeedbackResult {
  const rules = [...(input.appliedRules ?? [])].filter(r => Boolean(r.ruleId?.trim()))
  if (!input.evolutionService || rules.length === 0) return { creditedRuleIds: [], promotedRuleIds: [], skippedRuleIds: [] }
  if (input.wasEdited) return { creditedRuleIds: [], promotedRuleIds: [], skippedRuleIds: rules.map(r => ({ ruleId: r.ruleId, reason: 'draft_was_edited' })) }
  if (!isVerifiedExternalReceipt(input.externalReceipt)) {
    return { creditedRuleIds: [], promotedRuleIds: [], skippedRuleIds: rules.map(r => ({ ruleId: r.ruleId, reason: 'unverified_or_self_check_receipt' })) }
  }
  const creditedRuleIds: string[] = []
  const promotedRuleIds: string[] = []
  const skippedRuleIds: Array<{ ruleId: string; reason: string }> = []
  const reference = input.externalReceipt?.receipt?.trim() || input.externalReceipt?.evidence?.reference?.trim()
  for (const rule of rules) {
    if (rule.provenance !== 'explicit_generation') { skippedRuleIds.push({ ruleId: rule.ruleId, reason: 'passive_scope_at_creation' }); continue }
    if (isRuleContradictedByFinalText(rule.ruleText, input.finalText)) { skippedRuleIds.push({ ruleId: rule.ruleId, reason: 'post_condition_contradicted' }); continue }
    if (!demonstrates(rule.ruleText, input.finalText, 'format')) { skippedRuleIds.push({ ruleId: rule.ruleId, reason: 'no_verified_format' }); continue }
    if (!input.taskId?.trim() || !input.scopeKey || !reference) { skippedRuleIds.push({ ruleId: rule.ruleId, reason: 'unbound_receipt' }); continue }
    const res = input.evolutionService.recordApprovedFormat(input.owner, input.scopeKey, rule.ruleId, rule.ruleText, input.taskId, reference)
    if (!res.credited) { skippedRuleIds.push({ ruleId: rule.ruleId, reason: res.reason }); continue }
    creditedRuleIds.push(rule.ruleId)
    if (res.transitionedTo === 'active') promotedRuleIds.push(rule.ruleId)
  }
  return { creditedRuleIds, promotedRuleIds, skippedRuleIds }
}
