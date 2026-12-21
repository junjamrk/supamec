// The web client on a real Core (demo.mjs), for the last Core round of step 2:
//   1. a person's page lists what the owner waits on from them, one row per to-do, and the nudge asks the twin privately
//   2. an assistant's own note can be removed from that assistant's setup
//   3. a source whose conversations are not triaged (the triage model is not first-party) says so in settings › sources
//   4. a message with non-text parts says what arrived
// PLAYWRIGHT_CORE=/path/to/playwright-core node scripts/session-model/verify-step2-additions.mjs [zh|en] [screenshot dir]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { until, withDemo } from './demo-driver.mjs'
import { openTab } from './edge.mjs'
import { setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'

const [lang = 'zh', directory = 'step2-additions-' + lang] = process.argv.slice(2)
const out = resolve(directory)
mkdirSync(out, { recursive: true })
setLanguageMode(lang)

async function web(url) {
  const tab = await openTab({ url, lang })
  await tab.page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
  await tab.page.locator('#sidebar-scroll [data-sx-session]').first().waitFor()
  return tab
}

await withDemo(['--verify-sources', '--chat-triage', '--cards'], async ({ api, command, web: url, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const dm = await until(async () => (await api('sessions')).sessions
    .find(s => s.source?.id === 'slack' && s.kind === 'person' && s.canDeliver), 'connected direct message', 30000)
  await sleep(1000)
  const group = (await api('sessions')).sessions.find(s => s.source?.id === 'slack' && s.kind === 'group')
  for (const name of ['waiting-dm', 'waiting-plan', 'waiting-group']) await command(name)
  const waiting = await until(async () => {
    const rows = (await api('ledger')).waiting_other.filter(item => item.systemOfRecord === 'chat')
    return rows.length === 3 && rows
  }, 'two promises from the same person and one in a group', 60000)
  const personal = waiting.filter(item => dm.authors.includes(item.counterparty?.ref))
  const titles = personal.map(item => item.conclusion).sort()
  assert.deepEqual(titles, ['压测报告', '排期表'].sort())
  const groupItem = waiting.find(item => !personal.includes(item))
  assert.equal(groupItem.conclusion, '验收记录')
  await command('share')
  await command('media')
  const shared = await until(async () => {
    const messages = (await api('sessions/' + encodeURIComponent(dm.id))).messages.filter(m => m.parts?.length)
    return messages.length === 2 && messages
  }, 'a shared card and multiple media parts', 30000)
  assert.deepEqual(shared.map(m => m.parts), [['card'], ['image', 'file']])
  const { browser, page, errors } = await web(url)
  try {
    const open = session => page.locator('#sidebar-scroll [data-sx-session="' + session.id + '"]').click()
    await open(dm)
    const rows = page.locator('#stage-body .mec-fold-card', { hasText: t('conv_waiting_badge') })
    await rows.nth(1).waitFor({ timeout: 10000 })
    assert.deepEqual((await rows.locator('strong').allTextContents()).sort(), titles)
    const parts = page.locator('#stage-body [data-parts]')
    const labels = shared.map(m => m.parts.map(kind => t('conv_part_' + kind)).join(' · '))
    await parts.nth(labels.length - 1).waitFor({ timeout: 10000 })
    assert.deepEqual(await parts.allTextContents(), labels)
    await rows.last().scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(out, 'person.png') })
    await parts.first().scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(out, 'parts.png') })
    console.log('PASS person rows and incoming parts', JSON.stringify({titles,labels}))
    await open(group)
    await page.locator('#stage-body .sx-bubble', { hasText: '验收记录' }).waitFor()
    assert.equal(await rows.count(), 0)
    assert.equal(await page.locator('#stage-body [data-conv="nudge"]').count(), 0)
    await page.screenshot({ path: join(out, 'group.png') })
    console.log('PASS separate group promise exists on the ledger and in the group, with no person controls')
    // Hold the real detail request until the menu opens. The ledger renders before the transcript.
    const detail = Promise.withResolvers()
    const request = url => decodeURIComponent(url.pathname) === '/core/api/sessions/' + dm.id
    await page.route(request, async route => { await detail.promise; await route.continue() })
    const row = rows.filter({ hasText: titles[1] })
    try {
      await open(dm)
      await row.locator('summary').click()
      assert.equal(await parts.count(), 0)
    } finally { detail.resolve() }
    await parts.nth(1).waitFor({ timeout: 10000 })
    await page.unroute(request)
    assert(await row.locator('[data-conv="nudge"]').isVisible(), 'the same waiting item must remain open after the transcript loads')
    await row.locator('[data-conv="nudge"]').click()
    const reply = page.locator('#stage-body article[data-private-reply]')
    await reply.waitFor({ timeout: 20000 })
    assert.equal(await reply.locator('.text-xs.muted').innerText(), t('conv_nudge_ask', { title: titles[1] }))
    await command('receipts')
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), [])
    await page.screenshot({ path: join(out, 'nudge.png') })
    console.log('PASS 1: the nudge asked the twin privately and its answer is shown in the room')

    // 2. An assistant's own note, added and removed in its setup.
    await page.locator('#dock-groups [data-rt]').first().click()
    await page.locator('#stage-header [data-sx-setup]').click()
    const noteButton = page.locator('#sx-setup [data-docs-note]')
    const specId = await noteButton.getAttribute('data-docs-note')
    assert(specId)
    await noteButton.click()
    const dialog = page.locator('dialog.doc-browser[open]')
    await dialog.waitFor()
    const content = 'Parity note: prefer primary sources'
    const editor = dialog.locator('[data-note] textarea')
    await editor.fill(content)
    await dialog.locator('[data-note] button').click()
    const notes = () => api('brain/notes/' + encodeURIComponent(specId)).then(r => r.items)
    const saved = await until(async () => {
      const items = await notes()
      return items.length === 1 && items[0]
    }, 'the saved note', 15000)
    await until(async () => await editor.isEnabled() && await dialog.locator('[data-display] pre').count() === 1,
      'the saved note opened in the dialog')
    assert.equal(await dialog.locator('[data-display] pre').innerText(), content)
    assert.equal(await dialog.locator('[data-remove]').count(), 1)
    await page.screenshot({ path: join(out, 'notes-before.png') })
    const removed = page.waitForResponse(res => res.request().method() === 'DELETE' &&
      res.url().endsWith('/api/brain/notes/' + encodeURIComponent(specId) + '/' + encodeURIComponent(saved.id)))
    await dialog.locator('[data-remove]').click()
    assert.equal((await removed).ok(), true)
    await until(async () => (await notes()).length === 0, 'the note removed', 15000)
    // The removal notice arrives before the refreshed list. Wait for both reads to finish.
    await dialog.locator('[data-list]').getByText(t('docs_empty_list'), { exact: true }).waitFor()
    assert.equal(await dialog.locator('[data-report]').innerText(), t('docs_removed', { title: saved.title }))
    assert.equal(await dialog.locator('[data-display]').innerText(), '')
    assert.equal(await dialog.locator('[data-remove]').count(), 0)
    await page.screenshot({ path: join(out, 'notes.png') })
    console.log('PASS 2: a note of', specId, 'was saved and then removed from its setup; Core lists none')
    await page.keyboard.press('Escape')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})

await withDemo(['--verify-sources', '--chat-triage', '--triage-party=third'], async context => {
  const { api, command, web: url } = context
  await api('sources/slack.user/install', 'POST', {})
  await until(async () => (await api('sessions')).sessions.some(s => s.source?.id === 'slack' && s.kind === 'group'), 'Slack sessions', 30000)
  await sleep(1000)
  await command('dm')
  await command('triage-group')
  await until(async () => (await api('sources')).items.find(s => s.id === 'slack.user')?.triage, 'the refusal on the source record', 30000)
  const { browser, page, errors } = await web(url)
  try {
    await page.locator('#btn-app-settings').click()
    await page.locator('#stage-header [data-sx-settings-tab="sources"]').click()
    const notice = page.locator('[data-sx-triage="refused"]')
    await notice.waitFor({ timeout: 10000 })
    assert.equal(await notice.innerText(), t('source_triage_model_not_first_party'))
    await page.screenshot({ path: join(out, 'sources.png') })
    assert.deepEqual(errors, [])
    console.log('PASS 3: settings › sources says why Slack conversations are not triaged:', await notice.innerText())
  } finally {
    await browser.close()
  }
  await command('triage-first-party')
  await command('restart')
  await until(async () => (await api('ledger')).pending_me.some(t => t.systemOfRecord === 'chat'), 'recovered triage', 30000)
  const source = (await api('sources')).items.find(s => s.id === 'slack.user')
  assert(source && !('triage' in source))
  const recovered = await web(context.web)
  try {
    await recovered.page.locator('#btn-app-settings').click()
    await recovered.page.locator('#stage-header [data-sx-settings-tab="sources"]').click()
    await recovered.page.locator('#stage-body').getByText('Slack', { exact: true }).first().waitFor({ timeout: 10000 })
    assert.equal(await recovered.page.locator('[data-sx-triage="refused"]').count(), 0)
    await recovered.page.screenshot({ path: join(out, 'sources-recovered.png') })
    assert.deepEqual(recovered.errors, [])
    console.log('PASS first-party recovery clears the refusal from the record and settings')
  } finally { await recovered.browser.close() }
}, { stderr: true })
