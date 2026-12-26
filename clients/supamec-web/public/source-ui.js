import { sourceEstimate, sourceProgress } from './reading-session.js'
import { isEn, t } from './i18n.js'
import { openMcpSourceWizard } from './mcp-source-wizard.js'

const names = {
  'slack.user': 'slack', 'telegram.user': 'telegram', 'github.user': 'github',
  'feishu.cli': 'feishu_cli', 'feishu.larkagentx': 'feishu_larkagentx', 'dingtalk.dws': 'dingtalk',
  'wechat.reader': 'wechat_reader', 'wechat.pad': 'wechat_pad', 'wechat.desktop': 'wechat_desktop',
  'wecom.reader': 'wecom_reader', 'wecom.desktop': 'wecom_desktop',
}
const platforms = new Set(['feishu', 'slack', 'telegram', 'github', 'dingtalk', 'wechat', 'wecom'])
const prerequisites = { 'dingtalk.dws': 'source_needs_admin' }
const phases = ['available', 'setup', 'connecting', 'connected', 'failed', 'disconnecting']
const reasons = ['authorization', 'transport', 'account', 'archive', 'retirement']
const triageRefusals = ['model_not_first_party']
// Switching off a source that is only declared keeps what it delivered. Removing it does not.
const endings = {
  disconnect: { title: 'settings_disconnect', note: 'source_erase', confirm: 'source_confirm_erase', busy: 'source_disconnecting', failed: 'source_disconnect_failed' },
  disable: { title: 'package_disable', note: 'source_disable_note', confirm: 'package_disable', busy: 'auto_saving', failed: 'source_submit_failed' },
  remove: { title: 'settings_remove', note: 'source_remove_note', confirm: 'source_confirm_remove', busy: 'source_removing', failed: 'source_remove_failed' },
}

function sourceRow(raw) {
  const {
    id, platform = 'custom', name, connectorId = id, identity = 'owner', capabilities = {}, phase = 'available',
    account, reason, risk = { level: 'low', note: '' }, writeEnabled = false, missingDependency, triage,
    trusted, localOnly, origin, configFields, initialHistoryBudget, historyConsentStatus, oauthUrl, declaredPolicy = false, registryOnly = false,
    proposed = false, lastFailure,
  } = raw ?? {}
  if (typeof id !== 'string' || !id || id.length > 96 ||
      typeof platform !== 'string' || typeof name !== 'string' || !name || typeof connectorId !== 'string' || !connectorId ||
      !['owner', 'bot', 'service'].includes(identity) || !phases.includes(phase) || typeof writeEnabled !== 'boolean' ||
      !['low', 'medium', 'high'].includes(risk?.level ?? 'low') ||
      (account && (typeof account.id !== 'string' || typeof account.label !== 'string'))) {
    throw Error(t('source_sources_failed'))
  }
  const baseRisk = risk?.level ?? 'low'
  const level = id === 'wechat.pad' || id === 'feishu.larkagentx' ? 'high'
    : id === 'telegram.user' && baseRisk === 'low' ? 'medium' : baseRisk
  const history = Boolean(capabilities?.history ?? true)
  const realtime = Boolean(capabilities?.realtime)
  const send = Boolean(capabilities?.send)
  const media = Boolean(capabilities?.media)
  const isBuiltin = Object.hasOwn(names, id)
  return {
    id, platform, name, connectorId, identity: identity === 'service' ? 'bot' : identity,
    history, realtime, send, media, writeEnabled, phase, level,
    trusted: typeof trusted === 'boolean' ? trusted : isBuiltin,
    localOnly: Boolean(localOnly),
    origin: origin ?? (isBuiltin ? 'builtin' : 'declarative'),
    declaredPolicy: Boolean(declaredPolicy),
    registryOnly: Boolean(registryOnly),
    proposed: Boolean(proposed),
    lastFailure: typeof lastFailure === 'string' ? lastFailure : undefined,
    configFields: Array.isArray(configFields) ? configFields : undefined,
    initialHistoryBudget: initialHistoryBudget && typeof initialHistoryBudget === 'object' ? initialHistoryBudget : undefined,
    historyConsentStatus: typeof historyConsentStatus === 'string' ? historyConsentStatus : undefined,
    oauthUrl: typeof oauthUrl === 'string' ? oauthUrl : undefined,
    missingDependency: typeof missingDependency === 'string' ? missingDependency : undefined,
    note: typeof risk?.note === 'string' ? risk.note : '',
    account: account && { id: account.id, label: account.label },
    reason: reasons.includes(reason) ? reason : undefined,
    triageRefused: triage?.state === 'refused' && triageRefusals.includes(triage.reason) ? triage.reason : undefined,
  }
}

export async function readSources(apiGet) {
  const [{ items }, info, declRes] = await Promise.all([
    apiGet('/core/sources'),
    apiGet('/core/models/reading/history').catch(() => null),
    apiGet('/core/sources/declarations').catch(err => {
      if (err?.status === 404 || err?.status === 503) return null
      throw err
    }),
  ])
  if (!Array.isArray(items) || new Set(items.map(s => s.id)).size !== items.length) throw Error(t('source_sources_failed'))
  const history = new Map((info?.items ?? []).map(item => [item.source, item]))
  const builtinDecls = new Map((declRes?.builtin ?? []).filter(d => d?.id).map(d => [d.id, d]))
  const registeredDecls = new Map((declRes?.registered ?? []).filter(d => d?.id).map(d => [d.id, d]))

  const baseRows = items.map(raw => {
    const reg = registeredDecls.get(raw.id)
    const bDecl = builtinDecls.get(raw.id)
    return sourceRow({
      ...raw,
      ...(bDecl?.configFields ? { configFields: bDecl.configFields } : {}),
      ...(bDecl?.initialHistoryBudget ? { initialHistoryBudget: bDecl.initialHistoryBudget } : {}),
      ...(reg ? {
        trusted: reg.trusted,
        localOnly: reg.localOnly,
        origin: reg.origin ?? 'declarative',
        declaredPolicy: true,
        configFields: reg.configFields ?? bDecl?.configFields,
        initialHistoryBudget: reg.historyBudget ?? reg.initialHistoryBudget ?? bDecl?.initialHistoryBudget,
        historyConsentStatus: reg.historyConsentStatus,
      } : {}),
    })
  })
  const seenIds = new Set(baseRows.map(r => r.id))
  for (const reg of registeredDecls.values()) {
    if (seenIds.has(reg.id)) continue
    seenIds.add(reg.id)
    const identityMode = reg.risk?.identityMode
    baseRows.push(sourceRow({
      id: reg.id,
      platform: reg.platform ?? 'custom',
      name: reg.name ?? reg.id,
      connectorId: reg.id,
      identity: identityMode === 'owner' ? 'owner' : 'bot',
      capabilities: { history: true, realtime: false, send: false, media: false },
      phase: reg.enabled !== false ? 'connected' : 'available',
      risk: { level: reg.risk?.level ?? 'low', note: reg.risk?.note ?? '' },
      writeEnabled: false,
      trusted: Boolean(reg.trusted),
      localOnly: Boolean(reg.localOnly),
      origin: reg.origin ?? 'declarative',
      declaredPolicy: true,
      registryOnly: true,
      proposed: reg.proposed,
      lastFailure: reg.lastFailure,
      configFields: reg.configFields,
      initialHistoryBudget: reg.historyBudget ?? reg.initialHistoryBudget,
      historyConsentStatus: reg.historyConsentStatus,
    }))
  }
  return baseRows.map(row => ({ ...row, ...history.get(row.connectorId) }))
}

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
      const ending = endings[busy?.id === id ? busy.op : phase === 'disconnecting' ? 'disconnect' : undefined]
      return `<span role="status" class="text-xs muted">${t(ending?.busy ?? 'source_connecting')}</span>`
    }
    const remove = source.registryOnly && source.origin !== 'builtin' && !source.proposed ? command('remove', 'settings_remove') : ''
    if (phase === 'connected') return manage ? command(...(source.registryOnly ? ['disable', 'package_disable'] : ['disconnect', 'settings_disconnect'])) + remove :
      `<button class="badge badge-green" data-sx-settings-open="sources" title="${t('settings_manage_sources')}">${t('settings_installed')}</button>`
    if (source.missingDependency) return phase === 'available' ? '' : command('disconnect', 'settings_disconnect')
    if (phase === 'failed') return badge('badge-warn', t('source_failed')) +
      (reason === 'retirement' ? '' : command('install', 'tree_retry')) + command('disconnect', 'settings_disconnect')
    return remove + command('install', phase === 'setup' ? 'source_setup' : 'settings_install')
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
    if (source.localOnly) note.push(`<span class="badge badge-purple">${esc(t('source_local_only_toggle'))}</span>`)
    if (source.origin !== 'builtin' && !source.trusted) note.push(`<span class="badge badge-warn">${esc(t('level_ask'))}</span>`)
    const shared = accounts.filter(other => other.platform === source.platform).length > 1
    const name = manage && source.platformName && !shared ? source.platformName : source.name
    const policySwitches = manage && source.declaredPolicy ? `
      <button type="button" class="btn-link" title="${esc(t('source_trust_note'))}" ${action(async () => {
        await ctx.apiWrite('PATCH', `/core/sources/${encodeURIComponent(id)}/policy`, { trusted: !source.trusted })
        ctx.reloadSources()
        await ctx.refresh()
      })}>${source.trusted ? '✓ ' : ''}${esc(t('source_trust_toggle'))}</button>
      <button type="button" class="btn-link" title="${esc(t('source_local_only_note'))}" ${action(async () => {
        await ctx.apiWrite('PATCH', `/core/sources/${encodeURIComponent(id)}/policy`, { localOnly: !source.localOnly })
        ctx.reloadSources()
        await ctx.refresh()
      })}>${source.localOnly ? '✓ ' : ''}${esc(t('source_local_only_toggle'))}</button>` : ''
    return item({
      title: `<span data-sx-source="${esc(id)}" data-phase="${phase}">${esc(name)}</span>`,
      badge: manage ? badge('badge-green', t('settings_connected')) : level === 'low' ? '' : badge('badge-warn', source.risk),
      desc: esc(manage ? source.rights : source.can), meta: note.join(' · '), actions: policySwitches + controls(source, manage),
    })
  }

  const addMcpBtn = `<button type="button" class="sx-add" data-add-mcp-source ${action(() => openMcpSourceWizard(ctx, openModal, async () => {
    ctx.reloadSources()
    await ctx.refresh()
  }))}>${icon('plus', 14)} ${esc(t('mcpsrc_add_btn'))}</button>`

  return {
    accounts,
    market: () => {
      const st = ctx.state?.storeFilter
      const q = st?.q?.trim().toLowerCase() || ''
      const onlyInstalled = st?.tab === 'installed'
      const filteredSources = sources.filter(s => {
        if (onlyInstalled && s.phase !== 'connected') return false
        if (!q) return true
        return [s.name, s.id, s.platform, s.can, s.note].some(v => String(v ?? '').toLowerCase().includes(q))
      })
      return group(t('settings_sources'), t('settings_sources_note')) +
        (notice || filteredSources.map(source => row(source, false)).join('') || `<div class="text-xs muted">${esc(t('settings_empty_sources'))}</div>`) +
        addMcpBtn
    },
    connected: () => group(t('settings_accounts'), t('settings_accounts_note')) +
      (notice || accounts.map(s => row(s, true)).join('') || (!pending.length ? t('settings_empty_accounts') : '')) +
      (pending.length ? group(t('source_pending')) + pending.map(s => row(s, false)).join('') : '') +
      addMcpBtn +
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

function setupFields(esc, source, { step, fields, hint, artifact, oauthUrl }) {
  if (typeof step !== 'string' || !step || !Array.isArray(fields)) throw Error()
  const seen = new Set(['step', 'constructor', 'prototype', 'elements', 'querySelector', 'querySelectorAll', 'replaceChildren', 'ariaBusy'])
  const inputs = fields.map(field => {
    const name = field.name ?? field.key
    const label = field.label ?? name
    const secret = Boolean(field.secret ?? field.kind === 'secret')
    const placeholder = field.placeholder ?? ''
    if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || seen.has(name)) throw Error()
    seen.add(name)
    if (field.kind === 'oauth2_pkce') {
      const oauthMeta = field.oauth2 ?? field.oauth
      const targetUrl = oauthMeta?.authorizationEndpoint || oauthMeta?.authorizeUrl || oauthUrl || artifact?.url || ''
      const needsClientIdInput = Boolean(oauthMeta && !oauthMeta.clientId && !fields.some(f => (f.name ?? f.key) === 'clientId'))
      return `<div class="stack-sm">
        <span class="text-xs bold">${esc(label)}</span>
        ${needsClientIdInput ? `<input class="inline-input mono" type="text" name="clientId" data-sx-oauth-client-id autocomplete="off" placeholder="OAuth Client ID">` : ''}
        <div class="row-wrap" style="gap:8px">
          ${oauthMeta ? `<button type="button" class="btn-ink-sm" data-sx-oauth-start="${esc(source.id)}">↗ ${esc(t('source_oauth_btn'))}</button>` : ''}
          ${!oauthMeta && targetUrl ? `<a class="btn-ink-sm" style="align-self:flex-start;text-decoration:none" href="${esc(targetUrl)}" target="_blank" rel="noopener noreferrer">↗ ${esc(t('source_oauth_start'))}</a>` : ''}
          <span class="text-xs muted" data-sx-oauth-status></span>
        </div>
        <input class="inline-input" type="text" name="${name}" data-sx-source-field autocomplete="off" placeholder="${esc(placeholder)}">
      </div>`
    }
    if (Array.isArray(field.options) && field.options.length) {
      return `<label class="stack-sm">${esc(label)}
        <select class="inline-input" name="${name}" data-sx-source-field>
          ${field.options.map(opt => `<option value="${esc(opt.value)}">${esc(opt.label)}</option>`).join('')}
        </select>
      </label>`
    }
    if (field.kind === 'boolean') {
      return `<label class="row text-sm"><input type="checkbox" name="${name}" data-sx-source-field ${field.defaultValue ? 'checked' : ''}> ${esc(label)}</label>`
    }
    const key = source.id === 'github.user' && name === 'token' ? 'github_token' :
      Object.hasOwn(fieldLabels, name) ? fieldLabels[name] : null
    const required = Boolean(field.required) || source.id === 'slack.user' || source.id === 'telegram.user'
    const inputType = secret ? 'password' : field.kind === 'url' ? 'url' : field.kind === 'number' ? 'number' : 'text'
    return `<label class="stack-sm">${key ? t('source_' + key) : esc(label)}
      <input class="inline-input" type="${inputType}" name="${name}" data-sx-source-field
        autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off" placeholder="${esc(placeholder)}"${required ? ' required' : ''}>
    </label>`
  }).join('')
  if (source.id === 'slack.user' && step === 'restore') return esc(t('source_slack_restore', { name: hint }))
  const known = hints[source.id]
  const key = source.id === 'wechat.reader' || source.id === 'wecom.reader' ? 'reader_hint' :
    known && Object.hasOwn(known, step) ? known[step] : null
  const oauthLink = typeof oauthUrl === 'string' && oauthUrl.startsWith('https://')
    ? `<a class="btn-ink-sm" style="align-self:flex-start;text-decoration:none" href="${esc(oauthUrl)}" target="_blank" rel="noopener noreferrer">↗ ${esc(t('source_oauth_start'))}</a>`
    : ''
  return `${key || hint ? `<div class="text-xs muted">${key ? t('source_' + key) : esc(hint)}</div>` : ''}
    ${oauthLink}${artifactView(esc, artifact)}${inputs}`
}

const rejection = { 400: 'invalid', 401: 'rejected', 403: 'denied', 409: 'conflict', 429: 'limited' }

function sourceDialog(ctx, source, op, openModal) {
  const { esc, ui, state } = ctx
  const local = () => ui.data.connection?.mode === 'local' && ui.route === 'settings'
  if (!local() || state.pendingSource) return
  const { id, name, account } = source
  const ending = endings[op]
  // Asked once. History the owner already agreed to is not asked about again when a source reconnects.
  const budget = !ending && !['approved', 'completed'].includes(source.historyConsentStatus) && source.initialHistoryBudget
  // The agent suggested this one, so the owner sees what it will run or connect to whatever the agent called it.
  const acknowledge = !ending && (source.level !== 'low' || source.proposed)
  const modal = openModal(`${t(ending?.title ?? 'settings_install')} · ${esc(name)}`, '')
  modal.dataset.sxSourceDialog = id
  const form = modal.querySelector('form')
  let step
  let oauthPollTimer = null
  let readHistory = false
  let savedTrusted
  let savedLocalOnly
  const error = () => form.querySelector('[role="alert"]')
  const clear = () => form.querySelectorAll('[data-sx-source-field]').forEach(input => { input.value = '' })
  const stopOauthPoll = () => { if (oauthPollTimer) { clearInterval(oauthPollTimer); oauthPollTimer = null } }
  const close = () => { stopOauthPoll(); clear(); modal.close() }
  window.addEventListener('pagehide', close, { once: true })
  modal.addEventListener('close', () => {
    stopOauthPoll()
    window.removeEventListener('pagehide', close)
    clear()
    form.replaceChildren()
  }, { once: true })

  /** The source has to exist before Core can record the answer, so it is sent once the source is connected. */
  function answerHistory() {
    if (!budget) return
    return ctx.apiPost(`/core/sources/${encodeURIComponent(id)}/history-consent`, {
      decision: readHistory ? 'approved' : 'declined',
      ...(readHistory ? { maxLookbackDays: budget.maxLookbackDays ?? 14, maxItems: budget.maxItems ?? 200 } : {}),
    })
  }

  function bindOauthButtons() {
    const ack = form.querySelector('[data-sx-source-ack]')
    form.querySelectorAll('[data-sx-oauth-start]').forEach(btn => {
      if (ack) {
        btn.disabled = !ack.checked
        ack.addEventListener('change', () => { btn.disabled = !ack.checked })
      }
      btn.onclick = async () => {
        const curAck = form.querySelector('[data-sx-source-ack]')
        if (curAck && !curAck.checked) {
          error().textContent = t('source_oauth_consent_ack')
          return
        }
        const statusEl = form.querySelector('[data-sx-oauth-status]')
        btn.disabled = true
        error().textContent = ''
        if (statusEl) statusEl.textContent = t('source_oauth_waiting')
        try {
          const oauthBody = {}
          const clientIdVal = (form.querySelector('[data-sx-oauth-client-id]')?.value ?? form.elements.clientId?.value ?? '').trim()
          const appTokenVal = form.elements.appToken?.value?.trim()
          if (clientIdVal) oauthBody.clientId = clientIdVal
          if (appTokenVal) oauthBody.appToken = appTokenVal
          const started = await ctx.apiPost(`/core/sources/${encodeURIComponent(id)}/oauth/start`, oauthBody)
          const authUrl = started?.authorizationUrl
          if (typeof authUrl === 'string' && authUrl.startsWith('https://')) {
            window.open(authUrl, '_blank', 'noopener,noreferrer')
          }
          stopOauthPoll()
          let pollFailures = 0
          let pollTicks = 0
          oauthPollTimer = setInterval(async () => {
            if (!modal.open) { stopOauthPoll(); return }
            pollTicks++
            const st = await ctx.apiGet(`/core/sources/${encodeURIComponent(id)}/oauth/status`).catch(() => null)
            if (!st) {
              pollFailures++
              if (pollFailures >= 5 || pollTicks >= 120) {
                stopOauthPoll()
                if (statusEl) statusEl.textContent = t('source_oauth_failed')
                btn.disabled = Boolean(curAck && !curAck.checked)
              }
              return
            }
            pollFailures = 0
            if (st.status === 'connected') {
              stopOauthPoll()
              if (statusEl) statusEl.textContent = t('source_oauth_connected')
              await answerHistory()?.catch(() => null)
              ctx.reloadSources()
              close()
              await ctx.refresh()
            } else if (st.status === 'input_required') {
              stopOauthPoll()
              if (st.continuation && typeof st.continuation === 'object' && Array.isArray(st.continuation.fields)) {
                const fieldsHtml = setupFields(esc, source, st.continuation)
                step = st.continuation.step
                show(fieldsHtml, 'source_continue')
              } else {
                if (statusEl) statusEl.textContent = t('source_oauth_connected')
                btn.disabled = false
              }
            } else if (st.status === 'failed' || pollTicks >= 120) {
              stopOauthPoll()
              if (statusEl) statusEl.textContent = st.error || t('source_oauth_failed')
              btn.disabled = Boolean(curAck && !curAck.checked)
            }
          }, 1500)
        } catch (err) {
          if (statusEl) statusEl.textContent = err?.message || t('source_oauth_failed')
          btn.disabled = Boolean(curAck && !curAck.checked)
        }
      }
    })
  }

  function show(body, label) {
    const estimate = !ending && (source.history || source.realtime) ? `<div class="stack-sm">
      <span class="text-sm" data-source-estimate>${esc(sourceEstimate(source))}</span>
      <span class="text-xs muted">${t('intake_estimate_hint')}</span>
    </div>` : ''
    form.innerHTML = `${estimate}${body}
      <div role="alert" class="text-xs"></div>
      <div class="modal-foot">
        <span role="status" class="text-xs muted">${t(ending?.busy ?? 'source_connecting')}</span>
        <button type="submit" class="${ending ? 'btn-danger' : 'btn-ink'}" data-sx-source-submit="${op}">${t(label)}</button>
      </div>`
    const ack = form.querySelector('[data-sx-source-ack]')
    if (ack) {
      const button = form.querySelector('[data-sx-source-submit]')
      button.disabled = true
      ack.addEventListener('change', () => { button.disabled = !ack.checked })
    }
    const historyBox = form.querySelector('[data-sx-source-history]')
    if (historyBox) historyBox.onchange = () => { readHistory = historyBox.checked }
    bindOauthButtons()
    form.querySelector('input')?.focus()
  }

  async function submit() {
    if (!local() || !modal.open || state.pendingSource) return
    const ack = form.querySelector('[data-sx-source-ack]')
    if (ack && !ack.checked) return
    const list = ctx.sourceRequest()
    const current = list.value?.find(row => row.id === id)
    if (ending && list.loading) {
      error().textContent = t('source_sources_loading')
      return
    }
    if (list.error || !current || current.level !== source.level || current.account?.id !== account?.id ||
        (ending ? current.phase !== source.phase : !['available', 'failed', 'setup'].includes(current.phase))) {
      error().textContent = t('source_source_changed')
      return
    }
    state.pendingSource = { id, op }
    form.ariaBusy = 'true'
    error().textContent = ''
    const body = step ? { step } : {}
    const inputs = form.querySelectorAll('[data-sx-source-field]')
    for (const input of inputs) {
      body[input.name] = input.type === 'checkbox' ? input.checked : input.value
      if (input.type !== 'checkbox') input.value = ''
      input.disabled = true
    }
    const trustBox = form.querySelector('[data-sx-source-trusted]')
    const localBox = form.querySelector('[data-sx-source-local]')
    if (trustBox) savedTrusted = trustBox.checked
    if (localBox) savedLocalOnly = localBox.checked
    if (ack) {
      ack.checked = false
      ack.disabled = true
      form.querySelector('[data-sx-source-submit]').disabled = true
    }
    try {
      const encId = encodeURIComponent(id)
      if (source.registryOnly) {
        if (op === 'remove') {
          await ctx.apiWrite('DELETE', `/core/sources/${encId}`)
          ctx.reloadSources()
          if (modal.open) close()
          await ctx.refresh()
          return
        }
        if (source.proposed && !ending) {
          await ctx.apiPost(`/core/sources/${encId}/approve`, {
            fields: Object.fromEntries(Object.entries(body).filter(([, value]) => value !== '')),
            history: readHistory ? 'approved' : 'declined',
          })
        } else if (!ending) await answerHistory()
        await ctx.apiWrite('PATCH', `/core/sources/${encId}/policy`, {
          enabled: !ending,
          ...(typeof savedTrusted === 'boolean' ? { trusted: savedTrusted } : {}),
          ...(typeof savedLocalOnly === 'boolean' ? { localOnly: savedLocalOnly } : {}),
        })
        ctx.reloadSources()
        if (modal.open) close()
        await ctx.refresh()
        return
      }
      const response = await ctx.apiPost(`/core/sources/${encId}/${op}`, body)
      const isConnected = response?.result?.state === 'connected' || response?.source?.phase === 'connected'
      if (!ending && (isConnected || source.declaredPolicy)) {
        if (isConnected) await answerHistory()?.catch(() => null)
        if (typeof savedTrusted === 'boolean' || typeof savedLocalOnly === 'boolean') {
          await ctx.apiWrite('PATCH', `/core/sources/${encId}/policy`, {
            ...(typeof savedTrusted === 'boolean' ? { trusted: savedTrusted } : {}),
            ...(typeof savedLocalOnly === 'boolean' ? { localOnly: savedLocalOnly } : {}),
          }).catch(() => null)
        }
      }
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
      if (modal.open && local() && !ending && result?.state === 'input_required') {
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
        const reason = ending?.failed ?? 'source_' + (rejection[failure?.status] ?? 'submit_failed')
        error().textContent = failure?.status === 422 && source.proposed ? failure.message : t(reason)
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
  if (ending) {
    show(`<strong>${esc(account?.label || name)}</strong><div class="sx-action-warnings">${t(ending.note)}</div>`, ending.confirm)
  } else if (acknowledge || budget || source.configFields?.length) {
    const declFields = source.configFields?.length ? setupFields(esc, source, { step: 'configure', fields: source.configFields, oauthUrl: source.oauthUrl }) : ''
    const budgetHtml = budget ? `<div class="panel-card" style="padding:10px">
      <strong>${esc(t('source_history_budget_title'))}</strong>
      <div class="text-xs muted">${esc(t('source_history_budget_desc', {
        days: budget.maxLookbackDays ?? 14,
        items: budget.maxItems ?? 200,
        cost: budget.estimatedEventQuotaCost ?? 20,
      }))}</div>
      <label class="row text-xs"><input type="checkbox" autocomplete="off" data-sx-source-history> ${esc(t('source_history_budget_ack'))}</label>
    </div>` : ''
    const policyHtml = source.declaredPolicy ? `<div class="stack-sm text-xs" style="padding:10px;border-radius:10px;background:var(--sm-surface-2,#F6EDE2)">
      <label class="row"><input type="checkbox" data-sx-source-trusted ${source.trusted ? 'checked' : ''}> <strong>${esc(t('source_trust_toggle'))}</strong></label>
      <label class="row"><input type="checkbox" data-sx-source-local ${source.localOnly ? 'checked' : ''}> <strong>${esc(t('source_local_only_toggle'))}</strong></label>
    </div>` : ''
    const ackHtml = acknowledge ? `<div class="sx-action-warnings">
      <strong>${source.risk}</strong><p>${esc(source.note)}</p>
      <label><input type="checkbox" required autocomplete="off" data-sx-source-ack> ${esc(t('source_ack'))}</label>
    </div>` : ''
    const failedHtml = source.lastFailure ? `<div class="text-xs">${esc(source.lastFailure)}</div>` : ''
    show(`${failedHtml}${declFields}${budgetHtml}${policyHtml}${ackHtml}`, 'settings_install')
  } else {
    show('', 'tree_retry')
    return submit()
  }
}
