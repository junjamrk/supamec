import { LearningGenerationError, type GenerationRecord } from '../../learning/generations.ts'
import type { LearningService } from '../../learning/service.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, respond, type ApiRouteContext } from '../context.ts'
import { getLearning, rollbackLearningGeneration } from './learning.contract.ts'

const generationView = (learning: LearningService, generation: GenerationRecord, nowMs: number) => {
  const { owner: _owner, ...rest } = generation
  return { ...rest, canRollback: learning.generations.canRollback(generation, nowMs) }
}

/** The learning ledger: owner token only, since it reflects the owner's own outcomes. */
export async function handleLearning(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, nowMs } = ctx
  if (!auth.isOwnerToken) {
    respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
    return true
  }
  const learning = deps.learning
  if (!learning) {
    respond(res, 503, { error: 'Learning is not running' })
    return true
  }
  if (path.length === 3 && req.method === 'GET') {
    const query = getLearning.spec.query.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) { respond(res, 400, { error: 'Invalid learning query' }); return true }
    const limit = query.data.limit ?? 50
    reply(res, getLearning, {
      tasks: learning.ledger.listTasks(owner, { limit }).map(({ owner: _o, input: _i, ...task }) => task),
      artifacts: learning.ledger.listArtifacts(owner, { limit }).map(({ owner: _o, gate: _g, ...artifact }) => artifact),
      generations: learning.generations.list(owner, { limit }).map(g => generationView(learning, g, nowMs)),
    })
    return true
  }
  if (path.length === 6 && path[3] === 'generations' && path[5] === 'rollback' && req.method === 'POST') {
    const body = rollbackLearningGeneration.spec.body.safeParse(await readJsonOptional(req) ?? {})
    if (!body.success) { respond(res, 400, { error: 'Invalid rollback request' }); return true }
    try {
      const { generation } = learning.rollback({
        owner, generationId: decodeURIComponent(path[4]!), reason: body.data.reason ?? 'owner_rollback', nowMs,
      })
      reply(res, rollbackLearningGeneration, { generation: generationView(learning, generation, nowMs) })
    } catch (error) {
      if (!(error instanceof LearningGenerationError)) throw error
      respond(res, error.code === 'unknown_generation' ? 404 : 409, { error: error.message, code: error.code })
    }
    return true
  }
  respond(res, 405, { error: 'Method not allowed' })
  return true
}
