import { sessionApp } from '../../sessions/applications.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { ApiError, type ApiRouteContext } from '../context.ts'
import { reply } from '../contract.ts'
import { resolveDirectoryAppRuntime, tabSurface } from './apps.ts'
import { getSessionSurface } from './session-surface.contract.ts'

export async function handleSessionSurface(ctx: ApiRouteContext, id: string): Promise<boolean> {
  const { deps, owner, req, res, path, url } = ctx
  if (!ctx.auth.isOwnerToken) throw new ApiError(403, 'Owner required')
  if (path.length !== 5 || req.method !== 'GET') throw new ApiError(404, 'Unknown resource')
  const entry = (await sessionDirectory(deps, owner)).get(id)
  const runtime = resolveDirectoryAppRuntime(deps, owner)
  const app = entry?.seed.kind === 'app' ? sessionApp(runtime, entry.seed) : null
  if (!app) throw new ApiError(404, 'Application unavailable')
  let surface
  try {
    surface = tabSurface(runtime, app.appId, url.searchParams.get('tab') ?? undefined)
  } catch (err) {
    throw new ApiError(409, err instanceof Error ? err.message : String(err))
  }
  reply(res, getSessionSurface, surface)
  return true
}
