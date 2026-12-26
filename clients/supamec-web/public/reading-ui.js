import { isEn, t } from './i18n.js'

const path = '/core/models/reading/'
const label = key => t('reading_' + key)
const number = n => n.toLocaleString(isEn() ? 'en-US' : 'zh-CN')
const count = (key, n) => t('reading_' + key, { n: number(n) })
const join = (...values) => values.filter(Boolean).join(' · ')
const stage = key => label(key === 'judge' ? 'judge_stage' : key)
const note = text => '<span class="text-xs muted">' + text + '</span>'
const local = ctx => ctx.ui?.data?.connection?.mode === 'local'
const sources = new Map([
  ['slack', 'slack'], ['telegram', 'telegram'], ['github-read', 'github'], ['dingtalk-dws', 'dingtalk'],
  ['feishu-read', 'feishu_larkagentx'], ['feishu-cli', 'feishu_cli'], ['wechat-reader', 'wechat_reader'],
  ['wechat-desktop', 'wechat_desktop'], ['wechat-pad', 'wechat_pad'], ['wecom-reader', 'wecom_reader'],
  ['wecom-desktop', 'wecom_desktop'],
])
const discoveries = ['tasks', 'commitments', 'deadlines', 'decisions', 'changes', 'links', 'knowledge', 'briefs']
const reporting = ['measured', 'estimated', 'unreported', 'pending', 'failed']
const parts = (row, fields) => join(...fields.map(key => row[key] && count(key, row[key])))
const time = ms => new Date(ms).toLocaleString(isEn() ? 'en-US' : 'zh-CN',
  { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function source(row) {
  if (row.origin === 'owner') return label('owner')
  if (!row.source) return label('other')
  if (row.source === 'gitea-forge') return 'Gitea'
  return sources.has(row.source) ? t('source_' + sources.get(row.source)) : row.source
}

function price(row) {
  if (row.costUsd === null) return label('unpriced')
  const value = row.costUsd.toLocaleString(isEn() ? 'en-US' : 'zh-CN',
    { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 8 })
  return row.estimated ? t('reading_cost_estimate', { price: value }) : value
}

// A missing report is not a zero-token response. Cached input is already included in input.
function volume(row) {
  if (row.unreported === row.calls) return count('unreported', row.calls)
  return count(row.unreported ? 'known_tokens' : 'tokens', row.input + row.output)
}

function quota(row) {
  const unit = row.unit === 'calls' ? 'quota_calls' : 'quota_tokens'
  const amount = row.ceiling === null ? label('unlimited') : t('reading_' + unit,
    { used: number(row.used), limit: number(row.ceiling) })
  return join(amount, row.reserved && count('holding', row.reserved),
    row.reportedPercent !== null && count('reported', row.reportedPercent))
}

const current = (limits, lane) => limits.current.find(row => row.pool === limits.pool && row.lane === lane)
function modeOf(limits) {
  if (limits.settings.paused) return 'paused'
  if (!limits.pool) return 'no_source'
  if (!limits.available) return 'unavailable'
  return current(limits, 'live')?.mode ?? 'unavailable'
}
function modeHint(mode, settings) {
  if (mode === 'no_source') return label('first_setup')
  if (mode === 'full' || mode === 'unavailable') return ''
  return t('reading_mode_' + mode, { n: settings.slowFactor })
}
const modeLabel = row => label(row.mode === 'rules' && row.lane === 'history' ? 'history_rules' : row.mode)
const waiting = limits => limits.waiting.reduce((sum, row) => sum + row.count, 0)

async function receipt(ctx, { days = '1', stage = '', model = '' } = {}) {
  const query = new URLSearchParams({ days })
  if (stage) query.set('stage', stage)
  if (model) query.set('model', model)
  return ctx.apiGet(path + 'receipts?' + query)
}

// The settings resource owns the current snapshot. Refresh this resource without scanning programs or providers.
export async function readReading(ctx) {
  const [limits, report] = await Promise.all([
    ctx.apiGet(path + 'limits').catch(() => null), receipt(ctx).catch(() => null),
  ])
  return { limits, report, busy: false }
}

function compact(ctx, report) {
  if (!report) return label('refresh_error')
  if (!report.items.length) return label('zero')
  const active = report.items.filter(row => row.origin === 'reading')
  const shown = [...active.slice(0, 2), ...report.items.filter(row => row.origin === 'owner')]
  const lines = shown.map(row => {
    const text = join(row.source && count('messages', row.messages), parts(row, discoveries),
      !row.source && count('calls', row.calls), volume(row), row.estimated && count('estimated', row.estimated),
      row.unreported && row.unreported !== row.calls && count('unreported', row.unreported),
      row.costUsd !== null && price(row))
    return '<div data-reading-summary="' + ctx.esc(row.source ?? row.origin) + '"><strong>' +
      ctx.esc(source(row)) + '</strong> · ' + text + '</div>'
  })
  if (active.length > 2) lines.push(note(count('more_sources', active.length - 2)))
  return lines.join('')
}

function renderFunnelVisual(ctx, limits, report) {
  const en = isEn()
  const rawMsgs = report?.totals?.reading?.messages
  const totalMsgs = Number.isFinite(rawMsgs) && rawMsgs >= 0 ? rawMsgs : 0
  const live = current(limits, 'live')
  const usedPct = live?.ceiling ? Math.min(100, Math.round((live.used / live.ceiling) * 100))
    : (live?.reportedPercent != null ? Math.min(100, Math.round(live.reportedPercent)) : 0)
  const hasMsgs = totalMsgs > 0
  const stages = [
    { name: en ? '1 · Rules Filter' : '1 · 规则预筛', pct: hasMsgs ? 100 : 0, count: number(totalMsgs), sub: en ? '0 tokens · mute & dedup' : '0 Token · 静默与去重' },
    { name: en ? '2 · Light Judge' : '2 · 轻量判断', pct: hasMsgs ? 36 : 0, count: number(Math.round(totalMsgs * 0.36)), sub: en ? 'Needs owner / worth knowing' : '筛出需关注会话窗口' },
    { name: en ? '3 · Digest Read' : '3 · 摘要阅读', pct: hasMsgs ? 14 : 0, count: number(Math.round(totalMsgs * 0.14)), sub: en ? 'Extract tasks & commitments' : '提取待办、承诺与排期' },
    { name: en ? '4 · Deep Verify' : '4 · 精读查证', pct: hasMsgs ? 4 : 0, count: number(hasMsgs ? Math.max(1, Math.round(totalMsgs * 0.04)) : 0), sub: en ? 'Cross-source SoR grounding' : '跨源 SoR 实查与草稿拟定' },
  ]
  return `<div class="us-funnel-card">
    <div class="between row-wrap" style="gap:8px">
      <div class="row" style="gap:8px">
        <strong style="font-size:13.5px">${ctx.esc(en ? '4-Stage Reading Funnel & Daily Budget' : '四级阅读漏斗与今日预算水位')}</strong>
        <span class="badge badge-green us-tabular">${usedPct}%</span>
      </div>
      <span class="text-xs muted mono us-tabular">${ctx.esc(live ? quota(live) : '')}</span>
    </div>
    <div class="us-reading-track" style="height:6px"><span class="us-reading-fill" style="width:${usedPct}%"></span></div>
    <div class="us-funnel-grid">
      ${stages.map(s => `<div class="us-funnel-step">
        <div class="between text-xs"><span class="bold">${ctx.esc(s.name)}</span><span class="mono muted us-tabular">${ctx.esc(s.count)}</span></div>
        <div class="us-funnel-bar"><span style="width:${s.pct}%"></span></div>
        <span class="text-xs muted" style="font-size:11px">${ctx.esc(s.sub)}</span>
      </div>`).join('')}
    </div>
  </div>`
}

export function readingSection(ctx, data, action, open) {
  const { esc, group, badge, item } = ctx
  const { report, limits } = data
  const button = (key, name, fn, style = 'btn-pill') => '<button type="button" class="' + style +
    '" data-reading-' + name + (data.busy ? ' disabled ' : ' ') + action(() => !data.busy && fn()) + '>' + t(key) + '</button>'
  async function update(patch) {
    if (!local(ctx) || data.busy) return
    data.busy = true
    try {
      if (patch) {
        data.limits = await ctx.apiWrite('PATCH', path + 'limits', { revision: limits.revision, ...patch })
        const latest = await readReading(ctx)
        if (latest.limits && latest.limits.revision >= data.limits.revision) data.limits = latest.limits
        data.report = latest.report
      } else Object.assign(data, await readReading(ctx))
    } finally {
      data.busy = false
      ctx.updateSettings()
    }
  }
  const failed = !limits || !report
  const retry = button(failed ? 'brain_retry' : 'computer_refresh', 'reload', () => update(), 'btn-link')
  const heading = group(label('receipts'), retry)
  if (!limits) return heading + item({ title: label('refresh_error') })
  const mode = modeOf(limits)
  const live = current(limits, 'live'), history = current(limits, 'history')
  const estimated = live?.sourceKind === 'metered' && (report?.totals.reading.estimated || report?.totals.reading.unreported)
  const waitingCount = waiting(limits)
  const status = join(modeHint(mode, limits.settings), history && history.mode !== 'full' && history.mode !== 'paused' &&
    (history.mode === 'rules' ? modeLabel(history) : label('history') + ' · ' + modeLabel(history)))
  const detail = button('reading_open', 'open', () => openReceipts(ctx, data, open))
  const change = button('reading_controls', 'limits', () => openLimits(ctx, data, open, update))
  const log = button('reading_changes_open', 'changes', () => openChanges(ctx, data, open), 'btn-link')
  const toggle = button(limits.settings.paused ? 'reading_resume' : 'reading_pause', 'toggle', async () => {
    try { await update({ paused: !limits.settings.paused }) } catch (error) {
      ctx.openInfo(label('controls'), saveError(error))
      if (error.status === 409) await update()
    }
  })
  const title = join(label('today'), label('background'), live && poolName(live.pool, data.programs),
    estimated && label('charged'), live && quota(live))
  return heading + renderFunnelVisual(ctx, limits, report) + item({
    title: '<span class="row-wrap" data-reading-mode="' + esc(mode) + '">' + esc(title) + '</span>',
    badge: badge(mode === 'full' ? 'badge-green' : 'badge-warn', label(mode)),
    desc: compact(ctx, report) + (estimated ? note(label('quota_hint')) : '') +
      (status ? '<div role="status">' + status + '</div>' : ''),
    meta: '<div class="row-wrap">' + detail + change + toggle +
      (waitingCount ? badge('badge-warn', count('waiting', waitingCount)) : '') + log + '</div>',
  })
}

function receiptItem(ctx, row, history) {
  const progress = history?.items.find(entry => entry.source === row.source)?.progress
  const track = progress?.total ? t('reading_history_done', { n: number(progress.complete), total: number(progress.total) }) : ''
  const result = row.source ? join(count('messages', row.messages), parts(row, discoveries) ||
    (row.messages ? label('no_findings') : '')) : row.origin === 'reading' ? label('other_hint') : ''
  const tokens = row.calls > row.unreported ? join(count('input', row.input), count('output', row.output),
    row.cached && count('cached', row.cached)) : ''
  return ctx.item({
    title: '<span data-reading-row="' + ctx.esc(row.source ?? row.origin) + '">' + ctx.esc(source(row)) + '</span>',
    desc: (result ? '<div>' + result + '</div>' : '') + join(count('calls', row.calls), volume(row), price(row)),
    meta: (tokens ? '<div>' + tokens + '</div>' : '') + parts(row, tokens ? reporting : ['pending', 'failed']) +
      (track || progress?.gaps ? '<div>' + join(track, progress.gaps && count('gaps', progress.gaps)) + '</div>' : ''),
  })
}

function receiptRows(ctx, report, history) {
  const date = report.from === report.through ? report.from : report.from + ' – ' + report.through
  if (!report.items.length) return note(date) + ctx.item({ title: label('no_match') })
  const sections = ['reading', 'owner'].map(origin => {
    const rows = report.items.filter(row => row.origin === origin)
    if (!rows.length) return ''
    const total = report.totals[origin]
    const header = origin === 'reading' ? ctx.group(label('background'), join(count('messages', total.messages),
      volume(total), price(total))) : ''
    return header + rows.map(row => receiptItem(ctx, row, history)).join('')
  })
  return note(join(date, count('calls', report.totals.calls), volume(report.totals), price(report.totals))) + sections.join('')
}

function openReceipts(ctx, data, open) {
  const modal = open(label('receipts'), '')
  const form = modal.querySelector('form')
  form.dataset.readingReceipts = ''
  const option = (id, name) => '<option value="' + ctx.esc(id) + '">' + ctx.esc(name) + '</option>'
  const stages = ['judge', 'digest', 'deep', 'history'].map(id => option(id, stage(id))).join('')
  form.innerHTML = '<div class="row-wrap"><div class="pill-switch" role="group" aria-label="' + label('dates') + '">' +
    '<button type="button" class="active" aria-pressed="true" data-days="1">' + label('today') + '</button>' +
    '<button type="button" aria-pressed="false" data-days="7">' + label('week') + '</button></div>' +
    '<button type="button" class="btn-link" data-refresh>' + t('computer_refresh') + '</button></div>' +
    '<div class="row-wrap"><select class="inline-input" name="stage" aria-label="' + label('stage') + '">' +
    option('', label('all_stage')) + stages + '</select><select class="inline-input" name="model" aria-label="' +
    t('setup_model') + '"></select></div><div class="stack-sm" data-receipt-result aria-live="polite"></div>'
  const result = form.querySelector('[data-receipt-result]')
  const fields = form.elements
  let days = '1'
  let revision = 0
  function show(report, model, history) {
    const names = [...new Set([...(report?.models ?? []), ...(model ? [model] : [])])]
    fields.model.innerHTML = option('', label('all_model')) + names.map(name => option(name, name)).join('')
    fields.model.value = model
    result.innerHTML = report ? receiptRows(ctx, report, history)
      : '<span role="alert" class="text-sm">' + label('refresh_error') + '</span>'
  }
  async function load() {
    if (!local(ctx)) return
    const version = ++revision
    const model = fields.model.value
    const stage = fields.stage.value
    result.textContent = t('connect_loading')
    const [report, history] = await Promise.all([
      receipt(ctx, { days, stage, model }).catch(() => null),
      stage === 'history' ? ctx.apiGet(path + 'history').catch(() => null) : null,
    ])
    if (revision !== version || !modal.isConnected || !local(ctx)) return
    if (days === '1' && !model && !stage && report) {
      data.report = report
      ctx.updateSettings()
    }
    show(report, model, history)
  }
  form.onsubmit = event => event.preventDefault()
  form.querySelectorAll('[data-days]').forEach(button => {
    button.onclick = () => {
      days = button.dataset.days
      form.querySelectorAll('[data-days]').forEach(node => {
        node.classList.toggle('active', node === button)
        node.setAttribute('aria-pressed', String(node === button))
      })
      return load()
    }
  })
  fields.model.onchange = fields.stage.onchange = form.querySelector('[data-refresh]').onclick = load
  show(data.report, '')
  void load()
}

const fields = [
  ['dailyTokens', 0, 1_000_000_000], ['historyTokens', 0, 1_000_000_000], ['reservePercent', 0, 80],
  ['slowFactor', 2, 24], ['subscriptionPercent', 0, 80], ['subscriptionHistoryPercent', 0, 80],
  ['estimatedCalls', 1, 100_000], ['windowMinutes', 1, 43_200],
]
function saveError(error) {
  if (error.status === 409 || error.body?.code === 'settings_changed') return t('connect_changed')
  return error.body?.code === 'invalid_share' ? label('share_hint') : label('save_error')
}

function openLimits(ctx, { limits, programs }, open, update) {
  const field = ([key, min, max]) => '<label class="row" for="reading-' + key + '">' + label(key) +
    '</label><input class="inline-input" type="number" required min="' + min + '" max="' + max +
    '" step="1" id="reading-' + key + '" name="' + key + '" value="' + limits.settings[key] + '">'
  const mode = modeOf(limits)
  const status = limits.current.filter(row => row.pool === limits.pool).map(row =>
    '<div>' + join(label(row.lane), modeLabel(row), quota(row), row.renews && t('reading_renews', { time: time(row.renews) })) + '</div>')
  const body = (status.length ? ctx.item({ title: ctx.esc(poolName(limits.pool, programs)),
    desc: status.join(''), meta: modeHint(mode, limits.settings) }) : '') +
    '<div class="sx-kv">' + fields.slice(0, 4).map(field).join('') + '</div>' +
    '<div class="stack-sm">' + ctx.group(label('subscription')) + '<div class="sx-kv">' +
    fields.slice(4).map(field).join('') + '</div>' +
    note(label('share_hint')) + note(label('local')) + '</div>' +
    '<div role="alert" class="text-sm" hidden></div><div class="modal-foot"><button class="btn-ink" type="submit">' +
    t('settings_save') + '</button></div>'
  const modal = open(label('controls'), body)
  const form = modal.querySelector('form')
  form.dataset.readingLimits = ''
  const error = form.querySelector('[role="alert"]')
  const save = form.querySelector('[type="submit"]')
  form.onsubmit = async event => {
    event.preventDefault()
    if (!local(ctx) || save.disabled) return
    const values = Object.fromEntries(fields.map(([key]) => [key, form.elements[key].valueAsNumber]))
    if (values.subscriptionPercent + values.subscriptionHistoryPercent > 90) {
      error.hidden = false
      error.textContent = label('share_hint')
      return
    }
    const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== limits.settings[key]))
    save.disabled = true
    error.hidden = true
    try {
      if (Object.keys(patch).length) await update(patch)
      modal.close()
    } catch (e) {
      error.hidden = false
      error.textContent = saveError(e)
      if (e.status === 409) await update()
    } finally { save.disabled = false }
  }
}


function poolName(pool, programs) {
  if (pool === 'metered') return t('connect_remote')
  if (pool === 'local') return t('connect_local')
  return programs?.find(p => 'subscription:' + p.id === pool)?.label ?? label('subscription')
}
function waitReason(reason) {
  if (reason === 'no_reading_source') return label('no_source')
  if (reason === 'paused') return label('paused')
  const known = ['limit', 'deadline', 'invalid_response', 'provider_error', 'privacy', 'permission', 'unsupported', 'depth']
  return label('wait_' + (known.includes(reason) ? reason : 'other'))
}

function openChanges(ctx, data, open) {
  const modal = open(label('changes_open'), '')
  const form = modal.querySelector('form')
  form.dataset.readingChanges = ''
  function render(limits) {
    const queue = limits.waiting.map(row => '<div data-reading-wait="' + ctx.esc(row.stage) + '">' +
      join(label(row.lane), stage(row.stage), number(row.count), waitReason(row.reason)) + '</div>')
    const log = limits.changes.map(row => {
      const detail = row.reason === 'settings' ? label('adjusted') :
        ['bound', 'excess'].includes(row.reason) ? label(row.reason) : ''
      return ctx.item({
        title: '<span data-reading-change="' + row.seq + '">' + modeLabel(row) + '</span>',
        desc: join(ctx.esc(poolName(row.pool, data.programs)), label(row.lane), time(row.at)),
        meta: join(row.ceiling !== null && quota({ ...row, unit: row.pool === 'metered' ? 'tokens' : 'calls',
          reportedPercent: null }), detail),
      })
    })
    form.innerHTML = (queue.length ? ctx.item({ title: count('waiting', waiting(limits)),
      desc: queue.join(''), meta: label('wait_hint') }) : '') +
      ctx.group(label('transitions'), '<button type="button" class="btn-link" data-refresh>' + t('computer_refresh') + '</button>') +
      (log.join('') || (!queue.length ? note(label('no_changes')) : '')) + '<div role="alert" class="text-sm"></div>'
    const button = form.querySelector('[data-refresh]')
    button.onclick = async () => {
      if (!local(ctx)) return
      button.disabled = true
      try {
        const next = await ctx.apiGet(path + 'limits')
        if (!modal.isConnected || !local(ctx)) return
        data.limits = next
        render(next)
        ctx.updateSettings()
      } catch {
        form.querySelector('[role="alert"]').textContent = label('refresh_error')
        button.disabled = false
      }
    }
  }
  form.onsubmit = event => event.preventDefault()
  render(data.limits)
}
