import { immutableSet } from '../../sdk/collections.ts'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { CardRouter } from '../../derive/card-router.ts'
import type { CardFallbackHandler, RecognizerRegistry } from '../../derive/recognizers/index.ts'
import {
  accepted,
  chatEntity,
  chatPromptVersion,
  DEFAULT_TIME_ZONE,
  intakeEligibility,
  line,
  loadIntakeMemoryContext,
  requestOf,
  transition,
  type ChatItem,
  type ChatLine,
  type ChatScope,
} from '../../derive/chat-intake.ts'
import { buildFunnelView } from '../../derive/funnel.ts'
import {
  changeSchema,
  formatRef,
  observationSchema,
  parseRef,
  participantRefSchema,
  participantSchema,
  streamSchema,
  type Change,
  type Obligation,
  type Observation,
  type Participant,
  type Ref,
} from '../../domain.ts'
import { createAiuGatewayModel, type LogicalRole } from '../../model/aiu-gateway.ts'
import { ModelFailure, RecordedModel, recordingModel } from '../../model/structured.ts'
import type { ModelPort } from '../../ports.ts'
import { Store } from '../../storage/store.ts'

export const evalGoldItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  expected: z.enum(['actionable', 'done', 'noise']),
  stream: streamSchema.optional(),
  localMsgIds: z.array(z.string()).optional(),
  matchAnchors: z.array(z.string()).optional(),
  matchEntityKeys: z.array(z.string()).optional(),
  matchQuotes: z.array(z.string()).optional(),
  matchKeywords: z.array(z.string()).optional(),
})

export const evalBundleSchema = z.object({
  owner: z.string().min(1).default('owner'),
  tenant: z.string().min(1).default('default'),
  sessionOwner: participantRefSchema,
  aliases: z.array(z.string()).default([]),
  timeZone: z.string().default(DEFAULT_TIME_ZONE),
  now: z.string().optional(),
  wideIntake: z.boolean().default(true),
  streams: z.array(z.object({
    ref: streamSchema,
    kind: z.enum(['dm', 'group', 'topic']),
    project: z.string().min(1).default('default'),
    sensitivity: z.enum(['normal', 'l4', 'unknown']).default('unknown'),
  })),
  participants: z.array(participantSchema).default([]),
  entities: z.array(observationSchema).default([]),
  events: z.array(changeSchema),
  gold: z.array(evalGoldItemSchema),
})

export type EvalBundle = z.infer<typeof evalBundleSchema>

export interface EvalReport {
  model: string
  promptVersion: string
  latencyMs: number
  counts: {
    events: number
    goldActionable: number
    goldDone: number
    goldNoise: number
    predictedL1: number
    predictedL2: number
    predictedL3: number
    predictedDone: number
    sensitivityBlocked: number
  }
  metrics: {
    hitL1L2: number
    recallL1L2: number
    precisionL1L2: number
    hitTotal: number
    recallTotal: number
    falseDone: number
    terminalReopened: number
    noiseInL1L2: number
  }
  missedGold: Array<{ id: string, title: string }>
  falseDoneItems: Array<{ id: string, title: string }>
  terminalReopenedItems: Array<{ id: string, title: string }>
  unrecognizedTemplates: Array<{ template: string, count: number, sampleEvents: Ref[] }>
  diagnostics?: {
    collidedLocalMsgIdsFixed: number
    dynamicSorRefreshes: number
    reconciledTerminalEntities: number
  }
}

const TERMINAL_SOR_STATUSES = immutableSet([
  'closed', 'resolved', 'solved', 'succeeded', 'success', 'canceled', 'cancelled',
  'approved', 'rejected', 'withdrawn', 'completed', 'done', 'merged', 'fixed', 'ignored',
  '已关闭', '已解决', '已通过', '已拒绝', '已撤回', '已取消', '已完成', '已合并', '已修复', '已忽略',
])

function isTerminalObservation(obs: Observation): boolean {
  if (obs.status !== 'ok') return false
  const fields = obs.fields
  if (fields.lifecycle === 'terminal') return true
  if (fields.closed === true || fields.reviewClosed === true || fields.authoredClosed === true) return true
  return typeof fields.status === 'string' && TERMINAL_SOR_STATUSES.has(fields.status.trim().toLowerCase())
}

/**
 * Produces a deterministic `(stream, messageRef)`-scoped Ref so two separate DM streams
 * sharing raw `localMsgIds` never collide in `events` or `chat_work` / `chat_signals`.
 */
export function scopeMessageRefForStream(stream: Ref, messageRef: Ref): Ref {
  const streamParts = parseRef(stream)
  const msgParts = parseRef(messageRef)
  return formatRef({
    platform: msgParts.platform,
    tenant: msgParts.tenant,
    kind: 'message',
    nativeId: `${streamParts.nativeId}::${msgParts.nativeId}`,
  })
}

export function disambiguateStreamCollisions(events: readonly Change[]): {
  events: Change[]
  scopedMap: Map<string, Ref>
  collidedCount: number
} {
  const streamsById = new Map<Ref, Set<Ref>>()
  for (const ev of events) {
    const set = streamsById.get(ev.id) ?? new Set<Ref>()
    set.add(ev.stream)
    streamsById.set(ev.id, set)
  }
  const collidingIds = new Set<Ref>()
  for (const [id, streams] of streamsById) {
    if (streams.size > 1) collidingIds.add(id)
  }
  if (collidingIds.size === 0) {
    return { events: [...events], scopedMap: new Map(), collidedCount: 0 }
  }
  const scopedMap = new Map<string, Ref>()
  const remap = (stream: Ref, ref: Ref): Ref => {
    if (!collidingIds.has(ref)) return ref
    const key = `${stream}\0${ref}`
    const existing = scopedMap.get(key)
    if (existing) return existing
    const scoped = scopeMessageRefForStream(stream, ref)
    scopedMap.set(key, scoped)
    return scoped
  }
  const normalized = events.map(ev => {
    const nextId = remap(ev.stream, ev.id)
    const nextReply = ev.replyTo ? remap(ev.stream, ev.replyTo) : undefined
    const nextThread = ev.thread ? remap(ev.stream, ev.thread) : undefined
    let nextCursor = ev.cursor
    if (nextId !== ev.id && ev.cursor) {
      try {
        const parsed: unknown = JSON.parse(ev.cursor)
        if (Array.isArray(parsed) && parsed[2] === ev.id) {
          nextCursor = JSON.stringify([parsed[0], parsed[1], nextId])
        }
      } catch { /* preserve non-JSON cursor */ }
    }
    return {
      ...ev,
      id: nextId,
      ...(nextReply ? { replyTo: nextReply } : {}),
      ...(nextThread ? { thread: nextThread } : {}),
      ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
    }
  })
  return { events: normalized, scopedMap, collidedCount: collidingIds.size }
}

function matchesGold(
  gold: z.infer<typeof evalGoldItemSchema>,
  candidate: { title: string, quote?: string, streams: readonly string[], anchors: readonly string[], entityKey?: string | null },
  scopedMap: ReadonlyMap<string, Ref> = new Map(),
): boolean {
  if (gold.stream && candidate.streams.length > 0 && !candidate.streams.includes(gold.stream)) {
    return false
  }
  if (gold.matchEntityKeys?.length && candidate.entityKey && gold.matchEntityKeys.includes(candidate.entityKey)) {
    return true
  }
  if (gold.matchAnchors?.length) {
    const resolvedAnchors = gold.matchAnchors.map(a => (gold.stream ? scopedMap.get(`${gold.stream}\0${a}`) : undefined) ?? a)
    if (candidate.anchors.some(a => resolvedAnchors.includes(a) || gold.matchAnchors!.includes(a))) {
      return true
    }
  }
  if (gold.localMsgIds?.length) {
    const streamPrefix = gold.stream ? `${parseRef(gold.stream).nativeId}::` : ''
    for (const anchor of candidate.anchors) {
      try {
        const native = parseRef(anchor as Ref).nativeId
        if (gold.localMsgIds.some(id => native === id || (streamPrefix && native === `${streamPrefix}${id}`))) {
          return true
        }
      } catch {
        if (gold.localMsgIds.some(id => anchor.endsWith(`/${id}`) || anchor === id)) return true
      }
    }
  }
  if (gold.matchQuotes?.length && candidate.quote) {
    if (gold.matchQuotes.some(q => q && candidate.quote!.includes(q))) {
      return true
    }
  }
  if (gold.matchKeywords?.length && gold.matchKeywords.some(kw => kw && candidate.title.includes(kw))) {
    return true
  }
  return false
}

/**
 * Replays an offline recorded bundle through Tier-0 `CardRouter` (12 D1 recognizers + L3 fallback)
 * and Tier-1 `chat-intake` (`owner-chat-v2`) into the `L0–L3` report funnel, scoring recall, precision,
 * `false_done`, `terminal_reopened`, `sensitivity_blocked`, and unrecognized card templates.
 */
export async function runFunnelEval(
  bundle: EvalBundle,
  options: {
    model: ModelPort
    wideIntake?: boolean
    sorProvider?: (entityKey: string, atIso: string) => Promise<Observation | null> | Observation | null
    workBrainDir?: string
    registry?: RecognizerRegistry
    cardHandlers?: readonly CardFallbackHandler[]
  },
): Promise<EvalReport> {
  const started = Date.now()
  const dir = mkdtempSync(join(tmpdir(), 'funnel-eval-'))
  const store = new Store(join(dir, 'eval.sqlite'))
  try {
    const nowIso = bundle.now ?? bundle.events.at(-1)?.occurredAt ?? new Date().toISOString()
    const nowMs = Date.parse(nowIso)
    const wideIntake = options.wideIntake ?? bundle.wideIntake

    const streamMeta = new Map(bundle.streams.map(s => [s.ref, s]))
    for (const s of bundle.streams) {
      store.directory(s.ref, { ref: s.ref, kind: s.kind, title: s.project }, nowIso)
    }
    const participants = new Map<Ref, Participant>(bundle.participants.map(p => [p.ref, p]))
    for (const p of bundle.participants) {
      store.participant(p, nowIso)
    }
    const router = new CardRouter({
      store,
      owner: bundle.owner,
      tenant: bundle.tenant,
      observeOnly: true,
      ...(options.registry ? { registry: options.registry } : {}),
      ...(options.cardHandlers ? { cardHandlers: options.cardHandlers } : {}),
    })

    const { events: scopedEvents, scopedMap, collidedCount } = disambiguateStreamCollisions(bundle.events)
    type TimelineStep =
      | { kind: 'obs', atMs: number, atIso: string, order: number, obs: Observation }
      | { kind: 'event', atMs: number, atIso: string, order: number, ev: Change }
    const timeline: TimelineStep[] = [
      ...bundle.entities.map((obs, idx) => ({
        kind: 'obs' as const,
        atMs: Date.parse(obs.observedAt) || 0,
        atIso: obs.observedAt,
        order: idx,
        obs,
      })),
      ...scopedEvents.map((ev, idx) => ({
        kind: 'event' as const,
        atMs: Date.parse(ev.occurredAt) || 0,
        atIso: ev.occurredAt,
        order: idx,
        ev,
      })),
    ].sort((a, b) => a.atMs - b.atMs || (a.kind === b.kind ? a.order - b.order : a.kind === 'obs' ? -1 : 1))

    const byStream = new Map<Ref, Change[]>()
    let reconciledTerminalEntities = 0
    const terminalEntityObs = new Map<string, Observation>()
    for (const step of timeline) {
      if (step.kind === 'obs') {
        store.record(step.obs, step.obs.observedAt)
        if (isTerminalObservation(step.obs)) {
          terminalEntityObs.set(step.obs.entityKey, step.obs)
          if (step.obs.entityKey.startsWith('ref:')) {
            reconciledTerminalEntities += router.reconcileTerminal(step.obs.entityKey as Ref, step.atMs || nowMs)
          }
        }
        continue
      }
      const ev = step.ev
      const meta = streamMeta.get(ev.stream)
      if (meta) {
        store.ingest('eval', ev, ev.stream, false, ev.occurredAt, bundle.sessionOwner)
      }
      if (ev.authorKind === 'bot') {
        router.route(ev, participants.get(ev.author), step.atMs || nowMs, meta?.project ?? 'default')
        continue
      }
      const list = byStream.get(ev.stream) ?? []
      list.push(ev)
      byStream.set(ev.stream, list)
    }

    const obligations: Array<Obligation & { project: string, confidence?: 'high' | 'medium' | 'low', urgency?: 'immediate' | 'today' | 'soon' | 'fyi', tier?: 'L0' | 'L1' | 'L2' | 'L3' }> = []
    let sensitivityBlocked = 0

    for (const [streamRef, rows] of byStream) {
      const meta = streamMeta.get(streamRef)
      if (!meta) continue
      const baseScope: ChatScope = {
        owner: bundle.owner,
        project: meta.project,
        connector: 'eval',
        sessionOwner: bundle.sessionOwner,
        stream: streamRef,
        aliases: bundle.aliases,
        sensitivity: meta.sensitivity,
        timeZone: bundle.timeZone,
        wideIntake,
        observeOnly: true,
        ...(options.workBrainDir !== undefined ? { workBrainDir: options.workBrainDir } : {}),
      }
      const parsed = rows.map(r => line(r)).filter((x): x is ChatLine => x !== null)
      const known = new Map<Ref, ChatLine>()
      const openMap = new Map<string, ChatItem>()

      for (let i = 0; i < parsed.length; i += 40) {
        const batch = parsed.slice(i, i + 40)
        const context = parsed.slice(Math.max(0, i - 10), i)
        for (const l of batch) known.set(l.id, l)
        const memoryCtx = loadIntakeMemoryContext(store, baseScope, batch, { workBrainDir: options.workBrainDir })
        const scope: ChatScope = memoryCtx.ownerAliases.length
          ? { ...baseScope, aliases: [...new Set([...baseScope.aliases, ...memoryCtx.ownerAliases])] }
          : baseScope
        const selected = batch.filter(l => {
          const elig = intakeEligibility(l, scope, meta.kind, known, memoryCtx)
          return elig === 'direct' || elig === 'broadcast' || (wideIntake && (elig === 'ambient_mention' || elig === 'unaddressed'))
        })
        if (!selected.length) continue
        const open = [...openMap.values()].filter(it => it.data.state !== 'done')
        const req = requestOf(scope, meta.kind, selected, context, open, known, memoryCtx)
        let output
        try {
          output = await options.model.generate(req)
        } catch (error) {
          if (error instanceof ModelFailure && error.kind === 'route') {
            sensitivityBlocked += selected.length
            continue
          }
          throw error
        }
        const sigs = accepted(scope, 'eval-v1', options.model.model, meta.kind, selected, [...known.values()], open, output.items, undefined, memoryCtx)
        for (const s of sigs) {
          const src = known.get(s.anchor)!
          const prev = openMap.get(s.item)
          const next = transition(scope, s, src, prev)
          if (!next) continue
          if (s.tier === 'L3' && s.kind !== 'resolution') {
            const elig = intakeEligibility(src, scope, meta.kind, known, memoryCtx)
            store.funnel.upsertCandidate({
              owner: bundle.owner,
              project: meta.project,
              tier: 'L3',
              sourceKind: elig === 'broadcast' ? 'broadcast' : (elig === 'ambient_mention' || elig === 'unaddressed') ? 'ambient_mention' : 'chat_low_conf',
              stream: streamRef,
              anchor: s.anchor,
              entityKey: chatEntity(s.item),
              sender: src.author,
              template: null,
              title: s.summary,
              quote: s.quote,
              reason: s.reason ?? '',
              confidence: s.confidence ?? 'low',
              urgency: s.urgency ?? 'soon',
              dueAt: s.dueAt,
              evidence: [{ kind: 'event', ref: s.anchor }],
              occurredAt: s.at,
              updatedAt: nowMs,
            })
            continue
          }
          openMap.set(s.item, next)
        }
      }

      for (const item of openMap.values()) {
        const closedObs = terminalEntityObs.get(item.data.entityKey)
        if (closedObs) {
          obligations.push({
            ...item.data,
            state: 'done',
            resolution: { kind: 'observation', ref: closedObs.entityKey, terminal: true },
            project: meta.project,
            confidence: item.confidence,
            urgency: item.urgency,
            tier: 'L0',
          })
        } else {
          obligations.push({
            ...item.data,
            project: meta.project,
            confidence: item.confidence,
            urgency: item.urgency,
            tier: item.tier,
          })
        }
      }
    }

    let dynamicSorRefreshes = 0
    if (options.sorProvider) {
      const entityKeysToRefresh = new Set<string>()
      for (const c of store.funnel.listCandidates(bundle.owner)) {
        if (c.entityKey && (c.state === 'open' || c.state === 'promoted')) {
          entityKeysToRefresh.add(c.entityKey)
        }
      }
      for (const ob of obligations) {
        if (ob.state !== 'done' && ob.entityKey) entityKeysToRefresh.add(ob.entityKey)
      }
      for (const entityKey of entityKeysToRefresh) {
        const fresh = await options.sorProvider(entityKey, nowIso)
        if (!fresh) continue
        dynamicSorRefreshes += 1
        store.record(fresh, fresh.observedAt || nowIso)
        if (isTerminalObservation(fresh)) {
          if (fresh.entityKey.startsWith('ref:')) {
            reconciledTerminalEntities += router.reconcileTerminal(fresh.entityKey as Ref, nowMs)
          }
          for (let idx = 0; idx < obligations.length; idx += 1) {
            const ob = obligations[idx]!
            if (ob.entityKey === fresh.entityKey && ob.state !== 'done') {
              obligations[idx] = {
                ...ob,
                state: 'done',
                resolution: { kind: 'observation', ref: fresh.entityKey, terminal: true },
                tier: 'L0',
              }
            }
          }
        }
      }
    }

    const candidates = store.funnel.listCandidates(bundle.owner)
    const funnel = buildFunnelView(obligations, candidates, nowMs, sensitivityBlocked)

    const toMatchable = (entry: (typeof funnel.L1)[number]) => ({
      title: entry.title,
      quote: entry.candidate?.quote ?? entry.item?.history.at(-1)?.reason ?? '',
      streams: entry.item
        ? entry.item.streams
        : (entry.candidate?.stream ? [entry.candidate.stream] : []),
      entityKey: entry.item?.entityKey ?? entry.candidate?.entityKey ?? null,
      anchors: entry.item
        ? entry.item.evidence.map(e => e.ref)
        : [
            ...(entry.candidate?.anchor ? [entry.candidate.anchor] : []),
            ...(entry.candidate?.evidence.map(e => e.ref) ?? []),
          ],
    })
    const predL1L2 = [...funnel.L1, ...funnel.L2].map(toMatchable)
    const predAllOpen = [...funnel.L1, ...funnel.L2, ...funnel.L3].map(toMatchable)
    const predDone = funnel.done_today.map(o => ({
      title: o.conclusion,
      quote: o.history.at(-1)?.reason ?? '',
      streams: o.streams,
      entityKey: o.entityKey,
      anchors: o.evidence.map(e => e.ref),
    }))

    const goldActionable = bundle.gold.filter(g => g.expected === 'actionable')
    const goldDone = bundle.gold.filter(g => g.expected === 'done')
    const goldNoise = bundle.gold.filter(g => g.expected === 'noise')

    let hitL1L2 = 0
    let hitTotal = 0
    const missedGold: Array<{ id: string, title: string }> = []
    const falseDoneItems: Array<{ id: string, title: string }> = []
    for (const g of goldActionable) {
      const in12 = predL1L2.some(p => matchesGold(g, p, scopedMap))
      const inAll = predAllOpen.some(p => matchesGold(g, p, scopedMap))
      if (in12) hitL1L2 += 1
      if (inAll) hitTotal += 1
      else missedGold.push({ id: g.id, title: g.title })
      if (predDone.some(p => matchesGold(g, p, scopedMap))) falseDoneItems.push({ id: g.id, title: g.title })
    }

    const terminalReopenedItems = goldDone
      .filter(g => predAllOpen.some(p => matchesGold(g, p, scopedMap)))
      .map(g => ({ id: g.id, title: g.title }))

    const noiseInL1L2 = goldNoise.filter(g => predL1L2.some(p => matchesGold(g, p, scopedMap))).length
    const precisionL1L2 = predL1L2.length > 0 ? hitL1L2 / predL1L2.length : 1

    return {
      model: options.model.model,
      promptVersion: chatPromptVersion,
      latencyMs: Date.now() - started,
      counts: {
        events: bundle.events.length,
        goldActionable: goldActionable.length,
        goldDone: goldDone.length,
        goldNoise: goldNoise.length,
        predictedL1: funnel.L1.length,
        predictedL2: funnel.L2.length,
        predictedL3: funnel.L3.length,
        predictedDone: funnel.done_today.length,
        sensitivityBlocked,
      },
      metrics: {
        hitL1L2,
        recallL1L2: goldActionable.length ? Number((hitL1L2 / goldActionable.length).toFixed(4)) : 1,
        precisionL1L2: Number(precisionL1L2.toFixed(4)),
        hitTotal,
        recallTotal: goldActionable.length ? Number((hitTotal / goldActionable.length).toFixed(4)) : 1,
        falseDone: falseDoneItems.length,
        terminalReopened: terminalReopenedItems.length,
        noiseInL1L2,
      },
      missedGold,
      falseDoneItems,
      terminalReopenedItems,
      unrecognizedTemplates: router.unrecognizedTop(20),
      diagnostics: {
        collidedLocalMsgIdsFixed: collidedCount,
        dynamicSorRefreshes,
        reconciledTerminalEntities,
      },
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node core/tools/eval/funnel-eval.ts [--input <bundle.json> [--live | --cassette <dir>] [--model <slug>] [--role triage|deep|fast] [--out <report.json>]] [--synthetic]')
    return
  }
  const inputPath = flag('--input')
  if (!inputPath) {
    throw new Error('Missing --input <bundle.json>')
  }
  const bundle = evalBundleSchema.parse(JSON.parse(readFileSync(resolve(inputPath), 'utf8')))
  const cassette = flag('--cassette')
  const live = args.includes('--live')
  const role = (flag('--role') ?? 'triage') as LogicalRole
  const modelName = flag('--model')
  let model: ModelPort
  if (cassette && !live) {
    model = new RecordedModel(modelName ?? 'recorded', resolve(cassette))
  } else {
    const gw = createAiuGatewayModel({ role, model: modelName })
    model = cassette ? recordingModel(gw.structured, resolve(cassette)) : gw.structured
  }
  const report = await runFunnelEval(bundle, {
    model,
    wideIntake: args.includes('--no-wide') ? false : undefined,
  })
  const json = JSON.stringify(report, null, 2)
  const outPath = flag('--out')
  if (outPath) writeFileSync(resolve(outPath), `${json}\n`, 'utf8')
  console.log(json)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch(error => {
    console.error('Eval failed:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
