import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'
import { addReader, demoReading, install } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { moved, decisionFor } from './traffic.mjs'

const summary = decisionFor(moved).change
const variants = [['zh', 'zh', 'light', 1440], ['en', 'en', 'light', 1440], ['dark', 'zh', 'dark', 1440], ['1100', 'en', 'light', 1100]]
await withDemo(demoReading, async ctx => {
  const { api, command, web } = ctx
  await install(ctx)
  await addReader(ctx)
  await inject(command, [{ room: 'group', text: moved }])
  const preview = await until(async () => (await api('routines/results')).items.find(row => row.text === summary), 'live preview')
  const run = (await api('routines')).items.find(row => row.match?.builtin === 'briefing')
  await api('routines/' + run.routineId + '/run', 'POST', {})
  for (const [variant, lang, theme, width] of variants) {
    const { browser, page, errors } = await openTab({ url: web, lang, theme, width })
    const folder = join('.audit/connect-reading/r4-brief-web', variant)
    mkdirSync(folder, { recursive: true })
    try {
      page.setDefaultTimeout(8500)
      await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
      const line = page.locator('.sx-brief-line').filter({ hasText: summary })
      const capture = async name => {
        await line.waitFor()
        assert.equal(await line.count(), 1)
        assert.equal(await line.getAttribute('data-sx-session'), preview.sessionId)
        await page.waitForTimeout(200)
        assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
        await page.screenshot({ path: join(folder, name + '.png') })
      }
      await capture('chief')
      await page.locator('[data-briefing]').first().click()
      await page.locator('.sx-brief-history[open]').first().waitFor()
      await capture('history')
      await line.click()
      await page.locator('#stage-body').getByText(moved, { exact: true }).first().waitFor()
      assert.equal(errors.length, 0)
      console.log('PASS', variant, 'one linked line on the chief page and in history; opens its source conversation')
    } finally { await browser.close() }
  }
})
