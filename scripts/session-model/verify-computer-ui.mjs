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

let modal, form, content, status, refresh, summary
function dialog() {
  modal = new Control()
  const close = new Control()
  status = new Control()
  refresh = new Control()
  content = new Control()
  form = Object.assign(new Control(), {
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
  return modal
}

const appId = 'org.example.Editor'
let data = { provider: 'mac', available: true, allowlist: [], pending: [] }
const calls = []
let read = () => structuredClone(data)
let decide
let task
const ctx = {
  ...view, esc, text: esc, eagerBar: () => '', state: { settingsTab: 'eager' },
  ui: { route: 'settings', data: { connection: { mode: 'local' } } },
  run: fn => { task = fn() },
  async apiGet(path) {
    calls.push(['GET', path])
    return read()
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
    return decide(body)
  },
}

let buttons, actions
globalThis.document = {
  documentElement: { dataset: {} }, body: { append() {} }, createElement: dialog,
  // No privacy veil is open, so dialogs show at once (session-view.js whenRevealed).
  getElementById: () => null,
  querySelector: key => key === '[data-sx-computer-summary]' ? summary : buttons[key.match(/="(\w+)"/)?.[1]],
}

async function render() {
  ctx.ws = settingsData({ policy: { cells: ['scenario.acme.publish', 'computer_use', 'draft'].map(action =>
    ({ action, audience: 'self', level: 'ask' })) } })
  const page = settingsPage(ctx)
  summary = new Control()
  buttons = {}
  actions = [...page.body.matchAll(/<button[^>]*data-sx-settings-action="(\d+)"[^>]*>/g)].map(([tag, index]) => {
    const button = new Control()
    button.dataset.sxSettingsAction = index
    const panel = tag.match(/data-sx-computer="(\w+)"/)?.[1]
    if (panel) buttons[panel] = button
    return button
  })
  page.bind({ querySelector: document.querySelector, querySelectorAll: selector => selector === '[data-sx-settings-action]' ? actions : [] })
  await tick()
  return page.body
}

async function open(panel) {
  buttons[panel].click()
  await task
  assert.equal(modal.open, true)
}

async function add(value) {
  form.elements.appId.value = value
  const event = new Event('submit', { cancelable: true })
  form.onsubmit(event)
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
assert.match(summary.textContent, /Mac.*Available/)
const write = ctx.apiWrite
for (const [i, action] of [[1, 'computer_use']]) {
  let saved
  ctx.apiWrite = async (...args) => { saved = args }
  ctx.refresh = async () => {}
  actions[i].click()
  await task
  form.elements.level = { value: 'draft' }
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  await task
  assert.deepEqual(saved, ['PUT', '/core/policy/autonomy', { action, audience: 'self', level: 'draft' }])
}
ctx.apiWrite = write
await open('settings')
assert.match(content.html, /signed helper/)
assert.match(content.html, /screen capture and input/)
assert.doesNotMatch(content.html, /data-approve|data-reject/)
await add('bad id')
assert.equal(calls.length, 2)
await add('org.example.Blocked')
assert.match(status.textContent, /cannot access/)
assert.equal(form.elements.appId.value, 'org.example.Blocked')
await add('org.example.Unchanged')
assert.match(status.textContent, /Could not confirm/)
assert.equal(content.remove.length, 0)
await add(` ${appId} `)
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { appId, allowed: true }])
assert.match(content.html, /org\.example\.Editor/)
assert.equal(document.activeElement, form.elements.appId)
assert.deepEqual(document.activeElement.focusOptions, { preventScroll: true })
const count = calls.length
await add(appId)
assert.equal(calls.length, count)
content.scrollTop = 37
const previous = structuredClone(data)
const slowRead = Promise.withResolvers()
read = () => slowRead.promise
await render()
read = () => structuredClone(data)
await content.provider.click()
slowRead.resolve(previous)
await tick()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { provider: 'freefall' }])
assert.match(summary.textContent, /Freefall.*Unavailable/)
assert.doesNotMatch(content.html, /badge-green/)
assert.equal(content.scrollTop, 37)
assert.equal(form.elements.appId.value, appId)
await content.provider.click()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { provider: 'mac' }])
await content.remove[0].click()
assert.deepEqual(calls.at(-1), ['PUT', '/core/computer', { appId, allowed: false }])
assert.equal(content.remove.length, 0)
await add(appId)
const delayed = Promise.withResolvers()
ctx.apiWrite = async (...args) => { await delayed.promise; return write(...args) }
const saving = content.provider.click()
modal.close()
assert.equal(document.activeElement, buttons.settings)
delayed.resolve()
await saving
await tick()
assert.match(summary.textContent, /Freefall.*Unavailable/)
ctx.apiWrite = write
await open('settings')
await content.provider.click()
modal.close()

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
assert.match(content.html, /&lt;img src=x&gt;\\nhello\\u202e/)
assert.match(content.html, /commitment.*&lt;unsafe&gt;/s)
assert.match(content.html, /Click element 0.*Press return.*Scroll down.*2\.5.*Read window contents/s)
assert.doesNotMatch(content.html, /<img|<unsafe>|name="appId"|type="submit"|type="text"|<textarea/)
assert.equal(content.cards.at(-1).approve.disabled, true)
const [first, second] = content.cards
const pendingCalls = calls.length
await first.approve.click()
assert.equal(calls.length, pendingCalls)
first.ack.checked = true
first.ack.onchange()
assert.equal(first.approve.disabled, false)
assert.equal(second.approve.disabled, true)
const response = Promise.withResolvers()
decide = () => response.promise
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
assert.match(status.textContent, /confirmed/)
assert.equal(document.activeElement, content.cards[0])
assert.deepEqual(document.activeElement.focusOptions, { preventScroll: true })
assert.equal(content.cards[0].ack.checked, false)
decide = () => { data.pending.shift(); return { state: 'denied' } }
await content.cards[0].reject.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-1', version: 12, decision: 'reject' }])
assert.match(status.textContent, /denied/)
decide = () => { data.pending[0].version++; throw { status: 409 } }
await content.cards[0].approve.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-2', version: 13, decision: 'approve' }])
assert.match(status.textContent, /changed/)
decide = () => { data.pending.shift(); return { state: 'unknown' } }
await content.cards[0].approve.click()
assert.deepEqual(calls.at(-2), ['POST', '/core/computer/decisions', { id: 'req-2', version: 14, decision: 'approve' }])
assert.match(status.textContent, /unknown/)
data.available = false
data.provider = 'freefall'
refresh.focus()
await refresh.click()
assert.equal(document.activeElement, refresh)
assert.match(content.html, /screen capture and input/)
assert.ok(content.cards.length > 0)
assert.ok(content.cards.every(card => card.approve.disabled))
data.provider = 'mac'
data.available = true
data.allowlist = []
await refresh.click()
assert.ok(content.cards.every(card => card.approve.disabled))
data.allowlist = [appId]
await refresh.click()
const before = calls.length
const stale = content.cards[0]
ctx.ui.data.connection.mode = 'remote'
await stale.approve.click()
await stale.reject.click()
await refresh.click()
assert.equal(calls.length, before)
assert.equal(modal.open, false)
ctx.ui.data.connection.mode = 'local'
setLanguageMode('zh')
await render()
assert.match(summary.textContent, /3 项待审批/)
await open('pending')
assert.match(content.html, /向下滚动 2\.5 页/)
read = () => ({ ...data, pending: [data.pending[0], data.pending[0]] })
await refresh.click()
assert.equal(content.cards.length, 0)
assert.match(status.textContent, /无法读取/)
read = () => ({ ...data, pending: [] })
await refresh.click()
assert.match(content.html, /没有待审批/)
modal.close()
setLanguageMode('en')
read = () => ({ ...data, pending: [proposal({ kind: 'scroll', direction: 'up', amount: 1 }, 5)] })
await open('pending')
assert.match(content.html, /Scroll up one page/)
read = () => { throw new Error('private details') }
await refresh.click()
assert.equal(content.cards.length, 0)
assert.match(status.textContent, /Could not load/)
assert.doesNotMatch(status.textContent, /private details/)
modal.close()
setLanguageMode('zh')
const late = Promise.withResolvers()
read = () => late.promise
buttons.pending.click()
modal.close()
late.resolve(data)
await task
assert.equal(content.cards.length, 0)
assert.ok(calls.every(([method, path]) => path === (method === 'POST' ? '/core/computer/decisions' : '/core/computer')))
assert.equal(calls.filter(([method]) => method === 'POST').length, 4)
assert.equal(t('computer_pending'), '待审批动作')
console.log('Computer UI verified with fake calls: local access, matrix, settings, approvals, failures, focus and both locales.')
