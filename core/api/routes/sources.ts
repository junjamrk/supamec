import { ConnectorSetupError } from '../../connectors/manifest.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, respond, type ApiRouteContext } from '../context.ts'
import { disconnectSource, installSource, listSources } from './sources.contract.ts'

export async function handleSources({ req, res, path, auth, deps }: ApiRouteContext): Promise<boolean> {
  const service = deps.sourceService
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  if (!service) {
    respond(res, 503, { error: 'Source installation is unavailable on this host' })
    return true
  }
  try {
    if (path.length === 3 && req.method === 'GET') {
      reply(res, listSources, { items: service.list() })
    } else if (path.length === 5 && path[3] && req.method === 'POST' && path[4] === 'install') {
      reply(res, installSource, await service.install(path[3], await readJsonOptional(req) ?? {}))
    } else if (path.length === 5 && path[3] && req.method === 'POST' && path[4] === 'disconnect') {
      reply(res, disconnectSource, await service.disconnect(path[3]))
    } else {
      respond(res, 404, { error: 'Unknown source operation' })
    }
  } catch (error) {
    if (!(error instanceof ConnectorSetupError)) throw error
    respond(res, error.status, { error: error.message })
  }
  return true
}
