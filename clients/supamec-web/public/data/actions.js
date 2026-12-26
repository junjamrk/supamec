/**
 * Every write the UI makes, mapped to a Core route. The UI names an intent (`/desk/...`); this table
 * is the only place that knows which Core call carries it out. Intents with no Core equivalent are
 * absent: their controls are hidden, and calling one throws.
 *
 *   /desk/outbound/stop          POST /api/stop
 *   /desk/outbound/approve       GET /api/sessions/{id} → prepare and decide a session delivery (outbound.js)
 *   /desk/chief/message          POST /api/chief/ask
 *   /desk/jobs/dispatch          POST /api/harness/runs → POST /api/harness/runs/{runId}/agents
 *   /desk/sessions               POST /api/harness/runs → POST /api/harness/runs/{runId}/agents
 *   /desk/sessions/{id}/turns    POST /api/harness/sessions/{id}/steer
 *   /desk/sessions/{id}/resume   POST /api/harness/sessions/{id}/resume
 *   /desk/sessions/{id}/stop     POST /api/harness/sessions/{id}/kill
 *   /desk/sessions/{id}/diff-comment  POST /api/harness/sessions/{id}/diff-notes
 *   /desk/permissions/{id}       POST /api/harness/approvals/{id}/resolve
 *   /desk/me/memory              GET|POST /api/memory, POST /api/memory/{id}/undo, POST /api/memory/pause, POST /api/memory/dream
 *   /desk/routines               POST /api/routines, PATCH|DELETE /api/routines/{id}, POST /api/routines/{id}/run
 *   /desk/draft, /desk/me/identity, /desk/runtimes/*   this browser only (local-state.js)
 */
import { t } from '../i18n.js'
import { automationPayload, canManageAutomations } from '../automation-model.js'
import { askMain } from './chief.js'
import { localState } from './local-state.js'
import { sendReply } from './outbound.js'

const enc = encodeURIComponent

/** Core rejects an empty project; omit it so Core uses its default. */
const memoryRecord = ({ section, key, project, value, brain }) => ({ section, key, ...(project ? { project } : {}), value, ...(brain ? { brain } : {}) })

/** A Core memory key from free text: stable, short, readable. */
const memoryKey = text => `web.${text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 48) || 'note'}.${Date.now().toString(36)}`

async function startRun(core, { title, goal, runtimeId, specId, cwd, originRef, originStream }) {
  const { run } = await core.post('/api/harness/runs', {
    title: title.slice(0, 240), goal: goal.slice(0, 4000), ...(originRef ? { originRef } : {}), ...(originStream ? { originStream } : {}),
  })
  const spawned = await core.post(`/api/harness/runs/${enc(run.runId)}/agents`, {
    ...(specId ? { specId } : { runtimeId }), ...(cwd ? { cwd } : {}), prompt: goal.slice(0, 16000), autoStart: true,
    source: 'owner_ui', requestId: crypto.randomUUID(),
  })
  return { run, session: spawned.session }
}

async function dispatch(core, desk, body) {
  const ep = body.episodeId ? desk.episodes.find(e => e.id === body.episodeId) : null
  if (body.episodeId && !ep) throw Error('Task no longer available')
  const source = body.sourceSessionId && desk.workspace.sessions.find(s => s.id === body.sourceSessionId)
  if (body.sourceSessionId && (!source || (ep && ep.roomId !== source.id))) throw Error('Source no longer available')
  const stream = ep?.originStream ?? ep?.members[0]?.streams?.[0] ?? source?.streams?.[0]
  if (source && (!stream || !source.streams?.includes(stream))) throw Error('Source no longer available')
  const rt = desk.runtime.runtimes.find(r => r.id === body.runtimeId)
  if (!rt || rt.auth !== 'ok') throw Error('Assistant unavailable')
  const goal = String(body.prompt ?? '').trim()
  if (!goal) throw Error('Empty task')
  const { session } = await startRun(core, {
    title: ep?.title ?? goal.split('\n')[0].slice(0, 120), goal,
    runtimeId: rt.program, specId: rt.specId, cwd: body.cwd,
    originRef: ep?.primaryId ?? source?.id, originStream: stream,
  })
  return { ok: true, session: { id: session.sessionId } }
}

function episodeGoal(ep) {
  return [ep.title, '', ...ep.wiki.map(w => `- ${w.text}`), '', ep.customDraft ? `Draft:\n${ep.customDraft}` : ''].join('\n').trim()
}

async function memoryAction(core, data, body) {
  const sentence = id => data.me.memorySentences.find(s => s.id === id)
  switch (body.action) {
    case 'pause':
      return core.post('/api/memory/pause', { paused: Boolean(body.paused), reason: 'supamec_web' })
    case 'organize':
      return core.post('/api/memory/dream', { triggerKind: 'manual' })
    case 'identity':
      return core.post('/api/memory', { section: 'user', project: 'global', key: 'identity',
        value: String(body.text ?? '').trim().slice(0, 2000), reason: 'owner_web' })
    case 'add':
    case 'chat': {
      const text = String(body.text ?? body.input ?? '').trim()
      if (!text) throw new Error('empty')
      const res = await core.post('/api/memory', { section: 'memory', project: 'global', key: memoryKey(text), value: text.slice(0, 2000), brain: 'work', reason: 'owner_web' })
      return { ok: true, added: res.record ? { id: res.record.id } : null, queued: res.applied === false }
    }
    case 'edit': {
      const s = sentence(body.id)
      if (!s) throw new Error('not found')
      return core.post('/api/memory', { ...memoryRecord(s.record), value: String(body.text).trim().slice(0, 2000), reason: 'owner_web_edit' })
    }
    case 'delete': {
      const s = sentence(body.id)
      await core.post(`/api/memory/${enc(body.id)}/undo`, {})
      return { ok: true, removed: s ? { ...s.record } : null }
    }
    case 'restore':
      if (!body.item?.key) return { ok: true }
      return core.post('/api/memory', { ...memoryRecord(body.item), reason: 'owner_web_restore' })
    default:
      throw new Error(`Unsupported memory action: ${body.action}`)
  }
}

async function routineAction(core, data, { action, id, values }) {
  if (!canManageAutomations(data)) throw Error(t('auto_local_only'))
  const ws = data.workspace
  if (action === 'create') {
    const response = await core.post('/api/routines', automationPayload(ws, values))
    if (!response?.routine?.routineId || response.routine.plan?.origin !== 'owner') throw Error(t('auto_unconfirmed'))
    return response.routine
  }
  const routine = ws.automations?.find(row => row.routineId === id)
  if (!routine || !id || id === '.' || id === '..') throw Error(t('auto_unavailable'))
  const path = '/api/routines/' + enc(id)
  if (action === 'delete' && routine.plan?.origin === 'owner') {
    const result = await core.del(path)
    if (result?.deleted !== true) throw Error(t('auto_unconfirmed'))
    return
  }
  if (action === 'run' && routine.plan) {
    const response = await core.post(path + '/run', {}, undefined, crypto.randomUUID())
    const outcome = response?.result
    if (response?.routine?.routineId !== id || !Number.isFinite(response.triggered_at) ||
        !['completed', 'idle', 'waiting'].includes(outcome?.state) || typeof outcome.result !== 'string') {
      throw Error(t('auto_run_unconfirmed'))
    }
    if (outcome.state === 'waiting') {
      const { readingWait } = response.routine
      if (typeof readingWait !== 'string' || !readingWait) throw Error(t('auto_run_unconfirmed'))
      return { state: 'waiting', result: '', triggeredAt: response.triggered_at, readingWait }
    }
    return { ...outcome, triggeredAt: response.triggered_at }
  }
  let patch
  if (action === 'edit' && routine.plan) patch = automationPayload(ws, values, routine)
  else if (action === 'pause' || action === 'resume') patch = { state: action === 'pause' ? 'paused' : 'active' }
  else throw Error(t('auto_unavailable'))
  const response = await core.patch(path, patch)
  const saved = response?.routine
  if (saved?.routineId !== id || (patch.state ? saved.state !== patch.state : saved.plan?.origin !== patch.plan.origin)) {
    throw Error(t('auto_unconfirmed'))
  }
  return saved
}

/** The diff file a numbered line belongs to: the nearest file header above it. */
function diffNote(session, line, text) {
  const lines = session.turns.at(-1)?.diffLines ?? []
  let filePath = null
  for (const l of lines) {
    if (l.kind === 'hdr' && !l.text.startsWith('@@')) filePath = l.text
    if (l.newNo === line || l.oldNo === line) break
  }
  return { ...(filePath ? { filePath } : {}), startLine: line, endLine: line, body: text }
}

const browser = desk => localState(desk.meta.owner, desk.connection.mode)

const ROUTES = [
  ['/desk/outbound/stop', (core, _d, b) => core.post('/api/stop', { stopped: Boolean(b.frozen), reason: 'supamec_web' })],
  ['/desk/outbound/approve', (core, d, b, ctx) => sendReply(core, d, b, ctx.confirmRedLines)],
  ['/desk/draft', (_c, desk, { episodeId, draftVersion, text }) => {
    const ep = desk.episodes.find(item => item.id === episodeId)
    if (!draftVersion || ep?.draftVersion !== draftVersion || ep.members.some(m => m.owner !== desk.meta.owner)) {
      throw Error(t('session_draft_changed'))
    }
    browser(desk).setDraft(episodeId, draftVersion, text)
    return { ok: true }
  }],
  ['/desk/me/identity', (_c, desk, b) => (browser(desk).setProfile(b.reset ? null : b), { ok: true })],
  ['/desk/runtimes/collapse', (_c, desk, b) => (browser(desk).setDockCollapsed(b.collapsed), { ok: true })],
  ['/desk/runtimes/reorder', (_c, desk, b) => (browser(desk).setDockOrder(b.hostId, b.ids), { ok: true })],
  [/^\/desk\/runtimes\/([^/]+)\/toggle$/, (_c, desk, b, _ctx, [id]) => {
    if (typeof b.hidden !== 'boolean') throw new Error('Runtimes are managed by Core')
    browser(desk).setHidden(decodeURIComponent(id), b.hidden)
    return { ok: true }
  }],
  ['/desk/chief/message', askMain],
  ['/desk/jobs/dispatch', async (core, d, b) => {
    const ep = d.episodes.find(e => e.id === b.episodeId)
    if (!ep) throw new Error('episode not found')
    return dispatch(core, d, { ...b, runtimeId: b.agent, prompt: episodeGoal(ep) })
  }],
  ['/desk/sessions', dispatch],
  [/^\/desk\/sessions\/([^/]+)\/turns$/, (core, _d, b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/steer`, { message: String(b.prompt) })],
  [/^\/desk\/sessions\/([^/]+)\/resume$/, (core, _d, _b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/resume`, {})],
  [/^\/desk\/sessions\/([^/]+)\/stop$/, (core, _d, _b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/kill`, { reason: 'owner_web' })],
  [/^\/desk\/sessions\/([^/]+)\/diff-comment$/, (core, d, b, _ctx, [id]) => {
    const session = d.runtime.sessions.find(s => s.id === decodeURIComponent(id))
    return core.post(`/api/harness/sessions/${id}/diff-notes`, diffNote(session, Number(b.line), String(b.text)))
  }],
  [/^\/desk\/permissions\/([^/]+)$/, (core, _d, b, _ctx, [id]) => {
    const decisions = { once: 'approve_once', reject: 'deny', always_allow_rule: 'always_allow_rule' }
    if (typeof b.decision !== 'string' || !Object.hasOwn(decisions, b.decision)) throw Error('Unknown approval decision')
    return core.post(`/api/harness/approvals/${id}/resolve`, {
      decision: decisions[b.decision],
      ...(b.note ? { reason: String(b.note).slice(0, 500) } : {}),
    })
  }],
  ['/desk/me/memory', memoryAction],
  ['/desk/routines', routineAction],
]

/** Runs the intent at `path`. `data` is the current bootstrap view; `ctx` supplies owner prompts. */
export async function runDeskAction(core, data, path, body, ctx) {
  for (const [pattern, handler] of ROUTES) {
    if (typeof pattern === 'string' ? pattern === path : pattern.test(path)) {
      const match = typeof pattern === 'string' ? [] : pattern.exec(path).slice(1)
      return handler(core, data, body ?? {}, ctx, match)
    }
  }
  throw new Error(`Not available in this client: ${path}`)
}
