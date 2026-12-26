import { isFirstPartyModelPrefix } from '../harness/schema.ts'
import type { Ref } from '../domain.ts'
import type { ChatModelPort } from '../ports.ts'
import type { ReadingModels } from '../reading/models.ts'
import type { KbDreamRunRecord, KbDreamTriggerKind } from '../storage/knowledge-journal.ts'
import type { ShadowReplayGateResult } from './nightly-gate.ts'
import type { AceApplyResult, AceDeltaOperation, OrcaTidyUpReport, SkillCandidateResult } from './curator/schemas.ts'
import type { SkillToolRegistryLike } from './curator/skill-distiller.ts'
import type { DualBrainKB } from './dual-brain.ts'
import type { BrainKind, SensitivityLevel, TrustTag } from './trust.ts'

export type DreamLayer = 'L0_realtime' | 'L1_session_end' | 'L2_nightly' | 'L3_weekly'

export const MAX_NIGHTLY_DREAM_EDITS = 50
export const DREAM_FACT_PROMOTION = {
  minConfidence: 0.9,
  minSources: 2,
  maxAgeDays: 30,
  limit: MAX_NIGHTLY_DREAM_EDITS,
} as const
export const DREAM_NIGHTLY_MIN_IDLE_SECONDS = 900
export const DREAM_NIGHTLY_MIN_BATTERY_PERCENT = 30
export const DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO = 0.65

export interface DreamPageConsolidation {
  slug: string
  title?: string
  compiledTruth?: string
  timelineEntry?: string
  appendTimeline?: boolean
  wikilinks?: readonly string[]
  trustTag?: TrustTag
  sensitivity?: SensitivityLevel
  sourceRef?: string
  extraFrontmatter?: Record<string, string>
}

export interface DreamEvalContext {
  phase: 'before' | 'after'
  brain: BrainKind
  layer: DreamLayer
  repoDir: string
  baseSha: string
  headSha?: string
  filesChanged?: readonly string[]
  dualBrain: DualBrainKB
}

export type DreamEvalRunner = (
  ctx: DreamEvalContext,
) => Promise<number | { score: number }> | number | { score: number }

export interface DreamIsolationContext {
  readonly allowExternalTools: false
  readonly networkAllowed: false
  readonly gitEnv: {
    readonly GIT_CONFIG_GLOBAL: '/dev/null'
    readonly GIT_CONFIG_NOSYSTEM: '1'
    readonly GIT_TERMINAL_PROMPT: '0'
  }
}

export interface DreamConsolidateContext {
  brain: BrainKind
  layer: DreamLayer
  dreamId: string
  worktreePath: string
  allowExternalTools: false
  isolation: DreamIsolationContext
  writeWorktreePage: (page: DreamPageConsolidation) => string
  applyDeltas: (ops: readonly AceDeltaOperation[]) => AceApplyResult
  markCandidateSignals?: (signals: ReadonlyArray<{ signalId: string, createdAt: string }>) => void
}

export interface DreamDeviceState {
  isIdle?: boolean
  idleSeconds?: number
  isCharging?: boolean
  charging?: boolean
  batteryPercent?: number
  cpuLoadRatio?: number
  lowCpuLoad?: boolean
}

export function evaluateNightlyDeviceGuard(
  devState: DreamDeviceState | undefined,
  opts: { requireIdleAndCharging?: boolean } = {},
): { allowed: boolean, reason?: 'not_idle_or_charging' | 'device_not_ready' } {
  if (opts.requireIdleAndCharging) {
    if (!devState || !devState.isIdle || !(devState.isCharging ?? devState.charging)) {
      return { allowed: false, reason: 'not_idle_or_charging' }
    }
    return { allowed: true }
  }
  if (!devState) return { allowed: true }

  const idleOk = devState.idleSeconds !== undefined
    ? devState.idleSeconds >= DREAM_NIGHTLY_MIN_IDLE_SECONDS
    : (devState.isIdle ?? true)
  const lowCpuOk = devState.lowCpuLoad !== undefined
    ? devState.lowCpuLoad
    : (devState.cpuLoadRatio !== undefined ? devState.cpuLoadRatio <= DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO : true)
  const charging = Boolean(devState.isCharging ?? devState.charging)
  const batteryOk = charging || (devState.batteryPercent !== undefined ? devState.batteryPercent >= DREAM_NIGHTLY_MIN_BATTERY_PERCENT : true)

  if (!idleOk || !lowCpuOk || !batteryOk) {
    return { allowed: false, reason: 'device_not_ready' }
  }
  return { allowed: true }
}

export interface RunDreamInput {
  owner: string
  routineRun?: string
  stillAllowed?: () => boolean
  triggerKind: KbDreamTriggerKind
  layer?: DreamLayer
  brain?: BrainKind
  consolidations?: readonly DreamPageConsolidation[]
  deltas?: readonly AceDeltaOperation[]
  consolidate?: (ctx: DreamConsolidateContext) => Promise<void> | void
  evalRunner?: DreamEvalRunner
  /** Null selects local consolidation even when a default model is configured. */
  modelPort?: (ChatModelPort & { firstParty?: boolean }) | null
  /** Reads for this run instead of the source chosen for background reading, because the owner is waiting for it. */
  reader?: { models: ReadingModels, streamSensitivity?: (stream: Ref) => SensitivityLevel }
  sessionId?: string
  cliKind?: string
  requireIdleAndCharging?: boolean
  requireDeviceGuard?: boolean
  deviceState?: DreamDeviceState
  minIntervalMs?: number
  stateDir?: string
  skillsDir?: string
  truthLossCap?: number
  enableShadowReplayGate?: boolean
  shadowSampleLimit?: number
  toolRegistry?: SkillToolRegistryLike
  nowMs?: number
}

export interface WeeklyDreamSummary {
  brain: BrainKind
  orcaReport: OrcaTidyUpReport
  expiredClaimsCount: number
  archivedEntriesCount: number
  distilledSkills: SkillCandidateResult[]
  summaryLine: string
}

export interface L0RealtimeCheckResult {
  demotionsChecked: number
  disclosureSignalsChecked: number
  demotionProposalsCreated: number
  appliedDeltas: number
}

export interface RunDreamResult {
  skipped: boolean
  reason?: 'memory_paused' | 'no_changes' | 'not_idle_or_charging' | 'device_not_ready' | 'min_interval_not_elapsed'
  layer?: DreamLayer
  run?: KbDreamRunRecord
  briefLine?: string
  morningNote?: string
  aceResult?: AceApplyResult
  l0Check?: L0RealtimeCheckResult
  weeklySummary?: WeeklyDreamSummary
  shadowGate?: ShadowReplayGateResult
  promotedClaimIds?: readonly string[]
}

export interface NightlyDualBrainResult {
  skipped: boolean
  reason?: 'memory_paused' | 'not_idle_or_charging' | 'device_not_ready' | 'min_interval_not_elapsed'
  work: RunDreamResult
  private: RunDreamResult
  morningNote: string
}

export interface DreamDiffResult {
  dreamId: string
  brain: BrainKind
  status: KbDreamRunRecord['status']
  pagesUpdated: number
  baseSha: string
  headSha: string | null
  diffSummary: string
  filesChanged: string[]
  diff: string
}

export interface RevertDreamResult {
  run: KbDreamRunRecord
  revertCommitSha: string
  regressionSamplePath: string
  readdBlockedUntil: string
}

export type DreamConsolidator = (ctx: DreamConsolidateContext) => Promise<void> | void

export function formatDreamBriefSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>, promoted = 0): string {
  if (promoted) return `昨晚更新 ${run.pagesUpdated} 页，巩固 ${promoted} 条事实，可一键撤销`
  return `昨晚自动更新了 ${run.pagesUpdated} 页，查看 diff / 一键撤销 (git revert)`
}

export function formatMorningNoteSummary(run: Pick<KbDreamRunRecord, 'pagesUpdated'>, promoted = 0): string {
  const facts = promoted ? `，巩固 ${promoted} 条事实` : ''
  return `昨晚更新 ${run.pagesUpdated} 页${facts}。改动在「大脑 › 学习动态」，可以撤回`
}

export function inferDreamLayer(triggerKind: KbDreamTriggerKind, explicitLayer?: DreamLayer): DreamLayer {
  if (explicitLayer) return explicitLayer
  switch (triggerKind) {
    case 'session_end':
      return 'L1_session_end'
    case 'nightly':
      return 'L2_nightly'
    case 'idle':
      return 'L0_realtime'
    case 'manual':
      return 'L2_nightly'
  }
}

export function inferBrainFromBranch(branchName: string): BrainKind {
  if (branchName.startsWith('dream/private/')) return 'private'
  return 'work'
}

export function normalizeEvalScore(raw: number | { score: number }): number {
  return typeof raw === 'number' ? raw : raw.score
}

const EXTERNAL_MODEL_PREFIXES = [
  'openai/',
  'anthropic/',
  'openrouter/',
  'external/',
  'gpt-',
  'o1-',
  'o3-',
  'claude-',
  'codex-',
  'gemini-',
] as const

export function isFirstPartyDreamModel(modelPort: ChatModelPort & { firstParty?: boolean }, prefixes?: readonly string[]): boolean {
  if (modelPort.firstParty === false) return false
  const lower = modelPort.model.trim().toLowerCase()
  if (EXTERNAL_MODEL_PREFIXES.some(prefix => lower.startsWith(prefix))) {
    return false
  }
  if (modelPort.firstParty === true) return true
  return isFirstPartyModelPrefix(lower, prefixes)
}

export function createDreamIsolationContext(): DreamIsolationContext {
  return {
    allowExternalTools: false,
    networkAllowed: false,
    gitEnv: {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  }
}
