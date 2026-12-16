/* 4B Runtime Dock + Q2 Opus-Consensus Session/Turn/Runtime/Artifact/AgentLibrary/PTY UI */

const REDUCED_MOTION = () =>
  Boolean(document.body?.classList.contains('reduce-motion')) ||
  Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

/* SupaMec Runtime Dock & Session/Turn/PTY Controller */
import { t, tx, isEn } from './i18n.js'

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

// Single-active sprite player across the entire Runtime Dock (Opus UX spec)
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
    // 120ms debounce before starting (Opus spec)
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

export function cliIconHtml(preset, name = '', size = 26, extraClass = '') {
  if (preset === 'codex') {
    return `<img src="/sprites/codex-cut.png" alt="${name || 'Codex'}" class="cli-cut-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  if (preset === 'claude') {
    return `<img src="/sprites/claude-cut.png" alt="${name || 'Claude'}" class="cli-cut-img pixel-crisp ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  if (preset === 'opencode') {
    return `<img src="/sprites/opencode-cut.svg" alt="${name || 'OpenCode'}" class="cli-cut-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  const ch = (name || 'C').slice(0, 2).toUpperCase()
  return `<span class="cli-custom-glyph ${extraClass}" style="width:${size}px;height:${size}px;font-size:${Math.max(9, Math.round(size * 0.36))}px;">${ch}</span>`
}

export function enforcementPillHtml(level, esc) {
  const map = {
    hard: { label: 'hard · 沙箱硬隔离', cls: 'enf-hard' },
    approval: { label: 'approval · 审批拦截', cls: 'enf-approval' },
    prompt: { label: 'prompt · 提示约束', cls: 'enf-prompt' },
  }
  const m = map[level] || map.prompt
  return `<span class="enf-pill ${m.cls}" title="${esc(m.label)}">${esc(level)}</span>`
}

export function createRuntimeController(ctx) {
  const { $, ui, esc, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, openInfoModal, avatarHtml } = ctx

  const rui = {
    dockCollapsed: false,
    expandedHostId: 'local',
    draftByRuntime: {}, // runtimeId -> { cwd, specId, sandbox, worktreeBranch, prompt, active }
    sessionTab: 'chat', // 'chat' | 'diff' | 'pty'
    commentingLine: null,
    specFilter: 'configured', // 'configured' | 'ephemeral' | 'external_service' | 'skills'
    strictHideOnResign: false,
    ptyTarget: null, // { kind: 'session' | 'runtime', sessionId?, runtimeId, title, sub, lines: [] }
    telemetryTimer: null,
    telemetryHideTimer: null,
    telemetryRtId: null,
    seenCompletedAt: {},
    rippleRtIds: new Set(),
    toastTimer: null,
    draggingEpisodeId: null,
    draggingSlot: null, // { id, hostId }
    initializedSeen: false,
  }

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
    if (list.some((s) => s.status === 'blocked' || s.ptyNeedsOtp)) return 'blocked'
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
    $('owner-pop-menu')?.classList.add('hidden')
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
    if (!pop || !anchorEl) return
    const st = getRtState()
    const host = st.hosts.find((h) => h.id === rt.hostId)
    const sessions = runtimeSessions(rt.id)
    const activeCnt = sessions.filter((s) => s.status === 'working' || s.status === 'blocked').length
    const wtCnt = sessions.filter((s) => s.worktree).length
    const vs = runtimeVisualState(rt)
    const stateLabel =
      vs === 'blocked' ? '待我审批' :
      vs === 'running' ? '运行中' :
      vs === 'needs_auth' ? '需 PTY 登录' :
      vs === 'offline' ? '离线' : '就绪'
    const dotCls = vs === 'blocked' || vs === 'needs_auth' ? 'amber' : vs === 'running' ? 'purple' : vs === 'offline' ? 'gray' : 'green'
    const detachedCnt = sessions.filter((s) => s.link === 'detached').length

    pop.innerHTML = `
      <div class="tele-head">
        <span class="tele-icon">${cliIconHtml(rt.preset, rt.name, 22)}</span>
        <div style="min-width:0;flex:1">
          <div class="between" style="gap:4px">
            <span class="bold truncate" style="font-size:13px">${esc(rt.name)}</span>
            <span class="tele-state"><span class="led-dot ${dotCls}"></span>${esc(stateLabel)}</span>
          </div>
          <div class="mono muted truncate" style="font-size:10.5px">v${esc(rt.version)} · ${esc(rt.channel.toUpperCase())}</div>
        </div>
      </div>
      <div class="tele-grid">
        <div><span class="muted">宿主机</span><strong class="truncate">${esc(host?.label || rt.hostId)}</strong></div>
        <div><span class="muted">延迟</span><strong class="mono">${rt.auth === 'offline' ? '--' : `${host?.latencyMs ?? 1}ms`}</strong></div>
        <div><span class="muted">活跃 Session</span><strong class="mono">${activeCnt}</strong></div>
        <div><span class="muted">Worktree</span><strong class="mono">${wtCnt}</strong></div>
      </div>
      ${detachedCnt > 0 ? `<div class="tele-warn">⚠ ${detachedCnt} 个 Session 处于 detached（远端保活）</div>` : ''}
      ${rt.authHint ? `<div class="tele-hint">${esc(rt.authHint)}</div>` : ''}
      <div class="row-wrap" style="gap:4px;margin-top:2px">
        ${rt.capabilities.slice(0, 3).map((c) => enforcementPillHtml(c.enforcement, esc)).join('')}
      </div>
      <div class="tele-actions">
        ${rt.auth === 'login_required'
          ? `<button data-tele-pty="${esc(rt.id)}" class="btn-ink-sm" style="flex:1">立即 PTY 登录 &gt;_</button>`
          : rt.auth === 'offline'
            ? `<button data-tele-online="${esc(rt.id)}" class="btn-pill" style="flex:1;height:27px;font-size:11.5px">模拟启动探针</button>`
            : `<button data-tele-new="${esc(rt.id)}" class="btn-ink-sm" style="flex:1">新建会话</button>
               <button data-tele-pty="${esc(rt.id)}" class="btn-pill" style="height:27px;font-size:11.5px;padding:0 9px">PTY &gt;_</button>`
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
    pop.querySelector('[data-tele-pty]')?.addEventListener('click', () => {
      pop.classList.add('hidden')
      openPtyForRuntime(rt)
    })
    pop.querySelector('[data-tele-online]')?.addEventListener('click', async () => {
      pop.classList.add('hidden')
      await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { auth: 'ok' })
      showMicroToast(`${rt.name} (${host?.shortLabel}) 已上线`)
      await refresh()
    })
  }

  function slotHtml(rt, idxGlobal) {
    const vs = runtimeVisualState(rt)
    const activeCnt = runtimeActiveCount(rt.id)
    const selected = ui.route === `runtime:${rt.id}`
    const ripple = rui.rippleRtIds.has(rt.id)
    const ledCls = vs === 'blocked' || vs === 'needs_auth' ? 'amber' : vs === 'running' ? 'purple' : vs === 'offline' ? 'gray' : 'green'
    const iconInner = rt.hasSprite && vs !== 'offline'
      ? `<canvas class="dock-sprite-canvas ${rt.preset === 'claude' ? 'pixel-crisp' : ''}" data-preset="${esc(rt.preset)}" data-size="26" width="52" height="52"></canvas>`
      : cliIconHtml(rt.preset, rt.name, 26)

    const runningArc = vs === 'running'
      ? `<svg class="dock-arc" viewBox="0 0 44 44" aria-hidden="true">
           <rect x="2" y="2" width="40" height="40" rx="11" ry="11" fill="none" stroke="#e04f33" stroke-width="2" pathLength="100" stroke-dasharray="22 78" stroke-linecap="round"/>
         </svg>`
      : ''

    return `
      <button
        class="dock-slot state-${vs} ${selected ? 'selected' : ''}"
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
        showMicroToast(`${rt.name} (${rt.hostId}) 当前离线，右键或悬停可模拟上线`)
        return
      }
      if (vs === 'needs_auth') {
        // Opus #6: login_required opens PTY login drawer directly without entering Runtime Panel
        openPtyForRuntime(rt)
        return
      }
      if (vs === 'blocked') {
        const blk = runtimeSessions(rt.id).find((s) => s.status === 'blocked' || s.ptyNeedsOtp)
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
      rui.draggingEpisodeId = null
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
      if (rui.draggingEpisodeId) {
        if (rt.auth === 'ok') {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          btn.classList.add('drop-target')
        }
      } else if (rui.draggingSlot && rui.draggingSlot.hostId === rt.hostId && rui.draggingSlot.id !== rt.id) {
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
      const epId = rui.draggingEpisodeId || e.dataTransfer.getData('application/x-supamec-episode')
      if (epId) {
        rui.draggingEpisodeId = null
        if (rt.auth !== 'ok') { showMicroToast('目标 CLI 离线或未登录，无法派发'); return }
        openDispatchModal(epId, rt)
        return
      }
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
    const hasDetached = runtimeSessions(rt.id).some((s) => s.link === 'detached')
    const hasSess = runtimeSessions(rt.id).length > 0
    menu.innerHTML = `
      <div class="fmenu-head">${esc(rt.name)} · <span class="mono">${esc(rt.hostId)}</span></div>
      ${rt.auth === 'ok' ? '<button data-cm="new">新建会话（起草 cwd）</button>' : ''}
      <button data-cm="pty">打开 PTY 终端 &gt;_</button>
      <button data-cm="relogin">${rt.auth === 'login_required' ? 'PTY 重新登录（解锁）' : '模拟令牌过期 (login_required)'}</button>
      ${rt.auth === 'offline' ? '<button data-cm="online">模拟启动上线</button>' : '<button data-cm="offline">模拟置为离线</button>'}
      ${hasSess ? `<button data-cm="link">${hasDetached ? '恢复 SSH 连接 (attached)' : '模拟 SSH 闪断 (detached)'}</button>` : ''}
      <button data-cm="logs">查看 Hub 审计日志</button>
      <div class="fmenu-sep"></div>
      <button data-cm="hide" class="danger-item">从左轨隐藏此槽</button>
    `
    menu.classList.remove('hidden')
    menu.style.left = `${Math.min(window.innerWidth - 215, x + 4)}px`
    menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 10, y + 4)}px`
    menu.querySelectorAll('[data-cm]').forEach((b) => {
      b.onclick = async () => {
        menu.classList.add('hidden')
        const a = b.dataset.cm
        if (a === 'new') openRuntimePanel(rt.id, { focusCwd: true })
        else if (a === 'pty') openPtyForRuntime(rt)
        else if (a === 'relogin') {
          if (rt.auth === 'login_required') openPtyForRuntime(rt)
          else { await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { auth: 'login_required' }); await refresh() }
        } else if (a === 'online') {
          await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { auth: 'ok' }); await refresh()
        } else if (a === 'offline') {
          await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { auth: 'offline' }); await refresh()
        } else if (a === 'link') {
          await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { hostLink: hasDetached ? 'attached' : 'detached' })
          showMicroToast(hasDetached ? '已恢复 attached 连接' : '已模拟 detached（保留最后已知状态）')
          await refresh()
        } else if (a === 'logs') {
          const logs = getRtState().hubAuditLog || []
          openInfoModal('Hub 运行时审计日志', logs.map((l) => `<div class="kv-row"><span class="mono muted">${fmtTime(l.at)}</span><span>${esc(l.text)}</span></div>`).join('') || '<div class="empty-box">暂无日志</div>')
        } else if (a === 'hide') {
          await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { hidden: true })
          showMicroToast(`已隐藏 ${rt.id}，可在「+ 接入」恢复`)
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
      <div class="fmenu-head">${esc(host.label)} · 其余 ${extraRts.length} 个 CLI</div>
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
        .filter((r) => r.hostId === host.id && !r.hidden)
        .sort((a, b) => a.order - b.order)
      const isExpanded = !accordion || rui.expandedHostId === host.id
      const sep = hIdx > 0 ? '<div class="dock-sep"></div>' : ''

      if (!isExpanded) {
        const states = list.map(runtimeVisualState)
        const aggCls = states.includes('blocked') || states.includes('needs_auth') ? 'amber' : states.includes('running') ? 'purple' : states.every((x) => x === 'offline') ? 'gray' : 'green'
        return `
          ${sep}
          <button class="dock-host-tile" data-expand-host="${esc(host.id)}" title="展开 ${esc(host.label)}（${list.length} 个 CLI）">
            <span>${esc(host.shortLabel.slice(0, 2).toUpperCase())}</span>
            <span class="dock-led mini ${aggCls}"></span>
          </button>
        `
      }

      const overflow = list.length > 5
      const shown = overflow ? list.slice(0, 4) : list
      const rest = overflow ? list.slice(4) : []
      const slotsHtml = shown.map((rt) => slotHtml(rt, globalIdx++)).join('')
      const moreHtml = overflow
        ? `<button class="dock-slot dock-more-slot" data-more-host="${esc(host.id)}" title="展开其余 ${rest.length} 个 CLI">+${rest.length}</button>`
        : ''
      return `
        ${sep}
        <div class="dock-group">
          <div class="dock-group-label" title="${esc(host.label)} · ${esc(host.address)}">${esc(host.id === 'local' ? t('host_local') : host.shortLabel)}</div>
          <div class="dock-slot-col">${slotsHtml}${moreHtml}</div>
        </div>
      `
    }).join('') + `
      <div class="dock-sep"></div>
      <button id="btn-dock-add" class="dock-add-slot" title="接入可用 CLI 或远程 Linux 开发机" aria-label="接入 CLI">
        <span>+</span>
        ${st.recentScanHit ? '<span class="dock-scan-dot" title="扫描到新可用 CLI"></span>' : ''}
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
        const extra = st.runtimes.filter((r) => r.hostId === b.dataset.moreHost && !r.hidden).sort((a, b2) => a.order - b2.order).slice(4)
        if (host) showOverflowPopover(host, extra, b)
      }
    })
    $('btn-dock-add')?.addEventListener('click', openAddCliModal)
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
    const blocked = st.sessions.filter((s) => s.status === 'blocked' || s.ptyNeedsOtp).length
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
    const blockedList = st.sessions.filter((s) => s.status === 'blocked' || s.ptyNeedsOtp)
    const activeList = st.sessions.filter((s) => s.status === 'working')
    pop.innerHTML = `
      <div class="between" style="padding:2px 2px 8px;border-bottom:1px solid var(--pc-line)">
        <span class="bold text-xs">macOS MenuBarExtra 预览</span>
        <span class="mono muted" style="font-size:10.5px">${st.hosts.length} 主机</span>
      </div>
      ${blockedList.length ? blockedList.map((s) => {
        const perm = s.turns.find((t) => t.status === 'blocked' && t.permission && !t.permission.decision)?.permission
        return `
          <div class="mb-item warn">
            <div class="between text-xs"><span class="bold truncate">${esc(s.title)}</span><span class="mono" style="color:var(--pc-warn)">blocked</span></div>
            ${perm ? `<div class="mono truncate" style="font-size:10.5px;color:var(--pc-muted)">$ ${esc(perm.command)}</div>
              <div class="row" style="gap:5px;margin-top:4px">
                <button data-mb-allow="${esc(perm.id)}" class="btn-ink-sm" style="height:22px;font-size:11px;padding:0 8px">仅本次允许</button>
                <button data-mb-open="${esc(s.id)}" class="btn-pill" style="height:22px;font-size:11px;padding:0 8px">查看</button>
              </div>` : `<button data-mb-pty="${esc(s.id)}" class="btn-ink-sm" style="height:22px;font-size:11px;margin-top:4px">PTY 输验证码 &gt;_</button>`}
          </div>
        `
      }).join('') : '<div class="text-xs muted" style="padding:8px 2px">当前无待审批阻塞项。</div>'}
      ${activeList.map((s) => `
        <button data-mb-open="${esc(s.id)}" class="mb-row">
          <span class="led-dot purple"></span>
          <span class="truncate">${esc(s.title)}</span>
          <span class="mono muted" style="font-size:10.5px">${esc(s.runtimeId)}</span>
        </button>
      `).join('')}
      <div class="between" style="padding-top:8px;border-top:1px solid var(--pc-line);margin-top:4px">
        <button id="mb-toggle-dock" class="btn-link muted">${rui.dockCollapsed ? '展开左轨 ⌘⇧B' : '折叠左轨 ⌘⇧B'}</button>
        <button id="mb-open-lib" class="btn-link">Agent 库</button>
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
        showMicroToast('已批准 once（下游发送 allow_once）')
        await refresh()
        setTimeout(() => refresh(), 1000)
      }
    })
    pop.querySelectorAll('[data-mb-open]').forEach((b) => {
      b.onclick = () => { pop.classList.add('hidden'); openSessionStage(b.dataset.mbOpen) }
    })
    pop.querySelectorAll('[data-mb-pty]').forEach((b) => {
      b.onclick = () => {
        pop.classList.add('hidden')
        const s = st.sessions.find((x) => x.id === b.dataset.mbPty)
        if (s) openPtyForSession(s)
      }
    })
    $('mb-toggle-dock')?.addEventListener('click', () => { pop.classList.add('hidden'); toggleDockCollapse() })
    $('mb-open-lib')?.addEventListener('click', () => { pop.classList.add('hidden'); ui.route = 'library'; renderAll() })
  }

  function renderSessionRowHtml(s) {
    const st = getRtState()
    const rt = st.runtimes.find((r) => r.id === s.runtimeId)
    const key = `session:${s.id}`
    const isBlk = s.status === 'blocked' || s.ptyNeedsOtp
    const isRun = s.status === 'working'
    const isDet = s.link === 'detached'
    const isStale = s.turns.some((t) => t.stale)
    const dotCls = isBlk ? 'amber' : isRun ? 'purple' : s.status === 'done' ? 'green' : 'gray'
    const branch = s.worktree ? s.worktree.branch : s.cwd.split('/').pop()
    const diffStat = s.turns.flatMap((t) => t.artifacts).find((a) => a.stats)?.stats
    return `
      <button data-route="${esc(key)}" class="side-sess-row ${ui.route === key ? 'active' : ''} ${isBlk ? 'is-blocked' : ''}">
        ${ui.route === key ? '<span class="side-bar"></span>' : ''}
        <span class="led-dot ${dotCls}" style="flex-shrink:0;margin-top:5px"></span>
        <div class="side-body">
          <div class="between" style="gap:4px">
            <span class="side-sess-title truncate">${esc(tx(s.title))}</span>
            ${s.ptyAttachable ? '<span class="pty-micro mono" title="Interactive Terminal">&gt;_</span>' : ''}
          </div>
          <div class="side-sess-meta">
            ${cliIconHtml(rt?.preset || 'custom', rt?.name, 12, 'inline-cli-ico')}
            <span class="mono truncate">${esc(rt?.hostId || '?')} · ${esc(branch)}</span>
            ${diffStat ? `<span class="mono diff-micro">${esc(diffStat)}</span>` : ''}
            ${isDet ? '<span class="tag-det">detached</span>' : ''}
            ${isStale ? '<span class="tag-stale">stale</span>' : ''}
            ${s.status === 'lost' ? '<span class="tag-lost">lost</span>' : ''}
          </div>
        </div>
      </button>
    `
  }

  function renderSidebarSessionsHtml() {
    const st = getRtState()
    const priority = (s) => (s.status === 'blocked' || s.ptyNeedsOtp ? 0 : s.status === 'working' ? 1 : s.status === 'done' ? 2 : s.status === 'idle' ? 3 : 4)
    const sorted = [...st.sessions].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)
    const activeCount = sorted.filter((s) => s.status === 'blocked' || s.status === 'working' || s.ptyNeedsOtp).length

    return `
      <div class="between side-section-label">
        <span>${esc(t('active_sessions'))}${activeCount ? ` · ${activeCount}` : ''}</span>
        <button data-route="library" class="side-inline-link">${esc(t('agent_library', { n: st.specs.filter((x) => x.kind === 'configured').length }))}</button>
      </div>
      ${sorted.map((s) => renderSessionRowHtml(s)).join('')}
    `
  }

  function openRuntimePanel(rtId, opts = {}) {
    ui.route = `runtime:${rtId}`
    if (opts.focusCwd) {
      const rt = getRtState().runtimes.find((r) => r.id === rtId)
      if (!rui.draftByRuntime[rtId]) {
        rui.draftByRuntime[rtId] = {
          cwd: rt?.recentCwds[0] || '~/workspace',
          specId: '',
          sandbox: 'read_only',
          worktreeBranch: '',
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
    const blockedSess = sessions.filter((s) => s.status === 'blocked' || s.ptyNeedsOtp)
    const activeSess = sessions.filter((s) => s.status === 'working' || s.status === 'idle' || s.status === 'done')
    const resumable = sessions.filter((s) => s.status === 'lost')
    const siblingsOnOtherHosts = st.runtimes.filter((r) => r.cli === rt.cli && !r.hidden)
    const vs = runtimeVisualState(rt)
    const draft = rui.draftByRuntime[rt.id] || {
      cwd: rt.recentCwds[0] || '',
      specId: '',
      sandbox: 'read_only',
      worktreeBranch: '',
      prompt: '',
      active: false,
    }
    rui.draftByRuntime[rt.id] = draft
    const configuredSpecs = st.specs.filter((s) => s.kind === 'configured')
    const hasDetached = sessions.some((s) => s.link === 'detached')

    $('stage-header').innerHTML = `
      <div class="row" style="gap:12px;min-width:0">
        <div class="rt-head-squircle">${cliIconHtml(rt.preset, rt.name, 26)}</div>
        <div style="min-width:0">
          <div class="row" style="gap:7px">
            <h1 class="stage-title">${esc(rt.name)}</h1>
            <span class="badge badge-neutral mono">v${esc(rt.version)}</span>
            <span class="badge badge-purple mono">${esc(rt.channel.toUpperCase())}</span>
            <span class="badge ${vs === 'blocked' ? 'badge-warn' : vs === 'running' ? 'badge-purple' : 'badge-green'}">${vs === 'blocked' ? '存在待批 Turn' : vs === 'running' ? '运行中' : '就绪'}</span>
          </div>
          <div class="text-xs muted truncate">CLI 运行时面板（非聊天对象）· ${esc(host?.label || rt.hostId)} · 点槽不创建任何对象</div>
        </div>
      </div>
      <div class="row-wrap" style="gap:8px">
        ${siblingsOnOtherHosts.length > 1 ? `
          <div class="pill-switch compact">
            ${siblingsOnOtherHosts.map((sib) => {
              const sh = st.hosts.find((h) => h.id === sib.hostId)
              return `<button data-rt-switch="${esc(sib.id)}" class="${sib.id === rt.id ? 'active' : ''}">${esc(sh?.shortLabel || sib.hostId)}</button>`
            }).join('')}
          </div>
        ` : ''}
        ${sessions.length ? `<button id="btn-rt-detach" class="btn-pill">${hasDetached ? '恢复连接 attached' : '模拟断连 detached'}</button>` : ''}
        <button id="btn-rt-pty" class="btn-pill mono">终端 PTY &gt;_</button>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `

    $('stage-body').innerHTML = `
      <div class="rt-stage-wrap">
        <div class="rt-stage-scroll">
          <div class="rt-stage-inner">
            ${blockedSess.length ? `
              <section class="stack-sm">
                <div class="rt-sec-head"><span class="led-dot amber"></span><span>待我处理（blocked Turn 置顶 · ${blockedSess.length}）</span></div>
                ${blockedSess.map((s) => renderInlineBlockedCard(s)).join('')}
              </section>
            ` : ''}

            <section class="stack-sm">
              <div class="between">
                <div class="rt-sec-head"><span>活跃 Session（${activeSess.length}）</span></div>
                <span class="text-xs muted">${esc(isEn() ? 'Unlinked sessions allow debugging without external message sending' : '未关联待办事项的会话可自由排错，不会触发外部发送')}</span>
              </div>
              ${activeSess.length ? activeSess.map((s) => renderSessionListCard(s)).join('') : '<div class="empty-box">该运行时暂无其他活跃 Session。在下方选定 cwd 并发出首条 prompt 后才会创建 Session 与 Turn #1。</div>'}
            </section>

            ${resumable.length ? `
              <section class="stack-sm">
                <div class="rt-sec-head"><span>可恢复 Session（status=lost · 按仓库分组）</span></div>
                ${resumable.map((s) => `
                  <div class="rt-sess-card lost">
                    <div class="between row-wrap">
                      <div style="min-width:0">
                        <div class="row" style="gap:6px">
                          <span class="bold">${esc(s.title)}</span>
                          <span class="tag-lost">lost</span>
                          <span class="badge badge-neutral mono">${esc(s.nativeSessionId)}</span>
                        </div>
                        <div class="text-xs muted mono" style="margin-top:3px">${esc(s.cwd)}${s.worktree ? ` · ${esc(s.worktree.branch)}` : ''} · ${s.episodeId ? `已关联 ${esc(tx(s.episodeTitle))}` : '未关联事项'}</div>
                      </div>
                      <div class="row" style="gap:6px">
                        <button data-resume-sess="${esc(s.id)}" class="btn-agent">一键 Resume</button>
                        <button data-open-sess="${esc(s.id)}" class="btn-pill">查看历史</button>
                      </div>
                    </div>
                  </div>
                `).join('')}
              </section>
            ` : ''}

            <section class="panel-card">
              <div class="between text-xs">
                <span class="bold">接入与环境（V1 精简版 · 租约延后至 V2）</span>
                ${rt.hasSprite ? `<span class="row" style="gap:6px"><img src="${SPRITE_META[rt.preset].apng}" alt="APNG" style="width:18px;height:18px;${rt.preset === 'claude' ? 'image-rendering:pixelated;' : ''}" /><span class="muted">8-bit 透明 APNG 就绪</span></span>` : '<span class="muted">几何标识 · 无帧动画</span>'}
              </div>
              <div class="rt-env-grid text-xs">
                <div><span class="muted">二进制路径</span><code class="mono truncate">${esc(rt.binaryPath)}</code></div>
                <div><span class="muted">守护进程</span><span>${esc(host?.daemon || '')}</span></div>
                <div><span class="muted">OS 沙箱</span><span>${esc(host?.sandboxBackend || '')}</span></div>
                <div><span class="muted">协议通道</span><span class="mono">${esc(rt.channel.toUpperCase())} · JSON-RPC 2.0</span></div>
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

        <!-- Bottom Zero-Zombie Draft Launcher Bar (Opus #5/#8 spec!) -->
        <div class="rt-draft-bar ${draft.active ? 'is-drafting' : ''}">
          <div class="rt-draft-inner">
            <div class="between text-xs" style="margin-bottom:6px">
              <div class="row" style="gap:6px">
                <span class="bold" style="color:${draft.active ? 'var(--pc-agent)' : 'var(--pc-ink)'}">
                  ${draft.active ? '本地起草态 · 尚未创建 Session' : '新建直连 Session（episodeId 为空）'}
                </span>
                <span class="muted">发出首条 prompt 时原子创建 Session + Turn #1，不留僵尸会话</span>
              </div>
              ${draft.active ? '<button id="rt-draft-clear" class="btn-link muted">取消起草</button>' : ''}
            </div>
            <div class="row-wrap" style="gap:6px;margin-bottom:8px">
              <label class="draft-field">
                <span>cwd</span>
                <input id="rt-draft-cwd" type="text" list="cwd-list" class="mono" value="${esc(draft.cwd)}" placeholder="必填：选择工作目录" />
                <datalist id="cwd-list">${rt.recentCwds.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
              </label>
              <label class="draft-field">
                <span>Spec</span>
                <select id="rt-draft-spec">
                  <option value="">直连默认（无特定蓝图）</option>
                  ${configuredSpecs.map((sp) => `<option value="${esc(sp.id)}" ${draft.specId === sp.id ? 'selected' : ''}>${esc(sp.name)}</option>`).join('')}
                </select>
              </label>
              <label class="draft-field">
                <span>权限</span>
                <select id="rt-draft-sandbox">
                  <option value="read_only" ${draft.sandbox === 'read_only' ? 'selected' : ''}>read_only</option>
                  <option value="workspace_write" ${draft.sandbox === 'workspace_write' ? 'selected' : ''}>workspace_write</option>
                </select>
              </label>
              <label class="draft-field">
                <span>worktree</span>
                <input id="rt-draft-wt" type="text" class="mono" style="width:128px" value="${esc(draft.worktreeBranch)}" placeholder="可选分支名" />
              </label>
            </div>
            <div class="row" style="gap:8px">
              <input id="rt-draft-prompt" type="text" class="composer-single" value="${esc(draft.prompt)}" placeholder="输入首条 prompt（含 test / 单测 会触发实时 blocked 审批体验）…" />
              <button id="rt-draft-send" class="btn-ink">发送并创建 ↵</button>
            </div>
          </div>
        </div>
      </div>
    `

    $('stage-header').querySelectorAll('[data-rt-switch]').forEach((b) => {
      b.onclick = () => {
        const target = st.runtimes.find((r) => r.id === b.dataset.rtSwitch)
        if (target?.auth === 'login_required') openPtyForRuntime(target)
        else if (target?.auth === 'offline') showMicroToast(`${target.name} (${target.hostId}) 当前离线`)
        else openRuntimePanel(b.dataset.rtSwitch)
      }
    })
    $('btn-rt-pty')?.addEventListener('click', () => openPtyForRuntime(rt))
    $('btn-rt-detach')?.addEventListener('click', async () => {
      await apiPost(`/desk/runtimes/${encodeURIComponent(rt.id)}/toggle`, { hostLink: hasDetached ? 'attached' : 'detached' })
      showMicroToast(hasDetached ? '已恢复 attached' : '已模拟 SSH 闪断 link=detached（保留 blocked 状态）')
      await refresh()
    })

    bindPermissionButtons($('stage-body'))
    $('stage-body').querySelectorAll('[data-open-sess]').forEach((b) => {
      b.onclick = () => openSessionStage(b.dataset.openSess)
    })
    $('stage-body').querySelectorAll('[data-open-pty-sess]').forEach((b) => {
      b.onclick = () => {
        const s = st.sessions.find((x) => x.id === b.dataset.openPtySess)
        if (s) openPtyForSession(s)
      }
    })
    $('stage-body').querySelectorAll('[data-resume-sess]').forEach((b) => {
      b.onclick = async () => {
        await apiPost(`/desk/sessions/${encodeURIComponent(b.dataset.resumeSess)}/resume`)
        showMicroToast('已通过 session/resume 恢复会话')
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
    $('rt-draft-spec')?.addEventListener('change', (e) => { draft.specId = e.target.value; markDrafting() })
    $('rt-draft-sandbox')?.addEventListener('change', (e) => { draft.sandbox = e.target.value; markDrafting() })
    $('rt-draft-wt')?.addEventListener('input', (e) => { draft.worktreeBranch = e.target.value; markDrafting() })
    $('rt-draft-prompt')?.addEventListener('input', (e) => { draft.prompt = e.target.value; markDrafting() })
    $('rt-draft-clear')?.addEventListener('click', () => {
      draft.prompt = ''; draft.worktreeBranch = ''; draft.active = false; renderRuntimeStage(rt.id)
    })
    const submitDraft = async () => {
      const cwd = $('rt-draft-cwd')?.value.trim()
      const prompt = $('rt-draft-prompt')?.value.trim()
      if (!cwd) { showMicroToast('请先选定 cwd 工作目录'); $('rt-draft-cwd')?.focus(); return }
      if (!prompt) { showMicroToast('请输入首条 prompt（避免空僵尸会话）'); $('rt-draft-prompt')?.focus(); return }
      const r = await apiPost('/desk/sessions', {
        runtimeId: rt.id,
        cwd,
        prompt,
        specId: draft.specId || undefined,
        sandbox: draft.sandbox,
        worktreeBranch: draft.worktreeBranch || undefined,
        origin: 'user_dock',
      })
      draft.prompt = ''; draft.worktreeBranch = ''; draft.active = false
      openSessionStage(r.session.id)
      await refresh()
      setTimeout(() => refresh(), 1100)
    }
    $('rt-draft-send')?.addEventListener('click', submitDraft)
    $('rt-draft-prompt')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitDraft() } })
  }

  function renderInlineBlockedCard(s, inDetail = false) {
    const turn = s.turns.find((t) => t.status === 'blocked' && t.permission && !t.permission.decision)
    const perm = turn?.permission
    const isChild = s.origin === 'agent'
    return `
      <div class="perm-card">
        <div class="between row-wrap text-xs">
          <div class="row" style="gap:6px;min-width:0">
            <span class="badge badge-warn">blocked · Turn #${turn?.seq ?? s.turns.length}</span>
            <span class="bold truncate">${esc(s.title)}</span>
            ${s.link === 'detached' ? '<span class="tag-det">detached · 断连前仍待批</span>' : ''}
            ${isChild ? '<span class="badge badge-purple">ephemeral 子 Agent</span>' : ''}
          </div>
          ${inDetail ? '' : `<button data-open-sess="${esc(s.id)}" class="btn-link">进入详情 →</button>`}
        </div>
        ${s.ptyNeedsOtp ? `
          <div class="perm-cmd mono">fatal: internal Go proxy requires SSO OTP verification</div>
          <div class="between row-wrap">
            <span class="text-xs muted">结构化协议无法识别交互式验证码，请一键接管终端完成登录。</span>
            <button data-open-pty-sess="${esc(s.id)}" class="btn-ink-sm">接管终端 &gt;_</button>
          </div>
        ` : perm ? `
          <div class="perm-cmd mono">$ ${esc(perm.command || perm.tool)} <span class="perm-meta">· ${esc(perm.cwd)} · ${perm.network ? '联网' : '断网沙箱'}</span></div>
          <div class="text-xs muted">${esc(perm.summary)}</div>
          <div class="between row-wrap" style="gap:8px">
            <div class="row-wrap" style="gap:6px">
              <button data-perm-id="${esc(perm.id)}" data-perm-dec="once" class="btn-ink-sm" ${s.link === 'detached' ? 'disabled' : ''}>仅本次允许</button>
              ${perm.options.includes('session') && !isChild
                ? `<button data-perm-id="${esc(perm.id)}" data-perm-dec="session" class="btn-purple" ${s.link === 'detached' ? 'disabled' : ''} title="由 Hub 本地缓存代答，往下游 CLI 恒发 allow_once">本会话允许（Hub 缓存）</button>`
                : '<span class="text-xs muted">子会话禁用 session 放行</span>'}
              <button data-perm-id="${esc(perm.id)}" data-perm-dec="reject" class="btn-pill" style="height:28px;font-size:12px" ${s.link === 'detached' ? 'disabled' : ''}>拒绝</button>
            </div>
            <button data-open-pty-sess="${esc(s.id)}" class="btn-link muted mono">接管终端 &gt;_</button>
          </div>
          <div class="perm-foot text-xs muted">安全保障：点「本会话允许」也仅由 Hub 缓存代答，向下游 CLI 一律只发 <code class="mono">allow_once</code>，永不触发 <code class="mono">allow_always</code>。</div>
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
            ${s.episodeId ? `<span class="badge badge-purple truncate">${esc(tx(s.episodeTitle) || (isEn() ? 'Linked Task' : '已关联事项'))}</span>` : `<span class="badge badge-neutral">${esc(isEn() ? 'Standalone' : '独立排错')}</span>`}
            ${s.link === 'detached' ? '<span class="tag-det">detached</span>' : ''}
            ${staleTurns ? `<span class="tag-stale">${staleTurns} Turn stale</span>` : ''}
          </div>
          <span class="mono text-xs muted">${s.turns.length} Turn · ${fmtTime(s.updatedAt)}</span>
        </div>
        <div class="between row-wrap text-xs muted" style="margin-top:6px">
          <span class="mono truncate">${esc(s.cwd)}${s.worktree ? ` · ${esc(s.worktree.branch)}` : ''} · ${esc(s.sandbox)}</span>
          <div class="row" style="gap:6px">
            ${arts.slice(0, 2).map((a) => `<span class="hash-pill mono">${esc(a.kind)} ${esc(a.sha256.slice(0, 7))}</span>`).join('')}
            ${s.ptyAttachable ? '<span class="pty-micro mono">&gt;_</span>' : ''}
          </div>
        </div>
      </div>
    `
  }

  function bindPermissionButtons(root) {
    if (!root) return
    root.querySelectorAll('[data-perm-id]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation()
        const dec = b.dataset.permDec
        let note = ''
        if (dec === 'reject') note = window.prompt('可选：补充拒绝原因给 Agent', '先不要改无关文件') || ''
        await apiPost(`/desk/permissions/${encodeURIComponent(b.dataset.permId)}`, { decision: dec, note })
        showMicroToast(dec === 'session' ? '已写入 Hub 会话缓存，下游发送 allow_once' : dec === 'once' ? '已批准，下游发送 allow_once' : '已拒绝并中止本轮')
        await refresh()
        if (dec !== 'reject') setTimeout(() => refresh(), 1000)
      }
    })
  }

  function renderSessionStage(sessId) {
    const st = getRtState()
    const s = st.sessions.find((x) => x.id === sessId)
    if (!s) { ui.route = 'desk'; renderAll(); return }
    const rt = st.runtimes.find((r) => r.id === s.runtimeId)
    const spec = s.specId ? st.specs.find((x) => x.id === s.specId) : null
    const children = st.sessions.filter((x) => x.parentSessionId === s.id)
    const diffTurn = [...s.turns].reverse().find((t) => t.diffLines?.length)
    const isDet = s.link === 'detached'
    const isBlk = s.status === 'blocked' || s.ptyNeedsOtp

    $('stage-header').innerHTML = `
      <div class="row" style="gap:10px;min-width:0">
        <button id="btn-back-rt" class="rt-head-squircle clickable" title="返回 ${esc(rt?.name || '')} 运行时面板">${cliIconHtml(rt?.preset || 'custom', rt?.name, 22)}</button>
        <div style="min-width:0">
          <div class="row" style="gap:6px">
            <h1 class="stage-title truncate">${esc(s.title)}</h1>
            <span class="badge ${isBlk ? 'badge-warn' : s.status === 'working' ? 'badge-purple' : s.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(s.status)}</span>
            ${isDet ? '<span class="tag-det">detached</span>' : ''}
            ${s.origin === 'agent' ? '<span class="badge badge-purple">ephemeral 子 Agent</span>' : ''}
          </div>
          <div class="text-xs muted mono truncate">${esc(s.runtimeId)} · ${esc(s.worktree ? s.worktree.branch : s.cwd)} · ${esc(s.sandbox)} · ${esc(s.nativeSessionId)}</div>
        </div>
      </div>
      <div class="row-wrap" style="gap:8px">
        <div class="pill-switch">
          <button data-stab="chat" class="${rui.sessionTab === 'chat' ? 'active' : ''}">对话与产物</button>
          <button data-stab="diff" class="${rui.sessionTab === 'diff' ? 'active' : ''}">Diff 审阅${diffTurn ? ' (+14 -2)' : ''}</button>
          <button data-stab="pty" class="${rui.sessionTab === 'pty' ? 'active' : ''}">终端 PTY &gt;_</button>
        </div>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `

    const bannerUnattached = !s.episodeId
      ? `<div class="sess-bar neutral">
           <span><strong>${esc(isEn() ? 'Standalone Session.' : '未关联待办事项。')}</strong>${esc(isEn() ? ' Free for local debugging; link to a task to update reply drafts.' : '可自由排错与查代码；关联事项后可将结果同步到回复草稿。')}</span>
           <div class="row" style="gap:6px">
             <select id="attach-ep-sel" class="mini-select">
               ${ui.data.episodes.filter((e) => e.status === 'pending').map((e) => `<option value="${esc(e.id)}">${esc(tx(e.title))}</option>`).join('')}
             </select>
             <button id="btn-attach-ep" class="btn-purple">${esc(isEn() ? 'Link to Task' : '关联待办事项')}</button>
           </div>
         </div>`
      : `<div class="sess-bar linked">
           <span>${esc(isEn() ? 'Linked Task: ' : '关联事项：')}<strong>${esc(tx(s.episodeTitle || s.episodeId))}</strong></span>
           <div class="row" style="gap:8px">
             ${spec?.kind === 'ephemeral' && !spec.promotedToSpecId ? `<button id="btn-promote-spec" data-spec="${esc(spec.id)}" class="btn-agent">${esc(isEn() ? 'Save Agent' : '保存为常用 Agent')}</button>` : ''}
             ${spec?.kind === 'ephemeral' && spec.promotedToSpecId ? '<span class="badge badge-green">已保存为 .superagent/agents/*.md</span>' : ''}
             <button id="btn-jump-ep" class="btn-link">${esc(isEn() ? 'View Draft in Tasks →' : '回待办查看草稿 →')}</button>
           </div>
         </div>`

    const controlsBar = `
      <div class="row-wrap text-xs" style="gap:6px">
        <button id="btn-sess-link" class="btn-chip">${isDet ? '恢复 SSH (attached)' : '模拟 SSH 闪断 (detached)'}</button>
        ${s.status === 'lost' ? '<button id="btn-sess-resume" class="btn-agent">按 nativeSessionId 恢复 (Resume)</button>' : ''}
        ${s.origin !== 'agent' ? '<button id="btn-sess-otp" class="btn-chip">模拟 SSO OTP 卡死（测 PTY）</button>' : ''}
        ${s.origin !== 'agent' ? '<button id="btn-spawn-eph" class="btn-chip accent">+ 实时生成子 Agent (define_agent)</button>' : ''}
        ${s.hubApprovalCache.length ? `<span class="badge badge-green mono ml-auto">Hub 缓存: ${esc(s.hubApprovalCache.join(', '))} (下游 allow_once)</span>` : ''}
      </div>
    `

    let bodyHtml = ''
    if (rui.sessionTab === 'chat') {
      bodyHtml = `
        <div class="rt-stage-wrap">
          <div class="rt-stage-scroll">
            <div class="rt-stage-inner">
              ${bannerUnattached}
              ${controlsBar}
              ${s.ptyNeedsOtp ? renderInlineBlockedCard(s, true) : ''}

              ${children.length ? `
                <div class="panel-card" style="background:var(--pc-pinned)">
                  <div class="between text-xs"><span class="bold" style="color:var(--pc-agent)">实时派生子 Agent（define_agent · 只读 · 禁止二次派生）</span><span class="muted">${children.length} 个</span></div>
                  ${children.map((ch) => {
                    const cs = st.specs.find((x) => x.id === ch.specId)
                    return `
                      <div class="between row-wrap sub-child-row">
                        <div class="row" style="gap:6px;min-width:0">
                          <span class="led-dot ${ch.status === 'blocked' ? 'amber' : ch.status === 'working' ? 'purple' : 'green'}"></span>
                          <button data-open-sess="${esc(ch.id)}" class="btn-link bold">${esc(ch.title)}</button>
                          <span class="enf-pill enf-hard">hard</span>
                          <span class="text-xs muted">${esc(ch.status)}</span>
                        </div>
                        ${cs?.kind === 'ephemeral' && !cs.promotedToSpecId
                          ? `<button data-promote-child="${esc(cs.id)}" class="btn-purple">保存为常用 Agent</button>`
                          : '<span class="badge badge-green">已固化</span>'}
                      </div>
                    `
                  }).join('')}
                </div>
              ` : ''}

              ${s.turns.map((t) => `
                <div class="turn-card ${t.stale ? 'is-stale' : ''}">
                  <div class="between row-wrap text-xs">
                    <div class="row" style="gap:6px">
                      <span class="mono bold">Turn #${t.seq}</span>
                      ${enforcementPillHtml(t.enforcement, esc)}
                      <span class="badge ${t.status === 'blocked' ? 'badge-warn' : t.status === 'running' ? 'badge-purple' : t.status === 'completed' ? 'badge-green' : 'badge-neutral'}">${esc(t.status)}</span>
                      ${t.stale ? '<span class="tag-stale">STALE · 仅本轮过时，Session 仍存活</span>' : ''}
                    </div>
                    <span class="mono muted">${t.contextRev ? `rev.${t.contextRev} · ` : ''}${fmtTime(t.startedAt)}</span>
                  </div>
                  ${t.staleReason ? `<div class="stale-note text-xs">⚠ ${esc(t.staleReason)}（历史 Turn 保留审计，直接在下方发 Turn #${s.turns.length + 1} 重跑即可）</div>` : ''}
                  <div class="turn-prompt">${esc(t.prompt)}</div>
                  <div class="row-wrap text-xs" style="gap:5px">
                    <span class="muted">knowledgeSnapshot:</span>
                    ${t.knowledgeSnapshot.length
                      ? t.knowledgeSnapshot.map((k) => `<span class="badge badge-purple mono">${esc(k.id)}@v${k.rev}${k.hours ? ` (${k.hours}h)` : ''}</span>`).join('')
                      : '<span class="badge badge-neutral mono">[] 未注入业务知识</span>'}
                  </div>
                  <div class="turn-steps">
                    ${t.steps.map((st2) => `<div class="step-line"><span class="${st2.ok ? 'step-ok' : 'step-no'}">${st2.ok ? '✓' : '✕'}</span><span>${esc(st2.text)}</span></div>`).join('')}
                  </div>
                  ${t.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
                  ${t.permission && !t.permission.decision ? renderInlineBlockedCard(s, true) : ''}
                  ${t.permission?.decision ? `
                    <div class="perm-resolved text-xs mono">
                      审批已决：${esc(t.permission.decision)}${t.permission.autoAnsweredByHubCache ? ' (Hub 缓存自动代答)' : ''} · 下游实际发送: <strong>${esc(t.permission.downstreamSent)}</strong>
                    </div>
                  ` : ''}
                  ${t.response ? `<div class="turn-resp">${esc(t.response)}</div>` : ''}
                  ${t.artifacts.length ? `
                    <div class="row-wrap" style="gap:6px;margin-top:4px">
                      ${t.artifacts.map((a) => `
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
                <input id="sess-turn-input" type="text" class="composer-single" ${isDet || s.status === 'lost' ? 'disabled' : ''} placeholder="${isDet ? '主机处于 detached，恢复连接后可继续发 Turn…' : s.status === 'lost' ? '请先点上方 Resume 恢复会话…' : `发送 Turn #${s.turns.length + 1}（输入含 test 可测试 Hub 缓存自动代答 allow_once）…`}" />
                <button id="sess-turn-send" class="btn-ink" ${isDet || s.status === 'lost' ? 'disabled' : ''}>发送 Turn #${s.turns.length + 1}</button>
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
            ${diffTurn ? `
              <div class="between text-xs">
                <span class="bold mono">pkg/retry/client.go &amp; client_test.go · +14 -2</span>
                <span class="muted">点击任意代码行添加批注，直接回流到下一轮 Turn</span>
              </div>
              <div class="diff-box mono">
                ${diffTurn.diffLines.map((ln, idx) => {
                  const lineNo = ln.newNo ?? ln.oldNo ?? idx
                  const comments = (diffTurn.diffComments || []).filter((c) => c.line === lineNo)
                  return `
                    <div class="diff-line ${ln.kind}" data-dline="${lineNo}">
                      <span class="diff-no">${ln.oldNo ?? ''}</span>
                      <span class="diff-no">${ln.newNo ?? ''}</span>
                      <span class="diff-sign">${ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ''}</span>
                      <span class="diff-code">${esc(ln.text)}</span>
                    </div>
                    ${comments.map((c) => `<div class="diff-comment">💬 行 ${c.line}：${esc(c.text)} <button data-send-comment="${esc(c.text)}" data-cline="${c.line}" class="btn-link">作为 Turn 打回 →</button></div>`).join('')}
                  `
                }).join('')}
              </div>
            ` : '<div class="empty-box">该 Session 暂无代码 Diff 产物（可在 <code>bj02:codex</code> 的 MR!17 Session 查看行级 Diff 审阅）。</div>'}
          </div>
        </div>
      `
    } else {
      bodyHtml = `
        <div class="inline-pty-wrap">
          <div class="pty-inline-bar text-xs">
            <span class="mono">herdr-core 保活终端 · ${esc(s.runtimeId)} · ${esc(s.worktree?.path || s.cwd)}</span>
            <span class="muted">与结构化视图无损切换，不杀后台进程</span>
          </div>
          <div id="inline-pty-log" class="pty-output mono" style="flex:1">
            ${s.ptyLog.map((l) => `<div class="pty-ln ${l.kind}">${esc(l.text)}</div>`).join('')}
          </div>
          <div class="pty-quick">
            <button data-ipty="sso-login" class="pty-chip">sso-login</button>
            <button data-ipty="123456" class="pty-chip">123456 (OTP)</button>
            <button data-ipty="git status" class="pty-chip">git status</button>
            <button data-ipty="go test ./pkg/retry/..." class="pty-chip">go test</button>
            <button data-ipty="whoami" class="pty-chip">whoami</button>
          </div>
          <form id="inline-pty-form" class="pty-input-row">
            <span class="mono pty-prompt">$</span>
            <input id="inline-pty-input" type="text" class="pty-input mono" placeholder="输入命令回车执行…" autocomplete="off" />
          </form>
        </div>
      `
    }

    $('stage-body').innerHTML = bodyHtml

    $('btn-back-rt')?.addEventListener('click', () => openRuntimePanel(s.runtimeId))
    $('stage-header').querySelectorAll('[data-stab]').forEach((b) => {
      b.onclick = () => { rui.sessionTab = b.dataset.stab; renderSessionStage(s.id) }
    })
    $('btn-jump-ep')?.addEventListener('click', () => {
      ui.selectedId = s.episodeId; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll()
    })
    $('btn-attach-ep')?.addEventListener('click', async () => {
      const epId = $('attach-ep-sel')?.value
      if (!epId) return
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/attach`, { episodeId: epId })
      showMicroToast(isEn() ? 'Linked to task' : '已关联待办事项并同步上下文版本')
      await refresh()
    })
    $('btn-sess-link')?.addEventListener('click', async () => {
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/link`, { link: isDet ? 'attached' : 'detached' })
      await refresh()
    })
    $('btn-sess-resume')?.addEventListener('click', async () => {
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/resume`)
      showMicroToast('已恢复会话')
      await refresh()
    })
    $('btn-sess-otp')?.addEventListener('click', async () => {
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/otp`)
      showMicroToast('已触发 SSO OTP 卡点，点「接管终端 >_」体验逃生舱')
      await refresh()
    })
    $('btn-spawn-eph')?.addEventListener('click', async () => {
      const r = await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/ephemeral`, {
        name: 'retry-race-auditor',
        instructions: '只读核查并发竞态与 context 取消泄漏，严禁修改文件。',
        triggerApproval: true,
      })
      showMicroToast('已动态定义 ephemeral 子 Agent（仅允许 once/reject）')
      await refresh()
      setTimeout(() => refresh(), 1100)
    })
    $('btn-promote-spec')?.addEventListener('click', async (e) => {
      await apiPost('/desk/specs/promote', { specId: e.target.dataset.spec })
      showMicroToast('已固化为 .superagent/agents/*.md，可在 Agent 库查看')
      await refresh()
    })
    $('stage-body').querySelectorAll('[data-promote-child]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/specs/promote', { specId: b.dataset.promoteChild })
        showMicroToast('已固化为常用 AgentSpec')
        await refresh()
      }
    })
    $('stage-body').querySelectorAll('[data-open-sess]').forEach((b) => {
      b.onclick = () => openSessionStage(b.dataset.openSess)
    })
    $('stage-body').querySelectorAll('[data-open-pty-sess]').forEach((b) => {
      b.onclick = () => openPtyForSession(s)
    })
    bindPermissionButtons($('stage-body'))

    const sendTurn = async (textOverride) => {
      const text = textOverride ?? $('sess-turn-input')?.value.trim()
      if (!text) return
      await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/turns`, { prompt: text })
      await refresh()
      setTimeout(() => refresh(), 1100)
    }
    $('sess-turn-send')?.addEventListener('click', () => sendTurn())
    $('sess-turn-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void sendTurn() } })

    $('stage-body').querySelectorAll('.diff-line:not(.hdr)').forEach((row) => {
      row.onclick = async () => {
        const line = Number(row.dataset.dline)
        const text = window.prompt(`为第 ${line} 行添加审阅批注：`, '建议把默认上限 3 抽成常量 DefaultMaxRetries')
        if (!text) return
        await apiPost(`/desk/sessions/${encodeURIComponent(s.id)}/diff-comment`, { line, text })
        await refresh()
      }
    })
    $('stage-body').querySelectorAll('[data-send-comment]').forEach((b) => {
      b.onclick = async () => {
        rui.sessionTab = 'chat'
        await sendTurn(`按第 ${b.dataset.cline} 行审阅意见修改：${b.dataset.sendComment}`)
      }
    })

    const runInlinePty = async (cmd) => {
      if (!cmd) return
      const r = await apiPost('/desk/pty/exec', { sessionId: s.id, runtimeId: s.runtimeId, cmd })
      if (r.clearedOtp) showMicroToast('OTP 验证通过，已交还控制权给 Agent')
      await refresh()
    }
    $('stage-body').querySelectorAll('[data-ipty]').forEach((b) => { b.onclick = () => runInlinePty(b.dataset.ipty) })
    $('inline-pty-form')?.addEventListener('submit', (e) => {
      e.preventDefault()
      const inp = $('inline-pty-input')
      const cmd = inp?.value.trim()
      if (inp) inp.value = ''
      void runInlinePty(cmd)
    })
    const ilog = $('inline-pty-log')
    if (ilog) ilog.scrollTop = ilog.scrollHeight
  }

  function renderAgentLibraryStage() {
    const st = getRtState()
    const cfg = st.specs.filter((s) => s.kind === 'configured')
    const eph = st.specs.filter((s) => s.kind === 'ephemeral')
    const ext = st.specs.filter((s) => s.kind === 'external_service')

    $('stage-header').innerHTML = `
      <div class="row" style="gap:10px">
        <span class="icon-circle-purple">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5Z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
        </span>
        <div>
          <h1 class="stage-title">Agent 库（AgentSpec 统一注册表）</h1>
          <div class="text-xs muted">角色蓝图与底层 CLI 槽解耦 · Manus / Hermes 已迁入此处 · 纯 SOP 降级为 SKILL.md</div>
        </div>
      </div>
      <div class="row" style="gap:8px">
        <button id="btn-new-spec" class="btn-ink-sm">+ 新建 AgentSpec</button>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `

    const list = rui.specFilter === 'configured' ? cfg : rui.specFilter === 'ephemeral' ? eph : ext
    $('stage-body').innerHTML = `
      <div class="rt-stage-scroll" style="height:100%">
        <div class="rt-stage-inner">
          <div class="between row-wrap">
            <div class="pill-switch">
              <button data-sf="configured" class="${rui.specFilter === 'configured' ? 'active' : ''}">静态配置 (${cfg.length})</button>
              <button data-sf="ephemeral" class="${rui.specFilter === 'ephemeral' ? 'active' : ''}">临时派生 (${eph.length})</button>
              <button data-sf="external_service" class="${rui.specFilter === 'external_service' ? 'active' : ''}">外部存量 · V2 预留 (${ext.length})</button>
              <button data-sf="skills" class="${rui.specFilter === 'skills' ? 'active' : ''}">SKILL.md (${st.skills.length})</button>
            </div>
            <span class="text-xs muted">V1 单一 Personal Agent；多常驻主管与独立 MEMORY.md 延后至 V2</span>
          </div>

          ${rui.specFilter === 'skills' ? `
            <div class="stack-sm">
              ${st.skills.map((sk) => `
                <div class="panel-card">
                  <div class="between">
                    <span class="bold mono">${esc(sk.name)}</span>
                    <span class="mono text-xs muted">${esc(sk.path)}</span>
                  </div>
                  <div class="text-xs muted">${esc(sk.summary)}</div>
                </div>
              `).join('')}
            </div>
          ` : list.length ? `
            <div class="stack-sm">
              ${list.map((sp) => `
                <div class="panel-card">
                  <div class="between row-wrap">
                    <div class="row" style="gap:9px">
                      ${sp.iconAsset ? avatarHtml({ img: sp.iconAsset, label: sp.name }, 32) : `<span class="avatar-mono" style="width:32px;height:32px;background:#fdece8;color:#e04f33;font-size:12px;">${esc(sp.name.slice(0, 2).toUpperCase())}</span>`}
                      <div>
                        <div class="row" style="gap:6px">
                          <span class="bold">${esc(sp.name)}</span>
                          <span class="badge ${sp.kind === 'configured' ? 'badge-purple' : sp.kind === 'ephemeral' ? 'badge-warn' : 'badge-neutral'} mono">${esc(sp.kind)}</span>
                          ${sp.sandbox ? `<span class="badge badge-neutral mono">${esc(sp.sandbox)}</span>` : ''}
                          ${sp.protocol ? `<span class="badge badge-neutral mono">${esc(sp.protocol.toUpperCase())}</span>` : ''}
                        </div>
                        <div class="text-xs muted" style="margin-top:2px">${esc(sp.summary)}</div>
                      </div>
                    </div>
                    <div>
                      ${sp.kind === 'ephemeral' && !sp.promotedToSpecId ? `<button data-lib-promote="${esc(sp.id)}" class="btn-agent">保存为常用 Agent</button>` : ''}
                      ${sp.kind === 'configured' && sp.defaultRuntime ? `<button data-lib-use="${esc(sp.defaultRuntime)}" data-lib-spec="${esc(sp.id)}" class="btn-pill">用此蓝图起草 →</button>` : ''}
                      ${sp.kind === 'external_service' ? '<span class="badge badge-neutral">联合类型已预留</span>' : ''}
                    </div>
                  </div>
                  ${sp.instructions ? `<div class="text-xs muted leading" style="background:var(--pc-neutral-bubble);padding:8px 10px;border-radius:10px">${esc(sp.instructions)}</div>` : ''}
                  <div class="between text-xs mono muted">
                    <span>${esc(sp.sourcePath || sp.endpoint || `parent: ${sp.parentSessionId}`)}</span>
                    ${sp.defaultRuntime ? `<span>default: ${esc(sp.defaultRuntime)}</span>` : ''}
                  </div>
                </div>
              `).join('')}
            </div>
          ` : '<div class="empty-box">暂无临时派生子 Agent。进入任意 Session 点击「+ 实时生成子 Agent (define_agent)」即可体验动态创建与一键固化。</div>'}
        </div>
      </div>
    `

    $('stage-body').querySelectorAll('[data-sf]').forEach((b) => {
      b.onclick = () => { rui.specFilter = b.dataset.sf; renderAgentLibraryStage() }
    })
    $('stage-body').querySelectorAll('[data-lib-promote]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/specs/promote', { specId: b.dataset.libPromote })
        rui.specFilter = 'configured'
        showMicroToast('已固化为 .superagent/agents/*.md')
        await refresh()
      }
    })
    $('stage-body').querySelectorAll('[data-lib-use]').forEach((b) => {
      b.onclick = () => {
        const rtId = b.dataset.libUse
        const rt = st.runtimes.find((r) => r.id === rtId)
        rui.draftByRuntime[rtId] = { cwd: rt?.recentCwds[0] || '~/workspace', specId: b.dataset.libSpec, sandbox: 'read_only', worktreeBranch: '', prompt: '', active: true }
        openRuntimePanel(rtId, { focusCwd: true })
      }
    })
    $('btn-new-spec')?.addEventListener('click', () => {
      openInfoModal('新建 AgentSpec（.md 声明式配置）', `
        <div class="stack-sm text-xs">
          <label class="stack-sm" style="gap:4px"><span class="bold">名称</span><input id="ns-name" class="inline-input" placeholder="如 sql-migration-auditor" /></label>
          <label class="stack-sm" style="gap:4px"><span class="bold">简介</span><input id="ns-sum" class="inline-input" placeholder="一句话说明职责" /></label>
          <label class="stack-sm" style="gap:4px"><span class="bold">指令提示词</span><textarea id="ns-inst" rows="3" class="composer-textarea" placeholder="仅只读审查 schema 变更与锁表风险…"></textarea></label>
          <div class="row-wrap">
            <select id="ns-scope" class="mini-select"><option value="repo">仓库 .superagent/agents/</option><option value="user">个人 ~/.superagent/agents/</option></select>
            <select id="ns-rt" class="mini-select">${st.runtimes.map((r) => `<option value="${esc(r.id)}">${esc(r.id)}</option>`).join('')}</select>
            <select id="ns-sb" class="mini-select"><option value="read_only">read_only</option><option value="workspace_write">workspace_write</option></select>
          </div>
          <div class="modal-foot"><button id="ns-save" class="btn-ink">保存蓝图</button></div>
        </div>
      `)
      $('ns-save')?.addEventListener('click', async () => {
        const name = $('ns-name')?.value.trim()
        const instructions = $('ns-inst')?.value.trim()
        if (!name || !instructions) { showMicroToast('名称与指令不能为空'); return }
        await apiPost('/desk/specs', {
          name, summary: $('ns-sum')?.value, instructions,
          scope: $('ns-scope')?.value, defaultRuntime: $('ns-rt')?.value, sandbox: $('ns-sb')?.value,
        })
        $('modal-info').classList.add('hidden')
        rui.specFilter = 'configured'
        showMicroToast(`已创建 ${name}.md`)
        await refresh()
      })
    })
  }

  function openPtyForRuntime(rt) {
    const host = getRtState().hosts.find((h) => h.id === rt.hostId)
    const isLogin = rt.auth === 'login_required'
    rui.ptyTarget = {
      kind: 'runtime',
      runtimeId: rt.id,
      title: isLogin ? `PTY 登录 · ${rt.name} (${host?.shortLabel})` : `终端 PTY · ${rt.name} (${host?.shortLabel})`,
      sub: `${host?.address || rt.hostId} · ${rt.binaryPath}`,
      banner: isLogin ? '远端 SSO 令牌已过期：输入 sso-login（或点下方快捷按钮）即可刷新令牌并自动恢复为 ACP 就绪态。' : '',
      lines: [
        { kind: 'sys', text: `[herdr-core] attached to ${rt.id} (${host?.daemon})` },
        isLogin
          ? { kind: 'warn', text: 'Error 401: SSO session expired. Run `sso-login` to authenticate Claude Code.' }
          : { kind: 'ok', text: `ready · ${rt.name} v${rt.version} (${rt.channel})` },
      ],
    }
    renderPtyDrawer()
  }

  function openPtyForSession(s) {
    rui.ptyTarget = {
      kind: 'session',
      sessionId: s.id,
      runtimeId: s.runtimeId,
      title: `接管终端 >_ · ${s.title}`,
      sub: `${s.runtimeId} · ${s.worktree?.path || s.cwd} · ${s.nativeSessionId}`,
      banner: s.ptyNeedsOtp ? '检测到交互式 OTP 提示：输入 123456 或 sso-login 后点「交还给 Agent」，零重启续跑。' : '',
      lines: s.ptyLog,
    }
    renderPtyDrawer()
  }

  function renderPtyDrawer() {
    const d = $('pty-drawer')
    const t = rui.ptyTarget
    if (!d || !t) return
    $('pty-title').textContent = t.title
    $('pty-sub').textContent = t.sub
    const ban = $('pty-banner')
    ban.textContent = t.banner || ''
    ban.classList.toggle('hidden', !t.banner)
    const lines = t.kind === 'session'
      ? (getRtState().sessions.find((x) => x.id === t.sessionId)?.ptyLog || t.lines)
      : t.lines
    const out = $('pty-output')
    out.innerHTML = lines.map((l) => `<div class="pty-ln ${l.kind}">${esc(l.text)}</div>`).join('')
    d.classList.remove('hidden')
    out.scrollTop = out.scrollHeight
    setTimeout(() => $('pty-input')?.focus(), 40)
  }

  async function execDrawerPty(cmd) {
    const t = rui.ptyTarget
    if (!t || !cmd) return
    const r = await apiPost('/desk/pty/exec', { sessionId: t.sessionId, runtimeId: t.runtimeId, cmd })
    if (t.kind === 'runtime') {
      if (cmd === 'clear') t.lines = [{ kind: 'sys', text: '[screen cleared]' }]
      else t.lines.push(...r.lines)
    }
    if (r.unlockedRuntime) {
      t.banner = '✓ 认证已恢复！该 CLI 槽已切换为绿色 ACP 就绪态，现在可以关闭抽屉或点「交还给 Agent」。'
      showMicroToast(`${t.runtimeId} 登录成功，已恢复 ACP 就绪态`)
    }
    if (r.clearedOtp) {
      t.banner = '✓ OTP 已通过，Agent 可从断点继续执行。'
      showMicroToast('OTP 验证通过，零重启续跑')
    }
    await refresh()
    renderPtyDrawer()
  }

  function openDispatchModal(epId, rt) {
    const ep = ui.data.episodes.find((e) => e.id === epId)
    if (!ep) return
    const st = getRtState()
    const specs = st.specs.filter((s) => s.kind === 'configured')
    $('dispatch-title').textContent = `派发至 ${rt.name} (${rt.hostId})`
    $('dispatch-body').innerHTML = `
      <div class="row-wrap text-xs" style="gap:6px">
        <span class="muted">预填 Episode：</span>
        <span class="badge badge-purple bold">${esc(ep.title)}</span>
        <span class="muted">${esc(isEn() ? '(Linked directly to this task)' : '（创建后直接关联此事项）')}</span>
      </div>
      <div class="row-wrap text-xs" style="gap:6px;margin-top:2px">
        <span class="muted">权限约束强度：</span>
        ${rt.capabilities.map((c) => `${enforcementPillHtml(c.enforcement, esc)}<span class="muted">${esc(c.label)}</span>`).join('')}
      </div>
      <label class="stack-sm text-xs" style="gap:4px">
        <span class="bold">工作目录 cwd</span>
        <input id="dp-cwd" class="inline-input mono" value="${esc(rt.recentCwds[0] || '~/workspace')}" />
      </label>
      <div class="row-wrap text-xs">
        <label class="draft-field"><span>蓝图 Spec</span>
          <select id="dp-spec">${specs.map((sp) => `<option value="${esc(sp.id)}">${esc(sp.name)}</option>`).join('')}</select>
        </label>
        <label class="draft-field"><span>沙箱</span>
          <select id="dp-sb"><option value="read_only">read_only</option><option value="workspace_write">workspace_write</option></select>
        </label>
        <label class="draft-field"><span>worktree</span>
          <input id="dp-wt" class="mono" style="width:130px" value="wt/${esc(ep.id.slice(0, 10))}" />
        </label>
      </div>
      <label class="stack-sm text-xs" style="gap:4px">
        <span class="bold">首条 Prompt</span>
        <textarea id="dp-prompt" rows="2" class="composer-textarea">围绕「${esc(ep.title)}」做只读核查并运行相关单测（触发审批示例），产出带哈希摘要回填草稿。</textarea>
      </label>
      <div class="modal-foot">
        <button id="dp-cancel" class="btn-pill">取消</button>
        <button id="dp-go" class="btn-ink">确认派发（创建 Session + Turn #1）</button>
      </div>
    `
    $('modal-dispatch').classList.remove('hidden')
    $('dp-cancel').onclick = () => $('modal-dispatch').classList.add('hidden')
    $('dp-go').onclick = async () => {
      const r = await apiPost('/desk/sessions', {
        runtimeId: rt.id,
        episodeId: ep.id,
        cwd: $('dp-cwd').value.trim(),
        specId: $('dp-spec').value,
        sandbox: $('dp-sb').value,
        worktreeBranch: $('dp-wt').value.trim(),
        prompt: $('dp-prompt').value.trim(),
        origin: 'router',
        triggerApproval: true,
      })
      $('modal-dispatch').classList.add('hidden')
      showMicroToast(`已派发到 ${rt.id}，5s 后可关注审批`)
      openSessionStage(r.session.id)
      await refresh()
      setTimeout(() => refresh(), 1100)
    }
  }

  function openAddCliModal() {
    const st = getRtState()
    const hiddenRts = st.runtimes.filter((r) => r.hidden)
    const hasSh01 = st.hosts.some((h) => h.id === 'sh01')
    $('add-cli-body').innerHTML = `
      <div class="text-xs muted leading">左轨每个方槽严格对应一个 <code>Runtime = Host × CLI</code> 实体。本机实测已装 <code>claude 2.1.335</code>、<code>codex 0.172.0</code> 与 <code>opencode</code>。</div>
      <div class="row-wrap" style="gap:6px">
        <button id="ac-add-host" class="btn-purple" ${hasSh01 ? 'disabled' : ''}>${hasSh01 ? '已接入第 3 台主机 sh01（左轨已启手风琴）' : '+ 模拟接入第 3 台主机 devbox-sh-01（测手风琴折叠）'}</button>
        <button id="ac-scan" class="btn-pill">模拟扫到新 CLI（+ 槽闪紫点）</button>
      </div>
      ${hiddenRts.length ? `
        <div class="panel-neutral stack-sm text-xs">
          <div class="bold">已隐藏的 CLI 槽（点击恢复）</div>
          <div class="row-wrap">${hiddenRts.map((r) => `<button data-unhide="${esc(r.id)}" class="btn-chip">恢复 ${esc(r.id)}</button>`).join('')}</div>
        </div>
      ` : ''}
      <div class="panel-card stack-sm text-xs">
        <div class="bold">接入自定义 ACP / PTY CLI</div>
        <div class="row-wrap">
          <select id="ac-host" class="mini-select">${st.hosts.map((h) => `<option value="${esc(h.id)}">${esc(h.label)}</option>`).join('')}</select>
          <input id="ac-cli" class="inline-input mono" style="max-width:130px" placeholder="cli 名如 gemini" value="gemini" />
          <input id="ac-name" class="inline-input" style="max-width:140px" placeholder="显示名" value="Gemini CLI" />
          <select id="ac-chan" class="mini-select"><option value="acp">ACP</option><option value="pty">PTY</option></select>
        </div>
        <div class="text-xs muted">提示：给同一主机连续加到 6 个 CLI，可实时体验「前 4 个 + <code>+N</code> 三列浮层」。</div>
        <div class="modal-foot"><button id="ac-submit" class="btn-ink-sm">添加到左轨</button></div>
      </div>
    `
    $('modal-add-cli').classList.remove('hidden')
    $('ac-add-host')?.addEventListener('click', async () => {
      await apiPost('/desk/runtimes', { action: 'add_demo_host' })
      $('modal-add-cli').classList.add('hidden')
      showMicroToast('已接入 devbox-sh-01，左轨自动切为手风琴折叠模式')
      await refresh()
    })
    $('ac-scan')?.addEventListener('click', async () => {
      await apiPost('/desk/runtimes', { action: 'scan_demo' })
      $('modal-add-cli').classList.add('hidden')
      showMicroToast('左下角 + 槽已亮起新 CLI 紫点')
      await refresh()
    })
    $('add-cli-body').querySelectorAll('[data-unhide]').forEach((b) => {
      b.onclick = async () => {
        await apiPost(`/desk/runtimes/${encodeURIComponent(b.dataset.unhide)}/toggle`, { hidden: false })
        await refresh()
        openAddCliModal()
      }
    })
    $('ac-submit')?.addEventListener('click', async () => {
      await apiPost('/desk/runtimes', {
        hostId: $('ac-host').value,
        cli: $('ac-cli').value.trim(),
        name: $('ac-name').value.trim(),
        channel: $('ac-chan').value,
      })
      $('modal-add-cli').classList.add('hidden')
      showMicroToast('已接入自定义 CLI 槽')
      await refresh()
    })
  }

  function showOwnerMenu(anchor) {
    const menu = $('owner-pop-menu')
    if (!menu) return
    const wasOpen = !menu.classList.contains('hidden')
    hidePopovers()
    if (wasOpen) return
    const walCount = ui.data?.meta?.walCount ?? 0
    menu.innerHTML = `
      <div class="fmenu-head">我 · 本机唯一身份入口</div>
      <button data-om="lib">Agent 库（AgentSpec 与 SKILL.md）</button>
      <button data-om="wal">本地演示 WAL 记录（${walCount}）</button>
      <button data-om="add">接入 CLI 与开发机…</button>
      <button data-om="dock">${rui.dockCollapsed ? '展开左轨 Runtime Dock (⌘⇧B)' : '折叠左轨为 4px 边条 (⌘⇧B)'}</button>
      <button data-om="hide">${rui.strictHideOnResign ? '✓ 失焦时自动隐藏（点击改回保持可见）' : '失焦默认保持可见（点击启用严格隐藏）'}</button>
      <div class="fmenu-sep"></div>
      <button data-om="reset" class="danger-item">重置本地演示叠加态</button>
    `
    const rect = anchor.getBoundingClientRect()
    menu.classList.remove('hidden')
    menu.style.left = `${rect.right + 10}px`
    menu.style.top = `${Math.max(12, rect.bottom - menu.offsetHeight)}px`
    menu.querySelectorAll('[data-om]').forEach((b) => {
      b.onclick = async () => {
        menu.classList.add('hidden')
        const a = b.dataset.om
        if (a === 'lib') { ui.route = 'library'; renderAll() }
        else if (a === 'wal') {
          const list = ui.data?.walReceipts || []
          openInfoModal(`本地演示 WAL 外发记录（${list.length}）`, list.length
            ? list.map((w) => `<div class="panel-neutral text-xs"><div class="between"><span class="bold">${esc(w.targetLabel)}</span><span class="mono muted">${fmtTime(w.recordedAt)}</span></div><div>${esc(w.text)}</div><div class="mono muted">key: ${esc(w.idempotencyKey)} · 未真发飞书</div></div>`).join('')
            : '<div class="empty-box">暂无已批准的外发草稿。</div>')
        } else if (a === 'add') openAddCliModal()
        else if (a === 'dock') toggleDockCollapse()
        else if (a === 'hide') {
          rui.strictHideOnResign = !rui.strictHideOnResign
          showMicroToast(rui.strictHideOnResign ? '已开启严格失焦隐藏（演示）' : '已恢复默认失焦可见')
        } else if (a === 'reset') {
          await apiPost('/desk/reset')
          ui.pins = {}
          rui.draftByRuntime = {}
          rui.initializedSeen = false
          ui.route = 'desk'
          await refresh()
          showMicroToast('已重置全部演示叠加态（不删 Core 真实数据）')
        }
      }
    })
  }

  function renderEpisodeSessionsHtml(ep) {
    const st = getRtState()
    const linked = st.sessions.filter((s) => s.episodeId === ep.id)
    const onlineRts = st.runtimes.filter((r) => r.auth === 'ok' && !r.hidden).slice(0, 3)
    return `
      <div class="ep-sess-box">
        <div class="between text-xs" style="margin-bottom:6px">
          <span class="bold" style="color:var(--pc-ink)">关联 Session（1:N · 共 ${linked.length} 个）</span>
          <span class="muted">也可直接把左侧队列卡拖到最左 CLI 槽派发</span>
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
                <span class="mono muted" style="font-size:11px">${esc(s.runtimeId)} · ${s.turns.length} Turn</span>
                ${s.link === 'detached' ? '<span class="tag-det">detached</span>' : ''}
                ${hasStale ? '<span class="tag-stale">Turn stale</span>' : ''}
              </div>
              <button data-ep-open-sess="${esc(s.id)}" class="btn-link">${s.status === 'blocked' ? '去审批 →' : '打开舞台 →'}</button>
            </div>
          `
        }).join('') : `
          <div class="row-wrap" style="gap:6px">
            ${onlineRts.map((r) => `<button data-ep-quick-rt="${esc(r.id)}" class="btn-chip">${cliIconHtml(r.preset, r.name, 14)}<span>派给 ${esc(r.name)} (${esc(r.hostId)})</span></button>`).join('')}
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
        if (rt) openDispatchModal(ep.id, rt)
      }
    })
  }

  function bindQueueDragEvents(root) {
    if (!root) return
    root.querySelectorAll('.q-card[data-ep]').forEach((card) => {
      card.setAttribute('draggable', 'true')
      card.addEventListener('dragstart', (e) => {
        rui.draggingEpisodeId = card.dataset.ep
        rui.draggingSlot = null
        e.dataTransfer.effectAllowed = 'copy'
        e.dataTransfer.setData('application/x-supamec-episode', card.dataset.ep)
        card.classList.add('q-dragging')
        document.querySelectorAll('.dock-slot[data-rt]').forEach((slot) => {
          if (slot.classList.contains('state-offline') || slot.classList.contains('state-needs_auth')) {
            slot.classList.add('drag-dim')
          }
        })
      })
      card.addEventListener('dragend', () => {
        rui.draggingEpisodeId = null
        card.classList.remove('q-dragging')
        document.querySelectorAll('.dock-slot').forEach((slot) => slot.classList.remove('drag-dim', 'drop-target'))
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
    rui.initializedSeen = false
  }

  function focusSlotByNumber(n) {
    const btn = document.querySelector(`.dock-slot[data-shortcut="${n}"]`)
    if (btn) btn.click()
  }

  // Bind persistent shell controls once
  $('btn-owner-menu')?.addEventListener('click', (e) => { e.stopPropagation(); showOwnerMenu(e.currentTarget) })
  $('btn-menubar-sim')?.addEventListener('click', (e) => { e.stopPropagation(); toggleMenuBarPop(e.currentTarget) })
  $('dock-edge-strip')?.addEventListener('click', toggleDockCollapse)
  $('dispatch-close')?.addEventListener('click', () => $('modal-dispatch').classList.add('hidden'))
  $('modal-dispatch')?.addEventListener('click', (e) => { if (e.target === $('modal-dispatch')) $('modal-dispatch').classList.add('hidden') })
  $('add-cli-close')?.addEventListener('click', () => $('modal-add-cli').classList.add('hidden'))
  $('modal-add-cli')?.addEventListener('click', (e) => { if (e.target === $('modal-add-cli')) $('modal-add-cli').classList.add('hidden') })
  $('pty-close')?.addEventListener('click', () => $('pty-drawer').classList.add('hidden'))
  $('pty-handback')?.addEventListener('click', () => {
    $('pty-drawer').classList.add('hidden')
    showMicroToast('已交还控制权给 Agent，后台进程保持存活')
  })
  $('pty-form')?.addEventListener('submit', (e) => {
    e.preventDefault()
    const inp = $('pty-input')
    const cmd = inp?.value.trim()
    if (inp) inp.value = ''
    void execDrawerPty(cmd)
  })
  document.querySelectorAll('[data-pty-cmd]').forEach((b) => {
    b.addEventListener('click', () => execDrawerPty(b.dataset.ptyCmd))
  })
  document.addEventListener('click', hidePopovers)

  return {
    renderDock,
    renderSessionRowHtml,
    renderSidebarSessionsHtml,
    renderRuntimeStage,
    renderSessionStage,
    renderAgentLibraryStage,
    renderEpisodeSessionsHtml,
    bindEpisodeSessionsEvents,
    bindQueueDragEvents,
    openRuntimePanel,
    openSessionStage,
    openAddCliModal,
    toggleDockCollapse,
    setDockCollapsed,
    setStrictHide,
    stopSpriteAnim,
    resetClientDrafts,
    focusSlotByNumber,
    closeModals() {
      hidePopovers()
      $('pty-drawer')?.classList.add('hidden')
      $('modal-dispatch')?.classList.add('hidden')
      $('modal-add-cli')?.classList.add('hidden')
      $('dock-telemetry')?.classList.add('hidden')
    },
    renderPtyIfOpen() {
      if (!$('pty-drawer')?.classList.contains('hidden')) renderPtyDrawer()
    },
  }
}
