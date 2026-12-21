// The web client tells the owner when Core saved a setting but could not hold a pending automatic send
// (`recheck.failed`), in both languages, for the session eagerness bar; the card still does not send.
// PLAYWRIGHT_CORE=/path/to/playwright-core node scripts/session-model/verify-recheck-web.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { until, withDemo } from './demo-driver.mjs'
import { openTab } from './edge.mjs'
import { setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'

await withDemo(['--verify-sources', '--cards'], async ({ api, command, stateDir, web }) => {
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions
    .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message')
  const path = 'sessions/' + encodeURIComponent(dm.id)
  const deliveries = async () => (await api(path + '/deliveries')).items
  const sent = async () => { await command('receipts'); return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')).length }
  await sleep(1500)
  for (const card of (await deliveries()).filter(d => d.state === 'draft')) {
    await api(path + '/deliveries/' + encodeURIComponent(card.id) + '/decision', 'POST', { version: card.version, decision: 'reject' })
  }
  await api('policy/autonomy', 'PUT', { action: 'reply_1to1', audience: 'known_1to1', level: 'auto_undo' })
  const before = await sent()
  for (const lang of ['zh', 'en']) {
    const prior = new Set((await deliveries()).map(d => d.id))
    await command('dm')
    const card = await until(async () => (await deliveries()).find(d => !prior.has(d.id) && d.state === 'draft' && d.level === 'auto_undo'), 'auto_undo card')
    await command('break-downgrade')
    const { browser, page, errors } = await openTab({ url: web, lang })
    try {
      await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
      await page.locator(`#sidebar-scroll [data-sx-session="${dm.id}"]`).click()
      await page.locator(`[data-sx-eager="${dm.id}"] [data-sx-level]`).first().waitFor()
      // Lower this person to draft: the pending automatic card should move to ask, but the store refuses the write.
      await page.locator(`[data-sx-eager="${dm.id}"] [data-sx-level="1"]`).click()
      setLanguageMode(lang)
      const notice = t('recheck_failed_one')
      await until(async () => (await page.locator('#error-banner:not(.hidden)').innerText().catch(() => '')) === notice, 'notice ' + lang)
      assert.equal((await api(path)).session.level, 'draft')
      assert.equal((await deliveries()).find(d => d.id === card.id).state, 'draft')
      // The injected fault makes some writes answer 500 while the store is locked; the page must not throw.
      assert.deepEqual(errors.filter(e => e.kind === 'pageerror'), [])
      console.log('5xx during the injected fault:', JSON.stringify([...new Set(errors.filter(e => e.kind === 'http').map(e => e.status + ' ' + new URL(e.url).pathname))]))
      console.log('PASS ' + lang + ': the level was saved and the banner reads: ' + notice)
    } finally {
      await browser.close()
      await command('heal-downgrade')
      await api(path, 'PATCH', { level: null })
    }
  }
  assert.equal(await sent(), before)
  console.log('PASS no card was sent')
})
