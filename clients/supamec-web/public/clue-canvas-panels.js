import { isEn, t } from './i18n.js'
import { topologicalOrder } from './clue-canvas-layout.js'

/**
 * Dialogs, card inspector, causal line editor, frame merge/attach controls,
 * and hold-banner helper for the Production Causal Clue Canvas (`C5`, `C7`, `C8`, `G1`).
 */

export const LINE_KINDS = () => ({
  wait: t('clue_kind_wait'),
  order: t('clue_kind_order'),
  conflict: t('clue_kind_conflict'),
})

export const LINE_EFFECTS = () => ({
  wait: t('clue_effect_wait'),
  order: t('clue_effect_order'),
  conflict: t('clue_effect_conflict'),
})

export function formatCanvasDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleString(isEn() ? 'en-US' : 'zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

export function cardPersonName(card) {
  return card?.person?.name || (isEn() ? 'Unassigned' : '未指定')
}

export function cardStatusTuple(board, card) {
  const hasConflict = board.needsOwner?.includes(card.id) &&
    board.lines?.some(l => l.kind === 'conflict' && (l.from === card.id || l.to === card.id) &&
      board.cards.find(x => x.id === (l.from === card.id ? l.to : l.from))?.state !== 'done')
  if (card.state === 'done' || card.readiness === 'done') return ['done', t('rtui_done')]
  if (hasConflict) return ['error', t('clue_conflict_tag')]
  if (card.readiness === 'waiting') return ['waiting', t('clue_waiting')]
  if (board.needsOwner?.includes(card.id)) return ['ask', t('clue_filter_needs')]
  if (card.readiness === 'paused' || card.state === 'snoozed') return ['muted', t('macDeskSnoozed')]
  if (card.state === 'waiting_other') return ['muted', t('desk_stage_waiting')]
  return ['ready', t('clue_ready')]
}

export function dialogHeaderHtml(title, esc) {
  return `<div class="tc-dialog-top"><h2 id="tc-caption">${esc(title)}</h2>
    <button type="button" data-op="close" class="tc-icon" aria-label="${esc(t('settings_close'))}">✕</button></div>`
}

export function cardDetailDialogHtml(board, card, esc) {
  const titleOf = id => board.cards.find(c => c.id === id)?.title ?? (isEn() ? 'Prerequisite' : '前件')
  const currentFrame = board.frames.find(f => f.cards.includes(card.id))
  const otherFrames = board.frames.filter(f => f.id !== currentFrame?.id)
  const due = formatCanvasDate(card.scheduledAt ?? card.dueAt)
  const waitBlockers = (card.waitingFor ?? []).map(fromId => `
    <div class="tc-hold-banner" data-hold-from="${esc(fromId)}">
      <span><strong>${esc(t('clue_hold_banner', { title: titleOf(fromId) }))}</strong></span>
      <button type="button" class="tc-btn tc-remove" data-op="quick-unlink" data-from="${esc(fromId)}" data-to="${esc(card.id)}">${esc(t('clue_remove_line'))}</button>
    </div>`).join('')

  const conflictLine = board.lines?.find(l => l.kind === 'conflict' && (l.from === card.id || l.to === card.id))
  const pausedHold = card.pausedBecause ? `
    <div class="tc-hold-banner">
      <span><strong>${esc(t('clue_hold_conflict', { reason: card.pausedBecause }))}</strong></span>
      ${conflictLine ? `<button type="button" class="tc-btn tc-remove" data-op="quick-unlink" data-from="${esc(conflictLine.from)}" data-to="${esc(conflictLine.to)}" data-kind="conflict">${esc(t('clue_remove_line'))}</button>` : ''}
    </div>` : ''

  const reschedules = (card.scheduleChanges ?? []).map(s => `
    <div class="tc-resched-banner">
      <span>${esc(t('clue_reschedule_badge', { date: formatCanvasDate(s.current) }))} (${esc(titleOf(s.from))})</span>
      <button type="button" class="tc-btn" data-op="ack-schedule" data-card="${esc(card.id)}" data-from="${esc(s.from)}" data-current="${esc(s.current ?? '')}">${esc(t('clue_reschedule_confirm'))}</button>
    </div>`).join('')

  const attachPicker = otherFrames.length ? `
    <div class="row-wrap" style="gap:6px;margin-top:8px">
      <select name="targetFrame" class="mini-select" aria-label="${esc(t('clue_attach_btn'))}">
        ${otherFrames.map(f => `<option value="${esc(f.id)}">${esc(f.title)}</option>`).join('')}
      </select>
      <button type="button" class="tc-btn" data-op="attach">${esc(t('clue_attach_btn'))}</button>
    </div>` : ''

  return `${dialogHeaderHtml(card.title, esc)}
    <div class="text-xs muted"><strong>${esc(cardStatusTuple(board, card)[1])}</strong> · ${esc(cardPersonName(card))} · ${esc(card.project)} · ${esc(card.source)}${due ? ' · ' + esc(due) : ''}</div>
    ${card.unverifiedWait ? `<div class="tc-warning">${esc(isEn() ? 'Unverified prerequisite remains.' : '还有无法核实的前件。')}
      <button type="button" class="tc-btn" data-op="prune">${esc(t('clue_remove_line'))}</button></div>` : ''}
    ${waitBlockers}
    ${pausedHold}
    ${reschedules}
    ${card.progress ? `<blockquote class="tc-quote"><b>${esc(card.progress.kind)}</b><p>“${esc(card.progress.quote)}”</p>
      <button type="button" class="tc-btn" data-op="undo">${esc(t('btn_undo'))}</button></blockquote>` : ''}
    ${attachPicker}
    <details class="text-xs"><summary>${esc(isEn() ? 'Evidence' : '查看依据')} · ${(card.evidence ?? []).length}</summary>
      ${(card.evidence ?? []).map(e => `<div><code>${esc(e.kind)} · ${esc(e.ref)}</code></div>`).join('')}
    </details>
    <div class="tc-actions">
      ${card.detached ? `<button type="button" class="tc-btn" data-op="restore">${esc(isEn() ? 'Restore to clue' : '放回线索')}</button>`
        : currentFrame ? `<button type="button" class="tc-btn" data-op="detach" data-frame-id="${esc(currentFrame.id)}">${esc(t('clue_detach_btn'))}</button>` : ''}
      ${board.cards.length > 1 ? `<button type="button" class="tc-btn tc-main" data-op="connect">${esc(t('clue_link_btn'))}</button>` : ''}
    </div>`
}

export function lineInfoDialogHtml(board, line, esc) {
  const kinds = LINE_KINDS()
  const effects = LINE_EFFECTS()
  const titleOf = id => board.cards.find(c => c.id === id)?.title ?? id.slice(0, 8)
  return `${dialogHeaderHtml(kinds[line.kind] ?? line.kind, esc)}
    <div class="tc-flow"><span>${esc(titleOf(line.from))}</span> → <span>${esc(titleOf(line.to))}</span></div>
    <p class="text-sm">${esc(effects[line.kind] ?? '')}</p>
    <p class="text-xs muted">${esc(line.origin)}${line.event ? ' · ' + esc(line.event) : ''}</p>
    <div class="tc-actions">
      <button type="button" class="tc-btn" data-op="close">${esc(t('session_cancel'))}</button>
      <button type="button" class="tc-btn tc-remove" data-op="unlink">${esc(t('clue_remove_line'))}</button>
    </div>`
}

export function connectDialogHtml(board, fromId, toId, esc) {
  const kinds = LINE_KINDS()
  const effects = LINE_EFFECTS()
  const fromCard = board.cards.find(c => c.id === fromId)
  const targets = board.cards.filter(c => c.id !== fromId)
  if (!targets.length) return dialogHeaderHtml(t('clue_link_btn'), esc)
  return `${dialogHeaderHtml(t('clue_link_btn'), esc)}
    <div class="text-sm"><strong>${esc(fromCard?.title ?? '')}</strong></div>
    <label class="stack-sm text-xs">${esc(isEn() ? 'Target task' : '目标任务')}
      <select name="to" class="inline-input">${targets.map(c => `<option value="${esc(c.id)}" ${c.id === toId ? 'selected' : ''}>${esc(c.title)}</option>`).join('')}</select>
    </label>
    <label class="stack-sm text-xs">${esc(isEn() ? 'Relation' : '因果关系')}
      <select name="kind" class="inline-input">${Object.entries(kinds).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('')}</select>
    </label>
    <p class="text-xs muted" data-effect>${esc(effects.wait)}</p>
    <div class="tc-actions">
      <button type="button" class="tc-btn" data-op="close">${esc(t('session_cancel'))}</button>
      <button type="button" class="tc-btn tc-main" data-op="link">${esc(t('clue_link_btn'))}</button>
    </div>`
}

export function mergeFramesDialogHtml(board, dropFrameId, esc) {
  const source = board.frames.find(f => f.id === dropFrameId)
  const targets = board.frames.filter(f => f.id !== dropFrameId)
  if (!source || !targets.length) return dialogHeaderHtml(t('clue_merge_btn'), esc)
  return `${dialogHeaderHtml(t('clue_merge_btn'), esc)}
    <p class="text-sm">${esc(source.title)} →</p>
    <label class="stack-sm text-xs">
      <select name="keepFrameId" class="inline-input">
        ${targets.map(f => `<option value="${esc(f.id)}">${esc(f.title)} (${f.cards.length})</option>`).join('')}
      </select>
    </label>
    <div class="tc-actions">
      <button type="button" class="tc-btn" data-op="close">${esc(t('session_cancel'))}</button>
      <button type="button" class="tc-btn tc-main" data-op="confirm-merge" data-drop-frame="${esc(dropFrameId)}">${esc(t('clue_merge_btn'))}</button>
    </div>`
}

export function dispatchPlanDialogHtml(board, cardIds, assistants, preselectedAssistantId, esc) {
  const chosenSet = new Set(cardIds)
  const selection = board.cards.filter(c => chosenSet.has(c.id) && ['ready', 'waiting'].includes(c.readiness))
  const header = dialogHeaderHtml(t('clue_dispatch_selected', { n: selection.length }), esc)
  if (!selection.length) {
    return { html: `${header}<p class="text-sm">${esc(isEn() ? 'Select at least one open task.' : '请先选择未完成的任务卡片。')}</p>`, cards: [] }
  }
  let warning = ''
  if (selection.some(c => board.needsOwner?.includes(c.id))) {
    warning = isEn() ? 'Resolve conflicts or pending approvals on selected tasks first.' : '请先处理选中卡片上的冲突或待审核回复。'
  } else if (selection.some(c => c.unverifiedWait || (c.waitingFor ?? []).some(id => !chosenSet.has(id)))) {
    warning = isEn() ? 'Include unfinished prerequisites in the selection or remove the wait line first.' : '存在组外未完成的前件：请一并勾选前件，或先删除等待线。'
  } else if (!assistants.length) {
    warning = isEn() ? 'No ready assistant available.' : '当前没有就绪的助手。'
  }
  if (warning) {
    return { html: `${header}<p class="tc-warning">${esc(warning)}</p><div class="tc-actions"><button type="button" class="tc-btn" data-op="close">${esc(t('settings_close'))}</button></div>`, cards: [] }
  }
  const orderedIds = topologicalOrder(selection.map(c => c.id), board.lines ?? [])
  const titleOf = id => board.cards.find(c => c.id === id)?.title ?? id
  return {
    cards: orderedIds,
    html: `${header}
      <p class="text-xs muted">${esc(isEn() ? 'Dispatches real Dynamic Harness DAG tasks inheriting wait & sequence edges:' : '将创建真实 Dynamic Harness DAG 任务并继承必须等与时间先后依赖线：')}</p>
      <ol class="text-sm" style="padding-left:20px;margin:6px 0">${orderedIds.map(id => `<li>${esc(titleOf(id))}</li>`).join('')}</ol>
      <label class="stack-sm text-xs">${esc(t('session_assistant'))}
        <select name="assistant" class="inline-input">
          ${assistants.map(a => `<option value="${esc(a.id)}" ${a.id === preselectedAssistantId ? 'selected' : ''}>${esc(a.title)}</option>`).join('')}
        </select>
      </label>
      <label class="row text-xs" style="gap:6px;margin-top:6px">
        <input type="checkbox" name="ack">
        <span>${esc(t('package_acknowledge'))}</span>
      </label>
      <div class="tc-actions">
        <button type="button" class="tc-btn" data-op="close">${esc(t('session_cancel'))}</button>
        <button type="button" class="tc-btn tc-main" data-op="send" disabled>${esc(t('dispatch_go'))}</button>
      </div>`,
  }
}

export function gatedHoldBannerHtml(board, targetIds, esc) {
  if (!board?.cards?.length || !targetIds?.length) return ''
  const set = new Set(targetIds)
  const held = board.cards.filter(c => {
    if (!set.has(c.id)) return false
    const hasConflictLine = board.needsOwner?.includes(c.id) &&
      board.lines?.some(l => l.kind === 'conflict' && (l.from === c.id || l.to === c.id))
    return (c.waitingFor?.length > 0) || Boolean(c.pausedBecause) || Boolean(c.unverifiedWait) || Boolean(hasConflictLine)
  })
  if (!held.length) return ''
  return held.flatMap(card => {
    const banners = []
    for (const fromId of card.waitingFor ?? []) {
      const predTitle = board.cards.find(x => x.id === fromId)?.title ?? (isEn() ? 'Prerequisite' : '前件')
      banners.push(`<div class="tc-hold-banner" data-canvas-gated>
        <span>⏸ <strong>${esc(t('clue_hold_banner', { title: predTitle }))}</strong></span>
        <button type="button" class="btn-pill" data-unlink-hold data-from="${esc(fromId)}" data-to="${esc(card.id)}" data-ver="${esc(board.version)}">${esc(t('clue_remove_line'))}</button>
      </div>`)
    }
    if (card.pausedBecause) {
      const conflictLine = board.lines?.find(l => l.kind === 'conflict' && (l.from === card.id || l.to === card.id))
      banners.push(`<div class="tc-hold-banner" data-canvas-gated>
        <span>⏸ <strong>${esc(t('clue_hold_conflict', { reason: card.pausedBecause }))}</strong></span>
        ${conflictLine ? `<button type="button" class="btn-pill" data-unlink-hold data-from="${esc(conflictLine.from)}" data-to="${esc(conflictLine.to)}" data-kind="conflict" data-ver="${esc(board.version)}">${esc(t('clue_remove_line'))}</button>` : ''}
      </div>`)
    } else if (card.unverifiedWait && !card.waitingFor?.length) {
      banners.push(`<div class="tc-hold-banner" data-canvas-gated><span>⏸ <strong>${esc(t('clue_hold_banner', { title: '…' }))}</strong></span></div>`)
    } else if (!banners.length) {
      const conflictLine = board.lines?.find(l => l.kind === 'conflict' && (l.from === card.id || l.to === card.id))
      if (conflictLine) {
        const peerId = conflictLine.from === card.id ? conflictLine.to : conflictLine.from
        const peerTitle = board.cards.find(x => x.id === peerId)?.title ?? peerId
        banners.push(`<div class="tc-hold-banner" data-canvas-gated>
          <span>⏸ <strong>${esc(t('clue_hold_conflict', { reason: peerTitle }))}</strong></span>
          <button type="button" class="btn-pill" data-unlink-hold data-from="${esc(conflictLine.from)}" data-to="${esc(conflictLine.to)}" data-kind="conflict" data-ver="${esc(board.version)}">${esc(t('clue_remove_line'))}</button>
        </div>`)
      }
    }
    return banners
  }).join('')
}
