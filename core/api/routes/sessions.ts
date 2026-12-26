import { chiefMessages } from '../../sessions/chief-messages.ts'
import { handleBrain } from './brain.ts'
import { ownerResults } from '../../reading/brief.ts'
import { missedReplySuggestion } from '../../sessions/missed-replies.ts'
import { handleSessionDeliveries } from './session-deliveries.ts'
import { deliveryView } from '../../sessions/delivery.ts'
import { unconfirmedNotices } from '../../sessions/unconfirmed-sends.ts'
import { replyContext } from '../../sessions/reply-context.ts'
import { applicationMessages } from '../../sessions/applications.ts'
import { handleSessionActions } from './session-actions.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, type ApiRouteContext } from '../context.ts'
import { openWith } from '../../sessions/open-matters.ts'
import { readingNotices } from '../../sessions/reading-notices.ts'
import { dispatchSession, getSession, listSessions, patchSession } from './sessions.contract.ts'
import { sessionDirectory } from '../../sessions/providers.ts'
import { hasHelperBinding } from '../../harness/helper-spec.ts'
import { dispatchTree } from '../../sessions/dispatch.ts'
import { SessionPreferences } from '../../sessions/state.ts'
import { sessionMessages } from '../../sessions/streams.ts'
import { ShadowAutonomyCalibrator } from '../../policy/shadow-calibration.ts'
import { respond } from '../context.ts'

export async function handleSessions(ctx: ApiRouteContext): Promise<boolean> {
  const { auth, owner, path, req, res, deps, url, nowMs } = ctx
  if (!auth.isOwnerToken) throw new ApiError(403, 'Owner token required')
  if (path.length === 3 && req.method === 'GET') {
    const query = listSessions.spec.query.safeParse(Object.fromEntries(url.searchParams))
    if (!query.success) throw new ApiError(400, 'Invalid session filter')
    const { scenario, attention, ...references } = query.data
    const directory = await sessionDirectory(deps, owner)
    const ids = Object.keys(references).length ? new Set(directory.attribute(references)) : undefined
    const sessions = directory.list().filter(row => (!scenario || row.scenario === scenario)
      && (!attention || row.attention === attention) && (!ids || ids.has(row.id)))
    reply(res, listSessions, { sessions })
    return true
  }
  const id = path[3]
  if (id && path[4] === 'knowledge') return handleBrain(ctx)
  if (id && path[4] === 'deliveries') return handleSessionDeliveries(ctx, id)
  if (id && (path[4] === 'surface' || path[4] === 'actions')) return handleSessionActions(ctx, id)
  if (id && req.method === 'POST' && path.length === 6 && path[4] === 'calibration' && path[5] === 'accept') {
    let rawBody: unknown
    try {
      rawBody = await readJson(req)
    } catch {
      throw new ApiError(400, 'Invalid JSON body')
    }
    const rawCalId =
      rawBody && typeof rawBody === 'object' && 'calibrationId' in rawBody && typeof rawBody.calibrationId === 'string'
        ? rawBody.calibrationId.trim()
        : ''
    const calibrationId = rawCalId.startsWith('shadow-promote/') ? rawCalId.slice('shadow-promote/'.length) : rawCalId
    if (!calibrationId) throw new ApiError(400, 'calibrationId is required')
    const entryBefore = (await sessionDirectory(deps, owner)).get(id)
    const accepted = new ShadowAutonomyCalibrator(deps.store.rawDb).acceptUpgradeSuggestion(owner, id, nowMs, {
      calibrationId,
      expectedCurrentLevel: entryBefore?.record.level ?? null,
    })
    if (!accepted) throw new ApiError(409, 'No valid open autonomy upgrade suggestion matching current session level')
    const recheck = await deps.outboundGate?.recheckAutoUndo(owner)
    const session = (await sessionDirectory(deps, owner)).get(id)?.record
    respond(res, 200, { calibration: accepted, ...(session ? { session } : {}), ...(recheck ? { recheck } : {}) })
    return true
  }
  if (id && req.method === 'POST' && path.length === 5 && path[4] === 'dispatch') {
    const parsed = dispatchSession.spec.body.safeParse(await readJson(req))
    if (!parsed.success) throw new ApiError(400, 'Invalid session dispatch')
    if (!deps.harness) throw new ApiError(503, 'Harness unavailable')
    const directory = await sessionDirectory(deps, owner)
    const entry = directory.get(id)
    if (!entry || entry.seed.kind !== 'worktree') throw new ApiError(404, 'Worktree unavailable')
    if (parsed.data.background && !parsed.data.assistantId) throw new ApiError(400, 'Choose a background assistant')
    const assistant = parsed.data.assistantId ?? entry.record.foregroundSpecId
    if (!assistant || !directory.hasAssistant(assistant)) throw new ApiError(400, 'Select an enabled assistant')
    if (parsed.data.background) {
      if (assistant === entry.record.foregroundSpecId) throw new ApiError(409, 'Assistant is now in the foreground')
      const spec = deps.harness.store.getAgentSpec(assistant)
      if (!spec || !hasHelperBinding(spec) || !deps.harness.canLaunchRuntime(spec.runtimeId)) {
        throw new ApiError(400, 'Select an assistant with a configured program and model')
      }
    }
    const result = await dispatchTree(deps.harness, entry.record, entry.seed, assistant, parsed.data)
    if (!result) throw new ApiError(409, 'No active foreground assistant on this worktree')
    reply(res, dispatchSession, result)
    return true
  }
  if (path.length !== 4 || !id) throw new ApiError(404, 'Unknown session route')
  const patch = req.method === 'PATCH' && patchSession.spec.body.safeParse(await readJson(req))
  if (patch && (!patch.success || !Object.keys(patch.data).length)) throw new ApiError(400, 'Invalid session patch')
  const directory = await sessionDirectory(deps, owner)
  const entry = directory.get(id)
  if (!entry) throw new ApiError(404, 'Session not found')
  const { record, seed } = entry
  if (req.method === 'GET') {
    const person = seed.kind === 'person' && deps.memoryRouter?.people.forSession(owner, seed)
    const received = person ? person.evidence.filter(event => event.direction === 'inbound').length : 0
    const messages = 'streams' in seed ? sessionMessages(deps.store, seed)
      : seed.kind === 'app' ? applicationMessages(deps.appMarket, owner, seed)
      : seed.kind === 'superagent' ? chiefMessages(deps.store.rawDb, record) : []
    const context = (seed.kind === 'person' || seed.kind === 'group') && deps.outboundGate
      ? replyContext(deps.store, deps.sourceService, { record, seed }) : undefined
    reply(res, getSession, {
      ...(person && { person: {
        displayName: person.displayName, aliases: person.aliases, title: person.title, organization: person.organization,
        ...openWith(deps.store, owner, id, person),
        received, sent: person.evidence.length - received, evidence: person.evidence.slice(0, 128),
      } }),
      session: record, related: directory.related(id),
      results: [...('streams' in seed ? unconfirmedNotices(deps.store, owner, seed, nowMs) : []), ...missedReplySuggestion(deps, record, nowMs), ...ownerResults(deps, owner, nowMs, { sessionId: id })],
      messages,
      ...('streams' in seed && { reading: readingNotices(deps.store, owner, id, nowMs) }),
      ...(context && {
        replyRevision: context.revision,
        delivery: context.card && deliveryView(context.card, deps.outboundGate),
      }),
      ...(seed.kind === 'worktree' && { cwd: seed.cwd }),
    })
    return true
  }
  if (!patch || !patch.success) throw new ApiError(405, 'Method not allowed')
  const { foregroundSpecId, pinned } = patch.data
  if (patch.data.aiLabel !== undefined && record.kind !== 'person' && record.kind !== 'group') {
    throw new ApiError(400, '请在个人或群会话中设置分身标记')
  }
  if (foregroundSpecId !== undefined && (record.kind !== 'worktree' ||
    (foregroundSpecId !== null && !directory.hasAssistant(foregroundSpecId)))) {
    throw new ApiError(400, 'Select an enabled assistant for a worktree')
  }
  if (patch.data.listed !== undefined && record.kind !== 'assistant') {
    throw new ApiError(400, 'Only an assistant can be added to or removed from the left side')
  }
  if (pinned === false && (record.kind === 'superagent' || record.kind === 'brain')) {
    throw new ApiError(400, 'This session is always pinned')
  }
  const preferences = new SessionPreferences(deps.store.rawDb)
  if (patch.data.muted === false && 'quickMuted' in seed && seed.quickMuted) {
    // Kept as the conversation's own mute for a moment, so that what arrived meanwhile is not answered automatically.
    preferences.apply(record, { muted: true }, nowMs)
    deps.store.funnel.liftMutes(owner, { streams: seed.streams, authors: seed.kind === 'person' ? seed.authors : [] }, nowMs)
  }
  preferences.apply(record, patch.data, nowMs)
  if (patch.data.level !== undefined) {
    new ShadowAutonomyCalibrator(deps.store.rawDb).invalidateOpenSuggestions(owner, id)
  }
  // The change is saved. Pending automatic sends it no longer allows turn into ask now, not at the next sweep.
  const recheck = await deps.outboundGate?.recheckAutoUndo(owner)
  const session =(await sessionDirectory(deps, owner)).get(id)?.record
  if (!session) throw new ApiError(404, 'Session no longer available')
  reply(res, patchSession, { session, ...(recheck && { recheck }) })
  return true
}
