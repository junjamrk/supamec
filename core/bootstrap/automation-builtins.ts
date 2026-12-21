import { resolveChiefDispatch } from '../chief/dispatch.ts'
import { hostTimeZone } from '../clock.ts'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { specDefinition } from '../harness/store/spec-revisions.ts'
import { isFirstPartyDreamModel, type DreamEngine, type DreamEvalRunner } from '../knowledge/dream.ts'
import { captureBriefing, type UnifiedBriefingService } from '../notifications/briefings.ts'
import type { ChatModelPort } from '../ports.ts'
import type { AttentionEngine } from '../proactivity/attention.ts'
import { automationResult, type BriefingLine } from '../proactivity/automation-results.ts'
import type { ScheduledAutomation } from '../proactivity/routines.ts'
import { readingBriefLines } from '../reading/brief.ts'
import type { SessionDirectory } from '../sessions/directory.ts'
import type { Store } from '../storage/store.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

export interface BuiltinDependencies {
  store: Store
  options: EngineOptions
  config?: PersonalWorkerOptions
  refs: MutableBootRefs
  dreamEngine: DreamEngine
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
  // The UI preview is paged. A published issue must drain every linkable contribution.
  const pending = store.rawDb.prepare(`SELECT id, session_id, content FROM automation_results
    WHERE owner = ? AND in_briefing = 1 AND included_in IS NULL ORDER BY at, rowid`).iterate(owner)
  const included: string[] = []
  const lines: BriefingLine[] = []
  for (const row of pending) {
    const item = automationResult.parse(JSON.parse(String(row.content)))
    const source = directory.get(item.sessionId)?.record
    if (item.id !== row.id || item.sessionId !== row.session_id || source?.owner !== owner ||
        (source.specId && source.specId !== item.agentSpecId) || item.kind === 'briefing') continue
    lines.push({ sessionId: item.sessionId, title: item.title, text: oneLine(item.text) })
    included.push(item.id)
  }
  const api = refs.api
  if (api?.ledger) {
    const zone = routine.match?.timeZone ?? config.briefing?.timeZone ?? hostTimeZone()
    const batch = await captureBriefing(owner, options.clock, zone, store.briefings,
      api.ledger, api.checkBriefing, refs.worker?.drain)
    for (const { item } of batch?.items ?? []) {
      const id = directory.attribute({ entityKey: item.entityKey })[0]
        ?? item.streams.flatMap(stream => directory.attribute({ stream }))[0]
      const session = id && directory.get(id)?.record
      if (session && session.owner === owner && !session.muted && lines.length - included.length < 40) {
        lines.push({ sessionId: session.id, title: session.title, text: oneLine(item.conclusion) })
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
  const last = store.rawDb.prepare(`SELECT max(at) AS at FROM automation_results
    WHERE owner = ? AND routine_id = ?`).get(owner, routineId)
  return directory.list().filter(session => session.owner === owner && !session.muted && session.kind !== 'superagent'
    && (session.attention === 'suggest' || session.attention === 'needs')
    && session.updatedAt > Number(last?.at ?? 0))
    .map(session => ({
      sessionId: session.id, title: session.title, text: oneLine(session.subtitle ?? session.title),
    }))
}

export async function consolidate(
  { options, config, store, dreamEngine, defaultDreamEvalRunner }: BuiltinDependencies,
  owner: string, nowMs: number, routineRun?: string,
) {
  if (config?.owner !== owner) throw Error('Automation owner unavailable')
  const spec = store.harness.getAgentSpec(chiefSpecId(owner))
  if (!spec?.enabled || spec.owner !== owner) throw Error('Chief unavailable')
  const selected = config.chief && spec.model.trim() && (spec.memoryScope === 'owner' || spec.memoryScope === 'work')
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
  const replay = await store.context.services.evolutionService?.replay?.run()
  for (const error of replay?.errors ?? []) config.onError?.(new Error(error.reason))
  const shared = { owner, nowMs, evalRunner: defaultDreamEvalRunner }
  const nightly = await dreamEngine.runNightlyDualBrain({
    ...shared, minIntervalMs: 8 * 3_600_000, workModelPort, privateModelPort,
    routineRun, stillAllowed: () => {
      const current = store.harness.getAgentSpec(spec.specId)
      return !!current && specDefinition(current) === specDefinition(spec)
    },
  })
  if (nightly.skipped) return ''
  const last = store.ops.getLastDreamRunAt(owner, 'L3_weekly')
  if (last === null || nowMs - last >= 7 * 86_400_000) {
    const weekly = { ...shared, triggerKind: 'manual', layer: 'L3_weekly' } as const
    await dreamEngine.runDream({ ...weekly, brain: 'work' })
    if (privateModelPort) await dreamEngine.runDream({ ...weekly, brain: 'private' })
  }
  const changed = [nightly.work, nightly.private].some(result => !result.skipped && (result.run?.pagesUpdated !== 0 || Boolean(result.promotedClaimIds?.length)))
  return changed ? nightly.morningNote : ''
}
