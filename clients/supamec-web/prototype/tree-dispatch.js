import { worktreePage as currentPage } from '/worktree-ui.js?base'
import { isEn, t } from '/i18n.js'

const L = (zh, en) => isEn() ? en : zh
const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = '/proto/tree-dispatch.css'
document.head.append(css)

function answers(ctx, tree) {
  const replies = tree.executions
    .filter(s => (s.parentSessionId || s.kind === 'helper') && s.summary && tree.runIds.includes(s.runId))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  if (!replies.length) return ''
  const { esc, text, assistantName } = ctx
  return ctx.group(L('后台答复', 'Background replies'), String(replies.length)) +
    replies.map(s => `
      <article class="sx-item sx-tree-reply" data-tree-result="${esc(s.id)}">
        <div class="between"><strong>${text(assistantName(s.specId) || s.title)}</strong>
          <button class="btn-link" data-sx-session="${esc(s.id)}">${L('查看会话', 'Open session')} →</button></div>
        <p>${text(s.summary)}</p>
      </article>`).join('')
}

function composer(ctx, tree, root) {
  const { ui, state, text, esc, ws } = ctx
  const { runs, runtimes } = ui.data.runtime
  const foreground = tree.foregroundSpecId
  const ready = runtimes.filter(r => r.specId && r.specId !== ws.chief.specId && r.auth === 'ok')
  const current = ready.find(r => r.specId === foreground)
  const others = ready.filter(r => {
    const spec = ws.setups[r.specId]?.spec
    const program = spec?.runtimeId ?? r.program ?? ''
    return r.specId !== foreground && (spec?.model?.trim() || /(?:^|:)acp(?:[-:]|$)/i.test(program))
  })
  const active = current && tree.executions.some(s => s.specId === foreground && !s.parentSessionId &&
    s.kind !== 'helper' && s.status === 'working' && s.hasLiveExec && (s.worktree?.path ?? s.cwd) === tree.cwd &&
    runs.some(r => r.runId === s.runId && r.owner === tree.owner && r.state !== 'stopped' && !r.outboxFrozen))
  const draft = state.treeDrafts.get(tree.id) ?? { prompt: '', assistantId: '' }
  const unavailable = draft.assistantId && !others.some(r => r.specId === draft.assistantId)
  const form = document.createElement('form')
  form.className = 'mec-omnibar-wrap sx-tree-dispatch'
  form.dataset.treeDispatch = ''
  form.innerHTML = `
    <div class="mec-omnibar">
      <div class="sx-tree-choice">
        <select name="assistantId" class="mini-select" aria-label="${t('session_assistant')}" aria-describedby="sx-tree-target">
          ${unavailable ? `<option value="-" disabled>${L('请重新选择助手', 'Choose an assistant again')}</option>` : ''}
          ${current ? `<option value="">${t('tree_as_foreground')} · ${text(current.name)}</option>`
            : `<option value="" disabled>${L('选择后台助手', 'Choose a background assistant')}</option>`}
          <optgroup label="${t('tree_as_background')}">${others.map(r =>
            `<option value="${esc(r.specId)}">${t('tree_as_background')} · ${text(r.name)}</option>`).join('')}</optgroup>
        </select>
        <span class="text-xs muted" id="sx-tree-target" data-tree-target aria-live="polite"></span>
      </div>
      <div class="composer-row">
        <input name="prompt" type="text" required maxlength="16000" autocomplete="off"
          aria-label="${t('session_new_task')}" placeholder="${t('session_new_task')}" />
        <button type="submit" class="send-circle" aria-label="${t('dispatch_go')}">↑</button>
      </div>
    </div>`
  const { prompt, assistantId } = form.elements
  const send = form.querySelector('[type=submit]')
  const recipient = form.querySelector('[data-tree-target]')
  const lead = root.querySelector('[data-tree-foreground]')
  const refresh = () => {
    const pending = state.savingTrees.has(tree.id)
    assistantId.disabled = prompt.disabled = pending
    if (lead) lead.disabled = pending
    const picked = others.some(r => r.specId === assistantId.value)
    send.disabled = pending || !prompt.value.trim() || (!picked && (assistantId.value !== '' || !current))
    recipient.textContent = pending ? L('正在派工…', 'Assigning…')
      : picked ? active ? L('完成后唤醒前台，答复留在这里', 'Wakes the foreground assistant and posts the reply here')
        : L('独立运行，答复留在此工作树', 'Runs independently and replies in this worktree')
      : unavailable && assistantId.value === '-' ? L('原助手已变化，请重新选择', 'The assistant changed. Please choose again.')
      : !others.length ? L('暂无其他可用助手', 'No other assistants available')
      : L('可随时选择后台助手', 'Background assistants are available at any time')
  }
  prompt.value = draft.prompt
  assistantId.value = unavailable ? '-' : draft.assistantId
  form.oninput = () => {
    if (draft.prompt !== prompt.value || draft.assistantId !== assistantId.value) delete draft.requestId
    draft.prompt = prompt.value
    draft.assistantId = assistantId.value
    state.treeDrafts.set(tree.id, draft)
    refresh()
  }
  form.onsubmit = event => {
    event.preventDefault()
    refresh()
    if (send.disabled) return
    const target = assistantId.value
    const body = { prompt: prompt.value.trim(), requestId: draft.requestId ??= crypto.randomUUID() }
    if (target) Object.assign(body, { assistantId: target, background: true })
    state.savingTrees.add(tree.id)
    refresh()
    void ctx.run(async () => {
      try {
        const { sessionId, runId } = await ctx.apiPost('/core/sessions/' + encodeURIComponent(tree.id) + '/dispatch', body)
        state.treeDrafts.delete(tree.id)
        await ctx.refresh()
        if (!ui.data.runtime.sessions.some(s => s.id === sessionId)) {
          await ctx.apiGet('/desk/runs/' + encodeURIComponent(runId))
          await ctx.refresh()
        }
        if (!target && ui.route === 'view:' + tree.id) ctx.rtCtrl.openSessionStage(sessionId)
      } finally {
        state.savingTrees.delete(tree.id)
        if (ui.route === 'view:' + tree.id) ctx.renderAll()
      }
    })
  }
  refresh()
  return form
}

export function worktreePage(ctx, tree) {
  const { can, connection } = ctx.ui.data
  const editable = can.sessions && can.harness && connection.mode === 'local' &&
    !tree.remote && tree.cwd && !tree.loading && !tree.failed
  const view = currentPage({
    ...ctx,
    frame: (hud, stream, bar, inspector) => ctx.frame(hud, answers(ctx, tree) + stream,
      editable ? '<div data-tree-compose></div>' : '', inspector),
  }, tree)
  return {
    ...view,
    bind(root) {
      view.bind(root)
      const slot = root.querySelector('[data-tree-compose]')
      if (slot) slot.replaceWith(composer(ctx, tree, root))
    },
  }
}
