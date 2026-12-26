import { cliIconHtml, setupButton, detailStatus } from './session-view.js'
import { activeDetail } from './data/active-detail.js'
import { applyExecutionDetail } from './data/runtime-model.js'
import { bindHarnessCockpitEvents, renderHarnessCockpitHtml } from './harness-cockpit-ui.js'

const REDUCED_MOTION = () =>
  Boolean(document.body?.classList.contains('reduce-motion')) ||
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

/* SupaMec Runtime Dock & Session/Turn/PTY Controller */
import { t, isEn } from './i18n.js'

const SPRITE_META = {
  supamec: { cut: '/sprites/supamec-cut.png', apng: '/sprites/supamec-hover.png', sheet: '/sprites/supamec-sheet.png', frames: 16, fps: 12, pixel: false },
  codex: { cut: '/sprites/codex-cut.png', apng: '/sprites/codex-hover.png', sheet: '/sprites/codex-sheet.png', frames: 14, fps: 12, pixel: false },
  claude: { cut: '/sprites/claude-cut.png', apng: '/sprites/claude-hover.png', sheet: '/sprites/claude-sheet.png', frames: 16, fps: 8, pixel: true },
}

const spriteImages = {}
function loadSpriteSheet(preset, cb) {
  const meta = SPRITE_META[preset]
  if (!meta) return
  if (spriteImages[preset]?.complete && spriteImages[preset].naturalWidth > 0) {
    cb(spriteImages[preset], meta)
    return
  }
  if (!spriteImages[preset]) {
    const img = new Image()
    img.src = meta.sheet
    img._cbs = [cb]
    img.onload = () => {
      const list = img._cbs || []
      img._cbs = []
      list.forEach((fn) => fn(img, meta))
    }
    spriteImages[preset] = img
  } else {
    spriteImages[preset]._cbs?.push(cb)
  }
}

function drawFrame(canvas, img, meta, frameIdx) {
  if (!canvas || !img || !img.naturalWidth) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const cssSize = Number(canvas.dataset.size || 26)
  const target = Math.round(cssSize * dpr)
  if (canvas.width !== target || canvas.height !== target) {
    canvas.width = target
    canvas.height = target
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, target, target)
  ctx.imageSmoothingEnabled = !meta.pixel
  if (!meta.pixel) ctx.imageSmoothingQuality = 'high'
  const fw = img.naturalWidth / meta.frames
  const fh = img.naturalHeight
  ctx.drawImage(img, frameIdx * fw, 0, fw, fh, 0, 0, target, target)
}

// Single-active sprite player across the entire Runtime Dock
const player = {
  activeRtId: null,
  canvas: null,
  preset: null,
  raf: null,
  debounce: null,
  frame: 0,
  loops: 0,
  lastTick: 0,
  stop() {
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null }
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null }
    if (this.canvas && this.preset && spriteImages[this.preset]?.complete) {
      drawFrame(this.canvas, spriteImages[this.preset], SPRITE_META[this.preset], 0)
    }
    this.activeRtId = null
    this.canvas = null
    this.preset = null
    this.frame = 0
    this.loops = 0
  },
  scheduleHover(rtId, preset, canvas) {
    if (REDUCED_MOTION() || document.hidden || !SPRITE_META[preset]) return
    if (this.activeRtId === rtId && (this.raf || this.debounce)) return
    this.stop()
    this.activeRtId = rtId
    this.canvas = canvas
    this.preset = preset
    // 120ms debounce before starting
    this.debounce = setTimeout(() => {
      this.debounce = null
      if (this.activeRtId !== rtId || document.hidden || REDUCED_MOTION()) { this.stop(); return }
      loadSpriteSheet(preset, (img, meta) => {
        if (this.activeRtId !== rtId) return
        this.frame = 0
        this.loops = 0
        this.lastTick = performance.now()
        const stepMs = 1000 / meta.fps
        const tick = (now) => {
          if (this.activeRtId !== rtId || document.hidden || REDUCED_MOTION() || !document.contains(canvas)) {
            this.stop()
            return
          }
          if (now - this.lastTick >= stepMs) {
            this.lastTick = now - ((now - this.lastTick) % stepMs)
            this.frame += 1
            if (this.frame >= meta.frames) {
              this.frame = 0
              this.loops += 1
              if (this.loops >= 2) {
                drawFrame(canvas, img, meta, 0)
                this.raf = null
                return
              }
            }
            drawFrame(canvas, img, meta, this.frame)
          }
          this.raf = requestAnimationFrame(tick)
        }
        this.raf = requestAnimationFrame(tick)
      })
    }, 120)
  },
}

document.addEventListener('visibilitychange', () => { if (document.hidden) player.stop() })
window.addEventListener('blur', () => { player.stop() })

export function enforcementPillHtml(level, esc) {
  const map = {
    hard: { label: 'rtui_sandbox', hint: 'rtui_sandbox_hint', cls: 'enf-hard' },
    approval: { label: 'rtui_approval', hint: 'rtui_approval_hint', cls: 'enf-approval' },
    prompt: { label: 'rtui_prompt', hint: 'rtui_prompt_hint', cls: 'enf-prompt' },
  }
  // The pill names the enforcement level itself (hard / approval / prompt); the hint explains it.
  const name = Object.hasOwn(map, level) ? level : 'prompt'
  const m = map[name]
  return `<span class="enf-pill ${m.cls}" title="${esc(t(m.hint))}">${esc(name)}</span>`
}

const statusKeys = {
  blocked: 'rtui_blocked', running: 'rtui_running', working: 'rtui_running',
  needs_auth: 'rtui_login', offline: 'status_offline', ready: 'rtui_ready',
  idle: 'rtui_idle', done: 'rtui_done', completed: 'rtui_done',
  failed: 'rtui_failed', lost: 'rtui_lost',
}

function statusLabel(status) {
  return Object.hasOwn(statusKeys, status) ? t(statusKeys[status]) : status
}


export function createRuntimeController(ctx) {
  const { $, ui, esc, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, openInfoModal, avatarHtml } = ctx

  const rui = {
    dockCollapsed: false,
    expandedHostId: 'local',
    draftByRuntime: {}, // runtimeId -> { cwd, prompt, active }
    turnDrafts: new Map(),
    expandedCheckpoint: null,
    sessionTab: 'chat', // 'chat' | 'diff' | 'pty'
    commentingLine: null,
    strictHideOnResign: false,
    telemetryTimer: null,
    telemetryHideTimer: null,
    telemetryRtId: null,
    seenCompletedAt: {},
    rippleRtIds: new Set(),
    toastTimer: null,
    draggingSlot: null, // { id, hostId }
    initializedSeen: false,
    cockpits: new Map(), // runId -> { rev, value, loading }
  }

  function ensureRunCockpits(runs = []) {
    if (!ctx.apiGet || ui.data?.connection?.mode !== 'local') return rui.cockpits
    const now = Date.now()
    const map = new Map()
    for (const run of runs.slice(0, 8)) {
      const rev = `${run.updatedAt ?? 0}:${run.state ?? ''}`
      const cached = rui.cockpits.get(run.runId)
      if (cached?.value) map.set(run.runId, cached.value)
      const backoffActive = cached?.retryAfterMs && now < cached.retryAfterMs
      if (!cached || (cached.rev !== rev && !cached.loading && !backoffActive)) {
        rui.cockpits.set(run.runId, { rev: cached?.rev ?? null, value: cached?.value ?? null, loading: true, retryAfterMs: 0 })
        void ctx.apiGet(`/core/harness/runs/${encodeURIComponent(run.runId)}/cockpit`)
          .then(res => {
            const cockpit = res?.cockpit ?? res
            rui.cockpits.set(run.runId, { rev, value: cockpit, loading: false, retryAfterMs: 0 })
            if (ui.route.startsWith('runtime:')) renderAll()
          })
          .catch(() => {
            // Never cache the failed GET revision as succeeded and never erase prior valid cockpit state (#104.13)
            rui.cockpits.set(run.runId, {
              rev: cached?.rev ?? null,
              value: cached?.value ?? null,
              loading: false,
              retryAfterMs: Date.now() + 3000,
            })
          })
      }
    }
    return map
  }

  const execution = activeDetail(async s => {
    const path = '/core/harness/sessions/' + encodeURIComponent(s.id)
    const [transcript, diff] = await Promise.all([
      ctx.apiGet(path + '/transcript'),
      s.worktree ? ctx.apiGet(path + '/diff').catch(() => null) : null,
    ])
    return { transcript, diff }
  }, id => {
    if (ui.route !== 'session:' + id) return
    const input = $('sess-turn-input')
    const focused = input && document.activeElement === input
    renderAll()
    if (focused && $('sess-turn-input')) {
      $('sess-turn-input').focus({ preventScroll: true })
      $('sess-turn-input').setSelectionRange(input.selectionStart, input.selectionEnd)
    }
  }, {
    // A snapshot can finish after the turn without changing the session's revision.
    refreshWhile: data => ['capturing', 'reverting'].includes(data.transcript?.workspaceCheckpoint?.phase),
  })

  function showMicroToast(text) {
    let el = document.getElementById('micro-toast')
    if (!el) {
      el = document.createElement('div')
      el.id = 'micro-toast'
      el.className = 'micro-toast hidden'
      document.body.appendChild(el)
    }
    el.textContent = text
    el.classList.remove('hidden')
    clearTimeout(rui.toastTimer)
    rui.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  function getRtState() {
    return ui.data?.runtime || { hosts: [], runtimes: [], specs: [], skills: [], sessions: [], hubAuditLog: [] }
  }
  /** Where and with which program an execution runs, as host:program (local:codex); never the assistant's internal id. */
  function programTag(s) {
    const rt = getRtState().runtimes.find(r => r.id === s.runtimeId)
    return (rt?.hostId ?? 'local') + ':' + (rt?.preset && rt.preset !== 'custom' ? rt.preset : s.program)
  }


  function runtimeSessions(rtId) {
    return getRtState().sessions.filter((s) => s.runtimeId === rtId)
  }

  function runtimeActiveCount(rtId) {
    return runtimeSessions(rtId).filter((s) => s.status === 'working' || s.status === 'blocked').length
  }

  function runtimeVisualState(rt) {
    if (rt.auth === 'offline') return 'offline'
    if (rt.auth === 'login_required') return 'needs_auth'
    const list = runtimeSessions(rt.id)
    if (list.some((s) => s.status === 'blocked')) return 'blocked'
    if (list.some((s) => s.status === 'working')) return 'running'
    return 'ready'
  }

  function detectNewCompletions() {
    const st = getRtState()
    const latestByRt = {}
    for (const s of st.sessions) {
      if (s.lastCompletedAt) {
        latestByRt[s.runtimeId] = Math.max(latestByRt[s.runtimeId] || 0, s.lastCompletedAt)
      }
    }
    if (!rui.initializedSeen) {
      rui.seenCompletedAt = latestByRt
      rui.initializedSeen = true
      return
    }
    for (const [rtId, ts] of Object.entries(latestByRt)) {
      if (ts > (rui.seenCompletedAt[rtId] || 0)) {
        rui.seenCompletedAt[rtId] = ts
        rui.rippleRtIds.add(rtId)
        setTimeout(() => {
          rui.rippleRtIds.delete(rtId)
          document.querySelector(`.dock-slot[data-rt="${CSS.escape(rtId)}"] .dock-done-ring`)?.remove()
        }, 650)
      }
    }
  }

  function highestDockStatusColor() {
    const st = getRtState()
    const states = st.runtimes.filter((r) => !r.hidden).map(runtimeVisualState)
    if (states.includes('blocked')) return '#d4892a'
    if (states.includes('running')) return '#e04f33'
    if (states.includes('needs_auth')) return '#d4892a'
    return '#17634e'
  }

  function hidePopovers() {
    $('dock-ctx-menu')?.classList.add('hidden')
    $('dock-overflow-pop')?.classList.add('hidden')
    $('menubar-pop')?.classList.add('hidden')
  }

  function hideTelemetrySoon() {
    clearTimeout(rui.telemetryTimer)
    clearTimeout(rui.telemetryHideTimer)
    rui.telemetryHideTimer = setTimeout(() => {
      $('dock-telemetry')?.classList.add('hidden')
      rui.telemetryRtId = null
    }, 150)
  }

  function showTelemetryNow(rt, anchorEl) {
    const pop = $('dock-telemetry')
    // Opening an assistant can replace the slot before its delayed mouseleave.
    if (!pop || !anchorEl?.isConnected || !anchorEl.matches(':hover')) return
    const st = getRtState()
    const host = st.hosts.find((h) => h.id === rt.hostId)
    const sessions = runtimeSessions(rt.id)
    const activeCnt = sessions.filter((s) => s.status === 'working' || s.status === 'blocked').length
    const wtCnt = sessions.filter((s) => s.worktree).length
    const vs = runtimeVisualState(rt)
    const dotCls = vs === 'blocked' || vs === 'needs_auth' ? 'amber' : vs === 'running' ? 'purple' : vs === 'offline' ? 'gray' : 'green'
    const detachedCnt = sessions.filter((s) => s.link === 'detached').length

    pop.innerHTML = `
      <div class="tele-head">
        <span class="tele-icon">${cliIconHtml(rt.preset, rt.name, 22)}</span>
        <div style="min-width:0;flex:1">
          <div class="between" style="gap:4px">
            <span class="bold truncate" style="font-size:13px">${esc(rt.name)}</span>
            <span class="tele-state"><span class="led-dot ${dotCls}"></span>${esc(statusLabel(vs))}</span>
          </div>
          <div class="mono muted truncate" style="font-size:10.5px">${rt.version ? `v${esc(rt.version)}` : '—'} · ${esc(rt.channel.toUpperCase())}</div>
        </div>
      </div>
      <div class="tele-grid">
        <div><span class="muted">${esc(t('rtui_host'))}</span><strong class="truncate">${esc(host?.label || rt.hostId)}</strong></div>
        <div><span class="muted">${esc(t('rtui_latency'))}</span><strong class="mono">${rt.auth === 'offline' || host?.latencyMs == null ? '--' : `${esc(host.latencyMs)}ms`}</strong></div>
        <div><span class="muted">${esc(t('rtui_active_sessions'))}</span><strong class="mono">${activeCnt}</strong></div>
        <div><span class="muted">${esc(t('rtui_worktrees'))}</span><strong class="mono">${wtCnt}</strong></div>
      </div>
      ${detachedCnt > 0 ? `<div class="tele-warn">⚠ ${esc(t('rtui_disconnected_count', { n: detachedCnt }))}</div>` : ''}
      ${rt.authHint ? `<div class="tele-hint">${esc(rt.authHint)}</div>` : ''}
      <div class="row-wrap" style="gap:4px;margin-top:2px">
        ${rt.capabilities.slice(0, 3).map((c) => enforcementPillHtml(c.enforcement, esc)).join('')}
      </div>
      <div class="tele-actions">
        ${rt.auth === 'ok'
          ? `<button data-tele-new="${esc(rt.id)}" class="btn-ink-sm" style="flex:1">${esc(t('rtui_new_session'))}</button>`
          : `<span class="text-xs muted">${esc(t('rtui_unavailable'))}</span>`
        }
      </div>
    `
    const dockRect = $('runtime-dock')?.getBoundingClientRect()
    const rect = anchorEl.getBoundingClientRect()
    pop.classList.remove('hidden')
    const top = Math.max(10, Math.min(window.innerHeight - pop.offsetHeight - 12, rect.top - 8))
    pop.style.left = `${(dockRect ? dockRect.right : rect.right) + 8}px`
    pop.style.top = `${top}px`
    rui.telemetryRtId = rt.id

    pop.onmouseenter = () => clearTimeout(rui.telemetryHideTimer)
    pop.onmouseleave = () => hideTelemetrySoon()
    pop.querySelector('[data-tele-new]')?.addEventListener('click', () => {
      pop.classList.add('hidden')
      openRuntimePanel(rt.id, { focusCwd: true })
    })
  }

  function slotHtml(rt, idxGlobal, hidden) {
    const vs = runtimeVisualState(rt)
    const activeCnt = runtimeActiveCount(rt.id)
    const selected = ui.route === `runtime:${rt.id}`
    const ripple = rui.rippleRtIds.has(rt.id)
    const ledCls = vs === 'blocked' || vs === 'needs_auth' ? 'amber' : vs === 'running' ? 'purple' : vs === 'offline' ? 'gray' : 'green'
    const iconInner = rt.hasSprite && SPRITE_META[rt.preset] && vs !== 'offline'
      ? `<canvas class="dock-sprite-canvas ${rt.preset === 'claude' ? 'pixel-crisp' : ''}" data-preset="${esc(rt.preset)}" data-size="26" width="52" height="52"></canvas>`
      : cliIconHtml(rt.preset, rt.name, 26)

    const runningArc = vs === 'running'
      ? `<svg class="dock-arc" viewBox="0 0 44 44" aria-hidden="true">
           <rect x="2" y="2" width="40" height="40" rx="11" ry="11" fill="none" stroke="#e04f33" stroke-width="2" pathLength="100" stroke-dasharray="22 78" stroke-linecap="round"/>
         </svg>`
      : ''

    return `
      <button
        class="dock-slot state-${vs} ${selected ? 'selected' : ''}${hidden ? ' hidden' : ''}"
        data-rt="${esc(rt.id)}"
        data-host="${esc(rt.hostId)}"
        data-shortcut="${idxGlobal + 1}"
        draggable="true"
        aria-label="${esc(rt.name)} (${esc(rt.hostId)})"
      >
        ${selected ? '<span class="dock-active-pill"></span>' : ''}
        ${runningArc}
        ${ripple ? '<span class="dock-done-ring"></span>' : ''}
        <span class="dock-mag">${iconInner}</span>
        <span class="dock-led ${ledCls}"></span>
        ${activeCnt >= 1 ? `<span class="dock-count-badge">${activeCnt}</span>` : ''}
      </button>
    `
  }

  function bindSlotEvents(btn, rt) {
    const vs = runtimeVisualState(rt)
    const mag = btn.querySelector('.dock-mag')
    const canvas = btn.querySelector('.dock-sprite-canvas')
    if (canvas && SPRITE_META[rt.preset]) {
      loadSpriteSheet(rt.preset, (img, meta) => drawFrame(canvas, img, meta, 0))
    }

    btn.onmouseenter = () => {
      clearTimeout(rui.telemetryHideTimer)
      if (canvas && (vs === 'ready' || vs === 'running' || vs === 'blocked')) {
        player.scheduleHover(rt.id, rt.preset, canvas)
      }
      clearTimeout(rui.telemetryTimer)
      rui.telemetryTimer = setTimeout(() => showTelemetryNow(rt, btn), 450)
    }
    btn.onmousemove = (e) => {
      if (REDUCED_MOTION() || vs === 'offline' || !mag) return
      const r = btn.getBoundingClientRect()
      const nx = ((e.clientX - r.left) / r.width - 0.5) * 2
      const ny = ((e.clientY - r.top) / r.height - 0.5) * 2
      mag.style.transform = `translate(${(nx * 2).toFixed(2)}px, ${(ny * 2).toFixed(2)}px)`
    }
    btn.onmouseleave = () => {
      if (mag) mag.style.transform = ''
      if (player.activeRtId === rt.id) player.stop()
      hideTelemetrySoon()
    }
    btn.onclick = (e) => {
      e.stopPropagation()
      hidePopovers()
      $('dock-telemetry')?.classList.add('hidden')
      if (vs === 'offline') {
        btn.classList.remove('dock-shake')
        void btn.offsetWidth
        btn.classList.add('dock-shake')
        showMicroToast(rt.authHint || t('rtui_unavailable_named', { name: rt.name }))
        return
      }
      if (vs === 'blocked') {
        const blk = runtimeSessions(rt.id).find((s) => s.status === 'blocked')
        if (blk && e.shiftKey) {
          openSessionStage(blk.id)
          return
        }
      }
      openRuntimePanel(rt.id)
    }
    btn.oncontextmenu = (e) => {
      e.preventDefault()
      e.stopPropagation()
      $('dock-telemetry')?.classList.add('hidden')
      showSlotContextMenu(rt, e.clientX, e.clientY)
    }

    // Reorder within host group
    btn.ondragstart = (e) => {
      rui.draggingSlot = { id: rt.id, hostId: rt.hostId }
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('application/x-supamec-slot', JSON.stringify(rui.draggingSlot))
      btn.classList.add('dragging-slot')
    }
    btn.ondragend = () => {
      rui.draggingSlot = null
      btn.classList.remove('dragging-slot')
      document.querySelectorAll('.dock-slot').forEach((el) => el.classList.remove('drop-target', 'drag-dim'))
    }
    btn.ondragover = (e) => {
      if (rui.draggingSlot && rui.draggingSlot.hostId === rt.hostId && rui.draggingSlot.id !== rt.id) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        btn.classList.add('drop-reorder')
      }
    }
    btn.ondragleave = () => {
      btn.classList.remove('drop-target', 'drop-reorder')
    }
    btn.ondrop = async (e) => {
      e.preventDefault()
      btn.classList.remove('drop-target', 'drop-reorder')
      document.querySelectorAll('.dock-slot').forEach((el) => el.classList.remove('drag-dim', 'drop-target'))
      if (rui.draggingSlot && rui.draggingSlot.hostId === rt.hostId && rui.draggingSlot.id !== rt.id) {
        const list = getRtState().runtimes
          .filter((r) => r.hostId === rt.hostId && !r.hidden)
          .sort((a, b) => a.order - b.order)
          .map((r) => r.id)
        const fromIdx = list.indexOf(rui.draggingSlot.id)
        const toIdx = list.indexOf(rt.id)
        if (fromIdx >= 0 && toIdx >= 0) {
          const [moved] = list.splice(fromIdx, 1)
          list.splice(toIdx, 0, moved)
          await apiPost('/desk/runtimes/reorder', { hostId: rt.hostId, ids: list })
          await refresh()
        }
      }
    }
  }

  function showSlotContextMenu(rt, x, y) {
    hidePopovers()
    const menu = $('dock-ctx-menu')
    if (!menu) return
    menu.innerHTML = `
      <div class="fmenu-head">${esc(rt.name)} · <span class="mono">${esc(rt.hostId)}</span></div>
      ${rt.auth === 'ok' ? `<button data-cm="new">${esc(t('rtui_new_session'))}</button>` : ''}
      <button data-cm="open">${esc(t('rtui_open_assistant'))}</button>
      <div class="fmenu-sep"></div>
      <button data-cm="hide" class="danger-item">${esc(t('rtui_hide_assistant'))}</button>
    `
    menu.classList.remove('hidden')
    menu.style.left = `${Math.min(window.innerWidth - 215, x + 4)}px`
    menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 10, y + 4)}px`
    menu.querySelectorAll('[data-cm]').forEach((b) => {
      b.onclick = async () => {
        menu.classList.add('hidden')
        const a = b.dataset.cm
        if (a === 'new') openRuntimePanel(rt.id, { focusCwd: true })
        else if (a === 'open') openRuntimePanel(rt.id)
        else if (a === 'hide') {
          await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { hidden: true })
          showMicroToast(t('rtui_hidden', { name: rt.name }))
          await refresh()
        }
      }
    })
  }

  function showOverflowPopover(host, extraRts, anchorEl) {
    hidePopovers()
    const pop = $('dock-overflow-pop')
    if (!pop) return
    pop.innerHTML = `
      <div class="fmenu-head">${esc(host.label)} · ${esc(t('rtui_more_assistants', { n: extraRts.length }))}</div>
      <div class="overflow-grid">
        ${extraRts.map((r) => `
          <button class="overflow-cell" data-ov-rt="${esc(r.id)}">
            ${cliIconHtml(r.preset, r.name, 22)}
            <span class="truncate">${esc(r.name)}</span>
          </button>
        `).join('')}
      </div>
    `
    const rect = anchorEl.getBoundingClientRect()
    pop.classList.remove('hidden')
    pop.style.left = `${rect.right + 10}px`
    pop.style.top = `${Math.max(12, Math.min(window.innerHeight - pop.offsetHeight - 12, rect.top))}px`
    pop.querySelectorAll('[data-ov-rt]').forEach((b) => {
      b.onclick = () => {
        pop.classList.add('hidden')
        openRuntimePanel(b.dataset.ovRt)
      }
    })
  }

  function renderDock() {
    if (!ui.route.startsWith('session:')) execution.clear()
    detectNewCompletions()
    const dock = $('runtime-dock')
    const strip = $('dock-edge-strip')
    if (!dock || !strip) return

    dock.classList.toggle('collapsed', rui.dockCollapsed)
    strip.classList.toggle('hidden', !rui.dockCollapsed)
    strip.style.background = highestDockStatusColor()

    const st = getRtState()
    const accordion = st.hosts.length > 2
    if (!st.hosts.some((h) => h.id === rui.expandedHostId)) rui.expandedHostId = st.hosts[0]?.id || 'local'

    let globalIdx = 0
    const groupsEl = $('dock-groups')
    groupsEl.innerHTML = st.hosts.map((host, hIdx) => {
      const list = st.runtimes
        .filter((r) => r.hostId === host.id && !r.hidden && r.listed !== false)
        .sort((a, b) => a.order - b.order)
      const isExpanded = !accordion || rui.expandedHostId === host.id
      const sep = hIdx > 0 ? '<div class="dock-sep"></div>' : ''

      if (!isExpanded) {
        const states = list.map(runtimeVisualState)
        const aggCls = states.includes('blocked') || states.includes('needs_auth') ? 'amber' : states.includes('running') ? 'purple' : states.every((x) => x === 'offline') ? 'gray' : 'green'
        return `
          ${sep}
          <button class="dock-host-tile" data-expand-host="${esc(host.id)}" title="${esc(t('rtui_expand_host', { host: host.label, n: list.length }))}">
            <span>${esc(host.shortLabel.slice(0, 2).toUpperCase())}</span>
            <span class="dock-led mini ${aggCls}"></span>
          </button>
        `
      }

      const overflow = list.length > 5
      const shown = overflow ? list.slice(0, 4) : list
      const rest = overflow ? list.slice(4) : []
      const slotsHtml = shown.map((rt) => slotHtml(rt, globalIdx++)).join('')
      const extraHtml = host.id === 'local' ? rest.map(rt => slotHtml(rt, globalIdx++, true)).join('') : ''
      const moreHtml = overflow
        ? `<button class="dock-slot dock-more-slot" data-more-host="${esc(host.id)}" title="${esc(t('rtui_expand_more', { n: rest.length }))}">+${rest.length}</button>`
        : ''
      return `
        ${sep}
        <div class="dock-group">
          ${st.hosts.length > 1 ? `<div class="dock-group-label" title="${esc(host.label)} · ${esc(host.address)}">${esc(host.id === 'local' ? t('host_local') : host.shortLabel)}</div>` : ''}
          <div class="dock-slot-col">${slotsHtml}${extraHtml}${moreHtml}</div>
        </div>
      `
    }).join('') + `
      <div class="dock-sep"></div>
      <button id="btn-dock-add" class="dock-add-slot" title="${esc(t('session_add'))}" aria-label="${esc(t('session_add'))}">
        <span>+</span>
        ${st.recentScanHit ? `<span class="dock-scan-dot" title="${esc(t('rtui_detected'))}"></span>` : ''}
      </button>
    `

    groupsEl.querySelectorAll('.dock-slot[data-rt]').forEach((btn) => {
      const rt = st.runtimes.find((r) => r.id === btn.dataset.rt)
      if (rt) bindSlotEvents(btn, rt)
    })
    groupsEl.querySelectorAll('[data-expand-host]').forEach((b) => {
      b.onclick = () => { rui.expandedHostId = b.dataset.expandHost; renderDock() }
    })
    groupsEl.querySelectorAll('[data-more-host]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation()
        const host = st.hosts.find((h) => h.id === b.dataset.moreHost)
        const extra = st.runtimes.filter((r) => r.hostId === b.dataset.moreHost && !r.hidden && r.listed !== false).sort((a, b2) => a.order - b2.order).slice(4)
        if (host) {
          showOverflowPopover(host, extra, b)
          if (host.id === 'local' && e.detail === 0) $('dock-overflow-pop')?.querySelector('[data-ov-rt]')?.focus()
        }
      }
    })
    $('btn-dock-add')?.addEventListener('click', ctx.onNewAssistant)
    renderMenuBarPill()
  }

  function renderMenuBarPill() {
    const pill = $('btn-menubar-sim')
    if (!pill) return
    if (ui.sseLive === false) {
      pill.innerHTML = `<span class="led-dot" style="background:#dc2626"></span><span style="color:#b91c1c">${esc(t('status_offline'))}</span>`
      pill.title = t('status_offline')
      return
    }
    const st = getRtState()
    const running = st.sessions.filter((s) => s.status === 'working').length
    const blocked = st.sessions.filter((s) => s.status === 'blocked').length
    const dotCls = blocked > 0 ? 'amber' : running > 0 ? 'purple' : 'green'
    const label = blocked > 0
      ? (running ? t('status_pending_run', { run: running, blk: blocked }) : t('status_pending_only', { blk: blocked }))
      : running > 0 ? t('status_running_only', { run: running }) : t('status_online')
    pill.innerHTML = `<span class="led-dot ${dotCls}"></span><span>${esc(label)}</span>`
    pill.title = label
  }

  function toggleMenuBarPop(anchor) {
    const pop = $('menubar-pop')
    if (!pop) return
    const wasOpen = !pop.classList.contains('hidden')
    hidePopovers()
    if (wasOpen) return
    const st = getRtState()
    const blockedList = st.sessions.filter((s) => s.status === 'blocked')
    const activeList = st.sessions.filter((s) => s.status === 'working')
    const history = st.sessions.filter(s => s.status !== 'blocked' && s.status !== 'working')
    pop.innerHTML = `
      <div class="between" style="padding:2px 2px 8px;border-bottom:1px solid var(--pc-line)">
        <span class="bold text-xs">${esc(t('rtui_overview'))}</span>
        <span class="mono muted" style="font-size:10.5px">${esc(t('rtui_hosts', { n: st.hosts.length }))}</span>
      </div>
      ${blockedList.length ? blockedList.map((s) => {
        const perm = s.turns.find((t) => t.status === 'blocked' && t.permission && !t.permission.decision)?.permission
        return `
          <div class="mb-item warn">
            <div class="between text-xs"><span class="bold truncate">${esc(s.title)}</span><span class="mono" style="color:var(--pc-warn)">${esc(t('rtui_blocked'))}</span></div>
            ${perm ? `<div class="mono truncate" style="font-size:10.5px;color:var(--pc-muted)">$ ${esc(perm.command)}</div>
              <div class="row" style="gap:5px;margin-top:4px">
                <button data-mb-allow="${esc(perm.id)}" class="btn-ink-sm" style="height:22px;font-size:11px;padding:0 8px">${esc(t('rtui_allow_once'))}</button>
                <button data-mb-open="${esc(s.id)}" class="btn-pill" style="height:22px;font-size:11px;padding:0 8px">${esc(t('rtui_view'))}</button>
              </div>` : `<button data-mb-open="${esc(s.id)}" class="btn-pill" style="height:22px;font-size:11px;margin-top:4px">${esc(t('rtui_view'))}</button>`}
          </div>
        `
      }).join('') : `<div class="text-xs muted" style="padding:8px 2px">${esc(t('rtui_nothing_pending'))}</div>`}
      ${activeList.map((s) => `
        <button data-mb-open="${esc(s.id)}" class="mb-row">
          <span class="led-dot purple"></span>
          <span class="truncate">${esc(s.title)}</span>
          <span class="mono muted" style="font-size:10.5px">${esc(s.runtimeId)}</span>
        </button>
      `).join('')}
      ${history.length ? `<details>
        <summary class="text-xs">${esc(t('rtui_history'))} · ${history.length}</summary>
        ${history.map(s => `<button data-mb-open="${esc(s.id)}" class="mb-row">
          <span class="truncate">${esc(s.title)}</span>
          <span class="mono muted">${esc(statusLabel(s.status))}</span>
        </button>`).join('')}
      </details>` : ''}
      <div class="between" style="padding-top:8px;border-top:1px solid var(--pc-line);margin-top:4px">
        <button id="mb-toggle-dock" class="btn-link muted">${esc(t(rui.dockCollapsed ? 'rtui_expand_dock' : 'rtui_collapse_dock'))}</button>
        <button id="mb-open-lib" class="btn-link">${esc(t('settings_assistants'))}</button>
      </div>
    `
    const rect = anchor.getBoundingClientRect()
    pop.classList.remove('hidden')
    pop.style.left = `${Math.max(12, Math.min(window.innerWidth - 290, rect.left - 80))}px`
    pop.style.top = `${rect.bottom + 8}px`

    pop.querySelectorAll('[data-mb-allow]').forEach((b) => {
      b.onclick = async () => {
        pop.classList.add('hidden')
        await apiPost(`/desk/permissions/${encodeURIComponent(b.dataset.mbAllow)}`, { decision: 'once' })
        showMicroToast(t('rtui_approved_once'))
        await refresh()
        setTimeout(() => refresh(), 1000)
      }
    })
    pop.querySelectorAll('[data-mb-open]').forEach((b) => {
      b.onclick = () => { pop.classList.add('hidden'); openSessionStage(b.dataset.mbOpen) }
    })
    $('mb-toggle-dock')?.addEventListener('click', () => { pop.classList.add('hidden'); toggleDockCollapse() })
    $('mb-open-lib')?.addEventListener('click', () => { pop.classList.add('hidden'); ctx.onAssistants() })
  }

  function openRuntimePanel(rtId, opts = {}) {
    ui.route = `runtime:${rtId}`
    if (opts.focusCwd) {
      const rt = getRtState().runtimes.find((r) => r.id === rtId)
      if (!rui.draftByRuntime[rtId]) {
        rui.draftByRuntime[rtId] = {
          cwd: rt?.recentCwds[0] || '',
          prompt: '',
          active: true,
        }
      } else {
        rui.draftByRuntime[rtId].active = true
      }
    }
    renderAll()
    if (opts.focusCwd) setTimeout(() => document.getElementById('rt-draft-cwd')?.focus(), 40)
  }

  function openSessionStage(sessId, tab = 'chat') {
    ui.route = `session:${sessId}`
    rui.sessionTab = tab
    renderAll()
  }

  function renderRuntimeStage(rtId) {
    const st = getRtState()
    const rt = st.runtimes.find((r) => r.id === rtId)
    if (!rt) { ui.route = 'desk'; renderAll(); return }
    const host = st.hosts.find((h) => h.id === rt.hostId)
    const sessions = runtimeSessions(rt.id)
    const blockedSess = sessions.filter((s) => s.status === 'blocked')
    const activeSess = sessions.filter(s => !['blocked', 'lost'].includes(s.status))
    const resumable = sessions.filter((s) => s.status === 'lost')
    const siblingsOnOtherHosts = st.runtimes.filter((r) => r.cli === rt.cli && !r.hidden)
    const vs = runtimeVisualState(rt)
    const draft = rui.draftByRuntime[rt.id] || {
      cwd: rt.recentCwds[0] || '',
      prompt: '',
      active: false,
    }
    rui.draftByRuntime[rt.id] = draft
    const hasDetached = sessions.some((s) => s.link === 'detached')

    $('stage-header').innerHTML = `
      <div class="row" style="gap:12px;min-width:0">
        <div class="rt-head-squircle">${cliIconHtml(rt.preset, rt.name, 26)}</div>
        <div style="min-width:0">
          <div class="row" style="gap:7px">
            <h1 class="stage-title">${esc(rt.name)}</h1>
            <span class="badge badge-neutral mono">${rt.version ? `v${esc(rt.version)}` : '—'}</span>
            <span class="badge badge-purple mono">${esc(rt.channel.toUpperCase())}</span>
            <span class="badge ${vs === 'blocked' ? 'badge-warn' : vs === 'running' ? 'badge-purple' : 'badge-green'}">${esc(statusLabel(vs))}</span>
          </div>
          <div class="text-xs muted truncate">${esc(t('rtui_assistant_host', { host: host?.label || rt.hostId }))}</div>
        </div>
      </div>
      <div class="row-wrap" style="gap:8px">
        ${setupButton(rt.id, esc)}
        ${siblingsOnOtherHosts.length > 1 ? `
          <div class="pill-switch compact">
            ${siblingsOnOtherHosts.map((sib) => {
              const sh = st.hosts.find((h) => h.id === sib.hostId)
              return `<button data-rt-switch="${esc(sib.id)}" class="${sib.id === rt.id ? 'active' : ''}">${esc(sh?.shortLabel || sib.hostId)}</button>`
            }).join('')}
          </div>
        ` : ''}
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `

    $('stage-body').innerHTML = `
      <div class="rt-stage-wrap">
        <div class="rt-stage-scroll">
          <div class="rt-stage-inner">
            ${renderHarnessCockpitHtml({
              esc,
              assistantName: id => st.runtimes.find(r => r.id === id || r.specId === id)?.name || id,
            }, {
              runs: st.runs ?? [],
              sessions: st.sessions ?? [],
              tasks: ui.data?.harnessTasks ?? [],
              cockpits: ensureRunCockpits((st.runs ?? []).filter(run => (st.sessions ?? []).some(s => s.runId === run.runId && s.runtimeId === rt.id))),
              filterRuntimeId: rt.id,
            })}
            ${blockedSess.length ? `
              <section class="stack-sm">
                <div class="rt-sec-head"><span class="led-dot amber"></span><span>${esc(t('rtui_pending_count', { n: blockedSess.length }))}</span></div>
                ${blockedSess.map((s) => renderInlineBlockedCard(s)).join('')}
              </section>
            ` : ''}

            <section class="stack-sm">
              <div class="between">
                <div class="rt-sec-head"><span>${esc(t('rtui_session_count', { n: activeSess.length }))}</span></div>
                <span class="text-xs muted">${esc(t('rtui_standalone_hint'))}</span>
              </div>
              ${activeSess.length ? activeSess.map((s) => renderSessionListCard(s)).join('') : `<div class="empty-box">${esc(t('rtui_empty'))}</div>`}
            </section>

            ${resumable.length ? `
              <section class="stack-sm">
                <div class="rt-sec-head"><span>${esc(t('rtui_interrupted'))}</span></div>
                ${resumable.map((s) => `
                  <div class="rt-sess-card lost">
                    <div class="between row-wrap">
                      <div style="min-width:0">
                        <div class="row" style="gap:6px">
                          <span class="bold">${esc(s.title)}</span>
                          <span class="tag-lost">${esc(t('rtui_lost'))}</span>
                          <span class="badge badge-neutral mono">${esc(s.nativeSessionId)}</span>
                        </div>
                        <div class="text-xs muted mono" style="margin-top:3px">${esc(s.cwd)}${s.branch ? ` · ${esc(s.branch)}` : ''} · ${esc(s.episodeId ? t('rtui_linked_to', { title: s.episodeTitle || s.episodeId }) : t('rtui_unlinked'))}</div>
                      </div>
                      <div class="row" style="gap:6px">
                        <button data-resume-sess="${esc(s.id)}" class="btn-agent">${esc(t('rtui_resume_session'))}</button>
                        <button data-open-sess="${esc(s.id)}" class="btn-pill">${esc(t('rtui_history'))}</button>
                      </div>
                    </div>
                  </div>
                `).join('')}
              </section>
            ` : ''}

            <section class="panel-card">
              <div class="between text-xs">
                <span class="bold">${esc(t('rtui_environment'))}</span>
                ${rt.hasSprite && SPRITE_META[rt.preset] ? `<span class="row" style="gap:6px"><img src="${SPRITE_META[rt.preset].apng}" alt="${esc(t('rtui_animated'))}" style="width:18px;height:18px;${rt.preset === 'claude' ? 'image-rendering:pixelated;' : ''}" /><span class="muted">${esc(t('rtui_animated'))}</span></span>` : `<span class="muted">${esc(t('rtui_static'))}</span>`}
              </div>
              <div class="rt-env-grid text-xs">
                <div><span class="muted">${esc(t('rtui_binary'))}</span><code class="mono truncate">${esc(rt.binaryPath)}</code></div>
                <div><span class="muted">${esc(t('rtui_daemon'))}</span><span>${esc(host?.daemon || '')}</span></div>
                <div><span class="muted">${esc(t('rtui_os_sandbox'))}</span><span>${esc(rt.sandboxBackend || '')}</span></div>
                <div><span class="muted">${esc(t('rtui_protocol'))}</span><span class="mono">${esc(rt.channel.toUpperCase())} · JSON-RPC 2.0</span></div>
              </div>
              <div class="stack-sm" style="gap:6px;margin-top:6px">
                ${rt.capabilities.map((c) => `
                  <div class="cap-row text-xs">
                    <div class="row" style="gap:7px">
                      ${enforcementPillHtml(c.enforcement, esc)}
                      <span class="bold">${esc(c.label)}</span>
                    </div>
                    <span class="muted">${esc(c.note)}</span>
                  </div>
                `).join('')}
              </div>
            </section>
          </div>
        </div>

        <div class="rt-draft-bar ${draft.active ? 'is-drafting' : ''}">
          <div class="rt-draft-inner">
            <div class="between text-xs" style="margin-bottom:6px">
              <div class="row" style="gap:6px">
                <span class="bold" style="color:${draft.active ? 'var(--pc-agent)' : 'var(--pc-ink)'}">
                  ${esc(t(draft.active ? 'rtui_drafting' : 'rtui_new_session'))}
                </span>
                <span class="muted">${esc(t('rtui_draft_hint'))}</span>
              </div>
              ${draft.active ? `<button id="rt-draft-clear" class="btn-link muted">${esc(t('rtui_cancel_draft'))}</button>` : ''}
            </div>
            <div class="row-wrap" style="gap:6px;margin-bottom:8px">
              <label class="draft-field">
                <span>${esc(t('rtui_cwd'))}</span>
                <input id="rt-draft-cwd" type="text" list="cwd-list" class="mono" value="${esc(draft.cwd)}" placeholder="${esc(t('rtui_choose_dir'))}" />
                <datalist id="cwd-list">${rt.recentCwds.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
              </label>
            </div>
            <div class="row" style="gap:8px">
              <input id="rt-draft-prompt" type="text" class="composer-single" value="${esc(draft.prompt)}" placeholder="${esc(t('rtui_first_message'))}" />
              <button id="rt-draft-send" class="btn-ink">${esc(t('rtui_send_create'))}</button>
            </div>
          </div>
        </div>
      </div>
    `

    $('stage-header').querySelectorAll('[data-rt-switch]').forEach((b) => {
      b.onclick = () => {
        const target = st.runtimes.find((r) => r.id === b.dataset.rtSwitch)
        if (target?.auth !== 'ok') showMicroToast(t('rtui_host_unavailable', { name: target.name, host: target.hostId }))
        else openRuntimePanel(b.dataset.rtSwitch)
      }
    })

    bindPermissionButtons($('stage-body'))
    bindHarnessCockpitEvents($('stage-body'), {
      apiPost,
      onCockpitMutated: (runId, cockpit) => {
        rui.cockpits.set(runId, { rev: `mut:${Date.now()}`, value: cockpit, loading: false })
      },
      refresh,
      showToast: showMicroToast,
    })
    $('stage-body').querySelectorAll('[data-open-sess]').forEach((b) => {
      b.onclick = () => openSessionStage(b.dataset.openSess)
    })
    $('stage-body').querySelectorAll('[data-resume-sess]').forEach((b) => {
      b.onclick = async () => {
        await apiPost(`/desk/sessions/${encodeURIComponent(b.dataset.resumeSess)}/resume`)
        showMicroToast(t('rtui_resumed'))
        await refresh()
      }
    })

    const markDrafting = () => {
      if (!draft.active) {
        draft.active = true
        document.querySelector('.rt-draft-bar')?.classList.add('is-drafting')
      }
    }
    $('rt-draft-cwd')?.addEventListener('input', (e) => { draft.cwd = e.target.value; markDrafting() })
    $('rt-draft-cwd')?.addEventListener('focus', markDrafting)
    $('rt-draft-prompt')?.addEventListener('input', (e) => { draft.prompt = e.target.value; markDrafting() })
    $('rt-draft-clear')?.addEventListener('click', () => {
      draft.prompt = ''; draft.active = false; renderRuntimeStage(rt.id)
    })
    const submitDraft = async () => {
      const cwd = $('rt-draft-cwd')?.value.trim()
      const prompt = $('rt-draft-prompt')?.value.trim()
      if (!cwd) { showMicroToast(t('rtui_need_dir')); $('rt-draft-cwd')?.focus(); return }
      if (!prompt) { showMicroToast(t('rtui_need_message')); $('rt-draft-prompt')?.focus(); return }
      const btn = $('rt-draft-send')
      if (btn.disabled) return
      btn.disabled = true
      try {
        const r = await apiPost('/desk/sessions', { runtimeId: rt.id, cwd, prompt })
        draft.prompt = ''
        draft.active = false
        await refresh()
        openSessionStage(r.session.id)
      } catch (error) {
        showMicroToast(error.message)
      } finally { btn.disabled = false }
    }
    $('rt-draft-send')?.addEventListener('click', submitDraft)
    $('rt-draft-prompt')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitDraft() } })
  }

  function renderInlineBlockedCard(s, inDetail = false) {
    const en = isEn()
    const turn = s.turns.find((t) => t.status === 'blocked' && t.permission && !t.permission.decision)
    const perm = turn?.permission
    const isChild = s.origin === 'agent'
    const canAlwaysAllow = (perm?.options.includes('always_allow_rule') || perm?.options.includes('session')) && !isChild
    return `
      <div class="perm-card">
        <div class="between row-wrap text-xs" style="padding:2px 4px 0">
          <div class="row" style="gap:6px;min-width:0">
            <span class="badge badge-warn">${esc('Approval · ' + t('rtui_turn', { n: turn?.seq ?? s.turns.length }))}</span>
            <span class="bold truncate" style="font-size:13.5px;letter-spacing:-0.008em">${esc(s.title)}</span>
            ${s.link === 'detached' ? `<span class="tag-det">${esc(t('rtui_disconnected_approval'))}</span>` : ''}
            ${isChild ? `<span class="badge badge-purple">${esc(t('rtui_helper'))}</span>` : ''}
          </div>
          ${inDetail ? '' : `<button data-open-sess="${esc(s.id)}" class="btn-link">${esc(t('rtui_details'))}</button>`}
        </div>
        ${perm ? `
          <div class="perm-cmd mono">$ ${esc(perm.command || perm.tool)} <span class="perm-meta">· ${esc(perm.cwd)}${typeof perm.network === 'boolean' ? ` · ${esc(t(perm.network ? 'rtui_network' : 'rtui_no_network'))}` : ''}</span></div>
          <div class="text-xs muted" style="padding:0 4px">${esc(perm.summary)}</div>
          <div class="between row-wrap" style="gap:8px;padding:2px 4px 0">
            <div class="row-wrap" style="gap:6px">
              <button data-perm-id="${esc(perm.id)}" data-perm-dec="once" class="btn-ink-sm" ${s.link === 'detached' ? 'disabled' : ''}>✓ ${esc(t('rtui_allow_once'))}</button>
              ${canAlwaysAllow
                ? `<button data-perm-id="${esc(perm.id)}" data-perm-dec="always_allow_rule" class="btn-purple" ${s.link === 'detached' ? 'disabled' : ''} title="${esc(t('rtui_always_hint'))}">${esc(t('rtui_always'))}</button>`
                : `<span class="text-xs muted">${esc(t('rtui_once_only'))}</span>`}
              <button data-perm-id="${esc(perm.id)}" data-perm-dec="reject" class="btn-pill" style="height:28px;font-size:12px" ${s.link === 'detached' ? 'disabled' : ''}>✕ ${esc(t('rtui_reject'))}</button>
            </div>
            <button type="button" data-open-pty-sess="${esc(s.id)}" class="btn-link muted mono">${esc(en ? 'Take over PTY >_' : '接管终端 >_')}</button>
          </div>
          <div class="perm-foot text-xs muted" style="padding:6px 4px 2px">${esc(t(canAlwaysAllow ? 'rtui_policy' : 'rtui_policy_once'))}</div>
        ` : ''}
      </div>
    `
  }

  function renderSessionListCard(s) {
    const staleTurns = s.turns.filter((t) => t.stale).length
    const arts = s.turns.flatMap((t) => t.artifacts)
    return `
      <div class="rt-sess-card" data-open-sess="${esc(s.id)}" role="button" tabindex="0">
        <div class="between row-wrap">
          <div class="row" style="gap:7px;min-width:0">
            <span class="led-dot ${s.status === 'working' ? 'purple' : s.status === 'done' ? 'green' : 'gray'}"></span>
            <span class="bold truncate">${esc(s.title)}</span>
            ${s.episodeId ? `<span class="badge badge-purple truncate">${esc(s.episodeTitle || t('rtui_linked'))}</span>` : `<span class="badge badge-neutral">${esc(t('rtui_standalone'))}</span>`}
            ${s.link === 'detached' ? `<span class="tag-det">${esc(t('rtui_detached'))}</span>` : ''}
            ${staleTurns ? `<span class="tag-stale">${esc(t('rtui_stale_count', { n: staleTurns }))}</span>` : ''}
          </div>
          <span class="mono text-xs muted">${esc(t('rtui_turn_count', { n: s.turns.length }))} · ${fmtTime(s.updatedAt)}</span>
        </div>
        <div class="between row-wrap text-xs muted" style="margin-top:6px">
          <span class="mono truncate">${esc(s.cwd)}${s.branch ? ` · ${esc(s.branch)}` : ''} · ${esc(s.sandbox)}</span>
          <div class="row" style="gap:6px">
            ${arts.slice(0, 2).map((a) => `<span class="hash-pill mono">${esc(a.kind)} ${esc(a.sha256.slice(0, 7))}</span>`).join('')}
          </div>
        </div>
      </div>
    `
  }

  function decisionLabel(decision) {
    if (decision === 'once' || decision === 'approve_once') return t('rtui_approved_once')
    if (decision === 'always_allow_rule') return t('rtui_always_allowed')
    if (decision === 'reject' || decision === 'deny') return t('rtui_rejected')
    return decision
  }

  function bindPermissionButtons(root) {
    if (!root) return
    root.querySelectorAll('[data-open-pty-sess]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation()
        openSessionStage(b.dataset.openPtySess, 'pty')
      }
    })
    root.querySelectorAll('[data-perm-id]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation()
        const dec = b.dataset.permDec
        let note = ''
        if (dec === 'reject') note = window.prompt(t('rtui_reject_note'), t('rtui_reject_example')) || ''
        await apiPost(`/desk/permissions/${encodeURIComponent(b.dataset.permId)}`, { decision: dec, note })
        showMicroToast(decisionLabel(dec))
        await refresh()
        if (dec !== 'reject') setTimeout(() => refresh(), 1000)
      }
    })
  }

  function checkpointCard(checkpoint) {
    if (!checkpoint) return ''
    const { phase, files } = checkpoint
    if (phase !== 'ready') return `<div class="sess-bar neutral" role="status">${esc(t('checkpoint_' + phase))}</div>`
    return `<details class="checkpoint-card" ${rui.expandedCheckpoint === checkpoint.id ? 'open' : ''}>
      <summary>${esc(t('checkpoint_title', { n: files.length }))}</summary>
      <ul>${files.map(path => `<li class="mono">${esc(path)}</li>`).join('')}</ul>
      <div class="between row-wrap">
        <small>${esc(t('checkpoint_hint'))}</small>
        <button type="button" class="btn-agent" id="checkpoint-revert">${esc(t('checkpoint_action'))}</button>
      </div>
      <span role="alert" id="checkpoint-error"></span>
    </details>`
  }

  function renderSessionStage(sessId) {
    const st = getRtState()
    const s = st.sessions.find((x) => x.id === sessId)
    if (!s) { ui.route = 'desk'; renderAll(); return }
    const rt = st.runtimes.find((r) => r.id === s.runtimeId)
    const spec = s.specId ? st.specs.find((x) => x.id === s.specId) : null
    const chief = ui.data.workspace.chief.specId
    const children = st.sessions.filter(x => x.parentSessionId === s.id && x.kind !== 'chief' && (!chief || x.specId !== chief))
    const tree = ui.data.workspace.sessions.find(row => row.kind === 'worktree' && row.runIds?.includes(s.runId))
    let progress = ''
    if (s.detailsLoaded !== undefined && ctx.apiGet) {
      const request = execution.open(s, [s.updatedAt, s.status, s.hasLiveExec, s.turnCount, s.approval?.approvalId].join(':'))
      if (request.value) applyExecutionDetail(s, request.value)
      progress = detailStatus({ loading: request.loading, failed: Boolean(request.error) })
    }
    const diffTurn = [...s.turns].reverse().find((t) => t.diffLines?.length)
    const diffStats = diffTurn?.artifacts.find((a) => a.kind === 'diff')?.stats
    const isDet = s.link === 'detached'
    const isBlk = s.status === 'blocked'

    // The execution's state and sandbox are shown as their tokens, like its native session id.
    $('stage-header').innerHTML = `
      <div class="row" style="gap:10px;min-width:0">
        <button id="btn-back-rt" class="rt-head-squircle clickable" title="${esc(tree ? `${t('tree_back_tree')} · ${tree.name}` : t('rtui_back', { name: rt?.name || '' }))}">${cliIconHtml(rt?.preset || 'custom', rt?.name, 22)}</button>
        <div style="min-width:0">
          <div class="row" style="gap:6px">
            <h1 class="stage-title truncate">${esc(s.title)}</h1>
            <span class="badge ${isBlk ? 'badge-warn' : s.status === 'working' ? 'badge-purple' : s.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(s.status)}</span>
            ${isDet ? `<span class="tag-det">${esc(t('rtui_detached'))}</span>` : ''}
            ${s.origin === 'agent' ? `<span class="badge badge-purple">${esc(t('rtui_helper'))}</span>` : ''}
          </div>
          <div class="text-xs muted mono truncate">${esc(programTag(s))} · ${esc(s.branch || s.cwd)} · ${esc(s.sandbox)} · ${esc(s.nativeSessionId)}</div>
        </div>
      </div>
      <div class="row-wrap" style="gap:8px">
        <div class="pill-switch">
          <button data-stab="chat" class="${rui.sessionTab === 'chat' ? 'active' : ''}">${esc(t('rtui_chat'))}</button>
          <button data-stab="diff" class="${rui.sessionTab === 'diff' ? 'active' : ''}">${esc(t('rtui_diff'))}${diffStats ? ` (${esc(diffStats)})` : ''}</button>
          <button data-stab="pty" class="${rui.sessionTab === 'pty' ? 'active' : ''} mono">PTY &gt;_</button>
        </div>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `

    const bannerUnattached = !s.episodeId
      ? `<div class="sess-bar neutral">
           <span><strong>${esc(t('rtui_unlinked_banner'))}</strong>${esc(t('rtui_link_hint'))}</span>
         </div>`
      : `<div class="sess-bar linked">
           <span>${esc(t('rtui_task_prefix'))}<strong>${esc(s.episodeTitle || s.episodeId)}</strong></span>
           <div class="row" style="gap:8px">
             <button id="btn-jump-ep" class="btn-link">${esc(t('rtui_view_draft'))}</button>
           </div>
         </div>`

    const controlsBar = `
      <div class="row-wrap text-xs" style="gap:6px">
        ${s.status === 'idle' || s.status === 'blocked' ? `<button id="btn-sess-resume" class="btn-agent">${esc(t('rtui_resume'))}</button>` : ''}
        ${s.status === 'working' || s.status === 'idle' || s.status === 'blocked' ? `<button id="btn-sess-stop" class="btn-chip">${esc(t('rtui_stop'))}</button>` : ''}
        ${s.branch ? `<span class="badge badge-neutral mono ml-auto">${esc(s.branch)}</span>` : ''}
      </div>
    `

    const en = isEn()
    const ptyLines = s.ptyLines || [
      `$ cd ${s.cwd || '~/workspace'}`,
      `$ git status -sb`,
      `## ${s.branch || 'main'}`,
      ...(s.turns || []).flatMap((tr) => (tr.steps || []).map((st2) => `[turn #${tr.seq}] ${st2.ok ? '✓' : '•'} ${st2.text}`)),
      ...(isBlk ? ['[seatbelt] awaiting interactive approval or manual command input…'] : ['[seatbelt] session ready for interactive shell input.']),
    ]

    let bodyHtml = ''
    if (rui.sessionTab === 'chat') {
      bodyHtml = `
        <div class="rt-stage-wrap">
          <div class="rt-stage-scroll">
            <div class="rt-stage-inner">
              ${bannerUnattached}
              ${progress}${checkpointCard(s.checkpoint)}
              ${controlsBar}

              ${children.length ? `
                <div class="panel-card" style="background:var(--pc-pinned)">
                  <div class="between text-xs"><span class="bold" style="color:var(--pc-agent)">${esc(t('rtui_helpers'))}</span><span class="muted">${esc(t('rtui_helper_count', { n: children.length }))}</span></div>
                  ${children.map((ch) => `
                    <div class="between row-wrap sub-child-row">
                      <div class="row" style="gap:6px;min-width:0">
                        <span class="led-dot ${ch.status === 'blocked' ? 'amber' : ch.status === 'working' ? 'purple' : 'green'}"></span>
                        <button data-open-sess="${esc(ch.id)}" class="btn-link bold">${esc(ch.title)}</button>
                        <span class="text-xs muted">${esc(ch.status)}</span>
                      </div>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              ${s.turns.map((turn) => `
                <div class="turn-card ${turn.stale ? 'is-stale' : ''}">
                  <div class="between row-wrap text-xs">
                    <div class="row" style="gap:6px">
                      <span class="mono bold">${esc(t('rtui_turn', { n: turn.seq }))}</span>
                      ${enforcementPillHtml(turn.enforcement, esc)}
                      <span class="badge ${turn.status === 'blocked' ? 'badge-warn' : turn.status === 'running' ? 'badge-purple' : turn.status === 'completed' ? 'badge-green' : 'badge-neutral'}">${esc(turn.status)}</span>
                      ${turn.stale ? `<span class="tag-stale">${esc(t('rtui_stale_turn'))}</span>` : ''}
                    </div>
                    <span class="mono muted">${turn.contextRev ? `rev.${esc(turn.contextRev)} · ` : ''}${fmtTime(turn.startedAt)}</span>
                  </div>
                  ${turn.staleReason ? `<div class="stale-note text-xs">⚠ ${esc(turn.staleReason)}${esc(t('rtui_stale_hint'))}</div>` : ''}
                  <div class="turn-prompt">${esc(turn.prompt)}</div>
                  <div class="row-wrap text-xs" style="gap:5px">
                    <span class="muted">${esc(t('rtui_knowledge'))}</span>
                    ${turn.knowledgeSnapshot.length
                      ? turn.knowledgeSnapshot.map((k) => `<span class="badge badge-purple mono">${esc(k.id)}@v${esc(k.rev)}${k.hours ? ` (${esc(k.hours)}h)` : ''}</span>`).join('')
                      : `<span class="badge badge-neutral mono">${esc(t('rtui_empty_knowledge'))}</span>`}
                  </div>
                  <div class="turn-steps">
                    ${turn.steps.map((st2) => `<div class="step-line"><span class="${st2.ok ? 'step-ok' : 'step-no'}">${st2.ok ? '✓' : '✕'}</span><span>${esc(st2.text)}</span></div>`).join('')}
                  </div>
                  ${turn.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
                  ${turn.permission && !turn.permission.decision ? renderInlineBlockedCard(s, true) : ''}
                  ${turn.permission?.decision ? `
                    <div class="perm-resolved text-xs mono">
                      ${esc(t('rtui_decision'))}<strong>${esc(decisionLabel(turn.permission.decision))}</strong>${turn.permission.autoAnsweredByHubCache ? esc(t('rtui_automatic')) : ''}
                    </div>
                  ` : ''}
                  ${turn.response ? `<div class="turn-resp">${esc(turn.response)}</div>` : ''}
                  ${turn.artifacts.length ? `
                    <div class="row-wrap" style="gap:6px;margin-top:4px">
                      ${turn.artifacts.map((a) => `
                        <div class="artifact-chip">
                          <span class="bold">${esc(a.title)}</span>
                          ${a.stats ? `<span class="diff-micro mono">${esc(a.stats)}</span>` : ''}
                          <span class="hash-pill mono">sha256:${esc(a.sha256.slice(0, 8))}</span>
                        </div>
                      `).join('')}
                    </div>
                  ` : ''}
                </div>
              `).join('')}
            </div>
          </div>
          <div class="rt-draft-bar">
            <div class="rt-draft-inner">
              <div class="row" style="gap:8px">
                <input id="sess-turn-input" value="${esc(rui.turnDrafts.get(s.id) ?? '')}" type="text" class="composer-single" ${s.status === 'done' || s.status === 'failed' ? 'disabled' : ''} placeholder="${esc(t(s.status === 'done' || s.status === 'failed' ? 'rtui_ended' : 'rtui_steer'))}" />
                <button id="sess-turn-send" class="btn-ink" ${s.status === 'done' || s.status === 'failed' ? 'disabled' : ''}>${esc(t('session_send'))}</button>
              </div>
            </div>
          </div>
        </div>
      `
    } else if (rui.sessionTab === 'diff') {
      bodyHtml = `
        <div class="rt-stage-scroll" style="height:100%">
          <div class="rt-stage-inner">
            ${bannerUnattached}
              ${progress}${checkpointCard(s.checkpoint)}
            ${diffTurn ? `
              <div class="between text-xs">
                <span class="bold mono">${esc(diffTurn.artifacts.find((a) => a.kind === 'diff')?.stats || '')}</span>
                <span class="muted">${esc(t('rtui_diff_hint'))}</span>
              </div>
              <div class="diff-box mono">
                ${diffTurn.diffLines.map((ln, idx) => {
                  const lineNo = ln.newNo ?? ln.oldNo ?? idx
                  const comments = (diffTurn.diffComments || []).filter((c) => c.line === lineNo)
                  return `
                    <div class="diff-line ${esc(ln.kind)}" data-dline="${esc(lineNo)}">
                      <span class="diff-no">${esc(ln.oldNo ?? '')}</span>
                      <span class="diff-no">${esc(ln.newNo ?? '')}</span>
                      <span class="diff-sign">${ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ''}</span>
                      <span class="diff-code">${esc(ln.text)}</span>
                    </div>
                    ${comments.map((c) => `<div class="diff-comment">💬 ${esc(t('rtui_line', { n: c.line }))}${esc(c.text)} <button data-send-comment="${esc(c.text)}" data-cline="${esc(c.line)}" class="btn-link">${esc(t('rtui_send_note'))}</button></div>`).join('')}
                  `
                }).join('')}
              </div>
            ` : `<div class="empty-box">${esc(t('rtui_no_diff'))}</div>`}
          </div>
        </div>
      `
    } else if (rui.sessionTab === 'pty') {
      bodyHtml = `
        <div class="rt-stage-scroll" style="height:100%">
          <div class="rt-stage-inner">
            ${bannerUnattached}
            ${checkpointCard(s.checkpoint)}
            <div class="us-pty-box">
              <div class="between text-xs" style="color:#94a3b8">
                <span class="row" style="gap:7px"><span class="led-dot ${isBlk ? 'amber' : 'green'}"></span><strong style="color:#f8fafc">${esc(programTag(s))} · Interactive PTY</strong></span>
                <span>${esc(s.sandbox || 'seatbelt')}</span>
              </div>
              <div class="us-pty-log" id="us-pty-log">${esc(ptyLines.join('\n'))}</div>
              <form class="us-pty-cmd-row" id="us-pty-form">
                <span style="color:#2dd4bf">$</span>
                <input id="us-pty-input" type="text" placeholder="${esc(en ? 'Send raw shell / OTP input to PTY…' : '向 PTY 终端直接发送命令或验证码…')}" autocomplete="off" />
                <button type="submit" class="btn-ink-sm" style="background:#f8fafc;color:#0f172a">${esc(en ? 'Send' : '发送')}</button>
              </form>
            </div>
          </div>
        </div>
      `
    }

    $('stage-body').innerHTML = bodyHtml

    $('stage-body').querySelector('[data-sx-retry]')?.addEventListener('click', e => {
      e.stopPropagation()
      execution.clear()
      renderAll()
    })
    $('btn-back-rt')?.addEventListener('click', () => {
      if (s.specId && s.specId === chief) { ui.route = 'chief'; renderAll() }
      else if (tree) { ui.route = 'view:' + tree.id; renderAll() }
      else openRuntimePanel(s.runtimeId)
    })
    $('stage-header').querySelectorAll('[data-stab]').forEach((b) => {
      b.onclick = () => { rui.sessionTab = b.dataset.stab; renderSessionStage(s.id) }
    })
    $('btn-jump-ep')?.addEventListener('click', () => {
      ui.selectedId = s.episodeId; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll()
    })
    const checkpoint = $('stage-body').querySelector('.checkpoint-card')
    checkpoint?.addEventListener('toggle', () => {
      if (checkpoint.isConnected) rui.expandedCheckpoint = checkpoint.open ? s.checkpoint.id : null
    })
    $('checkpoint-revert')?.addEventListener('click', async event => {
      const button = event.currentTarget
      button.disabled = true
      const alert = $('checkpoint-error')
      try {
        await apiPost(`/core/harness/sessions/${encodeURIComponent(s.id)}/rollback`, { checkpointId: s.checkpoint.id })
        execution.clear()
        showMicroToast(t('checkpoint_reverted'))
        await refresh()
      } catch (error) {
        const message = error.body?.code === 'checkpoint_conflict' ? 'checkpoint_conflict' : 'checkpoint_failed'
        alert.textContent = t(message)
        button.disabled = false
      }
    })
    $('btn-sess-resume')?.addEventListener('click', async () => {
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/resume`)
      showMicroToast(t('rtui_resumed'))
      await refresh()
    })
    $('btn-sess-stop')?.addEventListener('click', async () => {
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/stop`)
      showMicroToast(t('rtui_stopped'))
      await refresh()
    })
    $('stage-body').querySelectorAll('[data-open-sess]').forEach((b) => {
      b.onclick = () => openSessionStage(b.dataset.openSess)
    })
    bindPermissionButtons($('stage-body'))
    bindHarnessCockpitEvents($('stage-body'), {
      apiPost,
      onCockpitMutated: (runId, cockpit) => {
        rui.cockpits.set(runId, { rev: `mut:${Date.now()}`, value: cockpit, loading: false })
      },
      refresh,
      showToast: showMicroToast,
    })

    $('sess-turn-input')?.addEventListener('input', event => {
      if (event.target.value) rui.turnDrafts.set(s.id, event.target.value)
      else rui.turnDrafts.delete(s.id)
    })
    const sendTurn = async (textOverride) => {
      const text = textOverride ?? $('sess-turn-input')?.value.trim()
      if (!text) return
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/turns`, { prompt: text })
      if (rui.turnDrafts.get(s.id)?.trim() === text) rui.turnDrafts.delete(s.id)
      await refresh()
      setTimeout(() => refresh(), 1100)
    }
    $('sess-turn-send')?.addEventListener('click', () => sendTurn())
    $('sess-turn-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void sendTurn() } })

    $('stage-body').querySelectorAll('.diff-line:not(.hdr)').forEach((row) => {
      row.onclick = async () => {
        const line = Number(row.dataset.dline)
        const text = window.prompt(t('rtui_comment_prompt', { line }), '')
        if (!text) return
        await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/diff-comment`, { line, text })
        execution.clear()
        await refresh()
      }
    })
    $('stage-body').querySelectorAll('[data-send-comment]').forEach((b) => {
      b.onclick = async () => {
        rui.sessionTab = 'chat'
        await sendTurn(t('rtui_apply_comment', { line: b.dataset.cline }) + b.dataset.sendComment)
      }
    })
    $('us-pty-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const inp = $('us-pty-input')
      const cmd = inp?.value.trim()
      if (!cmd) return
      inp.value = ''
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/pty`, { input: cmd })
      showMicroToast(isEn() ? 'Sent to PTY' : '已发送至终端')
      await refresh()
    })

  }

  function dispatchTo(epId, id, sourceSessionId) {
    const rt = getRtState().runtimes.find(r => r.id === id)
    const source = sourceSessionId && ui.data.workspace.sessions.find(s => s.id === sourceSessionId)
    const ep = epId ? ui.data.episodes.find(e => e.id === epId) : source
    if (!rt || rt.auth !== 'ok') return showMicroToast(t('session_unavailable'))
    if (!ep) return showMicroToast(t('session_missing'))
    $('dispatch-title').textContent = t('dispatch_title', { name: rt.name })
    $('dispatch-body').innerHTML = `
      <span class="badge badge-purple bold">${esc(ep.title)}</span>
      <label class="stack-sm text-xs"><strong>${esc(t('dispatch_cwd'))}</strong>
        <input id="dp-cwd" class="inline-input mono" value="${esc(rt.recentCwds[0] || '')}" />
      </label>
      <label class="stack-sm text-xs"><strong>${esc(t('dispatch_prompt'))}</strong>
        <textarea id="dp-prompt" rows="3" class="composer-textarea">${esc(t('session_ask_agent', { title: ep.title }))}</textarea>
      </label>
      <div class="modal-foot">
        <button id="dp-cancel" class="btn-pill">${esc(t('session_cancel'))}</button>
        <button id="dp-go" class="btn-ink">${esc(t('dispatch_go'))}</button>
      </div>`
    $('modal-dispatch').classList.remove('hidden')
    $('dp-cancel').onclick = () => $('modal-dispatch').classList.add('hidden')
    $('dp-go').onclick = async event => {
      const button = event.currentTarget
      const prompt = $('dp-prompt').value.trim()
      if (!prompt) return showMicroToast(t('dispatch_missing'))
      button.disabled = true
      button.textContent = t('dispatch_busy')
      try {
        const r = await apiPost('/desk/sessions', { runtimeId: id, episodeId: epId, sourceSessionId, cwd: $('dp-cwd').value.trim(), prompt })
        $('modal-dispatch').classList.add('hidden')
        await refresh()
        openSessionStage(r.session.id)
      } catch (error) {
        showMicroToast(error.message)
      } finally {
        button.disabled = false
        button.textContent = t('dispatch_go')
      }
    }
  }

  function renderEpisodeSessionsHtml(ep) {
    const st = getRtState()
    const linked = st.sessions.filter((s) => s.episodeId === ep.id)
    const onlineRts = st.runtimes.filter((r) => r.auth === 'ok' && !r.hidden).slice(0, 3)
    return `
      <div class="ep-sess-box">
        <div class="between text-xs" style="margin-bottom:6px">
          <span class="bold" style="color:var(--pc-ink)">${esc(t('rtui_linked_count', { n: linked.length }))}</span>
          <span class="muted">${esc(t('rtui_drag_hint'))}</span>
        </div>
        ${linked.length ? linked.map((s) => {
          const rt = st.runtimes.find((r) => r.id === s.runtimeId)
          const hasStale = s.turns.some((t) => t.stale)
          return `
            <div class="ep-sess-strip ${s.status === 'blocked' ? 'blocked' : hasStale ? 'stale' : ''}">
              <div class="row" style="gap:7px;min-width:0">
                <span class="led-dot ${s.status === 'blocked' ? 'amber' : s.status === 'working' ? 'purple' : 'green'}"></span>
                ${cliIconHtml(rt?.preset || 'custom', rt?.name, 16)}
                <span class="bold truncate text-xs">${esc(s.title)}</span>
                <span class="mono muted" style="font-size:11px">${esc(programTag(s))} · ${esc(t('rtui_turn_count', { n: s.turns.length }))}</span>
                ${s.link === 'detached' ? `<span class="tag-det">${esc(t('rtui_detached'))}</span>` : ''}
                ${hasStale ? `<span class="tag-stale">${esc(t('rtui_stale_exists'))}</span>` : ''}
              </div>
              <button data-ep-open-sess="${esc(s.id)}" class="btn-link">${esc(t(s.status === 'blocked' ? 'rtui_approve' : 'rtui_open_stage'))}</button>
            </div>
          `
        }).join('') : `
          <div class="row-wrap" style="gap:6px">
            ${onlineRts.map((r) => `<button data-ep-quick-rt="${esc(r.id)}" class="btn-chip">${cliIconHtml(r.preset, r.name, 14)}<span>${esc(t('rtui_assign', { name: r.name, host: r.hostId }))}</span></button>`).join('')}
          </div>
        `}
      </div>
    `
  }

  function bindEpisodeSessionsEvents(ep, root) {
    if (!root) return
    root.querySelectorAll('[data-ep-open-sess]').forEach((b) => {
      b.onclick = () => openSessionStage(b.dataset.epOpenSess)
    })
    root.querySelectorAll('[data-ep-quick-rt]').forEach((b) => {
      b.onclick = () => {
        const rt = getRtState().runtimes.find((r) => r.id === b.dataset.epQuickRt)
        if (rt) dispatchTo(ep.id, rt.id)
      }
    })
  }

  function expandEpisodeDock(source, pointerId, cancel) {
    const more = document.querySelector('[data-more-host="local"]')
    if (!more) return
    const extra = document.querySelectorAll('.dock-slot[data-host="local"].hidden')
    hidePopovers()
    more.classList.add('hidden')
    extra.forEach(slot => slot.classList.remove('hidden'))

    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    const restore = () => {
      listeners.abort()
      more.classList.remove('hidden')
      extra.forEach(slot => slot.classList.add('hidden'))
    }
    const end = event => {
      if (event.pointerId != null && event.pointerId !== pointerId) return
      if (event.type === 'lostpointercapture' && event.target !== source && event.target !== document) return
      if (event.type === 'keydown' && event.key !== 'Escape') return
      if (cancel) cancel(event)
      else restore()
    }
    document.addEventListener('lostpointercapture', end, options)
    window.addEventListener('blur', end, options)
    if (cancel) document.addEventListener('keydown', end, options)
    else {
      document.addEventListener('pointerup', end, options)
      document.addEventListener('pointercancel', end, options)
    }
    return restore
  }

  function bindQueueDragEvents(root) {
    if (!root) return
    root.querySelectorAll('.q-card[data-ep]').forEach((card) => {
      card.addEventListener('pointerdown', start => {
        if (start.button !== 0 || !start.isPrimary || start.target.closest('button, input, textarea, a')) return
        let dragged = false
        let target
        let restoreDock
        const slotAt = event => document.elementFromPoint(event.clientX, event.clientY)?.closest('.dock-slot[data-rt]')
        const slots = [...document.querySelectorAll('.dock-slot[data-rt]')]
        const move = event => {
          if (event.pointerId !== start.pointerId) return
          if (!dragged && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return
          if (!dragged) {
            dragged = true
            card.setPointerCapture(event.pointerId)
            card.classList.add('q-dragging')
            restoreDock = expandEpisodeDock(card, event.pointerId, finish)
          }
          target = slotAt(event)
          for (const slot of slots) {
            slot.classList.toggle('drag-dim', slot.matches('.state-offline, .state-needs_auth'))
            slot.classList.toggle('drop-target', slot === target)
          }
        }
        const finish = event => {
          if (event.pointerId != null && event.pointerId !== start.pointerId) return
          document.removeEventListener('pointermove', move)
          document.removeEventListener('pointerup', finish)
          document.removeEventListener('pointercancel', finish)
          if (!dragged) return
          if (restoreDock && event.type === 'pointerup') target = slotAt(event)
          restoreDock?.()
          card.classList.remove('q-dragging')
          slots.forEach(s => s.classList.remove('drag-dim', 'drop-target'))
          if (event.type === 'pointerup') {
            const suppress = e => e.stopImmediatePropagation()
            card.addEventListener('click', suppress, { once: true, capture: true })
            setTimeout(() => card.removeEventListener('click', suppress, true), 0)
            if (target) dispatchTo(card.dataset.ep, target.dataset.rt)
          }
        }
        document.addEventListener('pointermove', move)
        document.addEventListener('pointerup', finish)
        document.addEventListener('pointercancel', finish)
      })
    })
  }

  function toggleDockCollapse() {
    rui.dockCollapsed = !rui.dockCollapsed
    renderDock()
    ctx.onDockCollapseChange?.(rui.dockCollapsed)
  }

  function setDockCollapsed(val) {
    const next = Boolean(val)
    if (rui.dockCollapsed === next) return
    rui.dockCollapsed = next
    renderDock()
  }

  function setStrictHide(val) {
    rui.strictHideOnResign = Boolean(val)
  }

  function stopSpriteAnim() {
    player.stop()
  }

  function resetClientDrafts() {
    rui.draftByRuntime = {}
    rui.turnDrafts.clear()
    rui.expandedCheckpoint = null
    rui.initializedSeen = false
  }

  function focusSlotByNumber(n) {
    const btn = document.querySelector(`.dock-slot[data-shortcut="${n}"]`)
    if (btn) btn.click()
  }

  // Bind persistent shell controls once
  document.addEventListener('gotpointercapture', event => {
    if (!event.target.matches?.('.canvas-node[data-node-id]')) return
    expandEpisodeDock(event.target, event.pointerId)
  })
  $('btn-menubar-sim')?.addEventListener('click', (e) => { e.stopPropagation(); toggleMenuBarPop(e.currentTarget) })
  $('dock-edge-strip')?.addEventListener('click', toggleDockCollapse)
  $('dispatch-close')?.addEventListener('click', () => $('modal-dispatch').classList.add('hidden'))
  $('modal-dispatch')?.addEventListener('click', (e) => { if (e.target === $('modal-dispatch')) $('modal-dispatch').classList.add('hidden') })
  document.addEventListener('click', hidePopovers)

  return {
    renderDock,
    renderRuntimeStage,
    renderSessionStage,
    renderEpisodeSessionsHtml,
    bindEpisodeSessionsEvents,
    bindQueueDragEvents,
    openRuntimePanel,
    openSessionStage,
    dispatchTo,
    toggleDockCollapse,
    setDockCollapsed,
    setStrictHide,
    stopSpriteAnim,
    resetClientDrafts,
    focusSlotByNumber,
    closeModals() {
      hidePopovers()
      $('modal-dispatch')?.classList.add('hidden')
      $('dock-telemetry')?.classList.add('hidden')
    },
  }
}
