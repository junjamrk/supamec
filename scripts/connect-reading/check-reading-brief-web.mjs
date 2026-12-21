// Drive the owner-facing projections through the installed Web client and the real isolated daemon.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'
import { meteredDemo } from './check-limits.mjs'
import { moved } from './traffic.mjs'
import { path, prepareBriefing, summary, tokens } from './briefing.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const variants = [['zh','zh','light',1440], ['en','en','light',1440], ['dark','zh','dark',1440], ['1100','en','light',1100]]
const note = kind => '[data-reading-note="' + kind + '"]'
const estimates = process.argv.includes('--estimates')

async function drive(ctx, data, [variant, lang, theme, width]) {
  const { usage, edited, daily, session } = data
  const { browser, page, errors } = await openTab({ url: ctx.web, lang, theme, width })
  const folder = join('.audit/connect-reading/r8-brief-web', variant)
  mkdirSync(folder, { recursive: true })
  const en = lang === 'en'
  const waiting = en ? 'Waiting · Reading paused' : '等待中 · 阅读已暂停'
  const home = async () => {
    await page.locator('#mec-hero-card').click()
    await page.locator('.sx-brief-pending').waitFor()
  }
  const models = async control => {
    await control.click()
    await page.locator('[data-sx-settings-tab="models"].active').waitFor()
    await page.locator('[data-reading-summary="slack"]').waitFor()
  }
  const capture = async (name, node) => {
    await node.scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    assert(await node.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await page.screenshot({ path: join(folder, (estimates ? 'estimated-' : '') + name + '.png') })
  }
  const checkIssue = async report => {
    const row = report.locator(note('usage'))
    await row.waitFor()
    assert.equal(await row.count(), 1)
    assert.equal(await report.locator('.sx-auto-text').count(), 0)
    const text = await row.innerText()
    assert(text.includes(usage.day))
    assert(text.includes(en ? 'model usage' : '模型用量'))
    for (const origin of ['reading','owner']) assert(text.includes(tokens(usage[origin])))
    if (estimates) {
      assert(text.includes(en ? '1 unreported' : '1 次未报告'))
      assert(text.includes(usage.reading.calls + (en ? ' estimated' : ' 次为估算')))
    }
    assert.equal(await row.getAttribute('data-sx-session'), null)
    const depth = report.locator(note('depth'))
    assert.equal(await depth.getAttribute('data-sx-session'), session)
    assert((await depth.innerText()).includes(en ? 'Pinned · Digest every' : '已固定 · 每'))
    assert((await report.locator(note('limit')).innerText()).includes(en ? 'Deep reading paused' : '已暂停精读'))
    assert.equal(await report.getByText(summary, { exact: true }).count(), 1)
    if (en) assert.doesNotMatch(await report.innerText(), /阅读变化|模型用量|已固定|已暂停精读/)
  }
  try {
    page.setDefaultTimeout(8500)
    await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
    const report = page.locator('.mec-lead-card .sx-brief-report')
    await checkIssue(report)
    const pending = page.locator('.sx-brief-pending ' + note('limit'))
    assert((await pending.innerText()).includes(en ? 'Reading paused.' : '阅读已暂停。'))
    await capture('chief', page.locator('.mec-lead-card'))
    await models(pending)
    await home()
    await page.locator('[data-briefing]').first().click()
    const history = page.locator('.sx-brief-history[open] .sx-brief-report')
    await checkIssue(history)
    await capture('briefing', history)
    await models(history.locator(note('usage')))
    await home()
    await report.locator(note('depth')).click()
    await page.locator('#stage-body').getByText(moved, { exact: true }).first().waitFor()
    await home()
    const task = row => page.locator('[data-sx-auto="' + row.routineId + '"]')
    const amount = tokens(daily.averageUsage) + (en ? ' tokens' : ' Token')
    assert((await task(daily).innerText()).includes(waiting))
    assert((await task(daily).innerText()).includes(amount))
    assert((await task(edited).innerText()).includes(en ? 'Average per run' : '每次平均用量'))
    await page.locator('#stage-header [data-sx-setup]').click()
    const scoped = page.locator('#sx-setup').locator(task(daily))
    await scoped.waitFor()
    assert((await scoped.innerText()).includes(amount))
    assert((await scoped.innerText()).includes(waiting))
    await capture('tasks', scoped)
    await scoped.click()
    const modal = page.locator('dialog[data-automation]')
    await modal.waitFor()
    assert.equal(await modal.locator('[data-auto-wait]').innerText(), waiting)
    assert((await modal.locator('[data-auto-average]').innerText()).includes(amount))
    if (estimates) assert((await modal.locator('[data-auto-average]').innerText()).includes(en ? 'Includes estimates' : '含估算'))
    await capture('average', modal)
    await modal.locator('[data-auto-history] summary').click()
    const idle = modal.locator('[data-auto-run="idle"]')
    await idle.waitFor()
    assert((await idle.innerText()).includes(amount))
    const waits = modal.locator('[data-auto-run="waiting"]')
    assert((await waits.first().innerText()).includes(waiting))
    assert(!(await waits.first().innerText()).includes(amount))
    await capture('runs', modal)
    if (variant === '1100') {
      const previous = await waits.count()
      await modal.locator('[data-routine="run"]').click()
      await until(async () => (await waits.count()) === previous + 1, 'manual wait visible')
      assert.equal(await modal.locator('[role="alert"]').innerText(), '')
      assert.equal(await modal.locator('[data-auto-wait]').innerText(), waiting)
      assert.equal(await modal.locator('[role="status"]').innerText(), '')
      assert.deepEqual((await ctx.api(path(daily))).routine.averageUsage, daily.averageUsage)
    }
    await models(modal.locator('[data-routine="receipt"]'))
    assert.equal(await page.locator('#sx-setup').count(), 0)
    assert.equal(errors.length, 0)
    console.log('PASS', variant, 'published/pending notes, linked session and receipts, average, waiting history, no overflow or browser errors')
  } catch (error) {
    console.log('Browser error types', errors.map(row => row.kind))
    throw error
  } finally { await browser.close() }
}

await withDemo(estimates ? [...meteredDemo, '--estimate-usage', '--programs'] : meteredDemo, async ctx => {
  const data = await prepareBriefing(ctx, estimates)
  const calls = () => ctx.rows('SELECT 1 FROM model_usage').length
  const before = calls()
  for (const variant of estimates ? variants.slice(0, 2) : variants) await drive(ctx, data, variant)
  assert.equal(calls(), before)
  assert.equal(ctx.rows('SELECT 1 FROM outbound_intents').length, 0)
  assert.equal(ctx.rows('SELECT 1 FROM personal_outbound_intents').length, 0)
  console.log('PASS all UI reads and the manual waiting run cost zero extra model calls, zero outbound intents')
})
