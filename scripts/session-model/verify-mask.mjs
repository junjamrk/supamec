import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { mock } from 'node:test'
import { until } from './demo-driver.mjs'

const web = new URL('../../clients/supamec-web/public/', import.meta.url)
class TestWindow extends EventTarget {
  nodes = new Map()
  modals = []
  intervals = new Set()
  observations = []
  now = 10000
  prompts = 0
}
globalThis.window = new TestWindow()
const { nodes, modals, intervals, observations } = window

class Element extends EventTarget {
  constructor(tag, id, classes = '') {
    super()
    this.id = id
    this.tagName = tag.toUpperCase()
    this.dataset = {}
    this.style = { setProperty() {} }
    this.open = false
    const tokens = new Set(classes.split(' '))
    this.classList = {
      add: key => tokens.add(key), remove: key => tokens.delete(key), contains: key => tokens.has(key),
      toggle: (key, on) => on ? tokens.add(key) : tokens.delete(key),
    }
    this.fields = new Map()
  }
  querySelector(key) {
    if (!this.fields.has(key)) this.fields.set(key, new Element('div'))
    return this.fields.get(key)
  }
  querySelectorAll() { return [] }
  closest(selector) { return selector === 'button' && this.tagName === 'BUTTON' ? this : null }
  setAttribute(key, value) { this[key] = value }
  append() {}
  remove() {}
  replaceChildren() {}
  focus() { document.activeElement = this }
  showModal() {
    assert.equal(this.tagName, 'DIALOG')
    if (this.open) return
    this.opener = document.activeElement
    this.open = true
    modals.push(this)
    this.autofocus?.focus()
  }
  close() {
    if (!this.open) return
    this.open = false
    modals.splice(modals.indexOf(this), 1)
    this.opener?.focus()
    this.dispatchEvent(new Event('close'))
  }
}

const $ = id => nodes.get(id)
function readNodes(html) {
  for (const [, tag, id, attrs] of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"([^>]*)>/g)) {
    nodes.set(id, new Element(tag, id, attrs.match(/class="([^"]+)"/)?.[1]))
  }
}
const html = readFileSync(new URL('index.html', web), 'utf8')
readNodes(html)
const veil = $('privacy-veil')
const reveal = $('btn-privacy-off')
if (/<dialog[^>]*id="privacy-veil"[^>]*>[^]*?<button[^>]*id="btn-privacy-off"[^>]*autofocus/.test(html)) veil.autofocus = reveal
globalThis.document = Object.assign(new Element('document'), {
  documentElement: new Element('html'), body: new Element('body'),
  getElementById: $, createElement: tag => new Element(tag), hasFocus: () => true,
  querySelector: selector => selector === 'dialog[open]' ? modals.at(-1) : null,
})
globalThis.localStorage = { getItem: () => null, setItem() {} }
globalThis.Image = class {}
globalThis.fetch = () => assert.fail('Network disabled')
globalThis.setInterval = callback => { intervals.add(callback); return callback }
globalThis.clearInterval = callback => intervals.delete(callback)
globalThis.setTimeout = (callback, ms) => { if (ms === 200) observations.push(callback) }
const realNow = Date.now
Date.now = () => window.now
Object.defineProperty(globalThis, 'performance', { value: { now: () => window.now } })
window.confirm = () => { window.prompts++; return true }

registerHooks({
  load(url, context, next) {
    assert(url.startsWith(web.href), 'Unexpected module ' + url)
    if (url === new URL('data/desk-api.js', web).href) return {
      format: 'module', shortCircuit: true,
      source: 'export const createDeskApi = hooks => ({ ...hooks, apiGet: async () => { throw Error("offline") }, watch() {} }); export const confirmRedLinesWithDialog = () => Promise.resolve(window.confirm())',
    }
    const result = next(url, context)
    if (url === new URL('app.js', web).href) result.source += '\nexport { ui, deskApi, privacyBtnHtml, bindStageChrome, showUndo, profileCtrl, workspace }'
    return result
  },
})
const { ui, deskApi, privacyBtnHtml, bindStageChrome, showUndo, profileCtrl, workspace } = await import(new URL('app.js', web))
const { settingsModal } = await import(new URL('settings-ui.js', web))
const { bindVisibleCard, reviewDelivery } = await import(new URL('session-delivery.js', web))
readNodes(privacyBtnHtml())
bindStageChrome()
const lock = () => $('btn-privacy').onclick()
const tick = ms => {
  window.now += ms
  for (const fn of intervals) fn()
}
function key(key, mods = {}) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...mods })
  document.dispatchEvent(event)
  return event.defaultPrevented
}
const paletteHidden = () => $('modal-palette').classList.contains('hidden')
const commit = mock.fn()
showUndo('Private', commit)
tick(1500)
lock()
key('k', { metaKey: true })
tick(6000)
const locked = { top: modals.at(-1)?.id ?? null, paletteHidden: paletteHidden(), commits: commit.mock.callCount() }
console.log(JSON.stringify(locked))
assert.deepEqual(locked, { top: 'privacy-veil', paletteHidden: true, commits: 0 })
assert.equal(ui.privacy, true)
assert.equal(veil.classList.contains('hidden'), false)
assert.equal(document.activeElement, reveal)
assert.equal(veil.dispatchEvent(new Event('cancel', { cancelable: true })), false)
assert.equal(key('Enter', { metaKey: true }), true)
assert.equal(key('Enter', { repeat: true }), true)
assert.equal(key('1', { ctrlKey: true }), true)
assert.equal(key('Tab'), false)
assert.equal(key('Enter'), false)
assert.equal(key(' '), false)
assert.equal($('undo-bar').style.width, '70%')
reveal.onclick()
assert.equal(ui.privacy, false)
tick(3499)
assert.equal(commit.mock.callCount(), 0)
tick(1)
assert.equal(commit.mock.callCount(), 1)
await Promise.resolve()
assert.equal(ui.undoAction, null)
const cancel = mock.fn()
lock()
showUndo('Later', commit, cancel)
window.now += 9000
reveal.onclick()
tick(100)
assert.equal($('undo-bar').style.width, '98%')
$('undo-btn').onclick()
tick(5000)
assert.deepEqual([commit.mock.callCount(), cancel.mock.callCount()], [1, 1])
Date.now = realNow
key('k', { metaKey: true })
assert.equal(paletteHidden(), false)
key('Escape')
assert(paletteHidden())
window.dispatchEvent(new Event('blur'))
assert.equal(ui.privacy, false)

function setting(button) {
  const event = new Event('click')
  Object.defineProperty(event, 'target', { value: button })
  $('settings-dialog').dispatchEvent(event)
}
profileCtrl.openSettingsModal('privacy')
const toggle = new Element('button')
toggle.dataset.stToggle = 'strictHideOnResign'
setting(toggle)
setting(new Element('button', 'st-veil-now'))
assert.equal(modals.at(-1), veil)
reveal.onclick()
ui.route = 'view:demo'
ui.data = { connection: { mode: 'local' }, meta: {} }
const session = { id: 'demo', name: 'Local', title: 'Local', owner: 'sample-owner', canDeliver: true,
  messages: [{ id: 'inbound' }], replyRevision: 'revision-1' }
const state = { room: { id: session.id, owner: session.owner, session } }
const decisions = []
await reviewDelivery({
  ui, state, ws: {sessions: [session]}, text: String, esc: String, run: fn => fn(),
  apiGet: async () => ({ session, messages: session.messages, replyRevision: session.replyRevision }),
  apiPost: async (_, body) => {
    if (body.decision) decisions.push(body.decision)
    return { state: 'draft', id: 'test', level: 'ask', version: 1, redLines: [], text: 'Private' }
  },
}, session, 'Private', () => assert.fail('Unexpected approval'))
const draft = modals.at(-1)
assert.equal(draft.dataset.delivery, 'test')
window.dispatchEvent(new Event('blur'))
window.dispatchEvent(new Event('blur'))
assert.deepEqual(modals, [draft, veil])
assert.equal(document.activeElement, reveal)
const late = settingsModal('Later', '')
// Red lines are confirmed in a dialog (delivery-review.js), and only when there are some (data/outbound.js).
const redLines = deskApi.confirmRedLines([{ reason: 'Money' }], { recipient: 'Later', text: '' })
await Promise.resolve()
assert.equal(window.prompts, 0)
assert.equal(modals.at(-1), veil)
assert(draft.open)
key('Escape')
assert.equal(modals.at(-1), veil)
reveal.onclick()
lock()
await Promise.resolve()
assert.equal(modals.at(-1), veil)
assert.equal(window.prompts, 0)
reveal.onclick()
await until(() => late.open, 'deferred dialog')
const review = modals.at(-1)
assert.notEqual(review, late)
review.querySelector('[data-ack]').checked = true
review.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }))
assert.equal(await redLines, true)
assert.equal(window.prompts, 0)
late.close()
assert.deepEqual(decisions, [])
draft.close()
assert.deepEqual(decisions, ['reject'])
assert.equal(modals.length, 0)

const docs = workspace.documents.open(session)
docs.upload = mock.fn()
function drop() {
  const dataTransfer = { types: ['Files'], items: [], files: [{ name: 'local.txt' }] }
  const event = Object.assign(new Event('drop', { cancelable: true }), { dataTransfer })
  document.dispatchEvent(event)
  assert(event.defaultPrevented)
}
window.dispatchEvent(new Event('blur'))
drop()
assert.equal(docs.upload.mock.callCount(), 0)
reveal.onclick()
drop()
assert.equal(docs.upload.mock.callCount(), 1)
docs.box.close()

const pulses = []
const root = new Element('div')
const card = root.querySelector('.sx-undo-card')
card.isConnected = true
const required = ['.mono', '.mec-draft-box', '[data-conv="undo"]'].map(key => card.querySelector(key))
required[1].textContent = 'Draft reply'
required.forEach((part, i) => {
  part.contains = el => el === part
  part.getBoundingClientRect = () => ({ height: 20, width: 64, x: 0, y: i * 20 })
})
document.elementFromPoint = (_, y) => Math.floor(y / 20) === document.covered ? null : required[Math.floor(y / 20)]
const undo = { remainingMs: 60000, visibleMs: 0, phase: 'waiting' }
const delivery = { id: 'draft', version: 1, messageId: 'inbound', level: 'auto_undo',
  channel: 'needs', redLines: [], state: 'draft', undo }
bindVisibleCard({ ui, state, apiPost: async (_, body) => {
  pulses.push(body.continuousMs)
  return delivery
} }, root, { ...session, delivery, undo })
async function observe(ms, count = 1) {
  for (let i = 0; i < count; i++) {
    await new Promise(resolve => setImmediate(resolve))
    window.now += ms
    observations.shift()()
  }
}
await observe(600, 3)
assert.deepEqual(pulses, [0, 1800])
lock()
await observe(200)
await observe(1000)
assert.deepEqual(pulses, [0, 1800])
reveal.onclick()
await observe(200)
assert.deepEqual(pulses, [0, 1800, 0])
window.dispatchEvent(new Event('blur'))
reveal.onclick()
await observe(200)
assert.deepEqual(pulses, [0, 1800, 0, 0])
for (const index of [0, 1, 2]) {
  document.covered = index
  const count = pulses.length
  await observe(600, 4)
  assert.equal(pulses.length, count)
  document.covered = undefined
  await observe(200)
  assert.equal(pulses.length, count + 1)
  assert.equal(pulses.at(-1), 0)
}
console.log('PASS toolbar, settings, blur, keyboard, dialogs, drop, undo toast and visible card')
