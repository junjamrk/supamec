import { isEn, t } from './i18n.js'

export function homeReadingMode(limits) {
  if (!Array.isArray(limits?.current)) return
  if (!limits.pool) return 'none'
  if (limits.settings?.paused) return 'paused'
  if (!limits.available) return 'unavailable'
  return limits.current.find(row => row.pool === limits.pool && row.lane === 'live')?.mode
}

export function firstConnection(ctx) {
  const { ready, activeProvider, readingMode } = ctx.ws.chief
  if (ctx.ui.data.connection?.mode !== 'local') return ''
  const status = readingMode && readingMode !== 'full'
    ? `<span class="text-xs muted" data-reading-status="${ctx.esc(readingMode)}">${t('intake_status_' + readingMode)}</span>` : ''
  if (ready === false) {
    return `<article class="mec-focus-card" data-first-connection>
      <strong>${t(activeProvider ? 'intake_restore' : 'intake_welcome')}</strong>
      <div class="text-sm">${t(activeProvider ? 'intake_check' : 'intake_start')}</div>
      ${status}
      <div class="row-wrap">
        <button class="btn-ink-sm" data-sx-settings-open="models">${t('intake_model')}</button>
        <button class="btn-pill" data-sx-settings-open="assistants">${t('intake_program')}</button>
      </div>
    </article>`
  }
  if (!status) return ''
  return `<div class="row-wrap" role="status">${status}
    <button class="btn-link" data-sx-settings-open="models">${t('intake_reading')}</button></div>`
}

const levels = ['rules', 'judge', 'digest', 'deep']
export function interval(ms) {
  const key = ms % 3600000 === 0 ? 'hours' : ms % 60000 === 0 ? 'minutes' : 'seconds'
  const value = ms / ({ hours: 3600000, minutes: 60000, seconds: 1000 })[key]
  return t('intake_' + key, { n: value })
}
const name = level => t('intake_level_' + level)
export function readingControl(ctx, row) {
  const state = row.readingDepth
  if (!state || !levels.includes(state.level) || !ctx.ui.data.can?.sessions || ctx.ui.data.connection?.mode !== 'local') return ''
  return `<button class="btn-pill" data-reading-session="${ctx.esc(row.id)}">${t(state.pinned ?
    'intake_pinned' : 'intake_auto', { level: name(state.level) })}</button>`
}

export function openDepth(ctx, session, open) {
  const room = ctx.state.room
  const state = room?.session?.readingDepth
  const allowed = () => ctx.ui.data.connection?.mode === 'local' && ctx.ui.data.can?.sessions &&
    ctx.state.room === room && room?.id === session && ctx.ui.route === 'view:' + session
  if (!allowed() || state?.session !== session) return
  const key = state.pinned ? state.level : 'auto'
  const choices = ['auto', ...levels].map(value =>
    `<option value="${value}"${key === value ? ' selected' : ''}>${value === 'auto' ? t('intake_automatic') : name(value)}</option>`)
  const isDigest = ['digest','deep'].includes(state.level)
  const modal = open(t('intake_depth'), `
    <div class="stack-sm">
      <strong>${ctx.esc(room.session.name)}</strong>
      <div>${t('intake_reason_' + state.reason)}${isDigest ? ' · ' + interval(state.intervalMs) : ''}</div>
      ${state.windows ? `<span class="text-xs muted">${t('intake_yield', { n: state.windows, useful: state.productive })}</span>` : ''}
    </div>
    <label class="stack-sm">${t('intake_choice')}<select class="inline-input" name="depth">${choices.join('')}</select></label>
    <div class="text-xs muted">${t('intake_pin_hint')}</div>
    <div role="alert" class="text-xs"></div>
    <div class="modal-foot"><button class="btn-ink" value="save">${t('settings_save')}</button></div>`)
  modal.dataset.readingPanel = session
  const form = modal.querySelector('form')
  form.onsubmit = async event => {
    event.preventDefault()
    if (!allowed() || form.ariaBusy === 'true') return
    const selected = form.elements.depth.value
    const level = selected === 'auto' ? null : selected
    const submit = form.querySelector('button')
    submit.disabled = true
    form.ariaBusy = 'true'
    try {
      const saved = await ctx.apiWrite('PATCH','/core/models/reading/depth',{ session, level })
      if (saved.session !== session || (saved.pinned ? saved.level : null) !== level) throw Error('invalid_session')
      modal.close()
      await ctx.reloadSession()
    } catch {
      form.querySelector('[role="alert"]').textContent = t('session_unsaved')
    } finally {
      submit.disabled = false
      form.ariaBusy = 'false'
    }
  }
}

const number = value => value.toLocaleString(isEn() ? 'en-US' : 'zh-CN')
export function sourceEstimate({ estimate }) {
  if (!estimate) return t('intake_estimate_unavailable')
  const cost = estimate.tokens === null ? t('intake_unreported') : t('intake_tokens', { n: number(estimate.tokens) })
  return t('intake_forecast', { messages: number(estimate.messages), calls: number(estimate.calls), cost }) +
    ' · ' + t('intake_basis_' + estimate.basis, { n: estimate.sampleDays }) +
    (estimate.messageBasis === 'estimated' ? ' · ' + t('intake_count_estimated') : '')
}

export function sourceProgress({ progress: p }) {
  const fragments = []
  if (p?.total) {
    fragments.push(t(p.complete === p.total ? 'intake_complete' : 'intake_progress', {
      total: number(p.total), judged: number(p.judged), digested: number(p.digested),
    }))
    if (p.waiting) fragments.push(t('intake_waiting', { n: number(p.waiting) }))
  }
  if (p?.gaps) fragments.push(t('intake_gaps', { n: number(p.gaps) }))
  return fragments.join(' · ')
}
