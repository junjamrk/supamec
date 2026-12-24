import { moneyChoice, saveMoneyDomains, tickedDomains } from './app-approval.js'
import { renderInspectDetailsHtml } from './app-store-ui.js'
import { renderAppPreviewCardHtml } from './chief-stream.js'
import { t } from './i18n.js'

/** Cards under the chief's messages about a finished app: the page, what it asks for, and the owner's decision. */
export function createChiefAppCards({ esc, apiGet, apiPost, changed }) {
  const loaded = new Map() // previewUrl -> the preview, null while loading, false once there is nothing left to show

  function load(url) {
    if (loaded.has(url)) return loaded.get(url)
    loaded.set(url, null)
    void read(url).then(
      preview => loaded.set(url, preview),
      () => loaded.set(url, false),
    ).then(changed)
    return null
  }

  /** `money` keeps the owner's ticks, because the chief's page is drawn again whenever something changes. */
  async function read(url) {
    const preview = await apiGet(url.replace(/^\/api\//u, '/core/'))
    const { appId, approval } = preview
    if (!approval) return preview
    if (approval.kind === 'install') return { ...preview, money: moneyChoice(approval.permissions) }
    const { approved, requests } = await apiGet(`/core/apps/v2/${encodeURIComponent(appId)}/permissions`)
    return {
      ...preview, money: moneyChoice(approval.permissions, approved),
      reason: requests.find(r => r.grantId === approval.grantId)?.reason,
    }
  }

  function html({ appPreview }, sessions = []) {
    if (!appPreview) return ''
    const { appId, name, description, tabs, previewUrl } = appPreview
    const preview = load(previewUrl)
    if (!preview) return ''
    const { approval, money, reason } = preview
    const app = sessions.find(s => s.kind === 'app' && s.packId === appId)
    const button = (name, label, style) => `<button type="button" class="${style}" data-app-decision="${name}" data-preview-url="${esc(previewUrl)}">${esc(t(label))}</button>`
    return renderAppPreviewCardHtml({ appId, title: name, summary: description, tabs, previewHtml: preview.previewHtml }, esc, {
      corner: !approval && app
        ? `<button type="button" class="btn-ink-sm" data-sx-session="${esc(app.id)}">${esc(t('chief_app_preview_open'))} →</button>` : '',
      below: approval ? `<div data-app-approval="${esc(previewUrl)}">
        ${reason ? `<div class="text-xs">${esc(reason)}</div>` : ''}
        ${renderInspectDetailsHtml(esc, { rawPermissions: approval.permissions, actions: approval.actions, digest: approval.snapshotSha256 }, money)}
        <div class="row" style="gap:8px;justify-content:flex-end">
          ${button('decline', 'appsurf_perm_deny', 'btn-link')}
          ${button('approve', approval.kind === 'install' ? 'store_approve_install_btn' : 'appsurf_perm_approve', 'btn-ink-sm')}
        </div></div>` : '',
    })
  }

  function markMoney(previewUrl, name, ticked) {
    const domain = loaded.get(previewUrl)?.money?.domains.find(d => d.name === name)
    if (domain) domain.ticked = ticked
  }

  async function decide(previewUrl, approve) {
    const { appId, approval, money } = loaded.get(previewUrl) || {}
    if (!approval) return
    const app = `/core/apps/v2/${encodeURIComponent(appId)}`
    try {
      if (approval.kind === 'update') {
        const { approvedPermissions } = await apiPost(`${app}/permissions/decide`, { grantId: approval.grantId, approve })
        if (approve) await saveMoneyDomains(apiPost, appId, money, approvedPermissions)
      } else {
        await apiPost(`${app}/lifecycle`, approve
          ? { action: 'enable', approvedDigest: approval.snapshotSha256, moneyDomains: tickedDomains(money) }
          : { action: 'uninstall' })
      }
    } finally {
      loaded.delete(previewUrl)
    }
  }

  /** The newest message about an app carries its card. Older ones describe a version that is gone. */
  function newestOnly(messages) {
    const newest = new Map(messages.filter(m => m.appPreview).map(m => [m.appPreview.appId, m.id]))
    return message => newest.get(message.appPreview?.appId) === message.id
  }

  return { html, decide, markMoney, newestOnly }
}
