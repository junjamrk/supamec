import { t } from './i18n.js'
import { usageText } from './reading-notes.js'

/**
 * Harness Run Cockpit (`G6`, `G3`, `A4`) & graduated `checks.js` `HOST_FACTS` verification receipts.
 * Reads Core's authoritative `GET /api/harness/runs/:id/cockpit` (`paused`, `stage`, `activeHelpers`,
 * `queuedHelpers`, `maxConcurrency`, `tasks`, `cost.{actualCostUsd,projectedCostUsd,unpricedTokens,unpricedTokenLimit,budgetCeilingUsd,budgetTokens,newTokens,writtenTokens,rereadTokens}`)
 * and `verificationReceipt.commandOutputs` without fabricated pass/exitCode defaults.
 */

export function extractHostCommands(task, events = []) {
  const receipt = task?.verificationReceipt
  if (!receipt) return []
  const rawList = Array.isArray(receipt.commandOutputs) && receipt.commandOutputs.length
    ? receipt.commandOutputs
    : Array.isArray(receipt.commands) && receipt.commands.length
      ? receipt.commands
      : null
  if (rawList) {
    return rawList
      .map(cmd => ({
        command: String(cmd?.command ?? cmd?.cmd ?? ''),
        exitCode: Number.isInteger(cmd?.exitCode) ? cmd.exitCode : null,
      }))
      .filter(r => r.command)
  }
  return events
    .filter(ev => ev.taskId === task.taskId && (ev.kind === 'runtime.tool_result' || ev.kind === 'loop.tool_end'))
    .map(ev => ({
      command: String(ev.payload?.command ?? ev.payload?.toolName ?? ''),
      exitCode: Number.isInteger(ev.payload?.exitCode) ? ev.payload.exitCode : null,
    }))
    .filter(r => r.command)
}

export function renderVerificationReceiptHtml(task, sessions, events, assistantName, esc) {
  const receipt = task?.verificationReceipt
  if (!receipt) return ''
  // Never default missing `passed` to true (#15)!
  const passed = receipt.passed === true || receipt.decision === 'approve'
  const verifier = sessions.find(s => (s.sessionId ?? s.id) === receipt.verifierSessionId)
  const verifierLabel = verifier
    ? assistantName(verifier.agentSpecId ?? verifier.specId)
    : (receipt.verifierSessionId ?? t('cockpit_verifier_host'))
  const commands = extractHostCommands(task, events)

  return `<section class="panel-card" data-verification-receipt="${esc(task.taskId)}" style="padding:10px 12px;background:var(--sm-surface,#FFF8F0);border:1.5px solid var(--pc-ink,#18181B)">
    <div class="between text-xs">
      <strong>✓ ${esc(t('cockpit_receipt_title'))} · ${esc(task.title)}</strong>
      <span class="badge ${passed ? 'badge-green' : 'badge-warn'}">${esc(t(passed ? 'cockpit_receipt_pass' : 'cockpit_receipt_fail'))}</span>
    </div>
    ${receipt.reason ? `<div class="text-xs muted">${esc(receipt.reason)}</div>` : ''}
    ${commands.map(cmd => `<div class="between text-xs mono" style="padding:4px 8px;border-radius:8px;background:var(--sm-surface-2,#F6EDE2);border:1px solid var(--pc-line,#E9E2D8)">
      <code class="truncate">${esc(cmd.command)}</code>
      <span>exit=${esc(cmd.exitCode === null ? '—' : cmd.exitCode)} · <b>${esc(t('cockpit_host_rerun'))}</b></span>
    </div>`).join('')}
    <div class="text-xs muted mono">${esc(verifierLabel)} · ${esc(receipt.receiptId ?? task.taskId)}</div>
  </section>`
}

export function renderHarnessCockpitHtml(ctx, { runs = [], sessions = [], tasks = [], cockpits = new Map(), filterRuntimeId = null }) {
  const { esc, assistantName } = ctx
  const visibleRuns = runs
    .filter(run => !filterRuntimeId || sessions.some(s => s.runId === run.runId && s.runtimeId === filterRuntimeId))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 8)

  if (!visibleRuns.length) return ''

  const runCards = visibleRuns.map(run => {
    const ck = cockpits instanceof Map ? cockpits.get(run.runId) : cockpits?.[run.runId]
    const runSessions = sessions.filter(s => s.runId === run.runId)
    const activeCount = Array.isArray(ck?.activeHelpers)
      ? ck.activeHelpers.length
      : runSessions.filter(s => s.status === 'working' || s.state === 'running').length
    const queuedCount = Array.isArray(ck?.queuedHelpers) ? ck.queuedHelpers.length : 0
    const runTasks = Array.isArray(ck?.tasks) && ck.tasks.length
      ? ck.tasks
      : tasks.filter(task => task.runId === run.runId)
    const doneTasks = runTasks.filter(task => task.status === 'done').length
    const receipts = tasks.filter(task => task.runId === run.runId && task.verificationReceipt)

    const cost = ck?.cost ?? {}
    const reread = Number(cost.rereadTokens ?? 0)
    const usage = cost.usedTokens > 0
      ? usageText({ input: Number(cost.newTokens ?? 0) + reread, output: Number(cost.writtenTokens ?? 0), cached: reread }) : ''
    const budgetLimit = Number(cost.budgetTokens ?? run.budgetTokens ?? 0)
    // A missing price is shown as missing. It is never filled in from the token count.
    const costLabels = [
      typeof cost.actualCostUsd === 'number'
        ? t('cockpit_cost_spent', { actual: `$${cost.actualCostUsd.toFixed(4)}` }) : t('cockpit_cost_unknown'),
      ...(typeof cost.projectedCostUsd === 'number' ? [t('cockpit_cost_projected', { projected: `$${cost.projectedCostUsd.toFixed(4)}` })] : []),
      ...(cost.unpricedTokens > 0 && typeof cost.actualCostUsd === 'number' ? [t('cockpit_unpriced_tokens')] : []),
    ]
    const quietSince = new Map((ck?.activeHelpers ?? []).filter(h => h.quietSinceMs).map(h => [h.sessionId, h.quietSinceMs]))
    const ceilingUsd = cost.budgetCeilingUsd ?? run.budgetCeilingUsd ?? null
    const isPaused = typeof ck?.paused === 'boolean' ? ck.paused : Boolean(run.paused)
    const isStopped = run.state === 'stopped' || ck?.state === 'stopped'

    return `<article class="panel-card" data-cockpit-run="${esc(run.runId)}" style="padding:14px;gap:10px;border:1.5px solid var(--pc-ink,#18181B)">
      <div class="between row-wrap" style="gap:8px">
        <div class="row" style="gap:8px;min-width:0">
          <strong class="truncate" style="font-size:14px">${esc(run.title || run.runId)}</strong>
          <span class="badge ${isStopped ? 'badge-neutral' : isPaused ? 'badge-warn' : 'badge-purple'}">${esc(isPaused ? t('cockpit_pause') : run.state)}</span>
          ${ck?.stage ? `<span class="badge badge-neutral">${esc(t('cockpit_stage_label', { stage: ck.stage }))}</span>` : ''}
          ${run.verificationBadge === 'verifier_independent' ? `<span class="badge badge-green">✓ ${esc(t('cockpit_host_facts_badge'))}</span>` : ''}
        </div>
        <div class="row-wrap" style="gap:6px">
          ${!isStopped && !isPaused ? `<button type="button" class="btn-pill" data-cockpit-op="pause" data-run="${esc(run.runId)}">${esc(t('cockpit_pause'))}</button>` : ''}
          ${!isStopped && isPaused ? `<button type="button" class="btn-agent" data-cockpit-op="resume" data-run="${esc(run.runId)}">${esc(t('cockpit_resume'))}</button>` : ''}
          ${!isStopped ? `<button type="button" class="btn-outline-danger" data-cockpit-op="stop" data-run="${esc(run.runId)}">${esc(t('cockpit_stop'))}</button>` : ''}
          <button type="button" class="btn-pill" data-cockpit-op="budget" data-run="${esc(run.runId)}" data-cur-usd="${esc(ceilingUsd != null ? ceilingUsd : '')}">${esc(t('cockpit_budget_set'))}</button>
        </div>
      </div>

      <div class="row-wrap text-xs" style="gap:10px">
        <span class="badge badge-purple">${esc(t('cockpit_stage_active', { n: activeCount }))}</span>
        <span class="badge badge-neutral">${esc(t('cockpit_stage_queued', { n: queuedCount }))}</span>
        ${runTasks.length ? `<span class="badge badge-green">DAG ${doneTasks}/${runTasks.length}</span>` : ''}
        <span class="mono muted">${esc(costLabels.join(' · '))}</span>
        ${ceilingUsd != null ? `<span class="mono muted">${esc(t('cockpit_budget_usd_label', { limit: Number(ceilingUsd).toFixed(2) }))}</span>` : ''}
        ${cost.unpricedTokenLimit != null ? `<span class="mono muted">${esc(t('cockpit_unpriced_limit', { limit: cost.unpricedTokenLimit }))}</span>` : ''}
        ${usage ? `<span class="mono muted">${esc(budgetLimit > 0 ? t('cockpit_budget_label', { usage, limit: budgetLimit.toLocaleString() }) : usage)}</span>` : ''}
      </div>

      ${runTasks.length ? `<div class="row-wrap text-xs" style="gap:6px">
        ${runTasks.map(tk => `<span class="badge ${tk.status === 'done' ? 'badge-green' : tk.status === 'blocked' ? 'badge-warn' : 'badge-neutral'}">
          ${tk.status === 'done' ? '✓' : '•'} ${esc(tk.title)}</span>`).join('')}
      </div>` : ''}

      ${runSessions.length ? `<div class="row-wrap text-xs" style="gap:6px">
        ${runSessions.map(s => {
          const sid = s.sessionId ?? s.id
          return `<button type="button" class="btn-chip" data-open-sess="${esc(sid)}">
            <span>${esc(assistantName(s.agentSpecId ?? s.specId ?? s.runtimeId))}</span>
            <span class="mono muted">· ${esc(quietSince.has(sid) ? t('cockpit_quiet', { n: Math.round((Date.now() - quietSince.get(sid)) / 60_000) }) : s.status ?? s.state)}</span>
          </button>`
        }).join('')}
      </div>` : ''}

      ${receipts.map(tk => renderVerificationReceiptHtml(tk, runSessions, [], assistantName, esc)).join('')}
    </article>`
  }).join('')

  return `<section class="stack-sm" data-harness-cockpit>
    <div class="rt-sec-head"><span class="led-dot purple"></span><span>${esc(t('cockpit_title'))}</span></div>
    ${runCards}
  </section>`
}

export function bindHarnessCockpitEvents(root, { apiPost, onCockpitMutated, refresh, showToast }) {
  if (!root) return
  root.querySelectorAll('[data-cockpit-op]').forEach(btn => {
    btn.onclick = async ev => {
      ev.stopPropagation()
      const op = btn.dataset.cockpitOp
      const runId = btn.dataset.run
      const encId = encodeURIComponent(runId)
      btn.disabled = true
      try {
        let res = null
        if (op === 'stop') {
          await apiPost(`/core/harness/runs/${encId}/stop`, { reason: 'owner_cockpit_stop' })
        } else if (op === 'pause') {
          res = await apiPost(`/core/harness/runs/${encId}/pause`, { reason: 'owner_cockpit_pause' })
        } else if (op === 'resume') {
          res = await apiPost(`/core/harness/runs/${encId}/resume`, {})
        } else if (op === 'budget') {
          const raw = window.prompt(t('cockpit_budget_usd_prompt'), btn.dataset.curUsd || '')
          if (raw === null) return
          const trimmed = raw.trim()
          if (trimmed !== '' && !/^\d+(?:\.\d{1,4})?$/u.test(trimmed)) {
            throw new Error(t('cockpit_budget_usd_prompt'))
          }
          const budgetCeilingUsd = trimmed === '' ? null : Number(trimmed)
          if (budgetCeilingUsd !== null && (!Number.isFinite(budgetCeilingUsd) || budgetCeilingUsd <= 0)) {
            throw new Error(t('cockpit_budget_usd_prompt'))
          }
          res = await apiPost(`/core/harness/runs/${encId}/budget`, { budgetCeilingUsd })
        }
        if (res?.cockpit) onCockpitMutated?.(runId, res.cockpit)
        await refresh()
      } catch (err) {
        showToast?.(err?.message || t('session_unsaved'))
      } finally {
        if (btn.isConnected) btn.disabled = false
      }
    }
  })
}
