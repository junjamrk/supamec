import { t } from './i18n.js'

/**
 * Live Outbound Mode (Observe vs Live Send), High-Risk Auto-Send, Circuit-Breaker Thresholds,
 * and Always-On Daemon (`launchd` login auto-start & keep-awake) controls (E1, E6, B7).
 */

export async function readOutboundControlState(apiGet) {
  let breakerError = null
  let daemonError = null
  const [modeRes, riskRes, breakerRes, dialsRes, daemonRes] = await Promise.all([
    apiGet('/core/outbound/mode'),
    apiGet('/core/outbound/settings').catch(() => null),
    apiGet('/core/outbound/breaker').catch(err => {
      if (err?.status !== 404 && err?.status !== 503) breakerError = err?.message || t('session_unavailable')
      return null
    }),
    apiGet('/core/policy/dials?scopeKey=outbound').catch(() => null),
    apiGet('/core/sources/daemon').catch(err => {
      if (err?.status !== 404 && err?.status !== 503) daemonError = err?.message || t('session_unavailable')
      return null
    }),
  ])
  if (!modeRes || typeof modeRes !== 'object') {
    throw new Error(t('session_unavailable'))
  }
  const extra = dialsRes?.resolved?.extra ?? {}
  const live = typeof modeRes?.liveWrites === 'boolean'
    ? modeRes.liveWrites
    : typeof modeRes?.live === 'boolean'
      ? modeRes.live
      : modeRes?.mode === 'live'
        ? true
        : false
  const daemonInstalled = Boolean(daemonRes?.loaded ?? daemonRes?.installed ?? daemonRes?.launchAtLogin)
  const keepAwake = daemonInstalled
    ? Boolean(daemonRes?.keepAwake ?? daemonRes?.preventIdleSleep ?? extra.keepAwake?.value)
    : Boolean(extra.keepAwake?.value ?? daemonRes?.keepAwake)
  return {
    live,
    modeSupported: true,
    writerReady: modeRes?.writerReady !== false,
    allowRiskAutoSend: Boolean(riskRes?.allowRiskAutoSend ?? modeRes?.allowRiskAutoSend),
    riskWarning: riskRes?.warning ?? modeRes?.warning ?? '',
    breaker: breakerRes?.breaker ?? null,
    breakerError,
    maxConsecutiveAutoSends: Number(modeRes?.maxConsecutiveAutoSends ?? extra.maxConsecutiveAutoSends?.value ?? 5),
    maxConsecutiveFailures: Number(modeRes?.maxConsecutiveFailures ?? extra.maxConsecutiveFailures?.value ?? 3),
    launchAtLogin: daemonInstalled,
    daemonError,
    keepAwake,
  }
}

export async function setLiveOutboundMode(ctx, live) {
  return ctx.apiPost('/core/outbound/mode', { mode: live ? 'live' : 'observe', liveWrites: Boolean(live) })
}

export function outboundModePillHtml(live, esc, disabled = false) {
  if (live === null || live === undefined) return ''
  const isLive = Boolean(live)
  const label = t(isLive ? 'outbound_mode_live' : 'outbound_mode_observe')
  const tip = t(isLive ? 'outbound_mode_live_tip' : 'outbound_mode_observe_tip')
  const dotStyle = isLive ? 'background:#14B8A6' : 'background:#EAA825'
  const borderStyle = isLive
    ? 'border-color:rgba(20,184,166,0.45)'
    : 'border-color:rgba(234,168,37,0.65);background:var(--sm-surface,#FFF8F0)'
  return `<button type="button" data-outbound-mode-toggle aria-pressed="${isLive}" ${disabled ? 'disabled' : ''}
    class="btn-pill" style="${borderStyle}" title="${esc(tip)}">
    <span class="led-dot" style="${dotStyle}"></span>
    <span>${esc(label)}</span>
  </button>`
}

export function outboundSettingsRowsHtml(ctx, state, action, openModal) {
  const { esc, item, group, badge } = ctx
  if (!state) return ''
  const liveBadge = state.live
    ? badge('badge-green', t('outbound_mode_live'))
    : badge('badge-warn', t('outbound_mode_observe'))

  const toggleLive = async () => {
    await setLiveOutboundMode(ctx, !state.live)
    ctx.reloadOutboundControls?.()
    await ctx.refresh()
  }
  const toggleRisk = async () => {
    await ctx.apiPost('/core/outbound/settings', { allowRiskAutoSend: !state.allowRiskAutoSend })
    ctx.reloadOutboundControls?.()
    await ctx.refresh()
  }
  const toggleDaemon = async (field, nextVal) => {
    if (field === 'launchAtLogin') {
      await ctx.apiPost('/core/sources/daemon', nextVal ? { action: 'install', keepAwake: state.keepAwake } : { action: 'uninstall' })
    } else {
      await ctx.apiWrite('PUT', '/core/policy/dials', { scopeKey: 'outbound', field: 'keepAwake', value: nextVal })
      if (state.launchAtLogin) {
        await ctx.apiPost('/core/sources/daemon', { action: 'install', keepAwake: nextVal })
      }
    }
    ctx.reloadOutboundControls?.()
    await ctx.refresh()
  }
  const editBreaker = () => {
    const modal = openModal(t('outbound_breaker_title'), `
      <label class="stack-sm">${t('outbound_breaker_sends')}
        <input class="inline-input" type="number" name="maxSends" min="1" max="100" value="${esc(state.maxConsecutiveAutoSends)}" required>
      </label>
      <label class="stack-sm">${t('outbound_breaker_failures')}
        <input class="inline-input" type="number" name="maxFailures" min="1" max="100" value="${esc(state.maxConsecutiveFailures)}" required>
      </label>
      <div role="alert" class="text-xs" style="color:#E04F33"></div>
      <div class="modal-foot"><button class="btn-ink" type="submit">${t('outbound_breaker_save')}</button></div>`)
    const form = modal.querySelector('form')
    form.onsubmit = async ev => {
      ev.preventDefault()
      const maxConsecutiveAutoSends = Math.max(1, Math.min(100, Number(form.elements.maxSends.value) || 5))
      const maxConsecutiveFailures = Math.max(1, Math.min(100, Number(form.elements.maxFailures.value) || 3))
      try {
        await ctx.apiPost('/core/outbound/mode', {
          maxConsecutiveAutoSends,
          maxConsecutiveFailures,
        })
        modal.close()
        ctx.reloadOutboundControls?.()
        await ctx.refresh()
      } catch (err) {
        form.querySelector('[role="alert"]').textContent = err?.message || t('session_unsaved')
      }
    }
  }

  const sw = (checked, fn, id, disabled = false) => `<button type="button" role="switch" aria-checked="${checked}" ${disabled ? 'disabled' : ''} data-outbound-sw="${id}"
    class="pc-switch ${checked ? 'on' : ''}" ${disabled ? '' : action(fn)}><span class="pc-switch-knob"></span></button>`

  const liveMeta = state.live && state.writerReady === false ? esc(t('outbound_writer_pending')) : ''
  const breakerMeta = state.breakerError
    ? `<span role="alert" style="color:#E04F33">${esc(state.breakerError)}</span>`
    : state.breaker
      ? esc(t('outbound_breaker_live_meta', { auto: state.breaker.consecutiveAutoSends ?? 0, fail: state.breaker.consecutiveFailures ?? 0 }))
      : ''

  return group(t('outbound_mode_title')) +
    item({
      title: t('outbound_mode_title'),
      badge: liveBadge,
      desc: t(state.live ? 'outbound_mode_live_tip' : 'outbound_mode_observe_tip'),
      meta: liveMeta,
      actions: sw(state.live, toggleLive, 'live'),
    }) +
    item({
      title: t('outbound_risk_channel'),
      desc: t('outbound_risk_channel_note'),
      meta: state.riskWarning ? esc(state.riskWarning) : '',
      actions: sw(state.allowRiskAutoSend, toggleRisk, 'risk'),
    }) +
    item({
      title: t('outbound_breaker_title'),
      desc: `${t('outbound_breaker_sends')}: ${esc(state.maxConsecutiveAutoSends)} · ${t('outbound_breaker_failures')}: ${esc(state.maxConsecutiveFailures)}`,
      meta: breakerMeta,
      actions: `<button type="button" class="btn-pill" ${action(editBreaker)}>${t('setup_edit')}</button>`,
    }) +
    item({
      title: t('outbound_daemon_login'),
      desc: t('outbound_daemon_login_note'),
      meta: state.daemonError ? `<span role="alert" style="color:#E04F33">${esc(state.daemonError)}</span>` : '',
      actions: sw(state.launchAtLogin, () => toggleDaemon('launchAtLogin', !state.launchAtLogin), 'login', Boolean(state.daemonError)),
    }) +
    item({
      title: t('outbound_daemon_awake'),
      desc: t('outbound_daemon_awake_note'),
      actions: sw(state.keepAwake, () => toggleDaemon('keepAwake', !state.keepAwake), 'awake'),
    })
}
