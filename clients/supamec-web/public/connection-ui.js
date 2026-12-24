import { t } from './i18n.js'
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
  const { esc, item, group, badge, icon } = ctx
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
      `<div class="panel-card" style="padding:10px 12px;margin-top:6px">${mirrorInputs()}<div class="text-xs muted">${esc(t('onboard_sub_priority_note'))}</div></div>` +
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
    const tokens = (Number(totals.input) || 0) + (Number(totals.output) || 0)
    const cost = Number(totals.costUsd ?? 0).toFixed(4)
    return group(t('onboard_usage_meter')) + item({
      title: t('onboard_usage_meter'),
      badge: badge('badge-green', t('onboard_live_badge')),
      desc: esc(t('onboard_usage_summary', { tokens, cost, used: usedEvents, limit: limitLabel })),
      meta: esc(t('onboard_sub_priority_note')),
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
      const edit = () => wizard(ctx, data, open, refresh, { provider })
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
    const locals = services.map(server => item({
      title: esc(server.name), desc: esc(server.baseUrl),
      actions: button(t('settings_add_provider'), () => wizard(ctx, data, open, refresh, { server })),
    }))
    return quickConnectCardHtml() + usageMeterHtml() + readingSection(ctx, data.usage, action, open) + group(t('connect_roles')) + roles.join('') +
      group(t('settings_providers')) + (rows.join('') || note(t('settings_empty_providers'))) +
      `<button class="sx-add" data-provider-add ${action(() => wizard(ctx, data, open, refresh))}>${icon('plus', 14)} ${t('settings_add_provider')}</button>` +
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
    }
    presetSel.onchange = syncPreset
    syncPreset()

    form.onsubmit = ev => {
      ev.preventDefault()
      const statusEl = form.querySelector('[data-quick-status]')
      const submitBtn = form.querySelector('button[type="submit"]')
      const secret = form.elements.secret.value.trim()
      form.elements.secret.value = ''
      if (!secret || submitBtn.disabled) return
      const preset = (data.presets ?? []).find(p => p.id === presetSel.value)
      const isCustom = !customWrap.hidden
      const ep = isCustom
        ? { baseUrl: form.elements.baseUrl.value.trim(), wireApi: form.elements.wireApi.value }
        : (preset?.endpoints?.[0] ?? { baseUrl: '', wireApi: 'chat' })
      const snapName = preset?.name ?? (new URL(ep.baseUrl).hostname || 'Custom')
      const snapBaseUrl = ep.baseUrl
      const snapWireApi = ep.wireApi
      const model = form.elements.model.value.trim()

      void ctx.run(async () => {
        submitBtn.disabled = true
        statusEl.textContent = t('onboard_connecting')
        try {
          await saveNetworkSettingsIfEdited()
          const piProg = (data.programs ?? []).find(p => p.id === 'pi')
          if (piProg && ['not_installed', 'too_old', 'adapter_missing'].includes(piProg.state)) {
            await installProgramWithProgress('pi', 'Pi', submitBtn)
          }
          const connected = await ctx.apiPost(path + '/connect', {
            name: snapName,
            baseUrl: snapBaseUrl,
            wireApi: snapWireApi,
            secret,
            ...(model ? { model } : {}),
          })
          const connectedProviderId = connected?.provider?.id ?? connected?.id ?? connected?.selected?.id ?? null
          let freshState = await ctx.apiGet(path)
          const chosenTarget = connected?.selected ?? (connectedProviderId
            ? { kind: 'provider', id: connectedProviderId, model: model || connected?.provider?.defaultModel || '' }
            : freshState?.thinking)
          if (chosenTarget && !freshState?.reading) {
            await useSource(ctx, 'reading', chosenTarget, true).catch(() => null)
            freshState = await ctx.apiGet(path)
          }
          const expectedId = connectedProviderId ?? chosenTarget?.id ?? null
          const thinkingBoundToNew = Boolean(freshState?.thinking && (!expectedId || freshState.thinking.id === expectedId))
          const readingBoundToNew = Boolean(freshState?.reading && (!expectedId || freshState.reading.id === expectedId))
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
    const inputs = [...form.querySelectorAll('button,input,select')].filter(el => !el.disabled)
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
const btn = (key, value, primary = false) => `<button class="${primary ? 'btn-ink' : 'btn-pill'}" value="${value}"${value === 'back' ? ' formnovalidate' : ''}>${t(key)}</button>`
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

function wizard(ctx, data, open, refresh, { provider, server } = {}) {
  const { esc } = ctx
  const modal = open(t(provider ? 'settings_manage' : 'settings_add_provider'), '')
  const form = modal.querySelector('form')
  let stage = 1
  let preset = ''
  let name = provider?.name ?? server?.name ?? ''
  let baseUrl = provider?.baseUrl ?? server?.baseUrl ?? ''
  let wire = provider?.wireApi ?? server?.wireApi ?? ''
  let native = provider?.decision ?? ''
  let secret
  let clearSecret = false
  let discovered = provider?.models ?? []
  let model = provider?.defaultModel ?? ''
  let fallback = provider?.quotaFallback ?? ''
  const others = data.providers.filter(p => p.id !== provider?.id)
  let saved
  const details = () => provider && { id: provider.id, revision: provider.revision }
  modal.addEventListener('close', () => { secret = undefined }, { once: true })

  function render() {
    modal.querySelector('.modal-title').textContent = t('connect_step' + stage)
    form.dataset.connectionStep = stage
    let html
    if (stage === 1) {
      html = field(t('connect_preset'), `<select class="inline-input" name="preset">${option('', t('connect_custom'), preset)}${data.presets.map(p => option(p.id, esc(p.name), preset)).join('')}</select>`) +
        '<div class="stack-sm" data-endpoints></div>' +
        field(t('connect_endpoint'), `<input class="inline-input" type="url" name="url" value="${esc(baseUrl)}" placeholder="https://…" required maxlength="2048">`) +
        (provider ? note(t('connect_url_changed')) : '')
    } else if (stage === 2) {
      const keep = provider?.keyStored && baseUrl === provider.baseUrl
      const protoLabels = [t('connect_proto_chat'), t('connect_proto_responses'), t('connect_proto_anthropic')]
      html = note(esc(baseUrl)) +
        field(t('connect_named'), `<input class="inline-input" name="title" value="${esc(name)}" required maxlength="80">`) +
        field(t('connect_protocol'), `<select class="inline-input" name="wire">${['chat', 'responses', 'anthropic'].map((id, i) => option(id, protoLabels[i], wire)).join('')}</select>`) +
        field(t('connect_decision'), `<select class="inline-input" name="native">${option('',t('connect_auto'),native)}${option('chat',t('connect_chat'),native)}${option('openai',t('connect_native'),native)}${option('systemone','System One',native)}</select>`) +
        field(t('connect_key'), '<input class="inline-input" type="password" name="secret" autocomplete="new-password" maxlength="4096" spellcheck="false">') +
        note(t('connect_secret_note')) + (keep ? note(t('connect_secret_keep')) + check('clear', t('settings_remove_key'), clearSecret) : '') +
        note(t('connect_no_fee'))
    } else {
      const use = purpose => provider
        ? baseUrl === provider.baseUrl && data[purpose]?.id === provider.id
        : !data[purpose]
      html = note(esc(name + ' · ' + baseUrl)) +
        field(t('setup_model'), `<input class="inline-input" name="model" required maxlength="240" value="${esc(model)}" list="connection-models" autocomplete="off">
          <datalist id="connection-models">${discovered.map(id => `<option value="${esc(id)}"></option>`).join('')}</datalist>`) +
        (!discovered.length ? note(t('connect_no_models')) : '') +
        check('thinking', t('connect_use_thinking'), use('thinking')) +
        check('reading', t('connect_use_reading'), use('reading')) +
        `<div data-reading-note>${note(t('connect_trust'))}</div>` +
        (others.length ? field(t('connect_quota_fallback'), `<select class="inline-input" name="fallback">${option('', t('connect_quota_none'), fallback)}${others.map(p => option(p.id, esc(p.name), fallback)).join('')}</select>`) : '')
    }
    form.innerHTML = html + errorText + `<div class="modal-foot">${stage > 1 ? btn('connect_back', 'back') : ''}
      ${stage === 2 ? btn('connect_manual', 'manual') : ''}
      ${stage === 3 ? btn('settings_save', 'save', true) : btn(stage === 1 ? 'connect_next' : 'connect_models', 'next', true)}</div>`
    const fields = form.elements
    if (stage === 1) {
      const update = change => {
        preset = fields.preset.value
        const selected = data.presets.find(p => p.id === preset)
        const endpoints = selected?.endpoints ?? []
        const slot = form.querySelector('[data-endpoints]')
        slot.innerHTML = endpoints.length < 2 ? '' : field(t('connect_protocol'),
          `<select class="inline-input" name="endpoint">${endpoints.map((e, i) => option(i, esc(e.wireApi + ' · ' + e.baseUrl), !change && e.wireApi === wire && e.baseUrl === baseUrl ? i : -1)).join('')}</select>`)
        function choose() {
          const entry = endpoints[fields.endpoint?.value ?? 0]
          fields.url.value = entry?.baseUrl ?? ''
          name = selected?.name ?? ''
          wire = entry?.wireApi ?? ''
          native = ''
        }
        if (fields.endpoint) fields.endpoint.onchange = choose
        if (change) choose()
      }
      fields.preset.onchange = () => update(true)
      fields.url.oninput = () => { if (!preset) wire = '' }
      update(false)
    }
    if (stage === 3) {
      const toggle = () => { form.querySelector('[data-reading-note]').hidden = !fields.reading.checked }
      fields.reading.onchange = toggle
      toggle()
    }
  }

  bindSubmit(modal, async (command, fields) => {
    if (command === 'back') {
      secret = undefined
      if (stage === 3) { model = fields.model.value.trim(); fallback = fields.fallback?.value ?? fallback }
      if (stage === 2) { name = fields.title.value.trim(); fields.secret.value = '' }
      stage--
    } else if (stage === 1) {
      const url = fields.url.value.trim()
      const result = await ctx.apiPost(path + '/inspect', { baseUrl: url, inferOnly: true })
      if (baseUrl !== result.baseUrl) { model = ''; discovered = []; native = '' }
      baseUrl = result.baseUrl
      name ||= new URL(baseUrl).hostname
      wire ||= result.wireApi
      native ||= result.decision ?? ''
      stage = 2
    } else if (stage === 2) {
      name = fields.title.value.trim()
      wire = fields.wire.value
      native = fields.native.value
      clearSecret = !!fields.clear?.checked
      secret = clearSecret ? undefined : fields.secret.value.trim() || undefined
      fields.secret.value = ''
      if (command !== 'manual') {
        const result = await ctx.apiPost(path + '/inspect', {
          baseUrl, wireApi: wire, secret, ...(!clearSecret && details()),
        })
        discovered = result.models
        native ||= result.decision ?? ''
        if (!model || !discovered.includes(model)) model = discovered[0] ?? ''
      }
      stage = 3
    } else {
      model = fields.model.value.trim()
      fallback = fields.fallback?.value ?? fallback
      const body = {
        name, baseUrl, wireApi: wire, secret, decision: native === 'chat' ? undefined : native || undefined,
        defaultModel: model, models: [...new Set([model, ...discovered, ...(baseUrl === provider?.baseUrl ? provider.models : [])])],
        costPerMillionInputTokens: provider?.costPerMillionInputTokens, costPerMillionOutputTokens: provider?.costPerMillionOutputTokens,
        quotaFallback: fallback || undefined,
      }
      if (!saved) saved = provider
        ? await ctx.apiWrite('PUT', path + '/' + encodeURIComponent(provider.id), { ...body, revision: provider.revision, clearSecret })
        : await ctx.apiPost(path, body)
      secret = undefined
      const target = { kind: 'provider', id: saved.id, model }
      for (const purpose of ['thinking', 'reading']) {
        const existing = data[purpose]
        const unchanged = existing?.id === saved.id && provider?.baseUrl === baseUrl
        if (fields[purpose].checked) {
          if (!unchanged || (existing.model === provider.defaultModel && existing.model !== model)) await useSource(ctx, purpose, target)
        } else if (unchanged) await useSource(ctx, purpose, null)
      }
      modal.close()
      await refresh()
      return
    }
    render()
  })
  render()
}
