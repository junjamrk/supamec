import { dirname, join, resolve } from 'node:path'
import { resolveMecPaths } from '../storage/paths.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatModelPort } from '../ports.ts'
import type { KbDreamRunRecord } from '../storage/knowledge-journal.ts'
import type { Store } from '../storage/store.ts'
import {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  isDreamConsolidationAllowed,
} from './dream-helpers.ts'
import { canRevertDreamRun, revertDreamRunFlow, runL0RealtimeChecksFlow } from './dream-lifecycle.ts'
import {
  DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO,
  DREAM_NIGHTLY_MIN_BATTERY_PERCENT,
  DREAM_NIGHTLY_MIN_IDLE_SECONDS,
  evaluateNightlyDeviceGuard,
  formatDreamBriefSummary,
  formatMorningNoteSummary,
  inferBrainFromBranch,
  inferDreamLayer,
  isFirstPartyDreamModel,
  MAX_NIGHTLY_DREAM_EDITS,
  type DreamConsolidateContext,
  type DreamConsolidator,
  type DreamDeviceState,
  type DreamDiffResult,
  type DreamEvalContext,
  type DreamEvalRunner,
  type DreamIsolationContext,
  type DreamLayer,
  type DreamPageConsolidation,
  type L0RealtimeCheckResult,
  type NightlyDualBrainResult,
  type RevertDreamResult,
  type RunDreamInput,
  type RunDreamResult,
  type WeeklyDreamSummary,
} from './dream-types.ts'
import { maintenanceReceipt } from './maintenance.ts'
import type { NightlyReading } from './nightly-reading.ts'
import { runDreamInWorktree, settleDreamRun } from './dream-worktree.ts'
import { DualBrainKB, runGit } from './dual-brain.ts'
import type { SkillToolRegistryLike } from './curator/skill-distiller.ts'
import type { BrainKind } from './trust.ts'

export { DREAM_FACT_PROMOTION } from './dream-types.ts'
export {
  createDefaultDreamEvalRunner,
  createLlmDreamConsolidator,
  DREAM_NIGHTLY_MAX_CPU_LOAD_RATIO,
  DREAM_NIGHTLY_MIN_BATTERY_PERCENT,
  DREAM_NIGHTLY_MIN_IDLE_SECONDS,
  evaluateNightlyDeviceGuard,
  formatDreamBriefSummary,
  formatMorningNoteSummary,
  inferDreamLayer,
  isDreamConsolidationAllowed,
  isFirstPartyDreamModel,
  MAX_NIGHTLY_DREAM_EDITS,
  type DreamConsolidateContext,
  type DreamConsolidator,
  type DreamDeviceState,
  type DreamDiffResult,
  type DreamEvalContext,
  type DreamEvalRunner,
  type DreamIsolationContext,
  type DreamLayer,
  type DreamPageConsolidation,
  type L0RealtimeCheckResult,
  type NightlyDualBrainResult,
  type RevertDreamResult,
  type RunDreamInput,
  type RunDreamResult,
  type WeeklyDreamSummary,
}

function resolveSkillsDir(deps: {
  skillsDir?: string
  stateDir?: string
  dualBrain?: Pick<DualBrainKB, 'baseDir'>
}): string {
  if (deps.skillsDir) return resolve(deps.skillsDir)
  if (deps.stateDir) return resolve(deps.stateDir, 'skills')
  if (deps.dualBrain?.baseDir) return resolve(dirname(deps.dualBrain.baseDir), 'skills')
  return resolveMecPaths().skillsDir
}

export class DreamEngine {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly nowMs: () => number
  private readonly regressionDir: string
  private readonly tombstoneFilePath: string
  private readonly nightlyReading?: NightlyReading
  private readonly defaultConsolidate?: DreamConsolidator
  private readonly defaultEvalRunner?: DreamEvalRunner
  private readonly skillsDir: string
  private readonly deviceStateProvider?: () => DreamDeviceState
  private readonly enableShadowReplayGate: boolean
  private readonly shadowSampleLimit: number
  private readonly toolRegistry?: SkillToolRegistryLike

  constructor(options: {
    store: Store
    dualBrain: DualBrainKB
    nowMs?: () => number
    regressionDir?: string
    tombstoneFilePath?: string
    nightlyReading?: NightlyReading
    defaultConsolidate?: DreamConsolidator
    defaultEvalRunner?: DreamEvalRunner
    stateDir?: string
    skillsDir?: string
    deviceStateProvider?: () => DreamDeviceState
    enableShadowReplayGate?: boolean
    shadowSampleLimit?: number
    toolRegistry?: SkillToolRegistryLike
  }) {
    this.store = options.store
    this.dualBrain = options.dualBrain
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.regressionDir = options.regressionDir ?? join(this.dualBrain.baseDir, 'dream-regressions')
    this.tombstoneFilePath = options.tombstoneFilePath ?? join(this.dualBrain.baseDir, 'readd-tombstones.json')
    this.nightlyReading = options.nightlyReading
    this.defaultConsolidate = options.defaultConsolidate
    this.defaultEvalRunner = options.defaultEvalRunner
    this.skillsDir = resolveSkillsDir({
      skillsDir: options.skillsDir,
      stateDir: options.stateDir,
      dualBrain: this.dualBrain,
    })
    this.deviceStateProvider = options.deviceStateProvider
    this.enableShadowReplayGate = options.enableShadowReplayGate ?? true
    this.shadowSampleLimit = options.shadowSampleLimit ?? 5
    this.toolRegistry = options.toolRegistry
  }

  private getDb(): DatabaseSync | undefined {
    return this.store.rawDb
  }

  /** Core calls this as it starts, before any run of its own: a run still open belongs to a Core that stopped. */
  async settleInterruptedRuns(owner: string): Promise<void> {
    for (const run of this.store.knowledgeJournal.listDreamRuns(owner, { status: 'running', limit: 200 })) {
      const brain = inferBrainFromBranch(run.branchName)
      await this.dualBrain.memfs.gitLocks.run(brain, () => settleDreamRun({ store: this.store, dualBrain: this.dualBrain }, run, 'Core stopped during the run'), this.dualBrain.repoDirFor(brain))
    }
  }

  runL0RealtimeChecks(owner: string, brain: BrainKind = 'work', nowMs = this.nowMs()): L0RealtimeCheckResult {
    return runL0RealtimeChecksFlow(this.getDb(), this.store.claims, owner, brain, nowMs)
  }

  async runNightlyDualBrain(opts: Omit<RunDreamInput, 'triggerKind' | 'brain' | 'layer'> & {
    workModelPort?: ChatModelPort & { firstParty?: boolean }
    privateModelPort?: ChatModelPort & { firstParty?: boolean }
  }): Promise<NightlyDualBrainResult> {
    const pause = this.store.knowledgeJournal.isMemoryPaused(opts.owner)
    if (pause.paused) {
      return {
        skipped: true,
        reason: 'memory_paused',
        work: { skipped: true, reason: 'memory_paused', layer: 'L2_nightly' },
        private: { skipped: true, reason: 'memory_paused', layer: 'L2_nightly' },
        morningNote: formatMorningNoteSummary({ pagesUpdated: 0 }),
      }
    }

    const devState = opts.deviceState ?? this.deviceStateProvider?.()
    const guard = evaluateNightlyDeviceGuard(devState, { requireIdleAndCharging: opts.requireIdleAndCharging })
    if (!guard.allowed) {
      const reason = guard.reason ?? 'device_not_ready'
      return {
        skipped: true,
        reason,
        work: { skipped: true, reason, layer: 'L2_nightly' },
        private: { skipped: true, reason, layer: 'L2_nightly' },
        morningNote: formatMorningNoteSummary({ pagesUpdated: 0 }),
      }
    }

    const minIntervalMs = opts.minIntervalMs ?? (opts.requireIdleAndCharging ? 8 * 3_600_000 : undefined)
    const workRes = await this.runDream({
      ...opts,
      minIntervalMs,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'work',
      modelPort: opts.workModelPort ?? (opts.modelPort === undefined && Object.hasOwn(opts, 'workModelPort') ? null : opts.modelPort),
    })

    const rawPrivateCandidate = opts.privateModelPort ?? opts.modelPort
    const resolvedPrivateModel = opts.privateModelPort
      ? opts.privateModelPort
      : (rawPrivateCandidate?.firstParty === true && isFirstPartyDreamModel(rawPrivateCandidate, this.store.context.packRegistry.allFirstPartyModelPrefixes()) ? rawPrivateCandidate : undefined)

    const privateRes = await this.runDream({
      ...opts,
      minIntervalMs,
      triggerKind: 'nightly',
      layer: 'L2_nightly',
      brain: 'private',
      modelPort: resolvedPrivateModel ?? null,
    })

    const totalUpdated = (workRes.run?.pagesUpdated ?? 0) + (privateRes.run?.pagesUpdated ?? 0)
    const promoted = (workRes.promotedClaimIds?.length ?? 0) + (privateRes.promotedClaimIds?.length ?? 0)
    const skippedBoth = workRes.skipped && privateRes.skipped
    const skipReason = skippedBoth && workRes.reason === 'min_interval_not_elapsed' && privateRes.reason === 'min_interval_not_elapsed'
      ? 'min_interval_not_elapsed'
      : undefined
    return {
      skipped: skippedBoth,
      ...(skipReason ? { reason: skipReason } : {}),
      work: workRes,
      private: privateRes,
      morningNote: formatMorningNoteSummary({ pagesUpdated: totalUpdated }, promoted),
    }
  }

  /**
   * Wake-from-Sleep / Startup Overdue Catch-Up Consolidation:
   * Prevents laptop sleep cycles from starving `L2_nightly` and `L3_weekly` distillation.
   * When `L2_nightly` is overdue beyond `overdueNightlyMs` (default 24h), relaxes the 15-min
   * continuous idle gate while still protecting unplugged low-battery devices (`< 25%`).
   */
  async runWakeOrOverdueCatchUp(opts: {
    owner: string
    overdueNightlyMs?: number
    weeklyIntervalMs?: number
    workModelPort?: ChatModelPort & { firstParty?: boolean }
    privateModelPort?: ChatModelPort & { firstParty?: boolean }
    stillAllowed?: () => boolean
    evalRunner?: DreamEvalRunner
    nowMs?: number
  }): Promise<{
    nightlyTriggered: boolean
    weeklyTriggered: boolean
    skippedReason?: string
    nightly?: NightlyDualBrainResult
    weeklyWork?: RunDreamResult
  }> {
    const now = opts.nowMs ?? this.nowMs()
    const overdueNightlyMs = opts.overdueNightlyMs ?? 24 * 3_600_000
    const weeklyIntervalMs = opts.weeklyIntervalMs ?? 7 * 86_400_000
    const pause = this.store.knowledgeJournal.isMemoryPaused(opts.owner)
    if (pause.paused) {
      return { nightlyTriggered: false, weeklyTriggered: false, skippedReason: 'memory_paused' }
    }
    const devState = this.deviceStateProvider?.()
    const isCharging = devState?.isCharging ?? devState?.charging ?? true
    const battery = devState?.batteryPercent
    if (!isCharging && typeof battery === 'number' && battery < DREAM_NIGHTLY_MIN_BATTERY_PERCENT) {
      return { nightlyTriggered: false, weeklyTriggered: false, skippedReason: 'low_battery_unplugged' }
    }

    const lastNightlyAt = this.store.ops.getLastDreamRunAt(opts.owner, 'L2_nightly', { brain: 'work' })
    // A night without a reader recorded a run but left its evidence unread. It is due again once one is available.
    const readerReturned = maintenanceReceipt(this.store, opts.owner, 'nightly:work').reason === 'no_reading_source'
      && this.store.context.services.readingModels?.describe()?.available === true
    const nightlyOverdue = lastNightlyAt === null || now - lastNightlyAt >= overdueNightlyMs || readerReturned
    let nightly: NightlyDualBrainResult | undefined
    if (nightlyOverdue) {
      nightly = await this.runNightlyDualBrain({
        owner: opts.owner,
        minIntervalMs: readerReturned ? 0 : 8 * 3_600_000,
        deviceState: {
          isIdle: true,
          idleSeconds: Math.max(900, devState?.idleSeconds ?? 900),
          isCharging,
          charging: isCharging,
          ...(battery !== undefined ? { batteryPercent: battery } : {}),
        },
        ...(Object.hasOwn(opts, 'workModelPort') ? { workModelPort: opts.workModelPort } : {}),
        ...(opts.stillAllowed ? { stillAllowed: opts.stillAllowed } : {}),
        ...(opts.privateModelPort ? { privateModelPort: opts.privateModelPort } : {}),
        ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
        nowMs: now,
      })
    }

    const lastWeeklyAt = this.store.ops.getLastDreamRunAt(opts.owner, 'L3_weekly')
    const weeklyOverdue = lastWeeklyAt === null || now - lastWeeklyAt >= weeklyIntervalMs
    let weeklyWork: RunDreamResult | undefined
    if (weeklyOverdue) {
      weeklyWork = await this.runDream({
        owner: opts.owner,
        triggerKind: 'manual',
        layer: 'L3_weekly',
        brain: 'work',
        ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
        nowMs: now,
      })
      if (opts.privateModelPort) {
        await this.runDream({
          owner: opts.owner,
          triggerKind: 'manual',
          layer: 'L3_weekly',
          brain: 'private',
          ...(opts.evalRunner ? { evalRunner: opts.evalRunner } : {}),
          nowMs: now,
        })
      }
    }

    return {
      nightlyTriggered: nightlyOverdue && Boolean(
        nightly && (!nightly.skipped || nightly.work.run?.status === 'committed' || nightly.private.run?.status === 'committed'),
      ),
      weeklyTriggered: weeklyOverdue && Boolean(
        weeklyWork && (!weeklyWork.skipped || weeklyWork.run?.status === 'committed'),
      ),
      ...(nightly ? { nightly } : {}),
      ...(weeklyWork ? { weeklyWork } : {}),
    }
  }

  async runDream(input: RunDreamInput): Promise<RunDreamResult> {
    const pause = this.store.knowledgeJournal.isMemoryPaused(input.owner)
    if (pause.paused) {
      return { skipped: true, reason: 'memory_paused' }
    }

    const layer = inferDreamLayer(input.triggerKind, input.layer)
    const brain: BrainKind = input.brain ?? 'work'

    if (layer === 'L2_nightly' && (input.requireIdleAndCharging || input.requireDeviceGuard || input.deviceState !== undefined)) {
      const devState = input.deviceState ?? this.deviceStateProvider?.()
      const guard = evaluateNightlyDeviceGuard(devState, { requireIdleAndCharging: input.requireIdleAndCharging })
      if (!guard.allowed) {
        return { skipped: true, reason: guard.reason ?? 'device_not_ready', layer }
      }
    }

    if (brain === 'private' && input.modelPort && (input.modelPort.firstParty !== true || !isFirstPartyDreamModel(input.modelPort, this.store.context.packRegistry.allFirstPartyModelPrefixes()))) {
      throw new Error(`Loophole 6 blocked: private brain dream requires a firstParty model (got '${input.modelPort.model}')`)
    }

    await this.dualBrain.init()
    const repoDir = this.dualBrain.repoDirFor(brain)
    const now = input.nowMs ?? this.nowMs()
    const nowIso = new Date(now).toISOString()

    if (layer === 'L2_nightly' && input.minIntervalMs && input.minIntervalMs > 0) {
      const dbCheck = this.getDb()
      if (dbCheck) {
        try {
          const lastNightly = dbCheck.prepare(`
            SELECT created_at FROM kb_dream_runs
            WHERE owner = ? AND branch_name LIKE ? AND trigger_kind = 'nightly' AND status = 'committed'
            ORDER BY created_at DESC LIMIT 1
          `).get(input.owner, `dream/${brain}/%`) as { created_at?: number } | undefined
          if (lastNightly?.created_at && now - Number(lastNightly.created_at) < input.minIntervalMs) {
            return { skipped: true, reason: 'min_interval_not_elapsed', layer }
          }
        } catch {
          // kb_dream_runs optional
        }
      }
    }

    let l0Check: L0RealtimeCheckResult | undefined
    if (layer === 'L0_realtime') {
      l0Check = this.runL0RealtimeChecks(input.owner, brain, now)
    }

    await this.dualBrain.flushBrainWrites(brain)
    return runDreamInWorktree(
      {
        store: this.store,
        dualBrain: this.dualBrain,
        nowMs: this.nowMs,
        regressionDir: this.regressionDir,
        tombstoneFilePath: this.tombstoneFilePath,
        nightlyReading: this.nightlyReading,
        defaultConsolidate: this.defaultConsolidate,
        defaultEvalRunner: this.defaultEvalRunner,
        skillsDir: this.skillsDir,
        enableShadowReplayGate: this.enableShadowReplayGate,
        shadowSampleLimit: this.shadowSampleLimit,
        toolRegistry: this.toolRegistry,
        persistMorningNote: (owner, b, note, atMs) => this.persistMorningNote(owner, b, note, atMs),
      },
      input,
      { brain, layer, repoDir, now, nowIso, l0Check, db: this.getDb() },
    )
  }

  private persistMorningNote(owner: string, brain: BrainKind, morningNote: string, atMs: number): void {
    const db = this.getDb()
    if (!db) return
    try {
      db.prepare(`
        INSERT INTO kb_brain_notes(owner, brain, note_key, note_value, updated_at)
        VALUES (?, ?, 'morning_note', ?, ?)
        ON CONFLICT(owner, brain, note_key) DO UPDATE SET note_value = excluded.note_value, updated_at = excluded.updated_at
      `).run(owner, brain, morningNote, atMs)
    } catch { /* kb_brain_notes optional in pre-041 mocks */ }
  }

  getDreamDiff(owner: string, dreamId: string): DreamDiffResult {
    const run = this.store.knowledgeJournal.getDreamRun(owner, dreamId)
    if (!run) {
      throw new Error(`Dream run not found: ${dreamId}`)
    }
    const brain = inferBrainFromBranch(run.branchName)
    const repoDir = this.dualBrain.repoDirFor(brain)
    const diff = run.headSha && run.headSha !== run.baseSha
      ? runGit(repoDir, ['diff', run.baseSha, run.headSha])
      : ''
    return {
      dreamId: run.dreamId,
      brain,
      status: run.status,
      pagesUpdated: run.pagesUpdated,
      baseSha: run.baseSha,
      headSha: run.headSha,
      diffSummary: run.diffSummary,
      filesChanged: run.filesChanged,
      diff,
    }
  }

  canRevertDreamRun(run: KbDreamRunRecord): boolean {
    return canRevertDreamRun(this.store, this.dualBrain, run)
  }

  revertDreamRun(
    owner: string,
    dreamId: string,
    opts: { reason?: string, nowMs?: number, expected?: KbDreamRunRecord } = {},
  ): Promise<RevertDreamResult> {
    return revertDreamRunFlow(
      {
        store: this.store,
        dualBrain: this.dualBrain,
        nowMs: this.nowMs,
        regressionDir: this.regressionDir,
        tombstoneFilePath: this.tombstoneFilePath,
        getDb: () => this.getDb(),
      },
      owner,
      dreamId,
      opts,
    )
  }
}
