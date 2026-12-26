import { reply } from '../contract.ts'
import { proposalKindSchema, proposalStatusSchema } from '../../knowledge/signals.ts'
import {
  ApiError,
  resolveEvolutionService,
  resolveRequestProvenance,
  respond,
  type ApiRouteContext,
} from '../context.ts'
import { listProposals } from './proposals.contract.ts'

export async function handleProposalsAndLearningsRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  if (resource !== 'proposals') return false
  const { req, res, path, url, deps, auth, owner } = ctx
  if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req, auth).untrusted) {
    respond(res, 403, { error: 'Trusted owner token required', code: 'owner_token_required' })
    return true
  }

  const evoService = resolveEvolutionService(deps, owner)
  const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
  if (!policyGate) {
    respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
    return true
  }
  if (path.length === 3 && req.method === 'GET') {
    const statusParam = url.searchParams.get('status') ?? undefined
    const kindParam = url.searchParams.get('kind') ?? undefined
    const scopeParam = url.searchParams.get('scopeKey') ?? url.searchParams.get('scope_key') ?? undefined
    const statusParsed = statusParam ? proposalStatusSchema.safeParse(statusParam) : null
    if (statusParsed && !statusParsed.success) throw new ApiError(400, 'Invalid proposal status filter')
    const kindParsed = kindParam ? proposalKindSchema.safeParse(kindParam) : null
    if (kindParsed && !kindParsed.success) throw new ApiError(400, 'Invalid proposal kind filter')
    const items = deps.store.ops.listLearningProposals(owner, { status: statusParam, kind: kindParam, scopeKey: scopeParam })
    const evolutionRules = evoService.listRules(owner)
    reply(res, listProposals, { items, evolutionRules })
    return true
  }
  respond(res, 404, { error: 'Not found' })
  return true
}
