import { catalogCopy, isEn, t } from './i18n.js'
import {
  installedPermissions, moneyChoice, moneyDomainsHtml, packageInstaller, publisherWarningHtml, readMoneyDomains, requestedDomains,
  saveMoneyDomains, tickedDomains,
} from './app-approval.js'
import { openMcpSourceWizard } from './mcp-source-wizard.js'

/**
 * Unified App & Source Store UI (`H10`, `H12`):
 * - Browse & search Signed Registry Index (`/api/apps/registry` + `/api/apps/v2` + `/api/apps` + declarative sources).
 * - Unified Inspect -> Full Permission/Action/Agent-Quota/Digest Review -> Explicit Owner Approval for Registry, HTTPS URL, and `.supamecpkg` installs.
 * - 1-click "Share / Export Signed Package" running pre-publish security check (`lintAppForPublish`) with safe Blob download & path copy.
 * - Process health badge (`running`, `idle_stopped`, `disabled_repeated_crash`) + V2 Lifecycle (`enable`, `disable`, `uninstall`).
 */

function normalizeDigest(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c.trim()
  }
  return '0'.repeat(64)
}

export async function readStoreRegistry(apiGet) {
  const settled = await Promise.allSettled([
    apiGet('/core/apps'),
    apiGet('/core/apps/v2'),
    apiGet('/core/apps/registry'),
  ])
  for (const s of settled) {
    if (s.status === 'rejected' && s.reason?.status !== 404 && s.reason?.status !== 503) {
      throw s.reason
    }
  }
  if (settled.every(s => s.status === 'rejected')) {
    throw settled[0].reason
  }
  const appsRes = settled[0].status === 'fulfilled' ? settled[0].value : { items: [] }
  const v2Res = settled[1].status === 'fulfilled' ? settled[1].value : { items: [] }
  const regRes = settled[2].status === 'fulfilled' ? settled[2].value : { items: [] }

  const byId = new Map()
  for (const app of appsRes?.items ?? []) {
    if (app?.id) byId.set(app.id, { ...app, isV2: false })
  }
  for (const v2 of v2Res?.items ?? []) {
    const id = v2?.id ?? v2?.appId
    if (!id) continue
    const prev = byId.get(id)
    const rawPerm = v2.approvedPermissions ?? v2.manifest?.permissions ?? v2.permissions ?? prev?.permissions
    byId.set(id, {
      ...prev,
      ...v2,
      id,
      isV2: true,
      installed: true,
      enabled: v2.enabled !== false,
      name: v2.manifest?.name ?? v2.name ?? prev?.name ?? id,
      description: v2.manifest?.description ?? v2.description ?? prev?.description ?? '',
      version: v2.version ?? v2.manifest?.version ?? prev?.version ?? '1.0.0',
      author: v2.manifest?.author ?? v2.author ?? prev?.author ?? '',
      publisher: v2.publisherKeyId ?? v2.publisher ?? prev?.publisher ?? '',
      rawPermissions: rawPerm,
      permissions: Array.isArray(v2.permissions) ? v2.permissions : flattenPermissions(rawPerm),
      actions: Array.isArray(v2.manifest?.actions) ? v2.manifest.actions : (Array.isArray(v2.actions) ? v2.actions : (prev?.actions ?? [])),
      tabs: Array.isArray(v2.manifest?.tabs) ? v2.manifest.tabs : (Array.isArray(v2.tabs) ? v2.tabs : []),
      digest: normalizeDigest(v2.snapshotSha256, v2.digest, prev?.digest),
      snapshotSha256: typeof v2.snapshotSha256 === 'string' ? v2.snapshotSha256 : undefined,
      pendingPermissionRequests: Number(v2.pendingPermissionRequests ?? 0),
      disabledReason: v2.disabledReason ?? null,
      trust: prev?.trust ?? 'sandboxed-ui',
    })
  }
  const merged = [...byId.values()]
  for (const raw of regRes?.items ?? regRes?.entries ?? []) {
    const entry = raw?.entry && typeof raw.entry === 'object' ? raw.entry : raw
    const id = entry?.id
    if (!id) continue
    const entryDigest = normalizeDigest(entry.snapshotSha256, entry.digest)
    const existing = byId.get(id)
    if (existing) {
      if (existing.isV2 && ((entry.version && entry.version !== existing.version) ||
          (entry.snapshotSha256 && existing.snapshotSha256 && entry.snapshotSha256 !== existing.snapshotSha256))) {
        existing.updateAvailable = true
        existing.availableVersion = entry.version
        existing.registryUpdateEntry = {
          ...entry,
          entryId: id,
          registryId: raw?.registryId ?? entry.registryId,
          publisherKeyId: raw?.publisherKeyId ?? entry.publisherKeyId ?? existing.publisher,
          packageUrl: entry.packageUrl ?? entry.downloadUrl ?? entry.sourceUrl,
          snapshotSha256: entry.snapshotSha256 ?? entryDigest,
        }
      }
      continue
    }
    const rawPerm = entry.permissions ?? entry.manifest?.permissions
    const permSummary = Array.isArray(entry.permissionsSummary) ? entry.permissionsSummary.map(String) : []
    const flatPerm = Array.isArray(rawPerm) ? rawPerm : flattenPermissions(rawPerm)
    merged.push({
      ...entry,
      id,
      entryId: id,
      registryId: raw?.registryId ?? entry.registryId,
      registryName: raw?.registryName ?? entry.registryName,
      publisher: raw?.publisherKeyId ?? entry.publisherKeyId ?? entry.author ?? '',
      publisherKeyId: raw?.publisherKeyId ?? entry.publisherKeyId ?? '',
      packageUrl: entry.packageUrl ?? entry.downloadUrl ?? entry.sourceUrl,
      kind: entry.kind ?? 'app',
      isV2: (entry.kind ?? 'app') !== 'legacy',
      installed: false,
      enabled: false,
      active: false,
      rawPermissions: rawPerm,
      permissionsSummary: permSummary,
      monetaryRisk: entry.monetaryRisk ?? null,
      permissions: flatPerm.length ? flatPerm : permSummary,
      actions: Array.isArray(entry.actions) ? entry.actions : (Array.isArray(entry.manifest?.actions) ? entry.manifest.actions : []),
      tabs: Array.isArray(entry.tabs) ? entry.tabs : (Array.isArray(entry.manifest?.tabs) ? entry.manifest.tabs : []),
      digest: entryDigest,
      snapshotSha256: typeof entry.snapshotSha256 === 'string' ? entry.snapshotSha256 : undefined,
      trust: entry.trust ?? 'sandboxed-ui',
    })
  }
  return merged
}

export function flattenPermissions(perm) {
  if (Array.isArray(perm)) return perm.map(String)
  if (!perm || typeof perm !== 'object') return []
  const list = []
  for (const d of perm.egressDomains ?? []) list.push(`egress:${d}`)
  for (const s of perm.sourceIdsReadOnly ?? []) list.push(`source:read:${s}`)
  if (perm.agent?.enabled) {
    const quotas = []
    const maxCost = perm.agent.maxCostUsdPerDay ?? perm.agent.maxDailyCostUsd
    if (Number.isFinite(perm.agent.maxTokensPerHour)) quotas.push(`${perm.agent.maxTokensPerHour} tok/h`)
    if (Number.isFinite(maxCost)) quotas.push(`$${maxCost}/day`)
    list.push(quotas.length ? `agent:scoped (${quotas.join(', ')})` : 'agent:scoped')
  }
  if (perm.notifications) list.push('notifications:send')
  return list
}

/** `money` is the owner's choice about each requested domain (`moneyChoice`). */
export function renderInspectDetailsHtml(esc, pkg, money) {
  const flatRaw = flattenPermissions(pkg.rawPermissions ?? pkg.manifest?.permissions)
  const summaryFallback = Array.isArray(pkg.permissionsSummary) && pkg.permissionsSummary.length
    ? pkg.permissionsSummary.map(String)
    : (Array.isArray(pkg.permissions) ? pkg.permissions.map(String) : [])
  const perms = flatRaw.length ? flatRaw : summaryFallback
  const plain = (Array.isArray(pkg.permissionsPlain) ? pkg.permissionsPlain : []).map(line => isEn() ? line.en : line.zh)
  const agent = pkg.rawPermissions?.agent ?? pkg.manifest?.permissions?.agent
  const maxCost = agent?.maxCostUsdPerDay ?? agent?.maxDailyCostUsd
  const actions = Array.isArray(pkg.actions) ? pkg.actions : (Array.isArray(pkg.manifest?.actions) ? pkg.manifest.actions : [])
  const digest = normalizeDigest(pkg.snapshotSha256, pkg.digest)
  const publisher = pkg.publisherKeyId ?? pkg.publisher ?? pkg.author ?? ''
  const monetaryRisk = pkg.monetaryRisk && pkg.monetaryRisk !== 'none' ? String(pkg.monetaryRisk) : ''

  const actionsHtml = actions.length ? `
    <div class="sx-group-title">${esc(t('store_declared_actions'))}</div>
    <ul class="sx-grant-list">${actions.map(act => {
      const risk = act.monetary?.tradingMode ?? act.monetary?.risk ?? act.risk ?? 'normal'
      const limits = act.monetary ?? act.spendLimits
      const limNote = limits && (limits.maxAmountPerAction != null || limits.maxPerAction != null || limits.maxDailyAmount != null || limits.maxDaily != null)
        ? ` (${esc(limits.currency ?? 'USD')} max=${esc(limits.maxAmountPerAction ?? limits.maxPerAction ?? '—')}/act, daily=${esc(limits.maxDailyAmount ?? limits.maxDaily ?? '—')})`
        : ''
      return `<li><code>${esc(act.id)}</code> · ${esc(act.title || act.id)} <span class="muted">[${esc(risk)}${limNote}]</span></li>`
    }).join('')}</ul>` : ''
  const monetaryRiskHtml = monetaryRisk
    ? `<div class="text-xs"><span class="badge badge-warn">monetaryRisk: ${esc(monetaryRisk)}</span></div>`
    : ''

  const agentQuotaHtml = agent?.enabled ? `
    <div class="text-xs muted">${esc(t('store_agent_quotas'))} · <code>maxTokensPerHour=${esc(agent.maxTokensPerHour ?? 'default')}</code> · <code>maxCostUsdPerDay=$${esc(maxCost ?? 'default')}</code></div>` : ''

  if (plain.length) return `
    <div class="sx-group-title">${esc(t('package_permissions'))}</div>
    <ul class="sx-grant-list">${plain.map(line => `<li>${esc(line)}</li>`).join('')}</ul>
    <div class="text-xs muted">${esc(t('store_nothing_else'))}</div>
    ${money ? moneyDomainsHtml(esc, money) : ''}
    ${publisher ? `<div class="text-xs muted">${esc(t('package_publisher'))} · <code>${esc(publisher)}</code></div>` : ''}
    <div class="text-xs muted">${esc(t('package_digest'))} · <code data-approved-digest>${esc(digest)}</code></div>`

  return `
    <div class="sx-group-title">${esc(t('package_permissions'))}</div>
    ${perms.length ? `<ul class="sx-grant-list">${perms.map(p => `<li><code>${esc(p)}</code></li>`).join('')}</ul>` : `<div class="text-xs muted">${esc(t('package_no_permissions'))}</div>`}
    ${money ? moneyDomainsHtml(esc, money) : ''}
    ${agentQuotaHtml}
    ${monetaryRiskHtml}
    ${actionsHtml}
    ${publisher ? `<div class="text-xs muted">${esc(t('package_publisher'))} · <code>${esc(publisher)}</code></div>` : ''}
    <div class="text-xs muted">${esc(t('package_digest'))} · <code data-approved-digest>${esc(digest)}</code></div>`
}

export function renderUnifiedStoreHtml(ctx, { apps = [], builtInPacks = [], sourceDirectoryHtml = '', action, openModal }) {
  const { esc, text, item, group, badge, ws } = ctx
  const st = (ctx.state.storeFilter ??= { q: '', tab: 'all' })
  const q = st.q.trim().toLowerCase()
  const matches = (titleStr, descStr, idStr) =>
    !q || [titleStr, descStr, idStr].some(v => String(v ?? '').toLowerCase().includes(q))

  const toolbar = `
    <div class="panel-card" style="padding:12px 14px;gap:10px;background:var(--sm-surface,#FFF8F0);border:1.5px solid var(--pc-ink,#18181B)">
      <div class="between row-wrap" style="gap:8px">
        <input type="search" class="inline-input" data-store-search value="${esc(st.q)}" placeholder="${esc(t('store_search_ph'))}" style="flex:1;min-width:220px">
        <div class="row-wrap" style="gap:6px">
          <button type="button" class="btn-pill" ${action(() => openInstallUrlDialog(ctx, openModal))}>${esc(t('store_install_url_btn'))}</button>
          <button type="button" class="btn-pill" ${action(() => openInstallPackageFileDialog(ctx, openModal))}>${esc(t('store_install_file_btn'))}</button>
          <button type="button" class="btn-ink-sm" ${action(() => openMcpSourceWizard(ctx, openModal, () => { ctx.reloadSources(); ctx.refresh() }))}>+ ${esc(t('mcpsrc_add_btn'))}</button>
        </div>
      </div>
      <div class="row-wrap" style="gap:6px">
        ${[
          ['all', 'store_filter_all'],
          ['apps', 'store_filter_apps'],
          ['sources', 'store_filter_sources'],
          ['installed', 'store_filter_installed'],
        ].map(([id, key]) => `<button type="button" class="sx-chip ${st.tab === id ? 'on' : ''}" data-store-tab="${id}">${esc(t(key))}</button>`).join('')}
      </div>
    </div>`

  const showApps = st.tab === 'all' || st.tab === 'apps' || st.tab === 'installed'
  const showSources = st.tab === 'all' || st.tab === 'sources' || st.tab === 'installed'

  const filteredApps = apps.filter(app => {
    if (st.tab === 'installed' && !app.installed) return false
    return matches(app.name, app.description, app.id)
  })
  const filteredBuiltIns = builtInPacks.filter(pack => {
    if (st.tab === 'installed' && !pack.on) return false
    return matches(pack.name, pack.desc, pack.id)
  })

  const appRows = filteredApps.map(app => {
    const session = ws.sessions?.find(s => s.kind === 'app' && s.packId === app.id)
    const procState = app.processState === 'running' ? badge('badge-green', t('store_proc_running'))
      : app.processState === 'disabled_repeated_crash' ? badge('badge-warn', t('store_proc_crashed'))
      : app.installed ? badge('badge-neutral', t('store_proc_idle')) : ''
    const permPendingBadge = app.pendingPermissionRequests > 0 ? badge('badge-warn', t('package_perm_review_btn')) : ''
    const tabsCount = Array.isArray(app.tabs) && app.tabs.length ? `#${app.tabs.length}` : ''
    const isNonAppRegistryKind = !app.installed && (app.kind === 'skill' || app.kind === 'mcp_source')
    const actions = []
    if (app.installed && app.enabled) {
      if (session) {
        actions.push(`<button type="button" class="btn-link" data-sx-session="${esc(session.id)}">${esc(t('settings_open_session'))}</button>`)
      } else if (app.isV2) {
        actions.push(`<button type="button" class="btn-link" data-open-v2-app="${esc(app.id)}">${esc(t('settings_open_session'))}</button>`)
      }
    }
    if (isNonAppRegistryKind) {
      if (app.kind === 'mcp_source') {
        actions.push(`<button type="button" class="btn-pill" ${action(() => openMcpSourceWizard(ctx, openModal, () => { ctx.reloadSources(); ctx.refresh() }))}>${esc(t('mcpsrc_add_btn'))}</button>`)
      }
    } else if (!app.installed) {
      actions.push(`<button type="button" class="btn-pill" ${action(() => prepareAndOpenStoreReview(ctx, openModal, app, 'install'))}>${esc(t('settings_install'))}</button>`)
    } else {
      if (app.pendingPermissionRequests > 0 && app.isV2) {
        actions.push(`<button type="button" class="btn-pill" ${action(() => prepareAndOpenStoreReview(ctx, openModal, app, 'approve_permissions'))}>${esc(t('package_perm_review_btn'))}</button>`)
      }
      if (app.updateAvailable) {
        actions.push(`<button type="button" class="btn-pill" ${action(() => prepareAndOpenStoreReview(ctx, openModal, app, 'update'))}>${esc(t(app.isV2 ? 'store_update_v2' : 'package_update'))}</button>`)
      }
      if (app.isV2 && app.disabledReason !== 'awaiting_owner_approval' && requestedDomains(app.rawPermissions).length) {
        actions.push(`<button type="button" class="btn-link" ${action(() => openMoneyDomainsDialog(ctx, openModal, app))}>${esc(t('app_money_btn'))}</button>`)
      }
      if (app.isV2) {
        actions.push(`<button type="button" class="btn-pill" ${action(() => openExportSignedPackageModal(ctx, openModal, app))}>${esc(t('store_export_btn'))}</button>`)
      }
      actions.push(`<button type="button" class="btn-link" ${action(() => prepareAndOpenStoreReview(ctx, openModal, app, app.enabled ? 'disable' : 'enable'))}>${esc(t(app.enabled ? 'package_disable' : 'package_enable'))}</button>`)
      actions.push(`<button type="button" class="btn-link" ${action(() => prepareAndOpenStoreReview(ctx, openModal, app, 'uninstall'))}>${esc(t('package_uninstall'))}</button>`)
    }
    return item({
      title: text(catalogCopy(app.name)),
      badge: (app.installed ? badge(app.enabled ? 'badge-green' : 'badge-neutral', t(app.enabled ? 'settings_installed' : 'settings_disabled')) : badge('badge-purple', app.kind && app.kind !== 'app' ? app.kind : 'v2')) + procState + permPendingBadge,
      desc: text(catalogCopy(app.description)),
      meta: [text(app.author || app.publisher), `v${esc(app.version)}${app.availableVersion ? ` → v${esc(app.availableVersion)}` : ''}`, tabsCount].filter(Boolean).join(' · '),
      actions: actions.join(''),
    })
  }).join('')

  const packRows = filteredBuiltIns.map(pack => item({
    title: text(pack.name),
    badge: pack.on ? badge('badge-green', t('settings_installed')) : badge('badge-neutral', pack.trust),
    desc: text(pack.desc),
    meta: text(pack.by),
    actions: pack.on ? '' : `<button type="button" class="btn-pill" ${action(async () => {
      await ctx.apiPost(`/core/packs/${encodeURIComponent(pack.id)}/enable`, {})
      await ctx.refresh()
    })}>${esc(t('settings_install'))}</button>`,
  })).join('')

  return toolbar +
    (showApps ? group(t('settings_packs'), t('settings_packs_note')) + (packRows + appRows || `<div class="text-xs muted">${esc(t('settings_empty_packs'))}</div>`) : '') +
    (showSources ? sourceDirectoryHtml : '')
}

export function bindUnifiedStoreControls(root, ctx) {
  const search = root.querySelector('[data-store-search]')
  if (search) {
    search.oninput = () => {
      ctx.state.storeFilter.q = search.value
      ctx.updateSettings()
      const next = document.querySelector('[data-store-search]')
      if (next) {
        next.focus({ preventScroll: true })
        next.setSelectionRange(next.value.length, next.value.length)
      }
    }
  }
  root.querySelectorAll('[data-store-tab]').forEach(btn => {
    btn.onclick = () => {
      ctx.state.storeFilter.tab = btn.dataset.storeTab
      ctx.updateSettings()
    }
  })
}

export async function openInspectedPackageReviewModal(ctx, openModal, inspected, installPayload) {
  const { esc, text } = ctx
  const manifest = inspected?.manifest ?? inspected?.entry ?? inspected ?? {}
  const approvedDigest = normalizeDigest(inspected?.snapshotSha256, inspected?.digest, manifest?.snapshotSha256)
  const pkg = {
    id: manifest.id ?? inspected?.appId ?? 'package',
    name: manifest.name ?? inspected?.name ?? manifest.id ?? 'Package',
    version: manifest.version ?? inspected?.version ?? '1.0.0',
    author: manifest.author ?? inspected?.author ?? '',
    publisherKeyId: inspected?.publisherKeyId ?? manifest?.publisherKeyId ?? '',
    rawPermissions: inspected?.permissions ?? manifest?.permissions,
    actions: manifest?.actions ?? inspected?.actions ?? [],
    snapshotSha256: approvedDigest,
  }
  const money = moneyChoice(pkg.rawPermissions, await installedPermissions(ctx.apiGet, pkg.id))
  const modal = openModal(`${t('store_review_pkg_title')} · ${text(catalogCopy(pkg.name))}`, `
    <div><strong>${esc(pkg.id)} · v${esc(pkg.version)}${pkg.author ? ' · ' + text(pkg.author) : ''}</strong></div>
    ${pkg.description ? `<div class="text-xs muted">${esc(pkg.description)}</div>` : ''}
    ${renderInspectDetailsHtml(esc, pkg, money)}
    <div class="text-xs stack-sm" data-publisher-change>${publisherWarningHtml(esc, inspected?.publisherWarning)}</div>
    <div role="alert" class="text-xs" style="color:#E04F33"></div>
    <div class="modal-foot">
      <button type="submit" class="btn-ink">${esc(t('store_approve_install_btn'))}</button>
    </div>`)
  const form = modal.querySelector('form')
  const install = packageInstaller(ctx, form, money)
  form.onsubmit = async ev => {
    ev.preventDefault()
    if (!await install({ ...installPayload, approvedDigest })) return
    modal.close()
    ctx.reloadCatalog()
    await ctx.refresh()
  }
  return modal
}

async function prepareAndOpenStoreReview(ctx, openModal, app, command) {
  let enriched = app
  if (app.isV2) {
    const regTarget = command === 'update' ? app.registryUpdateEntry : (!app.installed ? app : null)
    if (regTarget && typeof regTarget.packageUrl === 'string' && regTarget.packageUrl.startsWith('https://')) {
      const inspected = await ctx.apiPost('/core/apps/registry/inspect', {
        sourceUrl: regTarget.packageUrl,
        ...(regTarget.trustedPublicKeyPem ? { trustedPublicKeyPem: regTarget.trustedPublicKeyPem } : {}),
      }).catch(() => null)
      if (inspected) {
        return openInspectedPackageReviewModal(ctx, openModal, inspected, {
          entryId: regTarget.entryId ?? app.id,
          ...(regTarget.registryId ? { registryId: regTarget.registryId } : {}),
          sourceUrl: regTarget.packageUrl,
        })
      }
    }
    if (command === 'update' && regTarget) {
      enriched = {
        ...app,
        ...regTarget,
        installed: true,
        isV2: true,
        rawPermissions: regTarget.permissions ?? regTarget.manifest?.permissions ?? null,
        permissionsSummary: Array.isArray(regTarget.permissionsSummary) ? regTarget.permissionsSummary : [],
        permissions: [],
        monetaryRisk: regTarget.monetaryRisk ?? null,
        actions: Array.isArray(regTarget.actions)
          ? regTarget.actions
          : (Array.isArray(regTarget.manifest?.actions) ? regTarget.manifest.actions : []),
      }
    } else if (app.installed && (command === 'enable' || command === 'approve_permissions')) {
      try {
        const [detail, permRes] = await Promise.all([
          ctx.apiGet(`/core/apps/v2/${encodeURIComponent(app.id)}`),
          ctx.apiGet(`/core/apps/v2/${encodeURIComponent(app.id)}/permissions`),
        ])
        const pendingReq = (permRes?.requests ?? detail?.pendingPermissions ?? []).find(r => r?.status === 'pending')
        if (command === 'approve_permissions' && !pendingReq?.grantId) throw new Error(t('package_catalog_changed'))
        const requestedPerm = pendingReq?.requested ?? detail?.manifest?.permissions ?? permRes?.approved ?? app.rawPermissions
        if (!requestedPerm && (command === 'approve_permissions' || app.disabledReason === 'awaiting_owner_approval')) {
          throw new Error(t('package_catalog_failed'))
        }
        enriched = {
          ...app,
          rawPermissions: requestedPerm,
          permissionsPlain: pendingReq ? permRes?.requests?.find(r => r.grantId === pendingReq.grantId)?.plain : detail?.permissionsPlain,
          actions: detail?.manifest?.actions ?? app.actions,
          pendingGrantId: pendingReq?.grantId,
          pendingReason: pendingReq?.reason,
          approvedPermissions: permRes?.approved,
        }
      } catch (err) {
        enriched = {
          ...app,
          permissionFetchError: err?.message || t('package_catalog_failed'),
        }
      }
    }
  }
  openStorePermissionReview(ctx, openModal, enriched, command)
}

function openStorePermissionReview(ctx, openModal, app, command) {
  const { esc, text } = ctx
  const labelMap = {
    install: 'store_approve_install_btn',
    update: app.isV2 ? 'store_update_v2' : 'package_update',
    enable: 'package_enable',
    approve_permissions: 'package_perm_review_btn',
    disable: 'package_disable',
    uninstall: 'package_uninstall',
  }
  const label = t(labelMap[command] ?? 'settings_install')
  const granting = command !== 'uninstall' && command !== 'disable'
  const blockedByFetchError = Boolean(granting && app.permissionFetchError)
  const noteKey = command === 'approve_permissions' ? 'package_perm_growth_banner'
    : command === 'uninstall' && app.isV2 ? 'app_uninstall_note' : ('package_' + command + '_note')
  const money = granting && app.isV2 ? moneyChoice(app.rawPermissions ?? app.permissionsSummary, app.approvedPermissions) : null
  const modal = openModal(`${label} · ${text(catalogCopy(app.name))}`, `
    <div><strong>${esc(app.id)} · v${esc(app.version)}${app.author ? ' · ' + text(app.author) : ''}</strong></div>
    <div class="text-xs muted">${esc(app.pendingReason || t(noteKey))}</div>
    ${granting && !blockedByFetchError ? renderInspectDetailsHtml(esc, app, money) : ''}
    <div class="text-xs stack-sm" data-publisher-change></div>
    ${command === 'uninstall' && app.isV2 ? `<label class="row text-xs" style="gap:6px"><input type="checkbox" name="keepData"> <span>${esc(t('app_keep_data'))}</span></label>` : ''}
    <div role="alert" class="text-xs" style="color:#E04F33">${blockedByFetchError ? esc(app.permissionFetchError) : ''}</div>
    <div class="modal-foot">
      <button type="submit" class="${command === 'uninstall' ? 'btn-danger' : 'btn-ink'}" ${blockedByFetchError ? 'disabled' : ''}>${esc(label)}</button>
    </div>`)
  const form = modal.querySelector('form')
  const install = packageInstaller(ctx, form, money)
  form.onsubmit = async ev => {
    ev.preventDefault()
    if (blockedByFetchError) return
    const btn = form.querySelector('button[type="submit"]')
    btn.disabled = true
    try {
      if ((command === 'install' || command === 'update') && app.isV2) {
        const approvedDigest = normalizeDigest(app.snapshotSha256, app.digest)
        const installed = await install({
          entryId: app.entryId ?? app.id,
          ...(app.registryId ? { registryId: app.registryId } : {}),
          ...(typeof app.packageUrl === 'string' && app.packageUrl.startsWith('https://') ? { sourceUrl: app.packageUrl } : {}),
          approvedDigest,
        })
        if (!installed) return
      } else if (command === 'approve_permissions' && app.isV2) {
        readMoneyDomains(form, money)
        const { approvedPermissions } = await ctx.apiPost(`/core/apps/v2/${encodeURIComponent(app.id)}/permissions/decide`, {
          grantId: app.pendingGrantId,
          approve: true,
          ...(app.rawPermissions ? { permissions: app.rawPermissions } : {}),
        })
        await saveMoneyDomains(ctx.apiPost, app.id, money, approvedPermissions)
      } else if (app.isV2 && ['enable', 'disable', 'uninstall'].includes(command)) {
        if (command === 'enable' && app.pendingGrantId) {
          await ctx.apiPost(`/core/apps/v2/${encodeURIComponent(app.id)}/permissions/decide`, {
            grantId: app.pendingGrantId,
            approve: true,
            ...(app.rawPermissions ? { permissions: app.rawPermissions } : {}),
          })
        }
        const approvedDigest = normalizeDigest(app.snapshotSha256, app.digest)
        await ctx.apiPost(`/core/apps/v2/${encodeURIComponent(app.id)}/lifecycle`, {
          action: command,
          ...(command === 'enable' ? { approvedDigest, moneyDomains: [...money.kept, ...tickedDomains(readMoneyDomains(form, money))] } : {}),
          ...(command === 'uninstall' && form.elements.keepData.checked ? { keepData: true } : {}),
        })
      } else {
        await ctx.apiPost(`/core/apps/${encodeURIComponent(app.id)}/${command}`, { digest: app.digest })
      }
      modal.close()
      ctx.reloadCatalog()
      await ctx.refresh()
    } catch (err) {
      form.querySelector('[role="alert"]').textContent = err?.message || t('package_grant_failed')
      btn.disabled = false
    }
  }
}

/** Changes the marks of an app that is already installed. */
async function openMoneyDomainsDialog(ctx, openModal, app) {
  const { esc, text } = ctx
  const path = `/core/apps/v2/${encodeURIComponent(app.id)}`
  const { approvedPermissions, manifest } = await ctx.apiGet(path)
  const money = moneyChoice(approvedPermissions, approvedPermissions, manifest.permissions)
  const modal = openModal(`${t('app_money_btn')} · ${text(catalogCopy(app.name))}`, `
    ${moneyDomainsHtml(esc, money)}
    <div role="alert" class="text-xs" style="color:#E04F33"></div>
    <div class="modal-foot"><button type="submit" class="btn-ink">${esc(t('settings_save'))}</button></div>`)
  const form = modal.querySelector('form')
  form.onsubmit = async ev => {
    ev.preventDefault()
    try {
      await saveMoneyDomains(ctx.apiPost, app.id, readMoneyDomains(form, money), approvedPermissions)
      modal.close()
      await ctx.refresh()
    } catch (err) {
      form.querySelector('[role="alert"]').textContent = err?.message || t('package_grant_failed')
    }
  }
}

function openInstallUrlDialog(ctx, openModal) {
  const { esc } = ctx
  const modal = openModal(t('store_install_url_btn'), `
    <label class="stack-sm">${esc(t('store_install_url_btn'))}
      <input class="inline-input mono" type="url" name="url" placeholder="${esc(t('store_install_url_ph'))}" required>
    </label>
    <div role="alert" class="text-xs" style="color:#E04F33"></div>
    <div class="modal-foot"><button type="submit" class="btn-ink">${esc(t('store_inspect_btn'))}</button></div>`)
  const form = modal.querySelector('form')
  form.onsubmit = async ev => {
    ev.preventDefault()
    const url = form.elements.url.value.trim()
    const alertEl = form.querySelector('[role="alert"]')
    if (!url.startsWith('https://')) {
      alertEl.textContent = t('store_https_only')
      return
    }
    const btn = form.querySelector('button[type="submit"]')
    btn.disabled = true
    try {
      const inspected = await ctx.apiPost('/core/apps/registry/inspect', { sourceUrl: url })
      const approvedDigest = inspected?.snapshotSha256 ?? inspected?.digest
      if (typeof approvedDigest !== 'string' || !approvedDigest.trim()) throw new Error(t('package_catalog_failed'))
      await openInspectedPackageReviewModal(ctx, openModal, inspected, { sourceUrl: url })
      modal.close()
    } catch (err) {
      alertEl.textContent = err?.message || t('package_grant_failed')
      btn.disabled = false
    }
  }
}

function openInstallPackageFileDialog(ctx, openModal) {
  const { esc } = ctx
  const modal = openModal(t('store_install_file_btn'), `
    <label class="stack-sm">${esc(t('store_install_file_btn'))}
      <input type="file" name="pkg" accept=".supamecpkg,.json,.tar.gz,.tgz" required>
    </label>
    <div role="alert" class="text-xs" style="color:#E04F33"></div>
    <div class="modal-foot"><button type="submit" class="btn-ink">${esc(t('store_inspect_btn'))}</button></div>`)
  const form = modal.querySelector('form')
  form.onsubmit = async ev => {
    ev.preventDefault()
    const file = form.elements.pkg.files?.[0]
    if (!file) return
    const btn = form.querySelector('button[type="submit"]')
    btn.disabled = true
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
        reader.onerror = () => reject(new Error(t('package_grant_failed')))
        reader.readAsDataURL(file)
      })
      const inspected = await ctx.apiPost('/core/apps/registry/inspect', { bundleBase64: base64 })
      const approvedDigest = inspected?.snapshotSha256 ?? inspected?.digest
      if (typeof approvedDigest !== 'string' || !approvedDigest.trim()) throw new Error(t('package_catalog_failed'))
      await openInspectedPackageReviewModal(ctx, openModal, inspected, { bundleBase64: base64 })
      modal.close()
    } catch (err) {
      form.querySelector('[role="alert"]').textContent = err?.message || t('package_grant_failed')
      btn.disabled = false
    }
  }
}

async function openExportSignedPackageModal(ctx, openModal, app) {
  const { esc } = ctx
  const modal = openModal(`${t('store_export_btn')} · ${esc(app.name)}`, `
    <div data-export-status class="text-sm">${esc(t('store_lint_running'))}</div>
    <div data-export-details class="stack-sm text-xs"></div>`)
  const statusEl = modal.querySelector('[data-export-status]')
  const detailsEl = modal.querySelector('[data-export-details]')
  let blobUrl = null
  modal.addEventListener('close', () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  }, { once: true })
  try {
    const res = await ctx.apiPost(`/core/apps/v2/${encodeURIComponent(app.id)}/export`, {})
    const audit = res?.audit ?? res?.lint ?? { passed: true, embeddedSecretFindings: [], undeclaredEgressFindings: [], undeclaredPermissionFindings: [] }
    const findings = [
      ...(audit.embeddedSecretFindings ?? []),
      ...(audit.undeclaredEgressFindings ?? []),
      ...(audit.undeclaredPermissionFindings ?? []),
    ]
    if (audit.passed === false || findings.length > 0) {
      statusEl.innerHTML = `<strong style="color:#E04F33">${esc(t('store_lint_failed'))}</strong>`
      detailsEl.innerHTML = `<ul>${findings.map(f => `<li><code>${esc(typeof f === 'string' ? f : JSON.stringify(f))}</code></li>`).join('')}</ul>`
      return
    }
    const outputPath = res?.outputPath ?? res?.filePath ?? ''
    const bundlePayload = res?.bundle
    if (!bundlePayload && !outputPath) {
      throw new Error(t('store_export_empty'))
    }
    statusEl.innerHTML = `<strong style="color:#0F766E">✓ ${esc(t('store_lint_passed'))}</strong>`
    const fileName = `${app.id}-${app.version || '1.0.0'}.supamecpkg`
    detailsEl.innerHTML = `
      ${outputPath ? `<div class="stack-sm">
        <span class="muted">${esc(t('store_export_path_label'))}</span>
        <div class="row-wrap" style="gap:8px">
          <code class="mono">${esc(outputPath)}</code>
          <button type="button" class="btn-pill" data-copy-export-path>${esc(t('store_copy_path'))}</button>
        </div>
      </div>` : ''}
      ${bundlePayload ? `<a class="btn-ink-sm" data-export-download style="align-self:flex-start;text-decoration:none" download="${esc(fileName)}">↓ ${esc(fileName)}</a>` : ''}`
    if (outputPath) {
      const copyBtn = detailsEl.querySelector('[data-copy-export-path]')
      if (copyBtn) copyBtn.onclick = () => { void navigator.clipboard?.writeText(outputPath) }
    }
    if (bundlePayload) {
      const serialized = typeof bundlePayload === 'string' ? bundlePayload : JSON.stringify(bundlePayload, null, 2)
      blobUrl = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }))
      const dlEl = detailsEl.querySelector('[data-export-download]')
      if (dlEl) dlEl.href = blobUrl
    }
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#E04F33">${esc(err?.message || t('store_export_failed'))}</span>`
  }
}
