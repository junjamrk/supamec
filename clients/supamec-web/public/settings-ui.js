import { connectionSections } from './connection-ui.js'
import { catalogCopy, t } from './i18n.js'
import { chiefSetupId, whenRevealed } from './session-view.js'
import { computerRow, loadComputerSummary } from './computer-ui.js'
import { sourceSections } from './source-ui.js'
import { bindUnifiedStoreControls, renderUnifiedStoreHtml } from './app-store-ui.js'
import { outboundSettingsRowsHtml } from './outbound-mode-ui.js'
import { renderWeeklyDecisionLogHtml } from './decision-log-ui.js'

const ACTIONS = ['local_work', 'draft', 'reply_1to1', 'group_post', 'pr_comment_push', 'calendar_change', 'computer_use']
const AUDIENCES = ['self', 'known_1to1', 'group', 'external']
const LEVELS = ['observe', 'draft', 'ask', 'auto_undo', 'silent_auto']
/** Built-in packs' action ids that have a translated label; other packs label theirs in `uiLabels['action.<id>']`. */
const VERBS = new Set(['reply', 'review'])

// The table holds Core's own actions; each action a pack declares (`scenario.<pack>.<action>`) is listed under it.
function policyMatrix(cells) {
  const keys = ACTIONS.filter(action => cells?.some(cell => cell.action === action))
  if (!keys.length) return { actions: [], audiences: [], levels: [] }
  const rows = keys.map(action => AUDIENCES.map(audience =>
    cells.find(cell => cell.action === action && cell.audience === audience)))
  const levels = key => rows.map(row => row.map(cell => {
    const index = LEVELS.indexOf(cell?.[key])
    return index < 0 ? null : index
  }))
  return {
    keys,
    actions: keys.map(action => t(`settings_action_${action}`)),
    audiences: AUDIENCES.map(audience => t(`settings_audience_${audience}`)),
    levels: levels('level'),
    configured: levels('configured'),
  }
}

/** One entry per pack action, with the level all its cells share while none was changed by the owner. */
function packActionCells(cells = []) {
  const actions = Map.groupBy(cells.filter(cell => cell.action.startsWith('scenario.')), cell => cell.action)
  return [...actions].map(([action, group]) => {
    const levels = new Set(group.map(cell => cell.configured))
    const level = levels.size === 1 && group.every(cell => cell.source === 'factory') ? LEVELS.indexOf(group[0].configured) : -1
    return { action, level: level < 0 ? null : level }
  })
}

function providerRows({ providers = [], roles }, specs, chiefId) {
  const catalog = providers.map(p => ({
    id: p.id, name: p.name,
    enabled: p.enabled,
    firstParty: p.firstParty,
    ids: [...new Set([p.defaultModel, ...(p.models ?? [])].filter(Boolean))],
  }))
  const usage = new Map(catalog.map(p => [p.id, []]))
  const users = [...specs.map(spec => ({ ...spec, chief: spec.specId === chiefId })), { chief: true, model: roles?.chief?.model }]
  for (const { chief, name, model } of users) {
    if (!model) continue
    const split = model.indexOf(':')
    const matches = split > 0
      ? catalog.filter(p => p.id.toLowerCase() === model.slice(0, split).toLowerCase())
      : catalog.filter(p => p.ids.some(id => id.toLowerCase() === model.toLowerCase()))
    if (matches.length === 1) {
      usage.get(matches[0].id).push(chief ? t('settings_chief_model') : t('settings_model_user', { name, model: model.slice(split + 1) }))
    }
  }
  return catalog.map(({ id, name, enabled, firstParty, ids }) => ({
    id, name: name || id, enabled, modelIds: ids,
    models: ids.join(' · ') || t('settings_no_model_ids'),
    used: usage.get(id).join(t('settings_usage_sep')) || (firstParty ? t('settings_private_only') : ''),
  }))
}

export function settingsData({ packs = {}, providers = {}, policy = {}, mcp = {}, specs = {}, chiefId } = {}) {
  const catalog = new Map([...(packs.available ?? []), ...(packs.items ?? [])].map(pack => [pack.id, pack]))
  const listed = [...catalog.values()].filter(pack => pack.enabled || pack.id !== 'voice').map(pack => ({
    id: pack.id, name: pack.displayName || pack.id, on: pack.enabled, labels: pack.uiLabels ?? {},
    desc: pack.description ?? '', by: pack.version ? 'v' + pack.version : '', trust: pack.trust ?? 'trusted-worker',
  }))
  const assistants = specs?.specs ?? []
  return {
    packs: listed, models: providerRows(providers, assistants, chiefId),
    settings: {
      summary: { packs: listed.filter(pack => pack.on).length, assistants: assistants.length },
      matrix: policyMatrix(policy.cells),
      hardRule: { title: t('settings_rule_title'), meta: t('settings_rule_meta') },
      packActions: packActionCells(policy.cells),
      mcpServers: mcp.servers?.length ?? null,
    },
  }
}

const TRUST = {
  'trusted-worker': ['badge-purple', 'settings_trust_worker'],
  'sandboxed-ui': ['badge-warn', 'settings_trust_ui'],
  declarative: ['badge-neutral', 'package_trust_declarative'],
  data: ['badge-neutral', 'settings_trust_data'],
}
const GRANTS = { install: 'settings_install', update: 'package_update', enable: 'package_enable', disable: 'package_disable', uninstall: 'package_uninstall' }

function grantChoices(app) {
  if (!app.installed) return ['install']
  const actions = app.updateAvailable ? ['update'] : []
  if (app.enabled) actions.push('disable')
  else if (!app.updateAvailable) actions.push('enable')
  return [...actions, 'uninstall']
}

function reviewGrant(ctx, app, command) {
  const { esc, text } = ctx
  const label = t(GRANTS[command])
  const permissions = app.permissions.map(permission => `<li><code>${esc(permission)}</code></li>`).join('')
  const tasks = (app.agents ?? []).map(agent => ctx.item({ title: text(agent.name), desc: text(agent.task) })).join('')
  const granting = command !== 'uninstall' && command !== 'disable'
  dialog(ctx, `${label} · ${text(catalogCopy(app.name))}`, `
    <strong>${esc(app.id)} · v${esc(granting ? app.version : app.installedVersion ?? app.version)} · ${text(app.author)}</strong>
    <div>${t('package_' + command + '_note')}</div>
    ${granting ? `
      ${ctx.group(t('package_permissions'))}
      ${permissions ? `<ul class="sx-grant-list">${permissions}</ul>` : t('package_no_permissions')}
      ${tasks}
      ${app.publisher ? `<div class="text-xs muted">${t('package_publisher')} · ${esc(app.publisher)}</div>` : ''}
      <div class="text-xs muted">${t('package_digest')} · <code>${esc(app.digest)}</code></div>` : ''}
    <div class="modal-foot"><button class="${command === 'uninstall' ? 'btn-danger' : 'btn-ink'}" value="${command}">${label}</button></div>`,
  async selected => {
    if (selected !== command || ctx.ui.data.connection.mode !== 'local') return false
    try {
      await ctx.apiPost('/core/apps/' + encodeURIComponent(app.id) + '/' + command, { digest: app.digest })
    } catch (error) {
      throw Error(t(error.status === 409 ? 'package_catalog_changed' : 'package_grant_failed'))
    } finally {
      ctx.reloadCatalog()
    }
  })
}

export function settingsPage(ctx, catalog, sourceRequest, resource, extra = {}) {
  const { ws = {}, esc, text, icon, pill, item, group, badge, frame, assistantName } = ctx
  const { packs = [], sources = [], models = [], setups = {}, settings = {} } = ws
  const { summary = {}, matrix, hardRule, packActions = [], mcpServers } = settings
  const remote = ctx.ui?.data?.connection?.mode === 'remote'
  const ids = Object.keys(setups)
  const handlers = []
  const action = fn => `data-sx-settings-action="${handlers.push(fn) - 1}"`
  const button = (label, fn) => remote ? '' : `<button class="btn-link" ${action(fn)}>${label}</button>`
  const add = (label, attrs) => remote ? '' : `<button class="sx-add" ${attrs}>${icon('plus', 14)} ${label}</button>`
  const directory = sourceRequest && ctx.ui?.data?.connection?.mode === 'local'
    ? sourceSections(ctx, sourceRequest, action, settingsModal) : null
  const connections = resource && !remote && connectionSections(ctx, resource, action, settingsModal)
  const accounts = directory?.accounts ?? settings.accounts ?? []
  const empty = key => `<div class="text-xs muted">${t(key)}</div>`
  const apps = catalog?.value ?? []
  const trust = key => Object.hasOwn(TRUST, key) ? badge(TRUST[key][0], t(TRUST[key][1])) : ''

  function appRow(app) {
    const session = ws.sessions?.find(s => s.kind === 'app' && s.packId === app.id)
    const version = app.updateAvailable && app.installedVersion ? `v${esc(app.installedVersion)} → v${esc(app.version)}` : 'v' + esc(app.version)
    const status = !app.installed ? '' : app.restartRequired ? badge('badge-warn', t('package_restart')) :
      app.enabled ? badge('badge-green', t('settings_installed')) : badge('badge-neutral', t('settings_disabled'))
    const open = app.enabled && session ? `<button class="btn-link" data-sx-session="${esc(session.id)}">${t('settings_open_session')}</button>` : ''
    const controls = remote ? '' : grantChoices(app).map(command =>
      `<button class="${command === 'install' || command === 'update' ? 'btn-pill' : 'btn-link'}" ${action(() => reviewGrant(ctx, app, command))}>${t(GRANTS[command])}</button>`).join('')
    return item({
      title: text(catalogCopy(app.name)), badge: trust(app.trust), desc: text(catalogCopy(app.description)),
      meta: [text(app.author), version, status].filter(Boolean).join(' · '),
      actions: open + controls,
    })
  }

  function market() {
    const sourceDirectoryHtml = directory?.market() ?? (group(t('settings_sources'), t('package_sources_note')) +
      (sources.map(source => item({
        title: text(source.name), badge: source.risk ? badge('badge-warn', text(source.risk)) : '',
        desc: text(source.can), meta: source.note ? text(source.note) : '',
        actions: source.on ? badge('badge-green', t('settings_connected')) : badge('badge-neutral', t('settings_disconnected')),
      })).join('') || empty(remote ? 'settings_owner_only' : 'settings_empty_sources')))
    if (!remote && catalog?.value) {
      return renderUnifiedStoreHtml(ctx, {
        apps,
        builtInPacks: packs.filter(pack => !apps.some(app => app.id === pack.id)),
        sourceDirectoryHtml,
        action,
        openModal: settingsModal,
      })
    }
    const notice = !catalog ? empty('settings_owner_only') : catalog.loading ? empty('package_catalog_loading') :
      catalog.error ? `<div role="alert">${t('package_catalog_failed')} ${button(t('tree_retry'), ctx.reloadCatalog)}</div>` : ''
    const builtIn = packs.filter(pack => !apps.some(app => app.id === pack.id)).map(pack => item({
      title: text(pack.name), badge: trust(pack.trust),
      desc: text(pack.desc), meta: text(pack.by),
      actions: pack.on ? badge('badge-green', t('settings_installed'))
        : remote ? badge('badge-neutral', t('settings_disabled'))
        : `<button class="btn-pill" ${action(() => enablePack(ctx, pack))}>${t('settings_install')}</button>`,
    })).join('')
    return group(t('settings_packs'), t('settings_packs_note')) +
      (builtIn + apps.map(appRow).join('') + notice || empty('settings_empty_packs')) +
      sourceDirectoryHtml
  }

  function connected() {
    if (directory) return directory.connected()
    return group(t('settings_accounts'), t('settings_accounts_note')) +
      (accounts.map(source => item({
        title: text(source.name), badge: badge('badge-green', t('settings_connected')),
        desc: text(source.who), meta: text(source.made),
      })).join('') || empty(remote ? 'settings_owner_only' : 'settings_empty_accounts')) +
      `<button class="btn-link" data-sx-settings-tab="market">${t('settings_market')}</button>`
  }

  function assistants() {
    const chiefId = chiefSetupId(ws)
    const runtimes = ctx.ui?.data?.runtime?.runtimes ?? []
    const hidden = new Set(runtimes.filter(rt => rt.hidden).map(rt => rt.id))
    // The Dock is the roster (07 §16.7): the chief, then the assistants in Dock order.
    const place = id => id === chiefId ? -1 : runtimes.find(rt => rt.id === id || rt.cli === id || rt.preset === id)?.order ?? Infinity
    const roster = ids.toSorted((a, b) => (place(a) - place(b)) || 0)
    return (connections ? connections.programs() : '') + group(t('settings_your_assistants'), t('settings_assistants_note')) +
      (roster.map(id => {
        const setup = setups[id]
        const restore = hidden.has(id)
          ? `<button class="btn-link" data-sx-dock-show="${esc(id)}">${t('settings_show_in_dock')}</button>` : ''
        return item({
          title: esc(assistantName(id)), badge: id === chiefId ? badge('badge-purple', t('settings_chief')) : '',
          desc: [text(setup.program), text(setup.model)].filter(Boolean).join(' · '), meta: text(setup.brief),
          actions: restore + `<button class="btn-pill" data-sx-setup="${esc(id)}">${t('settings_setup')}</button>`,
        })
      }).join('') || empty('settings_empty_assistants')) +
      add(t('settings_new_assistant'), action(() => ctx.newAssistant()))
  }

  function providers() {
    if (connections) return connections.providers()
    return group(t('settings_providers')) +
      (models.map(provider => item({
        title: text(provider.name), desc: text(provider.models), meta: text(provider.used),
      })).join('') || empty(remote ? 'settings_owner_only' : 'settings_empty_providers'))
  }

  function eager() {
    const row = (label, i) => `<tr><th>${text(label)}</th>${matrix.audiences.map((_, j) => {
      const lv = matrix.levels[i]?.[j]
      if (!Number.isInteger(lv) || !LEVELS[lv]) return '<td>—</td>'
      if (remote) return `<td>${esc(ctx.levelLabel(lv))}</td>`
      return `<td><button class="sx-cell lv${lv}" ${action(() => editCell(ctx, matrix, i, j))}>${esc(ctx.levelLabel(lv))}</button></td>`
    }).join('')}</tr>`
    const table = matrix?.actions?.length && matrix.audiences?.length
      ? `<div class="sx-item sx-matrix-wrap"><table class="sx-matrix">
          <thead><tr><th></th>${matrix.audiences.map(a => `<th>${text(a)}</th>`).join('')}</tr></thead>
          <tbody>${matrix.actions.map(row).join('')}</tbody>
        </table></div>`
      : empty('settings_empty_matrix')
    const outboundRows = !remote
      ? (extra.outboundState
          ? outboundSettingsRowsHtml(ctx, extra.outboundState, action, settingsModal)
          : extra.outboundError
            ? `<div role="alert" class="panel-warn">${esc(extra.outboundError?.message || t('session_unavailable'))}</div>`
            : '')
      : ''
    const decisionRows = !remote
      ? (extra.weeklyReport
          ? renderWeeklyDecisionLogHtml(ctx, extra.weeklyReport)
          : extra.weeklyError
            ? `<div role="alert" class="panel-warn">${esc(extra.weeklyError?.message || t('auto_results_failed'))}</div>`
            : '')
      : ''
    return `<div class="mec-fold-card sx-note"><span>${t('settings_eager_note')}</span>${ctx.eagerBar('global', { label: t('settings_default') })}</div>` +
      table +
      (hardRule ? item({ badge: badge('badge-warn', t('settings_rule')), title: text(hardRule.title), meta: text(hardRule.meta) }) : '') +
      packActions.map(packAction).join('') +
      computerRow(ctx, action, settingsModal) +
      outboundRows +
      decisionRows
  }

  // "「下模拟单」 · 模拟交易": the action's label from its pack, and the pack's session where its own bar lives.
  function packAction({ action, level }) {
    const owners = [...packs, ...apps.map(app => ({ id: app.id, name: catalogCopy(app.name), labels: {} }))]
    const owner = owners.filter(pack => action.startsWith(`scenario.${pack.id}.`)).sort((a, b) => b.id.length - a.id.length)[0]
    const id = action.slice(`scenario.${owner ? owner.id + '.' : ''}`.length)
    const label = owner?.labels?.['action.' + id] ?? (VERBS.has(id) ? t('settings_pack_action_' + id) : id)
    const session = owner && ws.sessions?.find(s => s.packId === owner.id)
    return item({
      title: t('settings_pack_actions'),
      desc: esc(owner ? t('settings_pack_action', { action: label, pack: owner.name }) : id.split('.').join(' · ')),
      meta: level == null ? t('settings_pack_action_each') : esc(t('settings_pack_action_note', { level: ctx.levelLabel(level) })),
      actions: session ? `<button class="btn-link" data-sx-session="${esc(session.id)}">${t('settings_open_session')}</button>` : '',
    })
  }

  function more() {
    const tools = mcpServers == null ? t('settings_unknown_mcp')
      : mcpServers === 1 ? t('settings_one_server') : t('settings_tools_note', { n: esc(mcpServers) })
    const open = t('settings_open')
    return item({ title: t('settings_tools'), desc: tools, actions: button(open, () => manageTools(ctx)) }) +
      item({ title: t('settings_vault'), desc: t('settings_vault_note'), actions: button(open, () => manageVault(ctx, accounts)) }) +
      item({ title: t('settings_remote'), desc: t('settings_remote_note'), actions: button(open, () => manageRemote(ctx)) }) +
      item({ title: t('settings_appearance'), desc: t('settings_appearance_note'), actions: `<button class="btn-link" data-sx-real-settings>${open}</button>` }) +
      item({ title: t('settings_mute'), desc: t('settings_mute_note'), actions: `<button class="btn-link" data-sx-canvas>${t('settings_go_there')}</button>` })
  }

  const tabs = { market, sources: connected, assistants, models: providers, eager, more }
  const active = Object.hasOwn(tabs, ctx.state.settingsTab) ? ctx.state.settingsTab : 'market'
  const count = (name, n) => pill(t(`settings_count_${name}${n === 1 ? '' : 's'}`, { n: `<strong>${esc(n)}</strong>` }))
  const installed = new Set([...packs.filter(p => p.on), ...apps.filter(app => app.installed)].map(p => p.id))
  const counts = count('pack', installed.size) +
    (sourceRequest && (!sourceRequest.value || sourceRequest.error) ? '' : count('source', summary.connectedSources ?? accounts.length)) +
    count('assistant', ws.setups ? ids.length : summary.assistants ?? 0)
  const tabsHtml = Object.keys(tabs).map(id =>
    `<button data-sx-settings-tab="${id}" class="${active === id ? 'active' : ''}">${t(`settings_${id}`)}</button>`).join('')
  return {
    header: `
      <div class="row">
        <span class="sx-glyph" data-sx-settings-icon>${icon('gear', 22)}</span>
        <div>
          <div class="row"><h1 class="stage-title">${t('settings_title')}</h1></div>
          <div class="text-xs muted">${t('settings_subtitle')}</div>
        </div>
      </div>
      <div class="row-wrap sx-head-right"><div class="pill-switch">${tabsHtml}</div></div>`,
    body: frame(`<div class="row-wrap">${counts}</div>`, tabs[active](), '', null),
    bind(root) {
      if (active === 'eager') loadComputerSummary(ctx)
      if (active === 'market') bindUnifiedStoreControls(root, ctx)
      if (active === 'assistants' || active === 'models') connections?.bind?.(root)
      root.querySelectorAll('[data-sx-dock-show]').forEach(el => {
        el.addEventListener('click', () => ctx.run(async () => {
          await ctx.apiPost('/desk/runtimes/' + encodeURIComponent(el.dataset.sxDockShow) + '/toggle', { hidden: false })
          await ctx.refresh()
        }))
      })
      root.querySelectorAll('[data-sx-settings-action]').forEach(el => {
        el.addEventListener('click', () => {
          if (ctx.ui?.data?.connection?.mode === 'remote') return ctx.openInfo(t('settings_title'), t('settings_owner_only'))
          ctx.run(async () => handlers[el.dataset.sxSettingsAction]())
        })
      })
    },
  }
}

export function settingsModal(title, body) {
  const modal = document.createElement('dialog')
  modal.className = 'modal-card wide sx-settings-dialog'
  modal.setAttribute('aria-labelledby', 'sx-settings-heading')
  modal.innerHTML = `
    <div class="modal-head">
      <h2 class="modal-title" id="sx-settings-heading">${title}</h2>
      <button type="button" class="btn-pill" data-close>${t('settings_close')}</button>
    </div>
    <form class="stack-md" method="dialog" autocomplete="off">${body}</form>`
  modal.addEventListener('close', () => modal.remove(), { once: true })
  modal.addEventListener('keydown', event => event.stopPropagation())
  modal.querySelector('[data-close]').addEventListener('click', () => modal.close())
  document.body.append(modal)
  whenRevealed(() => modal.showModal())
  return modal
}

function dialog(ctx, title, body, submit, reopen) {
  const modal = settingsModal(title, body)
  const form = modal.querySelector('form')
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (form.ariaBusy === 'true') return
    const command = event.submitter?.value
    form.ariaBusy = 'true'
    const buttons = form.querySelectorAll('button')
    buttons.forEach(el => { el.disabled = true })
    ctx.run(async () => {
      try {
        if (await submit(command, form.elements) === false) return
        const stillOpen = modal.open
        modal.close()
        await ctx.refresh()
        if (stillOpen && reopen) await reopen(ctx)
      } catch (error) {
        modal.close()
        throw error
      } finally {
        form.ariaBusy = 'false'
        buttons.forEach(el => { el.disabled = false })
      }
    })
  })
  return modal
}

async function enablePack(ctx, pack) {
  const change = await ctx.apiPost('/core/packs/' + encodeURIComponent(pack.id) + '/enable', {})
  await ctx.refresh()
  if (change?.restartRequired) ctx.openInfo(`${t('settings_install')} · ${ctx.text(pack.name)}`, `<p>${t('package_restart')}</p>`)
}

function editCell(ctx, matrix, row, col) {
  const level = matrix.levels[row][col]
  const configured = matrix.configured?.[row]?.[col] ?? level
  const options = LEVELS.map((value, i) =>
    `<option value="${value}"${i === configured ? ' selected' : ''}>${ctx.esc(ctx.levelLabel(i))}</option>`).join('')
  const title = `${ctx.text(matrix.actions[row])} · ${ctx.text(matrix.audiences[col])}`
  const notice = configured === level ? '' : `<div class="text-xs muted">${ctx.esc(t('settings_capped', { level: ctx.levelLabel(level) }))}</div>`
  dialog(ctx, title, `
    <label class="stack-sm">${t('settings_eager')}<select class="mini-select" name="level" autofocus>${options}</select></label>
    ${notice}
    <div class="modal-foot">
      <button class="btn-ink" value="save">${t('settings_save')}</button>
      <button class="btn-pill" value="reset">${t('settings_reset')}</button>
    </div>`, (command, fields) => ctx.apiWrite('PUT', '/core/policy/autonomy', {
      action: matrix.keys[row], audience: AUDIENCES[col], level: command === 'reset' ? null : fields.level.value,
    }))
}

function providerStatus(ctx, models, provider) {
  const status = []
  if (provider.local) status.push(t('settings_local_provider'))
  if (provider.keyStored) status.push(t('settings_stored'))
  if (provider.envKey) status.push(t('settings_env_key'))
  if (!status.length) status.push(t('settings_no_stored_key'))
  const active = models.ready && models.activeProvider === provider.id
  return ctx.item({
    title: ctx.esc(provider.id), desc: status.join(' · '),
    badge: active ? ctx.badge('badge-green', t('settings_active')) : '',
    meta: active ? ctx.esc(models.model) : '',
  })
}

async function providerSetup(ctx) {
  const setup = await ctx.apiGet('/core/setup').catch(() => null)
  if (!setup?.models?.providers) throw new Error(t('settings_setup_unavailable'))
  return setup.models
}

async function manageVault(ctx, accounts) {
  const models = await providerSetup(ctx)
  const modal = dialog(ctx, t('settings_vault'), `
    ${ctx.group(t('settings_models'))}
    ${models.providers.map(p => providerStatus(ctx, models, p)).join('') || t('settings_empty_providers')}
    ${ctx.group(t('settings_accounts'))}
    ${accounts.map(a => ctx.item({ title: ctx.text(a.name), badge: ctx.badge('badge-green', t('settings_connected')) })).join('') || t('settings_empty_accounts')}
    <div class="modal-foot">
      <button class="btn-pill" value="sources">${t('settings_manage_sources')}</button>
      <button class="btn-ink" value="models">${t('settings_manage_models')}</button>
    </div>`, tab => {
    modal.close()
    ctx.state.settingsTab = tab
    ctx.go('settings')
    return false
  })
}

async function manageTools(ctx) {
  const result = await ctx.apiGet('/core/mcp/servers').catch(() => null)
  if (!result?.servers) throw new Error(t('settings_tools_unavailable'))
  const { servers } = result
  const rows = servers.map((server, index) => {
    const status = server.connected ? 'settings_connected' : server.enabled ? 'settings_disconnected' : 'settings_disabled'
    const auth = server.hasBearerToken || server.vaultSecretRef || Object.keys(server.envSecretRefs ?? {}).length
    const details = [server.transport, t('settings_tool_count', { n: server.toolCount })]
    if (auth) details.push(t('settings_credentials_set'))
    return ctx.item({
      title: ctx.esc(server.id), badge: ctx.badge(server.connected ? 'badge-green' : 'badge-neutral', t(status)),
      desc: ctx.esc(details.join(' · ')),
      actions: server.managed ? t('settings_managed') : `<button class="btn-link" value="${index}">${t('settings_remove')}</button>`,
    })
  }).join('')
  const modal = dialog(ctx, t('settings_tools'), `
    ${rows || t('settings_empty_mcp')}
    <div class="modal-foot">
      <button class="btn-pill" value="stdio">${t('settings_add_stdio')}</button>
      <button class="btn-ink" value="streamable-http">${t('settings_add_https')}</button>
    </div>`, command => {
    if (command === 'stdio' || command === 'streamable-http') {
      modal.close()
      addServer(ctx, servers, command)
      return false
    }
    const server = servers[command]
    if (server.managed || !window.confirm(t('settings_confirm_mcp', { name: server.id }))) return false
    return ctx.apiWrite('DELETE', `/core/mcp/servers/${encodeURIComponent(server.id)}`)
  }, manageTools)
}

function addServer(ctx, servers, transport) {
  const local = transport === 'stdio'
  const inputs = local ? `
    <label class="stack-sm">${t('settings_command')}<input class="inline-input" name="command" required></label>
    <label class="stack-sm">${t('settings_arguments')}<textarea class="composer-textarea" rows="3" name="args"></textarea></label>
    <span class="text-xs muted">${t('settings_stdio_note')}</span>` : `
    <label class="stack-sm">${t('settings_endpoint')}<input class="inline-input" name="url" type="url" required></label>
    <span class="text-xs muted">${t('settings_https_note')}</span>`
  dialog(ctx, t(local ? 'settings_add_stdio' : 'settings_add_https'), `
    <label class="stack-sm">${t('settings_server_id')}<input class="inline-input" name="serverId" maxlength="120" required autofocus></label>
    ${inputs}
    <div class="modal-foot"><button class="btn-ink" value="save">${t('settings_connect_server')}</button></div>`,
  async (_, fields) => {
    const id = fields.serverId.value.trim()
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id) || Object.hasOwn(Object.prototype, id)) throw new Error(t('settings_bad_server_id'))
    if (servers.some(s => s.id === id)) throw new Error(t('settings_duplicate_server'))
    const body = { id, transport, requiresApproval: true, connect: true }
    if (local) {
      body.command = fields.command.value.trim()
      body.args = fields.args.value.split(/\r?\n/).filter(Boolean)
      if (!body.command) throw new Error(t('settings_command_required'))
    } else {
      if (!URL.canParse(fields.url.value)) throw new Error(t('settings_https_note'))
      const url = new URL(fields.url.value)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(t('settings_https_note'))
      body.url = url.href
    }
    try {
      await ctx.apiPost('/core/mcp/servers', body)
    } catch {
      await ctx.refresh()
      throw new Error(t('settings_server_failed'))
    }
  }, manageTools)
}

async function manageRemote(ctx) {
  const mobile = `<a href="/mobile" class="btn-link">${t('settings_mobile')}</a>`
  const remote = await ctx.apiGet('/core/remote').catch(() => null)
  if (!remote?.devices) return ctx.openInfo(t('settings_remote'), `<p>${t('settings_remote_unavailable')}</p>${mobile}`)
  const status = !remote.enabled ? 'settings_disabled' : remote.serving ? 'settings_serving' : 'settings_not_serving'
  const devices = remote.devices.filter(device => device.revokedAt == null)
  const rows = devices.map((device, i) => ctx.item({
    title: ctx.esc(device.name),
    actions: `<button class="btn-link" value="${i}">${t('settings_revoke')}</button>`,
  })).join('')
  dialog(ctx, t('settings_remote'), `
    ${ctx.item({
      title: t('settings_access'), desc: t(status),
      actions: `<button class="btn-pill" value="toggle">${t(remote.enabled ? 'settings_disable' : 'settings_enable')}</button>`,
    })}
    ${ctx.group(t('settings_devices'))}
    ${rows || t('settings_no_devices')}
    <span class="text-xs muted">${t('settings_pair_note')}</span>
    <div class="modal-foot">${mobile}</div>`, command => {
    if (command === 'toggle') {
      if (!window.confirm(t(remote.enabled ? 'settings_confirm_disable' : 'settings_confirm_enable'))) return false
      return ctx.apiWrite('PUT', '/core/remote', { enabled: !remote.enabled })
    }
    const device = devices[command]
    if (!window.confirm(t('settings_confirm_revoke', { name: device.name }))) return false
    return ctx.apiWrite('DELETE', `/core/remote/devices/${encodeURIComponent(device.deviceId)}`)
  }, manageRemote)
}
