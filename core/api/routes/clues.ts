import { reply } from '../contract.ts'
import { respond, type ApiRouteContext } from '../context.ts'
import { listClues } from './clues.contract.ts'

/** Clues are the owner's private cross-source index: owner token only. */
export async function handleClues(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  const engine = (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.engine
  if (!engine) {
    respond(res, 503, { error: 'Perception is not running' })
    return true
  }
  if (path.length === 3 && req.method === 'GET') {
    const query = listClues.spec.query.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) { respond(res, 400, { error: 'Invalid clue query' }); return true }
    reply(res, listClues, { clues: engine.clues.list(owner, { ...(query.data.limit ? { limit: query.data.limit } : {}), includeResolved: query.data.resolved === 'true' }) })
    return true
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
