import { ConnectorSetupError } from '../../connectors/manifest.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, respond, type ApiRouteContext } from '../context.ts'
import { disconnectConnector, listConnectors, setupConnector } from './connectors.contract.ts'

/**
 * GET  /api/connectors                 marketplace listings with connection state
 * POST /api/connectors/:id/setup       one setup step (token form, login code, ...) or enable a non-interactive connector
 * POST /api/connectors/:id/disconnect  revoke live sources, delete stored secrets, disable a dedicated pack
 */
export async function handleConnectors({ req, res, path, auth, deps }: ApiRouteContext): Promise<boolean> {
  const service = deps.connectorSetup
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  if (!service) {
    respond(res, 503, { error: 'Connector setup is unavailable on this host' })
    return true
  }
  try {
    if (path.length === 3 && req.method === 'GET') {
      reply(res, listConnectors, { items: service.list() })
    } else if (path.length === 5 && path[3] && req.method === 'POST' && (path[4] === 'setup' || path[4] === 'disconnect')) {
      const setup = path[4] === 'setup'
      const change = setup ? await service.submit(path[3], await readJsonOptional(req) ?? {}) : await service.disconnect(path[3])
      if (change.restartRequired) respond(res, 202, change)
      else reply(res, setup ? setupConnector : disconnectConnector, change)
    } else {
      respond(res, 404, { error: 'Not found' })
    }
  } catch (error) {
    if (!(error instanceof ConnectorSetupError)) throw error
    respond(res, error.status, { error: error.message })
  }
  return true
}
