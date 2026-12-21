// Only the disposable demo daemon talks to the fixed providers, programs and Slack source.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'
import { ask, budget, meteredDemo, warm } from './check-limits.mjs'
import { install, addReader } from './check-wait.mjs'
import { inject } from './inject.mjs'
import { checkReceiptBoundaries } from './receipt-boundaries.mjs'
import { direct, signature, moved } from './traffic.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const variants = [
  ['zh', 'zh', 'light', 1440], ['en', 'en', 'light', 1440],
  ['dark', 'zh', 'dark', 1440], ['1100', 'en', 'light', 1100],
]
const receipts = 'models/reading/receipts'
const selected = process.argv[2] ?? 'zh'
const chosen = variants.filter(([id]) => selected === '--all' || selected === id)
assert(chosen.length)
for (const [id, lang, theme, width] of chosen) {
  const output = resolve('.audit/connect-reading/r8-receipts-web', id)
  const en = lang === 'en'
  const fmt = n => n.toLocaleString(en ? 'en-US' : 'zh-CN')
  mkdirSync(output, { recursive: true })
  const estimate = id === 'dark'
  await withDemo([...meteredDemo, '--programs', ...(estimate ? ['--estimate-usage'] : [])], async ctx => {
    const { web, api, command, rows } = ctx
    const { counts, get, view, waiting, usage } = budget(ctx)
    const { page, browser, errors } = await openTab({ url: web, lang, theme, width })
    const $ = selector => page.locator(selector)
    const click = selector => $(selector).click()
    const field = name => $('dialog.sx-settings-dialog form [name="' + name + '"]')
    const close = async () => { await click('dialog.sx-settings-dialog [data-close]'); await $('dialog.sx-settings-dialog').waitFor({ state: 'detached' }) }
    const action = key => click('[data-reading-' + key + ']')
    const expected = async mode => {
      await $('[data-reading-mode="' + mode + '"]').waitFor()
      const current = await view()
      if (current) assert.equal(current.mode, mode)
    }
    const refresh = async () => {
      const loaded = page.waitForResponse(r => r.url().includes('/models/reading/receipts?days=1'))
      await action('reload')
      assert.equal((await loaded).status(), 200)
      await page.waitForTimeout(100)
    }
    const settings = async () => {
      await $('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
      await click('#btn-app-settings')
      await click('#stage-header [data-sx-settings-tab="models"]')
      await $('[data-reading-reload]').waitFor()
      await $('[data-provider-add]').waitFor()
    }
    const take = async name => {
      await page.mouse.move(10, 10)
      await page.waitForTimeout(630)
      const result = await page.evaluate(() => {
        const main = document.querySelector('dialog[open]') ?? document.querySelector('.mec-stream-inner')
        return {
          width: document.body.scrollWidth - innerWidth, content: main.scrollWidth - main.clientWidth,
          untranslated: /\breading_[a-z]+\b/.test(main.innerText),
        }
      })
      assert(result.width <= 1 && result.content <= 1, name + ' overflowing ' + JSON.stringify(result))
      assert(!result.untranslated, name)
      await page.screenshot({ path: join(output, name + '.png') })
    }
    const change = async (patch, mode) => {
      await action('limits')
      for (const [key, value] of Object.entries(patch)) await field(key).fill(String(value))
      await click('dialog.sx-settings-dialog [type="submit"]')
      await $('dialog.sx-settings-dialog').waitFor({ state: 'detached' })
      const limits = await get()
      for (const [key, value] of Object.entries(patch)) assert.equal(limits.settings[key], value, key)
      await expected(mode)
    }
    const dropTo = async (ratio, mode) => {
      const used = (await view()).used
      await change({ dailyTokens: Math.floor(used / ratio) }, mode)
      await take(mode)
      console.log('PASS', id, mode, used, '/', (await view()).ceiling)
    }
    const matches = async (query = '?days=1') => {
      const report = await api(receipts + query)
      const form = $('dialog.sx-settings-dialog [data-receipt-result]')
      await until(async () => {
        const text = await form.innerText()
        return report.items.length ? text.includes(report.from) &&
          text.includes(en ? 'Calls ' + fmt(report.totals.calls) : fmt(report.totals.calls) + ' 次调用')
          : text.includes(en ? 'No calls match' : '没有符合条件的调用')
      }, 'filtered total ' + query)
      assert.equal(await form.locator('[data-reading-row]').count(), report.items.length)
      for (const row of report.items) {
        const key = row.source ?? row.origin
        const text = await form.locator('[data-reading-row="' + key + '"]').locator('../..').innerText()
        const show = (n, zh, english) => assert(text.includes(en ? english + ' ' + fmt(n) : zh + ' ' + fmt(n)), text)
        if (row.unreported < row.calls) {
          show(row.input, '输入', 'Input')
          show(row.output, '输出', 'Output')
          assert(text.includes(fmt(row.input + row.output)))
        }
        if (row.measured) assert(text.includes(en ? 'Measured ' + fmt(row.measured) : '实测 ' + fmt(row.measured) + ' 次'))
        if (row.estimated) assert(text.includes(en ? 'Estimated ' + fmt(row.estimated) : '估算 ' + fmt(row.estimated) + ' 次'))
        if (row.unreported) assert(text.includes(en ? 'Unreported ' + fmt(row.unreported) : '未报告 ' + fmt(row.unreported) + ' 次'))
        if (row.costUsd !== null) {
          const dollars = row.costUsd.toLocaleString(en ? 'en-US' : 'zh-CN', {
            style: 'currency', currency: 'USD', maximumFractionDigits: 8,
          })
          assert(text.includes(dollars), dollars)
        } else assert(text.includes(en ? 'Cost unknown' : '费用未知'))
        if (row.source) assert(text.includes(en ? 'Messages read ' + fmt(row.messages) : '读了 ' + fmt(row.messages) + ' 条'))
        if (row.tasks) show(row.tasks, '待办', 'Tasks')
        if (row.deadlines) show(row.deadlines, '期限', 'Deadlines')
        if (row.changes) show(row.changes, '变化', 'Changes')
        if (row.links) show(row.links, '线索关联', 'Clue links')
      }
      return report
    }
    const checks = []
    try {
      page.setDefaultTimeout(11000)
      await settings()
      await expected('no_source')
      assert.equal((await api(receipts)).totals.calls, 0)
      assert((await $('#stage-body').innerText()).includes(en ? 'No model calls yet' : '还没有模型调用'))
      await take('empty')
      await action('open')
      await matches()
      await take('receipt-empty')
      await close()
      await action('limits')
      await field('subscriptionPercent').fill('80')
      await field('subscriptionHistoryPercent').fill('20')
      await click('dialog.sx-settings-dialog [type="submit"]')
      await $('dialog.sx-settings-dialog [role="alert"]').waitFor()
      assert.equal((await get()).settings.subscriptionPercent, 10)
      await close()
      console.log('PASS', id, 'fresh account, no calls, empty receipt and invalid share refused')
      if (id === 'zh') {
        // Drop one browser read. The retry must use the real endpoint and leave provider setup available.
        await page.route('**/core/api/models/reading/receipts?*', route => route.abort('failed'), { times: 1 })
        await action('reload')
        await until(async () => (await $('[data-reading-reload]').innerText()) === '重试', 'retry shown')
        assert(await $('[data-provider-add]').isVisible())
        await take('retry')
        await refresh()
        assert.equal(await $('[data-reading-reload]').innerText(), '刷新')
        // Another owner surface saves during editing. The stale draft must never win.
        await action('limits')
        await field('dailyTokens').fill('12345')
        await api('models/reading/limits', 'PATCH', { dailyTokens: 501000 })
        await click('dialog.sx-settings-dialog [type="submit"]')
        await $('dialog.sx-settings-dialog [role="alert"]').waitFor()
        assert.equal((await get()).settings.dailyTokens, 501000)
        await take('conflict')
        await close()
        await change({ dailyTokens: 500000 }, 'no_source')
        assert(errors.every(e => (e.kind === 'http' && e.status === 409 && e.url.endsWith('/reading/limits')) ||
          (e.kind === 'console' && (e.text.includes('ERR_FAILED') || e.text.includes('409')))), JSON.stringify(errors))
        errors.length = 0
        console.log('PASS one dropped HTTP read, explicit retry, concurrent settings change preserved')
      }
      if (process.argv.includes('--smoke')) return

      await install(ctx)
      const provider = await api('models/connections', 'POST', {
        name: 'Team API', baseUrl: 'https://metered.invalid/v1', wireApi: 'chat', models: ['fixture-a'],
        costPerMillionInputTokens: 1, costPerMillionOutputTokens: 2,
      })
      await api('models/connections/uses', 'PUT', {
        purpose: 'reading', selected: { id: provider.id, model: 'fixture-a', kind: 'provider' },
      })
      await addReader(ctx, 'fixture-b', 'thinking')
      await warm(ctx)
      await ask(api)
      const program = (await api('runtimes/programs')).programs.find(p => p.id === 'codex')
      assert(program?.specId)
      const { run } = await api('harness/runs', 'POST', { title: 'Usage' })
      await api('harness/runs/' + run.runId + '/agents', 'POST', {
        specId: program.specId, prompt: 'Confirm the request', autoStart: true,
      })
      await until(async () => (await api(receipts)).totals.owner.unreported > 0, 'fixed ACP receipt')
      await page.reload()
      await settings()
      await expected('full')
      page.on('request', request => {
        if (request.method() !== 'GET' && /\/(programs|local|inspect|test|measure)(?:\?|$)/.test(request.url())) checks.push('unexpected request')
      })
      await action('limits')
      await take('limits')
      await close()
      await change({ dailyTokens: 500010, historyTokens: 110000, reservePercent: 26, subscriptionPercent: 12,
        subscriptionHistoryPercent: 3, estimatedCalls: 110, windowMinutes: 310, slowFactor: 5 }, 'full')
      await change({ reservePercent: 25 }, 'full')
      await dropTo(0.5, 'no_deep')
      const cut = counts().n
      await inject(command, [{ room: 'dm', text: direct }])
      await until(() => waiting('deep') && counts().digest === cut + 1, 'one waiting deep read')
      await dropTo(0.64, 'slow')
      await dropTo(0.75, 'judge')
      await inject(command, [{ room: 'group', text: signature }])
      await until(() => counts().judged === cut + 2 && waiting('digest'), 'judgment reserve')
      await dropTo(1, 'rules')
      assert((await $('#stage-body').innerText()).includes(en ? 'Rules only today' : '今天只按规则处理'))
      const before = usage().length
      await inject(command, [{ room: 'dm', text: direct }])
      await until(() => waiting('judge'), 'waiting judgment')
      await refresh()
      await action('changes')
      assert.equal(await $('[data-reading-wait]').count(), (await get()).waiting.length)
      assert.equal(await $('[data-reading-change]').count(), (await get()).changes.length)
      await take('waiting')
      await close()
      await action('toggle')
      await expected('paused')
      await take('paused')
      await inject(command, [{ room: 'group', text: moved }])
      await until(() => waiting('judge', 'paused') > 0, 'paused new arrival')
      await ask(api)
      assert.equal(usage().length, before)
      await change({ dailyTokens: 500000 }, 'paused')
      await action('toggle')
      await expected('full')
      await until(() => counts().judged === cut + 4 && counts().digest === cut + 4 && counts().deep === 3,
        'all pending work caught up', 20000)
      assert.equal((await get()).waiting.length, 0)
      assert.equal(usage().filter(row => row.stage === 'deep').length, 3)
      assert.equal(rows('SELECT count(DISTINCT judge_call) AS n FROM reading_items')[0].n,
        usage().filter(row => row.stage === 'judge').length)
      await until(() => rows('SELECT 1 FROM reading_items WHERE projected_at IS NULL AND rules IS NULL').length === 0, 'graph caught up')
      await refresh()
      await take('restored')
      const finalAttempts = rows('SELECT id FROM model_usage ORDER BY seq')
      await action('open')
      const all = await matches()
      assert(all.totals.owner.calls > 0 && all.totals.owner.unreported)
      const source = all.items.find(row => row.source === 'slack')
      assert.equal(source[estimate ? 'estimated' : 'measured'], source.calls)
      assert(source.costUsd > 0)
      await take('receipt')
      await click('dialog.sx-settings-dialog [data-days="7"]')
      await matches('?days=7')
      for (const stage of ['judge', 'deep', 'history', 'digest']) {
        await field('stage').selectOption(stage)
        await matches('?days=7&stage=' + stage)
      }
      await field('model').selectOption('fixture-a')
      await matches('?days=7&stage=digest&model=fixture-a')
      await take('filtered')
      await field('model').selectOption('fixture-b')
      assert.equal((await matches('?days=7&stage=digest&model=fixture-b')).items.length, 0)
      await take('filtered-empty')
      await field('stage').selectOption('')
      await matches('?days=7&model=fixture-b')
      await take('owner')
      await close()
      await action('changes')
      await take('changes')
      await close()
      await checkReceiptBoundaries(ctx)
      assert.deepEqual(finalAttempts, rows('SELECT id FROM model_usage ORDER BY seq'))
      assert.deepEqual(checks, [])
      assert.deepEqual(errors, [])
      console.log('PASS', id, 'full receipt matches API, all filters, owner separated, no automatic calls, resume once',
        JSON.stringify(all.totals))
    } finally {
      await browser.close()
    }
  })
}

