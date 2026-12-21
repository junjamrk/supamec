import { reply } from '../contract.ts'
import { ApiError, readJson, type ApiRouteContext } from '../context.ts'
import { OutboundError } from '../../outbound/intents.ts'
import { decideAction, requestAction, scenarioHistory } from '../../extensions/scenario-actions.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { decideSessionAction, getSessionActions, getSessionSurface, proposeSessionAction } from './session-actions.contract.ts'

export async function handleSessionActions(ctx: ApiRouteContext, id: string): Promise<boolean> {
  const { deps, owner, req, res, path } = ctx
  if (!ctx.auth.isOwnerToken || deps.appMarket?.owner !== owner) throw new ApiError(403, 'Owner required')
  const post = req.method === 'POST'
  const data = post ? await readJson(req) : undefined
  const entry = (await sessionDirectory(deps, owner)).get(id)
  if (!entry || entry.seed.kind !== 'app') throw new ApiError(404, 'Application unavailable')
  const { seed, record } = entry
  const grant = deps.appMarket.activeGrants().find(item => item.installation === seed.key[0] && item.manifest.id === seed.packId)
  if (!grant) throw new ApiError(404, 'Application not installed')
  const { manifest, digest } = grant
  if (path[4] === 'surface' && path.length === 5 && req.method === 'GET') {
    if (manifest.trust !== 'sandboxed-ui' || manifest.ui.resource !== record.surface) throw new ApiError(404, 'No UI resource')
    reply(res, getSessionSurface, { ...manifest.ui, digest, actions: manifest.actions })
    return true
  }
  const gate = deps.outboundGate
  if (path[4] !== 'actions') throw new ApiError(404, 'Unknown resource')
  if (!gate) throw new ApiError(503, 'Outbound gate unavailable')
  try {
    if (path.length === 5 && req.method === 'GET') {
      reply(res, getSessionActions, { items: scenarioHistory(gate, record, grant) })
    } else if (path.length === 5 && post) {
      const parsed = proposeSessionAction.spec.body.safeParse(data)
      if (!parsed.success) throw new ApiError(400, 'Invalid action')
      reply(res, proposeSessionAction, requestAction(gate, record, grant, parsed.data))
    } else if (path.length === 7 && path[5] && path[6] === 'decision' && post) {
      const parsed = decideSessionAction.spec.body.safeParse(data)
      if (!parsed.success) throw new ApiError(400, 'Invalid action decision')
      const { decision, acknowledgedRedLines } = parsed.data
      reply(res, decideSessionAction, await decideAction(gate, record, grant, path[5], decision, acknowledgedRedLines))
    } else throw new ApiError(404, 'Unknown action route')
  } catch (error) {
    if (error instanceof OutboundError) throw new ApiError(error.status, error.message)
    throw error
  }
  return true
}
