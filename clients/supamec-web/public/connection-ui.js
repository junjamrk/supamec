import { t } from './i18n.js'
import { readReading, readingSection } from './reading-ui.js'

const path = '/core/models/connections'
const programPath = '/core/runtimes/programs'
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
  }[error?.body?.code]
  return t(key ?? 'connect_failed')
}

export async function readConnections(ctx, tab) {
  const { programs } = await ctx.apiPost(programPath)
  if (tab === 'assistants') return { programs }
  const [state, { presets }, { services }, usage] = await Promise.all([
    ctx.apiGet(path), ctx.apiGet(path + '/catalog'), ctx.apiPost(path + '/local'), readReading(ctx),
  ])
  return { programs, ...state, presets, services, usage: { ...usage, programs } }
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

  function programs() {
    const heading = group(t('connect_programs'))
    if (!data) return heading + status()
    const installed = data.programs.filter(p => p.state !== 'not_installed' || (p.edited && p.specId))
    const rows = installed.map(p => {
      const actions = []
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
      return item({
        title: esc(p.label),
        badge: badge(p.state === 'ready' ? 'badge-green' : 'badge-warn', t('connect_' + p.state)),
        desc: [p.version, p.canRead && t('connect_can_read'), unavailable && t('connect_unavailable')].filter(Boolean).map(esc).join(' · '),
        meta: p.action ? `<code>${esc(p.action.command)}</code>` : '', actions: actions.join(''),
      })
    })
    return heading + (rows.join('') || note(t('connect_none'))) + `<div class="row-wrap">${rescan()}</div>`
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
    return readingSection(ctx, data.usage, action, open) + group(t('connect_roles')) + roles.join('') +
      group(t('settings_providers')) + (rows.join('') || note(t('settings_empty_providers'))) +
      `<button class="sx-add" data-provider-add ${action(() => wizard(ctx, data, open, refresh))}>${icon('plus', 14)} ${t('settings_add_provider')}</button>` +
      group(t('connect_servers')) + (locals.join('') || note(t('connect_servers_empty'))) + `<div class="row-wrap">${rescan()}</div>`
  }
  return { programs, providers }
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
    ...data.programs.filter(p => reading ? p.canRead : ['ready', 'unknown'].includes(p.state))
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
      html = note(esc(baseUrl)) +
        field(t('connect_named'), `<input class="inline-input" name="title" value="${esc(name)}" required maxlength="80">`) +
        field(t('connect_protocol'), `<select class="inline-input" name="wire">${['chat', 'responses', 'anthropic'].map((id, i) => option(id, ['Chat Completions', 'Responses', 'Anthropic Messages'][i], wire)).join('')}</select>`) +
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
        `<div data-reading-note>${note(t('connect_trust'))}</div>`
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
      if (stage === 3) model = fields.model.value.trim()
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
      const body = {
        name, baseUrl, wireApi: wire, secret, decision: native === 'chat' ? undefined : native || undefined,
        defaultModel: model, models: [...new Set([model, ...discovered, ...(baseUrl === provider?.baseUrl ? provider.models : [])])],
        costPerMillionInputTokens: provider?.costPerMillionInputTokens, costPerMillionOutputTokens: provider?.costPerMillionOutputTokens,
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
