import { isEn, t } from './i18n.js'
import { AppBridge, boundedJson, projectSurface } from './app-bridge.js'

export const hasAppSurface = session => typeof session?.surface === 'string' && session.surface.startsWith('ui://')

const statusTone = { pending: 'badge-warn warn', approved: 'badge-green mint', rejected: 'badge-neutral gray', blocked: 'badge-warn warn' }
const string = value => typeof value === 'string'
const validId = id => string(id) && id.length > 0 && id.length <= 256 && id !== '.' && id !== '..'
const validResult = row => validId(row?.id) && string(row.status) && Object.hasOwn(statusTone, row.status) &&
  Array.isArray(row.redLines) && row.redLines.every(string) &&
  (row.reason === undefined || string(row.reason)) && (row.receipt === undefined || string(row.receipt))

function historyRows(items) {
  const ids = new Set()
  if (!Array.isArray(items)) throw Error('Invalid history')
  for (const row of items) {
    if (!validResult(row) || ids.has(row.id) || !string(row.action) || !Number.isFinite(row.createdAt) ||
        !row.input || Object.getPrototypeOf(row.input) !== Object.prototype || !boundedJson(row.input)) throw Error('Invalid action')
    ids.add(row.id)
  }
  return items.sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending') || b.createdAt - a.createdAt)
}

function actionInput(esc, payload, input, kind) {
  const raw = `<div dir="ltr" class="mec-draft-box sx-action-input m-draft-preview m-pre">${esc(payload)}</div>`
  if (kind !== 'order') return raw
  const { symbol, side, quantity, limitPrice } = input
  if (!['buy', 'sell'].includes(side) || !Number.isSafeInteger(quantity) || !Number.isFinite(limitPrice) ||
      !string(symbol) || Object.keys(input).length !== 4) return raw
  return `<div class="mec-draft-box m-draft-preview row-wrap m-wrap">
    <strong>${t('order_side_' + side)} <bdi>${esc(symbol)}</bdi></strong>
    <span>${t('order_units')} <bdi>${quantity}</bdi></span>
    <span>${t('order_price')} <bdi>${limitPrice}</bdi></span>
  </div><details class="text-xs"><summary>${t('order_details')}</summary>${raw}</details>`
}

function warning(esc, code) {
  const message = code === 'business_write' ? t('scenario_write_warning')
    : code === 'sensitive_disclosure' ? t('scenario_disclosure_warning') : ''
  return `<li>${message} <code>${esc(code)}</code></li>`
}

function actionCard(esc, row, declaration) {
  const { action, status, input, redLines, reason, receipt, createdAt } = row
  const review = status === 'pending' && declaration
  const description = !declaration ? 'package_history_only' : declaration.kind === 'order' ? 'package_order' : 'package_simulation'
  const time = new Date(createdAt).toLocaleString(isEn() ? 'en-US' : 'zh-CN')
  const payload = JSON.stringify(input, null, 2).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16))
  const warnings = redLines.length ? `
    <div class="sx-action-warnings m-draft-preview">
      <strong>${t('package_red_lines')}</strong>
      <ul>${redLines.map(code => warning(esc, code)).join('')}</ul>
      ${review ? `<label><input type="checkbox" autocomplete="off" data-ack> ${t('package_acknowledge')}</label>` : ''}
    </div>` : ''
  return `<article data-host-action class="mec-focus-card m-card ${review ? 'sx-suggest focus' : ''}">
    <div class="row-wrap m-wrap"><span class="badge m-badge ${statusTone[status]}">${t('package_' + status)}</span>
      <strong>${declaration?.kind === 'order' ? t('order_ref') + ' · ' : ''}<bdi>${esc(action)}</bdi></strong>
      <small class="muted">${esc(time)}</small></div>
    <div class="text-xs muted">${t(description)}</div>
    ${actionInput(esc, payload, input, declaration?.kind)}
    ${reason ? `<div class="text-xs m-pre">${esc(reason)}</div>` : ''}
    ${warnings}
    ${receipt ? `<div class="text-xs m-pre">${t(declaration ? 'package_receipt' : 'package_app_receipt')} · ${esc(receipt)}</div>` : ''}
    ${review ? `<div class="between sx-decisions m-wrap">
      <button type="button" class="btn-pill m-btn soft" data-reject>${t('conv_reject')}</button>
      <button type="button" class="btn-ink m-btn ink" data-approve ${redLines.length ? 'disabled' : ''}>${t(redLines.length ? 'package_approve_red_lines' : 'package_approve')}</button>
    </div>` : ''}
  </article>`
}

export function mountSessionSurface(root, session, { ui, apiGet, apiPost, esc, mobile = false }) {
  const { id, owner, surface: resource } = session
  const path = '/core/sessions/' + encodeURIComponent(id)
  const lang = isEn()
  let bridge, timer, surface, closed = false
  let historyRevision = 0
  const deciding = new Set()
  const current = () => !closed && root.isConnected && ui.data?.connection?.mode === 'local' &&
    (mobile || ui.route === 'view:' + id) &&
    ui.data.can?.sessions === true && ui.data.workspace.sessions.some(s => s.id === id && s.owner === owner && s.surface === resource)
  const close = () => {
    closed = true
    clearTimeout(timer)
    bridge?.close()
    root.replaceChildren()
  }
  if (!current()) {
    root.textContent = t('package_surface_owner')
    return { close, current }
  }

  root.innerHTML = `
    ${mobile ? `<div class="m-wrap"><span class="m-badge warn">${t('conv_surface')}</span><small class="muted">${t('conv_sandbox')}</small></div>` : ''}
    <div class="sx-webframe m-card" data-view></div>
    <section class="sx-actions" data-history hidden>
      <div class="between m-wrap">
        <strong>${t('package_history')}</strong>
        <button type="button" class="btn-link m-btn-link" data-refresh>${t('package_refresh')}</button>
      </div>
      <div role="alert" data-error hidden></div>
      <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:10px;margin-top:10px" data-actions></div>
    </section>`
  const view = root.querySelector('[data-view]')
  const history = root.querySelector('[data-history]')
  const list = root.querySelector('[data-actions]')
  const error = root.querySelector('[data-error]')
  const refresh = root.querySelector('[data-refresh]')

  function showError(key) {
    error.hidden = !key
    error.textContent = key ? t(key) : ''
  }

  function render(rows) {
    list.innerHTML = rows.map(row => actionCard(esc, row, surface.actions.find(a => a.id === row.action))).join('') ||
      `<div class="text-xs muted">${t('package_empty')}</div>`
    list.querySelectorAll('[data-host-action]').forEach((card, index) => {
      const approve = card.querySelector('[data-approve]')
      if (!approve) return
      const row = rows[index]
      const reject = card.querySelector('[data-reject]')
      const ack = card.querySelector('[data-ack]')
      if (ack) ack.checked = false
      const sync = () => {
        reject.disabled = deciding.has(row.id)
        if (ack) ack.disabled = reject.disabled
        approve.disabled = reject.disabled || (row.redLines.length > 0 && !ack.checked)
      }
      sync()
      ack?.addEventListener('change', sync)
      const decide = async decision => {
        if (!current() || !card.isConnected || deciding.has(row.id)) return
        const acknowledgedRedLines = decision === 'approve' && row.redLines.length > 0
        if (acknowledgedRedLines && !ack.checked) return
        deciding.add(row.id)
        sync()
        showError()
        let result
        try {
          result = await apiPost(path + '/actions/' + encodeURIComponent(row.id) + '/decision', { decision, acknowledgedRedLines })
          if (!validResult(result) || result.id !== row.id) throw Error('Unexpected decision')
        } catch {
          return loadHistory('package_action_failed')
        } finally {
          deciding.delete(row.id)
        }
        if (!current()) return
        if (!card.isConnected || refresh.disabled) return loadHistory(undefined, result)
        Object.assign(row, { status: result.status, reason: result.reason, receipt: result.receipt, redLines: result.redLines })
        render(rows)
      }
      reject.onclick = () => decide('reject')
      approve.onclick = () => decide('approve')
    })
  }

  async function loadHistory(notice, result) {
    if (!current() || !surface.actions.length) return
    const revision = ++historyRevision
    history.hidden = false
    refresh.disabled = true
    try {
      const { items } = await apiGet(path + '/actions')
      if (!current() || historyRevision !== revision) return
      const rows = historyRows(items)
      const submitted = result && rows.find(row => row.id === result.id)
      if (submitted && submitted.status === result.status && result.receipt !== undefined) submitted.receipt = result.receipt
      render(rows)
      showError(result && !submitted ? 'package_action_failed' : notice)
    } catch {
      if (!current() || historyRevision !== revision) return
      list.replaceChildren()
      showError('package_history_failed')
    } finally {
      if (historyRevision === revision) refresh.disabled = false
    }
  }

  function unavailable() {
    if (!current()) return
    clearTimeout(timer)
    bridge?.close()
    view.innerHTML = `<div role="alert">${t('package_surface_failed')} <button class="btn-link m-btn-link">${t('tree_retry')}</button></div>`
    view.querySelector('button').onclick = load
  }

  async function load() {
    historyRevision++
    history.hidden = true
    list.replaceChildren()
    view.innerHTML = `<div class="text-xs muted" role="status">${t('package_surface_loading')}</div>`
    try {
      const response = await apiGet(path + '/surface')
      if (!current()) return
      surface = projectSurface(response, resource)
      refresh.onclick = () => loadHistory()
      void loadHistory()
      const frame = document.createElement('iframe')
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.referrerPolicy = 'no-referrer'
      frame.title = t('package_surface')
      frame.width = '100%'
      frame.height = mobile ? '460' : '320'
      frame.style.border = '0'
      frame.src = '/app-sandbox.html'
      view.append(frame)
      timer = setTimeout(unavailable, 15000)
      bridge = new AppBridge({
        frame, active: current, surface, sessionId: id,
        onready() {
          clearTimeout(timer)
          view.querySelector('[role="status"]')?.remove()
        },
        async onaction(body) {
          if (!current()) throw Error('Session unavailable')
          try {
            const result = await apiPost(path + '/actions', body)
            if (!validResult(result)) throw Error('Unexpected action')
            await loadHistory(undefined, result)
            return result
          } catch (err) {
            await loadHistory('package_action_failed')
            throw err
          }
        },
      })
    } catch {
      unavailable()
    }
  }

  void load()
  return { close, current: () => current() && isEn() === lang }
}
