import type { ServerResponse } from 'node:http'
import { reply, type RouteResponse } from '../contract.ts'
import { proposalActionRequest } from '../schemas.ts'
import type { DualBrainKB } from '../../knowledge/dual-brain.ts'
import { ProposalApplier } from '../../knowledge/dream.ts'
import { analyzeDraftEditDiff } from '../../knowledge/curator/style-learner.ts'
import { proposalKindSchema, proposalStatusSchema, type ProposalRecord } from '../../knowledge/signals.ts'
import { OutboundError } from '../../outbound/intents.ts'
import type { ReviewLearningRecord } from '../../storage/owner-memory.ts'
import {
  ApiError,
  readJson,
  readJsonOptional,
  resolveEvolutionService,
  respond,
  type ApiRouteContext,
  type SuperAgentApiDeps,
} from '../context.ts'
import {
  blacklistEvolutionRule, confirmProposal, createExplicitEvolutionRule, createProposal, decideLearning, dismissProposal,
  keepDreamProposal, listLearnings, listProposals, lockEvolutionRule, recordLearningSignal, rejectProposal,
  undoDreamProposal, undoEvolutionRule,
} from './proposals.contract.ts'

async function confirmAndApplyLearningProposal(
  deps: SuperAgentApiDeps,
  res: ServerResponse,
  owner: string,
  proposalId: string,
  nowMs: number,
): Promise<{ proposal: ProposalRecord; execution: { applied: boolean; detail?: string } | null } | null> {
  const proposal = deps.store.ops.getLearningProposal(proposalId)
  if (!proposal || proposal.owner !== owner) {
    respond(res, 404, { error: `Learning proposal not found: ${proposalId}` })
    return null
  }
  if (proposal.status !== 'open') {
    return { proposal, execution: { applied: false, detail: `already_${proposal.status}` } }
  }
  const activeDualBrain = deps.memoryRouter?.dualBrain ?? deps.dualBrain
  const applier = new ProposalApplier({
    store: deps.store,
    dualBrain: activeDualBrain ?? ({} as DualBrainKB),
    ...(deps.skillsDir ? { skillsDir: deps.skillsDir } : {}),
    ...(deps.skillLoader ? { skillLoader: deps.skillLoader } : {}),
  })
  try {
    const out = await applier.confirmAndApply({ owner, proposalId, nowMs })
    if (!out) {
      respond(res, 404, { error: `Learning proposal not found: ${proposalId}` })
      return null
    }
    return out
  } catch (err) {
    if (err instanceof OutboundError) {
      respond(res, err.status, { error: err.message, code: err.code })
      return null
    }
    throw err
  }
}

export async function handleProposalsAndLearningsRoutes(resource: string, ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, deps, auth, owner, now, nowMs } = ctx

  if (resource === 'proposals') {
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    const evoService = resolveEvolutionService(deps, owner)
    if (path.length === 5 && path[3] === 'evolution' && path[4] === 'explicit') {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const parsed = createExplicitEvolutionRule.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid explicit evolution rule payload')
      const d = parsed.data
      const rule = evoService.applyExplicitRule({
        owner,
        scopeKey: (d.scopeKey ?? d.scope_key)?.trim() || 'owner',
        sourceKind: d.sourceKind ?? d.source_kind ?? 'preference',
        ...(d.title ? { title: d.title } : {}),
        ruleText: (d.ruleText ?? d.rule_text)!,
        ...(d.lock !== undefined ? { lock: d.lock } : {}),
        ...(d.pattern ? { pattern: d.pattern } : {}),
        ...(d.action ? { action: d.action } : {}),
        ...(d.payload ? { payload: d.payload } : {}),
        nowMs,
      })
      reply(res, createExplicitEvolutionRule, { ok: true, rule })
      return true
    }
    if (path.length === 6 && path[3] === 'evolution' && path[4] && (path[5] === 'lock' || path[5] === 'blacklist' || path[5] === 'undo')) {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const ruleId = decodeURIComponent(path[4])
      const action = path[5]
      const body = blacklistEvolutionRule.spec.body.safeParse(await readJsonOptional(req))
      const reason = body.success ? body.data.reason?.trim() : undefined
      const rule = action === 'lock'
        ? evoService.lockRule(owner, ruleId, nowMs)
        : action === 'blacklist'
          ? evoService.blacklistRule(owner, ruleId, nowMs, reason)
          : evoService.undoRule(owner, ruleId, nowMs)
      if (!rule) { respond(res, 404, { error: `Evolution rule not found: ${ruleId}` }); return true }
      const route = action === 'lock' ? lockEvolutionRule : action === 'blacklist' ? blacklistEvolutionRule : undoEvolutionRule
      reply(res, route, { ok: true, rule })
      return true
    }
    const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
    if (path.length === 6 && path[3] === 'dream' && path[4] && (path[5] === 'keep' || path[5] === 'undo')) {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      const dreamId = path[4]
      if (path[5] === 'keep') {
        const run = deps.store.knowledgeJournal.getDreamRun(owner, dreamId)
        if (!run) { respond(res, 404, { error: `Dream run not found: ${dreamId}` }); return true }
        try {
          deps.store.packKv?.set(owner, 'kb', `dream_decision:${dreamId}`, {
            decision: 'keep',
            status: run.status,
            updatedAt: nowMs,
          }, nowMs)
        } catch {
          // dream decision persistence optional
        }
        reply(res, keepDreamProposal, { ok: true, dream_id: dreamId, decision: 'keep', status: run.status })
        return true
      }
      if (!deps.dreamEngine) {
        respond(res, 503, { error: 'DreamEngine is not configured on this host' })
        return true
      }
      const body = undoDreamProposal.spec.body.safeParse(await readJsonOptional(req))
      const reason = body.success && body.data.reason !== undefined ? body.data.reason.trim() : 'morning_note_undo'
      const revertRes = await deps.dreamEngine.revertDreamRun(owner, dreamId, { reason, nowMs })
      reply(res, undoDreamProposal, {
        ok: true,
        dream_id: revertRes.run.dreamId,
        decision: 'undo',
        status: revertRes.run.status,
        regression_sample_path: revertRes.regressionSamplePath,
        revert_commit_sha: revertRes.revertCommitSha,
      })
      return true
    }
    if (!policyGate) {
      respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
      return true
    }
    const listAllProposals = (opts: { status?: string; kind?: string; scopeKey?: string }) =>
      deps.store.ops.listLearningProposals(owner, opts)
    if (path.length === 3 && req.method === 'GET') {
      const statusParam = url.searchParams.get('status') ?? undefined
      const kindParam = url.searchParams.get('kind') ?? undefined
      const scopeParam = url.searchParams.get('scopeKey') ?? url.searchParams.get('scope_key') ?? undefined
      const statusParsed = statusParam ? proposalStatusSchema.safeParse(statusParam) : null
      if (statusParsed && !statusParsed.success) throw new ApiError(400, 'Invalid proposal status filter')
      const kindParsed = kindParam ? proposalKindSchema.safeParse(kindParam) : null
      if (kindParsed && !kindParsed.success) throw new ApiError(400, 'Invalid proposal kind filter')
      const items = listAllProposals({ status: statusParam, kind: kindParam, scopeKey: scopeParam })
      const evolutionRules = evoService.listRules(owner)
      reply(res, listProposals, { items, evolutionRules })
      return true
    }
    const applyAndConfirmProposal = (proposalId: string) =>
      confirmAndApplyLearningProposal(deps, res, owner, proposalId, nowMs)
    if (path.length === 3 && req.method === 'POST') {
      const raw = await readJson(req)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError(400, 'Invalid proposal payload')
      }
      const obj = raw as Record<string, unknown>
      if (typeof obj.proposalId === 'string' && typeof obj.action === 'string') {
        const parsedAction = proposalActionRequest.safeParse({ action: obj.action, ...(obj.reason !== undefined ? { reason: obj.reason } : {}) })
        if (!parsedAction.success) throw new ApiError(400, 'Invalid proposal action payload')
        if (parsedAction.data.action === 'confirm') {
          const out = await applyAndConfirmProposal(obj.proposalId)
          if (out) respond(res, 200, out satisfies RouteResponse<typeof createProposal>)
          return true
        }
        if (parsedAction.data.action === 'dismiss') {
          const dismissed = policyGate.dismissLearningProposal(owner, obj.proposalId, nowMs)
          respond(res, 200, { proposal: dismissed } satisfies RouteResponse<typeof createProposal>)
          return true
        }
        throw new ApiError(400, 'Unsupported proposal action')
      }
      const kindParsed = proposalKindSchema.safeParse(obj.kind)
      if (!kindParsed.success) throw new ApiError(400, 'Invalid proposal kind')
      const scopeKey = typeof obj.scopeKey === 'string' ? obj.scopeKey.trim() : typeof obj.scope_key === 'string' ? obj.scope_key.trim() : 'owner'
      const payloadObj = obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
        ? obj.payload as Record<string, unknown>
        : {}
      const proposalId = typeof obj.proposalId === 'string' && obj.proposalId.trim() ? obj.proposalId.trim() : `prop_${crypto.randomUUID()}`
      const created = deps.store.ops.insertLearningProposal({
        proposalId,
        owner,
        kind: kindParsed.data,
        scopeKey: scopeKey || 'owner',
        payload: payloadObj,
        createdAt: nowMs,
      })
      reply(res, createProposal, { proposal: created })
      return true
    }
    if (path.length === 5 && path[3] && path[4] && req.method === 'POST') {
      const proposalId = path[3]
      const action = path[4]
      if (action === 'confirm') {
        const out = await applyAndConfirmProposal(proposalId)
        if (out) reply(res, confirmProposal, out)
        return true
      }
      if (action === 'reject' || action === 'dismiss') {
        try {
          const dismissed = policyGate.dismissLearningProposal(owner, proposalId, nowMs)
          reply(res, action === 'reject' ? rejectProposal : dismissProposal, { proposal: dismissed })
        } catch (err) {
          if (err instanceof OutboundError) {
            respond(res, err.status, { error: err.message, code: err.code })
            return true
          }
          throw err
        }
        return true
      }
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  if (resource === 'learnings') {
    if (path.length === 3 && req.method === 'GET') {
      const rawStatus = url.searchParams.get('status') ?? 'pending'
      const status = ['pending', 'accepted', 'note_only', 'dismissed', 'all'].includes(rawStatus)
        ? rawStatus as ReviewLearningRecord['status'] | 'all'
        : 'pending'
      const items = deps.store.ownerMemory.listLearnings(owner, status)
      const signals = deps.policyGate
        ? deps.policyGate.listLearningSignals(owner, { limit: 100 })
        : deps.memoryRouter?.claims.queryLearningSignals({ owner, limit: 100 }) ?? []
      const proposalStatus = rawStatus === 'open' || rawStatus === 'accepted' || rawStatus === 'dismissed'
        ? rawStatus
        : rawStatus === 'pending'
          ? 'open'
          : undefined
      const proposals = deps.policyGate
        ? deps.policyGate.listLearningProposals(owner, proposalStatus ? { status: proposalStatus } : undefined)
        : []
      const evolutionRules = resolveEvolutionService(deps, owner).listRules(owner)
      reply(res, listLearnings, { items, signals, proposals, evolutionRules })
      return true
    }
    if (path.length === 3 && req.method === 'POST') {
      const parsed = recordLearningSignal.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid learning signal payload')
      const d = parsed.data
      const proposalId = d.proposal_id ?? d.proposalId
      if (proposalId && d.action) {
        if (!auth.isOwnerToken) {
          respond(res, 403, { error: 'Owner token required to confirm or dismiss proposals', code: 'owner_token_required' })
          return true
        }
        if (!deps.policyGate) {
          respond(res, 503, { error: 'UnifiedPolicyGate is not configured on this host' })
          return true
        }
        if (d.action === 'confirm') {
          const out = await confirmAndApplyLearningProposal(deps, res, owner, proposalId, nowMs)
          if (out) reply(res, recordLearningSignal, out)
          return true
        }
        const updated = deps.policyGate.dismissLearningProposal(owner, proposalId, nowMs)
        if (!updated) { respond(res, 404, { error: 'Learning proposal not found' }); return true }
        reply(res, recordLearningSignal, { proposal: updated })
        return true
      }
      if (!d.kind) {
        throw new ApiError(400, 'kind or (proposalId + action) is required')
      }
      const scopeKey = d.scope_key ?? d.scopeKey ?? 'owner'
      const evo = resolveEvolutionService(deps, owner)
      if (d.kind === 'draft_edited') {
        const p = (d.payload ?? {}) as Record<string, unknown>
        const orig = String(p.originalText ?? p.originalBody ?? '')
        const edited = String(p.editedText ?? p.editedBody ?? '')
        if (orig && edited && orig !== edited) {
          evo.enqueueDraftEdited({
            owner,
            idempotencyKey: String(p.idempotencyKey ?? `api_${nowMs}`),
            scopeKey,
            originalText: orig,
            editedText: edited,
            diff: analyzeDraftEditDiff(orig, edited),
            publicSafeRules: [],
            citedSources: [],
            at: nowMs,
          })
        }
      }
      if (deps.policyGate) {
        const result = deps.policyGate.recordLearningSignal({
          owner,
          kind: d.kind,
          scopeKey,
          brain: d.brain,
          sensitivity: d.sensitivity,
          payload: d.payload,
          nowMs,
        })
        reply(res, recordLearningSignal, result)
        return true
      }
      if (deps.memoryRouter) {
        const signal = deps.memoryRouter.claims.recordLearningSignal({
          owner,
          kind: d.kind,
          scopeKey,
          brain: d.brain,
          sensitivity: d.sensitivity,
          payload: d.payload,
          createdAt: now.toISOString(),
        })
        reply(res, recordLearningSignal, { signal, createdProposals: [] })
        return true
      }
      respond(res, 503, { error: 'PolicyGate / MemoryRouter is not configured on this host' })
      return true
    }
    if (path.length === 5 && path[4] === 'decide' && path[3]) {
      if (req.method !== 'POST') { respond(res, 405, { error: 'Method not allowed' }); return true }
      if (!auth.isOwnerToken) {
        respond(res, 403, { error: 'Owner token required to decide learnings', code: 'owner_token_required' })
        return true
      }
      const parsed = decideLearning.spec.body.safeParse(await readJson(req))
      if (!parsed.success) throw new ApiError(400, 'Invalid learning decision')
      const result = deps.store.ownerMemory.decideLearning(owner, path[3], parsed.data.decision, nowMs)
      if (!result) { respond(res, 404, { error: 'Pending learning not found' }); return true }
      reply(res, decideLearning, result)
      return true
    }
    respond(res, 404, { error: 'Not found' })
    return true
  }

  return false
}
