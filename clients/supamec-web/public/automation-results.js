import { builtinCopy, isEn, t } from './i18n.js'
import { briefCopy } from './reading-notes.js'
import { frame, group, item } from './session-view.js'

function stamp(at) {
  return new Date(at).toLocaleString(isEn() ? 'en-US' : 'zh-CN', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function line(ctx, entry) {
  const { esc } = ctx
  const { title, text } = briefCopy(entry)
  const kind = entry.note?.kind
  const action = kind === 'usage' || kind === 'limit' ? 'data-sx-settings-open="models"' : `data-sx-session="${esc(entry.sessionId)}"`
  return `<button type="button" class="sx-brief-line" ${action}${kind ? ` data-reading-note="${esc(kind)}"` : ''} title="${esc(text)}">
    <strong class="truncate">${esc(title)}</strong>
    <span>${esc(text)}</span><span aria-hidden="true">→</span>
  </button>`
}

function report(ctx, row) {
  return `<div class="stack-sm sx-brief-report">
    ${row.text && row.text !== row.lines.map(line => line.title + ' · ' + line.text).join('\n') ? `<div class="sx-auto-text">${ctx.esc(row.text)}</div>` : ''}
    ${[...row.lines, ...(row.readingLines ?? [])].map(entry => line(ctx, entry)).join('')}
  </div>`
}

export function sessionResults(ctx, id, results = ctx.ws.automationResults) {
  const rows = results?.filter(r => r.session && r.sessionId === id && (r.kind !== 'briefing' || id !== ctx.ws.chief.sessionId)) ?? []
  if (!rows.length) return ''
  return `<section class="stack-sm sx-auto-results">${group(t('auto_results'))}
    ${rows.map(row => `<article class="sx-item">
      <div class="sx-item-title">${row.kind === 'suggestion' ? ctx.badge('badge-purple', t('suggestions')) : ''}
        ${ctx.esc(builtinCopy(row))}<time class="text-xs muted">${stamp(row.at)}</time></div>
      ${report(ctx, row)}
    </article>`).join('')}
  </section>`
}

export function chiefBriefing(ctx) {
  const { briefings = [], pending = [], ledgerWindows = [] } = ctx.ws.chief
  const latest = briefings[0]
  const available = latest || ledgerWindows.length
  return `<div class="mec-lead-card">
    ${ctx.renderLivingAssistantAvatar(44)}
    <div class="stack-sm sx-brief-body">
      <div class="between">
        <div class="row"><strong>${t('brief_name')}</strong>
          ${latest ? `<span class="badge badge-neutral">${stamp(latest.at)}</span>` : ''}</div>
        ${available ? `<button type="button" data-briefing class="btn-link">${t('brief_full')}</button>` : ''}
      </div>
      ${!ctx.ws.automationResults ? `<span role="alert" class="text-xs muted">${t('auto_results_failed')}</span>` : ''}
      ${latest ? report(ctx, latest) : ''}
      ${pending.length ? `<div class="stack-sm sx-brief-pending">${group(t('auto_pending'))}
          ${pending.map(row => line(ctx, row)).join('')}</div>` : ''}
      ${!latest && !pending.length && ctx.ws.automationResults ? `<div class="text-sm muted">${ledgerWindows.length ?
        t('auto_ledger_latest', { at: stamp(ledgerWindows[0].slot) }) : t('brief_empty')}</div>` : ''}
    </div>
  </div>`
}

function ledgerHistory(ctx, window) {
  const { esc } = ctx
  const entries = [...window.entries, ...window.watches].map(entry => item({
    title: esc(entry.title), meta: esc(entry.project),
    actions: entry.sessionId ? `<button class="btn-link" data-sx-session="${esc(entry.sessionId)}">${t('session_open')}</button>`
      : entry.episodeId ? `<button class="btn-link" data-brief-task="${esc(entry.episodeId)}">${t('session_last_seen')}</button>` : '',
  }))
  return `<details class="sx-brief-history" data-history-key="ledger-${esc(window.slot)}">
    <summary>${stamp(window.since)} · ${stamp(window.cut)}</summary>
    <div class="stack-sm">${entries.join('')}</div>
  </details>`
}

export function briefingPage(ctx) {
  const { briefings = [], ledgerWindows = [] } = ctx.ws.chief
  const generated = briefings.map((row, i) => `<details class="sx-brief-history" data-history-key="brief-${ctx.esc(row.id)}" ${i === 0 ? 'open' : ''}>
    <summary>${ctx.esc(builtinCopy(row))} · ${stamp(row.at)}</summary>
    ${report(ctx, row)}
  </details>`).join('')
  const ledger = ledgerWindows.map(window => ledgerHistory(ctx, window)).join('')
  return {
    header: `<h1 class="stage-title">${t('past_briefings')}</h1><button class="btn-pill" data-home>${t('brief_home')}</button>`,
    body: frame(group(t('brief_name'), String(briefings.length)),
      (generated || t(ctx.ws.automationResults ? 'brief_empty' : 'auto_results_failed')) +
      (ledger ? group(t('auto_ledger_history')) + ledger : ''), ''),
  }
}
