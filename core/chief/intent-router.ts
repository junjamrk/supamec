import { z } from 'zod'
import type { ChatModelPort } from '../model/aiu-gateway.ts'
import type { ModelPort } from '../ports.ts'
import {
  collectChiefHostFacts,
  hasIndependentVerificationReceipt,
  MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS,
  shouldTriggerHardVerificationGate,
  type ChiefHostFacts,
} from './host-facts.ts'
import {
  buildChiefTurnContext,
  emitChiefPostTurnSignals,
  evaluateChiefBeforeToolCall,
  formatParameterizedTrajectorySteps,
} from './intent-helpers.ts'
import {
  containsAnyAsciiWord,
  containsAnyPhrase,
  estimateSemanticQueryUnits,
  startsWithAnyPhrase,
} from './lexicon-match.ts'
import type { SensitivityLevel } from './tools.ts'

export {
  buildChiefTurnContext,
  collectChiefHostFacts,
  emitChiefPostTurnSignals,
  estimateSemanticQueryUnits,
  evaluateChiefBeforeToolCall,
  formatParameterizedTrajectorySteps,
  hasIndependentVerificationReceipt,
  MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS,
  shouldTriggerHardVerificationGate,
  type ChiefHostFacts,
}

export type ChiefExecutionMode =
  | 'fast_path'
  | 'parallel_readonly_swarm'
  | 'generator_verifier_dag'

export interface ChiefIntentInput {
  question: string
  caller?: 'owner' | 'external' | 'subagent'
  hasCodeEditIntent?: boolean
  hasOutboundIntent?: boolean
  hasMultiSourceResearch?: boolean
  toolNames?: readonly string[]
}

export interface ChiefIntentClassification {
  mode: ChiefExecutionMode
  confidence: number
  reason: string
  signals: string[]
  requiresVerification: boolean
  suggestedSubagentCount: number
  verifierRole?: string
}

export interface RecommendedHarnessPlan {
  mode: ChiefExecutionMode
  shouldSpawn: boolean
  spawnMode: 'none' | 'n' | 'tasks'
  requiresVerification: boolean
  verifierRole?: string
  workerRoles: string[]
  readOnlyWorkers: boolean
}

const WRITE_WORDS = [
  'edit', 'write', 'patch', 'refactor', 'fix', 'implement', 'create', 'delete',
  'migrate', 'deploy', 'publish', 'send', 'merge', 'commit', 'push', 'update', 'build',
] as const
const WRITE_PHRASES = [
  '修改', '重构', '修复', '实现', '编写', '部署', '外发', '发送', '合并', '提交', '创建pr', '创建 pr',
] as const
const RELEASE_NOUN_SUFFIXES = [
  '发布窗口', '发布单', '发布时间', '发布日期', '发布计划', '发布状态', '发布进度', '发布进展', '发布日历', '发布节奏',
] as const

const CODE_WORDS = [
  'repo', 'repository', 'typescript', 'tsc', 'test', 'migration', 'pr', 'diff',
  'branch', 'worktree', 'compile', 'lint', 'debug',
] as const
const CODE_PHRASES = [
  'source tree', 'unit test', 'pull request', '代码', '单测', '测试', '类型检查', '编译', '迁移', '分支',
] as const

const HIGH_STAKES_WORDS = [
  'verify', 'verification', 'audit', 'security', 'gate', 'regression', 'production', 'release', 'outbound',
] as const
const HIGH_STAKES_PHRASES = [
  'end-to-end', '核查', '验证', '审计', '回归', '上线', '生产', '外发',
] as const

const DAG_SCOPE_WORDS = [
  'migrate', 'deploy', 'publish', 'merge', 'commit', 'push', 'subagent', 'dag', 'pr',
] as const
const DAG_SCOPE_PHRASES = [
  'multi-step', 'multi step', 'pull request', '部署', '外发', '合并', '提交', '迁移', '多步', '子agent', '子 agent',
] as const

const READONLY_INTERROGATIVE_PHRASES = [
  '是什么时候', '什么时候', '怎么样', '进展如何', '进度如何', '什么状态', '啥状态', '到哪一步',
  'when is', 'what time', 'status of', 'how is',
] as const

const ANALYTICAL_PREFIXES = [
  '为什么', '为何', '怎么理解', '如何理解', '解释', '请解释', '分析', '讲讲', '说说', '什么是',
  'why ', 'explain ',
] as const
const ANALYTICAL_PHRASES = [
  'why did', 'why do', 'why does', 'why is', 'why are', 'why should', 'why was', 'why were',
  'explain why', 'explain how', 'explain what', 'explain the',
  'what is the reason', 'what is the difference', 'what is the purpose',
  '是什么原理', '有什么区别', '有何区别', '优缺点是什么',
] as const

const IMPERATIVE_MUTATION_PHRASES = [
  '帮我修改', '帮我修复', '帮我重构', '帮我实现', '帮我编写', '帮我提交', '帮我合并', '帮我部署', '帮我外发', '帮我发送',
  '请直接修改', '请直接修复', '请直接重构', '请直接实现', '立即修改', '立即修复', '马上修复', '动手修改', '动手修复',
  'please fix', 'please edit', 'please patch', 'please refactor', 'please implement',
  'please commit', 'please push', 'please deploy', 'please send', 'apply the fix', 'apply the patch',
] as const

const QUICK_DRAFT_PHRASES = [
  '起草回复', '起草草稿', '生成草稿', 'draft reply', 'draft response', 'draft a reply',
  'draft a response', 'draft a quick reply', 'draft a message', 'draft a note', 'draft an email',
] as const

const PARALLEL_SWARM_WORDS = [
  'compare', 'across', 'multiple', 'parallel', 'gather', 'investigate', 'research', 'timeline', 'audit',
] as const
const PARALLEL_SWARM_PHRASES = [
  'all projects', 'summarize all', 'deep dive', 'cross-source', 'cross source',
  '对比', '汇总', '全面', '多方', '调研', '排查', '梳理', '所有项目', '跨系统',
] as const

const MULTI_ENTITY_COMPARATIVE_PHRASES = [
  ' vs ', ' vs.', 'versus', 'compared to', '异同', '优劣',
] as const

const COORDINATING_CONJUNCTIONS = [
  '和', '与', '以及', '分别', '同时',
] as const

const FAST_PATH_SIMPLE_PREFIXES = [
  '你好', 'hi', 'hello', '在吗', '今天有什么', '帮我查一下', '查一下', '看看',
  'what is', 'who is', 'when is', 'status of',
] as const

const READONLY_INSPECTION_PREFIXES = [
  '帮我查一下', '帮我查查', '帮我看看', '查一下', '查查', '看看', '查看', '查询', '检查一下',
  '帮我梳理', '梳理', '帮我汇总', '帮我总结', '帮我对比', '帮我排查', '帮我调研',
  'check status', 'status of', 'show me', 'inspect ', 'what is the status',
] as const

const READONLY_OBSERVATION_NOUNS = [
  '状态', '情况', '进展', '进度', '日志', '指标', '结果', '记录', '历史', '原因', '详情', '列表', '全貌', '总览', '概览',
  'status', 'logs', 'metrics', 'history', 'details', 'summary',
] as const

const COMPOUND_IMPERATIVE_CONNECTORS = [
  '并修改', '并修复', '并重构', '并实现', '并提交', '并合并', '并部署', '并外发', '并发送',
  '然后修改', '然后修复', '然后提交', '然后部署', '再修改', '再修复',
  'and fix', 'and edit', 'and patch', 'and refactor', 'and commit', 'and deploy', 'and send',
] as const

const RETROSPECTIVE_MARKERS = [
  '上次', '昨天', '前天', '上周', '刚才', '之前', '历史', '最近一次', '已重构', '重构后', '部署后', '修改后', '上线后', '发布后',
  'last ', 'previous ', 'yesterday', 'after refactor', 'after deploy', 'recent ',
] as const

function hasMultiDomainReadFacets(lower: string): boolean {
  let facets = 0
  if (containsAnyPhrase(lower, ['文档', '知识', '方案', 'wiki', 'kb', 'doc'])) facets += 1
  if (containsAnyPhrase(lower, ['代码', '仓库', '分支', '提交', 'repo', 'code', 'commit', 'pr', 'mr'])) facets += 1
  if (containsAnyPhrase(lower, ['待办', '进度', '进展', '线上', '指标', '告警', 'loop', 'metric', 'incident'])) facets += 1
  return facets >= 2
}

function hasVerbPublish(lower: string): boolean {
  let idx = lower.indexOf('发布')
  while (idx !== -1) {
    const slice = lower.slice(idx, idx + 4)
    const isNoun = RELEASE_NOUN_SUFFIXES.some((noun) => lower.startsWith(noun, idx) || slice === noun)
    if (!isNoun) return true
    idx = lower.indexOf('发布', idx + 2)
  }
  return false
}

function matchesQuickLocalDraft(lower: string): boolean {
  if (containsAnyPhrase(lower, QUICK_DRAFT_PHRASES)) return true
  if (lower.includes('起草') && (lower.includes('回复') || lower.includes('草稿'))) return true
  return false
}

const triageIntentSchema = z.object({
  mode: z.enum(['fast_path', 'parallel_readonly_swarm', 'generator_verifier_dag']),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1).max(240),
  requiresVerification: z.boolean(),
  suggestedSubagentCount: z.number().int().min(0).max(6),
})

export function classifyChiefIntent(input: ChiefIntentInput): ChiefIntentClassification {
  const q = input.question.trim()
  const lower = q.toLowerCase()
  const signals: string[] = []

  const hasCode =
    input.hasCodeEditIntent === true ||
    containsAnyAsciiWord(lower, CODE_WORDS) ||
    containsAnyPhrase(lower, CODE_PHRASES)

  const hasDagScope =
    input.hasCodeEditIntent === true ||
    input.hasOutboundIntent === true ||
    containsAnyAsciiWord(lower, DAG_SCOPE_WORDS) ||
    containsAnyPhrase(lower, DAG_SCOPE_PHRASES) ||
    hasVerbPublish(lower)

  const hasWriteLexicon =
    containsAnyAsciiWord(lower, WRITE_WORDS) ||
    containsAnyPhrase(lower, WRITE_PHRASES) ||
    hasVerbPublish(lower)

  const isQuickLocalDraft =
    input.hasCodeEditIntent !== true &&
    input.hasOutboundIntent !== true &&
    matchesQuickLocalDraft(lower) &&
    !hasCode &&
    !hasDagScope

  const hasImperativePhrase =
    containsAnyPhrase(lower, IMPERATIVE_MUTATION_PHRASES) ||
    containsAnyPhrase(lower, COMPOUND_IMPERATIVE_CONNECTORS)

  const isAnalyticalQuestion =
    input.hasCodeEditIntent !== true &&
    input.hasOutboundIntent !== true &&
    (startsWithAnyPhrase(lower, ANALYTICAL_PREFIXES) || containsAnyPhrase(lower, ANALYTICAL_PHRASES)) &&
    !hasImperativePhrase

  const isReadonlyInspectionFrame =
    input.hasCodeEditIntent !== true &&
    input.hasOutboundIntent !== true &&
    !hasImperativePhrase &&
    (
      (startsWithAnyPhrase(lower, READONLY_INSPECTION_PREFIXES) &&
        (containsAnyPhrase(lower, READONLY_OBSERVATION_NOUNS) || containsAnyPhrase(lower, RETROSPECTIVE_MARKERS))) ||
      (containsAnyPhrase(lower, RETROSPECTIVE_MARKERS) &&
        containsAnyPhrase(lower, READONLY_OBSERVATION_NOUNS) &&
        !startsWithAnyPhrase(lower, WRITE_PHRASES) &&
        !startsWithAnyPhrase(lower, WRITE_WORDS))
    )

  const isPureStatusInterrogative =
    input.hasCodeEditIntent !== true &&
    input.hasOutboundIntent !== true &&
    containsAnyPhrase(lower, READONLY_INTERROGATIVE_PHRASES) &&
    !hasCode &&
    !hasWriteLexicon

  const hasMutation =
    !isQuickLocalDraft &&
    !isPureStatusInterrogative &&
    !isAnalyticalQuestion &&
    !isReadonlyInspectionFrame &&
    (input.hasCodeEditIntent === true || input.hasOutboundIntent === true || hasWriteLexicon)

  const hasHighStakes =
    containsAnyAsciiWord(lower, HIGH_STAKES_WORDS) ||
    containsAnyPhrase(lower, HIGH_STAKES_PHRASES)

  const hasParallelResearch =
    input.hasMultiSourceResearch === true ||
    containsAnyAsciiWord(lower, PARALLEL_SWARM_WORDS) ||
    containsAnyPhrase(lower, PARALLEL_SWARM_PHRASES) ||
    containsAnyPhrase(lower, MULTI_ENTITY_COMPARATIVE_PHRASES) ||
    (containsAnyPhrase(lower, COORDINATING_CONJUNCTIONS) && q.length >= 28 && hasMultiDomainReadFacets(lower))

  if (hasMutation) signals.push('mutation_or_write_intent')
  if (isReadonlyInspectionFrame && hasWriteLexicon) signals.push('retrospective_readonly_inspection')
  if (hasCode) signals.push('code_or_build_scope')
  if (hasHighStakes) signals.push('verification_sensitive')
  if (hasParallelResearch) signals.push('multi_source_research')

  const isSimpleFastPrefix = startsWithAnyPhrase(lower, FAST_PATH_SIMPLE_PREFIXES)

  if (hasMutation && (hasCode || hasHighStakes || hasDagScope)) {
    const unambiguousImperative =
      input.hasCodeEditIntent === true ||
      input.hasOutboundIntent === true ||
      hasImperativePhrase ||
      startsWithAnyPhrase(lower, WRITE_PHRASES) ||
      startsWithAnyPhrase(lower, WRITE_WORDS)
    const confidence = unambiguousImperative
      ? (hasCode && hasHighStakes ? 0.94 : 0.88)
      : 0.78
    return {
      mode: 'generator_verifier_dag',
      confidence,
      reason:
        'Goal involves state mutation, code changes, or high-stakes deliverables; Host HOST_FACTS gate enforces independent verification.',
      signals,
      requiresVerification: true,
      suggestedSubagentCount: 2,
      verifierRole: 'verifier',
    }
  }

  if (hasParallelResearch && (!isSimpleFastPrefix || containsAnyPhrase(lower, PARALLEL_SWARM_PHRASES))) {
    return {
      mode: 'parallel_readonly_swarm',
      confidence: input.hasMultiSourceResearch ? 0.92 : 0.82,
      reason: 'Read-only comparative or multi-source synthesis benefits from parallel read-only subagent workers.',
      signals,
      requiresVerification: false,
      suggestedSubagentCount: 3,
    }
  }

  if (isAnalyticalQuestion) signals.push('analytical_or_explanatory_query')
  if (signals.length === 0) signals.push('single_turn_lookup_or_qa')
  const hasAmbiguousWriteEcho = isReadonlyInspectionFrame && (hasWriteLexicon || hasDagScope)
  return {
    mode: 'fast_path',
    confidence: hasAmbiguousWriteEcho
      ? 0.76
      : isAnalyticalQuestion
        ? 0.82
        : isSimpleFastPrefix
          ? 0.95
          : 0.8,
    reason: isAnalyticalQuestion
      ? 'Analytical or explanatory question answered in single master loop without mutating DAG overhead.'
      : isReadonlyInspectionFrame
        ? 'Read-only status or retrospective inspection routed to single master loop without mutating DAG overhead.'
        : 'Single master loop: answer directly or delegate on demand via invoke_subagent / run_workflow.',
    signals,
    requiresVerification: false,
    suggestedSubagentCount: 0,
  }
}

export class IntentRouter {
  classify(input: ChiefIntentInput): ChiefIntentClassification {
    return classifyChiefIntent(input)
  }

  async classifyAsync(
    input: ChiefIntentInput,
    opts: {
      triageModel?: ChatModelPort | ModelPort
      sensitivity?: SensitivityLevel
      firstParty?: boolean
      timeoutMs?: number
    } = {},
  ): Promise<ChiefIntentClassification> {
    const det = classifyChiefIntent(input)
    const q = input.question.trim()
    const hasExplicitOverride =
      input.hasCodeEditIntent === true ||
      input.hasOutboundIntent === true ||
      input.hasMultiSourceResearch === true
    if (
      !opts.triageModel ||
      hasExplicitOverride ||
      det.confidence >= 0.86 ||
      estimateSemanticQueryUnits(q) < 15 ||
      (opts.sensitivity === 'l4' && opts.firstParty !== true)
    ) {
      return det
    }

    const timeoutMs = Math.max(400, Math.min(5_000, opts.timeoutMs ?? 2_500))
    const instructions = [
      'Provide a non-locking execution hint for the single-loop Chief agent:',
      '- "fast_path": direct Q&A, single-source lookup, or quick local draft.',
      '- "parallel_readonly_swarm": read-only multi-source research, comparison, or broad synthesis.',
      '- "generator_verifier_dag": code edits, refactoring, external/prod mutations, or high-stakes deliverables needing independent verification.',
      'Return strict JSON: {"mode":..., "confidence":0..1, "reason":..., "requiresVerification":boolean, "suggestedSubagentCount":0..6}.',
    ].join('\n')

    try {
      const model = opts.triageModel
      const effectiveSens = opts.sensitivity ?? 'normal'
      const parsed = await Promise.race<z.infer<typeof triageIntentSchema> | null>([
        (async () => {
          if ('generate' in model && typeof model.generate === 'function') {
            return await model.generate({
              purpose: 'classify',
              promptVersion: 'intent-router-v3-single-loop',
              sensitivity: effectiveSens,
              instructions,
              context: q.slice(0, 1_200),
              schemaName: 'ChiefIntentClassification',
              output: triageIntentSchema,
            })
          }
          if ('turn' in model && typeof model.turn === 'function') {
            const resp = await model.turn({
              instructions,
              messages: [{ role: 'user', content: q.slice(0, 1_200) }],
              tools: [],
              sensitivity: effectiveSens,
              timeoutMs,
            })
            const firstBrace = resp.text.indexOf('{')
            const lastBrace = resp.text.lastIndexOf('}')
            if (firstBrace === -1 || lastBrace <= firstBrace) return null
            const safe = triageIntentSchema.safeParse(JSON.parse(resp.text.slice(firstBrace, lastBrace + 1)))
            return safe.success ? safe.data : null
          }
          return null
        })(),
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), timeoutMs)
          timer.unref?.()
        }),
      ])
      if (parsed && parsed.confidence >= 0.65) {
        const requiresVerification =
          parsed.mode === 'generator_verifier_dag' ? true : parsed.requiresVerification
        return {
          mode: parsed.mode,
          confidence: parsed.confidence,
          reason: parsed.reason,
          signals: [...new Set([...det.signals, 'triage_semantic_classified'])],
          requiresVerification,
          suggestedSubagentCount:
            parsed.mode === 'fast_path'
              ? 0
              : Math.max(
                  2,
                  parsed.suggestedSubagentCount ||
                    (parsed.mode === 'generator_verifier_dag' ? 2 : 3),
                ),
          ...(requiresVerification ? { verifierRole: 'verifier' } : {}),
        }
      }
    } catch {
      // Graceful fallback to offline lexicon hint
    }
    return det
  }

  recommendHarnessPlan(classification: ChiefIntentClassification): RecommendedHarnessPlan {
    if (classification.mode === 'generator_verifier_dag') {
      return {
        mode: 'generator_verifier_dag',
        shouldSpawn: true,
        spawnMode: 'tasks',
        requiresVerification: true,
        verifierRole: classification.verifierRole ?? 'verifier',
        workerRoles: ['generator', classification.verifierRole ?? 'verifier'],
        readOnlyWorkers: false,
      }
    }
    if (classification.mode === 'parallel_readonly_swarm') {
      return {
        mode: 'parallel_readonly_swarm',
        shouldSpawn: true,
        spawnMode: 'n',
        requiresVerification: false,
        workerRoles: ['researcher', 'analyst', 'kb_reader'].slice(
          0,
          Math.max(2, classification.suggestedSubagentCount),
        ),
        readOnlyWorkers: true,
      }
    }
    return {
      mode: 'fast_path',
      shouldSpawn: false,
      spawnMode: 'none',
      requiresVerification: false,
      workerRoles: [],
      readOnlyWorkers: true,
    }
  }

  formatRoutingHint(classification: ChiefIntentClassification): string {
    return [
      `<orchestration_guidance hint="${classification.mode}">`,
      'Single-Loop Orchestration: All tools remain unlocked.',
      '- Direct 1-2 step lookups or local drafts: call read/KB/desk tools directly without spawning subagents.',
      '- Isolated subagent work: call `invoke_subagent` (and reuse its `sessionId` via `send_message` for follow-ups instead of cold-spawning).',
      '- Multi-source fan-out or generator->verifier loops: call `run_workflow` (`parallel` with fail-fast abort, or `pipeline` with stateful `handles` and `finish(outputSchema)`).',
      '- Host Verification Gate (`HOST_FACTS`): Whenever any mutating/high-stakes tool actually executes, an independent `VerificationReceipt` (`verifierSessionId !== claimedBySessionId`) is enforced automatically.',
      '</orchestration_guidance>',
    ].join('\n')
  }
}
