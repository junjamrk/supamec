import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'

const web = new URL('../../clients/supamec-web/public/', import.meta.url)
globalThis.fetch = () => assert.fail('Unexpected network request')
const { settingsData, settingsPage } = await import(new URL('settings-ui.js', web))
const view = await import(new URL('session-view.js', web))
const { setLanguageMode, t } = await import(new URL('i18n.js', web))
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

class Control extends EventTarget {
  style = {}
  dataset = {}
  scrollTop = 0
  isConnected = true
  focus(options) { document.activeElement = this; this.focusOptions = options }
  click() { this.dispatchEvent(new Event('click')); return this.onclick?.() }
}

function dialog() {
  const modal = new Control()
  const close = new Control()
  const status = new Control()
  const refresh = new Control()
  const content = new Control()
  const form = Object.assign(new Control(), {
    elements: {},
    querySelectorAll: () => [],
    querySelector: key => ({ '[role="status"]': status, '[data-refresh]': refresh, '[data-content]': content })[key],
  })
  Object.defineProperty(content, 'innerHTML', {
    set(html) {
      this.html = html
      for (const el of [...(this.cards ?? []), form.elements.appId]) if (el) el.isConnected = false
      form.elements.appId = html.includes('name="appId"') ? new Control() : undefined
      this.provider = new Control()
      this.provider.dataset.provider = html.match(/data-provider="(\w+)"/)?.[1]
      this.remove = [...html.matchAll(/data-remove=/g)].map(() => new Control())
      this.cards = [...html.matchAll(/<article\b.*?<\/article>/gs)].map(([body]) => {
        const card = new Control()
        card.ack = body.includes('data-ack') ? new Control() : null
        card.approve = new Control()
        card.approve.disabled = /data-approve[^>]*disabled/.test(body)
        card.reject = new Control()
        card.querySelector = key => ({ '[data-ack]': card.ack, '[data-approve]': card.approve, '[data-reject]': card.reject })[key]
        return card
      })
    },
  })
  content.replaceChildren = () => { content.innerHTML = '' }
  content.querySelector = key => key === '[data-provider]' ? content.provider : null
  content.querySelectorAll = key => key === '[data-proposal]' ? content.cards : content.remove
  modal.querySelector = key => key === 'form' ? form : close
  modal.setAttribute = () => {}
  modal.showModal = () => { modal.open = true }
  modal.remove = () => { modal.isConnected = false }
  modal.close = () => { modal.open = false; modal.dispatchEvent(new Event('close')) }
  return Object.assign(modal, { form, content, status, refresh })
}

const appId = 'org.example.Editor'
const data = { provider: 'mac', available: true, allowlist: [], pending: [] }
const calls = []
const ctx = {
  read: () => structuredClone(data),
  ...view, esc, text: esc, eagerBar: () => '', state: { settingsTab: 'eager' },
  ui: { route: 'settings', data: { connection: { mode: 'local' } } },
  run: fn => { ctx.task = fn() },
  async apiGet(path) {
    calls.push(['GET', path])
    return ctx.read()
  },
  async apiWrite(method, path, body) {
    calls.push([method, path, body])
    if (body.appId === 'org.example.Blocked') throw { status: 403 }
    if (body.appId === 'org.example.Unchanged') return structuredClone(data)
    if (body.provider) Object.assign(data, { provider: body.provider, available: body.provider === 'mac' })
    else if (body.allowed) data.allowlist.push(body.appId)
    else data.allowlist = data.allowlist.filter(id => id !== body.appId)
    return structuredClone(data)
  },
  async apiPost(path, body) {
    calls.push(['POST', path, body])
    return ctx.decide(body)
  },
}

globalThis.document = {
  documentElement: { dataset: {} }, body: { append() {} },
  createElement() { this.modal = dialog(); return this.modal },
  // No privacy veil is open, so dialogs show at once (session-view.js whenRevealed).
  getElementById: () => null,
  querySelector: key => key === '[data-sx-computer-summary]' ? document.summary : document.buttons[key.match(/="(\w+)"/)?.[1]],
}

async function render() {
  ctx.ws = settingsData({ policy: { cells: ['scenario.acme.publish', 'computer_use', 'draft'].map(action =>
    ({ action, audience: 'self', level: 'ask' })) } })
  const page = settingsPage(ctx)
  document.summary = new Control()
  document.buttons = {}
  document.actions = [...page.body.matchAll(/<button[^>]*data-sx-settings-action="(\d+)"[^>]*>/g)].map(([tag, index]) => {
    const button = new Control()
    button.dataset.sxSettingsAction = index
    const panel = tag.match(/data-sx-computer="(\w+)"/)?.[1]
    if (panel) document.buttons[panel] = button
    return button
  })
  page.bind({ querySelector: document.querySelector, querySelectorAll: selector => selector === '[data-sx-settings-action]' ? document.actions : [] })
  await tick()
  return page.body
}

async function open(panel) {
  document.buttons[panel].click()
  await ctx.task
  assert.equal(document.modal.open, true)
}

async function add(value) {
  document.modal.form.elements.appId.value = value
  const event = new Event('submit', { cancelable: true })
  document.modal.form.onsubmit(event)
  assert.equal(event.defaultPrevented, true)
  await tick()
}

setLanguageMode('en')
ctx.state.settingsTab = 'more'
assert.doesNotMatch(await render(), /data-sx-computer/)
ctx.state.settingsTab = 'eager'
for (const mode of ['remote', undefined]) {
  ctx.ui.data.connection.mode = mode
  assert.doesNotMatch(await render(), /data-sx-computer/)
}
assert.deepEqual(calls, [])
ctx.ui.data.connection.mode = 'local'
const page = await render()
// Pack actions are listed on their own and set from their session's bar; the table holds Core's own actions.
assert.match(page, /Drafting.*?Computer use/s)
assert.match(page, /acme · publish/)
assert.deepEqual(calls, [['GET', '/core/computer']])
assert.match(document.summary.textContent, /Mac.*Available/)
const write = ctx.apiWrite
async function verifyAction(i, action) {
  let saved
  ctx.apiWrite = async (...args) => { saved = args }
  ctx.refresh = async () => {}
  document.actions[i].click()
  await ctx.task
  document.modal.form.elements.level = { value: 'draft' }
  document.modal.form.dispatchEvent(new Event('submit', { cancelable: true }))
  await ctx.task
  assert.deepEqual(saved, ['PUT', '/core/policy/autonomy', { action, audience: 'self', level: 'draft' }])
}
await verifyAction(1, 'computer_use')
ctx.apiWrite = write
await open('settings')
assert.match(document.modal.content.html, /signed helper/)
assert.match(document.modal.content.html, /screen capture and input/)
assert.doesNotMatch(document.modal.content.html, /data-approve|data-reject/)
await add('bad id')
assert.equal(calls.length, 2)
await add('org.example.Blocked')
assert.match(document.modal.status.textContent, /cannot access/)
assert.equal(document.modal.form.elements.appId.value, 'org.example.Blocked')
await add('org.example.Unchanged')
assert.match(document.modal.status.textContent, /Could not confirm/)
assert.equal(document.modal.content.remove.length, 0)
await add(` ${appId} `)
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { appId, allowed: true }])
assert.match(document.modal.content.html, /org\.example\.Editor/)
assert.equal(document.activeElement, document.modal.form.elements.appId)
assert.deepEqual(document.activeElement.focusOptions, { preventScroll: true })
const count = calls.length
await add(appId)
assert.equal(calls.length, count)
document.modal.content.scrollTop = 37
const previous = structuredClone(data)
const slowRead = Promise.withResolvers()
ctx.read = () => slowRead.promise
await render()
ctx.read = () => structuredClone(data)
await document.modal.content.provider.click()
slowRead.resolve(previous)
await tick()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { provider: 'freefall' }])
assert.match(document.summary.textContent, /Freefall.*Unavailable/)
assert.doesNotMatch(document.modal.content.html, /badge-green/)
assert.equal(document.modal.content.scrollTop, 37)
assert.equal(document.modal.form.elements.appId.value, appId)
await document.modal.content.provider.click()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { provider: 'mac' }])
await document.modal.content.remove[0].click()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { appId, allowed: false }])
assert.equal(document.modal.content.remove.length, 0)
await add(appId)
const delayed = Promise.withResolvers()
ctx.apiWrite = async (...args) => { await delayed.promise; return write(...args) }
const saving = document.modal.content.provider.click()
document.modal.close()
assert.equal(document.activeElement, document.buttons.settings)
delayed.resolve()
await saving
await tick()
assert.match(document.summary.textContent, /Freefall.*Unavailable/)
ctx.apiWrite = write
await open('settings')
await document.modal.content.provider.click()
document.modal.close()

const proposal = (action, index) => ({
  appId, action, id: 'req-' + index, version: 11 + index, createdAt: 1_800_000_000_000,
  redLines: index < 2 ? ['commitment', '<unsafe>'] : [],
})
data.pending = [
  { kind: 'type', text: '<img src=x>\nhello\u202e' },
  { kind: 'click', index: 0 },
  { kind: 'press', key: 'return' },
  { kind: 'scroll', direction: 'down', amount: 2.5 },
  { kind: 'observe' },
  { kind: 'other' },
].map(proposal)
await open('pending')
assert.match(document.modal.content.html, /&lt;img src=x&gt;\\nhello\\u202e/)
assert.match(document.modal.content.html, /commitment.*&lt;unsafe&gt;/s)
assert.match(document.modal.content.html, /Click element 0.*Press return.*Scroll down.*2\.5.*Read window contents/s)
assert.doesNotMatch(document.modal.content.html, /<img|<unsafe>|name="appId"|type="submit"|type="text"|<textarea/)
assert.equal(document.modal.content.cards.at(-1).approve.disabled, true)
const [first, second] = document.modal.content.cards
const pendingCalls = calls.length
await first.approve.click()
assert.equal(calls.length, pendingCalls)
first.ack.checked = true
first.ack.onchange()
assert.equal(first.approve.disabled, false)
assert.equal(second.approve.disabled, true)
const response = Promise.withResolvers()
ctx.decide = () => response.promise
const approved = first.approve.click()
await first.approve.click()
await second.reject.click()
assert.equal(calls.length, pendingCalls + 1)
assert.deepEqual(calls.at(-1), ['POST', '/core/computer/decisions', {
  id: 'req-0', version: 11, decision: 'approve', acknowledgedRedLines: true,
}])
data.pending.shift()
response.resolve({ state: 'confirmed' })
await approved
assert.match(document.modal.status.textContent, /confirmed/)
assert.equal(document.activeElement, document.modal.content.cards[0])
assert.deepEqual(document.activeElement.focusOptions, { preventScroll: true })
assert.equal(document.modal.content.cards[0].ack.checked, false)
ctx.decide = () => { data.pending.shift(); return { state: 'denied' } }
await document.modal.content.cards[0].reject.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-1', version: 12, decision: 'reject' }])
assert.match(document.modal.status.textContent, /denied/)
ctx.decide = () => { data.pending[0].version++; throw { status: 409 } }
await document.modal.content.cards[0].approve.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-2', version: 13, decision: 'approve' }])
assert.match(document.modal.status.textContent, /changed/)
ctx.decide = () => { data.pending.shift(); return { state: 'unknown' } }
await document.modal.content.cards[0].approve.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-2', version: 14, decision: 'approve' }])
assert.match(document.modal.status.textContent, /unknown/)
data.available = false
data.provider = 'freefall'
document.modal.refresh.focus()
await document.modal.refresh.click()
assert.equal(document.activeElement, document.modal.refresh)
assert.match(document.modal.content.html, /screen capture and input/)
assert.ok(document.modal.content.cards.length > 0)
assert.ok(document.modal.content.cards.every(card => card.approve.disabled))
data.provider = 'mac'
data.available = true
data.allowlist = []
await document.modal.refresh.click()
assert.ok(document.modal.content.cards.every(card => card.approve.disabled))
data.allowlist = [appId]
await document.modal.refresh.click()
const before = calls.length
const stale = document.modal.content.cards[0]
ctx.ui.data.connection.mode = 'remote'
await stale.approve.click()
await stale.reject.click()
await document.modal.refresh.click()
assert.equal(calls.length, before)
assert.equal(document.modal.open, false)
ctx.ui.data.connection.mode = 'local'
setLanguageMode('zh')
await render()
assert.match(document.summary.textContent, /3 项待审批/)
await open('pending')
assert.match(document.modal.content.html, /向下滚动 2\.5 页/)
ctx.read = () => ({ ...data, pending: [data.pending[0], data.pending[0]] })
await document.modal.refresh.click()
assert.equal(document.modal.content.cards.length, 0)
assert.match(document.modal.status.textContent, /无法读取/)
ctx.read = () => ({ ...data, pending: [] })
await document.modal.refresh.click()
assert.match(document.modal.content.html, /没有待审批/)
document.modal.close()
setLanguageMode('en')
ctx.read = () => ({ ...data, pending: [proposal({ kind: 'scroll', direction: 'up', amount: 1 }, 5)] })
await open('pending')
assert.match(document.modal.content.html, /Scroll up one page/)
ctx.read = () => { throw new Error('private details') }
await document.modal.refresh.click()
assert.equal(document.modal.content.cards.length, 0)
assert.match(document.modal.status.textContent, /Could not load/)
assert.doesNotMatch(document.modal.status.textContent, /private details/)
document.modal.close()
setLanguageMode('zh')
const late = Promise.withResolvers()
ctx.read = () => late.promise
document.buttons.pending.click()
document.modal.close()
late.resolve(data)
await ctx.task
assert.equal(document.modal.content.cards.length, 0)
assert.ok(calls.every(([method, path]) => path === (method === 'POST' ? '/core/computer/decisions' : '/core/computer')))
assert.equal(calls.filter(([method]) => method === 'POST').length, 4)
assert.equal(t('computer_pending'), '待审批动作')
console.log('Computer UI verified with fake calls: local access, matrix, settings, approvals, failures, focus and both locales.')
