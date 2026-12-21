import { hostTimeZone } from '../../clock.ts'
import { isLoopbackUrl } from '../../model/router/discovery.ts'
import { reply } from '../contract.ts'
import { respond, type ApiRouteContext } from '../context.ts'
import { getSetup } from './setup.contract.ts'

/** Read-only onboarding summary. All credential writes go through the connection service. */
export async function handleSetup(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, deps, auth } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  if (path.length !== 3 || req.method !== 'GET') {
    respond(res, 405, { error: 'Method not allowed' })
    return true
  }
  const primary = deps.modelRouters?.chief ?? deps.modelRouter
  const services = deps.store.context.services
  const state = services.connections?.state()
  const providers = (primary?.getProviderStatuses() ?? []).map(p => {
    const keyStored = state?.providers.find(item => item.id === p.id)?.keyStored ?? false
    return { id: p.id, local: isLoopbackUrl(p.baseUrl), keyStored, envKey: !keyStored && p.hasAuth }
  })
  const active = state?.thinking
  const program = active?.kind === 'program' && services.programs?.list().find(p => p.id === active.id)
  const provider = active?.kind === 'provider' && providers.find(p => p.id === active.id)
  const ready = !!((program && ['ready', 'unknown'].includes(program.state)) ||
    (provider && active?.model && (provider.local || provider.keyStored || provider.envKey)))
  const connectors = deps.sourceService?.list() ?? []
  reply(res, getSetup, {
    models: { ready, activeProvider: active?.id ?? '', model: active?.model ?? '', providers },
    connectors: { connected: connectors.filter(c => c.phase === 'connected').length, available: connectors.length },
    timeZone: hostTimeZone(),
  })
  return true
}
