import { z } from 'zod'
import { LearningFeed, LearningFeedError } from '../../learning/feed.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, resolveEvolutionService, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import { confirmLearningProposal, getLearningFeed, undoLearningFeedItem } from './learning-feed.contract.ts'

const emptyBody = z.object({}).strict()

export async function handleLearningFeed(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, nowMs } = ctx
  if (path[2] !== 'learning' || path[3] !== 'feed') return false
  if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
    respond(res, 403, { error: 'Trusted owner token required', code: 'owner_token_required' })
    return true
  }

  const feed = new LearningFeed({
    store: deps.store, owner, learning: deps.learning, dreamEngine: deps.dreamEngine,
    evolution: resolveEvolutionService(deps, owner), policyGate: deps.outboundGate?.getPolicyGate() ?? deps.policyGate,
  })
  try {
    if (path.length === 4 && req.method === 'GET') {
      const query = getLearningFeed.spec.query.safeParse(Object.fromEntries(url.searchParams))
      if (!query.success) { respond(res, 400, { error: 'Invalid learning feed query' }); return true }
      reply(res, getLearningFeed, feed.list({ ...query.data, nowMs }))
      return true
    }
    if (path.length === 6 && (path[5] === 'undo' || path[5] === 'confirm') && req.method === 'POST') {
      const route = path[5] === 'confirm' ? confirmLearningProposal : undoLearningFeedItem
      const params = route.spec.params.safeParse({ id: path[4] })
      if (!params.success || !emptyBody.safeParse(await readJsonOptional(req)).success) {
        respond(res, 400, { error: 'Invalid learning feed decision' })
        return true
      }
      const { id } = params.data
      if (path[5] === 'confirm') feed.confirm(id, nowMs)
      else await feed.undo({ id, nowMs })
      reply(res, route, { ok: true, id })
      return true
    }
    respond(res, 405, { error: 'Method not allowed' })
  } catch (error) {
    if (!(error instanceof LearningFeedError)) throw error
    const status = { invalid_token: 400, not_found: 404, conflict: 409 }[error.code]
    respond(res, status, { error: 'Invalid, missing or changed learning activity', code: error.code })
  }
  return true
}
