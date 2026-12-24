import { handleSkills } from './routes/skills.ts'
import { handleBrain } from './routes/brain.ts'
import { handleComputer } from './routes/computer.ts'
import { listAutomationResults } from './routes/sessions.contract.ts'
import { nextBriefingAt } from '../proactivity/automation-catalog.ts'
import { ownerResults } from '../reading/brief.ts'
import { normalizeMecHeaders } from '../bootstrap/legacy-compat.ts'
import { StaleDiffError } from '../harness/diff-service.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { unifiedPolicyDialSetRequest } from './schemas.ts'
import { cancelIntent, getAutonomy, patchPolicyDial, putAutonomy, rejectIntent } from './agent-routes.contract.ts'
import { autonomyActions, autonomyAudiences, autonomyActionSchema, suggestRaise, type AutonomyAction, type AutonomyLevel } from '../policy/autonomy.ts'
import { autonomyCellKey, autonomyHistory } from '../policy/autonomy-history.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { UnifiedPolicyGate } from '../policy/gate.ts'
import { reply } from './contract.ts'
import { HarnessPolicyError } from '../harness/engine.ts'
import { handleOutboundRoute } from '../outbound/http.ts'
import { OutboundError } from '../outbound/intents.ts'
import type { PersonalAccess } from './routes/personal.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import {
  ApiError,
  OWNED_RESOURCES,
  authenticateRequest,
  authenticated,
  extractRequestToken,
  harnessErrorStatus,
  readJson,
  readJsonOptional,
  respond,
  type ApiRouteContext,
  type SuperAgentApiDeps,
} from './context.ts'
import { handleChiefAndOpsRoutes } from './routes/chief-and-ops.ts'
import { handleAppEvents, handleApps } from './routes/apps.ts'
import { handleSources } from './routes/sources.ts'
import { handleSessions } from './routes/sessions.ts'
import { handleCanvas } from './routes/canvas.ts'
import { handleClues } from './routes/clues.ts'
import { handleLearningFeed } from './routes/learning-feed.ts'
import { handleLearning } from './routes/learning.ts'
import { handlePreferences } from './routes/preferences.ts'
import { handleRemote } from './routes/remote.ts'
import { handleSetup } from './routes/setup.ts'
import { handleDeskRoutes, handleWebhookRoute } from './routes/desk.ts'
import { handleHarnessRoutes } from './routes/harness.ts'
import { handleMemoryRoutes } from './routes/memory.ts'

export type { SuperAgentApiDeps } from './context.ts'

export async function handleSuperAgentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: readonly string[],
  url: URL,
  access: PersonalAccess | undefined,
  deps: SuperAgentApiDeps,
): Promise<boolean> {
  normalizeMecHeaders(req.headers)
  if (path[1] !== 'api') return false
  if (path[2] === 'app-events') return handleAppEvents(req, res, path, access?.owner ?? deps.owner, deps)
  if (
    deps.outboundGate
    && path[2] === 'intents'
    && path.length === 5
    && (path[4] === 'reject' || path[4] === 'cancel')
  ) {
    const auth = authenticateRequest(req, res, access, deps)
    if (!auth) return true
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    if (req.method !== 'POST') {
      respond(res, 405, { error: 'Method not allowed' })
      return true
    }
    const intentKey = path[3]
    if (!intentKey || intentKey.length > 256) {
      respond(res, 404, { error: 'Not found' })
      return true
    }
    try {
      const route = path[4] === 'cancel' ? cancelIntent : rejectIntent
      const body = route.spec.body.safeParse(await readJsonOptional(req))
      const defaultReason = path[4] === 'cancel' ? 'cancelled_by_owner' : 'rejected_explicit'
      const reason = (body.success ? body.data.reason?.trim() : undefined) || defaultReason
      const intent = deps.outboundGate.rejectDraft(auth.owner, intentKey, reason)
      reply(res, route, { intent, state: intent.state })
    } catch (error) {
      if (error instanceof OutboundError) {
        respond(res, error.status, { error: error.message, code: error.code })
        return true
      }
      if (error instanceof StaleDiffError) { respond(res, 409, {error:error.message}); return true }
    if (error instanceof ApiError) {
        respond(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
    return true
  }
  if (path[2] === 'policy' && path[3] === 'autonomy' && path.length === 4 && (req.method === 'GET' || req.method === 'PUT')) {
    const auth = authenticateRequest(req, res, access, deps)
    if (!auth) return true
    const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
    if (!policyGate) {
      respond(res, 409, { error: 'Policy store unavailable', code: 'invalid_state' })
      return true
    }
    const actions = activeActions(deps)
    if (req.method === 'GET') {
      reply(res, getAutonomy, autonomyState(policyGate, auth.owner, actions, deps.outboundGate))
      return true
    }
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    const body = putAutonomy.spec.body.safeParse(await readJson(req))
    if (!body.success) {
      respond(res, 400, { error: 'Invalid autonomy cell' })
      return true
    }
    const action = autonomyActionSchema.safeParse(body.data.action)
    if (!action.success || !actions.has(action.data)) {
      respond(res, 400, { error: 'Unknown autonomy action' })
      return true
    }
    policyGate.setAutonomy(auth.owner, action.data, body.data.audience, body.data.level)
    // Sessions that follow the default hold the pending automatic sends the new cell no longer allows, now.
    const recheck = await deps.outboundGate?.recheckAutoUndo(auth.owner)
    reply(res, putAutonomy, { ...autonomyState(policyGate, auth.owner, actions, deps.outboundGate), ...(recheck && { recheck }) })
    return true
  }
  if (
    path[2] === 'policy'
    && path[3] === 'dials'
    && path.length === 4
    && req.method === 'PATCH'
  ) {
    const auth = authenticateRequest(req, res, access, deps)
    if (!auth) return true
    if (!auth.isOwnerToken) {
      respond(res, 403, { error: 'Owner token required', code: 'owner_token_required' })
      return true
    }
    const policyGate = deps.outboundGate?.getPolicyGate() ?? deps.policyGate
    if (!policyGate) {
      respond(res, 409, { error: 'UnifiedPolicyGate requires migration 035-policy-and-channels', code: 'invalid_state' })
      return true
    }
    try {
      const patch = patchPolicyDial.spec.body.safeParse(await readJson(req))
      if (!patch.success) {
        const invalid = patch.error.issues.map(issue => issue.path[0])
        throw new ApiError(400, invalid.includes('field') ? 'Missing policy dial field'
          : invalid.includes('value') ? 'Invalid policy dial value' : 'Invalid policy dial patch payload')
      }
      const { field, value } = patch.data
      const scopeKey = (patch.data.scopeKey ?? patch.data.scope_key)?.trim() || 'owner'
      if (value === null) {
        const deleted = policyGate.resetDial(auth.owner, scopeKey, field)
        const recheck = await deps.outboundGate?.recheckAutoUndo(auth.owner)
        reply(res, patchPolicyDial, {
          reset: true,
          deleted,
          ...(recheck && { recheck }),
          resolved: policyGate.resolveDials(auth.owner, [scopeKey]),
          dials: policyGate.listDials(auth.owner, scopeKey),
        })
        return true
      }
      const parsed = unifiedPolicyDialSetRequest.safeParse({ scopeKey, field, value })
      if (!parsed.success) {
        throw new ApiError(400, 'Invalid policy dial value')
      }
      const dial = policyGate.setDial(auth.owner, scopeKey, parsed.data.field, parsed.data.value, deps.clock.now().getTime())
      // Dials include the eagerness bar and initiative; the pending automatic sends they no longer allow are held now.
      const recheck = await deps.outboundGate?.recheckAutoUndo(auth.owner)
      reply(res, patchPolicyDial, {
        dial,
        ...(recheck && { recheck }),
        resolved: policyGate.resolveDials(auth.owner, [scopeKey]),
        dials: policyGate.listDials(auth.owner, scopeKey),
      })
    } catch (error) {
      if (error instanceof OutboundError) {
        respond(res, error.status, { error: error.message, code: error.code })
        return true
      }
      if (error instanceof StaleDiffError) { respond(res, 409, {error:error.message}); return true }
    if (error instanceof ApiError) {
        respond(res, error.status, { error: error.message })
        return true
      }
      throw error
    }
    return true
  }
  if (
    deps.outboundGate
    && (
      path[2] === 'drafts'
      || path[2] === 'intents'
      || path[2] === 'stop'
      || path[2] === 'outbound'
      || (path[2] === 'policy' && path[3] === 'dials')
    )
  ) {
    const outboundOwner = access?.owner ?? deps.owner
    const outboundToken = deps.authToken ?? access?.token
    const requestTok = extractRequestToken(req)
    if (outboundToken && requestTok && authenticated(requestTok, outboundToken) && req.headers['x-mec-token'] === undefined) {
      req.headers['x-mec-token'] = outboundToken
    }
    return handleOutboundRoute(
      req,
      res,
      path,
      deps.outboundGate,
      outboundOwner && outboundToken ? { owner: outboundOwner, token: outboundToken } : undefined,
      {
        onModeChanged: async (saved) => {
          await deps.sourceService?.setWriteEnabled(saved.liveWrites)
        },
      },
    )
  }

  const resource = path[2]
  if (!resource || !OWNED_RESOURCES.has(resource)) return false

  // Webhooks authenticate via pack HMAC signature rather than owner bearer token.
  if (resource === 'webhooks') {
    return handleWebhookRoute(req, res, path, deps)
  }

  const auth = authenticateRequest(req, res, access, deps)
  if (!auth) return true

  const owner = auth.owner
  const now = deps.clock.now()
  const nowMs = now.getTime()
  const ctx: ApiRouteContext = { req, res, path, url, deps, auth, owner, now, nowMs }

  try {
    if (resource === 'apps') return await handleApps(ctx)
    if (resource === 'sources') return await handleSources(ctx)
    if (resource === 'routines' && path[3] === 'results' && path.length === 4 && req.method === 'GET') {
      if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
      reply(res, listAutomationResults, {
        items: ownerResults(deps, owner, nowMs),
        nextBriefingAt: nextBriefingAt(deps.routineScheduler, owner, nowMs),
      })
      return true
    }
    if (resource === 'computer') return await handleComputer(ctx)
    if (resource === 'brain') return await handleBrain(ctx)
    if (resource === 'skills') return await handleSkills(ctx)
    if (resource === 'sessions') return await handleSessions(ctx)
    if (resource === 'canvas') return await handleCanvas(ctx)
    if (resource === 'clues') return await handleClues(ctx)
    if (resource === 'learning' && path[3] === 'feed') return await handleLearningFeed(ctx)
    if (resource === 'learning') return await handleLearning(ctx)
    if (resource === 'preferences') return await handlePreferences(ctx)
    if (resource === 'remote') return await handleRemote(ctx)
    if (resource === 'setup') return await handleSetup(ctx)
    if (await handleDeskRoutes(resource, ctx)) return true
    if (await handleMemoryRoutes(resource, ctx)) return true
    if (await handleHarnessRoutes(resource, ctx)) return true
    if (await handleChiefAndOpsRoutes(resource, ctx)) return true

    respond(res, 404, { error: 'Not found' })
    return true
  } catch (error) {
    if (error instanceof StaleDiffError) { respond(res, 409, {error:error.message}); return true }
    if (error instanceof ApiError) {
      respond(res, error.status, { error: error.message })
      return true
    }
    if (error instanceof HarnessPolicyError) {
      respond(res, harnessErrorStatus(error), {
        error: error.message,
        code: error.code,
        invariant: error.invariant,
        ...(error.loophole ? { loophole: error.loophole } : {}),
      })
      return true
    }
    if (error instanceof RuntimeSandboxError) {
      const status = error.code === 'missing_dependency' || error.code === 'sandbox_unavailable' ? 503 : 403
      respond(res, status, {
        error: error.message,
        code: error.code,
        runtimeId: error.runtimeId,
        ...(error.tier ? { tier: error.tier } : {}),
      })
      return true
    }
    throw error
  }
}

const AUTONOMY_HISTORY_LIMIT = 500

function activeActions(deps: SuperAgentApiDeps) {
  const actions = new Map<AutonomyAction, AutonomyLevel | undefined>(autonomyActions.map(id => [id, undefined]))
  const registry = deps.store.context.packRegistry
  for (const pack of registry.list()) {
    const manifest = registry.manifest(pack.id)
    if (!manifest) continue
    for (const action of manifest.actions) {
      actions.set(autonomyActionSchema.parse('scenario.' + manifest.id + '.' + action.id), action.defaultLevel)
    }
  }
  return actions
}

function autonomyState(
  policyGate: Pick<UnifiedPolicyGate, 'resolveAutonomy' | 'sessionDefault'>, owner: string,
  actions: Map<AutonomyAction, AutonomyLevel | undefined>, outbound?: Pick<OutboundGate, 'listIntents'>,
) {
  const recent = outbound?.listIntents(owner, { order: 'desc', limit: AUTONOMY_HISTORY_LIMIT }).reverse() ?? []
  const history = autonomyHistory(recent)
  return {
    sessionDefaults: {
      level: policyGate.sessionDefault(owner),
      person: policyGate.resolveAutonomy(owner, 'reply_1to1', 'known_1to1', { sessionLevel: null }).level,
      group: policyGate.resolveAutonomy(owner, 'group_post', 'group', { sessionLevel: null }).level,
    },
    cells: [...actions].flatMap(([action, defaultLevel]) => autonomyAudiences.map(audience => {
      const resolved = policyGate.resolveAutonomy(owner, action, audience, { defaultLevel })
      const suggested = resolved.cappedBy.length > 0 ? null : suggestRaise(history.get(autonomyCellKey(action, audience)) ?? [], resolved.level)
      const source = resolved.source === 'owner' ? 'owner' as const : 'factory' as const
      return { action, audience, ...resolved, source, suggested }
    })),
  }
}
