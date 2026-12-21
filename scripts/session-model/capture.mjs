import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Walks the 33 pages of the step-2 baseline. Targets are found by what the owner sees (session titles,
// assistant names), so the same walk runs on the prototype's fixture ids and on a real Core's ids.
// A target that is not on screen is recorded in pages.json as missing; the walk continues.
const SESSIONS = [
  ['oc_demo_lin', '小林', 'Xiao Lin'], ['oc_demo_zhou', '小周', 'Xiao Zhou'], ['sl_chen', '陈默', 'Chen Mo'], ['tg_zhao', '赵宁', 'Zhao Ning'],
  ['oc_demo_group', '发布 A 工作群', 'Release A group'], ['gh', 'GitHub'], ['trade', '模拟交易', 'Paper trading'],
]
const ASSISTANTS = [['codex', '工程师', 'Engineer'], ['claude', '分析师', 'Analyst'], ['opencode', '研究员', 'Researcher']]
const exact = names => new RegExp('^(?:' + names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$')

export async function capture(tab, dir, { only } = {}) {
  await mkdir(dir, { recursive: true })
  const page = tab.playwright
  const find = target => typeof target === 'string' ? page.locator(target).first() : target
  const click = target => find(target).click({ timeout: 3000 })
  const session = names => page.locator('#sidebar-scroll [data-sx-session]').filter({ has: page.locator('.side-title', { hasText: exact(names) }) }).first()
  const assistant = names => page.locator(names.map(n => `#dock-groups [data-rt][aria-label^="${n} ("]`).join(', ')).first()
  const pages = []
  const save = () => writeFile(join(dir, 'pages.json'), JSON.stringify(pages, null, 2))
  const visit = async (name, target) => {
    if (target) {
      try {
        await click(target)
      } catch (error) {
        pages.push({ name, missing: String(error.message).split('\n')[0] })
        return save()
      }
    }
    if (only && !only.includes(name)) return
    await tab.ax.move([1, 1])
    const state = await page.evaluate(() => ({
      title: document.querySelector('#stage-header')?.innerText.split('\n')[0],
      body: document.querySelector('#stage-body')?.innerText,
      error: document.querySelector('#error-banner:not(.hidden)')?.innerText,
      controls: document.querySelectorAll('#stage-wrap button').length,
    }))
    if (state.error || !state.body?.trim() || !state.controls) throw Error(name + ': ' + JSON.stringify(state))
    pages.push({ name, ...state, ...(tab.inspect && { audit: await tab.inspect() }) })
    const file = join(dir, name + '.' + (tab.extension ?? 'jpg'))
    await writeFile(file, await tab.screenshot({}), { flag: 'wx' })
    await save()
  }
  await find('#mec-boot-splash').waitFor({ state: 'detached' })
  await find('#sidebar-scroll [data-sx-session]').waitFor({ state: 'visible' })
  await visit('chief')
  await visit('setup-chief', '#stage-header [data-sx-setup]')
  await click('[data-sx-setup-close]')
  for (const [id, ...names] of ASSISTANTS) {
    await visit('assistant-' + id, assistant(names))
    await visit('setup-' + id, '#stage-header [data-sx-setup]')
    await click('[data-sx-setup-close]').catch(() => {})
  }
  await visit('brain-you', '#sidebar-scroll [data-sx-session="brain"], #sidebar-scroll [data-sx-session^="core:brain"]')
  for (const name of ['knowledge', 'skills', 'learning']) {
    await visit('brain-' + name, '#stage-header [data-sx-brain-tab="' + name + '"]')
    if (name === 'skills') await visit('brain-cli', '[data-sx-skill-src="cli"]')
  }
  for (const [id, ...names] of SESSIONS) await visit(id, session(names))
  await visit('code', '#sidebar-scroll [data-route^="session:"], #sidebar-scroll .side-sess-row[data-sx-session]')
  await visit('code-diff', '[data-stab="diff"]')
  await click('#sidebar-scroll [data-route="desk"]')
  await visit('tasks', '[data-sub="queue"]')
  await visit('canvas-project', '[data-sub="canvas"]')
  for (const axis of ['person', 'stage']) await visit('canvas-' + axis, '[data-axis="' + axis + '"]')
  await visit('settings-market', '#btn-app-settings')
  for (const id of ['sources', 'assistants', 'models', 'eager', 'more']) {
    await visit('settings-' + id, '#stage-header [data-sx-settings-tab="' + id + '"]')
  }
  await visit('collapsed', '#sidebar-scroll [data-sx-collapse="work"]')
  return pages.map(({ name, missing }) => missing ? name + ' (missing)' : name)
}
