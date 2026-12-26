import { t } from './i18n.js'
import { usageText } from './reading-notes.js'
import { readReading, readingSection } from './reading-ui.js'

const path = '/core/models/connections'
const programPath = '/core/runtimes/programs'
const INSTALLABLE_PROGRAMS = new Set(['claude-code', 'codex', 'antigravity', 'pi'])
const pick = (key, value) => key === value ? ' selected' : ''
const checked = condition => condition ? ' checked' : ''
const note = text => `<span class="text-xs muted">${text}</span>`
const useLabel = purpose => t('connect_' + purpose)
const useSource = (ctx, purpose, selected, subscriptionAcknowledged) =>
  ctx.apiWrite('PUT', path + '/uses', { purpose, selected, subscriptionAcknowledged })

export function connectionError(error) {
  const key = {
    provider_changed: 'connect_changed', provider_url: 'connect_invalid_url', credential_unavailable: 'connect_keychain_error',
    key_rejected: 'connect_key_invalid', model_in_use: 'connect_model_in_use', sensitive_local_only: 'connect_sensitivity',
    subscription_notice: 'connect_subscription', same_source: 'connect_same', program_unavailable: 'connect_program_missing',
    program_cannot_chief: 'connect_cannot_chief', install_offline: 'install_offline', install_unsupported: 'install_unsupported',
    install_network: 'install_network', install_proxy: 'install_proxy', install_registry: 'install_registry',
    install_disk_full: 'install_disk_full', install_corrupt: 'install_corrupt', install_folder: 'install_folder',
    install_timeout: 'install_timeout', install_not_detected: 'install_not_detected', install_failed: 'install_failed',
  }[error?.body?.code]
  return t(key ?? 'connect_failed')
}

export async function readConnections(ctx, tab) {
  const [{ programs }, regRes, routingRes] = await Promise.all([
    ctx.apiPost(programPath),
    ctx.apiGet(path + '/registry').catch(() => ({ agents: [] })),
    ctx.apiGet(path + '/routing'),
  ])
  const acpAgents = Array.isArray(regRes?.agents) ? regRes.agents : (Array.isArray(regRes?.items) ? regRes.items : [])
  const network = routingRes?.network ?? null
  if (network && !ctx.state.onboardNetMirrorEdited && !ctx.state.onboardNetProxyEdited) {
    ctx.state.onboardNet = {
      npmRegistryMirror: network.npmRegistry ?? '',
      httpsProxy: network.proxyUrl ?? '',
    }
  }
  if (tab === 'assistants') {
    const state = await ctx.apiGet(path)
    return { programs, acpAgents, network, thinking: state?.thinking, reading: state?.reading, subscriptions: state?.subscriptions ?? [] }
  }
  let liveUsage = null
  let liveUsageError = null
  const [state, { presets }, { services }, usage] = await Promise.all([
    ctx.apiGet(path),
    ctx.apiGet(path + '/catalog'),
    ctx.apiPost(path + '/local'),
    readReading(ctx),
    ctx.apiGet('/core/models/usage').then(r => { liveUsage = r }, err => { liveUsageError = err }),
  ])
  return { programs, acpAgents, network, ...state, presets, services, liveUsage, liveUsageError, usage: { ...usage, programs } }
}

export function connectionSections(ctx, resource, action, open) {
  const { esc, item, group, badge } = ctx
  const button = (text, fn, attrs = '') => `<button class="btn-pill" ${attrs} ${action(fn)}>${text}</button>`
  const rescan = () => button(t('connect_rescan'), ctx.reloadConnections, 'data-connect-scan')
  const data = resource?.value
  const status = () => resource?.error ? item({ title: t('connect_refresh_failed'), actions: rescan() })
    : note(t('connect_loading'))
  async function refresh() {
    ctx.reloadConnections()
    await ctx.refresh()
  }

  function mirrorInputs() {
    const st = (ctx.state.onboardNet ??= { npmRegistryMirror: '', httpsProxy: '' })
    return `<details class="stack-sm text-xs" data-onboard-net>
      <summary style="cursor:pointer;font-weight:600">${esc(t('onboard_mirror_title'))}</summary>
      <div class="row-wrap" style="gap:8px;margin-top:6px">
        <label class="stack-sm" style="flex:1">${esc(t('onboard_npm_mirror'))}
          <input class="inline-input mono" data-net-mirror value="${esc(st.npmRegistryMirror)}" placeholder="${esc(t('onboard_npm_mirror_ph'))}">
        </label>
        <label class="stack-sm" style="flex:1">${esc(t('onboard_proxy_url'))}
          <input class="inline-input mono" data-net-proxy value="${esc(st.httpsProxy)}" placeholder="${esc(t('onboard_proxy_ph'))}">
        </label>
      </div>
    </details>`
  }

  async function saveNetworkSettingsIfEdited() {
    if (!ctx.state.onboardNetMirrorEdited && !ctx.state.onboardNetProxyEdited) return
    const routing = await ctx.apiGet(path + '/routing')
    const existing = routing?.network ?? {}
    const net = ctx.state.onboardNet ?? {}
    const mirror = ctx.state.onboardNetMirrorEdited
      ? (String(net.npmRegistryMirror ?? '').trim() || null)
      : (existing.npmRegistry ?? null)
    const proxy = ctx.state.onboardNetProxyEdited
      ? (String(net.httpsProxy ?? '').trim() || null)
      : (existing.proxyUrl ?? null)
    await ctx.apiWrite('PUT', path + '/network', {
      npmRegistry: mirror,
      proxyUrl: proxy,
    })
    ctx.state.onboardNetMirrorEdited = false
    ctx.state.onboardNetProxyEdited = false
  }

  async function installProgramWithProgress(programId, labelText, btnEl, fromRegistry = false) {
    if (!fromRegistry && !INSTALLABLE_PROGRAMS.has(programId)) {
      throw new Error(t('connect_program_missing'))
    }
    const net = ctx.state.onboardNet ?? {}
    const mirror = net.npmRegistryMirror?.trim() || ''
    const proxy = net.httpsProxy?.trim() || ''
    const started = Date.now()
    const origText = btnEl?.textContent ?? ''
    const tick = btnEl ? setInterval(() => {
      if (!btnEl.isConnected) return
      const sec = Math.max(1, Math.round((Date.now() - started) / 1000))
      btnEl.textContent = t('onboard_installing', { name: labelText, sec })
    }, 1000) : null
    if (btnEl) {
      btnEl.disabled = true
      btnEl.textContent = t('onboard_installing', { name: labelText, sec: 1 })
    }
    try {
      await saveNetworkSettingsIfEdited()
      if (fromRegistry) {
        await ctx.apiPost(path + '/registry', {
          id: programId,
          ...(mirror ? { registry: mirror } : {}),
          ...(proxy ? { proxyUrl: proxy } : {}),
        })
      } else {
        await ctx.apiPost(programPath + '/install', { id: programId })
      }
      await refresh()
    } finally {
      if (tick) clearInterval(tick)
      if (btnEl?.isConnected) {
        btnEl.disabled = false
        btnEl.textContent = origText
      }
    }
  }

  function programs() {
    const heading = group(t('onboard_tier1_title'), t('onboard_tier1_note'))
    if (!data) return heading + status()
    const tier1Order = ['claude-code', 'codex', 'antigravity', 'pi']
    const byId = new Map((data.programs ?? []).map(p => [p.id, p]))
    const ordered = [
      ...tier1Order.map(id => byId.get(id)).filter(Boolean),
      ...(data.programs ?? []).filter(p => !tier1Order.includes(p.id)),
    ]
    const activeThinking = data.thinking
    const activeReading = data.reading
    const subs = new Set(data.subscriptions ?? [])

    const rows = ordered.map(p => {
      const actions = []
      const isChief = activeThinking?.kind === 'program' && activeThinking.id === p.id
      const isActiveReadingProg = activeReading?.kind === 'program' && activeReading.id === p.id
      const isReadingSub = isActiveReadingProg || subs.has(p.id)
      const needsInstall = INSTALLABLE_PROGRAMS.has(p.id) && ['not_installed', 'adapter_missing', 'too_old'].includes(p.state)

      if (needsInstall) {
        const installLabel = p.state === 'adapter_missing'
          ? t('onboard_install_adapter')
          : t('onboard_install_btn', { name: p.label })
        actions.push(`<button type="button" class="btn-ink-sm" data-install-prog="${esc(p.id)}" data-prog-label="${esc(p.label)}">${esc(installLabel)}</button>`)
      } else if (p.state === 'ready') {
        if (isChief) {
          actions.push(badge('badge-purple', t('onboard_in_use')))
        } else if (p.canChief !== false) {
          actions.push(button(t('onboard_use_chief'), async () => {
            await useSource(ctx, 'thinking', { kind: 'program', id: p.id, model: '' }, true)
            await refresh()
          }, `data-program-use="${esc(p.id)}"`))
        }
      } else if (p.state === 'signed_out') {
        actions.push(note(esc(t('onboard_login_in_app', { name: p.label }))))
      }

      if (p.canRead && p.state === 'ready' && p.id !== 'pi') {
        actions.push(`<button type="button" role="switch" aria-checked="${isReadingSub}" title="${esc(t('onboard_sub_unattended'))}"
          class="pc-switch ${isReadingSub ? 'on' : ''}" ${action(async () => {
            const nextEnabled = !isReadingSub
            await ctx.apiWrite('PUT', path + '/subscriptions', { programId: p.id, enabled: nextEnabled, acknowledged: true })
            if (nextEnabled) {
              await useSource(ctx, 'reading', { kind: 'program', id: p.id, model: '' }, true)
            } else if (isActiveReadingProg) {
              // Only clear `reading` when THIS subscription program was the active reading source (#17)
              await useSource(ctx, 'reading', null, true)
            }
            await refresh()
          })}><span class="pc-switch-knob"></span></button>`)
      }

      if (p.action) actions.push(button(t('connect_copy'), async () => {
        await navigator.clipboard.writeText(p.action.command)
        ctx.openInfo(esc(p.label), t('connect_copied'))
      }))
      if (p.specId && (p.edited || p.state === 'ready' || p.state === 'unknown')) {
        actions.push(button(t(p.hidden ? 'settings_show_in_dock' : 'connect_hide'), async () => {
          await ctx.apiWrite('PATCH', programPath, { id: p.id, hidden: !p.hidden })
          await refresh()
        }, `data-program-hide="${esc(p.id)}"`))
      }
      const unavailable = !['ready', 'unknown'].includes(p.state) && p.edited
      const stateKey = 'connect_' + p.state
      return item({
        title: esc(p.label),
        badge: badge(p.state === 'ready' ? 'badge-green' : p.state === 'not_installed' ? 'badge-neutral' : 'badge-warn', t(stateKey)),
        desc: [p.version, p.canRead && t('connect_can_read'), isReadingSub && p.id !== 'pi' && t('onboard_sub_unattended'), unavailable && t('connect_unavailable')].filter(Boolean).map(esc).join(' · '),
        meta: p.action ? `<code>${esc(p.action.command)}</code>` : '',
        actions: actions.join(''),
      })
    })

    const registryRows = (data.acpAgents ?? [])
      .filter(ag => ag?.id && !byId.has(ag.id))
      .map(ag => item({
        title: esc(ag.name || ag.label || ag.id),
        badge: badge(ag.installed ? 'badge-green' : 'badge-neutral', 'ACP'),
        desc: esc(ag.description || ag.package || ag.id),
        actions: ag.installed ? '' : `<button type="button" class="btn-pill" data-install-prog="${esc(ag.id)}" data-install-registry="1" data-prog-label="${esc(ag.name || ag.id)}">${esc(t('onboard_install_btn', { name: ag.name || ag.id }))}</button>`,
      }))

    return heading +
      (rows.join('') || note(t('connect_none'))) +
      (registryRows.length ? group(t('onboard_acp_registry')) + registryRows.join('') : '') +
      `<div class="panel-card" style="padding:10px 12px;margin-top:6px">${mirrorInputs()}</div>` +
      `<div class="row-wrap">${rescan()}</div>`
  }

  function usageMeterHtml() {
    const live = data?.liveUsage
    const liveErr = data?.liveUsageError
    const u = data?.usage
    if (!live && !liveErr && !u) return ''
    const limits = u?.limits
    const currentRows = Array.isArray(limits?.current) ? limits.current : []
    const liveLimitRow = currentRows.find(row => row.pool === limits?.pool && row.lane === 'live') ?? currentRows[0] ?? null
    const usedEvents = Number(liveLimitRow?.used ?? u?.used ?? u?.eventsUsed ?? 0)
    const rawLimit = liveLimitRow ? liveLimitRow.ceiling : (u?.dailyLimit ?? u?.eventsLimit ?? u?.ceiling ?? null)
    const limitLabel = Number.isFinite(rawLimit) && rawLimit > 0 ? String(rawLimit) : t('onboard_no_ceiling')

    if (liveErr || !live) {
      return group(t('onboard_usage_meter')) + item({
        title: t('onboard_usage_meter'),
        badge: badge('badge-warn', t('source_failed')),
        desc: esc(liveErr?.message || t('onboard_usage_failed')),
        meta: esc(`${usedEvents} / ${limitLabel}`),
      })
    }
    const totals = live?.totals ?? {}
    const usage = usageText({ input: Number(totals.input) || 0, output: Number(totals.output) || 0, cached: Number(totals.cached) || 0 })
    const cost = Number(totals.costUsd ?? 0).toFixed(4)
    return group(t('onboard_usage_meter')) + item({
      title: t('onboard_usage_meter'),
      badge: badge('badge-green', t('onboard_live_badge')),
      desc: esc(t('onboard_usage_summary', { usage, cost, used: usedEvents, limit: limitLabel })),
    })
  }

  function quickConnectCardHtml() {
    const presets = data?.presets ?? []
    const defaultId = presets.find(p => p.id === 'deepseek')?.id ?? presets[0]?.id ?? 'custom'
    return `<form class="panel-card" data-quick-connect autocomplete="off" style="padding:14px;gap:10px;background:var(--sm-surface,#FFF8F0);border:1.5px solid var(--pc-ink,#18181B)">
      <div>
        <strong>${esc(t('onboard_quick_title'))}</strong>
        <div class="text-xs muted">${esc(t('onboard_quick_note'))}</div>
      </div>
      <div class="row-wrap" style="gap:10px">
        <label class="stack-sm text-xs" style="flex:1;min-width:180px">${esc(t('onboard_provider'))}
          <select name="presetId" class="inline-input">
            ${presets.map(p => `<option value="${esc(p.id)}"${pick(p.id, defaultId)}>${esc(p.name)}</option>`).join('')}
            <option value="custom">${esc(t('connect_custom'))}</option>
          </select>
        </label>
        <label class="stack-sm text-xs" style="flex:1;min-width:200px">${esc(t('onboard_api_key'))}
          <input name="secret" type="password" class="inline-input" required autocomplete="new-password" spellcheck="false" placeholder="${esc(t('onboard_api_key_ph'))}">
        </label>
      </div>
      <div class="row-wrap" data-quick-custom hidden style="gap:10px">
        <label class="stack-sm text-xs" style="flex:2;min-width:200px">${esc(t('connect_endpoint'))}
          <input name="baseUrl" type="url" class="inline-input mono" placeholder="https://api.example.com/v1">
        </label>
        <label class="stack-sm text-xs" style="flex:1">${esc(t('connect_protocol'))}
          <select name="wireApi" class="inline-input">
            <option value="chat">${esc(t('connect_proto_chat'))}</option>
            <option value="responses">${esc(t('connect_proto_responses'))}</option>
            <option value="anthropic">${esc(t('connect_proto_anthropic'))}</option>
          </select>
        </label>
      </div>
      <label class="stack-sm text-xs">${esc(t('onboard_model_opt'))}
        <input name="model" class="inline-input mono" placeholder="deepseek-chat / qwen-max / claude-sonnet-4-5">
      </label>
      ${mirrorInputs()}
      <div class="between row-wrap" style="gap:8px">
        <span role="status" class="text-xs" data-quick-status></span>
        <button type="submit" class="btn-ink">${esc(t('onboard_test_connect'))}</button>
      </div>
    </form>`
  }

  function providers() {
    if (!data) return status()
    const { services, providers } = data
    const roles = ['thinking', 'reading', 'shadow'].map(purpose => {
      const use = data[purpose]
      const name = use?.kind === 'provider' ? providers.find(p => p.id === use.id)?.name : data.programs.find(p => p.id === use?.id)?.label
      return item({
        title: useLabel(purpose), desc: use ? esc([name ?? use.id, use.model].filter(Boolean).join(' · ')) : t('connect_empty'),
        meta: purpose === 'shadow' ? t('connect_shadow_hint') : '',
        actions: button(t(use ? 'setup_change' : 'connect_assignment'), () => assign(ctx, data, purpose, open, refresh), `data-use="${purpose}"`),
      })
    })
    const rows = providers.map(provider => {
      const edit = () => editConnection(ctx, provider, open, refresh)
      const test = async () => {
        try {
          await ctx.apiPost(path + '/test', { id: provider.id, revision: provider.revision, model: provider.defaultModel })
          ctx.openInfo(esc(provider.name), t('connect_paid_ok'))
          await refresh()
        } catch { ctx.openInfo(esc(provider.name), t('connect_test_failed')) }
      }
      const remove = async () => {
        if (!window.confirm(t('connect_confirm', { name: provider.name }))) return
        await ctx.apiWrite('DELETE', path + '/' + encodeURIComponent(provider.id) + '?revision=' + encodeURIComponent(provider.revision))
        await refresh()
      }
      const methods = { openai: 'connect_native', systemone: 'System One' }
      return item({
        title: esc(provider.name), badge: badge('badge-green', t(provider.local ? 'connect_local' : 'connect_remote')),
        desc: esc(provider.defaultModel ?? '') + ' · ' + t(provider.keyStored ? 'settings_stored' : 'connect_no_key'),
        meta: esc(provider.baseUrl) + (provider.decision ? ' · ' + (provider.decision === 'systemone' ? methods.systemone : t(methods.openai)) : ''),
        actions: button(t('settings_manage'), edit, 'data-provider-edit') +
          button(t('connect_paid'), test, 'data-provider-test') + button(t('connect_remove'), remove, 'data-provider-remove'),
      })
    })
    const locals = services.map((server, index) => item({
      title: esc(server.name), desc: esc(server.baseUrl),
      actions: `<button class="btn-pill" data-quick-local="${index}">${t('settings_add_provider')}</button>`,
    }))
    return quickConnectCardHtml() + group(t('connect_roles')) + roles.join('') +
      group(t('settings_providers')) + (rows.join('') || note(t('settings_empty_providers'))) +
      usageMeterHtml() + readingSection(ctx, data.usage, action, open) +
      group(t('connect_servers')) + (locals.join('') || note(t('connect_servers_empty'))) + `<div class="row-wrap">${rescan()}</div>`
  }

  function bind(root) {
    if (!root) return
    root.querySelectorAll('[data-net-mirror]').forEach(inp => {
      inp.oninput = () => {
        ;(ctx.state.onboardNet ??= {}).npmRegistryMirror = inp.value
        ctx.state.onboardNetMirrorEdited = true
      }
      inp.onchange = () => void ctx.run(saveNetworkSettingsIfEdited)
    })
    root.querySelectorAll('[data-net-proxy]').forEach(inp => {
      inp.oninput = () => {
        ;(ctx.state.onboardNet ??= {}).httpsProxy = inp.value
        ctx.state.onboardNetProxyEdited = true
      }
      inp.onchange = () => void ctx.run(saveNetworkSettingsIfEdited)
    })
    root.querySelectorAll('[data-install-prog]').forEach(btn => {
      btn.onclick = () => ctx.run(async () => {
        await installProgramWithProgress(btn.dataset.installProg, btn.dataset.progLabel || btn.dataset.installProg, btn, btn.dataset.installRegistry === '1')
      })
    })
    const form = root.querySelector('[data-quick-connect]')
    if (!form || !data) return
    const presetSel = form.elements.presetId
    const customWrap = form.querySelector('[data-quick-custom]')
    const syncPreset = () => {
      const preset = (data.presets ?? []).find(p => p.id === presetSel.value)
      const isCustom = presetSel.value === 'custom' || !preset || preset.endpoints?.some(e => e.baseUrl.includes('{'))
      customWrap.hidden = !isCustom
      form.elements.baseUrl.required = isCustom
      form.elements.secret.required = !isCustom
      form.elements.secret.placeholder = t(isCustom ? 'connect_key' : 'onboard_api_key_ph')
      form.elements.secret.value = ''
      form.elements.model.value = ''
    }
    root.querySelectorAll('[data-quick-local]').forEach(button => {
      button.onclick = () => {
        const service = data.services[Number(button.dataset.quickLocal)]
        if (!service) return
        presetSel.value = 'custom'
        syncPreset()
        form.elements.baseUrl.value = service.baseUrl
        form.elements.wireApi.value = service.wireApi
        form.elements.model.focus()
      }
    })
    presetSel.onchange = syncPreset
    syncPreset()

    form.onsubmit = ev => {
      ev.preventDefault()
      const statusEl = form.querySelector('[data-quick-status]')
      const submitBtn = form.querySelector('button[type="submit"]')
      const secret = form.elements.secret.value.trim()
      form.elements.secret.value = ''
      if (submitBtn.disabled || (!secret && form.elements.secret.required)) return
      const preset = (data.presets ?? []).find(p => p.id === presetSel.value)
      const isCustom = !customWrap.hidden
      const ep = isCustom
        ? { baseUrl: form.elements.baseUrl.value.trim(), wireApi: form.elements.wireApi.value }
        : (preset?.endpoints?.[0] ?? { baseUrl: '', wireApi: 'chat' })
      if (!URL.canParse(ep.baseUrl)) {
        statusEl.textContent = t('connect_invalid_url')
        return
      }
      const snapName = preset?.name ?? data.services.find(row => row.baseUrl === ep.baseUrl)?.name ?? new URL(ep.baseUrl).hostname
      const snapBaseUrl = ep.baseUrl
      const snapWireApi = ep.wireApi
      const model = form.elements.model.value.trim()

      void ctx.run(async () => {
        submitBtn.disabled = true
        statusEl.textContent = t('onboard_connecting')
        try {
          await saveNetworkSettingsIfEdited()
          const connected = await ctx.apiPost(path + '/connect', {
            name: snapName,
            baseUrl: snapBaseUrl,
            wireApi: snapWireApi,
            ...(secret ? { secret } : {}),
            ...(model ? { model } : {}),
          })
          const freshState = await ctx.apiGet(path)
          // Core preserves a previous “no” to reading. Do not assign it again here.
          const bound = choice => choice?.kind === 'provider' && choice.id === connected.provider.id
          const thinkingBoundToNew = bound(freshState.thinking)
          const readingBoundToNew = bound(freshState.reading)
          statusEl.textContent = t(thinkingBoundToNew && readingBoundToNew ? 'onboard_connected_both' : 'onboard_connected_thinking_only')
          await refresh()
        } catch (err) {
          statusEl.textContent = connectionError(err)
        } finally {
          if (submitBtn.isConnected) submitBtn.disabled = false
        }
      })
    }
  }

  return { programs, providers, bind }
}

function bindSubmit(modal, submit) {
  const form = modal.querySelector('form')
  form.onsubmit = async event => {
    event.preventDefault()
    if (form.ariaBusy === 'true') return
    const error = form.querySelector('[role="alert"]')
    error.textContent = ''
    form.ariaBusy = 'true'
    const inputs = [...form.querySelectorAll('button,input,select,textarea')].filter(el => !el.disabled)
    try {
      const pending = submit(event.submitter?.value, form.elements)
      inputs.forEach(el => { el.disabled = true })
      await pending
    } catch (e) {
      error.textContent = connectionError(e)
    } finally {
      form.ariaBusy = 'false'
      inputs.forEach(el => { el.disabled = false })
    }
  }
  return form
}

const errorText = '<span class="text-xs" role="alert"></span>'
const field = (title, html) => `<label class="stack-sm">${title}${html}</label>`
const check = (name, title, value) => `<label class="row"><input name="${name}" type="checkbox"${checked(value)}> ${title}</label>`
const btn = (key, value, primary = false) => `<button class="${primary ? 'btn-ink' : 'btn-pill'}" value="${value}"${value === 'discover' ? ' formnovalidate' : ''}>${t(key)}</button>`
const option = (value, label, selected) => `<option value="${value}"${pick(value, selected)}>${label}</option>`

function assign(ctx, data, purpose, open, refresh) {
  const { esc } = ctx
  const current = data[purpose]
  const reading = purpose !== 'thinking'
  const choices = [
    ...data.providers.flatMap(p => p.models.map(model => ({ title: p.name + ' · ' + model, kind: 'provider', id: p.id, model }))),
    ...data.programs.filter(p => reading ? p.canRead : p.canChief !== false && ['ready', 'unknown'].includes(p.state))
      .map(p => ({ title: p.label, id: p.id, kind: 'program', model: '' })),
  ]
  if (!choices.length && !current) return ctx.openInfo(useLabel(purpose), t('connect_no_choice'))
  const selected = choices.findIndex(c => c.kind === current?.kind && c.id === current.id && (c.kind === 'program' || c.model === current.model))
  const modal = open(useLabel(purpose), field(t('connect_assignment'),
    `<select name="choice" class="inline-input">${option(-1, t('connect_clear'), selected)}${choices.map((c, i) => option(i, esc(c.title), selected)).join('')}</select>`) +
    '<div class="stack-sm" data-source-info></div>' + errorText + `<div class="modal-foot">${btn('settings_save', 'save', true)}</div>`)
  const form = bindSubmit(modal, async (_, fields) => {
    const choice = choices[fields.choice.value]
    const target = choice ? { kind: choice.kind, id: choice.id, model: fields.model?.value.trim() || choice.model } : null
    await useSource(ctx, purpose, target, fields.accept?.checked)
    modal.close()
    await refresh()
  })
  const update = () => {
    const choice = choices[form.elements.choice.value]
    const program = choice?.kind === 'program'
    const showNotice = reading && program && !data.subscriptions.includes(choice.id)
    form.querySelector('[data-source-info]').innerHTML =
      (program ? field(t('setup_model'), `<input name="model" class="inline-input" maxlength="240" placeholder="${esc(t('connect_default'))}" value="${esc(choice.id === current?.id ? current.model : '')}">`) : '') +
      (reading && choice ? note(t('connect_trust')) : '') +
      (showNotice ? note(t('connect_subscription')) + check('accept', t('connect_allow'), false) : '')
    if (showNotice) form.elements.accept.required = true
  }
  form.elements.choice.onchange = update
  update()
}

function editConnection(ctx, provider, open, refresh) {
  const { esc } = ctx
  const first = provider.defaultModel ? [provider.defaultModel] : []
  const ids = [...new Set([...first, ...provider.models])]
  const protocols = ['chat', 'responses', 'anthropic'].map(wire => option(wire, t('agent_wire_' + wire), provider.wireApi))
  const modal = open(esc(provider.name),
    field(t('connect_named'), `<input class="inline-input" name="title" value="${esc(provider.name)}" required maxlength="80">`) +
    field(t('connect_endpoint'), `<input class="inline-input" type="url" name="url" value="${esc(provider.baseUrl)}" required maxlength="2048">`) +
    `<span data-changed hidden>${t('connect_url_changed')}</span>` +
    field(t('connect_protocol'), `<select name="wire" class="inline-input">${protocols.join('')}</select>`) +
    field(t('connect_key'), '<input class="inline-input" type="password" name="secret" autocomplete="new-password" maxlength="4096" spellcheck="false">') +
    (provider.keyStored ? `<div data-keep>${note(t('connect_secret_keep'))}${provider.local ? check('clear', t('settings_remove_key'), false) : ''}</div>` : '') +
    field(t('connect_model_list'), `<textarea class="composer-textarea" rows="4" name="models" required spellcheck="false">${esc(ids.join('\n'))}</textarea>`) +
    errorText + `<div class="modal-foot">${btn('connect_models', 'discover')}${btn('settings_save', 'save', true)}</div>`)
  const form = bindSubmit(modal, async (mode, fields) => {
    const baseUrl = fields.url.value.trim()
    const same = baseUrl === provider.baseUrl
    const clearSecret = same && !!fields.clear?.checked
    const endpoint = { baseUrl, wireApi: fields.wire.value, secret: clearSecret ? undefined : fields.secret.value.trim() || undefined }
    if (mode === 'discover') {
      const result = await ctx.apiPost(path + '/inspect', {
        ...endpoint, ...(same && !clearSecret ? { id: provider.id, revision: provider.revision } : {}),
      })
      if (result.models.length) fields.models.value = result.models.join('\n')
      return
    }
    const models = [...new Set(fields.models.value.split(/[\s,]+/u).filter(Boolean))]
    await ctx.apiWrite('PUT', path + '/' + encodeURIComponent(provider.id), {
      ...endpoint, name: fields.title.value.trim(), clearSecret, revision: provider.revision,
      models, defaultModel: models[0], decision: same ? provider.decision : undefined,
      costPerMillionInputTokens: provider.costPerMillionInputTokens,
      costPerMillionOutputTokens: provider.costPerMillionOutputTokens,
    })
    fields.secret.value = ''
    modal.close()
    await refresh()
  })
  const fields = form.elements
  fields.url.oninput = () => {
    const same = fields.url.value.trim() === provider.baseUrl
    form.querySelector('[data-changed]').hidden = same
    const keep = form.querySelector('[data-keep]')
    if (keep) keep.hidden = !same
    if (fields.clear) fields.clear.checked = false
    fields.secret.value = ''
    fields.secret.disabled = false
  }
  if (fields.clear) fields.clear.onchange = () => {
    fields.secret.value = ''
    fields.secret.disabled = fields.clear.checked
  }
}
