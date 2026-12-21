// On a real Core (demo.mjs), the web client draws Core's own avatar, member count and worktree title: sidebar rows,
// session headers, clue canvas nodes (including tasks in the GitHub and paper-trading sessions), and pictures that do
// not ship are never requested.
// PLAYWRIGHT_CORE=/path/to/playwright-core node scripts/session-model/verify-core-fields-web.mjs [screenshot dir]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { until, withDemo } from './demo-driver.mjs'
import { openTab } from './edge.mjs'
import { PICTURES } from '../../clients/supamec-web/public/data/pictures.js'

const out = resolve(process.argv[2] ?? 'core-fields-web')
mkdirSync(out, { recursive: true })
const rgb = hex => 'rgb(' + [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ') + ')'
const expected = avatar => avatar.kind === 'monogram' ? avatar.text + ' ' + rgb(avatar.color)
  : PICTURES.has(avatar.asset) ? '/assets/' + avatar.asset + '.png' : 'cli:' + avatar.asset
const drawn = el => !el ? null : el.tagName === 'IMG' ? new URL(el.src).pathname
  : el.classList.contains('sx-glyph') ? 'glyph' : el.textContent.trim() + ' ' + getComputedStyle(el).backgroundColor

await withDemo(['--paper'], async ({ api, web }) => {
  const { browser, page, errors } = await openTab({ url: web })
  const asked = new Set()
  page.on('request', r => { const path = new URL(r.url()).pathname; if (path.startsWith('/assets/')) asked.add(path) })
  const report = { sidebar: [], headers: [], worktrees: [], canvas: [] }
  try {
    await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
    await page.locator('#sidebar-scroll [data-sx-session]').first().waitFor()

    // Start a run the way the owner does: drag a task onto an assistant and confirm.
    await page.locator('#sidebar-scroll [data-route="desk"]').click()
    await page.locator('[data-sub="queue"]').click()
    const card = await page.locator('.q-card[data-ep]').first().boundingBox()
    const slot = await page.locator('#dock-groups [data-rt]').first().boundingBox()
    await page.mouse.move(card.x + 30, card.y + 15)
    await page.mouse.down()
    for (let i = 1; i <= 16; i++) await page.mouse.move(card.x + 30 + (slot.x + slot.width / 2 - card.x - 30) * i / 16, card.y + 15 + (slot.y + slot.height / 2 - card.y - 15) * i / 16)
    await page.mouse.up()
    await page.locator('#dp-go').click()
    const records = await until(async () => {
      const list = (await api('sessions')).sessions
      return list.some(s => s.kind === 'worktree') && list
    }, 'a worktree session', 20000)
    await page.reload()
    await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
    await page.mouse.move(1, 1); await page.waitForTimeout(800)

    for (const s of records.filter(s => s.kind === 'person' || s.kind === 'group' || s.kind === 'connection' || s.kind === 'app')) {
      const row = page.locator(`#sidebar-scroll [data-sx-session="${s.id}"]`).first()
      const face = await row.evaluate((r, fn) => new Function('return ' + fn)()(r.querySelector('.avatar-mono, img, .sx-glyph, .cli-custom-glyph')), drawn.toString())
      const source = await row.locator('.sx-src').innerText()
      report.sidebar.push({ title: s.title, kind: s.kind, core: s.avatar, memberCount: s.memberCount, drawn: face, source })
      if (s.kind === 'person' || s.kind === 'group') assert.equal(face, expected(s.avatar), s.title)
      if (s.kind === 'group' && s.memberCount != null) assert(source.includes(String(s.memberCount)), source)
      if (s.kind === 'person' || s.kind === 'group') {
        await row.click(); await page.waitForTimeout(500)
        const head = await page.locator('#stage-header').evaluate((h, fn) => new Function('return ' + fn)()(h.querySelector('.avatar-mono, img, .cli-custom-glyph')), drawn.toString())
        report.headers.push({ title: s.title, drawn: head })
        assert.equal(head, expected(s.avatar), 'header ' + s.title)
      }
    }
    for (const s of records.filter(s => s.kind === 'worktree')) {
      const title = await page.locator(`#sidebar-scroll .side-sess-row[data-sx-session="${s.id}"] .side-sess-title`).innerText()
      report.worktrees.push({ core: s.title, drawn: title })
      assert.equal(title, s.title)
    }

    await page.locator('#sidebar-scroll [data-route="desk"]').click()
    await page.locator('[data-sub="canvas"]').click()
    await page.mouse.move(1, 1); await page.waitForTimeout(800)
    await page.screenshot({ path: join(out, 'canvas.png') })
    const ledger = await api('ledger')
    const items = Object.values(ledger).filter(Array.isArray).flat()
    const nodes = await page.$$eval('.canvas-node', (list, fn) => list.map(n => [n.querySelector('.text-sm.bold')?.textContent.trim(),
      new Function('return ' + fn)()(n.querySelector(':scope > .row .avatar-mono, :scope > .row img, :scope > .row .cli-custom-glyph'))]), drawn.toString())
    for (const [title, face] of nodes) {
      const item = items.find(i => title.endsWith(i.conclusion))
      const home = item && records.find(s => s.episodeIds?.includes(item.id) || s.streams?.some(ref => item.streams?.includes(ref)))
      report.canvas.push({ title, session: home?.title, kind: home?.kind, core: home?.avatar, drawn: face })
      if (home && home.kind !== 'person') assert.equal(face, expected(home.avatar), 'canvas ' + title)
    }
    assert(report.canvas.some(c => c.kind === 'connection'), 'a GitHub task on the canvas')
    await page.locator('#sidebar-scroll [data-route="desk"]').click()
    // Install the paper-trading pack from the market. Its orders are actions inside its own session (host gate), not
    // to-dos, so the canvas has no paper task on a real Core; the session itself carries Core's avatar.
    await page.locator('#btn-app-settings').click()
    await page.locator('[data-sx-settings-tab="market"]').click()
    const install = await until(() => page.evaluate(() => { for (const b of document.querySelectorAll('button.btn-pill[data-sx-settings-action]')) {
      let row = b.parentElement
      for (let i = 0; row && i < 5 && !row.textContent.includes('Paper Desk'); i++) row = row.parentElement
      if (row?.textContent.includes('Paper Desk') && row.querySelectorAll('button.btn-pill').length === 1) { b.setAttribute('data-check-install', ''); return true } }
      return false }), 'market row')
    assert(install)
    await page.locator('[data-check-install]').click()
    await page.locator('.modal-foot button[value="install"]').click()
    const paper = await until(async () => (await api('sessions')).sessions.find(s => s.packId === 'paper-desk'), 'installed session')
    await page.waitForTimeout(1500)
    const paperRow = page.locator(`#sidebar-scroll [data-sx-session="${paper.id}"]`).first()
    await paperRow.waitFor()
    report.paper = { core: paper.avatar, sidebar: await paperRow.evaluate((r, fn) => new Function('return ' + fn)()(r.querySelector('.avatar-mono, img, .sx-glyph, .cli-custom-glyph')), drawn.toString()),
      tasks: items.filter(i => paper.episodeIds?.includes(i.id)).length }
    const missing = [...asked].filter(path => !PICTURES.has(path.slice('/assets/'.length).replace(/\.png$/, '')) && path.endsWith('.png'))
    assert.deepEqual(missing, [], 'requested a picture that does not ship')
    assert.deepEqual(errors, [])
    console.log('PASS sidebar, headers, worktree titles and canvas draw Core\'s own values; no missing picture requested')
  } finally {
    writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2))
    await browser.close()
  }
})
