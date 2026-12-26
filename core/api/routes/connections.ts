import { installFailure } from '../../runtime/programs/install.ts'
import { z } from 'zod'
import { ConnectionError, providerId } from '../../model/connection-types.ts'
import { providerPresets, localServices } from '../../model/provider-catalog.ts'
import { BUILTIN_MODEL_PRICING } from '../../model/router/pricing.ts'
import { validateProxyUrl, validateRegistryUrl } from '../../runtime/programs/install.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import {
  addConnection, connectWithKey, assignConnection, connectionCatalog, inspectConnection, listConnections,
  removeConnection, replaceConnection, scanLocalServices, testConnection,
} from './connections.contract.ts'

const subscriptionOptInBody = z.object({
  programId: providerId,
  enabled: z.boolean(),
  acknowledged: z.boolean().optional(),
}).strict()

const safeProxyField = z.string().refine(v => Boolean(validateProxyUrl(v)), 'Expected http/https proxy URL')
const safeRegistryField = z.string().refine(v => Boolean(validateRegistryUrl(v)), 'Expected https or loopback npm registry URL')

const networkConfigBody = z.object({
  proxyUrl: safeProxyField.nullable().optional(),
  npmRegistry: safeRegistryField.nullable().optional(),
}).strict()

// Installs strictly by verified catalog ID (never accepting arbitrary archive URLs from callers).
const registryInstallBody = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  registry: safeRegistryField.optional(),
  proxyUrl: safeProxyField.optional(),
}).strict()

function validate<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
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
    } else if (req.method === 'GET' && id === 'routing') {
      respond(res, 200, { ...manager.routingSummary(), pricing: BUILTIN_MODEL_PRICING })
    } else if (req.method === 'PUT' && id === 'subscriptions') {
      const body = validate(subscriptionOptInBody, await readJson(req))
      respond(res, 200, manager.setSubscriptionOptIn(body.programId, body.enabled, body.acknowledged))
    } else if (req.method === 'PUT' && id === 'network') {
      const body = validate(networkConfigBody, await readJson(req))
      respond(res, 200, { network: manager.setNetworkConfig(body) })
    } else if (req.method === 'GET' && id === 'registry') {
      const programs = deps.store.context.services.programs
      if (!programs) throw new ApiError(503, 'Program discovery unavailable')
      const net = manager.routingSummary().network
      respond(res, 200, await programs.fetchRegistryCatalog({ proxyUrl: net.proxyUrl ?? undefined }))
    } else if (req.method === 'POST' && id === 'registry') {
      const programs = deps.store.context.services.programs
      if (!programs) throw new ApiError(503, 'Program discovery unavailable')
      const body = validate(registryInstallBody, await readJson(req))
      const net = manager.routingSummary().network
      const proxyUrl = body.proxyUrl ?? net.proxyUrl ?? undefined
      const catalog = await programs.fetchRegistryCatalog({ proxyUrl })
      const verifiedAgent = catalog.agents.find(a => a.id === body.id)
      if (!verifiedAgent) throw new ConnectionError('program_unavailable', 404)
      const statuses = await programs.installRegistryAgent(verifiedAgent, {
        registry: body.registry ?? net.npmRegistry ?? undefined,
        proxyUrl,
      })
      respond(res, 200, { programs: statuses })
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
      const body = validate(assignConnection.spec.body, await readJson(req))
      await manager.prepareProgram(body)
      manager.assign(body)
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
    const code = known ? error.message : req.method === 'POST' && id === 'registry' ? installFailure(error) : 'connection_failed'
    respond(res, known ? error.status : 503, { error: code, code })
  }
  return true
}
