import { t, isEn } from './i18n.js'
import { cliIconHtml, detailStatus, sessionLinks } from './session-view.js'

const enc = encodeURIComponent
const active = s => ['working', 'blocked', 'idle'].includes(s.status)
const statuses = { working: 'rtui_running', blocked: 'rtui_blocked', idle: 'rtui_idle', done: 'rtui_done', failed: 'rtui_failed', lost: 'rtui_lost' }

export function worktreePage(ctx, tree) {
  const { ui, state, text, esc, assistantName, side, group, rtCtrl, pill } = ctx
  const en = isEn()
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
  const presetOf = s => runtime.runtimes.find(r => r.specId === s.specId || r.id === s.runtimeId)?.preset || 'codex'

  const latestExec = tree.executions.reduce((a, b) => (!a || b.updatedAt > a.updatedAt ? b : a), null)
  const branchName = latestExec?.branch || tree.branch || 'main'
  const diffStat = latestExec?.diffStat

  const renderRunTreeCard = (run, agents) => {
    const allDone = agents.length > 0 && agents.every(a => a.status === 'done')
    const hasBlocked = agents.some(a => a.status === 'blocked')
    return `<article class="us-par-card">
      <div class="us-par-header">
        <div class="row" style="gap:8px;min-width:0">
          <span class="badge ${hasBlocked ? 'badge-warn' : allDone ? 'badge-green' : 'badge-purple'}">${esc(hasBlocked ? (en ? 'Approval Needed' : '待你批准') : allDone ? (en ? 'Completed' : '已完成') : (en ? 'Running' : '执行中'))}</span>
          <strong class="us-par-title truncate">${text(run.title)}</strong>
        </div>
        <span class="mono text-xs muted">${esc(branchName)}</span>
      </div>
      <div class="us-par-tray">
        ${run.goal && run.goal !== run.title ? `<div class="us-par-root-prompt"><span class="us-par-root-dot"></span><span>${text(run.goal)}</span></div>` : ''}
        <div class="us-par-branches ${allDone ? 'all-done' : ''}">
          ${agents.map(ag => {
            const preset = presetOf(ag)
            const isChild = Boolean(ag.parentSessionId)
            return `<div class="us-par-branch ${ag.status === 'done' ? 'is-done' : ag.status === 'blocked' ? 'is-blocked' : ''}">
              <span class="us-par-elbow" aria-hidden="true"></span>
              <div class="between row-wrap" style="gap:8px">
                <div class="row" style="gap:7px;min-width:0">
                  <span class="led-dot ${ag.status === 'blocked' ? 'amber' : ag.status === 'working' ? 'purple' : 'green'}"></span>
                  ${cliIconHtml(preset, ag.title, 15)}
                  <strong class="us-par-btitle truncate">${name(ag)}</strong>
                  ${isChild ? `<span class="badge badge-neutral" style="font-size:10px">${en ? 'helper' : '后台协助'}</span>` : `<span class="badge badge-purple" style="font-size:10px">${en ? 'lead' : '前台主控'}</span>`}
                  ${(ag.goal || ag.title) ? `<span class="text-xs muted truncate">· ${text(ag.goal || ag.title)}</span>` : ''}
                </div>
                <div class="row" style="gap:6px">
                  <span class="text-xs muted">${status(ag)}</span>
                  <button type="button" class="btn-pill" style="height:24px;font-size:11px;padding:0 9px" data-tree-open-tab="chat" data-sx-session="${esc(ag.id)}">${en ? 'Thread' : '对话'}</button>
                  <button type="button" class="btn-pill" style="height:24px;font-size:11px;padding:0 9px" data-tree-open-tab="diff" data-sx-session="${esc(ag.id)}">Diff</button>
                  <button type="button" class="btn-pill mono" style="height:24px;font-size:11px;padding:0 8px" data-tree-open-tab="pty" data-sx-session="${esc(ag.id)}">&gt;_</button>
                </div>
              </div>
            </div>`
          }).join('')}
        </div>
      </div>
    </article>`
  }

  const running = [], history = []
  for (const id of tree.runIds ?? []) {
    const run = runs.get(id)
    if (!run) {
      history.push(`<button class="btn-pill truncate" data-tree-run="${esc(id)}">${t('tree_previous')} · ${text(id)}</button>`)
      continue
    }
    const agents = sessions.get(id) ?? []
    const target = agents.some(active) || run.state === 'running' || run.state === 'blocked' ? running : history
    target.push(renderRunTreeCard(run, agents))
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
    side(en ? 'Worktree & Git Summary' : '工作树与改动概览', `<dl class="sx-kv">
      <dt>${en ? 'Branch' : '分支'}</dt><dd class="mono">${esc(branchName)}</dd>
      <dt>${en ? 'Path' : '目录'}</dt><dd class="mono truncate">${text(tree.cwd || '~')}</dd>
      ${diffStat ? `<dt>Diff</dt><dd class="mono diff-micro">+${Number(diffStat.additions)} -${Number(diffStat.deletions)}</dd>` : ''}
    </dl>
    ${latestExec ? `<div class="row-wrap" style="gap:6px;margin-top:10px">
      <button type="button" class="btn-pill" data-tree-open-tab="diff" data-sx-session="${esc(latestExec.id)}">${en ? 'Review Diff' : '审阅 Diff'}</button>
      <button type="button" class="btn-pill mono" data-tree-open-tab="pty" data-sx-session="${esc(latestExec.id)}">${en ? 'Terminal >_' : '接管终端 >_'}</button>
    </div>` : ''}`) +
    side(t('session_background'), background.map(s => `<p><button class="btn-link" data-sx-session="${esc(s.id)}">${name(s)} · ${status(s)}</button><br><small>${text(s.title)}</small></p>`).join('') || t('setup_empty')) +
    sessionLinks(ctx, t('conv_related'), tree.related)
  const stream = detailStatus(tree) + bgRepliesHtml + group(t('tree_active_runs'), String(running.length)) +
    (running.join('') || `<div class="mec-fold-card text-xs muted">${t(history.length ? 'setup_empty' : 'tree_no_runs')}</div>`) +
    (history.length ? group(t('tree_history')) + history.join('') : '')
  const canDispatch = editable && can.harness && Boolean(tree.cwd) && !tree.remote && !tree.failed && !tree.loading && (!foreground || current?.auth === 'ok' || selectable.length > 0)
  const draft = state.treeDrafts.get(tree.id) ?? { prompt: '', assistantId: '' }
  const bar = canDispatch ? `<form class="mec-omnibar-wrap sx-omnibar-dock" data-tree-dispatch>
    <div class="mec-omnibar us-prompt-card">
      <div class="composer-row us-prompt-row">
        <input name="prompt" type="text" class="us-prompt-input" required maxlength="16000" autocomplete="off" value="${esc(draft.prompt)}" placeholder="${t('session_new_task')}" />
        <button type="submit" class="send-circle us-send-btn" aria-label="${t('dispatch_go')}">↑</button>
      </div>
      <div class="us-prompt-toolbar">
        <div class="row-wrap" style="gap:6px">
          ${options ? `<select class="us-harness-select" aria-label="${t('session_assistant')}" name="assistantId" aria-describedby="tree-background-hint">
            ${current ? `<option value="">${t('tree_as_foreground')} · ${text(owner)}</option>` : ''}
            <optgroup label="${t('tree_as_background')}">${selectable.map(r => `<option value="${esc(r.specId)}">${t('tree_as_background')} · ${text(r.name)}</option>`).join('')}</optgroup>
          </select>
          <small class="text-xs muted" id="tree-background-hint">${t('cockpit_bg_anytime')}</small>` : `<span class="text-xs muted mono">${esc(branchName)}</span>`}
        </div>
        <div class="row" style="gap:6px">
          <span class="text-xs muted mono">${text(tree.repository || 'repo')}</span>
          <kbd class="us-kbd">↵</kbd>
        </div>
      </div>
    </div>
  </form>` : ''

  const hudHtml = `<div class="row-wrap" style="gap:7px">
    ${pill(`<span class="mono">${text(tree.cwd || tree.sub || tree.parent)}</span>`)}
    ${pill(`<span class="mono">${esc(branchName)}</span>`, 'verm')}
    ${diffStat ? `<span class="badge badge-green mono us-tabular">+${Number(diffStat.additions)} -${Number(diffStat.deletions)}</span>` : ''}
  </div>`

  return {
    header: ctx.header(tree, text(tree.parent), ctx.eagerBar(tree.id, { label: t('level_title'), inherit: true }) + ctx.sessionTools(tree)),
    body: ctx.frame(hudHtml, stream, bar, inspector),
    bind(root) {
      root.querySelectorAll('[data-tree-open-tab]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation()
          rtCtrl?.openSessionStage(btn.dataset.sxSession, btn.dataset.treeOpenTab)
        })
      })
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
            if (!targetBg && ui.route === 'view:' + tree.id) rtCtrl?.openSessionStage(sessionId)
          } finally {
            state.savingTrees.delete(tree.id)
            if (ui.route === 'view:' + tree.id) ctx.renderAll()
          }
        })
      }
    },
  }
}
