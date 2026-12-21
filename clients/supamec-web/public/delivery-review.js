import { t } from './i18n.js'
import { settingsModal } from './settings-ui.js'

export function deliveryDialog(esc, { recipient, text, source }, risks) {
  const warning = risks.length ? `<div class="sx-action-warnings">
    <strong>${t('delivery_check')}</strong>
    <ul>${risks.map(hit => `<li>${esc(hit.reason)}</li>`).join('')}</ul>
    <label><input type="checkbox" data-ack> ${t('delivery_ack')}</label></div>` : ''
  const modal = settingsModal(t('delivery_review') + ' · ' + esc(recipient), `
    <div class="text-xs muted">${source ? esc(source) + ' · ' : ''}${t('delivery_owner')}</div>
    <div class="mec-draft-box m-pre">${esc(text)}</div>
    ${warning}
    <div role="alert" class="text-xs"></div>
    <div class="modal-foot">
      <button type="button" data-reject class="btn-pill">${t('session_cancel')}</button>
      <button type="submit" class="btn-ink" data-approve ${warning ? 'disabled' : ''}>${t('delivery_submit')}</button>
    </div>`)
  modal.classList.add('sx-delivery-review')
  const form = modal.querySelector('form')
  const ack = modal.querySelector('[data-ack]')
  const submit = modal.querySelector('[data-approve]')
  const cancel = modal.querySelector('[data-reject]')
  const close = modal.querySelector('[data-close]')
  cancel.addEventListener('click', () => modal.close())
  return { modal, form, ack, submit, cancel, close }
}

export function confirmTaskReply(esc, risks, reply) {
  const { modal, form, ack, submit } = deliveryDialog(esc, reply, risks)
  return new Promise(resolve => {
    let approved = false
    ack?.addEventListener('change', () => { submit.disabled = !ack.checked })
    form.addEventListener('submit', event => {
      event.preventDefault()
      if (!ack?.checked || submit.disabled || !modal.open) return
      approved = true
      modal.close()
    })
    modal.addEventListener('close', () => resolve(approved), { once: true })
  })
}
