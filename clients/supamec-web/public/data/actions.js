/**
 * Every write the UI makes, mapped to a Core route. The UI names an intent (`/desk/...`); this table
 * is the only place that knows which Core call carries it out. Intents with no Core equivalent are
 * absent: their controls are hidden, and calling one throws.
 *
 *   /desk/outbound/stop          POST /api/stop
 *   /desk/outbound/approve       POST /api/drafts → POST /api/intents/{key}/approve (outbound.js)
 *   /desk/chief/message          POST /api/chief/ask
 *   /desk/jobs/dispatch          POST /api/harness/runs → POST /api/harness/runs/{runId}/agents
 *   /desk/sessions               POST /api/harness/runs → POST /api/harness/runs/{runId}/agents
 *   /desk/sessions/{id}/turns    POST /api/harness/sessions/{id}/steer
 *   /desk/sessions/{id}/resume   POST /api/harness/sessions/{id}/resume
 *   /desk/sessions/{id}/stop     POST /api/harness/sessions/{id}/kill
 *   /desk/sessions/{id}/diff-comment  POST /api/harness/sessions/{id}/diff-notes
 *   /desk/permissions/{id}       POST /api/harness/approvals/{id}/resolve
 *   /desk/specs                  POST /api/harness/specs
 *   /desk/me/memory              GET|POST /api/memory, POST /api/memory/{id}/undo, POST /api/memory/pause, POST /api/memory/dream
 *   /desk/me/routines            POST /api/routines, PATCH /api/routines/{id}, POST /api/routines/{id}/run
 *   /desk/draft, /desk/editions/read, /desk/me/identity, /desk/runtimes/*   this browser only (local-state.js)
 */
import { localState } from './local-state.js'
import { sendReply } from './outbound.js'

const enc = encodeURIComponent

/** Core rejects an empty project; omit it so Core uses its default. */
const memoryRecord = ({ section, key, project, value }) => ({ section, key, ...(project ? { project } : {}), value })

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
    case 'add':
    case 'chat': {
      const text = String(body.text ?? body.input ?? '').trim()
      if (!text) throw new Error('empty')
      const res = await core.post('/api/memory', { section: 'memory', key: memoryKey(text), value: text.slice(0, 2000), reason: 'owner_web' })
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

async function routineAction(core, data, body) {
  if (body.action === 'create') {
    return core.post('/api/routines', {
      title: String(body.name), kind: body.triggerKind === 'event' ? 'event' : 'cron',
      ...(body.triggerKind !== 'event' && body.triggerLabel ? { scheduleExpr: body.triggerLabel } : {}),
      prompt: String(body.instruction ?? ''),
      ...(body.runtimeId && body.runtimeId !== 'core' ? { agentSpecId: body.runtimeId } : {}),
    })
  }
  const routine = data.me.routines.find(r => r.id === body.id)
  if (body.action === 'toggle') return core.patch(`/api/routines/${enc(body.id)}`, { action: routine?.enabled ? 'pause' : 'resume' })
  if (body.action === 'run') return core.post(`/api/routines/${enc(body.id)}/run`, {})
  throw new Error(`Unsupported routine action: ${body.action}`)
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

const ROUTES = [
  ['/desk/outbound/stop', (core, _d, b) => core.post('/api/stop', { stopped: Boolean(b.frozen), reason: 'supamec_web' })],
  ['/desk/outbound/approve', (core, d, b, ctx) => {
    const ep = d.episodes.find(e => e.id === b.episodeId)
    if (!ep) throw new Error('episode not found')
    return sendReply(core, ep, String(b.text ?? ''), ctx.confirmRedLines)
  }],
  ['/desk/draft', (_c, _d, b) => (localState.setDraft(b.episodeId, b.text), { ok: true })],
  ['/desk/editions/read', (_c, _d, b) => (localState.setRead(b.id, b.read), { ok: true })],
  ['/desk/me/identity', (_c, _d, b) => (localState.setProfile(b.reset ? null : b), { ok: true })],
  ['/desk/runtimes/reorder', (_c, _d, b) => (localState.setDockOrder(b.hostId, b.ids), { ok: true })],
  [/^\/desk\/runtimes\/([^/]+)\/toggle$/, (_c, _d, b, _ctx, [id]) => {
    if (typeof b.hidden !== 'boolean') throw new Error('Runtimes are managed by Core')
    localState.setHidden(decodeURIComponent(id), b.hidden)
    return { ok: true }
  }],
  ['/desk/chief/message', async (core, _d, b) => {
    const text = String(b.text ?? '').trim()
    localState.pushChief({ id: crypto.randomUUID(), own: true, at: Date.now(), text })
    const history = localState.read().chiefReplies.slice(-12, -1).map(m => ({ role: m.own ? 'user' : 'assistant', content: m.text.slice(0, 4000) }))
    try {
      const res = await core.post('/api/chief/ask', { question: text.slice(0, 4000), sessionId: localState.chiefSession(), requestId: crypto.randomUUID(), history })
      localState.pushChief({ id: crypto.randomUUID(), own: false, at: Date.now(), text: res.answer, ref: res.citations?.[0] })
      return { ok: true, reply: res.answer }
    } catch (error) {
      localState.pushChief({ id: crypto.randomUUID(), own: false, at: Date.now(), text: `⚠ ${error.message}` })
      throw error
    }
  }],
  ['/desk/jobs/dispatch', async (core, d, b) => {
    const ep = d.episodes.find(e => e.id === b.episodeId)
    if (!ep) throw new Error('episode not found')
    return startRun(core, { title: ep.title, goal: episodeGoal(ep), runtimeId: b.agent, originRef: ep.primaryId, originStream: ep.members[0]?.streams?.[0] })
  }],
  ['/desk/sessions', (core, _d, b) => startRun(core, {
    title: String(b.prompt).split('\n')[0].slice(0, 120), goal: String(b.prompt), runtimeId: b.runtimeId, specId: b.specId, cwd: b.cwd,
  }).then(({ session }) => ({ ok: true, session: { id: session?.sessionId } }))],
  [/^\/desk\/sessions\/([^/]+)\/turns$/, (core, _d, b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/steer`, { message: String(b.prompt) })],
  [/^\/desk\/sessions\/([^/]+)\/resume$/, (core, _d, _b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/resume`, {})],
  [/^\/desk\/sessions\/([^/]+)\/stop$/, (core, _d, _b, _ctx, [id]) => core.post(`/api/harness/sessions/${id}/kill`, { reason: 'owner_web' })],
  [/^\/desk\/sessions\/([^/]+)\/diff-comment$/, (core, d, b, _ctx, [id]) => {
    const session = d.runtime.sessions.find(s => s.id === decodeURIComponent(id))
    return core.post(`/api/harness/sessions/${id}/diff-notes`, diffNote(session, Number(b.line), String(b.text)))
  }],
  [/^\/desk\/permissions\/([^/]+)$/, (core, _d, b, _ctx, [id]) => core.post(`/api/harness/approvals/${id}/resolve`, {
    decision: b.decision === 'reject' ? 'deny' : b.decision === 'session' ? 'always_allow_rule' : 'approve_once',
    ...(b.note ? { reason: String(b.note).slice(0, 500) } : {}),
  })],
  ['/desk/specs', (core, _d, b) => core.post('/api/harness/specs', {
    name: String(b.name), role: String(b.summary || b.name).slice(0, 120), runtimeId: b.defaultRuntime,
    systemPrompt: String(b.instructions), description: b.summary || null, sandboxTier: b.sandbox === 'workspace_write' ? 'seatbelt_rw' : 'seatbelt_ro',
  })],
  ['/desk/me/memory', memoryAction],
  ['/desk/me/routines', routineAction],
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
