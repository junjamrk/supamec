import { reply } from '../contract.ts'
import { readJson, respond, type ApiRouteContext } from '../context.ts'
import { getClue, listClues, unlinkClueEvidence } from './clues.contract.ts'

/** Clues are the owner's private cross-source index: owner token only. */
export async function handleClues(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, nowMs } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  const engine = (deps.perceptionBridge ?? deps.store.context.services.perceptionBridge)?.engine
  if (!engine) {
    respond(res, 503, { error: 'Perception is not running' })
    return true
  }
  const clueId = path[3] ? decodeURIComponent(path[3]) : undefined
  if (!clueId && req.method === 'GET') {
    const query = listClues.spec.query.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) { respond(res, 400, { error: 'Invalid clue query' }); return true }
    reply(res, listClues, { clues: engine.clues.list(owner, { ...(query.data.limit ? { limit: query.data.limit } : {}), includeResolved: query.data.resolved === 'true' }) })
    return true
  }
  if (clueId && path.length === 4 && req.method === 'GET') {
    const clue = engine.clues.detail(owner, clueId)
    if (!clue) { respond(res, 404, { error: 'Clue not found' }); return true }
    reply(res, getClue, { clue })
    return true
  }
  if (clueId && path[4] === 'unlink' && path.length === 5 && req.method === 'POST') {
    const body = unlinkClueEvidence.spec.body.safeParse(await readJson(req))
    if (!body.success) { respond(res, 400, { error: 'Invalid unlink request' }); return true }
    const canonical = engine.resolver.clues.index.find(owner, clueId)
    engine.graph.unlinkNodes(owner, body.data.node, `sit:${canonical}`, nowMs)
    reply(res, unlinkClueEvidence, { clue: engine.clues.detail(owner, canonical) })
    return true
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
