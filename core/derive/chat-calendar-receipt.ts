import type { Obligation } from '../domain.ts'
import type { OutboundStore } from '../outbound/intents.ts'
import { digest } from './chat-intake-types.ts'

export function calendarSourceRef(data: Obligation, scope: string, version: string) {
  return 'chat-calendar/' + data.id + '/' + digest([scope, version, data.dueAt, data.conclusion, data.history, data.evidence])
}

export function applyCalendarReceipt(outbound: OutboundStore, owner: string, project: string, source: string, data: Obligation): Obligation {
  if (data.state !== 'pending_me' || !data.dueAt) return data
  const receipt = outbound.listIntents(owner, { project, sourceRef: source, state: 'confirmed' }).find(r =>
    r.approvedAt != null && !r.manualResolution && r.receipt && r.evidence?.kind === 'read_back' &&
    r.sendChannel === 'calendar_invite' && r.actionIntent?.kind === 'create_event' &&
    r.actionIntent.payload?.fulfillsObligation === data.id && r.actionIntent.payload.requestId === source &&
    typeof r.actionIntent.payload.startIso === 'string' && Date.parse(r.actionIntent.payload.startIso) === Date.parse(data.dueAt!))
  if (!receipt?.receipt || receipt.resolvedAt == null) return data
  const evidence = { kind: 'observation' as const, ref: receipt.receipt }
  return { ...data, state: 'done', resolution: { ...evidence, terminal: true },
    history: [...data.history, { state: 'done', occurredAt: new Date(receipt.resolvedAt).toISOString(),
      reason: '本人确认登记，日历已读回。', evidence: [evidence] }] }
}
