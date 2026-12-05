import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { CardRouter } from '../../derive/card-router.ts'
import {
  accepted,
  chatEntity,
  chatPromptVersion,
  DEFAULT_TIME_ZONE,
  intakeEligibility,
  line,
  requestOf,
  transition,
  type ChatItem,
  type ChatLine,
  type ChatScope,
} from '../../derive/chat-intake.ts'
import { buildFunnelView } from '../../derive/funnel.ts'
import {
  changeSchema,
  observationSchema,
  participantRefSchema,
  participantSchema,
  streamSchema,
  type Change,
  type Obligation,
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
  matchAnchors: z.array(z.string()).optional(),
  matchEntityKeys: z.array(z.string()).optional(),
  matchKeywords: z.array(z.string()).optional(),
})

export const evalBundleSchema = z.object({
  owner: z.string().min(1).default('owner'),
  tenant: z.string().min(1).default('feishu'),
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
}

function matchesGold(
  gold: z.infer<typeof evalGoldItemSchema>,
  candidate: { title: string, anchors: readonly string[], entityKey?: string | null },
): boolean {
  if (gold.matchEntityKeys?.length && candidate.entityKey && gold.matchEntityKeys.includes(candidate.entityKey)) {
    return true
  }
  if (gold.matchAnchors?.length && candidate.anchors.some(a => gold.matchAnchors!.includes(a))) {
    return true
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
  options: { model: ModelPort, wideIntake?: boolean },
): Promise<EvalReport> {
  const started = Date.now()
  const dir = mkdtempSync(join(tmpdir(), 'funnel-eval-'))
  const store = new Store(join(dir, 'eval.sqlite'))
  try {
    const nowIso = bundle.now ?? bundle.events.at(-1)?.occurredAt ?? new Date().toISOString()
    const nowMs = Date.parse(nowIso)
    const wideIntake = options.wideIntake ?? bundle.wideIntake

    for (const obs of bundle.entities) {
      store.record(obs, nowIso)
    }
    const streamMeta = new Map(bundle.streams.map(s => [s.ref, s]))
    for (const s of bundle.streams) {
      store.directory(s.ref, { ref: s.ref, kind: s.kind, title: s.project }, nowIso)
    }
    const participants = new Map<Ref, Participant>(bundle.participants.map(p => [p.ref, p]))
    const router = new CardRouter({
      store,
      owner: bundle.owner,
      tenant: bundle.tenant,
      observeOnly: true,
    })

    const byStream = new Map<Ref, Change[]>()
    const orderedEvents = [...bundle.events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id))
    for (const ev of orderedEvents) {
      const meta = streamMeta.get(ev.stream)
      if (meta) {
        store.ingest('eval', ev, ev.stream, false, nowIso, bundle.sessionOwner)
      }
      if (ev.authorKind === 'bot') {
        router.route(ev, participants.get(ev.author), Date.parse(ev.occurredAt) || nowMs, meta?.project ?? 'default')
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
      const scope: ChatScope = {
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
      }
      const parsed = rows.map(r => line(r)).filter((x): x is ChatLine => x !== null)
      const known = new Map<Ref, ChatLine>()
      const openMap = new Map<string, ChatItem>()

      for (let i = 0; i < parsed.length; i += 40) {
        const batch = parsed.slice(i, i + 40)
        const context = parsed.slice(Math.max(0, i - 10), i)
        for (const l of batch) known.set(l.id, l)
        const selected = batch.filter(l => {
          const elig = intakeEligibility(l, scope, meta.kind, known)
          return elig === 'direct' || elig === 'broadcast' || (wideIntake && (elig === 'ambient_mention' || elig === 'unaddressed'))
        })
        if (!selected.length) continue
        const open = [...openMap.values()].filter(it => it.data.state !== 'done')
        const req = requestOf(scope, meta.kind, selected, context, open, known)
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
        const sigs = accepted(scope, 'eval-v1', options.model.model, meta.kind, selected, context, open, output.items)
        for (const s of sigs) {
          const src = known.get(s.anchor)!
          const prev = openMap.get(s.item)
          const next = transition(scope, s, src, prev)
          if (!next) continue
          if (s.tier === 'L3' && s.kind !== 'resolution') {
            const elig = intakeEligibility(src, scope, meta.kind, known)
            store.superAgent.upsertCandidate({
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
        obligations.push({
          ...item.data,
          project: meta.project,
          confidence: item.confidence,
          urgency: item.urgency,
          tier: item.tier,
        })
      }
    }

    const candidates = store.superAgent.listCandidates(bundle.owner)
    const funnel = buildFunnelView(obligations, candidates, nowMs, sensitivityBlocked)

    const toMatchable = (entry: (typeof funnel.L1)[number]) => ({
      title: entry.title,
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
      const in12 = predL1L2.some(p => matchesGold(g, p))
      const inAll = predAllOpen.some(p => matchesGold(g, p))
      if (in12) hitL1L2 += 1
      if (inAll) hitTotal += 1
      else missedGold.push({ id: g.id, title: g.title })
      if (predDone.some(p => matchesGold(g, p))) falseDoneItems.push({ id: g.id, title: g.title })
    }

    const terminalReopenedItems = goldDone
      .filter(g => predL1L2.some(p => matchesGold(g, p)))
      .map(g => ({ id: g.id, title: g.title }))

    const noiseInL1L2 = goldNoise.filter(g => predL1L2.some(p => matchesGold(g, p))).length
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
  const inputPath = flag('--input')
  if (!inputPath) {
    console.error('Usage: node core/tools/eval/funnel-eval.ts --input <bundle.json> [--live | --cassette <dir>] [--model <slug>] [--role triage|deep|fast] [--out <report.json>]')
    process.exit(2)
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
