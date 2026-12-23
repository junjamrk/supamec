import { isEn } from '/i18n.js'
import { group, item, side, pill, frame } from '/session-view.js'
import { worktreePage } from './tree-dispatch.js'
import { runBoard, bindRunBoard } from './checks.js'

const L = (zh, en) => isEn() ? en : zh

export function sampleTrees() {
  const tree = (id, branch, title, goal, busy) => {
    const cwd = '~/worktrees/supamec/' + branch
    const run = { runId: 'run_' + id, owner: 'demo', title, goal, state: busy ? 'running' : 'stopped' }
    const lead = {
      id: 'lead_' + id, title, goal, kind: 'worker', specId: 'local:codex', runId: run.runId,
      status: busy ? 'working' : 'done', hasLiveExec: busy, cwd, branch, updatedAt: 1,
    }
    const review = {
      ...lead, id: 'review_' + id, parentSessionId: lead.id, specId: busy ? 'local:opencode' : 'local:claude',
      goal: busy ? L('复现光标偏移', 'Reproduce pointer drift') : L('核对相同时间的顺序', 'Check ties'),
      status: 'done', hasLiveExec: false,
    }
    const runs = [run], executions = [lead, review]
    if (id === 'tree_release') {
      const runId = 'prior_order'
      const title = L('语法检查', 'Syntax check')
      runs.push({ ...run, runId, title, goal: title })
      const prior = { runId, goal: title, updatedAt: 0 }
      executions.push({ ...lead, ...prior, id: 'lead_prior_order' },
        { ...review, ...prior, id: 'review_prior_order', parentSessionId: 'lead_prior_order' })
    }
    return {
      id, name: title, title, parent: 'supamec', repository: 'supamec', glyph: 'code', kind: 'worktree', scenario: 'code',
      source: L('本地样例', 'Local example'), owner: run.owner, cwd, foregroundSpecId: lead.specId,
      runs, runIds: runs.map(row => row.runId), executions,
    }
  }
  return [
    tree('tree_release', 'session-order', L('会话列表排序', 'Session ordering'),
      L('相同时间创建的会话保持原顺序', 'Preserve the order of sessions created at the same time'), false),
    tree('tree_canvas', 'canvas-zoom', L('修复画布缩放', 'Fix canvas zoom'),
      L('缩放时让光标始终指向同一条线索', 'Keep the same clue under the pointer while zooming'), true),
  ]
}

function openExample(ctx, tree, id) {
  const s = tree.executions.find(row => row.id === id)
  if (!s) return
  const dialog = document.createElement('dialog')
  dialog.className = 'sx-tree-example'
  dialog.setAttribute('aria-label', ctx.assistantName(s.specId))
  dialog.innerHTML = `<form method="dialog" class="between">
    <strong>${ctx.esc(ctx.assistantName(s.specId))} · ${ctx.esc(tree.name)}</strong>
    <button class="btn-pill">${L('关闭', 'Close')}</button></form>
    <p>${ctx.esc(s.goal)}</p>
    <p>${ctx.esc(s.summary || (s.hasLiveExec ? L('正在执行', 'In progress') : L('任务已结束', 'Task finished')))}</p>`
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
}

function sampleDispatch(tree, body) {
  const { prompt, assistantId, background, requestId } = body
  const specId = assistantId ?? tree.foregroundSpecId
  const parent = tree.executions.find(s => s.specId === tree.foregroundSpecId && s.hasLiveExec && !s.parentSessionId)
  const runId = parent?.runId ?? 'run_' + requestId
  if (!parent) {
    tree.runIds.unshift(runId)
    tree.runs.unshift({ runId, owner: tree.owner, title: tree.title, goal: prompt, state: 'stopped' })
  }
  const summary = tree.id === 'tree_release'
    ? L('示例答复 · 按创建时间稳定排序，时间相同的会话保留原顺序。',
        'Example reply · A stable sort by creation time preserves the original order for ties.')
    : L('示例答复 · 先减去画布偏移，再按缩放比例换算坐标。',
        'Example reply · Subtract the canvas offset before scaling the coordinates.')
  const sessionId = 'session_' + requestId
  tree.executions.unshift({
    id: sessionId, runId, title: prompt, goal: prompt, specId, cwd: tree.cwd,
    status: 'done', hasLiveExec: false, updatedAt: Date.now(), summary,
    kind: background ? 'helper' : 'worker', parentSessionId: background ? parent?.id : undefined,
    branch: tree.executions[0].branch,
  })
  return { sessionId, runId }
}

export function sampleWorktree(app, state, tree, header, eagerBar, assistantName) {
  const runtimes = app.ui.data.runtime.runtimes.filter(r => r.hostId === 'local').map(r =>
    ({ ...r, specId: r.id, program: r.channel, name: assistantName(r.id) }))
  const runtime = { runtimes, runs: tree.runs, sessions: tree.executions }
  const ui = {
    get route() { return app.ui.route === 'sx:' + tree.id ? 'view:' + tree.id : app.ui.route },
    data: { connection: { mode: 'local' }, can: { sessions: true, harness: true }, runtime },
  }
  const ctx = {
    state, ui, ws: app.ui.data.workspace, header, eagerBar, assistantName, sessionTools: () => '',
    group, item, side, pill, text: app.esc, esc: app.esc,
    frame: (hud, stream, bar, inspector) => frame(hud, runBoard(ctx, tree) + stream, bar, inspector),
    run: fn => fn(), refresh: app.renderAll, renderAll: app.renderAll,
    patchSession(_id, change) { tree.foregroundSpecId = change.foregroundSpecId ?? 'local:codex' },
    apiPost(_url, body) { return sampleDispatch(tree, body) },
    rtCtrl: { openSessionStage: id => openExample(ctx, tree, id) },
  }
  const view = worktreePage(ctx, tree)
  return {
    ...view,
    bind(root) {
      view.bind(root)
      bindRunBoard(root, ctx, tree)
      for (const button of root.querySelectorAll('[data-sx-session]')) {
        button.onclick = event => {
          event.stopPropagation()
          openExample(ctx, tree, button.dataset.sxSession)
        }
      }
    },
  }
}
