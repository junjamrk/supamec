import type { z } from 'zod'
import { ConnectionError } from '../../model/connection-types.ts'
import { providerPresets, localServices } from '../../model/provider-catalog.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import {
  addConnection, connectWithKey, assignConnection, connectionCatalog, inspectConnection, listConnections,
  removeConnection, replaceConnection, scanLocalServices, testConnection,
} from './connections.contract.ts'

function validate<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new ConnectionError('connection_invalid')
  return parsed.data
}

export async function handleConnections({ req, res, deps, auth, path, url, owner }: ApiRouteContext): Promise<boolean> {
  if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req,auth).untrusted) throw new ApiError(403, 'Owner token required')
  const manager = deps.store.context.services.connections
  if (!manager || manager.owner !== owner) throw new ApiError(503, 'Connection service unavailable')
  if (path.length > 5) throw new ApiError(404, 'Unknown resource')
  const id = path[4]
  try {
    if (req.method === 'GET' && !id) {
      reply(res, listConnections, manager.state())
    } else if (req.method === 'GET' && id === 'catalog') {
      reply(res, connectionCatalog, { presets: [...providerPresets] })
    } else if (req.method === 'POST' && id === 'local') {
      reply(res, scanLocalServices, { services: await localServices() })
    } else if (req.method === 'POST' && id === 'inspect') {
      reply(res, inspectConnection, await manager.inspect(validate(inspectConnection.spec.body, await readJson(req))))
    } else if (req.method === 'POST' && id === 'connect') {
      reply(res, connectWithKey, await manager.connect(validate(connectWithKey.spec.body, await readJson(req))))
    } else if (req.method === 'POST' && id === 'test') {
      await manager.test(validate(testConnection.spec.body, await readJson(req)))
      reply(res, testConnection, { ok: true })
    } else if (req.method === 'POST' && !id) {
      reply(res, addConnection, manager.save(validate(addConnection.spec.body, await readJson(req))))
    } else if (req.method === 'PUT' && id === 'uses') {
      manager.assign(validate(assignConnection.spec.body, await readJson(req)))
      reply(res, assignConnection, manager.state())
    } else if (req.method === 'PUT' && id) {
      validate(replaceConnection.spec.params, { id })
      const body = validate(replaceConnection.spec.body, await readJson(req))
      reply(res, replaceConnection, manager.save(body, { id, revision: body.revision, clearSecret: body.clearSecret }))
    } else if (req.method === 'DELETE' && id) {
      validate(removeConnection.spec.params, { id })
      const query = validate(removeConnection.spec.query, Object.fromEntries(url.searchParams))
      manager.remove(id, query.revision)
      reply(res, removeConnection, manager.state())
    } else throw new ApiError(405, 'Method not allowed')
  } catch (error) {
    if (error instanceof ApiError) throw error
    const known = error instanceof ConnectionError
    const code = known ? error.message : 'connection_failed'
    respond(res, known ? error.status : 503, { error: code, code })
  }
  return true
}
