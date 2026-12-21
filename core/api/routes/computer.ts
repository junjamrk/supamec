import { OutboundError } from '../../outbound/intents.ts'
import { ApiError, readJson, type ApiRouteContext } from '../context.ts'
import { reply } from '../contract.ts'
import { configureComputer, decideComputer, getComputer, proposeComputer } from './computer.contract.ts'

export async function handleComputer({ auth, owner, path, req, res, deps }: ApiRouteContext) {
  const service = deps.computer
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  if (!service || service.owner !== owner) throw new ApiError(503, 'Computer operations unavailable')
  try {
    if (path.length === 3 && req.method === 'GET') {
      reply(res, getComputer, service.status())
    } else if (path.length === 3 && req.method === 'PUT') {
      const input = configureComputer.spec.body.safeParse(await readJson(req))
      if (!input.success) throw new ApiError(400, 'Invalid access setting')
      reply(res, configureComputer, service.configure(input.data))
    } else if (path.length === 4 && path[3] === 'requests' && req.method === 'POST') {
      const input = proposeComputer.spec.body.safeParse(await readJson(req))
      if (!input.success) throw new ApiError(400, 'Invalid computer request')
      reply(res, proposeComputer, await service.request('owner', input.data))
    } else if (path.length === 4 && path[3] === 'decisions' && req.method === 'POST') {
      const input = decideComputer.spec.body.safeParse(await readJson(req))
      if (!input.success) throw new ApiError(400, 'Invalid computer decision')
      reply(res, decideComputer, await service.decide(input.data))
    } else throw new ApiError(404, 'Unknown computer route')
  } catch (err) {
    if (err instanceof ApiError) throw err
    if (err instanceof OutboundError) throw new ApiError(err.status, err.message)
    throw new ApiError(409, 'Application or window unavailable')
  }
  return true
}
