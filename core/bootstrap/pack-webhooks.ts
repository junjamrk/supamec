import type { IncomingHttpHeaders } from 'node:http'
import type { Clock } from '../clock.ts'
import type { ArrivalOutcome } from '../connectors/inbox-worker.ts'
import { PACK_WEBHOOK } from '../connectors/inbox-runtime.ts'
import type { SensorBus } from '../connectors/sensor-bus.ts'
import type { InboxEntry } from '../connectors/inbox-types.ts'
import type { Change, Ref } from '../domain.ts'
import type { ScenarioPackRegistry } from '../pack-ports.ts'
import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import type { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import type { Store } from '../storage/store.ts'

interface Deps {
  store: Store
  owner: string
  clock: Clock
  packRegistry: ScenarioPackRegistry
  openLoops: UnifiedLoopLedger
  sensorBus: SensorBus
  routineScheduler: RoutineScheduler
  triggerRoutineExecution: (routine: RoutineRecord, opts?: { nowMs?: number }) => Promise<unknown>
  published: (event: { packId: string; payload: unknown; receivedAt: number }) => void
  onError?: (error: unknown) => void
}
interface Delivered { dispatched: number; pack?: unknown }

/** Verified deliveries to a pack go through the inbox like everything else. The sender still gets the result back. */
export function bindPackWebhooks(deps: Deps) {
  const { store, owner, clock, packRegistry, openLoops, sensorBus, routineScheduler, triggerRoutineExecution } = deps
  const runtime = store.context.services.inboxSourceRuntime
  // Headers can carry credentials, so they stay in memory. A delivery resumed after a restart runs without them.
  const headersOf = new Map<string, IncomingHttpHeaders>()
  const running = new Map<string, { work: Promise<Delivered>; outcome?: ArrivalOutcome }>()

  async function deliver(packId: string, id: string, payload: unknown, headers: IncomingHttpHeaders): Promise<Delivered> {
    const now = clock.now().getTime()
    const pack = await packRegistry.get(packId)?.handleWebhookEvent?.(payload, {
      owner, headers, packKv: store.packKv, loopLedger: openLoops, nowMs: now,
    })
    const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const kind = typeof p.kind === 'string' ? p.kind : 'webhook'
    const rawStream = typeof p.stream === 'string' ? p.stream : `ref:webhook/${packId}/conversation/${packId}`
    const stream = (rawStream.startsWith('ref:') ? rawStream : `ref:webhook/${packId}/conversation/${rawStream}`) as Ref
    const sender = typeof p.sender === 'string' ? p.sender : packId
    const text = typeof p.text === 'string' ? p.text : JSON.stringify(p).slice(0, 500)
    const change: Change = {
      id: `ref:webhook/${packId}/message/${id}` as Ref,
      stream,
      kind: 'message.created',
      author: `ref:webhook/${packId}/person/${sender}` as Ref,
      isSelf: false,
      authorKind: 'bot',
      occurredAt: new Date(now).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
    }
    let dispatched = 0
    sensorBus.enqueueInbound(stream, change, `webhook:${packId}`, async () => {
      deps.published({ packId, payload, receivedAt: now })
      const triggered = await routineScheduler.dispatchEvent(owner,
        { kind, source: packId, stream: rawStream, sender, text, eventId: change.id, payload: p }, now, {
          onTrigger: async routine => {
            try {
              const outcome = await triggerRoutineExecution(routine, { nowMs: clock.now().getTime() })
              if (isAutomationOutcome(outcome)) return outcome
              routineScheduler.recordSuccess(routine.routineId, clock.now().getTime())
            } catch (err) {
              routineScheduler.recordFailure(routine.routineId, clock.now().getTime())
              deps.onError?.(err)
            }
          },
        })
      dispatched = triggered.filter(result => result.executed).length
    })
    await sensorBus.flush(stream)
    return { dispatched, ...(pack !== undefined ? { pack } : {}) }
  }

  /** An automation can run for minutes, so the worker starts it and looks again instead of waiting for it. */
  async function arrive(entry: InboxEntry): Promise<ArrivalOutcome> {
    const { inboxId, payload } = entry
    if (payload.kind !== 'webhook') return { state: 'silent', reason: 'stored' }
    const known = running.get(inboxId)
    if (known) {
      if (known.outcome) running.delete(inboxId)
      return known.outcome ?? { state: 'later', reason: 'running' }
    }
    const work = deliver(entry.sourceId.slice(PACK_WEBHOOK.length), payload.deliveryId, payload.body, headersOf.get(inboxId) ?? {})
    headersOf.delete(inboxId)
    const state: { work: Promise<Delivered>; outcome?: ArrivalOutcome } = { work }
    running.set(inboxId, state)
    work.then(
      done => { state.outcome = done.dispatched ? { state: 'woke', reason: 'automation' } : { state: 'silent', reason: 'stored' } },
      () => { state.outcome = { state: 'silent', reason: 'failed' } },
    )
    return { state: 'later', reason: 'running' }
  }
  runtime?.configure({ onPackWebhook: arrive })

  return {
    async receive(packId: string, payload: unknown, headers: IncomingHttpHeaders, bodyHash: string): Promise<Delivered> {
      if (!runtime) return deliver(packId, bodyHash, payload, headers)
      const now = clock.now().getTime(), sourceId = PACK_WEBHOOK + packId
      const { entry } = runtime.inbox.enqueue({
        owner, sourceId, externalId: bodyHash, revision: String(now), occurredAtMs: now, receivedAtMs: now,
        trustDomain: { domainId: sourceId, trusted: false, localOnly: false, sensitivity: 'unknown', sourceId },
        payload: { kind: 'webhook', deliveryId: bodyHash, eventType: 'webhook', signatureVerified: true, body: payload },
      })
      headersOf.set(entry.inboxId, headers)
      await runtime.worker.pump()
      return running.get(entry.inboxId)?.work ?? { dispatched: 0 }
    },
  }
}
