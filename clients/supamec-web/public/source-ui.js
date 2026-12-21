import { sourceEstimate, sourceProgress } from './reading-session.js'
import { isEn, t } from './i18n.js'

const names = {
  'slack.user': 'slack', 'telegram.user': 'telegram', 'github.user': 'github',
  'feishu.cli': 'feishu_cli', 'feishu.larkagentx': 'feishu_larkagentx', 'dingtalk.dws': 'dingtalk',
  'wechat.reader': 'wechat_reader', 'wechat.pad': 'wechat_pad', 'wechat.desktop': 'wechat_desktop',
  'wecom.reader': 'wecom_reader', 'wecom.desktop': 'wecom_desktop',
}
const platforms = new Set(['feishu', 'slack', 'telegram', 'github', 'dingtalk', 'wechat', 'wecom'])
// What the owner must arrange outside SupaMec before the source can work, shown on its market row.
const prerequisites = { 'dingtalk.dws': 'source_needs_admin' }
const phases = ['available', 'setup', 'connecting', 'connected', 'failed', 'disconnecting']
const reasons = ['authorization', 'transport', 'account', 'archive', 'retirement']
// Why chat triage is not running for a connected source (core/connectors/source-adapter.ts sourceTriage).
const triageRefusals = ['model_not_first_party']

function sourceRow({ id, platform, name, connectorId, identity, capabilities, phase, account, reason, risk, writeEnabled, missingDependency, triage }) {
  if (typeof id !== 'string' || id.length > 96 || !/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/.test(id) ||
      typeof platform !== 'string' || typeof name !== 'string' || !name || typeof connectorId !== 'string' || !connectorId ||
      !['owner', 'bot'].includes(identity) || !phases.includes(phase) || typeof writeEnabled !== 'boolean' ||
      !['low', 'medium', 'high'].includes(risk?.level) || typeof risk.note !== 'string' ||
      !['history', 'realtime', 'send', 'media'].every(key => typeof capabilities?.[key] === 'boolean') ||
      (account && (typeof account.id !== 'string' || typeof account.label !== 'string'))) {
    throw Error(t('source_sources_failed'))
  }
  const level = id === 'wechat.pad' || id === 'feishu.larkagentx' ? 'high'
    : id === 'telegram.user' && risk.level === 'low' ? 'medium' : risk.level
  const { history, realtime, send, media } = capabilities
  return {
    id, platform, name, connectorId, identity, history, realtime, send, media, writeEnabled, phase, level,
    missingDependency: typeof missingDependency === 'string' ? missingDependency : undefined,
    note: risk.note, account: account && { id: account.id, label: account.label },
    reason: reasons.includes(reason) ? reason : undefined,
    triageRefused: triage?.state === 'refused' && triageRefusals.includes(triage.reason) ? triage.reason : undefined,
  }
}

export async function readSources(apiGet) {
  const [{ items }, info] = await Promise.all([
    apiGet('/core/sources'), apiGet('/core/models/reading/history').catch(() => null),
  ])
  if (!Array.isArray(items) || new Set(items.map(s => s.id)).size !== items.length) throw Error(t('source_sources_failed'))
  const history = new Map((info?.items ?? []).map(item => [item.source, item]))
  return items.map(sourceRow).map(row => ({ ...row, ...history.get(row.connectorId) }))
}

// The market lists what a source can do ("历史 · 实时 · 以你的身份发"); a connected account leads with
// who it acts as and lists the rest ("以你的身份 · 历史、实时、可发送").
function describe(source) {
  const key = names[source.id]
  const github = key === 'github'
  const reads = !source.history ? [] : github ? [t('source_github_prs'), t('source_github_issues')] : [t('source_history')]
  const live = source.realtime ? [t(key === 'dingtalk' ? 'source_events' : 'source_live')] : []
  const media = source.media ? [t('source_media')] : []
  const send = market => !source.send ? t('source_read')
    : source.phase === 'connected' && !source.writeEnabled ? t('source_send_off')
    : github ? t('source_github_send') : t(market ? 'source_' + source.identity : 'source_can_send')
  const labels = market => [...(key === 'dingtalk' ? [...live, ...reads] : [...reads, ...live]), ...media, send(market)]
    .map((label, i) => isEn() && (i > 0 || !market) && label !== t('source_github_prs') ? label.toLowerCase() : label)
  return {
    ...source,
    name: key ? t('source_' + key) : source.name,
    platformName: platforms.has(source.platform) ? t('source_platform_' + source.platform) : null,
    note: key ? t('source_risk_' + key) : source.note,
    prerequisite: Object.hasOwn(prerequisites, source.id) ? t(prerequisites[source.id]) : '',
    risk: t('source_risk_' + source.level),
    can: labels(true).join(' · '),
    rights: [source.account?.label || t('source_as_' + source.identity), labels(false).join(t('source_list_sep'))].join(' · '),
  }
}

// Mixed sources name both kinds. A single session uses the shorter singular label.
function usage(sessions) {
  const count = (key, n) => t(key + (n === 1 ? '' : 's'), { n })
  const scenarios = [...new Set(sessions.map(s => s.scenario))].map(id => {
    const name = t('scenario_' + id)
    return t('source_used_by', { name: !isEn() && /[A-Za-z0-9]$/.test(name) ? name + ' ' : name })
  })
  const people = sessions.filter(s => s.kind === 'person').length
  const groups = sessions.filter(s => s.kind === 'group').length
  const made = people + groups < sessions.length ? count('source_used_session', sessions.length)
    : people && groups ? t('source_used_mixed', { people: count('source_used_person', people), groups: count('source_used_group', groups) })
    : t(sessions.length === 1 ? 'source_used_single' : 'source_used_parts', {
      parts: people ? count('source_used_person', people) : count('source_used_group', groups),
    })
  return [...scenarios, made].join(' · ')
}

export function sourceSections(ctx, request, action, openModal) {
  const { item, group, badge, esc, icon, ws } = ctx
  const sources = request.error ? [] : (request.value ?? []).map(describe)
  const accounts = sources.filter(source => source.phase === 'connected')
  const pending = sources.filter(source => !['available', 'connected'].includes(source.phase))
  const notice = request.error
    ? `<div role="alert">${t('source_sources_failed')} <button class="btn-link" data-sx-sources-retry ${action(ctx.reloadSources)}>${t('tree_retry')}</button></div>`
    : !request.value ? `<div role="status" class="text-xs muted">${t('source_sources_loading')}</div>` : ''
  function controls(source, manage) {
    const { id, phase, reason } = source
    const command = (op, label) => `<button type="button" class="${op === 'install' ? 'btn-pill' : 'btn-link'}"
      data-sx-source-${op}="${esc(id)}" ${action(() => sourceDialog(ctx, source, op, openModal))}>${t(label)}</button>`
    const busy = ctx.state.pendingSource
    if (busy?.id === id || phase === 'connecting' || phase === 'disconnecting') {
      const stopping = busy?.id === id ? busy.op === 'disconnect' : phase === 'disconnecting'
      return `<span role="status" class="text-xs muted">${t(stopping ? 'source_disconnecting' : 'source_connecting')}</span>`
    }
    if (phase === 'connected') return manage ? command('disconnect', 'settings_disconnect') :
      `<button class="badge badge-green" data-sx-settings-open="sources" title="${t('settings_manage_sources')}">${t('settings_installed')}</button>`
    if (source.missingDependency) return phase === 'available' ? '' : command('disconnect', 'settings_disconnect')
    if (phase === 'failed') return badge('badge-warn', t('source_failed')) +
      (reason === 'retirement' ? '' : command('install', 'tree_retry')) + command('disconnect', 'settings_disconnect')
    return command('install', phase === 'setup' ? 'source_setup' : 'settings_install')
  }

  function row(source, manage) {
    const { id, phase, level, reason } = source
    const note = []
    if (source.history || source.realtime) {
      if (phase === 'connected') {
        const status = ws.chief?.readingMode
        if (status && status !== 'full') note.push(`<span data-source-mode="${esc(status)}">${t('intake_status_' + status)}</span>`)
        const progress = sourceProgress(source)
        if (progress) note.push(`<span data-history-progress>${esc(progress)}</span>`)
      } else if (!source.missingDependency && phase === 'available') {
        note.push(`<span data-source-estimate>${esc(sourceEstimate(source))}</span>`)
      }
    }
    if (manage && ws.sessionsAvailable) {
      const sessions = ws.sessions.filter(s => s.sourceId === source.connectorId || s.sourceId === id)
      if (sessions.length) note.push(esc(usage(sessions)))
    } else if (source.prerequisite) note.push(esc(source.prerequisite))
    if (source.missingDependency) note.push(esc(t('source_missing_runtime', { name: source.missingDependency })))
    if (phase === 'failed' && reason) note.push(`<span role="alert">${t('source_' + reason)}</span>`)
    if (manage && source.triageRefused) note.push(`<span role="status" data-sx-triage="refused">${t('source_triage_' + source.triageRefused)}</span>`)
    // A connected account is named by its platform unless another connected source shares that platform.
    const shared = accounts.filter(other => other.platform === source.platform).length > 1
    const name = manage && source.platformName && !shared ? source.platformName : source.name
    return item({
      title: `<span data-sx-source="${esc(id)}" data-phase="${phase}">${esc(name)}</span>`,
      badge: manage ? badge('badge-green', t('settings_connected')) : level === 'low' ? '' : badge('badge-warn', source.risk),
      desc: esc(manage ? source.rights : source.can), meta: note.join(' · '), actions: controls(source, manage),
    })
  }

  return {
    accounts,
    market: () => group(t('settings_sources'), t('settings_sources_note')) +
      (notice || sources.map(source => row(source, false)).join('') || t('settings_empty_sources')),
    connected: () => group(t('settings_accounts'), t('settings_accounts_note')) +
      (notice || accounts.map(s => row(s, true)).join('') || (!pending.length ? t('settings_empty_accounts') : '')) +
      (pending.length ? group(t('source_pending')) + pending.map(s => row(s, false)).join('') : '') +
      `<button class="sx-add" data-sx-settings-tab="market">${icon('plus', 14)} ${t('settings_market_add')}</button>`,
  }
}

const fieldLabels = {
  appToken: 'app_token', userToken: 'user_token', apiId: 'api_id', apiHash: 'api_hash',
  phone: 'phone', code: 'code', password: 'password', token: 'token', accessToken: 'token',
  endpoint: 'endpoint', baseUrl: 'endpoint', url: 'endpoint', accountId: 'account_id', accountLabel: 'account_label',
}
const hints = {
  'slack.user': { tokens: 'slack_hint' },
  'github.user': { connect: 'github_hint' },
  'telegram.user': { credentials: 'telegram_credentials', code: 'telegram_code', password: 'telegram_password' },
}

function artifactView(esc, artifact) {
  if (!artifact) return ''
  const { name, mediaType, content, url } = artifact
  let link = ''
  if (typeof url === 'string' && URL.canParse(url)) {
    const target = new URL(url)
    if (target.protocol === 'https:' && !target.username && !target.password) {
      link = `<a class="btn-link" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer">${t('settings_open')} ${esc(target.host)} ↗</a>`
    }
  }
  if (!content) return link
  if (/^image\/(png|jpeg|webp)$/.test(mediaType)) {
    const data = content.replace(`data:${mediaType};base64,`, '')
    if (!/^[a-z0-9+/]+=*$/i.test(data)) return link
    return `${link}<img class="sx-source-code" alt="${t('source_qr')}" src="data:${mediaType};base64,${data}">`
  }
  return `${link}<details class="sx-source-artifact"${link ? '' : ' open'}><summary>${esc(name)}</summary><pre>${esc(content)}</pre></details>`
}

function setupFields(esc, source, { step, fields, hint, artifact }) {
  if (typeof step !== 'string' || !step || !Array.isArray(fields)) throw Error()
  const seen = new Set(['step', 'constructor', 'prototype', 'elements', 'querySelector', 'querySelectorAll', 'replaceChildren', 'ariaBusy'])
  const inputs = fields.map(({ name, label, secret, placeholder }) => {
    if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(name) || seen.has(name) || typeof secret !== 'boolean') throw Error()
    seen.add(name)
    const key = source.id === 'github.user' && name === 'token' ? 'github_token' :
      Object.hasOwn(fieldLabels, name) ? fieldLabels[name] : null
    const required = source.id === 'slack.user' || source.id === 'telegram.user'
    return `<label class="stack-sm">${key ? t('source_' + key) : esc(label)}
      <input class="inline-input" type="${secret ? 'password' : 'text'}" name="${name}" data-sx-source-field
        autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off" placeholder="${esc(placeholder ?? '')}"${required ? ' required' : ''}>
    </label>`
  }).join('')
  if (source.id === 'slack.user' && step === 'restore') return esc(t('source_slack_restore', { name: hint }))
  const known = hints[source.id]
  const key = source.id === 'wechat.reader' || source.id === 'wecom.reader' ? 'reader_hint' :
    known && Object.hasOwn(known, step) ? known[step] : null
  return `${key || hint ? `<div class="text-xs muted">${key ? t('source_' + key) : esc(hint)}</div>` : ''}
    ${artifactView(esc, artifact)}${inputs}`
}

const rejection = { 400: 'invalid', 401: 'rejected', 403: 'denied', 409: 'conflict', 429: 'limited' }

function sourceDialog(ctx, source, op, openModal) {
  const { esc, ui, state } = ctx
  const local = () => ui.data.connection?.mode === 'local' && ui.route === 'settings'
  if (!local() || state.pendingSource) return
  const { id, name, account } = source
  const disconnect = op === 'disconnect'
  const acknowledge = !disconnect && source.level !== 'low'
  const modal = openModal(`${t(disconnect ? 'settings_disconnect' : 'settings_install')} · ${esc(name)}`, '')
  modal.dataset.sxSourceDialog = id
  const form = modal.querySelector('form')
  let step
  const error = () => form.querySelector('[role="alert"]')
  const clear = () => form.querySelectorAll('[data-sx-source-field]').forEach(input => { input.value = '' })
  const close = () => { clear(); modal.close() }
  window.addEventListener('pagehide', close, { once: true })
  modal.addEventListener('close', () => {
    window.removeEventListener('pagehide', close)
    clear()
    form.replaceChildren()
  }, { once: true })

  function show(body, label) {
    const estimate = !disconnect && (source.history || source.realtime) ? `<div class="stack-sm">
      <span class="text-sm" data-source-estimate>${esc(sourceEstimate(source))}</span>
      <span class="text-xs muted">${t('intake_estimate_hint')}</span>
    </div>` : ''
    form.innerHTML = `${estimate}${body}
      <div role="alert" class="text-xs"></div>
      <div class="modal-foot">
        <span role="status" class="text-xs muted">${t(disconnect ? 'source_disconnecting' : 'source_connecting')}</span>
        <button type="submit" class="${disconnect ? 'btn-danger' : 'btn-ink'}" data-sx-source-submit="${op}">${t(label)}</button>
      </div>`
    const ack = form.querySelector('[data-sx-source-ack]')
    if (ack) {
      const button = form.querySelector('[data-sx-source-submit]')
      button.disabled = true
      ack.addEventListener('change', () => { button.disabled = !ack.checked })
    }
    form.querySelector('input')?.focus()
  }

  async function submit() {
    if (!local() || !modal.open || state.pendingSource) return
    const ack = form.querySelector('[data-sx-source-ack]')
    if (acknowledge && !step && !ack?.checked) return
    const list = ctx.sourceRequest()
    const current = list.value?.find(row => row.id === id)
    if (disconnect && list.loading) {
      error().textContent = t('source_sources_loading')
      return
    }
    if (list.error || !current || current.level !== source.level || current.account?.id !== account?.id ||
        (disconnect ? current.phase !== source.phase : !['available', 'failed', 'setup'].includes(current.phase))) {
      error().textContent = t('source_source_changed')
      return
    }
    state.pendingSource = { id, op }
    form.ariaBusy = 'true'
    error().textContent = ''
    const body = step ? { step } : {}
    const inputs = form.querySelectorAll('[data-sx-source-field]')
    for (const input of inputs) {
      body[input.name] = input.value
      input.value = ''
      input.disabled = true
    }
    if (ack) {
      ack.checked = false
      ack.disabled = true
      form.querySelector('[data-sx-source-submit]').disabled = true
    }
    try {
      const response = await ctx.apiPost(`/core/sources/${encodeURIComponent(id)}/${op}`, body)
      const { result } = response
      const next = sourceRow(response.source)
      if (next.id !== id || result && !['input_required', 'connected'].includes(result.state)) throw Error()
      if (next.phase === 'connected' && !next.account && result?.state === 'connected') {
        next.account = { id: result.account.id, label: result.account.label }
      }
      if (local()) {
        const directory = ctx.sourceRequest()
        directory.value = directory.value?.map(row => row.id === id ? next : row)
      }
      if (modal.open && local() && !disconnect && result?.state === 'input_required') {
        const fields = setupFields(esc, next, result)
        show(fields, 'source_continue')
        if (step === result.step && result.fields.length) error().textContent = t('source_invalid')
        step = result.step
        return
      }
      if (modal.open) close()
      await ctx.refresh()
    } catch (failure) {
      if (modal.open) {
        const reason = disconnect ? 'disconnect_failed' : rejection[failure?.status] ?? 'submit_failed'
        error().textContent = t('source_' + reason)
        if (ack) ack.disabled = false
        inputs.forEach(input => { input.disabled = false })
        form.querySelector('input')?.focus()
      }
      ctx.reloadSources()
    } finally {
      form.ariaBusy = 'false'
      state.pendingSource = null
      ctx.updateSettings()
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (event.submitter?.dataset.sxSourceSubmit === op) void submit()
  })
  if (disconnect) {
    show(`<strong>${esc(account?.label || name)}</strong><div class="sx-action-warnings">${t('source_erase')}</div>`, 'source_confirm_erase')
  } else if (acknowledge) {
    show(`<div class="sx-action-warnings">
      <strong>${source.risk}</strong><p>${esc(source.note)}</p>
      <label><input type="checkbox" required autocomplete="off" data-sx-source-ack> ${t('source_ack')}</label>
    </div>`, 'settings_install')
  } else {
    show('', 'tree_retry')
    return submit()
  }
}
