// Step 2 acceptance interactions on the real web client against a real Core on isolated state (demo.mjs):
// layout A, the three pinned cards, every sidebar app, the brain's four pages, one setup sheet for the superagent
// and every assistant, settings and market tabs, the eagerness bar persisting across reload, the dock avatar opening
// only the profile, live sprites / avatar / pulse line, canvas pan and zoom, drag-to-dispatch from the canvas and
// from the list, Escape everywhere, and no console errors or unhandled rejections.
// PLAYWRIGHT_CORE=/path/to/playwright-core node scripts/session-model/verify-step2-shell.mjs [zh|en] [screenshot dir]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withDemo } from './demo-driver.mjs'
import { openTab } from './edge.mjs'

const [lang = 'zh', directory = 'step2-shell-' + lang] = process.argv.slice(2)
const out = resolve(directory)
mkdirSync(out, { recursive: true })
const results = []
async function check(name, run) {
  try {
    const detail = await run()
    results.push({ name, ok: true, detail })
    process.stdout.write('PASS ' + name + (detail ? ' ' + JSON.stringify(detail) : '') + '\n')
  } catch (error) {
    results.push({ name, ok: false, detail: String(error.message ?? error).split('\n')[0] })
    process.stdout.write('FAIL ' + name + ' ' + String(error.message ?? error).split('\n')[0] + '\n')
  }
}

await withDemo([], async ({ api, web }) => {
  const { browser, page, errors } = await openTab({ url: web, lang })
  const $ = selector => page.locator(selector).first()
  const title = () => page.evaluate(() => (document.querySelector('#stage-header .stage-title') ?? document.querySelector('#stage-header'))?.innerText.split('\n')[0]?.trim())
  const banner = () => page.evaluate(() => document.querySelector('#error-banner:not(.hidden)')?.innerText ?? '')
  const settle = async () => { await page.mouse.move(1, 1); await page.waitForTimeout(500) }
  const shot = name => page.screenshot({ path: join(out, name + '.png') })
  const escape = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(150) }
  await $('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
  await $('#sidebar-scroll [data-sx-session]').waitFor()
  await settle()

  await check('layout A: scenario sections in order, people before groups', async () => {
    const order = await page.$$eval('#sidebar-scroll [data-sx-collapse]', els => els.map(e => e.dataset.sxCollapse))
    const want = ['work', 'code', 'github', 'apps'].filter(id => order.includes(id))
    assert.deepEqual(order, want)
    const labels = await page.$$eval('#sidebar-scroll .sx-sec-body:first-of-type .sx-label', els => els.map(e => e.textContent.trim()))
    assert.equal(labels.length, 2)
    await $('#sidebar-scroll [data-sx-collapse="work"]').click()
    assert(await page.locator('#sidebar-scroll [data-sx-collapse="work"] + .sx-sec-body.hidden').count())
    await $('#sidebar-scroll [data-sx-collapse="work"]').click()
    return { order, labels }
  })

  await check('three pinned cards open the superagent, clues and tasks, and the brain', async () => {
    const seen = {}
    await $('#mec-hero-card').click(); await settle(); seen.superagent = await title()
    await $('#sidebar-scroll [data-route="desk"]').click(); await settle(); seen.desk = await title()
    await $('#sidebar-scroll [data-sx-session^="core:brain"]').click(); await settle(); seen.brain = await title()
    assert(seen.superagent && seen.desk && seen.brain && new Set(Object.values(seen)).size === 3, JSON.stringify(seen))
    assert.equal(await banner(), '')
    await shot('pinned-brain')
    return seen
  })

  await check('every sidebar app opens without an error', async () => {
    const ids = await page.$$eval('#sidebar-scroll .sx-list [data-sx-session]', els => els.map(e => e.dataset.sxSession))
    const opened = []
    for (const id of ids) {
      await page.locator(`#sidebar-scroll [data-sx-session="${id}"]`).first().click()
      await settle()
      const name = await title()
      assert(name, 'no title for ' + id)
      assert.equal(await banner(), '', id)
      opened.push(name)
      await escape()
    }
    assert(ids.length >= 5, 'only ' + ids.length + ' apps')
    return opened
  })

  await check("the brain's four pages", async () => {
    await $('#sidebar-scroll [data-sx-session^="core:brain"]').click(); await settle()
    const tabs = await page.$$eval('#stage-header [data-sx-brain-tab]', els => els.map(e => e.dataset.sxBrainTab))
    assert.deepEqual(tabs, ['you', 'knowledge', 'skills', 'learning'])
    for (const tab of tabs) {
      await $(`#stage-header [data-sx-brain-tab="${tab}"]`).click(); await settle()
      assert(await page.locator(`#stage-header [data-sx-brain-tab="${tab}"].active`).count(), tab)
      assert((await page.locator('#stage-body').innerText()).trim(), tab + ' is empty')
      await escape()
    }
    return tabs
  })

  const sheet = async () => {
    await $('#stage-header [data-sx-setup]').click()
    await $('#sx-setup').waitFor()
    const rows = await page.$$eval('#sx-setup .sx-setup-row h5 > span:first-child', els => els.map(e => e.textContent.trim()))
    await $('[data-sx-setup-close]').click()
    return rows
  }
  await check('one setup sheet for the superagent and every assistant', async () => {
    await $('#mec-hero-card').click(); await settle()
    const chief = await sheet()
    assert.equal(chief.length, 7, JSON.stringify(chief))
    const assistants = await page.$$eval('#dock-groups [data-rt]', els => els.map(e => e.dataset.rt))
    for (const id of assistants) {
      await page.locator(`#dock-groups [data-rt="${id}"]`).click(); await settle()
      assert.equal(await page.locator('#dock-telemetry:not(.hidden)').count(), 0, 'stale hover after opening ' + id)
      assert.deepEqual(await sheet(), chief, id)
    }
    return { rows: chief, assistants }
  })

  await check('settings and market tabs', async () => {
    await $('#btn-app-settings').click(); await settle()
    const tabs = await page.$$eval('#stage-header [data-sx-settings-tab]', els => els.map(e => e.dataset.sxSettingsTab))
    assert.deepEqual(tabs, ['market', 'sources', 'assistants', 'models', 'eager', 'more'])
    for (const tab of tabs) {
      await $(`#stage-header [data-sx-settings-tab="${tab}"]`).click(); await settle()
      assert(await page.locator(`#stage-header [data-sx-settings-tab="${tab}"].active`).count(), tab)
      assert.equal(await banner(), '', tab)
      await escape()
    }
    await shot('settings-more')
    return tabs
  })

  await check('the eagerness bar changes and persists across reload', async () => {
    await $('#mec-hero-card').click(); await settle()
    const bar = '[data-sx-eager="global"]'
    const before = Number(await page.locator(bar).first().getAttribute('aria-valuenow'))
    const target = before === 3 ? 1 : 3
    await page.locator(`${bar} [data-sx-level]`).nth(target).click()
    await page.waitForTimeout(800)
    assert.equal(Number(await page.locator(bar).first().getAttribute('aria-valuenow')), target)
    await page.reload()
    await $('#mec-hero-card').waitFor(); await settle()
    await $('#mec-hero-card').click(); await settle()
    const after = Number(await page.locator(bar).first().getAttribute('aria-valuenow'))
    assert.equal(after, target)
    await page.locator(`${bar} [data-sx-level]`).nth(before).click()
    await page.waitForTimeout(800)
    return { before, target, afterReload: after }
  })

  await check('the dock avatar opens only the profile; there is no Me space', async () => {
    const stage = await title()
    await $('#btn-dock-me').click()
    await $('#modal-profile:not(.hidden)').waitFor({ timeout: 3000 })
    assert.equal(await title(), stage)
    await shot('profile')
    await escape()
    assert(await page.locator('#modal-profile.hidden').count(), 'Escape closes the profile')
    const me = await page.evaluate(() => document.querySelectorAll('[data-route="me"], #me-sidebar, .me-space, .me-nav').length)
    assert.equal(me, 0)
    return { stage }
  })

  await check('dock sprites, the living avatar and the pulse line animate', async () => {
    const sample = async (fn, n = 9) => { const seen = new Set(); for (let i = 0; i < n; i++) { seen.add(await page.evaluate(fn)); await page.waitForTimeout(160) } return seen.size }
    const slot = page.locator('#dock-groups [data-rt]').filter({ has: page.locator('canvas.dock-sprite-canvas') }).first()
    const box = await slot.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const sprite = await sample(() => [...document.querySelectorAll('#dock-groups .dock-sprite-canvas')].map(c => c.toDataURL().slice(-64)).join())
    await page.mouse.move(1, 1)
    const avatar = await sample(() => [...document.querySelectorAll('canvas.mec-live-canvas')].map(c => c.toDataURL().slice(-64)).join())
    const pulse = await page.evaluate(() => document.querySelector('.mec-hero-pulse-bar')?.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length ?? 0)
    const ticker = await sample(() => document.querySelector('#mec-hero-card')?.innerText ?? '', 30)
    assert(sprite > 1, 'sprite frames ' + sprite)
    assert(avatar > 1, 'avatar frames ' + avatar)
    assert(pulse > 0 || ticker > 1, 'pulse line')
    return { spriteFrames: sprite, avatarFrames: avatar, pulseAnimations: pulse, tickerStates: ticker }
  })

  await check('the clue canvas pans and zooms', async () => {
    await $('#sidebar-scroll [data-route="desk"]').click(); await settle()
    await $('[data-sub="canvas"]').click(); await settle()
    const scale = () => page.evaluate(() => /scale\(([\d.]+)\)/.exec(document.querySelector('#canvas-world')?.style.transform ?? '')?.[1])
    const z0 = await scale()
    await $('#z-in').click(); const z1 = await scale()
    await $('#z-out').click(); const z2 = await scale()
    assert(Number(z1) > Number(z0) && z2 === z0, [z0, z1, z2].join())
    // Pan is the scroller's own scrolling, so it needs a canvas larger than its view: zoom in on a smaller window.
    await page.setViewportSize({ width: 1100, height: 700 })
    await $('#z-in').click(); await $('#z-in').click(); await $('#z-in').click()
    const scroller = $('#canvas-scroller')
    const b = await scroller.boundingBox()
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
    const p0 = await page.evaluate(() => { const s = document.querySelector('#canvas-scroller'); return [s.scrollLeft, s.scrollTop] })
    await page.mouse.wheel(240, 200); await page.waitForTimeout(300)
    const p1 = await page.evaluate(() => { const s = document.querySelector('#canvas-scroller'); return [s.scrollLeft, s.scrollTop] })
    assert.notDeepEqual(p1, p0, 'pan')
    await $('#btn-relayout').click()
    await page.setViewportSize({ width: 1440, height: 960 })
    return { zoom: [z0, z1, z2], pan: [p0, p1] }
  })

  const runs = async () => (await api('harness/runs')).runs.length
  const dragTo = async (from, slotIndex) => {
    const a = await from.boundingBox()
    const target = page.locator('#dock-groups [data-rt]').nth(slotIndex)
    const name = (await target.getAttribute('aria-label')).replace(/ \(.*\)$/, '')
    const b = await target.boundingBox()
    await page.mouse.move(a.x + 30, a.y + 15)
    await page.mouse.down()
    for (let i = 1; i <= 16; i++) await page.mouse.move(a.x + 30 + (b.x + b.width / 2 - a.x - 30) * i / 16, a.y + 15 + (b.y + b.height / 2 - a.y - 15) * i / 16)
    await page.mouse.up()
    await $('#modal-dispatch:not(.hidden)').waitFor({ timeout: 3000 })
    const heading = await $('#dispatch-title').innerText()
    assert(heading.includes(name), heading + ' / ' + name)
    const count = await runs()
    await $('#dp-go').click()
    const deadline = Date.now() + 15000
    while (await runs() === count && Date.now() < deadline) await page.waitForTimeout(250)
    const now = await runs()
    assert.equal(now, count + 1, 'a run was started')
    await page.waitForTimeout(600)
    return { assistant: name, runs: [count, now] }
  }
  await check('dragging a canvas card onto a dock assistant dispatches', async () => {
    await $('#sidebar-scroll [data-route="desk"]').click(); await settle()
    await $('[data-sub="canvas"]').click(); await settle()
    const result = await dragTo(page.locator('.canvas-node').first(), 0)
    await shot('dispatched-canvas')
    return result
  })
  await check('dragging a list card onto a dock assistant dispatches', async () => {
    await $('#sidebar-scroll [data-route="desk"]').click(); await settle()
    await $('[data-sub="queue"]').click(); await settle()
    const result = await dragTo(page.locator('.q-card[data-ep]').first(), 1)
    await shot('dispatched-list')
    return result
  })

  await check('Escape never throws', async () => {
    for (const target of ['#mec-hero-card', '#sidebar-scroll [data-route="desk"]', '#btn-app-settings', '#sidebar-scroll [data-sx-session^="core:brain"]']) {
      await $(target).click(); await settle()
      for (let i = 0; i < 3; i++) await escape()
    }
    await page.keyboard.press('Meta+k'); await escape(); await escape()
    assert.equal(errors.filter(e => e.kind === 'pageerror').length, 0)
  })

  await check('no console errors, failed requests or unhandled rejections', async () => {
    assert.deepEqual(errors, [])
  })
  writeFileSync(join(out, 'results.json'), JSON.stringify({ results, errors }, null, 2))
  await browser.close()
})
process.exitCode = results.every(r => r.ok) ? 0 : 1
