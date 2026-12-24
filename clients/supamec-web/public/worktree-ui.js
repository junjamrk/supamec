import { t } from './i18n.js'
import { detailStatus, sessionLinks } from './session-view.js'

const enc = encodeURIComponent
const active = s => ['working', 'blocked', 'idle'].includes(s.status)
const statuses = { working: 'rtui_running', blocked: 'rtui_blocked', idle: 'rtui_idle', done: 'rtui_done', failed: 'rtui_failed', lost: 'rtui_lost' }

export function worktreePage(ctx, tree) {
  const { ui, state, text, esc, assistantName, side, item, group, rtCtrl } = ctx
  const { runtime, can } = ui.data
  const editable = can.sessions && ui.data.connection.mode === 'local'
  const roster = runtime.runtimes.filter(r => r.specId && r.specId !== ctx.ws.chief.specId)
  const foreground = tree.foregroundSpecId
  const current = roster.find(r => r.specId === foreground)
  const selectable = roster.filter(r => r.auth === 'ok' && r.specId !== foreground)
  const options = selectable.map(r => `<option value="${esc(r.specId)}">${text(r.name)}</option>`).join('')
  const owner = foreground ? assistantName(foreground) : t('tree_default')
  const choose = editable ? `<select class="inline-input" data-tree-foreground aria-label="${t('tree_foreground')}">
    <option value="">${t('tree_default')}</option>
    ${foreground ? `<option value="${esc(foreground)}" selected>${text(owner)}</option>` : ''}${options}
  </select>` : text(owner)

  const runs = new Map(runtime.runs.map(run => [run.runId, run]))
  const sessions = Map.groupBy(tree.executions, s => s.runId)
  const open = (s, label) => `<button class="btn-link" data-sx-session="${esc(s.id)}">${label}</button>`
  const name = s => text(s.specId ? assistantName(s.specId) : s.role || s.program)
  const status = s => t(statuses[s.status] ?? 'rtui_idle')
  const running = [], history = []
  for (const id of tree.runIds ?? []) {
    const run = runs.get(id)
    if (!run) {
      history.push(`<button class="btn-pill truncate" data-tree-run="${esc(id)}">${t('tree_previous')} · ${text(id)}</button>`)
      continue
    }
    const agents = sessions.get(id) ?? []
    const target = agents.some(active) || run.state === 'running' || run.state === 'blocked' ? running : history
    target.push(item({
      title: text(run.title), desc: run.goal !== run.title ? text(run.goal) : '',
      actions: agents.map(s => open(s, name(s) + ' · ' + status(s))).join(''),
    }))
  }
  const background = tree.executions.filter(s => active(s) && s.kind !== 'chief' && (!ctx.ws.chief.specId || s.specId !== ctx.ws.chief.specId) &&
    (s.parentSessionId || (foreground && s.specId !== foreground)))
  const bgReplies = tree.executions
    .filter(s => (s.parentSessionId || s.kind === 'helper') && s.summary && (tree.runIds ?? []).includes(s.runId))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const bgRepliesHtml = bgReplies.length ? group(t('cockpit_bg_replies'), String(bgReplies.length)) +
    bgReplies.map(s => `<article class="sx-item" data-tree-result="${esc(s.id)}">
      <div class="between"><strong>${name(s)}</strong>${open(s, t('settings_open_session') + ' →')}</div>
      <p class="text-sm">${text(s.summary)}</p>
    </article>`).join('') : ''
  const inspector = side(t('tree_foreground'), choose) +
    side(t('session_background'), background.map(s => `<p>${open(s, name(s) + ' · ' + status(s))}<br><small>${text(s.title)}</small></p>`).join('') || t('setup_empty')) +
    sessionLinks(ctx, t('conv_related'), tree.related)
  const stream = detailStatus(tree) + bgRepliesHtml + group(t('tree_active_runs'), String(running.length)) +
    (running.join('') || `<div class="text-xs muted">${t(history.length ? 'setup_empty' : 'tree_no_runs')}</div>`) +
    (history.length ? group(t('tree_history')) + history.join('') : '')
  const canDispatch = editable && can.harness && Boolean(tree.cwd) && !tree.remote && !tree.failed && !tree.loading && (!foreground || current?.auth === 'ok' || selectable.length > 0)
  const draft = state.treeDrafts.get(tree.id) ?? { prompt: '', assistantId: '' }
  const bar = canDispatch ? `<form class="mec-omnibar-wrap" data-tree-dispatch>
    <div class="mec-omnibar">
      ${options ? `<select class="mini-select" aria-label="${t('session_assistant')}" name="assistantId" aria-describedby="tree-background-hint">
        ${current ? `<option value="">${t('tree_as_foreground')} · ${text(owner)}</option>` : ''}
        <optgroup label="${t('tree_as_background')}">${selectable.map(r => `<option value="${esc(r.specId)}">${t('tree_as_background')} · ${text(r.name)}</option>`).join('')}</optgroup>
      </select>
      <small class="text-xs muted" id="tree-background-hint">${t('cockpit_bg_anytime')}</small>` : ''}
      <div class="composer-row">
        <input name="prompt" type="text" required maxlength="16000" autocomplete="off" value="${esc(draft.prompt)}" placeholder="${t('session_new_task')}" />
        <button type="submit" class="send-circle" aria-label="${t('dispatch_go')}">↑</button>
      </div>
    </div>
  </form>` : ''
  return {
    header: ctx.header(tree, text(tree.parent), ctx.eagerBar(tree.id, { label: t('level_title'), inherit: true }) + ctx.sessionTools(tree)),
    body: ctx.frame(ctx.pill(text(tree.cwd || tree.sub || tree.parent)), stream, bar, inspector),
    bind(root) {
      const select = root.querySelector('[data-tree-foreground]')
      const form = root.querySelector('[data-tree-dispatch]')
      const pending = state.savingTrees.has(tree.id)
      if (select) {
        select.disabled = pending
        select.onchange = () => ctx.run(async () => {
          state.savingTrees.add(tree.id)
          select.disabled = true
          try {
            draft.assistantId = ''
            await ctx.patchSession(tree.id, { foregroundSpecId: select.value || null })
          } finally {
            state.savingTrees.delete(tree.id)
            if (ui.route === 'view:' + tree.id) ctx.renderAll()
          }
        })
      }
      for (const button of root.querySelectorAll('[data-tree-run]')) {
        button.onclick = () => ctx.run(async () => {
          button.disabled = true
          try {
            await ctx.apiGet('/desk/runs/' + enc(button.dataset.treeRun))
            await ctx.refresh()
          } finally { button.disabled = false }
        })
      }
      if (!form) return
      const { prompt, assistantId } = form.elements
      if (assistantId && selectable.some(r => r.specId === draft.assistantId)) assistantId.value = draft.assistantId
      form.oninput = () => {
        draft.prompt = prompt.value
        draft.assistantId = assistantId?.value ?? ''
        state.treeDrafts.set(tree.id, draft)
      }
      const button = form.querySelector('button[type="submit"]') ?? form.querySelector('button')
      button.disabled = pending
      form.onsubmit = event => {
        event.preventDefault()
        if (!prompt.value.trim() || state.savingTrees.has(tree.id)) return
        const targetBg = assistantId?.value ?? ''
        const body = { prompt: prompt.value.trim(), requestId: crypto.randomUUID() }
        if (targetBg) {
          body.assistantId = targetBg
          body.background = true
        }
        state.savingTrees.add(tree.id)
        button.disabled = true
        if (select) select.disabled = true
        void ctx.run(async () => {
          try {
            const { sessionId, runId } = await ctx.apiPost('/core/sessions/' + enc(tree.id) + '/dispatch', body)
            state.treeDrafts.delete(tree.id)
            await ctx.refresh()
            if (!ui.data.runtime.sessions.some(s => s.id === sessionId)) {
              await ctx.apiGet('/desk/runs/' + enc(runId))
              await ctx.refresh()
            }
            if (!targetBg && ui.route === 'view:' + tree.id) rtCtrl.openSessionStage(sessionId)
          } finally {
            state.savingTrees.delete(tree.id)
            if (ui.route === 'view:' + tree.id) ctx.renderAll()
          }
        })
      }
    },
  }
}
