import { ConnectorSetupError } from '../../connectors/manifest.ts'
import { OutboundError } from '../../outbound/intents.ts'
import * as deliveries from '../../sessions/delivery.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { ApiError, readJson, respond, type ApiRouteContext } from '../context.ts'
import { reply } from '../contract.ts'
import { decideDelivery, listDeliveries, prepareDelivery } from './sessions.contract.ts'

export async function handleSessionDeliveries(ctx: ApiRouteContext, id: string) {
  const { deps, auth, owner, path, req, res } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner required')
  const gate = deps.outboundGate
  const service = deps.sourceService
  if (!gate || !service) throw new ApiError(503, 'Delivery unavailable')
  const body = req.method === 'POST' ? await readJson(req) : undefined
  const item = (await sessionDirectory(deps, owner)).get(id)
  if (!item || (item.seed.kind !== 'person' && item.seed.kind !== 'group')) throw new ApiError(404, 'Unknown conversation')
  const entry = { record: item.record, seed: item.seed }
  try {
    if (path.length === 5 && req.method === 'GET') {
      reply(res, listDeliveries, { items: deliveries.deliveryHistory(gate, entry, service) })
    } else if (path.length === 5 && req.method === 'POST') {
      const parsed = prepareDelivery.spec.body.safeParse(body)
      if (!parsed.success) throw new ApiError(400, 'Invalid delivery')
      const { text, requestId, ...review } = parsed.data
      const draft = await deliveries.deliveryDraft(
        deps.store, service, entry, text, requestId, entry.record.level ?? 'ask', 'reply', { ...review, now: ctx.nowMs },
      )
      reply(res, prepareDelivery, await deliveries.prepareDelivery(gate, draft, entry))
    } else if (path.length === 7 && path[5] && path[6] === 'decision' && req.method === 'POST') {
      const parsed = decideDelivery.spec.body.safeParse(body)
      if (!parsed.success) throw new ApiError(400, 'Invalid decision')
      const result = await deliveries.decideDelivery(gate, service, entry, path[5], parsed.data, deps.store, ctx.nowMs)
      reply(res, decideDelivery, result)
      // Observe the completed review only. A learning failure cannot change the delivery receipt.
      if (result.messageId && parsed.data.decision !== 'visible' && result.state !== 'draft') {
        const accepted = parsed.data.decision === 'approve'
        if (accepted ? ['approved','submitted','confirmed'].includes(result.state) : result.state === 'denied') {
          try { deps.store.context.services.readingModels?.quality.response(id, result.messageId, accepted) }
          catch { /* the next paired observation still has the independent reference */ }
        }
      }
    } else throw new ApiError(404, 'Unknown delivery operation')
  } catch (error) {
    if (error instanceof OutboundError) {
      respond(res, error.status, { error: error.message, code: error.code })
      return true
    }
    if (error instanceof ConnectorSetupError) throw new ApiError(error.status, error.message)
    throw error
  }
  return true
}
