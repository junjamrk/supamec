import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'
import { createWorkspace } from '../../clients/supamec-web/public/workspace-ui.js'
import { t } from '../../clients/supamec-web/public/i18n.js'

const copyFile = new URL('../../clients/supamec-web/public/web7-strings.js', import.meta.url)
if (existsSync(copyFile)) {
  const { UNIQUE_COPY } = await import(copyFile)
  for (const [key, labels] of Object.entries(UNIQUE_COPY)) {
    assert.equal(labels.length, 2)
    assert.ok(labels.every(label => label.trim()))
    assert.ok(t(key) === key || t(key) === labels[0], 'Conflicting key ' + key)
  }
} else assert.notEqual(t('auto_results'), 'auto_results')

const chief = 'chief.canonical'
const agent = 'spec.alpha'
const other = 'spec.alpha2'
const specs = [chief, agent, other].map(specId => ({
  owner: 'local', specId, name: specId, runtimeId: 'internal', enabled: true, skills: [], systemPrompt: '', workspaceMode: 'inherit', autonomy: 'ask',
}))
const rows = [
  ['core:superagent:01', 'superagent', chief], ['core:assistant:02', 'assistant', agent],
  ['core:assistant:03', 'assistant', other], ['code:worktree:04', 'worktree'],
  ['work:person:05', 'person'], ['work:group:06', 'group'], ['core:brain:07', 'brain'],
].map(([id, kind, specId]) => ({ owner: 'local', id, kind, specId, title: id, updatedAt: 1, runIds: [] }))
const [home, mine, theirs, tree, person, team, brain] = rows
tree.foregroundSpecId = agent
person.canDeliver = team.canDeliver = true
team.streams = ['ref:test/conversation/team']
const plan = {
  instructions: 'Check the queue', runsIn: { kind: 'new' }, resultsTo: { session: true, briefing: true },
  silentWhenIdle: true, origin: 'owner',
}
const routine = {
  routineId: 'job:#42', agentSpecId: agent, title: 'Daily <check>', state: 'active',
  scheduleExpr: '15 8 * * 1-5', kind: 'cron', match: { timeZone: 'Asia/Singapore' }, plan,
}
const builtin = {
  ...routine, routineId: 'chief-brief', title: 'Brief', agentSpecId: chief, plan: { ...plan, origin: 'builtin' },
  match: { timeZone: 'Europe/London', builtin: 'briefing' },
}
const pack = { ...routine, routineId: 'pack-check', agentSpecId: other, plan: { ...plan, origin: 'pack' } }
const routines = [routine, pack, builtin]
const entry = {
  id: 'result-1', routineId: routine.routineId, agentSpecId: agent, title: routine.title,
  sessionId: mine.id, text: 'Queue <ready>', at: 5000, session: true, briefing: true, kind: 'result', lines: [],
}
const briefing = {
  ...entry, id: 'brief', routineId: builtin.routineId, agentSpecId: chief, sessionId: home.id, kind: 'briefing',
  title: 'Generated', text: 'New briefing', briefing: false, at: 3000,
  lines: [{ sessionId: mine.id, title: 'Report', text: 'Earlier & linked' }],
}
const results = [
  { ...entry, id: 'only-assistant', briefing: false, text: 'Assistant only', at: 7000 },
  { ...entry, id: 'neither', session: false, briefing: false, text: 'Undelivered', at: 6000 },
  entry,
  { ...entry, id: 'only-chief', session: false, text: 'Pending only', at: 4500 },
  { ...entry, id: 'suggest', kind: 'suggestion', sessionId: home.id, text: 'Suggestion', briefing: false, at: 4200 },
  { ...entry, id: 'other', sessionId: theirs.id, agentSpecId: other, text: 'Other assistant', briefing: false, at: 4000 },
  briefing,
  { ...entry, id: 'included', text: 'Already collected', at: 2000 },
  { ...briefing, id: 'old', text: 'Old briefing', at: 1000, lines: [] },
]
const reads = {
  '/api/routines': { items: routines }, '/api/routines/results': { items: results },
  '/api/sessions': { sessions: rows }, '/api/harness/specs': { specs },
  '/api/briefings': { windows: [{ slot: 800, since: 500, cut: 900, timeZone: 'UTC',
    items: [{ group: 'added', item: { id: 'last-week', conclusion: 'Ledger history item' } }],
    watches: [{ id: 1, reason: 'Historic watch', messageAnchors: [{ stream: team.streams[0] }] }] }] },
}
const writes = []
const core = {
  scopedRoutines: routines,
  async get(path) {
    if (!Object.hasOwn(reads, path)) throw Error('Unavailable')
    return reads[path]
  },
  async post(path, body, query, key) {
    writes.push(['POST', path, body, key])
    if (path.endsWith('/run')) return this.runResponse
    return { routine: { ...body, routineId: 'created' } }
  },
  async patch(path, patch) {
    writes.push(['PATCH', path, patch])
    const row = routines.find(r => path === '/api/routines/' + encodeURIComponent(r.routineId))
    return { routine: { ...row, ...patch } }
  },
  async del(path) { writes.push(['DELETE', path]); return { deleted: true } },
}
const local = await loadBootstrap(core, { mode: 'local' })
const change = (action, id, values, data = local) => runDeskAction(core, data, '/desk/routines', { action, id, values })
const values = {
  title: ' Daily <check> ', agentSpecId: agent, instructions: 'Check the queue',
  frequency: 'weekdays', time: '08:15', timeZone: 'Asia/Singapore', runsIn: '',
  session: 'on', briefing: 'on', chat: '', silentWhenIdle: 'on',
}
await change('create', undefined, values)
const { routineId, state, ...created } = routine
const path = '/api/routines/job%3A%2342'
assert.deepEqual(writes.pop(), ['POST', '/api/routines', created, undefined])
await change('edit', routineId, {
  ...values, runsIn: mine.id, session: false, briefing: false, chat: person.id,
  frequency: 'custom', scheduleExpr: '*/30 8-19 * * 1-5', silentWhenIdle: false,
})
assert.deepEqual(writes.pop(), ['PATCH', path, {
  title: routine.title, agentSpecId: agent, scheduleExpr: '*/30 8-19 * * 1-5', match: routine.match,
  plan: { ...plan, runsIn: { kind: 'session', sessionId: mine.id },
    resultsTo: { session: false, briefing: false, chat: person.id }, silentWhenIdle: false },
}])
await change('edit', builtin.routineId, { ...values, timeZone: 'Europe/London', runsIn: home.id, session: false, briefing: false })
const patch = writes.pop()[2]
assert.deepEqual(patch.match, builtin.match)
assert.equal(patch.agentSpecId, chief)
assert.equal(patch.plan.origin, 'builtin')
assert.deepEqual(patch.plan.resultsTo, { session: false, briefing: false })
await change('create', undefined, { ...values, frequency: 'daily', runsIn: tree.id, chat: team.id })
const daily = writes.pop()[2]
assert.equal(daily.scheduleExpr, '15 8 * * *')
assert.equal(daily.plan.runsIn.sessionId, tree.id)
assert.equal(daily.plan.resultsTo.chat, team.id)
for (const invalid of [
  { runsIn: theirs.id }, { runsIn: home.id }, { runsIn: person.id }, { chat: 'raw-target' },
  { chat: mine.id }, { chat: brain.id }, { agentSpecId: 'mec' }, { title: ' ' },
  { instructions: ' ' }, { timeZone: 'bad-zone' }, { time: '24:61' },
]) await assert.rejects(change('create', undefined, { ...values, ...invalid }))
for (const row of [builtin, pack]) await assert.rejects(change('delete', row.routineId))
assert.equal(writes.length, 0)
await change('pause', routineId)
await change('resume', routineId)
await change('delete', routineId)
assert.deepEqual(writes.splice(0), [['PATCH', path, { state: 'paused' }], ['PATCH', path, { state: 'active' }], ['DELETE', path]])
for (const outcome of [{ state: 'completed', result: 'Actual reply' }, { state: 'idle', result: '' }]) {
  core.runResponse = { routine, triggered_at: 100, result: outcome }
  assert.deepEqual(await change('run', routineId), { ...outcome, triggeredAt: 100 })
  const request = writes.pop()
  assert.deepEqual(request.slice(0, 3), ['POST', path + '/run', {}])
  assert.ok(request[3])
}
for (const result of [undefined, 'scheduled', { state: 'failed', result: '' }, { state: 'completed' }]) {
  core.runResponse = { routine, triggered_at: 100, result }
  await assert.rejects(change('run', routineId), { message: t('auto_run_unconfirmed') })
  writes.pop()
}
globalThis.location = { origin: 'https://example.invalid' }
const remote = await loadBootstrap(core, { mode: 'remote' })
for (const action of ['create', 'edit', 'run', 'pause', 'resume', 'delete']) {
  await assert.rejects(change(action, routineId, values, remote), { message: t('auto_local_only') })
}
assert.equal(writes.length, 0)
console.log('PASS  exact plan payloads, destinations, lifecycle, run responses and local-only writes')

// Keep the browser boundary small. The production controllers render into these hosts.
globalThis.FormData = class extends Map {
  constructor(form) { super(Object.entries(form.values ?? {})) }
}
const stage = {
  querySelector() { return panel },
  querySelectorAll() { return [] },
}
const panel = {
  querySelector() { return null },
  insertBefore(node) { panel.replies = node.innerHTML },
}
globalThis.document = {
  getElementById: () => null,
  addEventListener(name, fn) { if (name === 'click') document.click = fn },
  body: { appendChild(node) {
    if (document.sheet) document.sheet.isConnected = false
    document.sheet = node
    document.sheet.isConnected = true
  }, append() {} },
  createElement(tag) {
    if (tag === 'dialog') {
      const status = { append(...nodes) { this.open = nodes.at(-1) } }
      const alert = {}
      const form = {
        elements: {
          frequency: { value: 'weekdays' }, time: { parentElement: {} }, scheduleExpr: { parentElement: {} },
          session: { checked: true }, briefing: { checked: true }, chat: { value: '' },
        },
        querySelector(selector) {
          if (selector === '[role=status]') return status
          if (selector === '[role=alert]') return alert
          return { focus() {} }
        },
      }
      Object.assign(document, { form, status, alert })
      return {
        setAttribute() {}, addEventListener() {}, dataset: {}, showModal() { this.open = true }, close() { this.open = false },
        querySelector(selector) { return selector === 'form' ? form : { addEventListener() {} } },
      }
    }
    return { dataset: {}, setAttribute() {}, remove() {}, querySelector() { return {} } }
  },
}
const ui = { data: local, route: 'chief', refreshed: 0 }
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const requests = []
const workspace = createWorkspace({
  ui, esc, $: id => id === 'stage-body' ? stage : id === 'stage-header' ? {} : null,
  apiPost: (path, body) => runDeskAction(core, ui.data, path, body),
  async refresh() { ui.refreshed++ },
  renderAll() { if (ui.route === 'briefings') workspace.renderPage() },
  assistantDisplayName: () => 'Mec', renderLivingAssistantAvatar: () => '<canvas></canvas>', drawLivingMecCanvases() {},
  apiGet(path) {
    requests.push(path)
    if (path.startsWith('/core/routines?by=')) {
      const by = decodeURIComponent(path.split('=')[1])
      return Promise.resolve({ items: core.scopedRoutines.filter(r => r.agentSpecId === by) })
    }
    const row = rows.find(s => '/core/sessions/' + encodeURIComponent(s.id) === path)
    return Promise.resolve({ session: row, results: [{ ...entry, sessionId: row.id, text: 'Session detail ' + row.id }] })
  },
  rtCtrl: { openRuntimePanel(id) { ui.route = 'runtime:' + id } },
})
function press(dataset) {
  document.click({ target: { closest() { return { dataset } } } })
}
function command(routine) {
  document.form.onclick({ target: { closest() { return { dataset: { routine } } } } })
}
assert.match(workspace.automations(), /Daily &lt;check&gt;/)
assert.match(workspace.automations(), /chief-brief/)
assert.ok(workspace.automations().indexOf('chief-brief') < workspace.automations().indexOf('Daily &lt;check&gt;'))
assert.match(workspace.automations(), /pack-check/)
await workspace.openSetup(agent)
assert.equal(requests.at(-1), '/core/routines?by=' + agent)
assert.match(document.sheet.innerHTML, /data-auto-by="spec.alpha"/)
assert.match(document.sheet.innerHTML, /Daily &lt;check&gt;/)
assert.doesNotMatch(document.sheet.innerHTML, /pack-check|chief-brief/)
press({ sxAuto: '', autoBy: agent })
assert.match(document.form.innerHTML, /value="spec.alpha" selected/)
for (const name of ['session', 'briefing', 'silentWhenIdle']) assert.ok(document.form.innerHTML.includes('name="' + name + '" checked'))
const select = name => document.form.innerHTML.split('name="' + name + '"')[1].split('</select>')[0]
assert.ok(select('runsIn').includes(mine.id) && select('runsIn').includes(tree.id))
assert.ok(!select('runsIn').includes(theirs.id) && !select('runsIn').includes(home.id))
assert.ok(select('chat').includes(person.id) && select('chat').includes(team.id) && !select('chat').includes(mine.id))
document.form.values = values
document.form.onsubmit({ preventDefault() {} })
document.form.onsubmit({ preventDefault() {} })
await setImmediate()
assert.equal(ui.refreshed, 1)
assert.deepEqual(writes.splice(0), [['POST', '/api/routines', created, undefined]])
await workspace.openSetup(chief)
assert.equal(requests.at(-1), '/core/routines?by=' + chief)
assert.match(document.sheet.innerHTML, /chief-brief/)
assert.doesNotMatch(document.sheet.innerHTML, /Daily &lt;check&gt;|pack-check/)
press({ sxAuto: routineId })
assert.match(document.form.innerHTML, /data-routine="confirm"/)
command('confirm')
assert.equal(writes.length, 0)
assert.match(document.form.innerHTML, /data-routine="delete"/)
command('view')
command('edit')
assert.match(document.form.innerHTML, /Check the queue/)
assert.match(document.form.innerHTML, /value="08:15"/)
assert.match(document.form.innerHTML, /value="Asia\/Singapore"/)
press({ sxAuto: routineId })
core.runResponse = { routine, triggered_at: 4500, result: { state: 'failed', result: 'bad response' } }
command('run')
await setImmediate()
assert.equal(document.status.textContent, '')
assert.equal(document.alert.textContent, t('auto_run_unconfirmed'))
assert.equal(ui.refreshed, 1)
core.runResponse.result = { state: 'idle', result: '' }
command('run')
await setImmediate()
assert.equal(document.status.textContent, t('auto_idle'))
assert.equal(document.status.open, undefined)
core.runResponse.result = { state: 'completed', result: 'Queue <ready>' }
command('run')
await setImmediate()
assert.equal(document.status.textContent, 'Queue <ready>')
assert.equal(document.status.open.textContent, t('session_open'))
document.status.open.onclick()
assert.equal(ui.route, 'runtime:' + agent)
assert.equal(ui.refreshed, 3)
assert.equal(writes.splice(0).length, 3)
press({ sxAuto: builtin.routineId })
assert.doesNotMatch(document.form.innerHTML, /data-routine="confirm"/)
assert.match(document.form.innerHTML, /data-routine="edit"/)
ui.data = remote
assert.doesNotMatch(workspace.automations(), /data-sx-auto=""/)
press({ sxAuto: routineId })
assert.doesNotMatch(document.form.innerHTML, /data-routine=/)
ui.data = local
const lead = workspace.chiefBriefing()
assert.match(lead, /New briefing/)
assert.match(lead, /Earlier &amp; linked/)
assert.match(lead, /Queue &lt;ready&gt;/)
assert.match(lead, /Pending only/)
assert.doesNotMatch(lead, /Other assistant|Assistant only|Undelivered|Already collected|Old briefing|Ledger history item/)
assert.equal(lead.split('data-sx-session="' + mine.id + '"').length - 1, 3)
assert.match(workspace.chiefResults(), /Suggestion/)
press({ briefing: '' })
assert.equal(ui.route, 'briefings')
assert.match(stage.innerHTML, /New briefing/)
assert.match(stage.innerHTML, /Old briefing/)
assert.match(stage.innerHTML, /Ledger history item/)
assert.match(stage.innerHTML, /Historic watch/)
assert.ok(stage.innerHTML.includes('data-sx-session="' + team.id + '"'))
assert.ok(stage.innerHTML.includes('data-sx-session="' + mine.id + '"'))
assert.doesNotMatch(stage.innerHTML, /Pending only|Assistant only|Undelivered/)
press({ sxSession: mine.id })
assert.equal(ui.route, 'runtime:' + agent)
workspace.assistantResults()
assert.match(panel.replies, /Queue &lt;ready&gt;/)
assert.match(panel.replies, /Assistant only/)
assert.doesNotMatch(panel.replies, /Other assistant|Pending only|Undelivered/)
press({ sxSession: theirs.id })
workspace.assistantResults()
await setImmediate()
assert.equal(requests.at(-1), '/core/sessions/' + encodeURIComponent(theirs.id))
assert.ok(panel.replies.includes('Session detail ' + theirs.id) && !panel.replies.includes('Session detail ' + mine.id))
core.scopedRoutines = [builtin, pack, { ...routine, updatedAt: 10001 }]
await workspace.openSetup(agent)
assert.equal(ui.refreshed, 4)
console.log('PASS  scoped setup, editor defaults, run feedback, history, assistant detail and stale selection')
