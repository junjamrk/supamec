import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { until } from './demo-driver.mjs'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'
import { buildDeskSnapshot, rankPending, approvalLocation } from '../../clients/supamec-web/public/data/desk-model.js'
import { indexSessions, sessionRows } from '../../clients/supamec-web/public/data/session-model.js'
import { conversationPage } from '../../clients/supamec-web/public/conversation-ui.js'
import { createWorkspace } from '../../clients/supamec-web/public/workspace-ui.js'
import { chiefSetupId } from '../../clients/supamec-web/public/session-view.js'
import { t, themeText, setLanguageMode } from '../../clients/supamec-web/public/i18n.js'
import { PICTURES } from '../../clients/supamec-web/public/data/pictures.js'
import { outboundRequest } from '../../clients/supamec-web/public/data/outbound.js'

const source = readFileSync(new URL('../../clients/supamec-web/public/app.js', import.meta.url), 'utf8')
const handlers = source.slice(0, source.lastIndexOf('\nawait refresh()')).replace(/^import .+$/gm, '')
const noop = () => {}
const empty = () => ''

function task(id) {
  const target = 'ref:fixture/test/conversation/' + id
  return {
    id, primaryId: id, memberIds: [id], roomId: 'work:person:' + id, originStream: target, status: 'pending', targetLabel: id, person: id, title: id, customDraft: 'old ' + id,
    draftParts: [{ text: 'cited ' + id }], subBadges: [], wiki: [], timeline: [], contextRev: 1,
    members: [{ id, entityKey: target, streams: [target], sourceNames: {}, history: [], evidence: [], owner: 'local', state: 'pending_me', actionVersion: 'v1' }],
  }
}

function session(ep) {
  return {
    id: ep.roomId, owner: 'local', kind: 'person', title: ep.person, name: ep.person, updatedAt: 1,
    level: 'ask', canDeliver: true, sourceId: 'fixture', streams: [ep.originStream],
    episodeId: ep.id, episodeIds: [...ep.memberIds], draft: { text: ep.customDraft },
  }
}

const revision = 'a'.repeat(64)
const confirmed = { state: 'confirmed', evidence: 'read_back', receipt: 'receipt-1' }
async function desk() {
  const calls = []
  const timers = new Set()
  let now = 0
  const fields = {}
  const events = {}
  const state = {
    meta: { frozen: false, stopUnknown: false }, connection: { mode: 'local' }, can: { send: true, sessions: true }, episodes: [task('A'), task('B')],
    workspace: { sessions: [], sessionsAvailable: true, chief: {} }, runtime: { runtimes: [], sessions: [] }, rules: [], notifications: [], chiefReplies: [], knowledge: [],
  }
  state.workspace.sessions = state.episodes.map(session)
  const api = {
    confirmRedLines: async () => false,
    get: async path => {
      calls.push({ path })
      const row = app.ui.data.workspace.sessions.find(s => path === '/api/sessions/' + encodeURIComponent(s.id))
      assert(row)
      return { session: structuredClone(row), replyRevision: revision, messages: [{ id: 'last', stream: row.streams[0] }] }
    },
    apiGet: async () => state,
    async apiPost(path, body) {
      calls.push({ path, body })
      if (path === '/desk/outbound/approve') {
        return runDeskAction(api, app.ui.data, path, body, api)
      }
      if (path === '/desk/draft') return { ok: true }
      throw Error('Unexpected request ' + path)
    },
    async post(path, body) {
      calls.push({ path, body })
      if (path.endsWith('/deliveries')) {
        assert.match(body.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
        api.draft = { id: 'fixture', state: 'draft', text: body.text, level: 'ask', version: 4, redLines: [], ...api.prepare }
        return api.draft
      }
      assert(path.endsWith('/deliveries/fixture/decision'))
      return { ...api.draft, ...(body.decision === 'reject' ? { state: 'denied' } : confirmed), ...api.outcome }
    },
  }
  // Plain records capture the actual callbacks. No browser, timers, storage or network.
  const field = id => fields[id] ??= {
    id, value: '', dataset: {}, style: {}, isConnected: true,
    classList: { add: noop, remove: noop, contains: () => true },
    focus: noop, querySelectorAll: () => [], addEventListener: noop, closest: () => null, click() { if (!this.disabled) this.onclick() },
  }
  const preview = { getBoundingClientRect: () => ({ x: 0, y: 0, width: 300, height: 100 }), contains: node => node === preview }
  field('btn-approve').closest = selector => selector.includes('card') ? { querySelector: () => preview } : null
  const document = {
    elementFromPoint: () => preview,
    getElementById: field, addEventListener: (name, fn) => { events[name] = fn },
    querySelectorAll: selector => selector === '[data-mec-approve]' ? [field('btn-approve')] : [],
    querySelector: selector => selector === '[data-add-memory]' ? field('memory') : null,
  }
  const app = await runInNewContext(`(async () => {
    ${handlers}
    renderAll = () => {}
    return { ui, openPalette, renderEpisodeDetail, renderChiefStage, renderDeskQueue, triggerApprove, refresh, changePause, workspace }
  })()`, {
    document, window: { innerWidth: 1200, addEventListener: noop }, Image: class {}, Date: { now: () => now },
    crypto, rankPending, approvalLocation, outboundRequest, t: key => key, themeText, PICTURES,
    isEn: () => true, onLanguageChange: noop, createThemeEngine: () => ({getActiveTheme: () => ({name:'theme'})}), createDeskApi: () => api, chiefSetupId, setupButton: empty,
    renderAssistantAvatarHtml: empty,
    createRuntimeController: () => ({ renderEpisodeSessionsHtml: empty, bindEpisodeSessionsEvents: noop, bindQueueDragEvents: noop }),
    createProfileController: () => ({ applyInitialDockPref: noop }),
    createWorkspace: host => ({ ...host, documents: { button: empty }, eagerBar: empty, chiefBriefing: empty, chiefResults: empty, automations: empty }),
    setInterval(fn, ms) { if (ms === 100) timers.add(fn); return fn }, clearInterval: fn => timers.delete(fn),
  })
  Object.assign(app.ui, { data: state, selectedId: 'A', route: 'desk', deskSub: 'queue' })
  const key = (extra = {}) => events.keydown({ key: 'Enter', metaKey: true, preventDefault: noop, ...extra })
  const expire = async (elapsed = 5000) => {
    now += elapsed
    for (const fn of [...timers]) fn()
    await new Promise(resolve => setImmediate(resolve))
  }
  const sent = () => calls.filter(c => c.path.endsWith('/deliveries')).map(c => c.body.text)
  return { ...app, state, field, key, expire, sent, document, calls, api, timers }
}

async function check(name, test) {
  try {
    await test(await desk())
    console.log('PASS', name)
  } catch (error) {
    process.exitCode = 1
    console.error('FAIL', name, error.stack)
  }
}

await check('edit then approve', async d => {
  d.renderEpisodeDetail()
  const box = d.field('custom-draft-box')
  box.value = 'new A'
  box.oninput?.()
  box.onchange?.()
  await until(() => d.calls.some(c => c.path === '/desk/draft' && c.body.text === box.value), 'local draft')
  d.field('btn-approve').onclick()
  await d.expire()
  assert.deepEqual(d.sent(), ['new A'])
  const path = '/api/sessions/work%3Aperson%3AA/deliveries'
  const body = d.calls.find(c => c.path === path).body
  assert.deepEqual(body, { requestId: body.requestId, text: 'new A', replyRevision: revision, obligations: [{ id: 'A', actionVersion: 'v1' }] })
  assert.deepEqual(d.calls.find(c => c.path === path + '/fixture/decision')?.body, { decision: 'approve', version: 4, acknowledgedRedLines: false })
  assert.equal(d.state.episodes[0].customDraft, null)
})

await check('dispatch modal and other overlays block shortcuts', async d => {
  d.renderEpisodeDetail()
  const veil = d.field('privacy-veil')
  veil.open = true
  d.key()
  assert.equal(d.timers.size, 0, 'privacy dialog')
  veil.open = false
  for (const open of ['.modal-backdrop', 'dialog[open]', '#sx-setup', '.drawer', '.popover-menu', '.floating-menu', '[role="dialog"]']) {
    d.document.querySelector = selector => selector.includes(open) ? d.field('overlay') : null
    d.key()
    assert.equal(d.timers.size, 0, open)
  }
  await d.expire()
  assert.deepEqual(d.calls, [])
})

await check('text input blocks shortcut', async d => {
  d.renderEpisodeDetail()
  for (const tag of ['input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]']) {
    d.key({ target: { closest: selector => selector.includes(tag) } })
  }
  d.document.activeElement = { isContentEditable: true }
  d.key()
  d.document.activeElement = null
  for (const flag of ['isComposing', 'defaultPrevented', 'repeat', 'shiftKey', 'altKey']) d.key({ [flag]: true })
  d.field('btn-approve').closest = () => d.field('hidden-detail')
  d.key()
  assert.equal(d.timers.size, 0)
  d.ui.route = 'chief'
  d.field('btn-approve').dataset.mecApprove = 'A'
  d.renderChiefStage()
  d.openPalette()
  for (const id of ['chief-inline-input', 'pa-input', 'palette-input']) {
    const input = d.field(id)
    input.value = 'still typing'
    await input.onkeydown({ target: input, key: 'Enter', ctrlKey: true })
  }
  assert.deepEqual(d.calls, [])
})

await check('chief approves the displayed draft', async d => {
  Object.assign(d.ui, { route: 'chief', selectedId: 'B' })
  d.field('btn-approve').dataset.mecApprove = 'A'
  d.renderChiefStage()
  assert.match(d.field('stage-body').innerHTML, /data-mec-approve="A"[^>]*id="btn-approve"/)
  d.key()
  await d.expire()
  assert.deepEqual(d.sent(), ['old A'])
})

await check('expanded Chief card owns the only shortcut and shows the exact escaped reply', async d => {
  Object.assign(d.ui, { route: 'chief', expandedFoldEpId: 'B' })
  const text = '小林\n</textarea><img src=x onerror="run()">'
  d.state.episodes[1].customDraft = text
  d.field('btn-approve').dataset.mecApprove = 'B'
  d.renderChiefStage()
  const html = d.field('stage-body').innerHTML
  assert.equal(html.match(/id="btn-approve"/g)?.length, 1)
  assert.match(html, /data-mec-approve="B"[^>]*id="btn-approve"/)
  assert.match(html, /小林\n&lt;\/textarea&gt;&lt;img/)
  assert(!html.includes('<img src=x'))
  d.key({ ctrlKey: true, metaKey: false })
  await d.expire()
  assert.deepEqual(d.sent(), [text])
})

await check('Desk shortcut follows the rendered draft, not a changed selection', async d => {
  d.renderEpisodeDetail()
  d.ui.selectedId = 'B'
  const visible = d.document.elementFromPoint
  d.document.elementFromPoint = () => null
  d.key()
  assert.equal(d.timers.size, 0)
  d.document.elementFromPoint = visible
  d.key()
  await d.expire()
  assert.deepEqual(d.sent(), ['old A'])
})

await check('quick approval does not switch the visible detail', async d => {
  const quick = d.field('quick')
  quick.dataset = { qact: 'approve', qid: 'B' }
  d.state.episodes[1].job = { status: 'done', agent: 'helper' }
  d.document.querySelectorAll = s => s === '[data-qact]' ? [quick] : []
  d.renderDeskQueue()
  await quick.onclick({ stopPropagation: noop })
  assert.equal(d.ui.selectedId, 'A')
  await d.expire()
  assert.deepEqual(d.sent(), ['old B'])
})

await check('change alone updates the draft, empty text disables both controls', async d => {
  const quick = { querySelector: () => d.field('quick-label') }
  d.document.querySelector = s => s.includes('data-qact') ? quick : null
  d.renderEpisodeDetail()
  const box = d.field('custom-draft-box')
  box.value = '   '
  box.onchange()
  assert(quick.disabled && d.field('btn-approve').disabled)
  box.value = 'A after blur'
  box.onchange()
  assert(!quick.disabled && !d.field('btn-approve').disabled)
  d.key()
  await d.expire()
  assert.deepEqual(d.sent(), ['A after blur'])
})

await check('cited draft uses its unchanged text and does not clear any other draft', async d => {
  d.state.episodes[0].customDraft = null
  d.document.getElementById = id => id === 'custom-draft-box' ? null : d.field(id)
  d.renderEpisodeDetail()
  d.key()
  await d.expire()
  assert.deepEqual(d.sent(), ['cited A'])
  assert(!d.calls.some(c => c.path === '/desk/draft'))
})

await check('first approval retains its undo window', async d => {
  d.triggerApprove(d.state.episodes[0])
  await d.expire(3000)
  d.triggerApprove(d.state.episodes[1])
  assert.equal(d.field('error-banner').textContent, 'desk_action_busy')
  assert.deepEqual(d.calls, [])
  await d.expire(2000)
  assert.deepEqual(d.sent(), ['old A'])
  d.triggerApprove(d.state.episodes[1])
  d.field('undo-btn').onclick()
  await d.expire()
  assert.deepEqual(d.sent(), ['old A'])
})

await check('paused, unknown, unauthorized, stale and missing targets never start an approval', async d => {
  const ep = d.state.episodes[0]
  ep.job = { status: 'done', agent: 'a" onfocus="run()' }
  d.state.meta.frozen = true
  d.renderDeskQueue()
  assert.doesNotMatch(d.field('stage-body').innerHTML, /ready to send|onfocus="run|btn_confirm_send/i)
  assert.match(d.field('detail-inner').innerHTML, /id="btn-approve" disabled[^>]*>btn_stopped/)
  assert.doesNotMatch(d.field('detail-inner').innerHTML, /5s undo|onfocus="run/)
  d.ui.route = 'chief'
  d.field('btn-approve').dataset.mecApprove = 'A'
  d.renderChiefStage()
  assert.match(d.field('stage-body').innerHTML, /data-mec-approve="A"[^>]+disabled[^>]*>btn_stopped/)
  d.key()
  d.triggerApprove(ep)
  d.state.meta.frozen = false
  d.state.meta.stopUnknown = true
  d.triggerApprove(ep)
  d.state.meta.stopUnknown = false
  d.state.can.send = false
  d.triggerApprove(ep)
  delete d.state.can.send
  d.key()
  d.state.can.send = true
  for (const patch of [{ staleReason: 'new' }, { status: 'done' }, { customDraft: ' ' }, { members: [] }]) {
    d.triggerApprove({ ...ep, ...patch })
  }
  ep.members[0].streams = []
  delete ep.members[0].entityKey
  d.triggerApprove(ep)
  assert.equal(d.timers.size, 0)
  assert.deepEqual(d.calls, [])
})

await check('pause, draft, context or permission changes during undo stop the original request', async d => {
  for (const patch of [s => { s.meta.frozen = true }, s => { s.can.send = false },
    s => { s.episodes[0].contextRev++ }, s => { s.episodes[0].customDraft = 'changed' },
    s => { s.episodes[0].staleReason = 'new' }, s => { s.episodes[0].members[0].actionVersion = 'v2' },
    s => { s.episodes.shift() }]) {
    d.ui.data = structuredClone(d.state)
    d.triggerApprove(d.ui.data.episodes[0])
    assert.equal(d.timers.size, 1)
    patch(d.ui.data)
    await d.expire()
    assert.deepEqual(d.calls, [])
  }
  d.ui.data = d.state
  d.triggerApprove(d.state.episodes[0])
  d.state.meta.frozen = true
  await d.refresh()
  d.state.meta.frozen = false
  await d.refresh()
  await d.expire()
  assert.deepEqual(d.calls, [])
})

await check('local pause takes effect before the stop response and does not revive after resume', async d => {
  const stop = Promise.withResolvers()
  d.ui.route = 'chief'
  d.field('btn-approve').dataset.mecApprove = 'A'
  d.renderChiefStage()
  d.key()
  assert.equal(d.timers.size, 1)
  d.api.apiPost = async (path, body) => {
    d.calls.push({ path, body })
    return body.frozen ? stop.promise : { stopped: false, on: false }
  }
  const pause = d.changePause(true)
  d.key()
  d.triggerApprove(d.state.episodes[1])
  assert.equal(d.timers.size, 0)
  assert.doesNotMatch(d.field('stage-body').innerHTML, /btn_confirm_send/)
  stop.resolve({ stopped: true, on: true })
  await pause
  await d.changePause(false)
  await d.expire()
  assert.deepEqual(d.calls.map(c => c.path), ['/desk/outbound/stop', '/desk/outbound/stop'])
})

await check('edits survive a late bootstrap and invalidate queued text', async d => {
  const old = structuredClone(d.state)
  d.api.apiGet = async () => old
  d.renderEpisodeDetail()
  d.triggerApprove(d.state.episodes[0])
  const late = d.refresh()
  const box = d.field('custom-draft-box')
  box.value = 'edited during undo'
  box.oninput()
  await late
  await d.expire()
  assert.deepEqual(d.sent(), [])
  assert.equal(d.ui.data.episodes[0].customDraft, box.value)
  assert.equal(d.ui.data.workspace.sessions[0].draft.text, box.value)
})

await check('old controls cannot approve an undisplayed restored draft', async d => {
  const read = Promise.withResolvers()
  d.api.apiGet = () => read.promise
  d.renderEpisodeDetail()
  const restore = d.field('btn-restore-cite').onclick()
  d.field('btn-approve').onclick()
  await d.expire()
  read.resolve(d.state)
  await restore
  assert.deepEqual(d.sent(), [])
})

await check('in-flight success cannot clear a later edit or submit twice', async d => {
  const approval = Promise.withResolvers()
  const post = d.api.post
  d.api.post = (path, body) => path.endsWith('/decision') ? approval.promise : post(path, body)
  d.renderEpisodeDetail()
  d.key()
  await d.expire()
  d.key()
  const box = d.field('custom-draft-box')
  box.value = 'next reply'
  box.oninput()
  approval.resolve({ ...d.api.draft, ...confirmed })
  await d.expire()
  assert.deepEqual(d.sent(), ['old A'])
  assert.deepEqual(d.calls.filter(c => c.path === '/desk/draft').map(c => c.body.text), ['next reply'])
})

await check('conversation override still uses the gate and preserves the different saved draft', async d => {
  const editor = { dataset: { episode: 'A' }, value: 'temporary edit' }
  d.document.querySelector = selector => selector === '[data-conv-draft]' ? editor : null
  d.workspace.triggerApprove(d.state.episodes[0], editor.value, { ...d.state.workspace.sessions[0], replyRevision: revision })
  d.document.querySelector = () => null
  await d.expire()
  assert.deepEqual(d.sent(), [], 'the editor disappeared before approval')
  d.document.querySelector = selector => selector === '[data-conv-draft]' ? editor : null
  d.workspace.triggerApprove(d.state.episodes[0], editor.value, { ...d.state.workspace.sessions[0], replyRevision: revision })
  await d.expire()
  assert.deepEqual(d.sent(), ['temporary edit'])
  assert(!d.calls.some(c => c.path === '/desk/draft'))
})

await check('declining a red line rejects only the prepared delivery and keeps edits', async d => {
  d.api.prepare = { redLines: ['commitment'] }
  d.api.outcome = { state: 'denied' }
  d.triggerApprove(d.state.episodes[0])
  await d.expire()
  assert.deepEqual(d.calls.filter(c => c.path.endsWith('/decision')).map(c => c.body), [
    { decision: 'reject', version: 4, acknowledgedRedLines: false },
  ])
  assert.equal(d.state.episodes[0].customDraft, 'old A')
})

await check('changed recipient cancels approval', async d => {
  d.triggerApprove(d.state.episodes[0])
  d.state.episodes[0].members[0].entityKey = 'ref:fixture/test/conversation/B'
  await d.expire()
  assert.deepEqual(d.sent(), [])
})

const approve = d => d.api.apiPost('/desk/outbound/approve', { episodeId: 'A', text: 'old A' })
const decisions = d => d.calls.filter(c => c.path.endsWith('/decision')).map(c => c.body.decision)

await check('grouped ledger tasks bind all original IDs, versions and cited knowledge', async d => {
  const stream = 'ref:fixture/test/conversation/team'
  const session = {
    id: 'work:group:team', owner: 'local', title: 'Team', level: null, kind: 'group',
    streams: [stream], source: { id: 'fixture', label: 'Fixture' }, episodeIds: ['first', 'second'], canDeliver: true,
  }
  const obligations = [{ id: 'first', actionVersion: 'a' }, { id: 'second', actionVersion: 'b' }]
  const pending_me = obligations.map(row => ({
    ...row, state: 'pending_me', owner: 'local', project: 'Test', systemOfRecord: 'chat', streams: [stream],
    entityKey: 'ref:fixture/test/entity/' + row.id, counterparty: { ref: 'ref:fixture/test/participant/alex', name: 'Alex' },
    freshness: 'UNVERIFIED', history: [], conclusion: row.id,
  }))
  const sessions = indexSessions([session])
  const snapshot = buildDeskSnapshot({
    owner: 'local', sessions, ledger: { pending_me }, fetchedAt: 1000, stop: { stopped: false },
    notifications: [{ obligationId: 'first', knowledgeRefs: ['promise@5'] }],
    knowledge: { promise: { valueKind: 'duration_ms', version: { id: 'promise', revision: 5, value: 3600000 } } },
    harness: { runs: [], sessions: [] }, rules: [], clues: [], briefings: [],
  }, { drafts: {}, dock: {} })
  assert.equal(snapshot.episodes.length, 1)
  Object.assign(d.state, snapshot)
  d.state.workspace.sessions = sessionRows(sessions, snapshot, d.state.runtime)
  d.api.get = async path => {
    assert.equal(path, '/api/sessions/work%3Agroup%3Ateam')
    return { session, replyRevision: revision, messages: [] }
  }
  const [ep] = snapshot.episodes
  assert.deepEqual(ep.draftParts, [], 'nobody drafted a reply, so none is offered')
  ep.customDraft = '两份清单周五前给你'
  d.triggerApprove(ep)
  await d.expire()
  const prepared = d.calls.find(c => c.path.endsWith('/deliveries'))
  assert.equal(prepared.path, '/api/sessions/work%3Agroup%3Ateam/deliveries')
  assert.deepEqual(prepared.body, {
    requestId: prepared.body.requestId, text: '两份清单周五前给你',
    obligations, knowledgeRevisions: ['promise@5'], replyRevision: revision,
  })
  assert.deepEqual(decisions(d), ['approve'])
})

await check('remote, read-only, stale, ambiguous or unrelated tasks cannot send via any Desk control or action', async d => {
  const original = structuredClone(d.state)
  for (const change of [
    s => s.connection.mode = 'remote', s => s.can.sessions = false, s => s.workspace.sessionsAvailable = false,
    s => s.meta.stopUnknown = true, s => s.meta.frozen = true,
    (s, r) => r.kind = 'connection', (s, r) => r.kind = 'app', (s, r) => r.level = 'observe',
    (s, r) => r.canDeliver = false, (s, r) => delete r.canDeliver, (s, r) => r.remote = true,
    (s, r) => r.owner = '', (s, r) => r.owner = 'other', (s, r) => r.episodeIds = ['not-A'],
    (s, r) => delete r.episodeIds, (s, r) => r.obligationReplies = [{ id: 'A', status: 'submitted' }],
    (s, r) => r.streams = [], (s, r) => r.streams.push('ref:fixture/test/conversation/elsewhere'),
    (s, r) => s.workspace.sessions.push({ ...r, id: 'other' }),
    (s, r, ep) => ep.roomId = 'expired', (s, r, ep) => delete ep.originStream, (s, r, ep) => ep.targetLabel = 'Someone else',
    (s, r, ep, m) => r.streams[0] = ep.originStream = m.streams[0] = m.entityKey = 'ref:fixture/test/participant/person',
    ...[{ id: '' }, { owner: 'other' }, { state: 'done' }, { freshness: 'EXPIRED' }, { actionVersion: 1 },
      { actionVersion: '' }, { actionVersion: ' ' }, { actionVersion: null }, { streams: [] },
      { streams: ['ref:fixture/test/conversation/B'] }, { entityKey: 'ref:fixture/test/conversation/B' },
    ].map(patch => (s, r, ep, m) => Object.assign(m, patch)),
  ]) {
    Object.assign(d.state, structuredClone(original))
    const ep = d.state.episodes[0]
    const row = d.state.workspace.sessions[0]
    change(d.state, row, ep, ep.members[0])
    d.renderEpisodeDetail()
    assert.match(d.field('detail-inner').innerHTML, /id="btn-approve" disabled/)
    d.renderChiefStage()
    assert.match(d.field('stage-body').innerHTML, /data-mec-approve="A"[^>]*disabled/)
    d.triggerApprove(ep)
    assert.equal(d.timers.size, 0)
    assert.equal((await approve(d)).ok, false)
  }
  assert(!d.calls.some(c => c.path.startsWith('/api/')))
})

await check('a single invalid secondary member blocks the entire grouped reply', async d => {
  const [ep] = d.state.episodes
  const [row] = d.state.workspace.sessions
  row.episodeIds.push('other')
  ep.memberIds.push('other')
  const other = { ...ep.members[0], id: 'other' }
  for (const patch of [{ id: 'A' }, { state: 'waiting_other' }, { actionVersion: '' }, { owner: 'else' },
    { streams: [] }, { streams: [...row.streams, 'ref:fixture/test/conversation/B'] }]) {
    ep.members[1] = { ...other, ...patch }
    assert.equal((await approve(d)).ok, false)
  }
  ep.members[1] = other
  row.episodeIds.pop()
  assert.equal((await approve(d)).ok, false)
  row.episodeIds.push('other')
  row.obligationReplies = [{ id: 'other', status: 'submitted' }]
  assert.equal((await approve(d)).ok, false)
  assert(!d.calls.some(c => c.path.startsWith('/api/')))
})

await check('fresh eligibility, session identity, message and reply revision are required before approval', async d => {
  const get = d.api.get
  const checks = [
    detail => { detail.delivery = { id: 'room-card' } }, detail => { detail.replyRevision = '' },
    detail => { detail.replyRevision = 1 }, detail => { delete detail.replyRevision },
    ...[{ id: 'other' }, { kind: 'group' }, { owner: 'other' }, { level: 'observe' }, { level: 'auto_undo' },
      { canDeliver: false }, { streams: [] }, { streams: ['ref:fixture/test/conversation/B'] },
      { title: 'Other' }, { episodeIds: [] }, { obligationReplies: [{ id: 'A', status: 'submitted' }] }, { sourceId: 'other' },
    ].map(patch => detail => Object.assign(detail.session, patch)),
  ]
  for (const phase of [1, 2]) {
    const late = [detail => { detail.replyRevision = 'b'.repeat(64) }, detail => { detail.messages[0].id = 'new' }]
    for (const change of phase === 1 ? checks : [...checks, ...late]) {
      d.calls.length = 0
      let reads = 0
      d.api.get = async path => {
        const detail = await get(path)
        if (++reads === phase) change(detail)
        return detail
      }
      const result = await approve(d)
      assert.equal(result.ok, false)
      assert.equal(d.sent().length, phase - 1)
      assert(!decisions(d).includes('approve'))
      assert(!d.calls.some(c => c.path.includes('/room-card/')))
    }
  }
})

await check('rewrites, card drafts, automatic, malformed and unsupported previews never approve', async d => {
  for (const patch of [{ text: 'rewritten' }, { text: 'old A ' }, { channel: 'suggest' }, { messageId: 'msg' },
    { undo: {} }, { state: 'unsupported' }, { state: 'confirmed' }, { level: 'auto_undo' }, { level: 'silent_auto' },
    { id: '' }, { version: 0 }, { version: '4' }, { redLines: null }, { redLines: [42] }]) {
    d.api.prepare = patch
    const result = await approve(d)
    assert.equal(result.ok, false)
  }
  assert(!decisions(d).includes('approve'))
  assert.equal(d.state.episodes[0].customDraft, 'old A')
})

await check('red lines are localized, explicitly acknowledged and rechecked after the dialog', async d => {
  const redLines = ['commitment', 'first_contact', 'sensitive_disclosure', 'large_audience', 'external_members', 'mention_all', 'business_write']
  d.api.prepare = { redLines }
  for (const language of ['en', 'zh']) {
    setLanguageMode(language)
    d.api.confirmRedLines = async hits => {
      assert.deepEqual(hits.map(h => h.code), redLines)
      assert.deepEqual(hits.map(h => h.reason), ['delivery_commitment', 'delivery_first', 'delivery_sensitive',
        'delivery_group', 'delivery_external', 'delivery_all', 'scenario_write_warning'].map(key => t(key)))
      return true
    }
    assert.equal((await approve(d)).ok, true)
    assert.deepEqual(d.calls.at(-1).body, { decision: 'approve', version: 4, acknowledgedRedLines: true })
  }
  const ids = d.calls.filter(c => c.path.endsWith('/deliveries')).map(c => c.body.requestId)
  assert.notEqual(ids[0], ids[1])
  d.api.confirmRedLines = async () => {
    d.ui.data = structuredClone(d.ui.data)
    d.ui.data.episodes[0].members[0].owner = 'other'
    return true
  }
  d.triggerApprove(d.state.episodes[0])
  await d.expire()
  assert.deepEqual(decisions(d), ['approve', 'approve'])
  assert.equal(d.state.episodes[0].customDraft, 'old A')
})

await check('only exact, read-back-confirmed decisions clear the matching edit', async d => {
  for (const patch of [
    ...['approved', 'draft', 'submitted', 'unsupported', 'denied', 'unknown'].map(state => ({ state })),
    { evidence: 'accepted' }, { evidence: undefined }, { receipt: '' }, { receipt: ' ' }, { receipt: null },
    { receipt: 1 }, { id: 'other' }, { version: 5 }, { text: 'different' },
  ]) {
    d.api.outcome = patch
    d.triggerApprove(d.state.episodes[0])
    await d.expire()
    assert.equal(d.state.episodes[0].customDraft, 'old A')
    assert(d.field('error-banner').textContent)
  }
  assert(!d.calls.some(c => c.path === '/desk/draft'))
  const post = d.api.post
  d.api.post = async (path, body) => {
    if (path.endsWith('/decision')) throw new Error('offline')
    return post(path, body)
  }
  d.triggerApprove(d.state.episodes[0])
  await d.expire()
  assert.equal(d.state.episodes[0].customDraft, 'old A')
  assert.equal(d.field('error-banner').textContent, 'core_error')
})

await check('owner, ownership context, eligibility and session changes during undo prevent any write', async d => {
  for (const change of [
    (ep, row) => row.owner = ep.members[0].owner = 'switched', ep => ep.ownership = 'another user',
    (ep, row) => row.level = 'draft', (ep, row) => row.obligationReplies = [{ id: 'A', status: 'submitted' }],
    (ep, row) => row.title = 'elsewhere', (ep, row) => row.canDeliver = false, ep => ep.knowledgeRef = { id: 'x', revision: 2 },
  ]) {
    d.ui.data = structuredClone(d.state)
    const ep = d.ui.data.episodes[0]
    d.triggerApprove(ep)
    change(ep, d.ui.data.workspace.sessions[0])
    await d.expire()
    assert.deepEqual(d.calls, [])
  }
})

await check('episode controls follow the exact displayed room and preserve dispatch, editing and room cards', async d => {
  d.state.runtime.runtimes = [{ id: 'helper', auth: 'ok' }]
  const ctx = {
    ui: d.ui, ws: d.state.workspace, state: { room: {} }, text: String, esc: String, assistantName: String,
    frame: (_, stream) => stream, header: empty, badge: empty, eagerBar: empty, sessionTools: empty, muteToggle: empty, apiPost: d.api.apiPost,
    omnibar: empty, renderLivingAssistantAvatar: empty, side: empty,
  }
  const room = { ...d.state.workspace.sessions[0], replyRevision: revision }
  const render = patch => conversationPage(ctx, { ...room, ...patch }).body
  assert.match(render(), /data-conv="approve">/)
  for (const patch of [{ canDeliver: false }, { level: 'observe' }, { owner: 'other' }, { replyRevision: '' },
    { replySession: { ...room, streams: [] } }, { replySession: { ...room, obligationReplies: [{ id: 'A', status: 'submitted' }] } }]) {
    const html = render(patch)
    assert.match(html, /data-conv="approve" disabled>/)
    assert.match(html, /data-conv="dispatch"/)
    assert.doesNotMatch(html, /data-conv="save"/)
    assert.match(html, /data-conv-draft/)
  }
  assert.match(render({ delivery: { id: 'card' }, episodeId: undefined }), /data-conv="ignore"/)
  d.workspace.triggerApprove(d.state.episodes[0], 'old A', { ...room, replyRevision: 'stale' })
  await d.expire()
  assert.equal(d.sent().length, 0)
})

const mobileSource = readFileSync(new URL('../../clients/supamec-web/public/mobile.js', import.meta.url), 'utf8')
const mobileHandlers = mobileSource.slice(0, mobileSource.lastIndexOf('\nrenderStudioBar()')).replace(/^import .+$/gm, '')
async function mobile(d) {
  let now = 0
  const timers = new Set()
  const field = d.field
  field('m-back-desk-link').classList.toggle = noop
  field('m-ep-approve-now').addEventListener = (name, handler) => { field('m-ep-approve-now')['on' + name] = handler }
  const api = { ...d.api, connection: d.state.connection }
  const page = await runInNewContext(`(async () => {
    ${mobileHandlers}
    renderAll = () => {}
    return { mui, taskActions, bindTaskActions, openEpisodeSheet, approveEpisodeWithUndo, showTab, refresh }
  })()`, {
    createDeskApi: () => api, createThemeEngine: () => ({ cancelPreview: noop }), window: { location: { search: '' } },
    URLSearchParams, Image: class {}, document: d.document, i18n: { t: key => key, onLanguageChange: noop }, localized: x => x,
    rankPending, approvalLocation, outboundRequest, Date: { now: () => now }, setTimeout: noop, clearTimeout: noop,
    setInterval(fn, ms) { if (ms === 100) timers.add(fn); return fn }, clearInterval(fn) { timers.delete(fn) },
  })
  page.mui.data = d.state
  const tick = async (elapsed = 5000) => {
    now += elapsed
    for (const timer of [...timers]) timer()
    await new Promise(resolve => setImmediate(resolve))
  }
  const open = () => {
    page.openEpisodeSheet('A')
    field('m-ep-draft-ta').value = 'mobile reply'
    return () => field('m-ep-approve-now').onclick()
  }
  return { ...page, open, tick, timers }
}

await check('mobile hides remote and read-only send controls and keeps task editing and dispatch', async d => {
  const m = await mobile(d)
  d.state.can.harness = true
  d.state.runtime.runtimes.push({ id: 'test', auth: 'ok' })
  assert.match(m.taskActions(d.state.episodes[0]), /data-m-approve/)
  for (const change of [
    () => { d.state.workspace.sessions[0].canDeliver = false },
    () => { d.state.workspace.sessions[0].canDeliver = true; d.state.connection.mode = 'remote' },
  ]) {
    change()
    m.open()
    const sheet = d.field('m-sheet').innerHTML
    assert.doesNotMatch(sheet, /m-ep-approve-now/)
    assert.match(sheet, /m-ep-save-draft/)
    assert.match(sheet, /data-m-dispatch/)
    assert.doesNotMatch(m.taskActions(d.state.episodes[0]), /data-m-approve/)
  }
  assert.equal(d.calls.length, 0)
})

await check('priorities and mobile approvals stop when the originating view changes', async d => {
  const m = await mobile(d)
  const ep = d.state.episodes[0]
  m.approveEpisodeWithUndo(ep)
  assert.equal(m.timers.size, 1)
  m.showTab('brain')
  m.showTab('chief')
  await m.tick()
  assert.deepEqual(d.sent(), [])
  d.ui.route = 'chief'
  d.triggerApprove(ep)
  d.state.episodes.reverse()
  await d.expire()
  assert.deepEqual(d.sent(), [])
  d.ui.route = 'desk'
  d.triggerApprove(ep)
  d.ui.selectedId = 'B'
  await d.expire()
  assert.deepEqual(d.sent(), [])
  m.showTab('desk', 'queue')
  m.approveEpisodeWithUndo(ep)
  await m.tick()
  assert.deepEqual(d.sent(), ['old A'])
})

await check('mobile retains the edit across undo, cancel, unsupported and missing receipts', async d => {
  const m = await mobile(d)
  const send = m.open()
  send()
  await m.tick(4999)
  d.field('m-undo-btn').onclick()
  await m.tick()
  assert.deepEqual(d.calls, [])
  d.api.prepare = { redLines: ['commitment'] }
  send()
  await m.tick()
  assert.deepEqual(decisions(d), ['reject'])
  d.api.prepare = {}
  for (const outcome of [{ state: 'unsupported' }, { receipt: '' }]) {
    d.api.outcome = outcome
    send()
    await m.tick()
    assert.equal(d.field('m-ep-draft-ta').value, 'mobile reply')
    assert.match(d.field('m-sheet').innerHTML, /m-ep-draft-ta/)
    assert.equal(d.field('m-toast').textContent, 'delivery_unknown')
  }
  d.api.outcome = {}
  send()
  await m.tick()
  assert.equal(d.field('m-sheet').innerHTML, '')
  assert.equal(d.field('m-toast').textContent, 'mobile_submitted')
  assert.deepEqual(d.sent(), Array(4).fill('mobile reply'))
})

await check('mobile detects stale sheet, changed editor, duplicate clicks and a change during review', async d => {
  const m = await mobile(d)
  const send = m.open()
  send()
  d.field('m-ep-draft-ta').value = 'later edit'
  await m.tick()
  assert.deepEqual(d.calls, [])
  d.state.episodes[0].members[0].actionVersion = 'new'
  send()
  assert.equal(m.timers.size, 0)
  const fresh = m.open()
  const review = Promise.withResolvers()
  d.api.prepare = { redLines: ['first_contact'] }
  d.api.confirmRedLines = () => review.promise
  fresh()
  fresh()
  await m.tick()
  fresh()
  assert.equal(m.timers.size, 0)
  d.field('m-ep-draft-ta').value = 'during review'
  review.resolve(true)
  await m.tick()
  assert.deepEqual(d.sent(), ['mobile reply'])
  assert(!decisions(d).includes('approve'))
  assert.equal(d.field('m-ep-draft-ta').value, 'during review')
})

await check('a stale room callback cannot adopt the replacement owner by episode ID', async d => {
  const existing = structuredClone(d.state.episodes[0])
  existing.ownership = 'before'
  d.state.episodes[0].ownership = 'after'
  d.workspace.triggerApprove(existing, 'old A')
  await d.expire()
  assert.deepEqual(d.calls, [])
})

await check('conversation approval reaches the session gate with edited text through the actual workspace', async d => {
  const [row] = d.state.workspace.sessions
  d.state.workspace.settings = {}
  d.ui.route = 'view:' + row.id
  const editor = { ...d.field('editor'), value: 'old A', dataset: { episode: 'A' } }
  const button = {
    dataset: { conv: 'approve' }, getAttribute: noop,
    addEventListener(name, fn) { this[name] = fn },
  }
  d.field('stage-wrap').querySelectorAll = selector => selector === '[data-conv]' && d.field('stage-body').innerHTML.includes('data-conv="approve"') ? [button] : []
  d.field('stage-body').querySelector = () => null
  d.field('stage-wrap').querySelector = selector => {
    if (selector === '[data-conv-draft]') return d.field('stage-body').innerHTML.includes('data-conv-draft') ? editor : null
    if (selector.includes('send-circle')) return { setAttribute: noop, addEventListener: noop }
    return selector === '.mec-omnibar input' ? d.field('chat') : null
  }
  d.document.querySelector = selector => selector === '[data-conv-draft]' ? editor : null
  globalThis.document = d.document
  try {
    const ws = createWorkspace({ ...d.workspace, renderLivingAssistantAvatar: empty, drawLivingMecCanvases() {},
      apiGet: async path => {
        assert.equal(path, '/core/sessions/work%3Aperson%3AA')
        return { session: row, replyRevision: revision, messages: [], related: [] }
      },
    })
    ws.renderPage()
    await until(() => button.click, 'room action binding')
    editor.value = 'edited inside room'
    await button.click()
    assert.equal(d.timers.size, 1)
    await d.expire()
    assert.deepEqual(d.sent(), ['edited inside room'])
    assert.deepEqual(decisions(d), ['approve'])
    assert.equal(d.state.episodes[0].customDraft, 'old A')
  } finally {
    delete globalThis.document
  }
})

await check('unrelated harness approval and task dispatch retain their existing Core endpoints and references', async d => {
  const requests = []
  d.state.runtime.runtimes = [{ id: 'helper', program: 'fixture', auth: 'ok' }]
  const core = { async post(path, body) {
    requests.push({ path, body })
    if (path.endsWith('/runs')) return { run: { runId: 'execution' } }
    if (path.endsWith('/agents')) return { session: { sessionId: 'helper-run' } }
    return { ok: true }
  } }
  await runDeskAction(core, d.state, '/desk/permissions/permission', { decision: 'once' })
  await runDeskAction(core, d.state, '/desk/jobs/dispatch', { episodeId: 'A', agent: 'helper' })
  assert.deepEqual(requests.map(r => r.path), ['/api/harness/approvals/permission/resolve', '/api/harness/runs', '/api/harness/runs/execution/agents'])
  assert.deepEqual(requests[0].body, { decision: 'approve_once' })
  assert.equal(requests[1].body.originStream, 'ref:fixture/test/conversation/A')
  assert.equal(requests[1].body.originRef, 'A')
})
