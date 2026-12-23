import assert from 'node:assert/strict'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { createDeskApi } from '../../clients/supamec-web/public/data/desk-api.js'
import { setLanguageMode } from '../../clients/supamec-web/public/i18n.js'
import { createWorkspace } from '../../clients/supamec-web/public/workspace-ui.js'

// Only the native controls used by the settings page. No DOM package or browser.
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const attr = (tag, name) => tag.match(new RegExp(name + '="([^"]*)"'))?.[1]
const button = (tag, dataset) => Object.assign(new EventTarget(), { tag, dataset, click() { this.dispatchEvent(new Event('click')) } })
class Form extends EventTarget {
  set innerHTML(html) {
    this.html = html
    this.alert = { textContent: '' }
    this.inputs = Array.from(html.matchAll(/<input\b[^>]*>/g), ([tag]) => Object.assign(new EventTarget(), {
      name: attr(tag, 'name'), type: attr(tag, 'type'), value: '', checked: false, focus() {},
    }))
    this.submitter = button(html, { sxSourceSubmit: attr(html, 'data-sx-source-submit') })
    this.submitter.value = attr(html, 'value')
  }
  querySelector(selector) {
    if (selector === '[role="alert"]') return this.alert
    if (selector === '[data-sx-source-submit]') return this.submitter
    if (selector === '[data-sx-source-ack]') return this.inputs.find(input => input.type === 'checkbox')
    if (selector === 'input') return this.inputs[0]
    assert.fail(selector)
  }
  querySelectorAll(selector) {
    if (selector === 'button') return [this.submitter]
    if (selector === '[data-sx-source-field]') return this.inputs.filter(input => input.name)
    assert.fail(selector)
  }
  replaceChildren() { this.innerHTML = '' }
  submit() {
    const event = Object.assign(new Event('submit', { cancelable: true }), { submitter: this.submitter })
    this.dispatchEvent(event)
    assert(event.defaultPrevented)
  }
  fill(values) {
    for (const [name, value] of Object.entries(values)) this.inputs.find(input => input.name === name).value = value
  }
}
class Dialog extends EventTarget {
  dataset = {}
  form = new Form()
  dismiss = button('')
  set innerHTML(html) { this.form.innerHTML = html.match(/<form[^>]*>([\s\S]*?)<\/form>/)[1] }
  setAttribute() {}
  querySelector(selector) { return selector === 'form' ? this.form : this.dismiss }
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  remove() {}
}

const storage = []
globalThis.localStorage = { getItem: () => null, setItem: (...args) => storage.push(args) }
globalThis.window = new EventTarget()
globalThis.location = { hash: '', origin: 'https://example.invalid' }
const body = { append(dialog) { this.modal = dialog } }
globalThis.document = Object.assign(new EventTarget(), {
  getElementById: () => null,
  documentElement: { dataset: {} }, body,
  createElement: name => { assert.equal(name, 'dialog'); return new Dialog() },
})
const header = { querySelector: () => null }
const stage = { querySelector: () => null }
const root = {
  actions: [],
  querySelectorAll(selector) {
    if (selector === '[data-sx-dock-show]') { assert(!stage.innerHTML.includes('data-sx-dock-show')); return [] }
    assert.equal(selector, '[data-sx-settings-action]')
    root.actions = Array.from(stage.innerHTML.matchAll(/<button\b[^>]*data-sx-settings-action="(\d+)"[^>]*>/g),
      ([tag, sxSettingsAction]) => button(tag, { sxSettingsAction }))
    return root.actions
  },
}
function click(key) {
  const action = root.actions.find(action => action.tag.includes(key))
  assert(action, key)
  action.click()
}
const install = id => click(`data-sx-source-install="${id}"`)
const confirm = () => {
  const ack = body.modal.form.querySelector('[data-sx-source-ack]')
  assert(ack && !ack.checked && body.modal.form.submitter.disabled)
  ack.checked = true
  ack.dispatchEvent(new Event('change'))
  assert(!body.modal.form.submitter.disabled)
  body.modal.form.submit()
}

const ids = ['slack.user', 'telegram.user', 'feishu.cli', 'feishu.larkagentx', 'dingtalk.dws', 'wechat.reader',
  'wechat.pad', 'wechat.desktop', 'wecom.reader', 'wecom.desktop', 'github.user']
const rows = ids.map(id => ({
  id, name: 'Raw name', platform: id.split('.')[0], connectorId: id.split('.')[0], identity: 'owner',
  capabilities: { history: true, realtime: true, send: !id.endsWith('.reader'), media: true },
  phase: 'available', risk: { level: 'low', note: 'Raw note' }, writeEnabled: false,
}))
const slack = rows[0]
const account = { id: 'fixture-id', label: 'Fixture <account>' }
const sessions = []
const session = kind => ({ id: 'fixture-' + kind, kind, title: 'Fixture ' + kind, scenario: 'work', source: { id: 'slack', label: 'Slack' } })
const requests = []
const posts = []
const replies = []
const transport = { sourceList: () => Response.json({ items: rows }), stream: undefined }
const json = value => Response.json(value)
const step = (source, step, fields, extras) => () => {
  source.phase = 'setup'
  return json({ source, result: { state: 'input_required', step, fields: fields.map(([name, secret]) => ({ name, label: 'Raw field', secret })), ...extras } })
}
const connected = source => () => {
  Object.assign(source, { phase: 'connected', account })
  return json({ source, result: { state: 'connected', account } })
}

globalThis.fetch = async (url, options) => {
  requests.push(url)
  assert(url.startsWith('/core/api/'))
  if (options.method === 'POST') {
    posts.push([url, JSON.parse(options.body)])
    return replies.shift()()
  }
  if (url === '/core/api/health') return json({})
  if (url === '/core/api/sources') return transport.sourceList()
  if (url === '/core/api/sessions') return json({ sessions })
  if (url === '/core/api/apps') return json({ items: [{ id: 'foo', name: 'Fixture app', permissions: [], version: '1', digest: 'abc' }] })
  if (url === '/core/api/events') return new Response(new ReadableStream({ start(controller) { transport.stream = controller } }))
  return new Response(null, { status: 404 })
}
const ui = { route: 'settings' }
const api = await createDeskApi({ getData: () => ui.data })
const renderAll = () => {
  ui.sidebar = workspace.sidebar()
  workspace.renderPage()
}
const refresh = async () => {
  ui.data = await api.apiGet('/desk/bootstrap')
  renderAll()
}
const errors = []
const workspace = createWorkspace({
  ...api, ui, esc, renderAll, refresh, error: message => errors.push(message),
  $: id => ({ 'stage-header': header, 'stage-body': stage, 'stage-wrap': root })[id],
  rtCtrl: {}, avatarHtml: () => '', drawLivingMecCanvases() {},
})
setLanguageMode('zh')
transport.sourceList = () => json({ items: [{ ...slack, id: '..' }] })
await refresh()
assert.match(stage.innerHTML, /正在读取来源/)
await tick()
assert.match(stage.innerHTML, /无法读取来源/)
assert.match(stage.innerHTML, /Fixture app/)
transport.sourceList = () => json({ items: rows })
click('data-sx-sources-retry')
await tick()
for (const id of ids) assert(stage.innerHTML.includes(`data-sx-source="${id}"`))
assert.match(stage.innerHTML, /微信 · 发送（iPad 协议）/)
assert.match(stage.innerHTML, /有账号风险/)
assert.match(stage.innerHTML, /飞书 · 官方命令行/)
assert.match(stage.innerHTML, /企业微信 · 本地读取/)
assert.doesNotMatch(stage.innerHTML, /Raw |source_/)
assert(root.actions.some(action => !action.tag.includes('data-sx-source-')))
for (const id of ['wechat.pad', 'feishu.larkagentx', 'telegram.user']) {
  install(id)
  assert.match(body.modal.form.html, /封号|封禁/)
  body.modal.form.submit()
  body.modal.dismiss.click()
  assert(!body.modal.open)
  assert.equal(posts.length, 0)
}
const tokenStep = step(slack, 'tokens', [['appToken', true], ['userToken', true]], {
  artifact: { name: 'sample.json', mediaType: 'application/json', content: '{"test":"</pre><script>"}', url: 'https://example.invalid/setup' },
})
replies.push(tokenStep)
install('slack.user')
await tick()
assert.deepEqual(posts, [['/core/api/sources/slack.user/install', {}]])
assert.match(body.modal.form.html, /应用级令牌/)
assert.match(body.modal.form.html, /sample.json/)
assert.match(body.modal.form.html, /rel="noopener noreferrer"/)
assert.doesNotMatch(body.modal.form.html, /<script>|Raw field|source_/)
assert(body.modal.form.inputs.every(i => i.type === 'password'))
const values = { userToken: 'FAKE_PRIVATE_USER', appToken: 'FAKE_PRIVATE_APP' }
const fields = body.modal.form.inputs
body.modal.form.fill(values)
replies.push(() => Response.json({ error: values.userToken }, { status: 401 }))
body.modal.form.submit()
body.modal.form.submit()
assert(fields.every(input => !input.value))
await tick()
assert.equal(posts.length, 2)
assert.deepEqual(posts.at(-1), ['/core/api/sources/slack.user/install', { step: 'tokens', ...values }])
assert.match(body.modal.form.alert.textContent, /验证未通过/)
assert.doesNotMatch(JSON.stringify([body.modal.form.alert.textContent, ui, stage.innerHTML, storage, errors]), /FAKE_PRIVATE_/)
replies.push(() => { sessions.push(session('person')); return connected(slack)() })
body.modal.form.fill(values)
body.modal.form.submit()
await tick()
assert(!body.modal.open)
workspace.settings('sources')
await tick()
assert.match(stage.innerHTML, /Fixture &lt;account&gt;/)
assert.match(stage.innerHTML, /发送未启用/)
workspace.settings('market')
await tick()
assert.match(ui.sidebar, /data-sx-session="fixture-person"/)
const stop = api.watch(refresh)
await delay(900)
const initialRevision = ui.data.workspace.sessions.find(row => row.id === 'fixture-person').eventRevision
assert.equal(initialRevision, 1, 'Refresh the catalog when first connected')
sessions.push(session('group'))
transport.stream.enqueue(new TextEncoder().encode('event: session.updated\ndata: {"id":"fixture-group"}\n\n'))
await delay(400)
transport.stream.enqueue(new TextEncoder().encode('event: session.updated\ndata: {"id":"fixture-person"}\n\n'))
await delay(450)
assert.match(ui.sidebar, /data-sx-session="fixture-group"/)
assert.equal(ui.data.workspace.sessions.find(row => row.id === 'fixture-person').eventRevision, initialRevision + 1)
assert.equal(requests.filter(path => path === '/core/api/events').length, 1)
const beforeGap = ui.data.workspace.sessions.find(row => row.id === 'fixture-person')
transport.stream.close()
await delay(3000)
stop()
transport.stream.close()
assert.equal(requests.filter(path => path === '/core/api/events').length, 2)
const afterGap = ui.data.workspace.sessions.find(row => row.id === 'fixture-person')
assert.equal(afterGap.updatedAt, beforeGap.updatedAt)
assert.notEqual(afterGap.eventRevision, beforeGap.eventRevision, 'Force a fresh detail read across event stream gaps')
console.log('PASS Chinese catalog, local install, cleared inputs, safe retry, immediate sidebar and SSE history')

workspace.settings('sources')
await tick()
assert.match(stage.innerHTML, /工作场景在用 · 产生了 1 个人、1 个群的会话/)
setLanguageMode('en')
workspace.settings('sources')
await tick()
assert.match(stage.innerHTML, /Used by Work · produced sessions for 1 person and 1 group/)
const disconnect = () => click('data-sx-source-disconnect="slack.user"')
disconnect()
assert.match(body.modal.form.html, /cannot be undone/)
body.modal.dismiss.click()
assert.equal(posts.length, 3)
disconnect()
slack.account = { id: 'other', label: 'Other' }
await refresh()
await tick()
body.modal.form.submit()
assert.match(body.modal.form.alert.textContent, /source has changed/)
assert.equal(posts.length, 3)
body.modal.dismiss.click()
disconnect()
replies.push(() => {
  slack.phase = 'available'
  delete slack.account
  sessions.length = 0
  return json({ source: slack })
})
body.modal.form.submit()
await tick()
assert.deepEqual(posts.at(-1), ['/core/api/sources/slack.user/disconnect', {}])
assert.doesNotMatch(ui.sidebar, /fixture-group|fixture-person/)
assert.match(stage.innerHTML, /No connected accounts/)

workspace.settings('market')
await tick()
assert.match(stage.innerHTML, /WeCom · desktop automation/)
assert.match(stage.innerHTML, /Feishu · full data/)
assert.match(stage.innerHTML, /Account risk/)
assert.doesNotMatch(stage.innerHTML, /Raw |source_|[\u4e00-\u9fff]/)
const telegram = rows[1]
replies.push(step(telegram, 'credentials', [['apiId', false], ['apiHash', true], ['phone', false]]),
  step(telegram, 'code', [['code', true]]), step(telegram, 'password', [['password', true]]), connected(telegram))
install('telegram.user')
assert.match(body.modal.form.html, /permanent ban/)
assert.equal(posts.length, 4)
confirm()
await tick()
assert.deepEqual(posts.at(-1), ['/core/api/sources/telegram.user/install', {}])
for (const [name, text, values] of [
  ['credentials', /Phone number/, { apiId: '10', apiHash: 'FAKE_PRIVATE_HASH', phone: 'fixture' }],
  ['code', /Login code/, { code: 'FAKE_PRIVATE_CODE' }],
  ['password', /Two-step verification password/, { password: ' FAKE_PRIVATE_PASSWORD ' }],
]) {
  assert.match(body.modal.form.html, text)
  body.modal.form.fill(values)
  const inputs = body.modal.form.inputs
  body.modal.form.submit()
  await tick()
  assert(inputs.every(input => !input.value))
  assert.deepEqual(posts.at(-1), ['/core/api/sources/telegram.user/install', { step: name, ...values }])
}
assert(!body.modal.open)
assert.doesNotMatch(JSON.stringify([ui, storage, stage, errors]), /FAKE_PRIVATE_/)
replies.push(step(rows[10], 'connect', [['token', true]]), connected(rows[10]))
install('github.user')
await tick()
assert.match(body.modal.form.html, /GitHub token \(optional\)/)
assert.doesNotMatch(body.modal.form.html, / required/)
body.modal.form.submit()
await tick()
assert.deepEqual(posts.at(-1), ['/core/api/sources/github.user/install', { step: 'connect', token: '' }])
const pending = Promise.withResolvers()
replies.push(() => pending.promise)
install('wechat.pad')
confirm()
body.modal.dismiss.click()
pending.resolve(step(rows[6], 'scan', [])())
await tick()
assert(!body.modal.open)
const count = posts.length
install('wechat.pad')
assert(!body.modal.form.inputs[0].checked)
body.modal.dismiss.click()
assert.equal(posts.length, count)
replies.push(() => Response.json({ error: 'FAKE_PRIVATE_DIAGNOSTIC' }, { status: 403 }))
install('feishu.larkagentx')
confirm()
await tick()
assert.match(body.modal.form.alert.textContent, /Access denied/)
assert.equal(body.modal.form.inputs[0].checked, false)
assert(body.modal.form.submitter.disabled)
body.modal.form.submit()
assert.equal(posts.length, count + 1)
body.modal.dismiss.click()

rows[2].phase = 'connecting'
rows[3].phase = 'disconnecting'
Object.assign(rows[4], { phase: 'failed', reason: 'transport' })
await refresh()
await tick()
assert.match(stage.innerHTML, /Connecting…/)
assert.match(stage.innerHTML, /Disconnecting…/)
assert.match(stage.innerHTML, /Cannot reach the service/)
assert.doesNotMatch(stage.innerHTML, /data-sx-source-install="feishu\./)
assert.match(stage.innerHTML, /data-sx-source-install="dingtalk.dws"/)
replies.push(step(rows[4], 'login', [['accountId', false]], {
  hint: 'Go <now>', artifact: { name: 'example', mediaType: 'text/plain', content: '<img>', url: 'javascript:void(0)' },
}))
install('dingtalk.dws')
await tick()
assert.match(body.modal.form.html, /Go &lt;now&gt;/)
assert.doesNotMatch(body.modal.form.html, /<img>|javascript:/)
body.modal.form.fill({ accountId: 'FAKE_PRIVATE_ACCOUNT' })
const previous = body.modal.form.inputs[0]
await refresh()
await tick()
assert.equal(body.modal.form.inputs[0].value, 'FAKE_PRIVATE_ACCOUNT')
body.modal.dismiss.click()
assert.equal(previous.value, '')

const appButton = root.actions.find(action => !action.tag.includes('data-sx-source-'))
appButton.click()
assert.match(body.modal.form.html, /foo/)
assert.match(body.modal.form.html, /abc/)
replies.push(() => json({}))
body.modal.form.submit()
await tick()
assert.deepEqual(posts.at(-1), ['/core/api/apps/foo/install', { digest: 'abc' }])
assert(!body.modal.open)
const reads = requests.filter(path => path === '/core/api/sources').length
const writes = posts.length
ui.data.connection.mode = 'remote'
for (const tab of ['market', 'sources', 'assistants', 'models', 'more', 'eager']) {
  workspace.settings(tab)
  assert.doesNotMatch(stage.innerHTML, /data-sx-settings-action|data-sx-source-(install|disconnect)/)
}
ui.data.connection.mode = 'local'
ui.data.workspace.sources = [{ name: ['演示来源', 'Demo source'], on: true, can: ['只读', 'Read only'] }]
ui.data.workspace.settings.accounts = [{ name: ['演示来源', 'Demo source'], who: 'Demo account', made: 'Demo session' }]
workspace.settings('market')
await tick()
assert.match(stage.innerHTML, /Demo source/)
assert.doesNotMatch(stage.innerHTML, /data-sx-source-install/)
workspace.settings('sources')
assert.match(stage.innerHTML, /Demo account/)
assert.equal(requests.filter(path => path === '/core/api/sources').length, reads)
assert.equal(posts.length, writes)
assert(!requests.some(path => path.includes('connectors')))
assert.equal(replies.length, 0)
assert.deepEqual(errors, [])
console.log('PASS English, Telegram steps, GitHub optional token, confirmation, stale account, phases, app grant, remote and demo')
