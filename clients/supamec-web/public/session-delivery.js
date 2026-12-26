import { askPrivately } from './data/chief.js'
import { t } from './i18n.js'
import { deliveryDialog } from './delivery-review.js'
import { replyWarnings } from './data/outbound.js'

const enc = encodeURIComponent

function activeRoom(ctx, session) {
  const { ui, state } = ctx
  return ui.data.connection?.mode === 'local' && ui.route === 'view:' + session.id &&
    state.room?.id === session.id && state.room.owner === session.owner
}

function manualDraft(draft) {
  return draft?.state === 'draft' && draft.id && draft.version > 0 && !draft.undo &&
    (draft.level === 'ask' || draft.level === 'draft')
}

function matchesReply(session, { messages, delivery, replyRevision }) {
  if (!replyRevision || replyRevision !== session.replyRevision) return false
  const original = session.delivery
  const last = messages?.at(-1)?.id
  if (last !== session.messages?.at(-1)?.id) return false
  if (!original) return !delivery
  return manualDraft(original) && manualDraft(delivery) && delivery.id === original.id &&
    delivery.version === original.version && delivery.level === original.level &&
    delivery.text === original.text && delivery.channel === original.channel && delivery.messageId === original.messageId &&
    (!delivery.messageId || delivery.messageId === last)
}

async function replyCurrent(ctx, session) {
  if (!activeRoom(ctx, session)) return false
  const latest = await ctx.apiGet('/core/sessions/' + enc(session.id))
  return activeRoom(ctx, session) && latest.session.id === session.id && latest.session.owner === session.owner &&
    latest.session.canDeliver && latest.session.level !== 'observe' && matchesReply(session, latest) &&
    matchesReply(session, ctx.state.room.session)
}

export async function reviseDelivery(ctx, session, { text, instruction }) {
  if (!text.trim()) throw Error(t('session_draft_empty'))
  const question = t('mac_room_rewrite').replace(/\{(instruction|draft)\}/g, (_, key) => key === 'draft' ? text : instruction)
  if (question.length > 4000) throw Error(t('mac_room_replyLimit'))
  if (!manualDraft(session.delivery) || !activeRoom(ctx, session)) throw Error(t('delivery_changed'))
  const answer = (await askPrivately(ctx.apiPost, question, session.streams[0])).trim()
  if (answer.length > 4000) throw Error(t('mac_room_replyLimit'))
  if (!await replyCurrent(ctx, session)) throw Error(t('delivery_changed'))
  return answer
}

export async function reviewDelivery(ctx, session, text, done, existing) {
  const { apiPost, esc, ui } = ctx
  const room = ctx.state.room
  if (!await replyCurrent(ctx, session)) throw Error(t('delivery_changed'))
  if (room !== ctx.state.room || room.review || ui.data.meta?.frozen) throw Error(t('conv_blocked'))
  const path = '/core/sessions/' + enc(session.id) + '/deliveries'
  const draft = existing ?? await apiPost(path, { text, requestId: crypto.randomUUID(), replyRevision: session.replyRevision })
  if (!manualDraft(draft) || !Array.isArray(draft.redLines) ||
    (!existing && (draft.channel || draft.messageId || draft.id === session.delivery?.id))) throw Error(t('delivery_changed'))
  const decide = (decision, acknowledgedRedLines = false) =>
    apiPost(path + '/' + enc(draft.id) + '/decision', { decision, version: draft.version, acknowledgedRedLines })
  function discard() {
    if (!existing && ctx.ws.sessions.some(s => s.id === session.id && s.owner === session.owner) &&
      ui.data.connection?.mode === 'local') return decide('reject')
  }
  if (room !== ctx.state.room || !activeRoom(ctx, session) || room.review) return discard()
  const { modal, form, ack, submit, cancel, close } = deliveryDialog(esc, {
    recipient: session.name, source: session.source, text: draft.text,
  }, replyWarnings(draft.redLines))
  modal.dataset.delivery = draft.id
  room.review = modal
  let pending = false
  let reviewed = false
  ack?.addEventListener('change', () => { submit.disabled = pending || !ack.checked })
  modal.addEventListener('cancel', event => { if (pending) event.preventDefault() })
  modal.addEventListener('close', () => {
    if (room.review === modal) room.review = undefined
    if (!reviewed && !pending) void ctx.run(discard)
  }, { once: true })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (pending || reviewed || (ack && !ack.checked)) return
    pending = submit.disabled = cancel.disabled = close.disabled = true
    try {
      if (!await replyCurrent(ctx, session) || room.review !== modal || !modal.open || ui.data.meta?.frozen) {
        form.querySelector('[role="alert"]').textContent = t('delivery_changed')
        return
      }
      if (ack && !ack.checked) return
      const result = await decide('approve', !!ack?.checked)
      reviewed = true
      if (result.id !== draft.id || result.version !== draft.version || result.state !== 'confirmed' || result.evidence !== 'read_back' ||
          result.text !== draft.text || typeof result.receipt !== 'string' || !result.receipt.trim()) {
        form.querySelector('[role="alert"]').textContent = t(result.state === 'denied' ? 'conv_blocked' : 'delivery_unknown')
        return
      }
      modal.close()
      await done()
    } catch (error) {
      form.querySelector('[role="alert"]').textContent = error.status === 409 ? t('delivery_changed') : t('delivery_unknown')
    } finally {
      pending = cancel.disabled = close.disabled = false
    }
  })
}

const settleActions = { sent: 'mark_sent', drop: 'abandon', again: 'resend' }
/** Core's refusals by code. `conflict`: the source could not be asked, so nothing was sent again. */
const settleRefusals = { conflict: 'source', invalid_state: 'settled', not_found: 'settled' }

/**
 * Settles a message that may or may not have arrived. Sending again only puts the text back in front of the owner: on
 * the draft Core made when it can still be sent, otherwise in the message box (`putBack`, without the
 * twin's mark that sending adds).
 */
export async function settleSend({ apiGet, apiPost }, session, { id, text }, choice) {
  if (choice === 'again' && session.sessionLevel === 0) return { key: 'send_refused_observe', refused: true }
  let result
  try {
    result = await apiPost('/core/intents/' + enc(id) + '/resolve', { action: settleActions[choice] })
  } catch (error) {
    return { key: 'send_refused_' + (settleRefusals[error.body?.code] ?? 'failed'), refused: true }
  }
  if (result.action === 'abandon') return { key: 'send_settled_dropped' }
  if (result.action === 'mark_sent') return { key: choice === 'again' ? 'send_settled_arrived' : 'send_settled_sent' }
  const path = '/core/sessions/' + enc(session.id)
  const draft = result.intent
  const latest = await apiGet(path).catch(() => null)
  const card = latest?.delivery
  if (card?.id === draft.idempotencyKey && (!card.messageId || card.messageId === latest.messages.at(-1)?.id)) {
    return { key: 'send_settled_card' }
  }
  await apiPost(path + '/deliveries/' + enc(draft.idempotencyKey) + '/decision', { decision: 'reject', version: draft.draftRevision }).catch(() => null)
  return { key: 'send_settled_box', putBack: draft.op.text ?? text }
}

export async function decideCard(ctx, session, decision, continuousMs) {
  if (!activeRoom(ctx, session)) throw Error(t('conv_blocked'))
  const { id, version } = session.delivery
  const path = '/core/sessions/' + enc(session.id) + '/deliveries/' + enc(id) + '/decision'
  return ctx.apiPost(path, { decision, version, continuousMs })
}

// An action can be visible at the bottom of a clipped or covered card even when the
// message above it cannot be read. Check each required part against the scrollport.
function inView(element) {
  const { x, y, width, height } = element.getBoundingClientRect()
  if (!(width > 0 && height > 0) || element.checkVisibility?.({ opacityProperty: true }) === false) return false
  const hit = (dx, dy) => element.contains(document.elementFromPoint(x + dx, y + dy))
  const inset = Math.min(12, width / 2)
  return hit(width / 2, height / 2) && hit(inset, 2) && hit(width - inset, 2) &&
    hit(inset, height - 2) && hit(width - inset, height - 2)
}

export function bindVisibleCard(ctx, root, session) {
  const card = root.querySelector('.sx-undo-card')
  const remaining = card?.querySelector('.mono')
  const message = card?.querySelector('.mec-draft-box')
  const bar = card?.querySelector('.sx-undo-bar > span')
  const cancel = card?.querySelector('[data-conv="undo"]')
  const heading = card?.querySelector('strong')
  if (!card || !remaining || !message?.textContent.trim() || !bar || !cancel) return
  function visible() {
    if (ctx.ui.data.meta?.frozen || ctx.ui.privacy || document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return false
    return !cancel.disabled && inView(remaining) && inView(message) && inView(cancel)
  }
  // Core counts an automatic send in real time, so the card keeps its own deadline and keeps
  // showing the truth while it is behind another window.
  let clock
  function paint(remainingMs, total) {
    const seconds = Math.max(0, Math.ceil(remainingMs / 1000))
    remaining.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    bar.style.width = Math.min(100, remainingMs * 100 / (total || 1)) + '%'
    bar.style.animation = 'none'
  }
  // 卡片只照 Core 说的写：counting 按真实时间走，不论这张卡能不能上报可见时长；
  // 只有 waiting 的计时才真的靠本人看着；到了 0:00 也可能还在等来源恢复，没发出去之前都能撤回。
  let phase = session.undo.phase
  function show(undo) {
    const total = undo.remainingMs + undo.visibleMs
    phase = undo.phase
    clock = undo.phase === 'counting' ? { deadline: performance.now() + undo.remainingMs, total } : undefined
    paint(undo.remainingMs, total)
    if (undo.phase !== 'closed') return
    if (heading) heading.textContent = t('conv_undo_expired')
    cancel.disabled = true
  }
  const draft = session.delivery
  const last = session.messages.at(-1)
  show(session.undo)
  // Only a card the owner can actually read, on the message being answered, may report visible time.
  const reports = activeRoom(ctx, session) && session.canDeliver && !session.muted && session.sessionLevel !== 0 &&
    draft.state === 'draft' && draft.channel === 'needs' && draft.level === 'auto_undo' && !draft.redLines.length &&
    Boolean(last) && !last.mine && last.id === draft.messageId && ['waiting', 'counting'].includes(phase)
  if (!reports && phase === 'waiting') remaining.textContent = t('delivery_paused')
  if (!reports && !clock) return
  const listeners = new AbortController()
  let visibleSince
  let lastCheck = 0
  let nextPulse = 0
  let pending = false
  function interrupt() {
    visibleSince = undefined
    nextPulse = 0
  }
  async function pulse(continuousMs) {
    pending = true
    try {
      const next = await decideCard(ctx, session, 'visible', continuousMs)
      if (!card.isConnected) return
      if (next.id !== draft.id || next.version !== draft.version || next.level !== 'auto_undo' ||
        next.state !== 'draft' || !next.undo || next.undo.phase === 'closed') {
        listeners.abort()
        await ctx.reloadSession()
        return
      }
      show(next.undo)
    } catch {
      interrupt()
      nextPulse = performance.now() + 1800
      // 只有 Core 报 waiting 时计时才真的停着；自动发送按真实时间走，撤回时间已过也不是暂停。
      if (phase === 'waiting' && card.isConnected) remaining.textContent = t('delivery_paused')
    } finally {
      pending = false
    }
  }
  function observe() {
    if (listeners.signal.aborted) return
    if (!card.isConnected) return listeners.abort()
    const now = performance.now()
    if (clock) paint(Math.max(0, clock.deadline - now), clock.total)
    const readable = visible()
    if (!readable || now - lastCheck > 1000) interrupt()
    lastCheck = now
    if (readable && reports) {
      visibleSince ??= now
      if (!pending && now >= nextPulse) {
        nextPulse = now + 1800
        void pulse(Math.min(4000, Math.floor(now - visibleSince)))
      }
    }
    if (!listeners.signal.aborted) setTimeout(observe, 200)
  }
  const options = { signal: listeners.signal }
  window.addEventListener('blur', interrupt, options)
  window.addEventListener('pagehide', interrupt, options)
  document.addEventListener('visibilitychange', interrupt, options)
  document.addEventListener('scroll', () => { if (!visible()) interrupt() }, { ...options, capture: true })
  observe()
}
