import { RemoteDeviceLimitError } from '../../remote/devices.ts'
import { remoteDeviceOf } from '../../remote/gateway.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, respond, type ApiRouteContext } from '../context.ts'
import { getRemoteAccess, pairRemoteDevice, revokeRemoteDevice, setRemoteAccess } from './remote.contract.ts'

/** Remote-access management: owner token on the owner listener only. A paired device can never manage devices. */
export async function handleRemote(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, deps, auth } = ctx
  if (!auth.isOwnerToken || remoteDeviceOf(req) !== null) {
    respond(res, 403, { error: 'Remote access is managed from this Mac only', code: 'owner_listener_required' })
    return true
  }
  const remote = deps.remoteAccess
  if (!remote) {
    respond(res, 503, { error: 'Remote access is not available' })
    return true
  }
  if (path.length === 3 && req.method === 'GET') {
    reply(res, getRemoteAccess, await remote.status())
    return true
  }
  if (path.length === 3 && req.method === 'PUT') {
    const body = setRemoteAccess.spec.body.safeParse(await readJsonOptional(req) ?? {})
    if (!body.success) { respond(res, 400, { error: 'Invalid remote access request' }); return true }
    reply(res, setRemoteAccess, await remote.setEnabled(body.data.enabled))
    return true
  }
  if (path.length === 4 && path[3] === 'devices' && req.method === 'POST') {
    const body = pairRemoteDevice.spec.body.safeParse(await readJsonOptional(req) ?? {})
    if (!body.success) { respond(res, 400, { error: 'Invalid pairing request' }); return true }
    try {
      reply(res, pairRemoteDevice, await remote.pair(body.data.name))
    } catch (error) {
      if (!(error instanceof RemoteDeviceLimitError)) throw error
      respond(res, 409, { error: error.message, code: 'device_limit' })
    }
    return true
  }
  if (path.length === 5 && path[3] === 'devices' && req.method === 'DELETE') {
    const device = remote.revoke(decodeURIComponent(path[4]!))
    if (!device) { respond(res, 404, { error: 'Unknown device', code: 'unknown_device' }); return true }
    reply(res, revokeRemoteDevice, { device })
    return true
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
