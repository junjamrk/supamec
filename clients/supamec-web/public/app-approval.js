import { t } from './i18n.js'

/** What the owner decides besides yes or no: money domains, a change of publisher, and what happens to stored data. */

const enc = encodeURIComponent
const covers = (pattern, domain) => pattern === domain ||
  (pattern.startsWith('*.') && (domain === pattern.slice(2) || domain.endsWith(pattern.slice(1))))
const coversAny = (pattern, domains = []) => domains.some(domain => covers(pattern, domain))

/** A catalog entry without its manifest names domains only in its summary lines. */
export function requestedDomains(permissions) {
  const domains = Array.isArray(permissions)
    ? permissions.map(line => /^(?:network|egress):(.+)$/u.exec(line)?.[1]).filter(Boolean)
    : permissions?.egressDomains ?? []
  return [...new Set(domains)]
}

/**
 * One choice per domain in `requested`. What the app itself lists as money is locked. `approved` is what an installed
 * app already has: its marks start ticked, and marks on domains not shown here are `kept`.
 */
export function moneyChoice(requested, approved, declared = requested) {
  const names = requestedDomains(requested)
  const marked = approved?.moneyDomains
  return {
    domains: names.map(name => {
      const locked = coversAny(name, declared?.moneyDomains)
      return { name, locked, ticked: locked || coversAny(name, marked) }
    }),
    kept: (approved?.egressDomains ?? []).filter(name => !names.includes(name) && coversAny(name, marked)),
  }
}

export const tickedDomains = choice => choice.domains.filter(d => d.ticked).map(d => d.name)

export function moneyDomainsHtml(esc, choice) {
  if (!choice.domains.length) return ''
  return `<div class="stack-sm" data-money-domains>
    ${choice.domains.map(d => `<label class="row text-xs" style="gap:6px">
      <input type="checkbox" data-money-domain="${esc(d.name)}" ${d.ticked ? 'checked' : ''} ${d.locked ? 'disabled' : ''}>
      <span><code>${esc(d.name)}</code> · ${esc(t('app_money_domain'))}</span></label>`).join('')}
    <div class="text-xs muted">${esc(t('app_money_note'))}</div>
  </div>`
}

/** Copies the ticks in `root` back into the choice they were drawn from. */
export function readMoneyDomains(root, choice) {
  const boxes = [...root.querySelectorAll('[data-money-domain]')]
  for (const domain of choice.domains) {
    domain.ticked = domain.locked || Boolean(boxes.find(box => box.dataset.moneyDomain === domain.name)?.checked)
  }
  return choice
}

/** Replaces the marks when the owner ticked other domains than Core holds. `approved` is what the app may do now. */
export async function saveMoneyDomains(apiPost, appId, choice, approved) {
  const allowed = approved?.egressDomains ?? []
  const domains = allowed.filter(name => choice.kept.includes(name) || tickedDomains(choice).includes(name))
  const held = allowed.filter(name => coversAny(name, approved.moneyDomains))
  if (domains.join() === held.join()) return
  await apiPost(`/core/apps/v2/${enc(appId)}/permissions/money-domains`, { domains })
}

export const publisherWarningHtml = (esc, message) => message ? `<strong style="color:#E04F33">${esc(message)}</strong>` : ''

/** The approved permissions of an app that is already here. */
export async function installedPermissions(apiGet, appId) {
  try {
    return (await apiGet(`/core/apps/v2/${enc(appId)}`)).approvedPermissions
  } catch (error) {
    if (error?.status === 404) return undefined
    throw error
  }
}

/**
 * Installs from a review dialog. When Core answers that the package is by another publisher, the dialog says so, and
 * only a second submit accepts that key. An app the owner made cannot be replaced, so there is no second submit.
 */
export function packageInstaller({ apiPost, esc }, form, choice) {
  const button = form.querySelector('button[type="submit"]')
  const alert = form.querySelector('[role="alert"]')
  let publisherKeyId = null
  return async payload => {
    button.disabled = true
    alert.textContent = ''
    readMoneyDomains(form, choice)
    try {
      const { install } = await apiPost('/core/apps/registry/install', {
        ...payload,
        moneyDomains: tickedDomains(choice),
        ...(publisherKeyId && {
          acceptedPublisher: { publisherKeyId, keepData: form.querySelector('[data-keep-publisher-data]').checked },
        }),
      })
      await saveMoneyDomains(apiPost, install.appId, choice, install.approvedPermissions)
      return true
    } catch (error) {
      if (error?.body?.code !== 'publisher_changed') {
        alert.textContent = error?.message || t('package_grant_failed')
        button.disabled = false
        return false
      }
      const known = error.body.knownKeyId !== null
      publisherKeyId = known ? error.body.publisherKeyId : null
      form.querySelector('[data-publisher-change]').innerHTML = `
        ${publisherWarningHtml(esc, error.message)}
        ${known ? `<div>${esc(t('app_publisher_note'))}</div>
          <label class="row" style="gap:6px"><input type="checkbox" data-keep-publisher-data> <span>${esc(t('app_publisher_keep_data'))}</span></label>` : ''}`
      if (known) button.textContent = t('app_publisher_accept')
      button.disabled = !known
      return false
    }
  }
}
