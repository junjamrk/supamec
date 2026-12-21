// Where a person or group avatar is drawn, read what the page shows: sidebar rows, the session header, clue canvas
// nodes (also while one is dragged), and the mobile session list. Run against a server whose sessions carry `avatar`.
// PLAYWRIGHT_CORE=… node scripts/session-model/probe-avatars.mjs http://127.0.0.1:<port>/
import { openTab } from './edge.mjs'

const url = process.argv[2]
const face = el => el && {
  text: el.tagName === 'IMG' ? null : el.textContent.trim(),
  color: el.tagName === 'IMG' ? null : getComputedStyle(el).backgroundColor,
  image: el.tagName === 'IMG' ? new URL(el.src).pathname : null,
}
const { browser, page } = await openTab({ url })
await page.locator('#mec-boot-splash').waitFor({ state: 'detached' })
const out = {}
out.sidebar = await page.$$eval('#sidebar-scroll .sx-row', rows => rows.map(r => {
  const el = r.querySelector('.avatar-mono, img.avatar-img, .sx-glyph')
  return [r.querySelector('.side-title')?.textContent.trim(), el?.tagName === 'IMG' ? new URL(el.src).pathname : el?.className.includes('sx-glyph') ? 'glyph' : el?.textContent.trim() + ' ' + getComputedStyle(el).backgroundColor]
}))
out.header = []
for (const name of ['小林', '发布 A 工作群']) {
  await page.locator('#sidebar-scroll .sx-row', { hasText: name }).first().click()
  await page.waitForTimeout(400)
  out.header.push([name, await page.$eval('#stage-header .avatar-mono, #stage-header img.avatar-img', el => el.tagName === 'IMG' ? new URL(el.src).pathname : el.textContent.trim() + ' ' + getComputedStyle(el).backgroundColor)])
}
await page.locator('#sidebar-scroll [data-route="desk"]').click()
await page.locator('[data-sub="canvas"]').click()
await page.waitForTimeout(400)
out.canvas = await page.$$eval('.canvas-node', nodes => nodes.map(n => {
  const el = n.querySelector(':scope > .row .avatar-mono, :scope > .row img.avatar-img')
  return [n.querySelector('.text-sm.bold')?.textContent.trim(), el?.tagName === 'IMG' ? new URL(el.src).pathname : el?.textContent.trim() + ' ' + getComputedStyle(el).backgroundColor]
}))
const node = page.locator('.canvas-node', { hasText: '小林' }).first()
const box = await node.boundingBox()
await page.mouse.move(box.x + 60, box.y + 12)
await page.mouse.down()
await page.mouse.move(box.x + 160, box.y + 80, { steps: 8 })
out.dragging = await node.evaluate(n => {
  const el = n.querySelector(':scope > .row .avatar-mono')
  return [n.style.left, n.style.top, el.textContent.trim(), getComputedStyle(el).backgroundColor]
})
await page.mouse.up()
await page.goto(new URL('/mobile.html', url).href)
await page.waitForTimeout(2500)
await page.locator('#m-open-drawer').click()
await page.waitForTimeout(500)
out.mobile = await page.$$eval('.m-dir-entry[data-m-session]', rows => rows.map(r => {
  const el = r.querySelector('.m-av-mono, img, .cli-custom-glyph')
  return [r.querySelector('strong')?.textContent.trim(), el?.tagName === 'IMG' ? new URL(el.src).pathname : el?.textContent.trim() + ' ' + getComputedStyle(el).backgroundColor]
}))
console.log(JSON.stringify(out, null, 1))
await browser.close()
