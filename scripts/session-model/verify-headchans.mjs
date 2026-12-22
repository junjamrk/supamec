import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { withDemo } from './demo-driver.mjs'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { outboundRequest } from '../../clients/supamec-web/public/data/outbound.js'
import { isEn, setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'
import { chiefSetupId, cliIconHtml, setupButton } from '../../clients/supamec-web/public/session-view.js'
import { rankPending } from '../../clients/supamec-web/public/data/desk-model.js'
import { createWorkspace } from '../../clients/supamec-web/public/workspace-ui.js'

// Evaluate function declarations only. No app startup, browser, or outbound actions.
const app = readFileSync(new URL('../../clients/supamec-web/public/app.js', import.meta.url), 'utf8')
await withDemo([], async ({ api }) => {
  const fields = { 'stage-header': {}, 'stage-body': {}, 'pa-input': {}, 'pa-send': {} }
  const clicks = []
  const ui = { route: 'chief', queueMode: 'leverage' }
  const document = {
    getElementById: id => fields[id], querySelectorAll: () => [], querySelector: () => ({}),
    addEventListener(type, fn) { if (type === 'click') clicks.push(fn) },
  }
  const scope = { ui, document, $: document.getElementById, isEn, t, chiefSetupId, cliIconHtml, setupButton, rankPending,
    outboundRequest, pauseChanging: false, mecSheetImage: null, chiefRequest: null, draftEdits: new Map(), rewrites: new Map() }
  runInNewContext(app.match(/^function \w+\(.*?^\}/gms).join('\n'), scope)
  globalThis.document = document
  try {
    scope.workspace = createWorkspace({ ...scope, renderAll() {} })
  } finally {
    delete globalThis.document
  }

  function render() {
    ui.route = 'chief'
    scope.renderChiefStage()
    return fields['stage-body'].innerHTML
  }

  function links(html, heading) {
    const group = html.match(/<section\b[^>]*>.*?<\/section>/gs)?.find(section => section.includes('>' + heading + '<'))
    const buttons = (group ?? '').matchAll(/<button\b[^>]*data-sx-session="([^"]+)"[^>]*>(.*?)<\/button>/gs)
    return [...buttons].map(([, id, body]) => {
      const row = ui.data.workspace.sessions.find(s => s.id === id)
      assert(body.includes(scope.esc(row.title)))
      assert(body.includes(scope.esc(row.subtitle ?? row.source)))
      if (row.attention === 'needs') assert(body.includes('>' + row.attentionCount + '<'))
      return id
    })
  }
  const core = { get: (path, query) => api(path.slice(5) + (query ? '?' + new URLSearchParams(query) : '')) }
  const read = () => loadBootstrap(core, { mode: 'local' })
  await api('proposals', 'POST', { kind: 'disclosure_rule' }, 201)
  ui.data = await read()
  const needs = (await api('sessions?attention=needs')).sessions.filter(s => s.kind !== 'superagent')
  const suggestions = (await api('sessions?attention=suggest')).sessions
  assert(needs.some(s => s.kind === 'person' && s.attentionCount > 1) && needs.some(s => s.kind === 'group'))
  assert(suggestions.some(s => s.kind === 'brain'))
  assert(ui.data.workspace.chief.needs && ui.data.workspace.chief.suggested)
  const html = render()
  const first = html.match(/data-mec-approve="([^"]+)"/)[1]
  const second = html.match(/data-mec-expand="([^"]+)"/)[1]
  assert(html.includes('data-mec-approve="' + first + '" id="btn-approve"'))
  const needIds = links(html, t('need_you'))
  const suggestIds = links(html, t('suggestions'))
  console.log('Chief links / sessions: needs %d/%d, suggest %d/%d', needIds.length, needs.length, suggestIds.length, suggestions.length)
  assert.deepEqual(needIds, needs.map(s => s.id))
  assert.deepEqual(suggestIds, suggestions.map(s => s.id))
  assert(html.indexOf('data-mec-expand=') < html.indexOf('data-sx-session="' + needIds[0] + '"'))
  setLanguageMode('en')
  const english = render()
  assert.deepEqual(links(english, t('need_you')), needIds)
  assert.deepEqual(links(english, t('suggestions')), suggestIds)
  setLanguageMode('zh')
  for (const id of [...needIds, ...suggestIds]) {
    ui.route = 'chief'
    const button = { dataset: { sxSession: id } }
    for (const click of clicks) click({ target: { closest: selector => selector === 'button' ? button : null } })
    const { session } = await api('sessions/' + encodeURIComponent(id))
    assert.equal(ui.route, session.kind === 'brain' ? 'brain' : 'view:' + session.id)
  }
  for (const id of [...needIds, ...suggestIds]) await api('sessions/' + encodeURIComponent(id), 'PATCH', { muted: true })
  ui.data = await read()
  ui.expandedFoldEpId = second
  const muted = render()
  assert(!muted.includes('>' + t('need_you') + '<') && !muted.includes('>' + t('suggestions') + '<'))
  assert.deepEqual([...muted.matchAll(/data-mec-approve="([^"]+)"/g)].map(m => m[1]), [first, second])
  assert(muted.includes('data-mec-approve="' + second + '" id="btn-approve"'))
  console.log('Bilingual rows, counts, session routes, muted groups and both priority actions passed')
})
