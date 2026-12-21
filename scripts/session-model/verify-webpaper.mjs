// Drive the shipping web client in headless Microsoft Edge against an isolated demo:
// install the external paper package from the market, deny one order and approve one through the host gate.
// Usage: node scripts/session-model/verify-webpaper.mjs [zh|en] [screenshot directory]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { until, withDemo } from './demo-driver.mjs'

const [language = 'zh', directory = 'webpaper-' + language] = process.argv.slice(2)
assert(['zh', 'en'].includes(language))
const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
const PORT = 5381
assert(existsSync(EDGE), 'Microsoft Edge is required')
const output = resolve(directory)
mkdirSync(output, { recursive: true })

class Devtools {
  #id = 0
  #pending = new Map()
  contexts = new Map()
  errors = []
  constructor(url) {
    this.socket = new WebSocket(url)
    this.socket.onmessage = ({ data }) => this.#receive(JSON.parse(data))
  }
  opened() {
    return new Promise((ok, fail) => { this.socket.onopen = ok; this.socket.onerror = fail })
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#id
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }))
    return new Promise((ok, fail) => this.#pending.set(id, { ok, fail, method }))
  }
  #receive(message) {
    if (message.id) {
      const waiter = this.#pending.get(message.id)
      this.#pending.delete(message.id)
      return message.error ? waiter.fail(Error(waiter.method + ' ' + JSON.stringify(message.error))) : waiter.ok(message.result)
    }
    const { method, params, sessionId } = message
    if (method === 'Log.entryAdded' && params.entry.level === 'error') this.errors.push(params.entry.text)
    // Sandboxed frames may run out of process. Follow every frame so each document can be inspected.
    if (method === 'Target.attachedToTarget') void this.follow(params.sessionId)
    if (method === 'Runtime.executionContextCreated' && params.context.auxData?.isDefault) {
      this.contexts.set(sessionId + ':' + params.context.id, { sessionId, contextId: params.context.id })
    }
    if (method === 'Runtime.executionContextDestroyed') this.contexts.delete(sessionId + ':' + params.executionContextId)
    if (method === 'Runtime.executionContextsCleared') {
      for (const [key, context] of this.contexts) if (context.sessionId === sessionId) this.contexts.delete(key)
    }
  }
  async follow(sessionId) {
    await this.send('Log.enable', {}, sessionId)
    await this.send('Runtime.enable', {}, sessionId)
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
  }
  async evaluate(expression, { sessionId, contextId } = {}) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, ...(contextId && { contextId }) }, sessionId)
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  /** The first frame document where the expression returns a value. */
  async find(expression) {
    for (const context of this.contexts.values()) {
      const value = await this.evaluate(expression, context).catch(() => null)
      if (value) return { context, value }
    }
  }
}

await withDemo(['--paper', '--verify-sources'], async ({ api, rows, root, web }) => {
  const profile = join(root, 'edge')
  mkdirSync(profile)
  const browser = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--use-mock-keychain',
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--disable-background-networking', '--disable-domain-reliability', '--no-pings',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--window-size=1440,1000', 'about:blank',
  ], { stdio: 'ignore', env: { HOME: profile, TMPDIR: root, PATH: '/usr/bin:/bin' } })
  try {
    const version = await until(async () => {
      try { return await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json() } catch { return null }
    }, 'Edge DevTools', 30000)
    const devtools = new Devtools(version.webSocketDebuggerUrl)
    await devtools.opened()
    const { targetId } = await devtools.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: page } = await devtools.send('Target.attachToTarget', { targetId, flatten: true })
    await devtools.send('Page.enable', {}, page)
    await devtools.follow(page)
    await devtools.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, page)
    const top = expression => devtools.evaluate(expression, { sessionId: page })
    const wait = (expression, label, ms = 15000) => until(() => top(expression).catch(() => false), label, ms)
    const shot = async name => {
      const { data } = await devtools.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, page)
      writeFileSync(join(output, name + '.jpg'), Buffer.from(data, 'base64'))
    }
    async function press(x, y) {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await devtools.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, page)
      }
      await pause(300)
    }
    // Click the centre of a visible element in the host document with a real input event.
    async function click(selector) {
      const box = await wait(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(e => e.offsetParent !== null); if (!el) return null; el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`, selector)
      await press(box.x, box.y)
    }

    await devtools.send('Page.navigate', { url: web + '/' }, page)
    await wait(`!!document.getElementById('btn-app-settings')`, 'web client')
    await top(`localStorage.setItem('supamec.workbench.locale.v1', ${JSON.stringify(language)}); true`)
    await devtools.send('Page.reload', {}, page)
    await wait(`document.documentElement.lang.startsWith(${JSON.stringify(language)}) && !!document.getElementById('btn-app-settings')
      && !document.getElementById('mec-boot-splash')`, 'language ' + language)

    // Install the signed external package through the market and its grant dialog.
    const pack = (await api('apps')).items.find(a => a.id === 'paper-desk')
    assert(pack?.publisher && !pack.installed, 'Expected an uninstalled external package')
    await click('#btn-app-settings')
    await click('[data-sx-settings-tab="market"]')
    await wait(`(() => { for (const b of document.querySelectorAll('button.btn-pill[data-sx-settings-action]')) {
      let row = b.parentElement
      for (let i = 0; row && i < 5 && !row.textContent.includes('Paper Desk'); i++) row = row.parentElement
      if (row?.textContent.includes('Paper Desk') && row.querySelectorAll('button.btn-pill').length === 1) {
        b.setAttribute('data-check-install', ''); return true } } return false })()`, 'market row')
    await click('[data-check-install]')
    await wait(`[...document.querySelectorAll('.modal-foot button[value="install"]')].some(b => b.offsetParent)
      && document.body.textContent.includes(${JSON.stringify(pack.digest)})`, 'grant dialog with digest')
    await shot('market-grant')
    await click('.modal-foot button[value="install"]')
    const session = await until(async () => (await api('sessions')).sessions.find(s => s.packId === 'paper-desk'), 'installed session')
    const path = 'sessions/' + encodeURIComponent(session.id)
    console.log('PASS market grant installed the external package with digest', pack.digest.slice(0, 12))

    // Open the session and wait for the package's own interface inside the nested sandbox.
    await top(`document.querySelector('dialog[open]')?.close(); true`)
    await click(`[data-sx-session="${session.id}"]`)
    const form = `(() => { const s = document.getElementById('submit'); const p = document.getElementById('price')
      return s && p && !s.disabled ? JSON.stringify(s.getBoundingClientRect()) : null })()`
    const guest = await until(() => devtools.find(form), 'package interface', 20000)
    assert.equal(await top(`document.querySelector('[data-view] iframe')?.getAttribute('sandbox')`), 'allow-scripts')
    const proxy = await until(() => devtools.find(`location.pathname === '/app-sandbox.html' &&
      JSON.stringify(document.querySelector('iframe')?.getBoundingClientRect() ?? null)`), 'sandbox proxy')
    const guestTop = await devtools.evaluate(`window.top === window ? 'top' : 'framed'`, guest.context)
    assert.equal(guestTop, 'framed')
    const policy = await fetch(web + '/app-sandbox.html', { method: 'HEAD', redirect: 'error' })
    assert.equal(policy.status, 200)
    const directives = policy.headers.get('content-security-policy').split(';').map(value => value.trim())
    assert(directives.includes('sandbox allow-scripts'))
    for (const key of ['default-src', 'frame-src', 'connect-src', 'form-action', 'base-uri', 'object-src', 'worker-src']) {
      assert(directives.includes(key + " 'none'"), key)
    }
    assert.equal(await devtools.evaluate(`(() => { try { return String(parent.document) } catch { return 'isolated' } })()`, guest.context), 'isolated')
    await shot('surface')
    console.log('PASS package interface rendered in a nested sandbox without host document access')

    async function submit() {
      const outer = JSON.parse(await top(`JSON.stringify(document.querySelector('[data-view] iframe').getBoundingClientRect())`))
      const inner = JSON.parse(proxy.value)
      const button = JSON.parse((await until(() => devtools.evaluate(form, guest.context), 'order form ready')))
      const before = (await api(path + '/actions')).items.length
      await press(outer.x + inner.x + button.x + button.width / 2, outer.y + inner.y + button.y + button.height / 2)
      return until(async () => {
        const items = (await api(path + '/actions')).items
        return items.length === before + 1 && items.find(i => i.status === 'pending')
      }, 'pending order')
    }
    const ledger = () => rows(`SELECT state, approved_at, submitted_at, rejected_explicit, target, action_intent_json AS intent
      FROM personal_outbound_intents WHERE source_ref LIKE 'scenario:%' ORDER BY rowid`)

    // First order: the owner denies it on the host card.
    const first = await submit()
    assert(first.redLines.length > 0)
    await wait(`document.querySelectorAll('[data-host-action] [data-reject]').length === 1`, 'host review card')
    await shot('deny-pending')
    await click('[data-host-action] [data-reject]')
    const denied = await until(async () => (await api(path + '/actions')).items.find(i => i.id === first.id && i.status === 'rejected'), 'rejected')
    assert(!denied.receipt)
    await shot('denied')
    const [deniedRow] = ledger()
    assert.equal(ledger().length, 1)
    assert.equal(deniedRow.rejected_explicit, 1)
    assert(!deniedRow.approved_at && !deniedRow.submitted_at)
    console.log('PASS denied order', deniedRow.state, 'rejected_explicit', deniedRow.rejected_explicit, 'no approval or submission')

    // Second order: approval stays disabled until the red lines are acknowledged on the host card.
    const second = await submit()
    await wait(`document.querySelectorAll('[data-host-action] [data-approve]').length === 1`, 'second review card')
    assert.equal(await top(`document.querySelector('[data-host-action] [data-approve]').disabled`), true)
    await click('[data-host-action] [data-approve]')
    assert.equal((await api(path + '/actions')).items.find(i => i.id === second.id).status, 'pending')
    await shot('approve-pending')
    await click('[data-host-action] [data-ack]')
    await wait(`document.querySelector('[data-host-action] [data-approve]').disabled === false`, 'acknowledged')
    await shot('acknowledged')
    await click('[data-host-action] [data-approve]')
    const approved = await until(async () => (await api(path + '/actions')).items.find(i => i.id === second.id && i.status === 'approved'), 'approved')
    assert.match(approved.receipt, /^ref:simulation\//u)
    await shot('approved')
    const entries = ledger()
    assert.equal(entries.length, 2)
    assert.equal(entries[1].state, 'confirmed')
    assert(entries[1].approved_at && entries[1].submitted_at)
    assert.match(entries[1].target, /^ref:simulation\//u)
    assert.deepEqual(JSON.parse(entries[1].intent).payload.input, second.input)
    console.log('PASS approved order', entries[1].state, approved.receipt.slice(0, 40), 'with independent SQLite readback')
    console.log('Ledger', entries.map(({ state, approved_at, submitted_at, rejected_explicit }) =>
      ({ state, approved: !!approved_at, submitted: !!submitted_at, rejected_explicit })))
    assert.deepEqual(devtools.errors, [], 'Browser errors while hosting the package')
    devtools.socket.close()
  } finally {
    browser.kill('SIGTERM')
  }
})
