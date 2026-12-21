import assert from 'node:assert/strict'
import { withDemo } from './demo-driver.mjs'
import { buildRuntimeView } from '../../clients/supamec-web/public/data/runtime-model.js'
import { detailView, indexSessions, sessionRows } from '../../clients/supamec-web/public/data/session-model.js'
import { frame, group, item, pill, side } from '../../clients/supamec-web/public/session-view.js'
import { t } from '../../clients/supamec-web/public/i18n.js'
import { worktreePage } from '../../clients/supamec-web/public/worktree-ui.js'

await withDemo([], async ({ api, workspace }) => {
  const { run } = await api('harness/runs', 'POST', { title: 'Worktree dispatch' })
  await api('harness/runs/' + run.runId + '/agents', 'POST', {
    specId: 'demo-engineer', cwd: workspace, autoStart: false,
  })
  const { sessions: records } = await api('sessions')
  const tree = records.find(s => s.kind === 'worktree' && s.runIds.includes(run.runId))
  const chief = records.find(s => s.kind === 'superagent')
  assert.equal(tree.foregroundSpecId, 'demo-engineer')
  const path = 'sessions/' + encodeURIComponent(tree.id)
  const foreground = 'demo-analyst'
  const helper = 'demo-researcher'
  const prompt = 'Review the worktree'

  const probe = await api('runtimes/probe')
  const data = { can: { sessions: true, harness: true }, connection: { mode: 'local' } }
  const state = { treeDrafts: new Map(), savingTrees: new Set() }
  async function refresh() {
    const harness = await api('harness/runs')
    data.runtime = buildRuntimeView({
      probe, harness, specs: harness.specs, chiefSpecId: chief.specId, approvals: [], local: { dock: { order: {}, hidden: [] } },
    })
  }
  async function page() {
    await refresh()
    const detail = await api(path)
    const [row] = sessionRows(indexSessions([detail.session]), { episodes: [] }, data.runtime)
    const ws = { chief, sessions: [row] }
    let action, posted
    const view = worktreePage({
      ui: { data }, state, ws, frame, group, item, pill, side, text: String, esc: String, assistantName: String,
      header: String, eagerBar: String, sessionTools: String, refresh,
      run(fn) { action = fn() },
      async apiPost(url, body) {
        assert.equal(url, '/core/' + path + '/dispatch')
        posted = await api(path + '/dispatch', 'POST', body)
        return posted
      },
    }, { ...row, ...detailView(detail) })
    const picker = view.body.match(/<select[^>]*name="assistantId"[^>]*>.*?<\/select>/s)?.[0]
    assert.match(picker, /<option value="">/)
    const background = picker.match(/<optgroup[^>]*>.*?<\/optgroup>/s)?.[0]
    const assistantId = { value: '' }
    const form = { elements: { prompt: { value: prompt }, assistantId }, querySelector: () => ({}) }
    view.bind({ querySelector: key => key === '[data-tree-dispatch]' ? form : {}, querySelectorAll: () => [] })
    return {
      html: view.body, picker, background, assistantId, form,
      async submit(target) {
        assistantId.value = target
        form.onsubmit({ preventDefault() {} })
        await action
        return posted
      },
    }
  }

  const initial = await page()
  assert.match(initial.background, /value="demo-researcher"/)
  assert.doesNotMatch(initial.background, / disabled/)
  initial.assistantId.value = helper
  initial.form.oninput()
  await api(path, 'PATCH', { foregroundSpecId: foreground })
  await api(path + '/dispatch', 'POST', { prompt, assistantId: helper }, 409)
  console.log('Core 409 after foreground switch')
  const switched = await page()
  assert.equal(switched.assistantId.value, '', 'Web restored a background target without an active foreground')
  assert.match(switched.background, /<optgroup[^>]* disabled[^>]*>.*?value="demo-researcher"/s)
  assert.match(switched.html, /<select[^>]*data-tree-foreground[^>]*>.*?value="demo-researcher"/s)
  assert(switched.html.includes('value="' + prompt + '"'))
  const hint = switched.picker.match(/aria-describedby="([^"]+)"/)?.[1]
  assert(hint && switched.html.includes('id="' + hint + '"') && switched.html.includes(t('mac_room_backgroundHint')))
  assert.equal(await switched.submit(helper), undefined)
  const parent = await switched.submit('')
  const active = await page()
  assert.match(active.background, /value="demo-researcher"/)
  assert.doesNotMatch(active.background, / disabled/)
  assert(!active.html.includes(t('mac_room_backgroundHint')))
  const child = await active.submit(helper)
  const { sessions } = await api('harness/runs/' + parent.runId)
  assert.equal(sessions.find(s => s.sessionId === parent.sessionId).agentSpecId, foreground)
  const delegated = sessions.find(s => s.sessionId === child.sessionId)
  assert.equal(delegated.agentSpecId, helper)
  assert.equal(delegated.parentSessionId, parent.sessionId)
  console.log('Web blocked stale selection, dispatched to foreground, then delegated to its child')
  await api(path, 'PATCH', { foregroundSpecId: helper })
  await api(path + '/dispatch', 'POST', { prompt, assistantId: foreground }, 409)
  assert.match((await page()).background, /<optgroup[^>]* disabled[^>]*>.*?value="demo-analyst"/s)
  console.log('A child alone cannot enable background dispatch')
})
