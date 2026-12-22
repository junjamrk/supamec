import assert from 'node:assert/strict'
import { assistantControls } from '../../clients/supamec-web/public/assistant-ui.js'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { t } from '../../clients/supamec-web/public/i18n.js'
import * as view from '../../clients/supamec-web/public/session-view.js'
import { settingsPage } from '../../clients/supamec-web/public/settings-ui.js'
import { EXTERNAL_CLI_RUNTIMES, isExternalCliRuntime } from '../../core/harness/runtime-ids.ts'
import { withDemo } from './demo-driver.mjs'

await withDemo([], async ({ api }) => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', { value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } })

  // Capture only the setup markup in memory. No browser or DOM is needed.
  globalThis.document = {
    createElement: () => ({ setAttribute() {}, querySelector: () => ({}) }),
    body: { appendChild() {} },
  }
  const app = (await api('apps')).items.find(row => row.id === 'build-watch')
  await api('apps/build-watch/install', 'POST', { digest: app.digest })
  await api('harness/specs', 'POST', {
    specId: 'mec', role: 'custom', runtimeId: 'internal', name: 'Statement reviewer', memoryScope: 'work',
  })
  const specs = (await api('harness/specs')).specs
  const pack = specs.find(s => s.enabled && s.specId.startsWith('app.build-watch.'))
  assert(pack)
  await api('brain/notes/' + encodeURIComponent(pack.specId), 'GET', undefined, 404)
  const { assistants } = await api('skills')
  assert(!assistants.some(s => s.specId === pack.specId))

  const core = { get: path => api(path.slice('/api/'.length)) }
  const ui = {}
  const ctx = {
    ...view, ui, state: { settingsTab: 'assistants' }, get ws() { return ui.data.workspace },
    esc: String, text: String, assistantName: id => id, $: () => null, eagerBar: () => '',
    run: fn => fn(),
    apiPost: (path, body) => runDeskAction(core, ui.data, path, body),
    async refresh() { ui.data = await loadBootstrap(core, { mode: 'local' }) },
  }
  await ctx.refresh()
  const [first, second] = ui.data.runtime.runtimes
  const target = 'harness/specs/' + encodeURIComponent(second.id)
  const { spec } = await api(target, 'PATCH', { memoryScope: 'owner' })
  assert.equal(spec.memoryScope, 'work')
  for (const rt of [first, second]) {
    await ctx.apiPost('/desk/runtimes/' + encodeURIComponent(rt.id) + '/toggle', { hidden: true })
  }
  await ctx.refresh()
  const ws = ctx.ws
  assert(ws.sessions.some(s => s.kind === 'app' && s.packId === app.id))
  const expected = [ws.chief.specId, ...ws.sessions.filter(s => s.kind === 'assistant').map(s => s.specId)].sort()
  assert.equal(view.chiefSetupId(ws), ws.chief.specId)
  assert.notEqual(ws.chief.specId, 'mec')
  assert.equal(ws.setups.mec.spec.specId, 'mec')
  assert.equal(ws.setups.mec.spec.role, 'custom')
  assert.equal(ws.setups[ws.chief.specId].spec.role, 'chief')
  assert.equal(view.chiefSetupId({ ...ws, chief: {} }), null)
  console.log('PASS independent settings for Chief and assistant ID mec')
  const page = settingsPage(ctx)
  const setup = id => {
    ctx.state.setup = id
    return assistantControls(ctx).renderSetup().innerHTML
  }
  const external = setup(second.id)
  const scopes = html => Object.fromEntries(Array.from(html.matchAll(/<button [^>]*data-sx-scope="([^"]+)"[^>]*>/g),
    ([button, key]) => [key, !button.includes(' disabled')]))
  const restoreIds = html => Array.from(html.matchAll(/data-sx-dock-show="([^"]+)"/g), m => m[1]).sort()
  const hidden = [first.id, second.id].sort()
  console.log('build-watch', pack.specId, 'notes=404, skill target absent')
  console.log('setups', Object.keys(ws.setups), 'restore', restoreIds(page.body),
    'external owner saved as', spec.memoryScope, 'available scopes', scopes(external))
  assert.deepEqual(Object.keys(ws.setups).sort(), expected)
  assert.deepEqual(ws.brain.readers.map(row => row.id).sort(), expected)
  assert.equal(ws.settings.summary.assistants, expected.length)
  assert.deepEqual(Array.from(page.body.matchAll(/data-sx-setup="([^"]+)"/g), m => m[1]).sort(), expected)
  assert.deepEqual(restoreIds(page.body), hidden)
  assert(page.body.includes(t('settings_show_in_dock')))
  assert.deepEqual(scopes(external), { owner: false, work: true, run: true, none: true })
  assert(external.includes(t('assistant_cli_scope_limit')))
  assert(external.includes('data-docs-note="' + second.id + '"'))
  const internal = setup(ws.chief.specId)
  assert.deepEqual(scopes(internal), { owner: true, work: true, run: true, none: true })
  assert(!internal.includes(t('assistant_cli_scope_limit')))

  const sample = ws.setups[second.id]
  for (const runtimeId of [...EXTERNAL_CLI_RUNTIMES, 'local:ACP:demo', 'local:codex-test', 'internal', 'custom']) {
    ws.setups[second.id] = { ...sample, program: runtimeId, spec: { ...sample.spec, runtimeId } }
    assert.equal(scopes(setup(second.id)).owner, !isExternalCliRuntime(runtimeId), runtimeId)
  }
  ws.setups[second.id] = sample

  let click
  page.bind({ querySelectorAll: selector => selector === '[data-sx-dock-show]' ? [{
    dataset: { sxDockShow: second.id },
    addEventListener(event, fn) { if (event === 'click') click = fn },
  }] : [] })
  await click()
  assert.deepEqual(ui.data.runtime.runtimes.filter(rt => rt.hidden).map(rt => rt.id), [first.id])
  assert.deepEqual(restoreIds(settingsPage(ctx).body), [first.id])
  console.log('PASS assistant registry, hidden Dock restore and brain scope')
})
