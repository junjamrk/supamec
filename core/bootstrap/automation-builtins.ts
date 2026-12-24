import { resolveChiefDispatch } from '../chief/dispatch.ts'
import { hostTimeZone } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { specDefinition } from '../harness/store/spec-revisions.ts'
import type { DualBrainKB } from '../knowledge/dual-brain.ts'
import { isFirstPartyDreamModel, type DreamEngine, type DreamEvalRunner } from '../knowledge/dream.ts'
import { captureBriefing, type UnifiedBriefingService } from '../notifications/briefings.ts'
import type { ChatModelPort } from '../ports.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import { lastResultAt, pendingBriefingResults, type BriefingLine } from '../proactivity/automation-results.ts'
import type { ScheduledAutomation } from '../proactivity/routines.ts'
import type { UnavailableReason } from '../reading/models.ts'
import { agentReadCeiling } from '../reading/read-ceiling.ts'
import { briefingItems } from '../notifications/briefing-lines.ts'
import { TaskLines } from '../storage/task-lines.ts'
import { readingBriefLines } from '../reading/brief.ts'
import type { SessionDirectory } from '../sessions/directory.ts'
import type { Store } from '../storage/store.ts'
import { keepPagesCurrent } from './brain-upkeep.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

export interface BuiltinDependencies {
  store: Store
  options: EngineOptions
  config?: PersonalWorkerOptions
  refs: MutableBootRefs
  dreamEngine: DreamEngine
  dualBrain: DualBrainKB
  defaultDreamEvalRunner?: DreamEvalRunner
  briefingService: UnifiedBriefingService
  attentionEngine: AttentionEngine
}

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim().slice(0, 280)

export async function assembleBriefing(
  { store, options, config, refs }: BuiltinDependencies,
  routine: ScheduledAutomation, directory: SessionDirectory,
) {
  const { owner } = routine
  if (owner !== config?.owner) throw Error('Automation owner unavailable')
  // 合并本次简报前积累的群变化。没有变化就不请求 Agent。
  await refs.chats?.brief(owner)
  // The UI preview is paged. A published issue must drain every linkable contribution.
  const included: string[] = []
  const lines: BriefingLine[] = []
  for (const item of pendingBriefingResults(store.rawDb, owner)) {
    const source = directory.get(item.sessionId)?.record
    if (source?.owner !== owner || (source.specId && source.specId !== item.agentSpecId)) continue
    lines.push({ sessionId: item.sessionId, title: item.title, text: oneLine(item.text) })
    included.push(item.id)
  }
  const api = refs.api
  if (api?.ledger) {
    const zone = routine.match?.timeZone ?? config.briefing?.timeZone ?? hostTimeZone()
    const batch = await captureBriefing(owner, options.clock, zone, store.briefings,
      api.ledger, api.checkBriefing, refs.worker?.drain)
    const clues = new TaskLines(store.rawDb, owner)
    const items = briefingItems((batch?.items ?? []).map(({ item }) => item), id => clues.framesOf([id])[0], options.clock.now().getTime())
    for (const { item, text } of items) {
      const id = directory.attribute({ entityKey: item.entityKey })[0]
        ?? item.streams.flatMap(stream => directory.attribute({ stream }))[0]
      const session = id && directory.get(id)?.record
      if (session && session.owner === owner && !session.muted && lines.length - included.length < 40) {
        lines.push({ sessionId: session.id, title: session.title, text: oneLine(text) })
      }
    }
  }
  // The owner projection fills the issue at read time. Never put a finding
  // into the scheduler's text, the customizing model, or a chat-bound run.
  const readingOnly = !lines.length && !routine.plan.resultsTo.chat && readingBriefLines({
    store, sourceService: refs.sourceService, streamSensitivity: config.chief?.streamSensitivity,
  }, owner, options.clock.now().getTime()).length > 0
  return { lines, included, readingOnly }
}

export function suggestions(store: Store, directory: SessionDirectory, owner: string, routineId: string) {
  const last = lastResultAt(store.rawDb, owner, routineId)
  return directory.list().filter(session => session.owner === owner && !session.muted && session.kind !== 'superagent'
    && (session.attention === 'suggest' || session.attention === 'needs')
    && session.updatedAt > last)
    .map(session => ({
      sessionId: session.id, title: session.title, text: oneLine(session.subtitle ?? session.title),
    }))
}

/**
 * The models tonight's consolidation may use under the Chief's own memory permissions. An agent Chief has
 * no model port of its own. Leaving `workModelPort` out hands the work to the designated reader, which runs
 * on the owner's agents; passing `undefined` would mean "no model" and record an empty night.
 */
export function nightlyModels({ options, config, store }: Pick<BuiltinDependencies, 'options' | 'config' | 'store'>, owner: string) {
  if (config?.owner !== owner) throw Error('Automation owner unavailable')
  const spec = store.harness.getAgentSpec(chiefSpecId(owner))
  if (!spec?.enabled || spec.owner !== owner) throw Error('Chief unavailable')
  const selected = config.chief && (spec.model.trim() || spec.runtimeId.startsWith('acp:')) && (spec.memoryScope === 'owner' || spec.memoryScope === 'work')
    ? resolveChiefDispatch({
      store: store.harness, owner, configuredOwner: config.owner, session: null,
      port: config.chief.model, router: options.modelRouters?.chief ?? options.modelRouter,
    }) : undefined
  const workModelPort: (ChatModelPort & { firstParty: boolean }) | undefined = selected?.kind === 'model' ? {
    model: selected.model, firstParty: selected.firstParty === true,
    turn(request) {
      const live = store.harness.getAgentSpec(spec.specId)
      if (!live || specDefinition(live) !== specDefinition(spec)) throw Error('Chief permissions changed')
      return selected.port.turn({ ...request, model: selected.model, effort: spec.effort, tools: [] })
    },
  } : undefined
  const privateModelPort = options.knowledge?.privateFirstParty !== false && workModelPort?.firstParty
    && spec.memoryScope === 'owner' && spec.maxSensitivity === 'l4'
    && isFirstPartyDreamModel(workModelPort, store.context.packRegistry.allFirstPartyModelPrefixes())
    ? workModelPort : undefined
  const readsMemory = spec.memoryScope === 'owner' || spec.memoryScope === 'work'
  const stillAllowed = () => {
    const current = store.harness.getAgentSpec(spec.specId)
    return readsMemory && !!current && specDefinition(current) === specDefinition(spec)
  }
  return selected?.kind === 'acp' ? { stillAllowed } : { workModelPort, privateModelPort, stillAllowed }
}

/**
 * Who reads when the owner presses Run. Background reading needs the owner's switch, because nobody is watching.
 * Here the owner is, so without that switch the Chief's own agent reads, except for chats, which stay closed to it.
 */
function presentReader({ store, config }: Pick<BuiltinDependencies, 'store' | 'config'>, owner: string) {
  const { readingModels, connections } = store.context.services
  if (!readingModels || readingModels.describe()?.available) return
  const spec = store.harness.getAgentSpec(chiefSpecId(owner))
  const id = spec?.runtimeId.replace(/^acp:/u, '') ?? ''
  if (!spec || id === 'internal') return
  const models = readingModels.using(id.startsWith('provider:')
    ? { kind: 'provider', id: id.slice('provider:'.length), model: spec.model } : { kind: 'program', id, model: spec.model })
  if (!models.available()) { models.close(); return }
  const chats = agentReadCeiling(connections, spec.runtimeId) !== 'normal'
  const known = config?.chief?.streamSensitivity
  return { models, chats, streamSensitivity: (stream: Ref) => chats || known?.(stream) === 'normal' ? known?.(stream) ?? 'unknown' : 'l4' as const }
}

const notRead: Partial<Record<UnavailableReason, string>> = {
  no_reading_source: '幕僚用的程序现在不能用，请到 设置 › 智能体与模型 检查它是否已安装并登录',
  limit: '今天的阅读额度用完了', paused: '阅读被暂停了', deadline: '程序没有在限定时间内回答', permission: '幕僚没有读大脑的权限，或记忆已暂停',
}

/** What pressing Run did, in the owner's words. */
function upkeepReport(kept: Awaited<ReturnType<typeof keepPagesCurrent>>, pages: number, facts: number, chats: boolean, undoable: boolean): string {
  if (kept.waiting) return `没有整理完：${notRead[kept.waiting] ?? '程序没有给出能用的回答'}。`
  const done = [facts && `记下 ${facts} 条事实`, pages && `更新 ${pages} 页`].filter(Boolean).join('，')
  return (done ? `整理完成：${done}。${undoable ? '改动在「大脑 › 学习动态」，可以撤回' : '在「大脑」的「关于你」和「知识」里能看到'}。` : '整理完成：读过了最近的内容，没有要记的新东西。')
    + (chats ? '' : '聊天没有读，因为还没有打开后台阅读（设置 › 智能体与模型）。')
}

export async function consolidate(
  { options, config, store, dreamEngine, dualBrain, defaultDreamEvalRunner }: BuiltinDependencies,
  owner: string, nowMs: number, routineRun?: string, startedByOwner = false,
) {
  if (startedByOwner && store.knowledgeJournal.isMemoryPaused(owner).paused) return '没有整理：记忆已暂停。'
  const models = nightlyModels({ options, config, store }, owner)
  const reader = startedByOwner ? presentReader({ store, config }, owner) : undefined
  try {
    return await consolidateWith({ options, config, store, dreamEngine, dualBrain, defaultDreamEvalRunner }, { owner, nowMs, routineRun, startedByOwner, models, reader })
  } finally { reader?.models.close() }
}

async function consolidateWith(
  { config, store, dreamEngine, dualBrain, defaultDreamEvalRunner }: Pick<BuiltinDependencies, 'options' | 'config' | 'store' | 'dreamEngine' | 'dualBrain' | 'defaultDreamEvalRunner'>,
  { owner, nowMs, routineRun, startedByOwner, models, reader }: {
    owner: string, nowMs: number, routineRun?: string, startedByOwner: boolean
    models: ReturnType<typeof nightlyModels>, reader: ReturnType<typeof presentReader>
  },
) {
  const kept = await keepPagesCurrent({
    store, dualBrain, owner, nowMs, stillAllowed: models.stillAllowed, streamSensitivity: config?.chief?.streamSensitivity,
    ...(reader && { models: reader.models, chats: reader.chats }),
  })
  const replay = await store.context.services.evolutionService?.replay?.run()
  for (const error of replay?.errors ?? []) config?.onError?.(new Error(error.reason))
  const shared = { owner, nowMs, evalRunner: defaultDreamEvalRunner }
  const nightly = await dreamEngine.runNightlyDualBrain({
    ...shared, ...models, routineRun, reader,
    // The owner pressing Run is at the Mac and wants it now, so neither idleness nor last night's run stops it.
    ...(startedByOwner ? { minIntervalMs: 0, deviceState: { isIdle: true, isCharging: true } } : { minIntervalMs: 8 * 3_600_000 }),
  })
  const results = [nightly.work, nightly.private]
  const report = () => upkeepReport(kept, kept.pages + results.reduce((n, { run }) => n + (run?.pagesUpdated ?? 0), 0),
    kept.learned + results.reduce((n, { promotedClaimIds }) => n + (promotedClaimIds?.length ?? 0), 0), !reader || reader.chats, results.some(({ run }) => run?.pagesUpdated))
  if (nightly.skipped) return startedByOwner ? report() : ''
  const last = store.ops.getLastDreamRunAt(owner, 'L3_weekly')
  if (last === null || nowMs - last >= 7 * 86_400_000) {
    const weekly = { ...shared, triggerKind: 'manual', layer: 'L3_weekly' } as const
    await dreamEngine.runDream({ ...weekly, brain: 'work' })
    if (models.privateModelPort) await dreamEngine.runDream({ ...weekly, brain: 'private' })
  }
  if (startedByOwner) return report()
  const changed = results.some(result => !result.skipped && (result.run?.pagesUpdated !== 0 || Boolean(result.promotedClaimIds?.length)))
  return changed ? nightly.morningNote : ''
}
