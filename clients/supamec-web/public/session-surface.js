import { isEn, t } from './i18n.js'
import { AppBridge, boundedJson, projectSurface } from './app-bridge.js'
import { localized } from './session-view.js'
import { moneyChoice, moneyDomainsHtml, readMoneyDomains, saveMoneyDomains } from './app-approval.js'

/**
 * Full-Bleed Multi-Tab Hot-Reload Custom App Surface (`H3`, `H4`, `H5`, `H7`, `H8`, `Q107`, `Q113`):
 * - Fills 100% of the right-hand stage (no cramped 320px box, NO chat box inside the app per Q107!).
 * - Mounts the app of one session row. An app a fault stopped (`session.stopped`) shows the reason instead of its page.
 * - Multi-tab switcher bar (`ui://<appId>/<tabId>`) + `<2s` live hot-reload on SSE app file changes.
 * - Top-bar `"改这个" (Modify with Chief)` button jumping to Chief carrying `chiefFocus`.
 * - Serialized FIFO `confirmHostModal` queue with deterministic dismiss/teardown resolution.
 * - Upfront V2 vs V1 selection for `actions.invoke` (reconciling `actionLogId` & `pending_owner_approval`
 *   including money actions without duplicate V1 fallback) and Core-confirmed `permissions.request`.
 */

export const hasAppSurface = session => typeof session?.surface === 'string' && session.surface.startsWith('ui://')

const statusTone = {
  pending: 'badge-warn warn',
  executing: 'badge-neutral gray',
  auto_undo: 'badge-warn warn',
  handoff: 'badge-warn warn',
  approved: 'badge-green mint',
  rejected: 'badge-neutral gray',
  blocked: 'badge-warn warn',
  unknown: 'badge-warn warn',
  executed: 'badge-green mint',
}

export function normalizeActionHistoryRow(raw) {
  const resObj = raw?.result && typeof raw.result === 'object' ? raw.result : null
  const dataObj = (resObj?.data && typeof resObj.data === 'object' ? resObj.data : null)
    ?? (raw?.data && typeof raw.data === 'object' ? raw.data : null)
    ?? resObj
  const rawOutcome = raw?.outcome ?? resObj?.outcome ?? raw?.status ?? 'pending'
  const handoffPending = Boolean(
    dataObj?.mode === 'broker_handoff_pending' || dataObj?.executedAtBroker === false
    || resObj?.mode === 'broker_handoff_pending' || resObj?.executedAtBroker === false,
  )
  const statusMap = {
    pending_owner_approval: 'pending',
    pending: 'pending',
    executing: 'executing',
    scheduled_auto_undo: 'auto_undo',
    executed: 'executed',
    approved: 'approved',
    denied: 'rejected',
    rejected: 'rejected',
    cancelled_by_undo: 'rejected',
    blocked: 'blocked',
    unknown: 'unknown',
  }
  const baseStatus = statusMap[rawOutcome] ?? 'pending'
  const redLines = Array.isArray(resObj?.redLines) ? resObj.redLines
    : (Array.isArray(raw?.redLines) ? raw.redLines : [])
  return {
    id: String(raw?.actionLogId ?? raw?.id ?? ''),
    action: String(raw?.actionId ?? raw?.action ?? ''),
    rawOutcome,
    handoffPending,
    status: handoffPending && (baseStatus === 'executed' || baseStatus === 'approved') ? 'handoff' : baseStatus,
    input: raw?.args ?? raw?.input ?? {},
    redLines,
    reason: resObj?.reason ?? raw?.reason ?? raw?.denialReason ?? dataObj?.message ?? dataObj?.note ?? resObj?.message ?? resObj?.note ?? resObj?.error ?? '',
    sentWrite: resObj?._sentWrite ?? null,
    receipt: resObj?.outboundIntentId ?? raw?.outboundIntentId ?? raw?.receipt ?? '',
    createdAt: raw?.createdAtMs ?? raw?.createdAt ?? Date.now(),
    undoDeadlineMs: resObj?.undoDeadlineMs ?? raw?.undoDeadlineMs ?? null,
    simulatedPaper: Boolean(raw?.simulatedPaperExecution ?? resObj?.simulatedPaperExecution ?? raw?.simulatedPaper),
    structuredAmount: raw?.structuredAmount ?? resObj?.structuredAmount
      ?? (Number.isFinite(raw?.amount) ? { amount: raw.amount, currency: raw.currency ?? 'USD' } : null),
  }
}

/** Rows only the owner can settle. They come first and open the drawer. */
const waitsForOwner = row => row.status === 'pending' || row.status === 'unknown'

export function actionCardHtml(esc, row, declaration) {
  const { action, status, rawOutcome, input, redLines = [], reason, receipt, createdAt, structuredAmount, simulatedPaper, handoffPending, sentWrite } = row
  const review = status === 'pending'
  const undeclared = !declaration
  const canCancelUndo = rawOutcome === 'scheduled_auto_undo'
  const isPaper = Boolean(simulatedPaper || declaration?.monetary?.tradingMode === 'paper_simulation' || declaration?.monetary?.risk === 'paper_trade')
  const isMoney = !isPaper && Boolean(declaration?.monetary?.involvesMoney || declaration?.monetary?.risk === 'money' || structuredAmount)
  const time = new Date(createdAt || Date.now()).toLocaleString(isEn() ? 'en-US' : 'zh-CN')
  const payload = JSON.stringify(input ?? {}, null, 2)
  const badgeKey = status === 'auto_undo' ? 'conv_undo_window'
    : status === 'handoff' ? 'package_handoff_pending'
    : ('package_' + status)
  const noteText = reason || (handoffPending ? t('package_handoff_note') : '')

  return `<article data-host-action class="mec-focus-card m-card ${review ? 'sx-suggest focus' : ''}">
    <div class="row-wrap m-wrap" style="gap:6px">
      <span class="badge m-badge ${statusTone[status] ?? 'badge-neutral'}">${esc(t(badgeKey))}</span>
      ${isMoney ? `<span class="badge badge-warn">${esc(t('appsurf_money_live_badge'))}</span>`
        : isPaper ? `<span class="badge badge-green">${esc(t('appsurf_money_paper_badge'))}</span>` : ''}
      <strong><bdi>${esc(declaration?.title || action)}</bdi></strong>
      <small class="muted">${esc(time)}</small>
    </div>
    ${structuredAmount ? `<div class="text-xs bold">${esc(structuredAmount.currency ?? 'USD')} ${esc(structuredAmount.amount)}</div>` : ''}
    <pre class="mec-draft-box text-xs mono" style="margin:6px 0;overflow-x:auto">${esc(payload)}</pre>
    ${noteText ? `<div class="text-xs ${handoffPending ? 'bold' : 'muted'}">${esc(noteText)}</div>` : ''}
    ${status === 'unknown' ? `<div class="text-xs bold">${esc(t('package_unknown_note'))}</div>
      ${sentWrite ? `<div class="text-xs">${esc(t('package_sent_write'))} · <code>${esc(sentWrite.method)} ${esc(sentWrite.host)}${esc(sentWrite.path)}</code></div>
        <div class="text-xs">${esc(t('package_unknown_blocks'))}</div>` : ''}` : ''}
    ${redLines.length ? `<div class="sx-action-warnings">
      <strong>${esc(t('package_red_lines'))}</strong>
      <ul>${redLines.map(code => `<li><code>${esc(code)}</code></li>`).join('')}</ul>
      ${review && !undeclared ? `<label><input type="checkbox" data-ack> ${esc(t('package_acknowledge'))}</label>` : ''}
    </div>` : ''}
    ${receipt ? `<div class="text-xs mono muted">${esc(t('package_receipt'))} · ${esc(receipt)}</div>` : ''}
    ${review ? `<div class="between sx-decisions" style="margin-top:8px">
      <button type="button" class="btn-pill" data-reject>${esc(t('conv_reject'))}</button>
      <button type="button" class="btn-ink" data-approve ${(undeclared || redLines.length || isMoney) ? 'disabled' : ''}>${esc(t(redLines.length ? 'package_approve_red_lines' : 'package_approve'))}</button>
    </div>` : ''}
    ${status === 'unknown' ? `<div class="between sx-decisions" style="margin-top:8px">
      <button type="button" class="btn-pill" data-settle="did_not_happen">${esc(t('package_did_not_happen'))}</button>
      <button type="button" class="btn-pill" data-settle="happened">${esc(t('package_happened'))}</button>
    </div>` : ''}
    ${review && !undeclared && isMoney && !redLines.length ? `<label class="row text-xs" style="gap:6px;margin-top:6px"><input type="checkbox" data-ack> ${esc(t('package_acknowledge'))}</label>` : ''}
    ${canCancelUndo ? `<div class="row" style="margin-top:8px"><button type="button" class="btn-pill" data-cancel-undo>${esc(t('conv_undo'))}</button></div>` : ''}
  </article>`
}

export function mountSessionSurface(root, session, ctx) {
  const { ui, apiGet, apiPost, esc, mobile = false } = ctx
  const { id, owner, surface: resource, stopped } = session
  let isV2 = false
  const sessionPath = '/core/sessions/' + encodeURIComponent(id)
  const lang = isEn()
  let bridge = null
  let timer = null
  let surface = null
  let activeTabId = null
  let drawerOpen = false
  let closed = false
  let surfaceGeneration = 0
  let confirmQueue = Promise.resolve()
  let activeConfirmFinish = null
  let activePromptToken = null
  const dataStreams = new Map()
  const deciding = new Set()

  const resolvedAppId = () =>
    surface?.appId || session.packId ||
    (typeof resource === 'string' && resource.startsWith('ui://') ? resource.slice(5).split('/')[0] : id)

  const current = () => !closed && root.isConnected && ui.data?.connection?.mode === 'local' &&
    (mobile || ui.route === 'view:' + id) &&
    ui.data.can?.sessions === true &&
    ui.data.workspace.sessions.some(s => s.id === id && s.owner === owner && s.surface === resource && s.stopped === stopped)

  function stopDataStreams() {
    for (const ctrl of dataStreams.values()) ctrl.abort()
    dataStreams.clear()
  }

  const close = () => {
    closed = true
    surfaceGeneration++
    activeConfirmFinish?.(false)
    clearTimeout(timer)
    stopDataStreams()
    window.removeEventListener('supamec:core-event', onCoreEvent)
    bridge?.close()
    root.replaceChildren()
  }

  if (!current()) {
    root.textContent = t('package_surface_owner')
    return { close, current }
  }

  root.style.display = 'flex'
  root.style.flexDirection = 'column'
  root.style.width = '100%'
  root.style.height = mobile ? 'auto' : '100%'
  root.style.minHeight = mobile ? '480px' : 'calc(100vh - 116px)'

  root.innerHTML = `
    <div class="between row-wrap" data-app-topbar style="padding:8px 16px;background:var(--sm-surface,#FFF8F0);border-bottom:1px solid var(--pc-line,#E9E2D8);gap:8px">
      <div class="row-wrap" data-app-tabs style="gap:5px"></div>
      <div class="row-wrap" style="gap:8px;margin-left:auto">
        <span class="badge badge-green" data-hotreload-pill hidden>⚡ ${esc(t('appsurf_hot_reloaded'))}</span>
        <button type="button" class="btn-pill" data-perm-growth-banner hidden style="border-color:#E04F33;color:#E04F33">⚠ ${esc(t('package_perm_review_btn'))}</button>
        <button type="button" class="btn-pill" data-toggle-actions hidden>${esc(t('appsurf_actions_drawer', { n: 0 }))}</button>
        <button type="button" class="btn-ink-sm" data-modify-chief>✎ ${esc(t('appsurf_modify_chief'))}</button>
      </div>
    </div>
    <div style="flex:1;position:relative;display:flex;min-height:0;width:100%" data-surface-stage>
      <div style="flex:1;width:100%;height:100%;min-height:480px;display:flex;flex-direction:column" data-view></div>
      <aside data-actions-drawer hidden style="width:360px;max-width:100%;border-left:1.5px solid var(--pc-ink,#18181B);background:var(--sm-surface,#FFFDF9);padding:14px;overflow-y:auto">
        <div class="between" style="margin-bottom:10px">
          <strong>${esc(t('package_history'))}</strong>
          <button type="button" class="btn-link" data-refresh>${esc(t('package_refresh'))}</button>
        </div>
        <div role="alert" class="text-xs" style="color:#E04F33" data-error hidden></div>
        <div class="stack-sm" data-actions></div>
      </aside>
    </div>
    <dialog class="modal-card wide" data-host-confirm-dialog></dialog>`

  const view = root.querySelector('[data-view]')
  const tabsBar = root.querySelector('[data-app-tabs]')
  const hotPill = root.querySelector('[data-hotreload-pill]')
  const permBannerBtn = root.querySelector('[data-perm-growth-banner]')
  const toggleDrawerBtn = root.querySelector('[data-toggle-actions]')
  const drawer = root.querySelector('[data-actions-drawer]')
  const list = root.querySelector('[data-actions]')
  const errorEl = root.querySelector('[data-error]')
  const refreshBtn = root.querySelector('[data-refresh]')
  const confirmDialog = root.querySelector('[data-host-confirm-dialog]')

  // The top-bar button and the page's `sdk.ui.requestEdit` both land here.
  function changeWithChief(note) {
    const appId = resolvedAppId()
    ctx.modifyWithChief({
      kind: 'app',
      targetId: appId,
      title: String(localized(session.name) || session.title || appId),
      ...(activeTabId ? { activeTabId: surface?.tabs?.find(tb => tb.id === activeTabId)?.title ?? activeTabId } : {}),
      ...(note ? { stateSummary: note } : {}),
      editAppRequested: true,
    })
  }
  root.querySelector('[data-modify-chief]').onclick = () => changeWithChief()

  toggleDrawerBtn?.addEventListener('click', () => {
    drawerOpen = !drawerOpen
    drawer.hidden = !drawerOpen
  })

  async function fetchSurfaceResponse(tabOverride = activeTabId) {
    const qs = tabOverride ? `?tab=${encodeURIComponent(tabOverride)}` : ''
    if (isV2) {
      return apiGet(`/core/apps/v2/${encodeURIComponent(resolvedAppId())}/surface${qs}`)
    }
    const res = await apiGet(`${sessionPath}/surface${qs}`)
    if (res?.protocol || res?.appId || Array.isArray(res?.tabs)) {
      isV2 = true
    }
    return res
  }

  function renderTabs() {
    const tabs = surface?.tabs ?? []
    if (!tabs.length) {
      tabsBar.innerHTML = `<span class="badge badge-neutral">${esc(t('conv_sandbox'))}</span>`
      return
    }
    if (!activeTabId || !tabs.some(tb => tb.id === activeTabId)) {
      activeTabId = tabs.find(tb => tb.default)?.id ?? tabs[0].id
    }
    tabsBar.innerHTML = tabs.map(tb =>
      `<button type="button" class="sx-chip ${tb.id === activeTabId ? 'on' : ''}" data-app-tab="${esc(tb.id)}">${esc(tb.title)}</button>`,
    ).join('')
    tabsBar.querySelectorAll('[data-app-tab]').forEach(btn => {
      btn.onclick = () => {
        activeTabId = btn.dataset.appTab
        renderTabs()
        const tabObj = surface?.tabs?.find(tb => tb.id === activeTabId)
        if (tabObj && !tabObj.html && resolvedAppId()) {
          void reloadActiveSurface(activeTabId)
        } else {
          bridge?.setActiveTab(activeTabId)
        }
      }
    })
  }

  /** `onAccept` reads the dialog before it closes. */
  function confirmHostModal(title, bodyHtml, confirmLabel, requiresAck = false, expectedGen = surfaceGeneration, onAccept = () => {}) {
    const task = confirmQueue.then(() => new Promise(resolve => {
      if (closed || expectedGen !== surfaceGeneration || !current() || !confirmDialog?.isConnected) {
        resolve(false)
        return
      }
      const promptToken = Symbol('host-confirm')
      activePromptToken = promptToken
      let settled = false
      const finish = accepted => {
        if (settled) return
        settled = true
        if (activePromptToken === promptToken) activePromptToken = null
        if (activeConfirmFinish === finish) activeConfirmFinish = null
        confirmDialog.oncancel = null
        confirmDialog.onclose = null
        const outcome = Boolean(accepted)
        if (confirmDialog.open) {
          let resolvedClose = false
          const completeClose = () => {
            if (resolvedClose) return
            resolvedClose = true
            resolve(outcome)
          }
          confirmDialog.addEventListener('close', completeClose, { once: true })
          try {
            confirmDialog.close()
          } catch {
            completeClose()
          }
          setTimeout(completeClose, 80)
        } else {
          resolve(outcome)
        }
      }
      activeConfirmFinish = finish
      confirmDialog.innerHTML = `
        <div class="modal-head"><h3 class="modal-title">${esc(title)}</h3>
          <button type="button" class="btn-pill" data-dlg-cancel>${esc(t('session_cancel'))}</button></div>
        <div class="stack-sm text-sm">${bodyHtml}</div>
        ${requiresAck ? `<label class="row text-xs" style="gap:6px;margin-top:8px"><input type="checkbox" data-dlg-ack> <span>${esc(t('package_acknowledge'))}</span></label>` : ''}
        <div class="modal-foot" style="margin-top:12px">
          <button type="button" class="btn-pill" data-dlg-deny>${esc(t('appsurf_perm_deny'))}</button>
          <button type="button" class="btn-ink" data-dlg-ok ${requiresAck ? 'disabled' : ''}>${esc(confirmLabel)}</button>
        </div>`
      const okBtn = confirmDialog.querySelector('[data-dlg-ok]')
      const ackBox = confirmDialog.querySelector('[data-dlg-ack]')
      if (ackBox) ackBox.onchange = () => { okBtn.disabled = !ackBox.checked }
      confirmDialog.querySelector('[data-dlg-cancel]').onclick = () => finish(false)
      confirmDialog.querySelector('[data-dlg-deny]').onclick = () => finish(false)
      okBtn.onclick = () => { onAccept(confirmDialog); finish(true) }
      confirmDialog.oncancel = ev => {
        if (activePromptToken !== promptToken) return
        ev.preventDefault()
        finish(false)
      }
      confirmDialog.onclose = () => {
        if (activePromptToken !== promptToken) return
        finish(false)
      }
      try {
        confirmDialog.showModal()
      } catch {
        finish(false)
      }
    }))
    confirmQueue = task.catch(() => false)
    return task
  }

  async function refreshPendingPermissionBanner() {
    if (!isV2 || !current() || !permBannerBtn) return
    const encApp = encodeURIComponent(resolvedAppId())
    try {
      const res = await apiGet(`/core/apps/v2/${encApp}/permissions`)
      const pendingList = (res?.requests ?? []).filter(r => r?.status === 'pending')
      permBannerBtn.hidden = pendingList.length === 0
      if (pendingList.length > 0) {
        permBannerBtn.title = t('package_perm_growth_banner')
        permBannerBtn.onclick = async () => {
          const req = pendingList[0]
          const startGen = surfaceGeneration
          const money = moneyChoice(req.requested, res.approved)
          const ok = await confirmHostModal(
            t('appsurf_perm_req_title'),
            `<p>${esc(req.reason || t('package_perm_growth_banner'))}</p><pre class="mec-draft-box text-xs mono">${esc(JSON.stringify(req.requested ?? {}, null, 2))}</pre>${moneyDomainsHtml(esc, money)}`,
            t('appsurf_perm_approve'),
            false,
            startGen,
            dialog => readMoneyDomains(dialog, money),
          )
          const dec = await apiPost(`/core/apps/v2/${encApp}/permissions/decide`, {
            grantId: req.grantId,
            approve: ok,
            ...(req.requested ? { permissions: req.requested } : {}),
          })
          if (ok) await saveMoneyDomains(apiPost, resolvedAppId(), money, dec.approvedPermissions)
          await refreshPendingPermissionBanner()
          if (dec?.reloaded || ok) await reloadActiveSurface()
        }
      }
    } catch {
      // Keep current banner state on transient read failure.
    }
  }

  async function loadHistory() {
    if (!current() || (!isV2 && !surface?.actions?.length)) return
    const encApp = encodeURIComponent(resolvedAppId())
    try {
      const historyPath = isV2 ? `/core/apps/v2/${encApp}/actions` : `${sessionPath}/actions`
      const { items = [] } = await apiGet(historyPath)
      if (!current()) return
      errorEl.hidden = true
      const normalized = items.map(normalizeActionHistoryRow)
      const sorted = [...normalized].sort((a, b) => Number(waitsForOwner(b)) - Number(waitsForOwner(a)) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
      toggleDrawerBtn.hidden = !surface?.actions?.length && !sorted.length
      const pendingCount = sorted.filter(waitsForOwner).length
      toggleDrawerBtn.textContent = t('appsurf_actions_drawer', { n: pendingCount || sorted.length })
      if (pendingCount > 0 && !drawerOpen) {
        drawerOpen = true
        drawer.hidden = false
      }
      list.innerHTML = sorted.map(r => actionCardHtml(esc, r, surface?.actions?.find(a => a.id === r.action))).join('') ||
        `<div class="text-xs muted">${esc(t('package_empty'))}</div>`
      list.querySelectorAll('[data-host-action]').forEach((card, idx) => {
        const row = sorted[idx]
        const decl = surface?.actions?.find(a => a.id === row.action)
        const undeclared = !decl
        const isPaper = Boolean(row.simulatedPaper || decl?.monetary?.tradingMode === 'paper_simulation' || decl?.monetary?.risk === 'paper_trade')
        const isMoney = !isPaper && Boolean(decl?.monetary?.involvesMoney || decl?.monetary?.risk === 'money' || row.structuredAmount)
        const approve = card.querySelector('[data-approve]')
        const reject = card.querySelector('[data-reject]')
        const ack = card.querySelector('[data-ack]')
        const cancelUndo = card.querySelector('[data-cancel-undo]')

        if (cancelUndo && isV2 && row.id) {
          cancelUndo.onclick = async () => {
            cancelUndo.disabled = true
            try {
              const cancelRes = await apiPost(`/core/apps/v2/${encApp}/actions/${encodeURIComponent(row.id)}/cancel`, {})
              if (cancelRes?.outcome === 'executed' || cancelRes?.error) {
                throw new Error(cancelRes.reason || cancelRes.error || t('package_action_failed'))
              }
              await loadHistory()
            } catch (err) {
              errorEl.hidden = false
              errorEl.textContent = err?.message || t('package_history_failed')
              cancelUndo.disabled = false
            }
          }
        }
        const settle = [...card.querySelectorAll('[data-settle]')]
        for (const button of settle) {
          button.onclick = async () => {
            for (const b of settle) b.disabled = true
            try {
              await apiPost(`/core/apps/v2/${encApp}/actions/${encodeURIComponent(row.id)}/decision`, { decision: button.dataset.settle })
              await loadHistory()
            } catch (err) {
              errorEl.hidden = false
              errorEl.textContent = err?.message || t('package_history_failed')
              for (const b of settle) b.disabled = false
            }
          }
        }
        if (!reject) return
        const needsAck = row.redLines?.length > 0 || isMoney
        if (ack && approve && !undeclared) {
          ack.onchange = () => { approve.disabled = deciding.has(row.id) || (needsAck && !ack.checked) }
        }
        const decide = async decision => {
          if (deciding.has(row.id) || (decision === 'approve' && undeclared)) return
          deciding.add(row.id)
          if (approve) approve.disabled = true
          reject.disabled = true
          try {
            const decisionPath = isV2
              ? `/core/apps/v2/${encApp}/actions/${encodeURIComponent(row.id)}/decision`
              : `${sessionPath}/actions/${encodeURIComponent(row.id)}/decision`
            await apiPost(decisionPath, {
              decision,
              acknowledgedRedLines: decision === 'approve' && (!needsAck || Boolean(ack?.checked)),
            })
            await loadHistory()
          } catch (err) {
            errorEl.hidden = false
            errorEl.textContent = err?.message || t('package_history_failed')
            reject.disabled = false
            if (approve && !undeclared) approve.disabled = needsAck && !ack?.checked
          } finally {
            deciding.delete(row.id)
          }
        }
        reject.onclick = () => void decide('reject')
        if (approve && !undeclared) approve.onclick = () => void decide('approve')
      })
    } catch {
      toggleDrawerBtn.hidden = false
      errorEl.hidden = false
      errorEl.textContent = t('package_history_failed')
    }
  }

  function ensureDataSubscription(appId, rawTopic) {
    const topic = isV2 ? '*' : (typeof rawTopic === 'string' && rawTopic.trim() ? rawTopic.trim() : '*')
    const key = `${appId}:${topic}`
    if (dataStreams.has(key) || !ctx.core?.stream) return
    const ctrl = new AbortController()
    dataStreams.set(key, ctrl)
    const onEvent = ({ type, data }) => {
      if (!current() || data === undefined) return
      const kind = type || data?.type
      if (kind === 'hot_reload') {
        void hotReload()
        return
      }
      if (kind === 'permission_approval_required') {
        if (permBannerBtn) permBannerBtn.hidden = false
        void refreshPendingPermissionBanner()
        return
      }
      // Core stopped the app. The refreshed session row carries the reason, and the pane remounts with it.
      if (kind === 'integrity_mismatch' || (kind === 'process_state' && data?.state === 'disabled_repeated_crash')) {
        void ctx.refresh()
        return
      }
      if (kind === 'ready' || kind === 'process_state' || kind === 'reload_error') {
        return
      }
      if (isV2 && kind && kind !== 'data') return
      const val = data && typeof data === 'object' && ('data' in data || 'payload' in data)
        ? (data.data !== undefined ? data.data : data.payload)
        : data
      const evTopic = (data && typeof data === 'object' && (data.topic || data.channel)) || (rawTopic || '*')
      bridge?.pushDataFrame({
        appId,
        topic: evTopic,
        channel: evTopic,
        seq: Number(data?.seq ?? 0),
        data: val,
        payload: val,
        pushedAtMs: data?.pushedAtMs ?? data?.ts ?? Date.now(),
        ts: data?.ts ?? Date.now(),
      })
    }
    const query = topic !== '*' ? { topic } : undefined
    const eventsUrl = isV2
      ? `/api/apps/v2/${encodeURIComponent(appId)}/events`
      : `/api/apps/${encodeURIComponent(appId)}/data`
    void ctx.core.stream('GET', eventsUrl, {
      query,
      signal: ctrl.signal,
      onEvent,
    }).catch(() => { dataStreams.delete(key) })
  }

  async function reloadActiveSurface(tabOverride = activeTabId) {
    surfaceGeneration++
    activeConfirmFinish?.(false)
    const myGen = surfaceGeneration
    const fresh = await fetchSurfaceResponse(tabOverride)
    if (!current() || myGen !== surfaceGeneration) return
    surface = projectSurface(fresh, resource)
    if (surface.isV2) isV2 = true
    if (tabOverride) activeTabId = tabOverride
    renderTabs()
    bridge?.hotReloadSurface(surface, activeTabId)
    void refreshPendingPermissionBanner()
  }

  async function hotReload() {
    await reloadActiveSurface()
    hotPill.hidden = false
    setTimeout(() => { if (hotPill.isConnected) hotPill.hidden = true }, 2400)
  }

  async function handleBridgeRpc(toolName, args) {
    const appId = resolvedAppId()
    const encApp = encodeURIComponent(appId)
    const v2Base = `/core/apps/v2/${encApp}`
    const rawTopic = String(args.topic ?? args.channel ?? '*').trim() || '*'
    const specificTopic = rawTopic !== '*' ? rawTopic : null

    if (toolName === 'data.subscribe') {
      ensureDataSubscription(appId, rawTopic)
      const dataUrl = specificTopic ? `${v2Base}/data?topic=${encodeURIComponent(specificTopic)}` : `${v2Base}/data`
      const latestRes = await apiGet(dataUrl)
      const val = latestRes && 'data' in latestRes ? latestRes.data : (latestRes?.payload ?? null)
      return { subscribed: true, appId, topic: rawTopic, channel: rawTopic, data: val, latest: val }
    }
    if (toolName === 'data.unsubscribe') {
      if (!isV2) {
        const key = `${appId}:${rawTopic}`
        dataStreams.get(key)?.abort()
        dataStreams.delete(key)
      }
      return { unsubscribed: true, topic: rawTopic, channel: rawTopic }
    }
    if (toolName === 'data.latest') {
      const dataUrl = specificTopic ? `${v2Base}/data?topic=${encodeURIComponent(specificTopic)}` : `${v2Base}/data`
      const res = await apiGet(dataUrl)
      const val = res && 'data' in res ? res.data : (res?.payload ?? null)
      return { appId, topic: rawTopic, data: val, latest: val }
    }
    if (toolName.startsWith('storage.')) {
      const op = toolName.slice('storage.'.length)
      if (!boundedJson(args)) throw new Error('Storage payload too large')
      const body = {
        op,
        ...(typeof args.key === 'string' && args.key.length > 0 ? { key: args.key } : {}),
        ...(typeof args.prefix === 'string' ? { prefix: args.prefix } : {}),
        ...(args.value !== undefined ? { value: args.value } : {}),
      }
      return apiPost(`${v2Base}/storage`, body)
    }
    if (toolName === 'actions.history') {
      return isV2 ? apiGet(`${v2Base}/actions`) : apiGet(`${sessionPath}/actions`)
    }
    if (toolName === 'agent.ask' || toolName === 'agent.decide') {
      const mode = toolName === 'agent.ask' ? 'ask' : 'decide'
      const rubricSpec = args.rubricSpec ?? args.rubric
      const body = {
        mode,
        ...(typeof args.prompt === 'string' && args.prompt.trim() ? { prompt: args.prompt } : {}),
        ...(rubricSpec && typeof rubricSpec === 'object' ? { rubricSpec } : {}),
      }
      return apiPost(`${v2Base}/agent`, body)
    }
    if (toolName === 'permissions.get') {
      const res = await apiGet(`${v2Base}/permissions`)
      return res?.approved ?? res
    }
    if (toolName === 'permissions.request') {
      const startGen = surfaceGeneration
      const reqJson = JSON.stringify(args.requested ?? {}, null, 2)
      const pendingReq = await apiPost(`${v2Base}/permissions/request`, {
        requested: args.requested,
        reason: args.reason,
      })
      if (pendingReq?.granted === true) {
        return {
          granted: true,
          effectivePermissions: pendingReq.effectivePermissions,
          approvedPermissions: pendingReq.effectivePermissions,
          reloaded: false,
        }
      }
      const money = moneyChoice(args.requested, pendingReq?.effectivePermissions)
      const approved = await confirmHostModal(
        t('appsurf_perm_req_title'),
        `<p>${esc(args.reason || '')}</p><pre class="mec-draft-box text-xs mono">${esc(reqJson)}</pre>${moneyDomainsHtml(esc, money)}`,
        t('appsurf_perm_approve'),
        false,
        startGen,
        dialog => readMoneyDomains(dialog, money),
      )
      let grantId = pendingReq?.grantId
      if (!grantId) {
        const listed = await apiGet(`${v2Base}/permissions`).catch(() => null)
        grantId = (listed?.requests ?? []).find(r => r?.status === 'pending')?.grantId
      }
      if (!approved) {
        const dec = grantId
          ? await apiPost(`${v2Base}/permissions/decide`, {
              grantId,
              approve: false,
              permissions: args.requested,
            }).catch(() => null)
          : null
        const eff = dec?.approvedPermissions ?? pendingReq?.effectivePermissions
        await refreshPendingPermissionBanner()
        return { granted: false, effectivePermissions: eff, approvedPermissions: eff, reloaded: Boolean(dec?.reloaded) }
      }
      const dec = await apiPost(`${v2Base}/permissions/decide`, {
        grantId,
        approve: true,
        permissions: args.requested,
      })
      await saveMoneyDomains(apiPost, appId, money, dec?.approvedPermissions)
      const eff = dec?.approvedPermissions ?? pendingReq?.effectivePermissions
      await refreshPendingPermissionBanner()
      if (dec?.reloaded) void reloadActiveSurface()
      return { granted: true, effectivePermissions: eff, approvedPermissions: eff, reloaded: Boolean(dec?.reloaded) }
    }
    if (toolName === 'sources.read') {
      const query = new URLSearchParams({ sourceId: String(args.sourceId ?? ''), ...(args.limit === undefined ? {} : { limit: String(args.limit) }) })
      return apiGet(`${v2Base}/sources/read?${query}`)
    }
    throw new Error('Unsupported RPC method')
  }

  async function handleActionInvoke({ action, declaration, input, structuredAmount, requestId, digest }) {
    if (!isV2) {
      const result = await apiPost(`${sessionPath}/actions`, { action, input, requestId, digest })
      await loadHistory()
      return result
    }

    const startGen = surfaceGeneration
    const encApp = encodeURIComponent(resolvedAppId())
    const isPaperDecl = Boolean(declaration?.monetary?.tradingMode === 'paper_simulation' || declaration?.monetary?.risk === 'paper_trade')
    const isMoney = !isPaperDecl && Boolean(declaration?.monetary?.involvesMoney || declaration?.monetary?.risk === 'money')
    const v2Body = {
      actionId: action,
      args: input && typeof input === 'object' ? input : {},
      ...(structuredAmount ? { structuredAmount } : {}),
    }
    const v2Res = await apiPost(`/core/apps/v2/${encApp}/actions/invoke`, v2Body)
    if (!v2Res?.outcome) throw new Error(t('package_action_failed'))
    const v2RedLines = Array.isArray(v2Res?.redLines) ? v2Res.redLines
      : (Array.isArray(v2Res?.result?.redLines) ? v2Res.result.redLines : [])
    if (v2Res?.outcome === 'pending_owner_approval' && v2Res.actionLogId) {
      const cur = structuredAmount?.currency ?? declaration?.monetary?.currency ?? '$'
      const maxAct = declaration?.monetary?.maxAmountPerAction != null ? `${cur}${declaration.monetary.maxAmountPerAction}` : '—'
      const maxDay = declaration?.monetary?.maxDailyAmount != null ? `${cur}${declaration.monetary.maxDailyAmount}` : '—'
      const amtObj = v2Res.structuredAmount ?? structuredAmount
      const amountLine = amtObj ? `<div><strong>${esc(amtObj.currency ?? cur)} ${esc(amtObj.amount)}</strong></div>` : ''
      const redLinesHtml = v2RedLines.length
        ? `<div class="sx-action-warnings"><strong>${esc(t('package_red_lines'))}</strong><ul>${v2RedLines.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ul></div>`
        : ''
      const modalTitle = isMoney ? t('appsurf_money_confirm_title') : (declaration?.title || action)
      const modalBody = `
        ${isMoney ? `<div class="badge badge-warn">${esc(t('appsurf_money_live_badge'))}</div>` : ''}
        <div><strong>${esc(declaration?.title || action)}</strong></div>
        ${amountLine}
        ${isMoney ? `<div class="text-xs muted">${esc(t('appsurf_money_limit_note', { maxAction: maxAct, maxDaily: maxDay }))}</div>` : ''}
        ${redLinesHtml}
        <pre class="mec-draft-box text-xs mono">${esc(JSON.stringify(input, null, 2))}</pre>`
      const ok = await confirmHostModal(
        modalTitle,
        modalBody,
        t(v2RedLines.length ? 'package_approve_red_lines' : 'package_approve'),
        Boolean(isMoney || v2RedLines.length),
        startGen,
      )
      const decided = await apiPost(`/core/apps/v2/${encApp}/actions/${encodeURIComponent(v2Res.actionLogId)}/decision`, {
        decision: ok ? 'approve' : 'reject',
        acknowledgedRedLines: ok,
      })
      await loadHistory()
      return {
        actionLogId: v2Res.actionLogId,
        id: v2Res.actionLogId,
        outcome: decided.outcome,
        status: decided.outcome,
        data: decided.data,
        simulatedPaperExecution: Boolean(decided.simulatedPaperExecution),
        ...(decided.reason ? { reason: decided.reason } : {}),
        ...(Array.isArray(decided.redLines) ? { redLines: decided.redLines } : (v2RedLines.length ? { redLines: v2RedLines } : {})),
        ...(decided.outboundIntentId ? { outboundIntentId: decided.outboundIntentId } : {}),
        ...(decided.undoDeadlineMs != null ? { undoDeadlineMs: decided.undoDeadlineMs } : {}),
      }
    }
    await loadHistory()
    return {
      actionLogId: v2Res?.actionLogId,
      id: v2Res?.actionLogId ?? v2Res?.outboundIntentId ?? requestId,
      outcome: v2Res.outcome,
      status: v2Res.outcome,
      data: v2Res?.data,
      simulatedPaperExecution: Boolean(v2Res?.simulatedPaperExecution),
      ...(v2Res?.reason ? { reason: v2Res.reason } : {}),
      ...(v2RedLines.length ? { redLines: v2RedLines } : {}),
      ...(v2Res?.outboundIntentId ? { outboundIntentId: v2Res.outboundIntentId } : {}),
      ...(v2Res?.undoDeadlineMs != null ? { undoDeadlineMs: v2Res.undoDeadlineMs } : {}),
    }
  }

  async function onCoreEvent(ev) {
    if (!current() || !surface) return
    const { type, data } = ev.detail ?? {}
    if (type === 'app.data' && data?.appId === surface.appId) {
      const val = 'data' in data ? data.data : data.payload
      bridge?.pushDataFrame({ ...data, data: val, payload: val })
      return
    }
    const isReload = ['app.reloaded', 'app.updated', 'app.changed', 'app.file_changed', 'surface.updated'].includes(type)
    if (isReload && (!data?.appId || data.appId === surface.appId || data.sessionId === id)) {
      try {
        await hotReload()
      } catch {}
    }
  }
  window.addEventListener('supamec:core-event', onCoreEvent)

  function showStopped() {
    const crashed = stopped === 'repeated_crash'
    const market = !crashed && ctx.settings
    view.innerHTML = `<div style="padding:20px" role="alert">${esc(t('app_stopped_' + stopped))}
      ${crashed || market ? `<button type="button" class="btn-link">${esc(t(crashed ? 'package_enable' : 'settings_market'))}</button>` : ''}</div>`
    const button = view.querySelector('button')
    if (!button) return
    button.onclick = async () => {
      if (!crashed) return ctx.settings('market')
      button.disabled = true
      try {
        await apiPost(`/core/apps/v2/${encodeURIComponent(resolvedAppId())}/lifecycle`, { action: 'enable' })
        await ctx.refresh()
      } catch (err) {
        view.querySelector('[role="alert"]').textContent = err?.message || t('package_grant_failed')
      }
    }
  }

  async function load() {
    view.innerHTML = `<div class="text-xs muted" style="padding:20px" role="status">${esc(t('package_surface_loading'))}</div>`
    try {
      const response = await fetchSurfaceResponse()
      if (!current()) return
      surface = projectSurface(response, resource)
      if (surface.isV2) isV2 = true
      renderTabs()
      refreshBtn.onclick = () => void loadHistory()
      void loadHistory()
      void refreshPendingPermissionBanner()

      const frame = document.createElement('iframe')
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.referrerPolicy = 'no-referrer'
      frame.title = t('package_surface')
      frame.style.width = '100%'
      frame.style.height = '100%'
      frame.style.flex = '1'
      frame.style.minHeight = mobile ? '460px' : '520px'
      frame.style.border = '0'
      frame.src = '/app-sandbox.html'
      view.replaceChildren(frame)

      timer = setTimeout(() => {
        if (!current()) return
        bridge?.close()
        view.innerHTML = `<div style="padding:20px" role="alert">${esc(t('package_surface_failed'))} <button class="btn-link">${esc(t('tree_retry'))}</button></div>`
        view.querySelector('button').onclick = load
      }, 15000)

      bridge = new AppBridge({
        frame,
        active: current,
        surface,
        sessionId: id,
        activeTabId,
        onready() {
          clearTimeout(timer)
          if (surface?.appId) ensureDataSubscription(surface.appId, '*')
        },
        onaction: handleActionInvoke,
        onrpc: handleBridgeRpc,
        ontabselect(tabId) {
          activeTabId = tabId
          renderTabs()
          const tabObj = surface?.tabs?.find(tb => tb.id === tabId)
          if (tabObj && !tabObj.html && resolvedAppId()) {
            void reloadActiveSurface(tabId)
            return true
          }
          return false
        },
        oneditrequest: changeWithChief,
      })
    } catch {
      if (!current()) return
      view.innerHTML = `<div style="padding:20px" role="alert">${esc(t('package_surface_failed'))} <button class="btn-link">${esc(t('tree_retry'))}</button></div>`
      view.querySelector('button').onclick = load
      // Opening an app whose files changed stops it. The refreshed row then carries the reason.
      void ctx.refresh()
    }
  }

  if (stopped) showStopped()
  else void load()
  return { close, current: () => current() && isEn() === lang }
}
