import { isEn, t } from '/i18n.js'
import { exampleRun, commandRows } from './checks-data.js'

const L = (zh, en) => isEn() ? en : zh
const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = '/proto/checks.css'
document.head.append(css)

function receiptFor(ctx, task, events, agents) {
  const { esc, assistantName } = ctx
  const receipt = task.verificationReceipt
  const verifier = agents.find(s => s.id === receipt.verifierSessionId)
  const rows = commandRows(task, events)
  const verdict = receipt.passed ? L('通过', 'Passed') : L('未通过', 'Failed')
  return `<section class="sx-receipt">
    <div class="sx-check-line">
      <strong>${L('核验回执', 'Verification receipt')}</strong>
      <span data-check-status class="${receipt.passed ? 'pass' : 'fail'}">${verdict}</span>
    </div>
    <p>${esc(receipt.reason || task.title)}</p>
    ${rows.map(row => `<div class="sx-command">
      <code data-command>${esc(row.command)}</code>
      <span>${L('退出码', 'Exit code')} <b data-exit>${row.exitCode}</b></span>
      <span data-host-rerun>${row.byHost ? L('宿主已重跑', 'Rerun by host') : L('未见宿主重跑记录', 'No host rerun on record')}</span>
    </div>`).join('') || L('未记录命令', 'No command on record')}
    <details>
      <summary>${L('回执详情', 'Receipt details')}</summary>
      <div>${esc(task.title)} · ${L('核验助手', 'Checked by')} ${esc(verifier ? assistantName(verifier.specId) : receipt.verifierSessionId)}</div>
      <code>${esc(receipt.receiptId)} · ${esc(task.runId)}</code>
    </details>
  </section>`
}

function body(ctx, tree, runId) {
  const { esc, assistantName } = ctx
  const { messages, tasks, events } = exampleRun(runId, isEn())
  const agents = tree.executions.filter(s => s.runId === runId)
  const reports = agents.map(s => {
    const latest = messages.findLast(m => m.fromSessionId === s.id && m.runId === s.runId)
    return `<div data-check-agent>
      <strong>${esc(assistantName(s.specId))}</strong>
      <span data-execution-state class="${s.hasLiveExec ? 'active' : ''}">${t(s.hasLiveExec ? 'rtui_running' : 'rtui_done')}</span>
      <span data-board-activity>${esc(latest?.body || s.goal)}</span>
    </div>`
  }).join('')
  const receipts = tasks.filter(task => task.runId === runId && task.verificationReceipt)
  const label = messages.length ? L('助手回报 · 样例', 'Assistant report · Sample') : L('所派任务 · 样例', 'Assigned task · Sample')
  return `<div class="sx-check-label">${label}</div>${reports}` +
    (receipts.map(task => receiptFor(ctx, task, events, agents)).join('') ||
      `<div class="sx-receipt muted">${L('暂无核验回执', 'No verification receipt')}</div>`)
}

export function runBoard(ctx, tree) {
  const title = L('运行看板', 'Run board')
  const options = tree.runs.map((run, i) => {
    const label = i ? L('历史', 'Earlier') + ' ' + (tree.runs.length - i) : L('本次运行', 'Latest run')
    return `<option value="${ctx.esc(run.runId)}">${label} · ${ctx.esc(run.title)}</option>`
  })
  return `<section class="sx-checks" data-run-board aria-label="${title}">
    <div class="sx-check-line">
      <strong>${title}</strong>
      <select class="mini-select" data-check-run aria-label="${L('选择运行', 'Select run')}">${options.join('')}</select>
    </div>
    <div data-check-content aria-live="polite">${body(ctx, tree, tree.runIds[0])}</div>
  </section>`
}

export function bindRunBoard(root, ctx, tree) {
  const select = root.querySelector('[data-check-run]')
  select.onchange = () => {
    root.querySelector('[data-check-content]').innerHTML = body(ctx, tree, select.value)
  }
}
