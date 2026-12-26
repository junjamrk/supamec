import { isEn, t } from './i18n.js'
import {
  CARD_H, CARD_W, arrangeBoard, buildLineAdjacency, equalCausalLine, fitViewport, frameBounds, routeWire, screenToWorld, zoomAround,
} from './clue-canvas-layout.js'
import {
  LINE_EFFECTS, LINE_KINDS, cardDetailDialogHtml, cardPersonName, cardStatusTuple, connectDialogHtml,
  dispatchPlanDialogHtml, formatCanvasDate, lineInfoDialogHtml, mergeFramesDialogHtml,
} from './clue-canvas-panels.js'

/**
 * Production `/api/canvas`-backed Causal Clue Canvas (`C5`, `C7`, `C8`, `G1`).
 * - Preserves active filters, selection, open dialog, and viewport across refreshes.
 * - Sends Core-verified `merge_frames` (`{ keepFrameId, dropFrameId }`), `acknowledge_schedule` (`{ from, to, current }`),
 *   `assign_frame`, and frame-scoped `detach` (`{ card, frameId }`) with honest error propagation.
 * - Caches layout by `(board.version, pins)` and updates only incident wires during pointer drag.
 */

const STORAGE_PREFIX = 'supamec.clues.canvas.v2.'

function readSaved(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {} } catch { return {} }
}
function writeSaved(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true } catch { return false }
}

function visibleCard(board, card, filters) {
  if (filters.source && card.source !== filters.source) return false
  if (filters.project && card.project !== filters.project) return false
  if (filters.person && cardPersonName(card) !== filters.person) return false
  if (filters.readiness) {
    if (filters.readiness === 'ready' && card.readiness !== 'ready') return false
    if (filters.readiness === 'waiting' && card.readiness !== 'waiting') return false
    if (filters.readiness === 'moved' && !(card.scheduleChanges?.length > 0)) return false
    if (filters.readiness === 'done' && card.state !== 'done') return false
  }
  if (filters.needs && !board.needsOwner?.includes(card.id)) return false
  return true
}

export function buildCanvasActionPayload(op, baseVersion, requestId) {
  if (op.action === 'merge_frames') {
    return {
      action: 'merge_frames',
      keepFrameId: op.keepFrameId,
      dropFrameId: op.dropFrameId,
      baseVersion,
      requestId,
    }
  }
  if (op.action === 'acknowledge_schedule') {
    return {
      action: 'acknowledge_schedule',
      from: op.from,
      to: op.to,
      ...(op.current ? { current: op.current } : {}),
      baseVersion,
      requestId,
    }
  }
  if (op.action === 'assign_frame' || op.action === 'attach') {
    return {
      action: 'assign_frame',
      card: op.card,
      frameId: op.frameId,
      baseVersion,
      requestId,
    }
  }
  if (op.action === 'detach') {
    return {
      action: 'detach',
      card: op.card,
      ...(op.frameId ? { frameId: op.frameId } : {}),
      baseVersion,
      requestId,
    }
  }
  return { ...op, baseVersion, requestId }
}

export function createProductionClueCanvas({ apiGet, apiPost, apiWrite, esc, getAssistants, onOpenRun }) {
  let activeInstance = null
  let focusId = null
  const requests = new Map()

  async function unlinkHoldLine(from, to, baseVersion, kind = 'wait') {
    return apiPost('/core/canvas/actions', {
      action: 'unlink', from, to, kind: kind || 'wait', baseVersion, requestId: crypto.randomUUID(),
    })
  }

  function unmount() {
    activeInstance?.controller.abort()
    activeInstance = null
  }

  /** Brings a card to the middle and marks it, now or as soon as the board has loaded. */
  function focusCard(cardId) {
    focusId = cardId
    activeInstance?.showFocus()
  }

  function mount(bodyEl, headerEl, ownerKey = 'local') {
    if (activeInstance && activeInstance.bodyEl === bodyEl && activeInstance.ownerKey === ownerKey && activeInstance.root.isConnected) {
      activeInstance.bindRefreshButton(headerEl)
      void activeInstance.refreshIfIdle()
      return
    }
    unmount()
    const controller = new AbortController()
    const { signal } = controller
    const storeKey = STORAGE_PREFIX + ownerKey
    const saved = readSaved(storeKey)
    // Card positions live in Core. A layout saved by an earlier version in this browser moves there once.
    let pins = {}
    let unsent = saved.pins && typeof saved.pins === 'object' ? saved.pins : null
    let writes = 0
    let writing = Promise.resolve()
    let view = saved.view && Number.isFinite(saved.view.x) && Number.isFinite(saved.view.y) && saved.view.scale >= 0.3
      ? saved.view : null
    let customView = Boolean(view)
    let busy = false
    let dragging = false
    let board = null
    let layoutKey = ''
    let positions = new Map()
    let points = new Map()
    let lineAdj = { offsets: new Map(), incident: new Map() }
    let filters = {}
    let context = null
    let toastTimer = null
    const chosen = new Set()

    bodyEl.innerHTML = `<section class="tc" data-clue-canvas aria-label="${esc(t('clue_canvas_title'))}">
      <div class="tc-bar"></div>
      <div class="tc-area" data-viewport tabindex="0">
        <div class="tc-world"></div>
        <div class="tc-empty" hidden></div>
        <div class="tc-notice" role="status" aria-live="polite" hidden></div>
      </div>
      <footer class="tc-footer">
        <div class="tc-guide">
          <span>▭ ${esc(t('clues_canvas'))}</span>
          <span style="color:var(--tc-wait)">━━▶ ${esc(t('clue_kind_wait'))}</span>
          <span style="color:var(--tc-order)">╌╌▶ ${esc(t('clue_kind_order'))}</span>
          <span style="color:var(--tc-conflict)">━━ ${esc(t('clue_kind_conflict'))}</span>
        </div>
        <div class="tc-zoom">
          <button type="button" data-op="out" class="tc-icon" aria-label="${esc(t('clue_zoom_out'))}">−</button>
          <button type="button" data-op="actual" class="tc-btn-xs" title="${esc(t('clue_zoom_100'))}">100%</button>
          <button type="button" data-op="in" class="tc-icon" aria-label="${esc(t('clue_zoom_in'))}">+</button>
          <button type="button" data-op="fit" class="tc-btn-xs">${esc(t('clue_zoom_fit'))}</button>
          <button type="button" data-op="reset" class="tc-btn-xs" aria-label="${esc(t('clue_reset_view'))}">${esc(t('desk_detail_reset_layout'))}</button>
        </div>
      </footer>
      <dialog class="tc-dialog" aria-labelledby="tc-caption"></dialog>
    </section>`

    const root = bodyEl.firstElementChild
    const $ = sel => root.querySelector(sel)
    const area = $('.tc-area')
    const world = $('.tc-world')
    const bar = $('.tc-bar')
    const empty = $('.tc-empty')
    const notice = $('.tc-notice')
    const dialog = $('dialog')
    const active = () => !signal.aborted && root.isConnected

    function notify(msg) {
      notice.textContent = msg
      notice.hidden = false
      clearTimeout(toastTimer)
      toastTimer = setTimeout(() => { notice.hidden = true }, 3400)
    }

    function applyView(next) {
      view = next
      world.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.scale})`
      const pct = $('[data-op="actual"]')
      if (pct) pct.textContent = `${Math.round(view.scale * 100)}%`
    }

    function persist(manual = true) {
      if (manual) customView = true
      writeSaved(storeKey, { view: customView ? view : null })
    }

    function savePins(reset = false) {
      writes += 1
      const body = { positions: pins, ...(reset ? { reset: true } : {}) }
      writing = writing.then(() => apiWrite('PUT', '/core/canvas/positions', body))
        .catch(err => { if (active()) notify(err?.message || t('session_unsaved')) })
        .finally(() => { writes -= 1 })
    }

    function adoptPins(fresh) {
      if (writes) return
      pins = { ...fresh.positions }
      if (unsent && !Object.keys(pins).length && Object.keys(unsent).length) { pins = unsent; savePins() }
      unsent = null
    }

    function showFocus() {
      const at = focusId && points.get(focusId)
      if (!at) return
      const el = world.querySelector(`[data-task="${CSS.escape(focusId)}"]`)
      focusId = null
      const box = area.getBoundingClientRect(), scale = Math.max(view?.scale ?? 1, 0.8)
      applyView({ scale, x: box.width / 2 - (at.x + CARD_W / 2) * scale, y: box.height / 2 - (at.y + CARD_H / 2) * scale })
      el?.classList.add('pulse-focus')
      setTimeout(() => el?.classList.remove('pulse-focus'), 2500)
    }

    function centerAll() {
      if (!points.size) return
      customView = false
      const box = frameBounds([...points.keys()], points)
      applyView(fitViewport(box, area.getBoundingClientRect()))
    }

    function renderEdges() {
      const kinds = LINE_KINDS()
      const lines = board.lines ?? []
      lineAdj = buildLineAdjacency(lines)
      const paths = []
      const tags = []
      const marker = kind => `<marker id="tc-mk-${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10Z" fill="var(--tc-${kind})"/></marker>`
      lines.forEach((line, idx) => {
        if (!points.has(line.from) || !points.has(line.to)) return
        const offset = lineAdj.offsets.get(idx) ?? 0
        const { d, mid } = routeWire(line.from, line.to, points, offset)
        paths.push(`<path class="tc-wire" data-wire-idx="${idx}" d="${d}" stroke="var(--tc-${line.kind})" ${line.kind === 'order' ? 'stroke-dasharray="6 4"' : ''} ${line.kind === 'conflict' ? '' : `marker-end="url(#tc-mk-${line.kind})"`}/>
          <path d="${d}" class="tc-hit" data-hit-idx="${idx}" data-line="${idx}"/>`)
        tags.push(`<button type="button" class="tc-tag" data-tag-idx="${idx}" data-line="${idx}" style="left:${mid.x}px;top:${mid.y}px;color:var(--tc-${line.kind})">${esc(kinds[line.kind] ?? line.kind)}</button>`)
      })
      return `<svg class="tc-svg" width="1" height="1"><defs>${marker('wait')}${marker('order')}</defs>${paths.join('')}<path class="tc-drag-line"/></svg>${tags.join('')}`
    }

    function updateIncidentEdgesAndFrame(cardId, ownFrameId) {
      const lines = board?.lines ?? []
      for (const idx of lineAdj.incident.get(cardId) ?? []) {
        const line = lines[idx]
        if (!line || !points.has(line.from) || !points.has(line.to)) continue
        const { d, mid } = routeWire(line.from, line.to, points, lineAdj.offsets.get(idx) ?? 0)
        world.querySelector(`[data-wire-idx="${idx}"]`)?.setAttribute('d', d)
        world.querySelector(`[data-hit-idx="${idx}"]`)?.setAttribute('d', d)
        const tag = world.querySelector(`[data-tag-idx="${idx}"]`)
        if (tag) {
          tag.style.left = `${mid.x}px`
          tag.style.top = `${mid.y}px`
        }
      }
      if (ownFrameId) {
        const frame = board?.frames?.find(f => f.id === ownFrameId)
        const frameEl = frame && world.querySelector(`[data-frame="${CSS.escape(ownFrameId)}"]`)
        const rect = frame && frameBounds(frame.cards.filter(id => points.has(id)), points)
        if (frameEl && rect) {
          frameEl.style.left = `${rect.x}px`
          frameEl.style.top = `${rect.y}px`
          frameEl.style.width = `${rect.w}px`
          frameEl.style.height = `${rect.h}px`
        }
      }
    }

    function renderCard(card) {
      const p = points.get(card.id)
      const [tone, statusLabel] = cardStatusTuple(board, card)
      const selected = chosen.has(card.id)
      const canSelect = card.readiness === 'ready' || card.readiness === 'waiting'
      const firstBlocker = card.waitingFor?.[0]
      const blockerTitle = firstBlocker ? (board.cards.find(x => x.id === firstBlocker)?.title ?? '…') : ''
      const holdChipText = firstBlocker
        ? t('clue_hold_banner', { title: blockerTitle })
        : card.pausedBecause
          ? t('clue_hold_conflict', { reason: card.pausedBecause })
          : card.unverifiedWait
            ? t('clue_hold_banner', { title: '…' })
            : ''
      const resched = card.scheduleChanges?.[0]
      const noteText = resched
        ? t('clue_reschedule_badge', { date: formatCanvasDate(resched.current) })
        : card.progress?.quote ? `“${card.progress.quote}”`
        : formatCanvasDate(card.scheduledAt ?? card.dueAt) || statusLabel
      const quickBtns = [
        firstBlocker ? `<button type="button" class="tc-btn-xs" style="border-color:#E04F33;color:#E04F33"
          data-op="quick-unlink" data-from="${esc(firstBlocker)}" data-to="${esc(card.id)}" title="${esc(t('clue_remove_line'))}">✕</button>` : '',
        resched ? `<button type="button" class="tc-btn-xs" style="border-color:#B45309;color:#B45309"
          data-op="ack-schedule" data-card="${esc(card.id)}" data-from="${esc(resched.from)}" data-current="${esc(resched.current ?? '')}" title="${esc(t('clue_reschedule_confirm'))}">✓</button>` : '',
      ].filter(Boolean).join('')

      return `<article class="tc-card tc-${tone} ${selected ? 'tc-selected' : ''}" data-task="${esc(card.id)}"
        style="left:${p.x}px;top:${p.y}px;width:${CARD_W}px;height:${CARD_H}px">
        <button type="button" class="tc-body" data-op="detail">
          <span class="tc-label">${esc(statusLabel)}</span>
          <strong title="${esc(card.title)}">${esc(card.title)}</strong>
          ${holdChipText
            ? `<span class="tc-hold-chip" title="${esc(holdChipText)}">
                <span>⏸ ${esc(holdChipText)}</span>
              </span>`
            : `<span class="tc-note ${resched ? 'tc-changed' : ''}">${esc(noteText)}</span>`}
          <span class="tc-meta"><span>${esc(card.source)} · ${esc(card.project)}</span><span>${esc(cardPersonName(card))}</span></span>
        </button>
        ${quickBtns ? `<div style="position:absolute;bottom:30px;right:8px;display:flex;gap:4px">${quickBtns}</div>` : ''}
        ${canSelect ? `<button type="button" class="tc-select" data-op="select" role="checkbox" aria-checked="${selected}">${selected ? '✓' : ''}</button>` : ''}
        <button type="button" class="tc-link" data-port="${esc(card.id)}" data-op="connect" title="${esc(t('clue_link_btn'))}">+</button>
      </article>`
    }

    function drawScene() {
      const visibleCards = (board.cards ?? []).filter(c => points.has(c.id))
      const framesHtml = (board.frames ?? []).map((f, idx) => {
        const rect = frameBounds(f.cards.filter(id => points.has(id)), points)
        if (!rect) return ''
        const openCards = f.cards.filter(id => {
          const c = board.cards.find(x => x.id === id)
          return c && (c.readiness === 'ready' || c.readiness === 'waiting')
        })
        return `<div class="tc-frame tc-f${idx % 3}" data-frame="${esc(f.id)}"
          style="left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px">
          <div class="tc-frame-head" data-frame-handle="${esc(f.id)}">
            <span><b>${esc(f.title)}</b> · ${f.cards.filter(id => points.has(id)).length}</span>
            <span class="tc-frame-actions">
              ${board.frames.length > 1 ? `<button type="button" class="tc-btn-xs" data-op="merge-frame" data-frame-id="${esc(f.id)}">${esc(t('clue_merge_btn'))}</button>` : ''}
              ${openCards.length ? `<button type="button" class="tc-btn-xs" data-op="dispatch-frame" data-frame-id="${esc(f.id)}">${esc(t('clue_dispatch_frame'))}</button>` : ''}
            </span>
          </div>
        </div>`
      }).join('')
      world.innerHTML = `${framesHtml}<div class="tc-edges">${renderEdges()}</div>${visibleCards.map(renderCard).join('')}`
    }

    function renderToolbar() {
      const uniq = fn => [...new Set((board.cards ?? []).map(fn).filter(Boolean))]
      const sel = (field, label, opts) => `<select data-filter="${field}" aria-label="${esc(label)}" class="${filters[field] ? 'tc-active' : ''}">
        <option value="">${esc(t('clue_filter_all'))} · ${esc(label)}</option>
        ${opts.map(([val, txt]) => `<option value="${esc(val)}" ${filters[field] === val ? 'selected' : ''}>${esc(txt)}</option>`).join('')}
      </select>`
      bar.innerHTML = `
        <div class="tc-filters">
          ${sel('source', t('clue_filter_source'), uniq(c => c.source).map(x => [x, x]))}
          ${sel('project', t('clue_filter_project'), uniq(c => c.project).map(x => [x, x]))}
          ${sel('person', t('clue_filter_person'), uniq(cardPersonName).map(x => [x, x]))}
          ${sel('readiness', t('clue_filter_readiness'), [
            ['ready', t('clue_ready')], ['waiting', t('clue_waiting')], ['moved', t('clue_moved')], ['done', t('rtui_done')],
          ])}
          <button type="button" class="tc-btn" data-op="needs" aria-pressed="${Boolean(filters.needs)}">⚑ ${esc(t('clue_filter_needs'))} (${(board.needsOwner ?? []).length})</button>
          ${Object.values(filters).some(Boolean) ? `<button type="button" class="tc-btn" data-op="clear">${esc(t('clue_filter_clear'))}</button>` : ''}
        </div>
        <div class="tc-tools">
          <span class="text-xs muted">${esc(t('clue_frame_count', { frames: (board.frames ?? []).length, cards: points.size }))}</span>
          <button type="button" class="tc-btn tc-main" data-op="dispatch">${esc(t('clue_dispatch_selected', { n: chosen.size || points.size }))}</button>
        </div>`
      const hint = headerEl?.querySelector('.text-xs.muted')
      if (hint) hint.textContent = t('clue_frame_count', { frames: (board.frames ?? []).length, cards: (board.cards ?? []).length })
    }

    const layoutKeyOf = () => `${board.version ?? ''}::${JSON.stringify(pins)}`

    function render(autoFit = false) {
      const nextLayoutKey = layoutKeyOf()
      if (nextLayoutKey !== layoutKey) {
        positions = arrangeBoard(board, pins)
        layoutKey = nextLayoutKey
      }
      points = new Map((board.cards ?? []).filter(c => visibleCard(board, c, filters)).map(c => [c.id, positions.get(c.id)]))
      for (const id of [...chosen]) {
        const c = board.cards.find(x => x.id === id)
        if (!points.has(id) || !c || !['ready', 'waiting'].includes(c.readiness)) chosen.delete(id)
      }
      renderToolbar()
      drawScene()
      syncCardFocus()
      empty.hidden = points.size > 0
      if (!points.size) {
        empty.innerHTML = Object.values(filters).some(Boolean)
          ? `<span>${esc(isEn() ? 'No tasks match current filters.' : '没有符合筛选条件的事项卡片。')}</span><button type="button" class="tc-btn" data-op="clear">${esc(t('clue_filter_clear'))}</button>`
          : `<span>${esc(t('digest_empty_todo'))}</span>`
      }
      if (autoFit || !customView || !view) centerAll()
      else applyView(view)
    }

    function syncCardFocus() {
      const inspectId = dialog.open && context?.drawer ? context.id : null
      const connected = new Set()
      if (inspectId && board) {
        connected.add(inspectId)
        ;(board.lines ?? []).forEach((l, idx) => {
          const hit = l.from === inspectId || l.to === inspectId
          if (hit) { connected.add(l.from); connected.add(l.to) }
          world.querySelector(`[data-wire-idx="${idx}"]`)?.classList.toggle('tc-lit', hit)
          world.querySelector(`[data-wire-idx="${idx}"]`)?.classList.toggle('tc-dim', !hit)
          world.querySelector(`[data-tag-idx="${idx}"]`)?.classList.toggle('tc-dim', !hit)
        })
      } else {
        world.querySelectorAll('.tc-lit, .tc-dim').forEach(el => el.classList.remove('tc-lit', 'tc-dim'))
      }
      world.querySelectorAll('.tc-card[data-task]').forEach(el => {
        const id = el.dataset.task
        el.classList.toggle('tc-inspecting', Boolean(inspectId && id === inspectId))
        el.classList.toggle('tc-dim', Boolean(inspectId && !connected.has(id)))
      })
    }

    dialog.addEventListener('close', syncCardFocus, { signal })

    function showDialog(html, ctxArgs = {}) {
      const asDrawer = Boolean(ctxArgs.drawer)
      if (dialog.open && dialog.classList.contains('tc-drawer') !== asDrawer) dialog.close()
      context = ctxArgs
      dialog.classList.toggle('tc-drawer', asDrawer)
      dialog.innerHTML = html + '<p class="tc-warning" role="alert" hidden></p>'
      const ackBox = dialog.querySelector('input[name="ack"]')
      const sendBtn = dialog.querySelector('[data-op="send"]')
      if (ackBox && sendBtn) {
        sendBtn.disabled = !ackBox.checked
        ackBox.onchange = () => { sendBtn.disabled = !ackBox.checked }
      }
      if (!dialog.open) {
        if (asDrawer) dialog.show()
        else dialog.showModal()
      }
      syncCardFocus()
    }

    async function runGuarded(work) {
      if (busy) return
      busy = true
      try {
        await work()
      } catch (err) {
        if (!active()) return
        const msg = err?.message || t('session_unsaved')
        if (dialog.open) {
          const alert = dialog.querySelector('[role="alert"]')
          if (alert) { alert.textContent = msg; alert.hidden = false; return }
        }
        notify(msg)
      } finally {
        busy = false
      }
    }

    async function reloadBoard(autoFit = false) {
      const fresh = await apiGet('/core/canvas')
      if (!active()) return
      const unchanged = board && fresh && board.version === fresh.version
      board = fresh
      adoptPins(fresh)
      if (!unchanged || autoFit || layoutKey !== layoutKeyOf()) render(autoFit)
      showFocus()
    }

    async function mutateCanvas(op, toastMsg, draggedPos = null) {
      const requestId = crypto.randomUUID()
      let updated
      if (op.action === 'undo_progress') {
        const c = board.cards.find(x => x.id === op.card)
        await apiPost('/core/obligations/' + encodeURIComponent(c.id) + '/actions', {
          action: 'undo_progress', event: op.event, baseVersion: c.actionVersion, requestId,
        })
        updated = await apiGet('/core/canvas')
      } else {
        const body = buildCanvasActionPayload(op, board.version, requestId)
        updated = await apiPost('/core/canvas/actions', body)
      }
      if (!active()) return
      if (dialog.open) dialog.close()
      board = updated && Array.isArray(updated.cards) ? updated : await apiGet('/core/canvas')
      layoutKey = ''
      if (draggedPos && op.card) {
        pins = Object.fromEntries(positions)
        pins[op.card] = draggedPos
        savePins()
      } else adoptPins(board)
      render(op.action === 'restore')
      if (toastMsg) notify(toastMsg)
      persist(false)
    }

    async function openDispatchFor(cardIds, preselectedAssistantId = '') {
      const assistants = await getAssistants()
      if (!active()) return
      const plan = dispatchPlanDialogHtml(board, cardIds, assistants, preselectedAssistantId, esc)
      showDialog(plan.html, { cards: plan.cards })
    }

    async function submitDispatch() {
      if (!context?.cards?.length) return
      const ack = dialog.querySelector('[name="ack"]')
      const assistantId = dialog.querySelector('[name="assistant"]')?.value
      const acknowledgedRedLines = Boolean(ack?.checked)
      if (!assistantId || !acknowledgedRedLines) return
      const req = { baseVersion: board.version, cards: context.cards, assistantId, acknowledgedRedLines }
      const fp = JSON.stringify(req)
      if (!requests.has(fp)) requests.set(fp, crypto.randomUUID())
      const receipt = await apiPost('/core/canvas/dispatch', { ...req, requestId: requests.get(fp) })
      requests.delete(fp)
      if (!active()) return
      dialog.close()
      chosen.clear()
      await reloadBoard(false)
      notify(`${isEn() ? 'Dispatched ' : '已按因果顺序派工 '}${receipt.tasks?.length ?? context.cards.length}${isEn() ? ' DAG tasks' : ' 项任务'}`)
      if (receipt?.runId) onOpenRun?.(receipt.runId, receipt.tasks?.[0]?.sessionId)
    }

    root.addEventListener('click', ev => {
      if (dialog.open && context?.drawer && !dragging &&
        (ev.target === area || ev.target === world)) {
        dialog.close()
        return
      }
      const lineBtn = ev.target.closest('[data-line]')
      if (lineBtn && board) {
        const line = board.lines[Number(lineBtn.dataset.line)]
        if (line) showDialog(lineInfoDialogHtml(board, line, esc), { line })
        return
      }
      const ctrl = ev.target.closest('[data-op]')
      if (!ctrl) return
      const op = ctrl.dataset.op
      if (op === 'close') { dialog.close(); return }
      if (!board) { if (op === 'retry') void runGuarded(() => reloadBoard(true)); return }
      const cardId = ctrl.closest('[data-task]')?.dataset.task ?? ctrl.dataset.card ?? context?.id

      void runGuarded(async () => {
        if (op === 'detail') {
          if (dialog.open && context?.drawer && context.id === cardId) { dialog.close(); return }
          const targetCard = board.cards.find(c => c.id === cardId)
          if (targetCard) showDialog(cardDetailDialogHtml(board, targetCard, esc), { id: cardId, drawer: true })
        }
        else if (op === 'connect') showDialog(connectDialogHtml(board, cardId, undefined, esc), { id: cardId })
        else if (op === 'link') {
          const to = dialog.querySelector('[name="to"]').value
          const kind = dialog.querySelector('[name="kind"]').value
          if (board.lines.some(l => equalCausalLine(l, { from: cardId, to, kind }))) throw new Error(isEn() ? 'Line already exists.' : '这条关系线已存在。')
          await mutateCanvas({ action: 'link', from: cardId, to, kind }, isEn() ? 'Causal line added.' : '已添加关系线。')
        } else if (op === 'unlink') {
          const { from, to, kind } = context.line
          await mutateCanvas({ action: 'unlink', from, to, kind }, t('clue_line_removed'))
        } else if (op === 'quick-unlink') {
          ev.stopPropagation()
          await mutateCanvas({ action: 'unlink', from: ctrl.dataset.from, to: ctrl.dataset.to, kind: ctrl.dataset.kind || 'wait' }, t('clue_line_removed'))
        } else if (op === 'ack-schedule') {
          ev.stopPropagation()
          await mutateCanvas({
            action: 'acknowledge_schedule',
            from: ctrl.dataset.from,
            to: ctrl.dataset.card || cardId,
            ...(ctrl.dataset.current ? { current: ctrl.dataset.current } : {}),
          }, t('clue_reschedule_confirmed'))
        } else if (op === 'detach') {
          const ownFrameId = ctrl.dataset.frameId || board.frames?.find(f => f.cards.includes(cardId))?.id
          await mutateCanvas({ action: 'detach', card: cardId, frameId: ownFrameId }, t('clue_detached_note'))
        } else if (op === 'restore') await mutateCanvas({ action: 'restore', card: cardId }, isEn() ? 'Restored to clue.' : '已放回线索。')
        else if (op === 'attach') {
          const frameId = dialog.querySelector('[name="targetFrame"]')?.value
          if (frameId) await mutateCanvas({ action: 'assign_frame', card: cardId, frameId }, isEn() ? 'Moved into clue.' : '已归入所选线索框。')
        } else if (op === 'merge-frame') {
          showDialog(mergeFramesDialogHtml(board, ctrl.dataset.frameId, esc), { frameId: ctrl.dataset.frameId })
        } else if (op === 'confirm-merge') {
          const keepFrameId = dialog.querySelector('[name="keepFrameId"]')?.value
          const dropFrameId = ctrl.dataset.dropFrame
          if (keepFrameId && dropFrameId) {
            await mutateCanvas({ action: 'merge_frames', keepFrameId, dropFrameId }, t('clue_merged_note'))
          }
        } else if (op === 'dispatch-frame') {
          const frame = board.frames.find(f => f.id === ctrl.dataset.frameId)
          if (frame) await openDispatchFor(frame.cards)
        } else if (op === 'prune') await mutateCanvas({ action: 'prune', card: cardId }, t('clue_line_removed'))
        else if (op === 'undo') {
          const c = board.cards.find(x => x.id === cardId)
          if (c?.progress) await mutateCanvas({ action: 'undo_progress', card: cardId, event: c.progress.event }, isEn() ? 'Reverted.' : '已撤回进展判断。')
        } else if (op === 'select') {
          ev.stopPropagation()
          if (chosen.has(cardId)) chosen.delete(cardId)
          else chosen.add(cardId)
          render(false)
        } else if (op === 'dispatch') {
          const ids = chosen.size ? [...chosen] : [...points.keys()]
          await openDispatchFor(ids)
        } else if (op === 'send') await submitDispatch()
        else if (op === 'needs') { filters.needs = !filters.needs; render(true) }
        else if (op === 'clear') { filters = {}; render(true) }
        else if (op === 'fit') { centerAll(); persist(false) }
        else if (op === 'reset') { pins = {}; savePins(true); layoutKey = ''; render(true); persist(false) }
        else if (op === 'actual' || op === 'in' || op === 'out') {
          const factor = op === 'actual' ? (1 / view.scale) : op === 'in' ? 1.25 : 0.8
          applyView(zoomAround(view, area.clientWidth / 2, area.clientHeight / 2, op === 'actual' ? 1 : view.scale * factor))
          persist(true)
        }
      })
    }, { signal })

    root.addEventListener('change', ev => {
      if (ev.target.dataset.filter) {
        filters[ev.target.dataset.filter] = ev.target.value
        render(true)
      } else if (ev.target.name === 'kind') {
        const eff = dialog.querySelector('[data-effect]')
        if (eff) eff.textContent = LINE_EFFECTS()[ev.target.value] ?? ''
      }
    }, { signal })

    bindCanvasGestures(area, {
      get busy() { return busy || !board },
      setDragging(flag) { dragging = flag },
      get board() { return board },
      get points() { return points },
      get view() { return view || { x: 0, y: 0, scale: 1 } },
      applyView,
      persist,
      updateDragVisuals: (cardId, ownFrameId) => updateIncidentEdgesAndFrame(cardId, ownFrameId),
      onCancelCard: (cardId, startPos, ownFrameId) => {
        if (cardId && startPos) {
          points.set(cardId, startPos)
          const el = world.querySelector(`[data-task="${CSS.escape(cardId)}"]`)
          if (el) { el.style.left = `${startPos.x}px`; el.style.top = `${startPos.y}px` }
          updateIncidentEdgesAndFrame(cardId, ownFrameId)
        }
      },
      onConnect: (fromId, toId) => showDialog(connectDialogHtml(board, fromId, toId, esc), { id: fromId }),
      onDropCard: (cardId, pos, startPos, droppedFrameId, outsideOwnFrameId, dockAssistantId) => {
        if (dockAssistantId) {
          points.set(cardId, startPos)
          drawScene()
          const batch = chosen.has(cardId) && chosen.size > 1 ? [...chosen] : [cardId]
          void runGuarded(() => openDispatchFor(batch, dockAssistantId))
          return
        }
        if (droppedFrameId) {
          void runGuarded(async () => {
            try {
              await mutateCanvas({ action: 'assign_frame', card: cardId, frameId: droppedFrameId }, isEn() ? 'Moved into clue.' : '已拖入线索框。', pos)
            } catch (err) {
              points.set(cardId, startPos)
              drawScene()
              throw err
            }
          })
          return
        }
        if (outsideOwnFrameId) {
          points.set(cardId, startPos)
          drawScene()
          void runGuarded(() => mutateCanvas({ action: 'detach', card: cardId, frameId: outsideOwnFrameId }, t('clue_detached_note'), pos))
          return
        }
        pins = Object.fromEntries(positions)
        pins[cardId] = pos
        positions.set(cardId, pos)
        points.set(cardId, pos)
        layoutKey = layoutKeyOf()
        savePins()
        updateIncidentEdgesAndFrame(cardId, board.frames?.find(f => f.cards.includes(cardId))?.id)
        persist(true)
      },
      onDropFrame: (dropFrameId, keepFrameId, dockAssistantId) => {
        const frame = board.frames.find(f => f.id === dropFrameId)
        if (!frame) return
        if (dockAssistantId) {
          void runGuarded(() => openDispatchFor(frame.cards, dockAssistantId))
        } else if (keepFrameId && keepFrameId !== dropFrameId) {
          void runGuarded(() => mutateCanvas({ action: 'merge_frames', keepFrameId, dropFrameId }, t('clue_merged_note')))
        }
      },
    }, signal)

    function bindRefreshButton(hdr) {
      const refreshBtn = hdr?.querySelector('#btn-refresh')
      if (refreshBtn) refreshBtn.onclick = () => void runGuarded(() => reloadBoard(false))
    }
    bindRefreshButton(headerEl)

    activeInstance = {
      controller,
      bodyEl,
      ownerKey,
      root,
      bindRefreshButton,
      showFocus,
      refreshIfIdle: async () => {
        if (busy || dragging || dialog.open) return
        await runGuarded(() => reloadBoard(false))
      },
    }

    void runGuarded(() => reloadBoard(true))
  }

  return { mount, unmount, unlinkHoldLine, focusCard }
}

function bindCanvasGestures(area, host, signal) {
  let drag = null
  const local = e => {
    const r = area.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const dockAt = e => document.elementFromPoint(e.clientX, e.clientY)?.closest('.dock-slot[data-rt]')?.dataset.rt ?? null

  area.addEventListener('pointerdown', e => {
    if (e.button !== 0 || host.busy || e.target.closest('.tc-empty, [data-line], [data-op="select"], .tc-frame-actions, .tc-btn-xs')) return
    const p = local(e)
    const frameHandle = e.target.closest('[data-frame-handle]')
    const port = e.target.closest('[data-port]')
    const cardEl = e.target.closest('[data-task]')
    const id = cardEl?.dataset.task
    const ownFrame = id ? host.board.frames.find(f => f.cards.includes(id)) : null
    drag = {
      pointerId: e.pointerId,
      p,
      view: host.view,
      frameId: frameHandle?.dataset.frameHandle ?? null,
      cardEl,
      id,
      port,
      start: id ? host.points.get(id) : null,
      ownFrameId: ownFrame?.id ?? null,
      ownBox: ownFrame ? frameBounds(ownFrame.cards.filter(cid => host.points.has(cid)), host.points) : null,
      moved: false,
      captured: false,
    }
  }, { signal })

  area.addEventListener('pointermove', e => {
    if (!drag || drag.pointerId !== e.pointerId) return
    const p = local(e)
    const dx = p.x - drag.p.x
    const dy = p.y - drag.p.y
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    if (!drag.moved) {
      drag.moved = true
      host.setDragging(true)
      try {
        area.setPointerCapture(e.pointerId)
        drag.captured = true
      } catch {}
    }
    e.preventDefault()

    const overDock = dockAt(e)
    document.querySelectorAll('.dock-slot[data-rt]').forEach(slot => {
      slot.classList.toggle('drop-target', slot.dataset.rt === overDock)
    })

    if (drag.frameId) {
      area.classList.add('tc-dragging')
      const overFrame = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-frame]')?.dataset.frame
      area.querySelectorAll('.tc-frame').forEach(f => f.classList.toggle('tc-drop-hover', f.dataset.frame === overFrame && overFrame !== drag.frameId))
    } else if (!drag.id) {
      area.classList.add('tc-dragging')
      host.applyView({ ...drag.view, x: drag.view.x + dx, y: drag.view.y + dy })
    } else if (drag.port) {
      area.classList.add('tc-linking')
      const worldPt = screenToWorld(host.view, p.x, p.y)
      area.querySelector('.tc-drag-line')?.setAttribute('d', `M${drag.start.x + CARD_W} ${drag.start.y + CARD_H / 2} L${worldPt.x} ${worldPt.y}`)
    } else {
      area.classList.add('tc-dragging')
      const cur = { x: drag.start.x + dx / drag.view.scale, y: drag.start.y + dy / drag.view.scale }
      host.points.set(drag.id, cur)
      drag.cardEl.classList.add('tc-moving')
      drag.cardEl.style.left = `${cur.x}px`
      drag.cardEl.style.top = `${cur.y}px`
      host.updateDragVisuals(drag.id, drag.ownFrameId)
    }
  }, { signal })

  const clearDragClasses = () => {
    host.setDragging(false)
    area.classList.remove('tc-dragging', 'tc-linking')
    area.querySelectorAll('.tc-drop-hover').forEach(el => el.classList.remove('tc-drop-hover'))
    area.querySelector('.tc-moving')?.classList.remove('tc-moving')
    area.querySelector('.tc-drag-line')?.removeAttribute('d')
    document.querySelectorAll('.dock-slot[data-rt]').forEach(s => s.classList.remove('drop-target'))
  }

  area.addEventListener('pointercancel', e => {
    if (!drag || drag.pointerId !== e.pointerId) return
    const cur = drag
    drag = null
    clearDragClasses()
    if (!cur.moved) return
    if (!cur.frameId && !cur.id) {
      host.applyView(cur.view)
    } else if (cur.id && !cur.port) {
      host.onCancelCard(cur.id, cur.start, cur.ownFrameId)
    }
  }, { signal })

  area.addEventListener('pointerup', e => {
    if (!drag || drag.pointerId !== e.pointerId) return
    const cur = drag
    drag = null
    clearDragClasses()
    if (!cur.moved) return

    const dockRt = dockAt(e)
    if (cur.frameId) {
      const overFrame = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-frame]')?.dataset.frame
      host.onDropFrame(cur.frameId, overFrame, dockRt)
    } else if (!cur.id) {
      host.persist(true)
    } else if (cur.port) {
      const endCard = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-task]')
      if (endCard && endCard.dataset.task !== cur.id) host.onConnect(cur.id, endCard.dataset.task)
    } else {
      const pos = host.points.get(cur.id)
      const cx = pos.x + CARD_W / 2
      const cy = pos.y + CARD_H / 2
      const isOutsideOwn = cur.ownBox && (cx < cur.ownBox.x || cx > cur.ownBox.x + cur.ownBox.w || cy < cur.ownBox.y || cy > cur.ownBox.y + cur.ownBox.h)
      let targetFrameId = null
      for (const f of host.board.frames ?? []) {
        if (f.cards.includes(cur.id)) continue
        const box = frameBounds(f.cards.filter(cid => host.points.has(cid)), host.points)
        if (box && cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h) {
          targetFrameId = f.id
          break
        }
      }
      host.onDropCard(cur.id, pos, cur.start, targetFrameId, isOutsideOwn ? cur.ownFrameId : null, dockRt)
    }
  }, { signal })

  area.addEventListener('wheel', e => {
    e.preventDefault()
    if (host.busy || drag) return
    const { x, y } = local(e)
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? area.clientHeight : 1)
    if (!delta && e.deltaX) host.applyView({ ...host.view, x: host.view.x - e.deltaX })
    else host.applyView(zoomAround(host.view, x, y, host.view.scale * Math.exp(-Math.max(-200, Math.min(200, delta)) * (e.ctrlKey ? 0.008 : 0.002))))
    host.persist(true)
  }, { signal, passive: false })
}
