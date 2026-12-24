import type { ApiRouteContext } from '../context.ts'
import { handleOutboundRoute, type OutboundAccess } from '../../outbound/http.ts'

/**
 * Route adapter exposing `/api/outbound/mode`, `/api/outbound/settings`,
 * `/api/outbound/breaker`, `/api/outbound/reviews`, and outbound intents
 * under `core/api/routes/outbound.ts`.
 */
export async function handleOutboundApiRoute(
  ctx: ApiRouteContext,
  access?: OutboundAccess,
): Promise<boolean> {
  if (!ctx.deps.outboundGate) return false
  const resolvedAccess: OutboundAccess | undefined = access ?? (
    ctx.deps.authToken
      ? { owner: ctx.owner, token: ctx.deps.authToken }
      : undefined
  )
  return handleOutboundRoute(ctx.req, ctx.res, ctx.path, ctx.deps.outboundGate, resolvedAccess, {
    onModeChanged: async (saved) => {
      await ctx.deps.sourceService?.setWriteEnabled(saved.liveWrites)
    },
  })
}

export { handleOutboundRoute, type OutboundAccess }
