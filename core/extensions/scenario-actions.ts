import { createHash } from 'node:crypto'
import { z } from 'zod'
import { formatRef, type ActionIntent } from '../domain.ts'
import type { ScenarioPack } from '../pack-ports.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord } from '../outbound/intents.ts'
import { autonomyActionSchema, resolveAutonomy, stricterLevel } from '../policy/autonomy.ts'
import type { SessionRecord } from '../sessions/model.ts'
import type { AppGrant } from './scenario-compiler.ts'

const fingerprint = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u).refine(v => v !== 'constructor' && v !== 'prototype')
const value = z.union([z.string().max(2048), z.number().finite(), z.boolean()])
export const scenarioInput = z.record(key, value).refine(data => Object.keys(data).length <= 24)
export const actionRequest = z.object({
  action: z.string().min(1).max(80), input: scenarioInput, digest: z.string().regex(/^[a-f0-9]{64}$/u),
  requestId: z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/u),
}).strict()
const order = z.object({
  symbol: z.string().regex(/^[A-Z][A-Z0-9.-]{0,11}$/u), side: z.enum(['buy', 'sell']),
  quantity: z.number().int().min(1).max(1_000_000), limitPrice: z.number().finite().positive().max(1_000_000),
}).strict()

const channel = ({ digest, installation }: AppGrant) => 'simulation.' + fingerprint(installation, digest).slice(0, 32)
const target = ({ installation }: AppGrant, action: string) =>
  formatRef({ platform: 'simulation', tenant: installation, kind: 'entity', nativeId: action })
const project = (session: SessionRecord, grant: AppGrant) => 'scenario.' + fingerprint(session.id, grant.digest)
const source = (session: SessionRecord, grant: AppGrant, request: string) =>
  'scenario:' + fingerprint(session.id, grant.digest, request)

function matches(grant: AppGrant, intent: ActionIntent): boolean {
  const parsed = actionRequest.safeParse(intent.payload)
  if (!parsed.success || parsed.data.digest !== grant.digest || intent.channel !== channel(grant)) return false
  const { action, input } = parsed.data
  const definition = grant.manifest.actions.find(entry => entry.id === action && entry.delivery === 'simulation')
  return !!definition && intent.kind === 'scenario.' + definition.kind && intent.target === target(grant, action)
    && (definition.kind !== 'order' || order.safeParse(input).success)
}

// The simulator owns no external transport. Its durable order book is the gate's confirmed intent log.
export function scenarioChannels(grant: AppGrant, active: () => boolean): Pick<ScenarioPack, 'channels' | 'channelWriters'> {
  if (!grant.manifest.actions.some(action => action.delivery === 'simulation')) return {}
  const channelId = channel(grant)
  return {
    channels: [{ channelId, kind: 'simulation', displayName: grant.manifest.name, requiresRedlineCheck: true }],
    channelWriters: [{
      channelId,
      redlineCheck(intent) {
        return { blocked: !active() || !matches(grant, intent), redLines: [] }
      },
      async write(intent, version) {
        if (!active() || version !== grant.digest || !intent.idempotencyKey || !matches(grant, intent)) return { state: 'denied' }
        const receipt = formatRef({
          platform: 'simulation', tenant: grant.installation, kind: 'entity', nativeId: intent.idempotencyKey,
        })
        return { state: 'confirmed', receipt }
      },
    }],
  }
}

function belongs(session: SessionRecord, grant: AppGrant, row: OutboundIntentRecord) {
  return row.owner === session.owner && row.project === project(session, grant) && row.grantVersion === grant.digest &&
    row.actionIntent && matches(grant, row.actionIntent) && row.target === row.actionIntent.target &&
    row.sourceRef === source(session, grant, String(row.actionIntent.payload.requestId))
}

function view(row: OutboundIntentRecord) {
  const { action, input } = actionRequest.parse(row.actionIntent?.payload)
  const status = row.rejectedExplicit ? 'rejected' as const : row.state === 'confirmed' ? 'approved' as const
    : row.state === 'draft' ? 'pending' as const : 'blocked' as const
  return {
    id: row.idempotencyKey, action, input, createdAt: row.createdAt, status, receipt: row.receipt,
    redLines: row.redLines.map(hit => hit.code),
    ...(status === 'blocked' && { reason: row.state }),
  }
}

export function scenarioHistory(gate: OutboundGate, session: SessionRecord, grant: AppGrant) {
  return gate.listIntents(session.owner, { project: project(session, grant), limit: 100, order: 'desc' })
    .filter(row => belongs(session, grant, row)).map(view)
}

function actionLevel(gate: OutboundGate, session: SessionRecord, grant: AppGrant, id: string) {
  const definition = grant.manifest.actions.find(action => action.id === id)
  if (!definition) throw new OutboundError(403, 'invalid_state', 'Action unavailable')
  const key = autonomyActionSchema.parse('scenario.' + grant.manifest.id + '.' + id)
  const caps = { sessionLevel: session.level, defaultLevel: definition.defaultLevel }
  const result = gate.getPolicyGate()?.resolveAutonomy(session.owner, key, 'self', caps)
    ?? resolveAutonomy(undefined, key, 'self', caps)
  return stricterLevel(result.level, 'ask')
}

export function requestAction(gate: OutboundGate, session: SessionRecord, grant: AppGrant, request: z.infer<typeof actionRequest>) {
  if (request.digest !== grant.digest) throw new OutboundError(409, 'invalid_state', 'Scenario has changed')
  const definition = grant.manifest.actions.find(a => a.id === request.action)
  if (!definition || definition.delivery !== 'simulation') throw new OutboundError(403, 'invalid_state', 'Action unavailable')
  const level = actionLevel(gate, session, grant, definition.id)
  if (level === 'observe') throw new OutboundError(403, 'invalid_state', 'Observation only')
  const destination = target(grant, request.action)
  const actionIntent: ActionIntent = {
    channel: channel(grant), kind: 'scenario.' + definition.kind, target: destination, redLines: [], payload: request,
  }
  if (!matches(grant, actionIntent)) throw new OutboundError(400, 'invalid_state', 'Invalid action parameters')
  const sourceRef = source(session, grant, request.requestId)
  const previous = gate.listIntents(session.owner, { sourceRef, limit: 1 })[0]
  if (previous) {
    if (!belongs(session, grant, previous) || previous.actionIntent?.payload.action !== request.action ||
        !equalInput(request.input, view(previous).input)) {
      throw new OutboundError(409, 'invalid_state', 'Request identity already used')
    }
    return view(previous)
  }
  return view(gate.createDraft({
    owner: session.owner, initiatedBy: 'agent', project: project(session, grant), sourceRef, target: destination,
    grantVersion: grant.digest, audience: [], knowledgeRevisions: [], requestedLevel: level, actionIntent,
  }))
}

function equalInput(a: z.infer<typeof scenarioInput>, b: z.infer<typeof scenarioInput>) {
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v)
}

export async function decideAction(
  gate: OutboundGate, session: SessionRecord, grant: AppGrant, id: string,
  decision: 'approve' | 'reject', acknowledgedRedLines = false,
) {
  const row = gate.getIntent(session.owner, id)
  if (!row || !belongs(session, grant, row)) throw new OutboundError(404, 'invalid_state', 'Unknown action')
  if (row.state !== 'draft') return view(row)
  if (decision === 'reject') return view(gate.rejectDraft(session.owner, id))
  if (actionLevel(gate, session, grant, view(row).action) === 'observe') {
    throw new OutboundError(403, 'invalid_state', 'Observation only')
  }
  return view(await gate.approveAndSubmit(session.owner, id, {
    draftRevision: row.draftRevision, grantVersion: grant.digest, audience: row.audience,
    knowledgeRevisions: row.knowledgeRevisions, acknowledgedRedLines,
  }))
}
