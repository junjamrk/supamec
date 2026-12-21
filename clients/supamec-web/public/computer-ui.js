import { isEn, t } from './i18n.js'

const path = '/core/computer'
const local = ctx => ctx.ui?.data?.connection?.mode === 'local' &&
  ctx.ui.route === 'settings' && ctx.state.settingsTab === 'eager'
const bundleId = value => typeof value === 'string' && value.length <= 255 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u.test(value)
const availability = available => t(available ? 'computer_available' : 'computer_unavailable')

function snapshot(data) {
  const { provider, available, allowlist, pending } = data
  if (!['mac', 'freefall'].includes(provider) || typeof available !== 'boolean' ||
      !Array.isArray(allowlist) || !allowlist.every(bundleId) || !Array.isArray(pending) ||
      new Set(pending.map(row => row.id)).size !== pending.length ||
      pending.some(row => typeof row.id !== 'string' || !row.id || !bundleId(row.appId) ||
        !Number.isSafeInteger(row.version) || !Number.isFinite(row.createdAt) ||
        !Array.isArray(row.redLines) || !row.redLines.every(line => typeof line === 'string'))) throw Error()
  return data
}

export function computerRow(ctx, action, openModal) {
  const title = t('settings_action_computer_use')
  if (!local(ctx)) return ctx.item({ title, desc: t('settings_owner_only') })
  const button = (panel, style) => `<button type="button" class="${style}" data-sx-computer="${panel}"
    aria-haspopup="dialog" ${action(() => computerDialog(ctx, panel, openModal))}>${t('computer_' + panel)}</button>`
  return ctx.item({
    title, desc: t('computer_scope'),
    meta: `<span data-sx-computer-summary role="status">${t('computer_loading')}</span>`,
    actions: `<div class="row-wrap">${button('settings', 'btn-link')}${button('pending', 'btn-pill')}</div>`,
  })
}

function summary({ provider, available, allowlist, pending }) {
  return t('computer_summary', {
    provider: t('computer_' + provider), status: availability(available), apps: allowlist.length, pending: pending.length,
  })
}

async function request(ctx, change) {
  let message = '', warn = false
  if (change) {
    try {
      if (!change.decision) {
        const data = snapshot(await ctx.apiWrite('PUT', path, change))
        const saved = change.provider ? data.provider === change.provider : data.allowlist.includes(change.appId) === change.allowed
        return { data, message: t(saved ? 'computer_saved' : 'computer_save_failed'), warn: !saved }
      }
      const reply = await ctx.apiPost(path + '/decisions', change)
      const outcome = ['confirmed', 'denied'].includes(reply?.state) ? reply.state : 'unknown'
      message = t('computer_' + outcome)
      warn = outcome === 'unknown' || (outcome === 'denied' && change.decision === 'approve')
    } catch (error) {
      warn = true
      if (change.decision) message = t(error?.status === 409 ? 'computer_changed' : 'computer_unknown')
      else message = t(change.allowed && [400, 403].includes(error?.status) ? 'computer_blocked' : 'computer_save_failed')
    }
  }
  if (!local(ctx)) return {}
  try {
    return { data: snapshot(await ctx.apiGet(path)), message, warn }
  } catch {
    return { message: [message, t('computer_failed')].filter(Boolean).join(' '), warn: true }
  }
}

function sync(ctx, change) {
  const { state } = ctx
  if (!change && state.computerRequest) return state.computerRequest
  const pending = request(ctx, change).then(result => {
    if (state.computerRequest === pending) {
      delete state.computerRequest
      const label = document.querySelector('[data-sx-computer-summary]')
      if (label && local(ctx)) label.textContent = result.data ? summary(result.data) : t('computer_failed')
    }
    return result
  })
  state.computerRequest = pending
  return pending
}

export function loadComputerSummary(ctx) {
  if (local(ctx)) void sync(ctx)
}

function settings(ctx, { provider, available, allowlist }) {
  const { esc, item, badge, group } = ctx
  const other = provider === 'mac' ? 'freefall' : 'mac'
  const apps = allowlist.map((id, index) => item({
    title: `<bdi>${esc(id)}</bdi>`,
    actions: `<button type="button" class="btn-link" data-remove="${index}"
      aria-label="${esc(t('computer_remove', { app: id }))}">${t('settings_remove')}</button>`,
  })).join('')
  return group(t('settings_provider')) + item({
    title: t('computer_' + provider),
    badge: badge(available ? 'badge-green' : 'badge-warn', availability(available)),
    actions: `<button type="button" class="btn-pill" data-provider="${other}">${t('computer_switch', { provider: t('computer_' + other) })}</button>`,
  }) + `
    <div class="text-xs muted">${t('computer_mac_note')} ${t('computer_freefall_note')}</div>
    ${group(t('computer_apps'))}
    <div class="text-xs muted">${t('computer_limits')}</div>
    <label for="sx-computer-app" class="text-xs">${t('computer_app_id')}</label>
    <div class="row-wrap">
      <input class="inline-input" type="text" id="sx-computer-app" name="appId" placeholder="${t('computer_example')}"
        autocapitalize="off" autocomplete="off" spellcheck="false" maxlength="255" required>
      <button type="submit" class="btn-ink" data-add>${t('computer_add')}</button>
    </div>
    ${apps || `<div class="text-xs muted">${t('computer_no_apps')}</div>`}`
}

const redLines = {
  business_write: 'computer_business_write',
  first_contact: 'delivery_first', commitment: 'delivery_commitment', sensitive_disclosure: 'delivery_sensitive',
  large_audience: 'delivery_group', mention_all: 'delivery_all', external_members: 'delivery_external',
}

function visible(text) {
  return JSON.stringify(text).replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

/** @param {import('../../../core/computer/provider.ts').ComputerAction} action */
function describe(action, esc) {
  switch (action?.kind) {
    case 'observe':
      return t('computer_observe')
    case 'click':
      if (Number.isSafeInteger(action.index) && action.index >= 0) return t('computer_click', { index: action.index })
      break
    case 'type':
      if (typeof action.text === 'string' && action.text) return `${t('computer_type')}
        <div class="mec-draft-box sx-action-input" dir="ltr" tabindex="0"
          style="max-height:12em;overflow:auto">${esc(visible(action.text))}</div>`
      break
    case 'press':
      if (['return', 'tab', 'escape', 'up', 'down', 'left', 'right'].includes(action.key)) {
        return t('computer_press', { key: action.key })
      }
      break
    case 'scroll':
      if (['up', 'down'].includes(action.direction) && Number.isFinite(action.amount) && action.amount > 0 && action.amount <= 10) {
        return t('computer_scroll_' + action.direction + (action.amount === 1 ? '_one' : ''), { amount: action.amount })
      }
  }
}

function review(ctx, { provider, available, allowlist, pending }) {
  const { esc, badge } = ctx
  if (!pending.length) return `<div class="text-xs muted">${t('computer_empty')}</div>`
  const cards = pending.map(({ appId, action, target, redLines: hits, createdAt }, index) => {
    const description = describe(action, esc)
    const blocked = !description ? t('computer_unsupported') : !allowlist.includes(appId) ? t('computer_blocked') :
      !available ? t('computer_' + provider) + ' · ' + availability(false) : ''
    const warnings = hits.map(line => {
      const name = Object.hasOwn(redLines, line) ? t(redLines[line]) + ' · ' : ''
      return `<li>${name}<code dir="ltr">${esc(visible(line))}</code></li>`
    }).join('')
    return `<article class="mec-focus-card" data-proposal="${index}" tabindex="-1" aria-labelledby="sx-proposal-${index}">
      <div class="row-wrap" id="sx-proposal-${index}"><strong><bdi>${esc(appId)}</bdi></strong>
        <small class="muted">${esc(new Date(createdAt).toLocaleString(isEn() ? 'en-US' : 'zh-CN'))}</small></div>
      ${target ? `<div class="text-xs"><bdi>${esc(visible(target))}</bdi></div>` : ''}
      ${description || ''}
      ${warnings ? `<div class="sx-action-warnings"><strong>${t('package_red_lines')}</strong><ul>${warnings}</ul>
        ${blocked ? '' : `<label><input type="checkbox" autocomplete="off" data-ack> ${t('computer_ack')}</label>`}</div>` : ''}
      ${blocked ? `<div>${badge('badge-warn', blocked)}</div>` : ''}
      <div class="between sx-decisions">
        <button type="button" class="btn-pill" data-reject>${t('conv_reject')}</button>
        <button type="button" class="btn-ink" data-approve ${warnings || blocked ? 'disabled' : ''}>${t('computer_approve')}</button>
      </div>
    </article>`
  }).join('')
  const note = available ? t('computer_review_note') : t('computer_' + provider + '_note')
  return `<div class="text-xs muted">${note}</div>${cards}`
}

function computerDialog(ctx, panel, openModal) {
  if (!local(ctx)) return
  const managing = panel === 'settings'
  const modal = openModal(t('computer_' + panel), `
    <div class="between" style="min-height:2.5em">
      <div class="text-xs" role="status" aria-live="polite"></div>
      <button class="btn-link" type="button" data-refresh>${t('computer_refresh')}</button>
    </div>
    <div class="stack-sm sx-actions" style="height:min(55vh,430px);overflow:auto;padding:3px"
      role="region" aria-label="${t('computer_' + panel)}" tabindex="0" data-content></div>`)
  const form = modal.querySelector('form')
  const content = form.querySelector('[data-content]')
  const status = form.querySelector('[role="status"]')
  const refresh = form.querySelector('[data-refresh]')
  const current = () => {
    if (modal.open && !local(ctx)) modal.close()
    return modal.open
  }
  form.style.minHeight = '0'
  modal.addEventListener('close', () => {
    content.replaceChildren()
    if (local(ctx)) document.querySelector(`[data-sx-computer="${panel}"]`)?.focus({ preventScroll: true })
  }, { once: true })

  function show(message, warn = false) {
    status.textContent = message
    status.style.color = warn ? 'var(--pc-danger)' : 'var(--pc-muted)'
  }

  function bind(data) {
    if (managing) {
      const input = form.elements.appId
      form.onsubmit = event => {
        event.preventDefault()
        if (!input.isConnected) return
        const appId = input.value.trim()
        const invalid = !bundleId(appId)
        if (invalid || data.allowlist.includes(appId)) {
          show(t(invalid ? 'computer_invalid' : 'computer_duplicate'), true)
          return input.focus({ preventScroll: true })
        }
        void update({ appId, allowed: true })
      }
      const toggle = content.querySelector('[data-provider]')
      toggle.onclick = () => update({ provider: toggle.dataset.provider })
      content.querySelectorAll('[data-remove]').forEach((button, index) => {
        button.onclick = () => update({ appId: data.allowlist[index], allowed: false }, index)
      })
      return
    }
    content.querySelectorAll('[data-proposal]').forEach((card, index) => {
      const { id, version, redLines } = data.pending[index]
      const approve = card.querySelector('[data-approve]')
      const ack = card.querySelector('[data-ack]')
      if (ack) {
        ack.checked = false
        ack.onchange = () => { approve.disabled = !ack.checked }
      }
      approve.onclick = () => {
        if (!card.isConnected || approve.disabled || (redLines.length && !ack?.checked)) return
        const body = { id, version, decision: 'approve' }
        if (redLines.length) body.acknowledgedRedLines = true
        return update(body, index)
      }
      card.querySelector('[data-reject]').onclick = () => {
        if (card.isConnected) return update({ id, version, decision: 'reject' }, index)
      }
    })
  }

  async function update(change, index) {
    if (!current() || form.ariaBusy === 'true') return
    const refreshing = document.activeElement === refresh
    const scroll = content.scrollTop
    const draft = form.elements.appId?.value
    const decision = change?.decision
    form.ariaBusy = 'true'
    content.inert = true
    refresh.disabled = true
    show(t(decision ? 'computer_deciding' : change ? 'computer_saving' : 'computer_loading'))
    try {
      const { data, message, warn } = await sync(ctx, change)
      if (!current()) return
      if (!data) {
        content.replaceChildren()
        return show(message, true)
      }
      content.innerHTML = managing ? settings(ctx, data) : review(ctx, data)
      bind(data)
      if (draft && !(change?.allowed && !warn)) form.elements.appId.value = draft
      content.scrollTop = scroll
      show(message || summary(data), warn)
    } finally {
      form.ariaBusy = 'false'
      refresh.disabled = false
      content.inert = false
      if (current() && (change || refreshing)) {
        let focus = refresh
        if (index !== undefined) {
          const rows = content.querySelectorAll(decision ? '[data-proposal]' : '[data-remove]')
          focus = rows[Math.min(index, rows.length - 1)]
        } else if (change?.provider) focus = content.querySelector('[data-provider]')
        else if (change?.allowed) focus = form.elements.appId
        const target = focus ?? content
        target.focus({ preventScroll: true })
      }
    }
  }

  refresh.onclick = () => update()
  return update()
}
