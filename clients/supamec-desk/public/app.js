import { createRuntimeController } from './runtime-ui.js'
import { createMeController, renderAssistantAvatarHtml, renderOwnerAvatarHtml } from './me-ui.js'
import { createThemeEngine, compileThemeVars, isThemeDark, isThemeHighContrast } from './theme-engine.js'
import { t, tx, isEn, toggleLanguage, onLanguageChange } from './i18n.js'

const themeEngine = createThemeEngine()

const AGENTS = {
  codex: { id: 'codex', name: 'Codex', role: '代码与 MR 评审（模拟只读）', img: 'codex' },
  claude: { id: 'claude', name: 'Claude', role: '会话核对与起草（模拟只读）', img: 'claude' },
  manus: { id: 'manus', name: 'Manus', role: '跨系统前置整理（模拟只读）', img: 'manus' },
}

const ui = {
  data: null,
  identity: 'me',
  route: 'chief',         // 'chief' (#1 Personal Agent Home) | 'desk' (#2 Ledger & Canvas) | 'room:<id>' | 'agent:<id>'
  renamingAssistant: false, // false | 'sidebar' | 'header'
  expandedFoldEpId: null,
  brainDrawerOpen: false,
  brainDrawerTab: 'memory',
  deskSub: 'queue',       // 'queue' | 'canvas'
  selectedId: null,
  mobileDetail: false,
  queueMode: 'leverage',  // 'leverage' | 'quick' | 'deadline'
  shieldOpen: false,
  ruleTipDismissed: false,
  activeCite: null,
  snoozeOpen: false,
  axis: 'project',        // 'project' | 'person' | 'stage'
  zoom: 1,
  pins: {},
  connectMode: false,
  connectFrom: null,
  privacy: false,
  chiefUnread: true,
  selectedIssue: null,
  roomMessages: {},       // roomId -> items[]
  roomLoading: {},
  roomDrafts: loadDrafts(),
  sseLive: false,
  pollTimer: null,
  ruleState: null,        // { originId, proposal, selectedIndices, dryRun, ackIds, busy, error }
  mergePair: null,
  undoTimer: null,
  undoAction: null,
}

const $ = (id) => document.getElementById(id)

function loadDrafts() {
  try {
    return JSON.parse(localStorage.getItem('supamec.desk.drafts.v1') || '{}')
  } catch {
    return {}
  }
}
function saveDraft(roomId, text) {
  ui.roomDrafts[roomId] = text
  try {
    localStorage.setItem('supamec.desk.drafts.v1', JSON.stringify(ui.roomDrafts))
  } catch { /* ignore storage quota */ }
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function uuid() {
  if (crypto?.randomUUID) return crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

function fmtTime(ms) {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function tomorrowMorningIso() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(9, 30, 0, 0)
  const tz = -d.getTimezoneOffset()
  const sign = tz >= 0 ? '+' : '-'
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:30:00${sign}${pad(tz / 60)}:${pad(tz % 60)}`
}

async function apiGet(path) {
  const r = await fetch(path, { cache: 'no-store' })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

async function apiPost(path, body = {}) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`)
  return data
}

function setBannerError(msg) {
  const el = $('error-banner')
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; return }
  el.textContent = msg
  el.classList.remove('hidden')
}

function ownerAv(size = 36) {
  return renderOwnerAvatarHtml(ui.data?.me?.profile, size, esc)
}
function assistantAv(size = 36) {
  return renderAssistantAvatarHtml(ui.data?.me?.profile, size, esc)
}
function ownerDisplayName() {
  return tx(ui.data?.me?.profile?.name || t('me_short'))
}
function assistantDisplayName() {
  return ui.data?.me?.profile?.assistantName || 'Mec'
}

function avatarHtml(opts, size = 40) {
  if (opts?.img) {
    return `<img src="/assets/${esc(opts.img)}.png" alt="${esc(opts.label || '')}" class="avatar-img" style="width:${size}px;height:${size}px;" />`
  }
  const bg = opts?.color || '#17634e'
  const ch = (opts?.monogram || opts?.label || '我').slice(0, 1)
  return `<span class="avatar-mono" style="width:${size}px;height:${size}px;background:${esc(bg)};font-size:${Math.max(12, Math.round(size * 0.42))}px;">${esc(ch)}</span>`
}

function showUndo(text, onCommit, onCancel, seconds = 5) {
  clearUndo(false)
  $('undo-text').textContent = `${text}（${seconds}s）`
  $('undo-bar').style.width = '100%'
  $('undo-toast').classList.remove('hidden')
  const start = Date.now()
  const total = seconds * 1000
  ui.undoAction = { onCommit, onCancel }
  ui.undoTimer = setInterval(() => {
    const left = Math.max(0, total - (Date.now() - start))
    $('undo-bar').style.width = `${(left / total) * 100}%`
    $('undo-text').textContent = `${text}（${Math.ceil(left / 1000)}s）`
    if (left <= 0) {
      clearInterval(ui.undoTimer); ui.undoTimer = null
      $('undo-toast').classList.add('hidden')
      const fn = ui.undoAction?.onCommit; ui.undoAction = null
      if (fn) void fn()
    }
  }, 100)
}

function clearUndo(runCancel = true) {
  if (ui.undoTimer) { clearInterval(ui.undoTimer); ui.undoTimer = null }
  $('undo-toast').classList.add('hidden')
  if (runCancel && ui.undoAction?.onCancel) void ui.undoAction.onCancel()
  ui.undoAction = null
}

async function refresh() {
  try {
    const nextData = await apiGet('/desk/bootstrap')
    if (ui.buildId && nextData.uiBuildId && ui.buildId !== nextData.uiBuildId) {
      window.location.reload()
      return
    }
    ui.buildId = nextData.uiBuildId
    ui.data = nextData
    setBannerError('')
    const hasRunning =
      ui.data.episodes.some((e) => e.job?.status === 'running') ||
      (ui.data.runtime?.sessions || []).some((s) => s.status === 'working')
    if (hasRunning && !ui.pollTimer) {
      ui.pollTimer = setInterval(() => {
        const activeTag = document.activeElement?.tagName
        if (ui.renamingAssistant || activeTag === 'INPUT' || activeTag === 'TEXTAREA') return
        void refresh()
      }, 900)
    } else if (!hasRunning && ui.pollTimer) {
      clearInterval(ui.pollTimer); ui.pollTimer = null
    }
    if (!ui.selectedIssue && ui.data.editions.length) ui.selectedIssue = ui.data.editions[0].id
    renderAll()
  } catch (err) {
    setBannerError(`无法连接本机 Core：${err.message}`)
  }
}

let activeEventSource = null
function connectSse() {
  if (activeEventSource) {
    try { activeEventSource.close() } catch {}
    activeEventSource = null
  }
  const es = new EventSource('/core/events')
  activeEventSource = es
  const mark = (ok) => {
    ui.sseLive = ok
    const dot = $('sse-dot')
    if (dot) {
      dot.classList.toggle('live', ok)
      dot.title = ok ? 'Core SSE 实时流已连接' : 'Core SSE 重连中'
    }
    rtCtrl?.renderDock()
  }
  es.addEventListener('ready', () => { mark(true); void refresh() })
  es.addEventListener('inbox.changed', () => { mark(true); void refresh() })
  es.onopen = () => mark(true)
  es.onerror = () => {
    mark(false)
    if (document.hidden) {
      try { es.close() } catch {}
      if (activeEventSource === es) activeEventSource = null
    }
  }
}
window.addEventListener('pagehide', () => { if (activeEventSource) { try { activeEventSource.close() } catch {}; activeEventSource = null } })
window.addEventListener('beforeunload', () => { if (activeEventSource) { try { activeEventSource.close() } catch {}; activeEventSource = null } })
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !activeEventSource) connectSse()
})

function applyStaticLocaleDom() {
  document.title = t('app_title_desk')
  const bg = $('boot-greeting-text'); if (bg) bg.textContent = t('boot_greeting')
  const fb = $('frozen-banner-text'); if (fb) fb.textContent = t('frozen_banner')
  const uf = $('btn-unfreeze'); if (uf) uf.textContent = t('resume_send')
  const langBtn = $('btn-dock-lang')
  if (langBtn) {
    langBtn.textContent = isEn() ? '中' : 'EN'
    langBtn.title = t('rail_lang_tip')
  }
  const thBtn = $('btn-dock-theme'); if (thBtn) thBtn.title = t('rail_theme_tip')
  const stBtn = $('btn-app-settings'); if (stBtn) stBtn.title = t('rail_settings_tip')
  const dt = $('drawer-title'); if (dt) dt.textContent = t('drawer_context_title')
  const ds = $('drawer-sub'); if (ds) ds.textContent = t('drawer_context_sub')
  const dc = $('drawer-close'); if (dc) dc.textContent = t('btn_close_esc')
  const ub = $('undo-btn'); if (ub) ub.textContent = t('btn_undo')
  const mt = $('merge-modal-title'); if (mt) mt.textContent = t('merge_modal_title')
  const mc = $('merge-cancel'); if (mc) mc.textContent = t('btn_cancel')
  const mf = $('merge-confirm'); if (mf) mf.textContent = t('merge_confirm_btn')
}

function renderAll() {
  applyStaticLocaleDom()
  if (!ui.data) return
  $('frozen-banner').classList.toggle('hidden', !ui.data.meta.frozen)
  rtCtrl.renderDock()
  meCtrl.syncDockMe()
  renderSidebar()
  renderStage()
  rtCtrl.renderPtyIfOpen()
  renderMecBrainDrawer()
  drawLivingMecCanvases()
  themeEngine.syncWordmarkImages(themeEngine.getState().isDark)
}

function renderRail() {
  const items = [
    { id: 'me', label: '我', monogram: '我', color: '#17634e' },
    { id: 'codex', label: 'Codex', img: 'codex' },
    { id: 'claude', label: 'Claude', img: 'claude' },
    { id: 'manus', label: 'Manus', img: 'manus' },
  ]
  $('rail-identities').innerHTML = items.map((it) => {
    const active = ui.identity === it.id
    const running = it.id !== 'me' && ui.data.episodes.some((e) => e.job?.agent === it.id && e.job?.status === 'running')
    return `
      <button data-ident="${it.id}" class="rail-item">
        ${active ? '<span class="rail-active-bar"></span>' : ''}
        <span class="rail-avatar-ring ${active ? 'active' : ''}">
          ${avatarHtml(it, 42)}
          ${running ? '<span class="rail-spin-dot"></span>' : ''}
        </span>
        <span class="rail-label">${esc(it.label)}</span>
      </button>
    `
  }).join('')
  document.querySelectorAll('[data-ident]').forEach((b) => {
    b.onclick = () => {
      ui.identity = b.dataset.ident
      ui.route = ui.identity === 'me' ? 'desk' : `agent:${ui.identity}`
      renderAll()
    }
  })
}

function buildMecPulseLines() {
  const d = ui.data
  if (!d) return [t('boot_greeting')]
  const saved = Math.max(12, (d.meta?.mergedSaved || 1) + 14)
  const working = (d.runtime?.sessions || []).find((s) => s.status === 'working' || s.status === 'blocked')
  const memCnt = d.me?.memorySentences?.length || 6
  return [
    t('pulse_filter', { n: saved }),
    working ? t('pulse_subagent', { title: tx(working.title) }) : t('pulse_sandbox_ready'),
    t('pulse_memory', { n: memCnt }),
  ]
}

let mecPulseIdx = 0
let mecSpriteFrame = 0
let mecSheetImage = null
{
  const img = new Image()
  img.src = '/sprites/supamec-sheet.png'
  img.onload = () => { mecSheetImage = img; drawLivingMecCanvases() }
}
setInterval(() => {
  if (document.hidden || document.body?.classList.contains('reduce-motion')) return
  mecSpriteFrame = (mecSpriteFrame + 1) % 16
  drawLivingMecCanvases()
}, 125)
setInterval(() => {
  if (document.hidden || !ui.data) return
  mecPulseIdx = (mecPulseIdx + 1) % 3
  const el = document.getElementById('mec-hero-ticker')
  if (el) {
    const lines = buildMecPulseLines()
    el.textContent = lines[mecPulseIdx % lines.length]
  }
}, 2800)

function drawLivingMecCanvases() {
  if (!mecSheetImage) return
  const reduced = Boolean(document.body?.classList.contains('reduce-motion')) ||
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const f = reduced ? 0 : mecSpriteFrame % 16
  const fw = mecSheetImage.naturalWidth / 16
  const fh = mecSheetImage.naturalHeight
  document.querySelectorAll('canvas.mec-live-canvas').forEach((cv) => {
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, cv.width, cv.height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(mecSheetImage, f * fw, 0, fw, fh, 0, 0, cv.width, cv.height)
  })
}

function renderLivingAssistantAvatar(size = 44) {
  const p = ui.data?.me?.profile || {}
  const asset = p.assistantAvatarAsset || 'supamec'
  const usesAnimatedChief = p.assistantAvatarKind !== 'data' && (asset === 'supamec' || asset === 'hermes')
  if (usesAnimatedChief) {
    const px = size * 2
    return `<canvas class="mec-live-canvas" width="${px}" height="${px}" style="width:${size}px;height:${size}px;border-radius:999px;background:var(--sm-surface-1);border:1.5px solid var(--pc-ink);position:relative;z-index:2"></canvas>`
  }
  return assistantAv(size)
}

async function commitInlineAssistantRename(rawName) {
  const next = String(rawName || '').trim().slice(0, 28)
  ui.renamingAssistant = false
  if (!next || next === assistantDisplayName()) {
    renderAll()
    return
  }
  await apiPost('/desk/me/identity', { assistantName: next })
  await refresh()
}

function renderMecBrainDrawer() {
  document.getElementById('mec-brain-drawer')?.remove()
  if (!ui.brainDrawerOpen || !ui.data) return
  const me = ui.data.me
  const tab = ui.brainDrawerTab || 'memory'
  const memRows = (me?.memorySentences || []).slice(0, 6)
  const skills = (me?.skills || []).slice(0, 5)
  const conns = (me?.connectors || []).slice(0, 5)

  const drawer = document.createElement('aside')
  drawer.id = 'mec-brain-drawer'
  drawer.className = 'mec-brain-drawer'
  drawer.innerHTML = `
    <div style="padding:14px 16px;background:var(--sm-hud-bg);border-bottom:1px solid var(--pc-line);display:flex;align-items:center;justify-content:space-between;gap:10px">
      <div class="row" style="gap:10px">
        ${assistantAv(34)}
        <div>
          <div style="font-size:14px;font-weight:700">${esc(t('brain_drawer_title', { name: assistantDisplayName() }))}</div>
          <div class="text-xs muted">${esc(t('brain_drawer_sub'))}</div>
        </div>
      </div>
      <button id="mec-brain-close" class="btn-pill">${esc(t('btn_collapse'))}</button>
    </div>
    <div style="padding:9px 16px;border-bottom:1px solid var(--pc-line);display:flex;gap:6px;background:var(--sm-surface-1)">
      <button data-mbtab="memory" class="${tab === 'memory' ? 'btn-ink-sm' : 'btn-pill'}">${esc(t('tab_memory_cnt', { n: me?.memorySentences?.length || 0 }))}</button>
      <button data-mbtab="skills" class="${tab === 'skills' ? 'btn-ink-sm' : 'btn-pill'}">${esc(t('tab_skills_cnt', { n: me?.skills?.length || 0 }))}</button>
      <button data-mbtab="connectors" class="${tab === 'connectors' ? 'btn-ink-sm' : 'btn-pill'}">${esc(t('tab_conns_cnt', { n: me?.connectors?.length || 0 }))}</button>
    </div>
    <div style="flex:1;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:10px">
      ${tab === 'memory' ? `
        <img src="/assets/dream-cycle.gif" alt="" style="width:100%;border-radius:12px;border:1px solid var(--pc-line)" />
        ${memRows.map((m) => `
          <div style="padding:10px 12px;border-radius:12px;background:var(--sm-surface-1);border:1px solid var(--pc-line);font-size:12.5px">
            <div style="font-weight:600">${esc(tx(m.text))}</div>
            <div class="text-xs muted" style="margin-top:3px">${esc(tx(m.source))}</div>
          </div>
        `).join('')}
        <button id="mec-open-full-mem" class="btn-ink" style="margin-top:4px">${esc(t('btn_open_full_md'))}</button>
      ` : tab === 'skills' ? `
        ${skills.map((sk) => `
          <div style="padding:11px 12px;border-radius:12px;background:var(--sm-surface-1);border:1px solid var(--pc-line)">
            <div class="between"><span class="bold text-sm">${esc(tx(sk.name))}</span><span class="badge badge-green">${esc(tx(sk.sourceLabel || '已启用'))}</span></div>
            <div class="text-xs muted" style="margin-top:4px">${esc(tx(sk.desc))}</div>
          </div>
        `).join('')}
        <button id="mec-open-full-skills" class="btn-pill">${esc(t('btn_open_full_skills'))}</button>
      ` : `
        ${conns.map((c) => `
          <div style="padding:11px 12px;border-radius:12px;background:var(--sm-surface-1);border:1px solid var(--pc-line)">
            <div class="between"><span class="bold text-sm">${esc(tx(c.name))}</span><span class="badge badge-purple">${esc(tx(c.level))}</span></div>
            <div class="text-xs muted" style="margin-top:4px">${esc(tx(c.statusText))} · ${esc(tx(c.accountHint))}</div>
          </div>
        `).join('')}
        <button id="mec-open-full-conn" class="btn-pill">${esc(t('btn_open_full_conns'))}</button>
      `}
    </div>
  `
  document.body.appendChild(drawer)
  document.getElementById('mec-brain-close').onclick = () => { ui.brainDrawerOpen = false; renderMecBrainDrawer() }
  drawer.querySelectorAll('[data-mbtab]').forEach((b) => {
    b.onclick = () => { ui.brainDrawerTab = b.dataset.mbtab; renderMecBrainDrawer() }
  })
  document.getElementById('mec-open-full-mem')?.addEventListener('click', () => { ui.brainDrawerOpen = false; renderMecBrainDrawer(); meCtrl.openMeStage('memory') })
  document.getElementById('mec-open-full-skills')?.addEventListener('click', () => { ui.brainDrawerOpen = false; renderMecBrainDrawer(); meCtrl.openMeStage('skills') })
  document.getElementById('mec-open-full-conn')?.addEventListener('click', () => { ui.brainDrawerOpen = false; renderMecBrainDrawer(); meCtrl.openMeStage('connectors') })
}

function renderSidebar() {
  const box = $('sidebar-scroll')
  const rooms = ui.data.chats?.items ?? []
  const pendingCnt = ui.data.episodes.filter((e) => e.status === 'pending').length
  const runningCnt =
    ui.data.episodes.filter((e) => e.job?.status === 'running').length +
    (ui.data.runtime?.sessions || []).filter((s) => s.status === 'working').length
  const blockedCnt = (ui.data.runtime?.sessions || []).filter((s) => s.status === 'blocked' || s.ptyNeedsOtp).length
  const latestEd = ui.data.editions[0]
  const pulseLines = buildMecPulseLines()
  const chiefActive = ui.route === 'chief'

  box.innerHTML = `
    <!-- #1 Primary Core Slot: Living Personal Agent Hero Card (Option C) -->
    <div id="mec-hero-card" class="mec-hero-card ${chiefActive ? 'active' : ''}" role="button" tabindex="0">
      ${chiefActive ? '<span class="side-bar"></span>' : ''}
      <div class="mec-hero-sheen"></div>
      <div class="mec-hero-head">
        <div class="mec-hero-av-wrap" data-mec-customize title="${esc(t('avatar_tip'))}">
          <span class="mec-hero-ring"></span>
          <span class="mec-hero-ring r2"></span>
          ${renderLivingAssistantAvatar(42)}
        </div>
        <div style="min-width:0;flex:1">
          <div class="between" style="gap:4px">
            <div class="row" style="gap:3px;min-width:0">
              ${ui.renamingAssistant === 'sidebar'
                ? `<input id="mec-side-rename-inp" class="mec-inline-rename-input" type="text" value="${esc(assistantDisplayName())}" maxlength="28" />`
                : `<span class="side-title truncate" style="font-size:15px">${esc(assistantDisplayName())}</span>
                   <button type="button" class="mec-rename-btn" data-mec-rename="sidebar" title="${esc(t('rename_tip'))}">✎</button>`
              }
            </div>
            <span class="mec-live-tag">${esc(ui.chiefUnread ? t('live_new_report') : t('live_badge'))}</span>
          </div>
          <div class="side-sub truncate" style="margin-top:2px">
            ${latestEd ? esc(t('mec_sub_ready', { tab: tx(latestEd.tab) })) : esc(t('mec_sub_default'))}
          </div>
        </div>
      </div>

      <div class="mec-hero-pulse-bar">
        <svg width="36" height="14" viewBox="0 0 42 16" aria-hidden="true" style="flex-shrink:0">
          <path class="mec-ecg-svg-path" d="M0 9 L9 9 L13 2 L18 14 L23 5 L27 9 L42 9" />
        </svg>
        <span id="mec-hero-ticker" class="truncate" style="font-size:11px;font-weight:600;color:var(--pc-ink)">${esc(pulseLines[mecPulseIdx % pulseLines.length])}</span>
      </div>

      <div class="mec-hero-shortcuts">
        <button type="button" class="mec-hero-chip" data-mec-brain="memory">${esc(t('mec_chip_memory'))}</button>
        <button type="button" class="mec-hero-chip" data-mec-brain="skills">${esc(t('mec_chip_skills'))}</button>
        <button type="button" class="mec-hero-chip" data-mec-paper>${esc(t('mec_chip_digest'))}</button>
      </div>
    </div>

    <!-- #2 Secondary Slot: 待办 / Tasks (List & Dependency Board) -->
    <button data-route="desk" class="pinned-card mec-desk-secondary-card ${ui.route === 'desk' ? 'active' : ''}">
      ${ui.route === 'desk' ? '<span class="side-bar"></span>' : ''}
      <span class="icon-circle-purple">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 12h6l2 3h2l2-3h6"/></svg>
      </span>
      <div class="side-body">
        <div class="between">
          <span class="side-title">${esc(t('tasks_title'))}</span>
          ${pendingCnt > 0 ? `<span class="count-pill">${pendingCnt}</span>` : `<span class="text-xs bold" style="color:var(--pc-green)">${esc(t('tasks_all_clear'))}</span>`}
        </div>
        <div class="side-sub">${esc(blockedCnt ? t('tasks_sub_blocked', { n: blockedCnt }) : runningCnt ? t('tasks_sub_running', { n: runningCnt }) : t('tasks_sub_default'))}</div>
      </div>
    </button>

    ${rtCtrl.renderSidebarSessionsHtml()}

    <div class="side-section-label">${esc(t('feishu_chats'))}</div>
    ${rooms.map((r) => {
      const key = `room:${r.id}`
      const draft = ui.roomDrafts[r.id]
      const hasPending = ui.data.episodes.some((e) => e.roomId === r.id && e.status === 'pending')
      return `
        <button data-route="${esc(key)}" class="side-row ${ui.route === key ? 'active' : ''}">
          ${ui.route === key ? '<span class="side-bar"></span>' : ''}
          ${avatarHtml(roomAvatar(r), 40)}
          <div class="side-body">
            <div class="between">
              <span class="side-title">${esc(tx(r.name))}</span>
              ${hasPending ? `<span class="dot-purple" title="${esc(t('has_pending_dot'))}"></span>` : ''}
            </div>
            <div class="side-sub">${draft ? `<span style="color:var(--pc-agent)">${esc(t('draft_tag'))}</span> ${esc(draft)}` : esc(r.kind === 'group' ? t('feishu_group_ro') : t('feishu_dm_ro'))}</div>
          </div>
        </button>
      `
    }).join('')}
  `

  const heroCard = document.getElementById('mec-hero-card')
  const activateChiefHome = () => {
    const wasAlreadyChief = ui.route === 'chief'
    ui.route = 'chief'
    ui.chiefUnread = false
    ui.identity = 'me'
    if (ui.brainDrawerOpen) ui.brainDrawerOpen = false
    $('source-drawer')?.classList.add('hidden')
    renderAll()
    requestAnimationFrame(() => {
      const sc = $('chief-scroll')
      if (sc && wasAlreadyChief) sc.scrollTo({ top: 0, behavior: 'smooth' })
      const lead = document.querySelector('.mec-lead-card')
      if (lead && wasAlreadyChief) {
        lead.classList.remove('mec-card-flash')
        void lead.offsetWidth
        lead.classList.add('mec-card-flash')
      }
      $('pa-input')?.focus()
    })
  }
  if (heroCard) {
    heroCard.onclick = (e) => {
      if (e.target.closest('input') || e.target.closest('[data-mec-rename]') || e.target.closest('[data-mec-brain]') || e.target.closest('[data-mec-paper]') || e.target.closest('[data-mec-customize]')) return
      activateChiefHome()
    }
    heroCard.onkeydown = (e) => {
      if (e.target.closest('input')) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        activateChiefHome()
      }
    }
  }
  const brandLogo = document.querySelector('.sidebar-brand .wordmark')
  if (brandLogo) {
    brandLogo.style.cursor = 'pointer'
    brandLogo.title = `回到 ${assistantDisplayName()} 主舞台`
    brandLogo.onclick = () => activateChiefHome()
  }
  box.querySelector('[data-mec-customize]')?.addEventListener('click', (e) => {
    e.stopPropagation()
    meCtrl.openProfileModal('assistant')
  })
  const startSidebarRename = (e) => {
    e.stopPropagation()
    ui.renamingAssistant = 'sidebar'
    renderAll()
    const inp = document.getElementById('mec-side-rename-inp')
    if (inp) { inp.focus(); inp.select() }
  }
  box.querySelector('[data-mec-rename="sidebar"]')?.addEventListener('click', startSidebarRename)
  box.querySelector('#mec-hero-card .side-title')?.addEventListener('dblclick', startSidebarRename)
  const sideInp = document.getElementById('mec-side-rename-inp')
  if (sideInp) {
    let canceled = false
    sideInp.onclick = (e) => e.stopPropagation()
    sideInp.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void commitInlineAssistantRename(sideInp.value) }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); canceled = true; ui.renamingAssistant = false; renderAll() }
    }
    sideInp.onblur = () => { if (!canceled) void commitInlineAssistantRename(sideInp.value) }
  }
  box.querySelectorAll('[data-mec-brain]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      ui.brainDrawerTab = b.dataset.mecBrain
      ui.brainDrawerOpen = true
      renderMecBrainDrawer()
    }
  })
  box.querySelector('[data-mec-paper]')?.addEventListener('click', (e) => {
    e.stopPropagation()
    if (latestEd) openPaper(latestEd.id)
    else { ui.route = 'chief'; renderAll() }
  })

  box.querySelectorAll('[data-route]').forEach((b) => {
    b.onclick = () => {
      const target = b.dataset.route
      if (target === 'library') { meCtrl.openMeStage('skills'); return }
      ui.route = target
      if (ui.route === 'chief') ui.chiefUnread = false
      ui.identity = ui.route.startsWith('agent:') ? ui.route.slice(6) : 'me'
      if (ui.route.startsWith('room:')) void ensureRoomMessages(ui.route.slice(5))
      renderAll()
    }
  })
  drawLivingMecCanvases()
}

function roomAvatar(r) {
  if (r.kind === 'group') return { img: 'group-launch', label: r.name }
  if (r.name === '小林') return { monogram: '林', color: '#8f4736' }
  if (r.name === '小周') return { monogram: '周', color: '#3b5f8a' }
  return { monogram: r.name.slice(0, 1), color: '#e04f33' }
}

function stopBtnHtml() {
  return ui.data.meta.frozen
    ? `<button id="btn-stop" class="btn-danger"><span class="dot-white"></span>${esc(t('btn_stopped'))}</button>`
    : `<button id="btn-stop" class="btn-pill" title="${esc(t('btn_stop_tip'))}"><span class="dot-red"></span>${esc(t('btn_stop'))}</button>`
}

function privacyBtnHtml() {
  return `<button id="btn-privacy" class="btn-icon-circle" title="${esc(t('btn_privacy_tip'))}" aria-label="${esc(t('btn_privacy_tip'))}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>`
}

function bindStageChrome() {
  const stopBtn = $('btn-stop')
  if (stopBtn) {
    stopBtn.onclick = async () => {
      const next = !ui.data.meta.frozen
      if (next) clearUndo(true)
      await apiPost('/desk/outbound/stop', { frozen: next })
      await refresh()
    }
  }
  const privBtn = $('btn-privacy')
  if (privBtn) {
    privBtn.onclick = () => {
      ui.privacy = !ui.privacy
      $('stage-wrap').classList.toggle('privacy-blur', ui.privacy)
      $('privacy-veil').classList.toggle('hidden', !ui.privacy)
    }
  }
}

function renderStage() {
  if (ui.route === 'desk') renderDeskStage()
  else if (ui.route === 'me') meCtrl.renderMeStage()
  else if (ui.route === 'chief') renderChiefStage()
  else if (ui.route === 'library') { meCtrl.openMeStage('skills'); return }
  else if (ui.route.startsWith('runtime:')) rtCtrl.renderRuntimeStage(ui.route.slice(8))
  else if (ui.route.startsWith('session:')) rtCtrl.renderSessionStage(ui.route.slice(8))
  else if (ui.route.startsWith('room:')) renderRoomStage(ui.route.slice(5))
  else if (ui.route.startsWith('agent:')) renderAgentStage(ui.route.slice(6))
  bindStageChrome()
}

/* ==================== DESK STAGE (Queue + Canvas secondary switch) ==================== */
function renderDeskStage() {
  const incomplete = ui.data.meta.verificationIncomplete
  const mergedPart = ui.data.meta.mergedSaved > 0 ? t('tasks_merged_part', { n: ui.data.meta.mergedSaved }) : ''
  $('stage-header').innerHTML = `
    <div>
      <div class="row">
        <h1 class="stage-title">${esc(t('tasks_title'))}</h1>
        <span class="badge ${incomplete ? 'badge-warn' : 'badge-green'}">
          <span class="dot-green" style="${incomplete ? 'background:var(--pc-warn)' : ''}"></span>
          ${esc(incomplete ? t('tasks_sync_partial') : t('tasks_synced_ok'))}
        </span>
      </div>
      <div class="text-xs muted">${esc(t('tasks_header_sub', { raw: ui.data.meta.rawCounts.pending_me, merged: mergedPart, name: assistantDisplayName() }))}</div>
    </div>
    <div class="row-wrap">
      <div class="pill-switch">
        <button data-sub="queue" class="${ui.deskSub === 'queue' ? 'active' : ''}">${esc(t('sub_list'))}</button>
        <button data-sub="canvas" class="${ui.deskSub === 'canvas' ? 'active' : ''}">${esc(t('sub_board'))}</button>
      </div>
      <button id="btn-sim-msg" class="btn-purple" title="${esc(t('btn_sim_incoming_tip'))}">${esc(t('btn_sim_incoming'))}</button>
      <button id="btn-refresh" class="btn-icon-circle" title="Refresh" aria-label="Refresh">↻</button>
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  document.querySelectorAll('[data-sub]').forEach((b) => {
    b.onclick = () => { ui.deskSub = b.dataset.sub; ui.connectMode = false; ui.connectFrom = null; renderStage() }
  })
  $('btn-refresh').onclick = () => void refresh()
  $('btn-sim-msg').onclick = async () => {
    const res = await apiPost('/desk/simulate/incoming')
    ui.selectedId = res.episodeId
    ui.deskSub = 'queue'
    ui.mobileDetail = true
    await refresh()
  }

  if (ui.deskSub === 'queue') renderDeskQueue()
  else renderDeskCanvas()
}

function rankPending(list, mode) {
  const pendingMr = list.find((e) => e.systemOfRecord === 'codebase-mr')
  const scoreLev = (e) => {
    if (e.systemOfRecord === 'codebase-mr') return 1
    if (e.mergedCount > 1) return 2
    if (e.systemOfRecord === 'chat') return 3
    return 4
  }
  const scoreQuick = (e) => {
    if (e.systemOfRecord === 'chat' && e.mergedCount > 1) return 1
    if (e.systemOfRecord === 'chat') return 2
    if (e.systemOfRecord === 'codebase-mr') return 3
    return 4
  }
  return [...list].sort((a, b) => {
    if (Boolean(a.staleReason) !== Boolean(b.staleReason)) return a.staleReason ? -1 : 1
    if (mode === 'deadline') return b.ageHours - a.ageHours
    const aReady = a.job?.status === 'done' ? 0 : 1
    const bReady = b.job?.status === 'done' ? 0 : 1
    if (aReady !== bReady) return aReady - bReady
    if (mode === 'quick') return scoreQuick(a) - scoreQuick(b)
    if (pendingMr && a.id === pendingMr.id) return -1
    return scoreLev(a) - scoreLev(b)
  })
}

function describeIntel(ep, allPending, mode) {
  const en = isEn()
  const mrPending = allPending.find((x) => x.systemOfRecord === 'codebase-mr')
  const aprPending = allPending.find((x) => x.systemOfRecord === 'lark-approval')
  const person = tx(ep.person)
  if (ep.staleReason) {
    return {
      signal: en ? 'Paused · New update' : '新消息已暂停',
      cls: 'badge-warn',
      why: en ? `New update from ${person}; previous draft paused` : `${person}发来新消息，旧草稿已暂停`,
      qLabel: en ? 'Re-run Claude' : '重跑 Claude',
      qAct: 'dispatch',
      qAgent: ep.suggestedAgent || 'claude',
    }
  }
  if (ep.job?.status === 'running') {
    const nm = AGENTS[ep.job.agent].name
    return {
      signal: en ? `${nm} preparing…` : `${nm} 准备中…`,
      cls: 'badge-purple',
      why: en ? 'Running read-only in background' : '后台只读处理，不影响查看其他事项',
      qLabel: en ? 'View run log' : '看执行日志',
      qAct: 'agent',
      qAgent: ep.job.agent,
    }
  }
  if (ep.job?.status === 'done') {
    return {
      signal: en ? 'Draft updated' : '草稿已更新',
      cls: 'badge-green',
      why: en ? 'Draft updated with latest findings; ready to send' : '草稿已填入最新核对结果，确认后即可发送',
      qLabel: ui.data.meta.frozen ? (en ? 'Paused' : '已暂停') : (en ? 'Confirm & Send' : '确认发送'),
      qAct: 'approve',
    }
  }
  if (ep.systemOfRecord === 'codebase-mr') {
    return {
      signal: aprPending ? (en ? 'Unblocks approval' : '关键前置 · 解锁审批') : (en ? 'Needs your review' : '等待你评审'),
      cls: 'badge-purple',
      why: mode === 'quick'
        ? (en ? 'Code review needed · Delegate to Codex first' : '需代码预审 · 建议先让 Codex 检查')
        : (aprPending ? (en ? 'Reviewing this unblocks the dependent Lark approval' : '评审完即可推进关联的飞书审批单') : (en ? 'Awaiting your code review' : '等待你的评审结论')),
      qLabel: en ? 'Pre-review with Codex' : '让 Codex 预审',
      qAct: 'dispatch',
      qAgent: 'codex',
    }
  }
  if (ep.mergedCount > 1) {
    return {
      signal: en ? `Grouped ${ep.mergedCount} → 1` : `已合并 ${ep.mergedCount} → 1 条`,
      cls: 'badge-green',
      why: mode === 'quick'
        ? (en ? `Quick reply · Resolve ${ep.mergedCount} pings in one message` : `快速回复 · 1 条回复同时处理 ${ep.mergedCount} 项`)
        : (en ? `Combined ${ep.mergedCount} messages from ${person} into 1 draft` : `已把 ${person} 的 ${ep.mergedCount} 条消息合并为 1 份草稿`),
      qLabel: en ? 'Verify with Claude' : '让 Claude 核对',
      qAct: 'dispatch',
      qAgent: 'claude',
    }
  }
  if (ep.systemOfRecord === 'lark-approval') {
    return {
      signal: mrPending ? (en ? 'Waiting on MR' : '等待前置 MR') : (en ? 'Manual approval' : '需本人审批'),
      cls: 'badge-neutral',
      why: mrPending
        ? (en ? 'Set a condition to notify once MR lands' : '可设置前置条件，等 MR 完成后再提醒')
        : (en ? 'Never auto-approved; open in Lark to confirm' : '不会代点审批，需前往飞书亲自确认'),
      qLabel: mrPending ? (en ? 'Remind after MR lands' : '等 MR 完成后提醒') : (en ? 'Pre-check with Manus' : '让 Manus 预检'),
      qAct: mrPending ? 'watch-mr' : 'dispatch',
      qAgent: 'manus',
      watchFrom: mrPending?.id,
    }
  }
  return {
    signal: en ? `Waiting ${ep.ageHours}h` : `已等待 ${ep.ageHours}h`,
    cls: 'badge-neutral',
    why: mode === 'quick' ? (en ? 'Single chat request · Ready to reply' : '单条消息请求 · 可直接核对回复') : (en ? `Open request from ${person}` : `来自 ${person} 的待回复消息`),
    qLabel: en ? 'Verify with Claude' : '让 Claude 核对',
    qAct: 'dispatch',
    qAgent: 'claude',
  }
}

function buildStrategy(pending) {
  const en = isEn()
  if (!pending.length) {
    return {
      headline: en ? 'All caught up — 0 open tasks' : '当前待处理事项已全部清空',
      body: en ? 'Monitoring updates quietly; we will only notify you when something needs attention.' : '后台正按约定安静跟进，有新进展或到期前不会打扰你。',
      batch: [],
    }
  }
  const stale = pending.find((e) => e.staleReason)
  const running = pending.filter((e) => e.job?.status === 'running')
  const ready = pending.filter((e) => e.job?.status === 'done')
  const batch = pending.filter((e) => !e.job && (e.suggestedAgent === 'codex' || e.suggestedAgent === 'claude')).slice(0, 3)
  if (stale) {
    const sTitle = tx(stale.title).split('·').pop()?.trim()
    return {
      headline: en ? `Re-run first: ${sTitle}` : `先更新草稿：${sTitle}`,
      body: en ? 'A new message arrived — previous draft was paused and moved to the top.' : '刚收到对方的新消息，已暂停旧草稿并将其排到第一位。',
      batch: [],
    }
  }
  if (running.length) {
    const names = [...new Set(running.map((e) => AGENTS[e.job.agent].name))].join(en ? ', ' : '、')
    const other = pending.find((e) => e.job?.status !== 'running')
    const oTitle = other ? tx(other.title).split('·').pop()?.trim() : ''
    return {
      headline: en ? `${names} working in background` : `${names} 正在后台准备`,
      body: other ? (en ? `Meanwhile, you can review "${oTitle}".` : `等待期间，可以先处理「${oTitle}」。`) : (en ? 'Results will update the reply draft automatically.' : '完成后会自动填入回复草稿。'),
      batch: [],
    }
  }
  if (ready.length === pending.length) {
    return {
      headline: en ? `${ready.length} drafts ready to send` : `${ready.length} 项草稿已准备就绪`,
      body: en ? 'Review sources and confirm sending (demo mode logs locally without external messages).' : '依次核对原文来源即可确认发送（演示环境不实际外发）。',
      batch: [],
    }
  }
  if (ready.length > 0) {
    const rTitle = tx(ready[0].title).split('·').pop()?.trim()
    return {
      headline: en ? `${ready.length} ready — review & send` : `${ready.length} 项已就绪，可优先发送`,
      body: en ? `"${rTitle}" has been verified and is ready for your confirmation.` : `「${rTitle}」已完成核对，可直接确认发送。`,
      batch,
    }
  }
  const top = pending[0]
  const short = tx(top.title).split('·').pop()?.trim() || tx(top.title)
  if (ui.queueMode === 'quick') {
    return {
      headline: en ? `Quickest win: ${short}` : `先清最快的一项：${short}`,
      body: en ? 'Sorted by lowest effort — grouped pings resolve in a single reply.' : '已按处理耗时排序，合并后的消息一次回复即可搞定。',
      batch,
    }
  }
  if (ui.queueMode === 'deadline') {
    return {
      headline: en ? `Longest waiting: ${top.ageHours}h` : `最长已等待 ${top.ageHours} 小时`,
      body: en ? 'Sorted by wait time; switch to Top Impact to unblock prerequisites first.' : '已按等待时长排序；也可切回「重要优先」先处理阻塞项。',
      batch,
    }
  }
  return {
    headline: en ? `Suggested next: ${short}` : `建议先处理 ${short}`,
    body: ui.data.meta.mergedSaved > 0
      ? (en ? `Auto-grouped ${ui.data.meta.mergedSaved} duplicate message(s); run read-only pre-checks in parallel.` : `已自动合并 ${ui.data.meta.mergedSaved} 条重复消息；可一键并行预检。`)
      : (en ? 'Ordered by dependencies and readiness.' : '已按依赖关系与重要程度排序。'),
    batch,
  }
}

function renderDeskQueue() {
  const rawPending = ui.data.episodes.filter((e) => e.status === 'pending')
  const pending = rankPending(rawPending, ui.queueMode)
  const watching = ui.data.episodes.filter((e) => e.status === 'watching')
  const done = ui.data.episodes.filter((e) => e.status === 'done')
  if (!ui.data.episodes.some((e) => e.id === ui.selectedId)) {
    ui.selectedId = (pending[0] || watching[0] || done[0])?.id || null
  }
  const strat = buildStrategy(pending)
  const mergedEp = pending.find((e) => e.mergedCount > 1 && e.systemOfRecord === 'chat')
  const showTip = !ui.ruleTipDismissed && mergedEp && ui.data.rules.filter((r) => r.status === 'active').length === 0
  const shieldedCount = ui.data.meta.mergedSaved + watching.length + done.length
  const narrow = window.innerWidth <= 960

  const cardHtml = (ep, i) => {
    const active = ep.id === ui.selectedId
    const intel = describeIntel(ep, pending, ui.queueMode)
    const rank = String(i + 1).padStart(2, '0')
    return `
      <div role="button" tabindex="0" data-ep="${esc(ep.id)}" class="q-card ${active ? 'active' : ''}">
        <div class="between text-xs">
          <div class="row" style="min-width:0;gap:6px;">
            <span class="mono bold muted">${rank}</span>
            <span class="badge ${intel.cls} truncate">${esc(intel.signal)}</span>
          </div>
          <span class="muted">${esc(tx(ep.person))}</span>
        </div>
        <div class="q-title">${esc(tx(ep.title))}</div>
        <div class="q-why">${esc(intel.why)}</div>
        ${ep.job?.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
        <div class="between">
          <button data-qact="${intel.qAct}" data-qid="${esc(ep.id)}" data-qagent="${intel.qAgent || ''}" data-wfrom="${esc(intel.watchFrom || '')}" ${intel.qAct === 'approve' && ui.data.meta.frozen ? 'disabled' : ''} class="${intel.qAct === 'approve' ? 'btn-ink-sm' : `btn-chip ${intel.qAct === 'dispatch' ? 'accent' : ''}`}">
            ${intel.qAct === 'dispatch' && intel.qAgent ? avatarHtml({ img: intel.qAgent }, 15) : ''}
            <span>${esc(intel.qLabel)}</span>
          </button>
          <span class="text-xs mono muted">${ep.ageHours}h</span>
        </div>
      </div>
    `
  }

  const compactHtml = (ep) => `
    <button data-ep="${esc(ep.id)}" class="compact-row ${ep.id === ui.selectedId ? 'active' : ''}">
      <div style="min-width:0">
        <div class="bold truncate">${esc(tx(ep.title))}</div>
        <div class="muted truncate">${esc(tx(ep.tag))}</div>
      </div>
      <span class="badge ${ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(tx(ep.stageLabel))}</span>
    </button>
  `

  $('stage-body').innerHTML = `
      <aside class="desk-queue ${narrow && ui.mobileDetail ? 'hidden' : ''}">
      <div class="strategy-card">
        <div class="between text-xs">
          <div class="row" style="gap:6px">
            ${assistantAv(20)}
            <span class="bold" style="color:var(--pc-agent)">${esc(isEn() ? 'Suggested Order' : '处理建议')}</span>
          </div>
          <span class="mono muted">${esc(isEn() ? `${pending.length} open` : `${pending.length} 项待处理`)}</span>
        </div>
        <div class="strategy-head">${esc(tx(strat.headline))}</div>
        <div class="text-xs muted leading">${esc(tx(strat.body))}</div>
        ${strat.batch.length >= 2 ? `<button id="btn-batch-prep" class="btn-agent">${esc(isEn() ? `Pre-check ${strat.batch.length} items in parallel` : `一键并行预检 ${strat.batch.length} 项`)}</button>` : ''}
      </div>

      <div class="between text-xs" style="padding:0 2px;">
        <span class="muted">${esc(isEn() ? 'Sort by' : '排序方式')}</span>
        <div class="pill-switch compact">
          <button data-qmode="leverage" class="${ui.queueMode === 'leverage' ? 'active' : ''}">${esc(t('sort_leverage'))}</button>
          <button data-qmode="quick" class="${ui.queueMode === 'quick' ? 'active' : ''}">${esc(t('sort_quick'))}</button>
          <button data-qmode="deadline" class="${ui.queueMode === 'deadline' ? 'active' : ''}">${esc(t('sort_deadline'))}</button>
        </div>
      </div>

      <div class="stack-sm">
        ${pending.length ? pending.map(cardHtml).join('') : `<div class="empty-box">${esc(t('digest_empty_todo'))}</div>`}
      </div>

      <div class="shield-card">
        <button id="t-shield" class="shield-toggle">
          <span class="row" style="gap:6px;min-width:0"><span class="dot-green"></span><span class="truncate">${esc(isEn() ? `Handled quietly (${shieldedCount})` : `已自动收纳 ${shieldedCount} 项`)}</span></span>
          <span class="muted">${esc(ui.shieldOpen ? (isEn() ? 'Hide ▾' : '收起 ▾') : (isEn() ? 'View ▸' : '查看 ▸'))}</span>
        </button>
        <div class="row-wrap" style="gap:5px">
          ${ui.data.meta.mergedSaved ? `<span class="badge badge-neutral">${esc(isEn() ? `Grouped ${ui.data.meta.mergedSaved}` : `合并省 ${ui.data.meta.mergedSaved}`)}</span>` : ''}
          <span class="badge badge-neutral">${esc(isEn() ? `Done ${done.length}` : `已完成 ${done.length}`)}</span>
          <span class="badge badge-neutral">${esc(isEn() ? `Waiting ${watching.length}` : `等待/推迟 ${watching.length}`)}</span>
        </div>
        <div class="${ui.shieldOpen ? '' : 'hidden'} stack-sm" style="padding-top:8px;border-top:1px solid var(--pc-line);">
          ${watching.length ? `<div class="text-xs muted bold">${esc(isEn() ? 'Waiting / Snoozed / Blocked' : '等待对方 / 已推迟 / 等待前置')}</div><div>${watching.map(compactHtml).join('')}</div>` : ''}
          ${done.length ? `<div class="text-xs muted bold">${esc(isEn() ? 'Completed Today' : '今日已完成')}</div><div>${done.map(compactHtml).join('')}</div>` : ''}
        </div>
      </div>

      ${showTip ? `
        <div class="tip-card">
          <div class="between">
            <span class="bold" style="color:var(--pc-agent)">${esc(isEn() ? 'Mute Rule Suggestion' : '自动过滤建议')}</span>
            <button id="btn-dismiss-tip" class="btn-link muted">${esc(isEn() ? 'Dismiss' : '忽略')}</button>
          </div>
          <div class="muted leading">${esc(isEn() ? `${tx(mergedEp.person)} sent ${mergedEp.mergedCount} similar requests — preview a 7-day mute rule?` : `${mergedEp.person} 有 ${mergedEp.mergedCount} 条同类重复提醒，是否预览 7 天自动过滤效果？`)}</div>
          <div><button id="btn-tip-run" class="btn-purple">${esc(isEn() ? 'Preview 7-day dry run' : '预览 7 天效果')}</button></div>
        </div>
      ` : ''}

      <div class="between text-xs muted" style="padding:2px 4px;">
        <span>${esc(isEn() ? 'Mute Rules' : '自动过滤规则')}</span>
        <button id="btn-manage-rules" class="btn-link">${esc(isEn() ? `${ui.data.rules.length} rules · Manage` : `${ui.data.rules.length} 条 · 管理`)}</button>
      </div>
    </aside>

    <div class="desk-detail ${narrow && !ui.mobileDetail ? 'hidden' : ''}">
      <div id="detail-inner" class="detail-inner"></div>
    </div>
  `

  document.querySelectorAll('[data-qmode]').forEach((b) => { b.onclick = () => { ui.queueMode = b.dataset.qmode; renderDeskQueue() } })
  const batchBtn = $('btn-batch-prep')
  if (batchBtn) {
    batchBtn.onclick = async () => {
      for (const item of strat.batch) {
        await apiPost('/desk/jobs/dispatch', { agent: item.suggestedAgent, episodeId: item.id, episodeTitle: item.title })
      }
      await refresh()
    }
  }
  document.querySelectorAll('[data-qact]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation()
      const act = b.dataset.qact
      const qid = b.dataset.qid
      const ep = ui.data.episodes.find((x) => x.id === qid)
      if (!ep) return
      if (act === 'dispatch') {
        ui.selectedId = qid
        await apiPost('/desk/jobs/dispatch', { agent: b.dataset.qagent, episodeId: qid, episodeTitle: ep.title })
        await refresh()
      } else if (act === 'agent') {
        ui.identity = b.dataset.qagent; ui.route = `agent:${b.dataset.qagent}`; renderAll()
      } else if (act === 'approve') {
        ui.selectedId = qid; triggerApprove(ep)
      } else if (act === 'watch-mr' && b.dataset.wfrom) {
        await apiPost('/desk/watches', { from: b.dataset.wfrom, to: qid, kind: 'watch' })
        ui.shieldOpen = true
        await refresh()
      }
    }
  })
  document.querySelectorAll('[data-ep]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('[data-qact]')) return
      ui.selectedId = el.dataset.ep; ui.activeCite = null; ui.snoozeOpen = false; ui.mobileDetail = true; renderDeskQueue()
    }
  })
  $('t-shield').onclick = () => { ui.shieldOpen = !ui.shieldOpen; renderDeskQueue() }
  const tipRun = $('btn-tip-run')
  if (tipRun && mergedEp) tipRun.onclick = () => void openRuleModal(mergedEp.primaryId)
  const tipDis = $('btn-dismiss-tip')
  if (tipDis) tipDis.onclick = () => { ui.ruleTipDismissed = true; renderDeskQueue() }
  $('btn-manage-rules').onclick = () => openRulesManager()
  rtCtrl.bindQueueDragEvents($('stage-body'))

  renderEpisodeDetail()
}

function renderEpisodeDetail() {
  const ep = ui.data.episodes.find((e) => e.id === ui.selectedId)
  const box = $('detail-inner')
  if (!box) return
  if (!ep) { box.innerHTML = `<div class="empty-box">${esc(isEn() ? 'No task selected.' : '暂无选中事项。')}</div>`; return }

  const primaryMember = ep.members[0]
  const citeMap = {}
  if (ep.draftParts) ep.draftParts.forEach((p) => { if (p.cite) citeMap[p.cite.id] = p.cite })
  const activeCite = ui.activeCite ? citeMap[ui.activeCite] : null
  const canSend = !ui.data.meta.frozen && !ep.staleReason
  const undoAllowed = primaryMember?.undoUntil && Date.parse(primaryMember.undoUntil) > Date.now()

  box.innerHTML = `
    ${window.innerWidth <= 960 ? `<div><button id="btn-back-q" class="btn-pill">${esc(isEn() ? '← Back to list' : '← 返回列表')}</button></div>` : ''}

    <div>
      <div class="row-wrap text-xs">
        <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(tx(ep.stageLabel))}</span>
        <span class="muted">${esc(tx(ep.ownerLabel))}</span>
        ${ep.subBadges.map((s) => `<span class="badge badge-neutral">${esc(tx(s))}</span>`).join('')}
        ${ep.isManualMerge ? `<button id="btn-unmerge" class="btn-link muted">${esc(isEn() ? 'Unmerge' : '拆分合并')}</button>` : ''}
        <button id="btn-to-canvas" class="btn-link ml-auto">${esc(isEn() ? 'Locate on Board →' : '在关联看板中定位 →')}</button>
      </div>
      <h2 class="detail-h2">${esc(tx(ep.title))}</h2>
    </div>

    ${ep.staleReason ? `
      <div class="panel-warn">
        <span><strong>感知联动保护 ·</strong> ${esc(ep.staleReason)}</span>
        <button id="btn-rerun-stale" class="btn-ink-sm" style="background:var(--pc-warn)">用新消息重跑 ${esc(AGENTS[ep.suggestedAgent || 'claude'].name)}</button>
      </div>
    ` : ''}

    <!-- Summary & Context -->
    <section class="panel-neutral">
      <div class="between text-xs muted">
        <span class="bold" style="color:var(--pc-ink)">${esc(isEn() ? 'Context & Summary' : '背景与要点')}</span>
        <span>${esc(isEn() ? 'Linked to original messages & repo state' : '已关联原始消息与系统记录')}</span>
      </div>
      <div class="stack-sm text-sm leading">
        ${ep.wiki.map((w, i) => `
          <div>
            ${esc(w.text)}
            ${w.obsId ? `<button data-inspect-obs="${esc(w.obligationId)}:${esc(w.obsId)}" class="ref-btn">[${i + 1}] ${esc(w.refLabel)}</button>`
              : w.eventRef ? `<button data-inspect-msg="${esc(w.obligationId)}|${esc(w.eventRef)}" class="ref-btn">[${i + 1}] ${esc(w.refLabel)}</button>`
              : `<span class="badge badge-purple mono">[${i + 1}] ${esc(w.refLabel)}</span>`}
          </div>
        `).join('')}
      </div>
    </section>

    ${ep.status === 'pending' ? `
      <!-- Step 1: Delegation & Execution -->
      <section class="panel-card">
        <div class="between text-xs">
          <span class="bold">${esc(isEn() ? '① Delegate & Pre-check' : '① 交给助手准备')}</span>
          <span class="muted">${esc(isEn() ? 'Read-only check · Results update reply draft' : '只读核查 · 结果自动更新回复草稿')}</span>
        </div>
        <div class="row-wrap">
          ${Object.values(AGENTS).map((ag) => `
            <button data-dispatch="${ag.id}" class="btn-chip ${ep.suggestedAgent === ag.id ? 'rec' : ''}">
              ${avatarHtml({ img: ag.img }, 18)}
              <span>${esc(isEn() ? `Ask ${ag.name}${ep.suggestedAgent === ag.id ? ' (Suggested)' : ''}` : `交给 ${ag.name}${ep.suggestedAgent === ag.id ? '（推荐）' : ''}`)}</span>
            </button>
          `).join('')}
          ${ep.externalLink ? `<button id="btn-ext-link" class="btn-ink-sm">${esc(tx(ep.externalLink.label))}</button>` : ''}
        </div>
        ${ep.job ? `
          <div class="job-strip ${ep.job.status === 'stale' ? 'stale' : ''}">
            <div class="between">
              <div class="row bold">
                ${avatarHtml({ img: ep.job.agent }, 20)}
                <span>${esc(tx(ep.job.summary))}</span>
              </div>
              <button data-goto-agent="${ep.job.agent}" class="btn-link">${esc(isEn() ? 'Open session →' : '打开执行会话 →')}</button>
            </div>
            ${ep.job.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
            ${ep.job.bullets?.length ? `<ul>${ep.job.bullets.map((b) => `<li>${esc(tx(b))}</li>`).join('')}</ul>` : ''}
          </div>
        ` : `<div class="text-xs muted">${esc(isEn() ? 'Click an assistant above to pre-check, or drag a task card onto a left-rail CLI slot.' : '点击上方按钮快速预检，或把左侧事项卡片拖到最左侧 CLI 运行槽中处理。')}</div>`}
        ${rtCtrl.renderEpisodeSessionsHtml(ep)}
      </section>

      <!-- Step 2: Cited Reply Draft & Actions -->
      ${ep.draftParts ? `
        <section class="panel-card elevated">
          <div class="between row-wrap text-xs" style="gap:6px;">
            <div class="row" style="gap:8px;min-width:0;">
              <span class="bold" style="white-space:nowrap;">${esc(isEn() ? '② Reply Draft' : '② 回复草稿')}</span>
              <span class="muted truncate">${esc(tx(ep.targetLabel.replace(/（(?:仅演示 WAL，不真发|演示模式，不实际发送)）/, '')))}</span>
            </div>
            <span class="muted" style="white-space:nowrap;">${esc(isEn() ? 'Click underlined text to view source' : '点击虚线查看原文来源或调整约定')}</span>
          </div>

          ${ep.customDraft !== null
            ? `<textarea id="custom-draft-box" rows="3" class="composer-textarea">${esc(ep.customDraft)}</textarea>`
            : `<div class="composer-box ${ep.staleReason ? 'dim' : ''}">${ep.draftParts.map((p) => p.cite
                ? `<span data-cite="${esc(p.cite.id)}" class="cite-span ${ui.activeCite === p.cite.id ? 'active' : ''}">${esc(p.text)}</span>`
                : `<span>${esc(p.text)}</span>`).join('')}</div>`
          }

          ${activeCite ? `
            <div class="cite-bar">
              <div>
                <div class="bold">${esc(activeCite.kind)} · <span class="mono">${esc(activeCite.label)}</span></div>
                <div class="muted" style="margin-top:2px;">${esc(activeCite.detail)}</div>
              </div>
              <div class="row-wrap">
                ${activeCite.knowledgeId && activeCite.canEditKnowledge ? `
                  <button id="btn-revise-kw" data-kid="${esc(activeCite.knowledgeId)}" data-krev="${activeCite.knowledgeRev}" data-khours="${activeCite.knowledgeHours}" class="btn-agent">
                    真实修订为 ${activeCite.knowledgeHours === 48 ? 72 : 48} 小时
                  </button>` : ''}
                ${activeCite.obsId ? `<button data-inspect-obs="${esc(activeCite.obligationId)}:${esc(activeCite.obsId)}" class="btn-chip">查看业务查证</button>` : ''}
                ${activeCite.eventRef ? `<button data-inspect-msg="${esc(activeCite.obligationId)}|${esc(activeCite.eventRef)}" class="btn-chip">定位原消息</button>` : ''}
              </div>
            </div>
          ` : ''}

          ${ep.feedback ? `<div class="text-xs bold" style="color:var(--pc-green)">${esc(ep.feedback)}</div>` : ''}

          <div class="row-wrap">
            <input id="chief-inline-input" type="text" class="inline-input" placeholder="${esc(isEn() ? 'Ask AI to refine draft, e.g. "Friendlier tone"…' : '输入修改意见，如「语气更温和」')}" />
            <button data-tone="soft" class="btn-pill">${esc(isEn() ? 'Friendlier' : '语气更温和')}</button>
            <button data-tone="short" class="btn-pill">${esc(isEn() ? 'One-liner' : '精简成一句')}</button>
            ${ep.customDraft !== null ? `<button id="btn-restore-cite" class="btn-pill">${esc(isEn() ? 'Restore cited draft' : '恢复原草稿')}</button>` : ''}
          </div>

          <div class="action-bar">
            <button id="btn-approve" ${canSend ? '' : 'disabled'} class="btn-ink">${esc(ep.staleReason ? (isEn() ? 'Context updated · Re-run first' : '有新消息 · 请先重新生成') : t('btn_confirm_send'))}</button>
            <div style="position:relative">
              <button id="btn-snooze" class="btn-pill">${esc(isEn() ? 'Snooze ▾' : '稍后提醒 ▾')}</button>
              <div id="snooze-menu" class="popover-menu ${ui.snoozeOpen ? '' : 'hidden'}">
                <button data-snz="1h">${esc(isEn() ? 'In 1 hour' : '1 小时后提醒')}</button>
                <button data-snz="tomorrow">${esc(isEn() ? 'Tomorrow 09:30' : '明早 09:30')}</button>
                <button data-snz="complete">${esc(isEn() ? 'Until resolved' : '等事项办结')}</button>
                ${(primaryMember?.replyTargets ?? []).map((rt) => `<button data-snz="reply:${esc(rt.token)}">${esc(isEn() ? `Wait for reply: ${tx(rt.label)}` : `等对方回复：${rt.label}`)}</button>`).join('')}
                <button data-snz="evening">${esc(isEn() ? 'Move to evening digest' : '收进晚间简报')}</button>
              </div>
            </div>
            <button id="btn-ignore-rule" class="btn-pill muted">${esc(isEn() ? 'Mute similar…' : '以后这类少提醒…')}</button>
            <span class="text-xs muted ml-auto">${esc(isEn() ? '5s undo · Demo safe mode' : '5 秒内可撤回 · 演示环境不外发')}</span>
          </div>
        </section>` : ''}
    ` : `
      <section class="panel-dashed">
        <span>
          ${ep.blockedBy ? `条件 Watch 生效中：等待「${esc(ep.blockedBy.title)}」完结后自动唤醒。`
            : ep.walReceipt ? `已于 ${fmtTime(ep.walReceipt.recordedAt)} 登记本地演示 WAL（幂等键 ${esc(ep.walReceipt.idempotencyKey.slice(0, 8))}，未真发飞书）。`
            : ep.coreBucket === 'snoozed' ? `已在 Core 真实推迟（${esc(ep.tag)}）。`
            : ep.status === 'done' ? '已由记录系统实查确认完结并归入简报。'
            : 'Core 正在静默盯盘，到期前不打扰。'}
        </span>
        <div class="row-wrap">
          ${undoAllowed ? '<button id="btn-core-undo" class="btn-purple">撤销推迟（Core）</button>' : ''}
          ${ep.coreBucket === 'snoozed' ? '<button id="btn-core-resume" class="btn-ink-sm">立即恢复（Core）</button>' : ''}
          ${ep.blockedBy ? '<button id="btn-rm-watch" class="btn-pill">解除前置 Watch</button>' : ''}
          ${ep.walReceipt ? '<button id="btn-reopen-wal" class="btn-pill">撤回演示 WAL</button>' : ''}
        </div>
      </section>
    `}

    <!-- Progress & Handoff Timeline -->
    <section class="stack-sm">
      <div class="between text-xs muted">
        <span class="bold" style="color:var(--pc-ink)">${esc(isEn() ? `Activity & History (${ep.timeline.length})` : `消息与进展记录（${ep.timeline.length}）`)}</span>
        <span>${esc(isEn() ? 'Synced from original threads & repo' : '同步自原始会话与系统状态')}</span>
      </div>
      <div class="timeline">
        ${ep.timeline.map((t) => `
          <div class="tl-item">
            <span class="tl-dot"></span>
            <div class="row-wrap text-xs muted">
              <span class="mono">${esc(t.at)}</span>
              <span class="bold" style="color:var(--pc-ink)">${esc(t.actor)}</span>
              <span class="badge badge-neutral">${esc(t.kind)}</span>
              ${t.obsId ? `<button data-inspect-obs="${esc(t.obligationId)}:${esc(t.obsId)}" class="btn-link">查看业务查证</button>` : ''}
              ${t.eventRef ? `<button data-inspect-msg="${esc(t.obligationId)}|${esc(t.eventRef)}" class="btn-link">查看原对话</button>` : ''}
            </div>
            <p class="tl-text">${esc(t.text)}</p>
          </div>
        `).join('')}
      </div>
    </section>
  `

  const back = $('btn-back-q')
  if (back) back.onclick = () => { ui.mobileDetail = false; renderDeskQueue() }
  const unm = $('btn-unmerge')
  if (unm) unm.onclick = async () => { await apiPost('/desk/episodes/unmerge', { dstId: ep.id }); await refresh() }
  $('btn-to-canvas').onclick = () => {
    ui.deskSub = 'canvas'; renderStage()
    setTimeout(() => {
      const n = document.querySelector(`[data-node-id="${CSS.escape(ep.id)}"]`)
      if (n) { n.classList.add('pulse-focus'); setTimeout(() => n.classList.remove('pulse-focus'), 2500) }
    }, 60)
  }
  const rerun = $('btn-rerun-stale')
  if (rerun) rerun.onclick = async () => { await apiPost('/desk/jobs/dispatch', { agent: ep.suggestedAgent || 'claude', episodeId: ep.id, episodeTitle: ep.title }); await refresh() }
  document.querySelectorAll('[data-dispatch]').forEach((b) => {
    b.onclick = async () => { await apiPost('/desk/jobs/dispatch', { agent: b.dataset.dispatch, episodeId: ep.id, episodeTitle: ep.title }); await refresh() }
  })
  document.querySelectorAll('[data-goto-agent]').forEach((b) => {
    b.onclick = () => {
      const a = b.dataset.gotoAgent
      if (a === 'codex') rtCtrl.openRuntimePanel('local:codex')
      else if (a === 'claude') rtCtrl.openRuntimePanel('local:claude')
      else { ui.route = 'library'; renderAll() }
    }
  })
  rtCtrl.bindEpisodeSessionsEvents(ep, box)
  const ext = $('btn-ext-link')
  if (ext) ext.onclick = () => openInfoModal('外部系统亲办提示', `<p class="text-xs muted leading">${esc(ep.externalLink.note)}</p>`)
  document.querySelectorAll('[data-cite]').forEach((el) => {
    el.onclick = () => { ui.activeCite = ui.activeCite === el.dataset.cite ? null : el.dataset.cite; renderEpisodeDetail() }
  })
  const revKw = $('btn-revise-kw')
  if (revKw) {
    revKw.onclick = async () => {
      const kid = revKw.dataset.kid
      const baseRevision = Number(revKw.dataset.krev)
      const nextHours = Number(revKw.dataset.khours) === 48 ? 72 : 48
      revKw.disabled = true; revKw.textContent = '写入 Core 中…'
      try {
        const res = await apiPost(`/core/knowledge/${encodeURIComponent(kid)}/revisions`, {
          requestId: uuid(),
          baseRevision,
          value: String(nextHours * 3_600_000),
        })
        await apiPost('/desk/draft', {
          episodeId: ep.id,
          text: null,
          feedback: `真实 Core 知识已修订：${kid} 更新为 ${nextHours} 小时（v${res.version.revision}），影响关注 ${res.impact.watches.length} 条。`,
        })
        ui.activeCite = null
        await refresh()
      } catch (err) {
        setBannerError(`知识修订失败：${err.message}`)
        await refresh()
      }
    }
  }
  document.querySelectorAll('[data-inspect-obs]').forEach((b) => {
    b.onclick = () => {
      const [oblId, obsId] = b.dataset.inspectObs.split(':')
      void openObservationDrawer(oblId, obsId)
    }
  })
  document.querySelectorAll('[data-inspect-msg]').forEach((b) => {
    b.onclick = () => {
      const [oblId, eventRef] = b.dataset.inspectMsg.split('|')
      void openMessageDrawer(oblId, eventRef)
    }
  })
  document.querySelectorAll('[data-tone]').forEach((b) => {
    b.onclick = async () => {
      const text = b.dataset.tone === 'soft'
        ? `${ep.person}辛苦！关于「${ep.title.split('·').pop()?.trim()}」我这边已核对最新进展，稍后同步你确认结论～`
        : `收到，${ep.title.split('·').pop()?.trim()} 我已安排核查，稍后同步结论。`
      await apiPost('/desk/draft', { episodeId: ep.id, text, feedback: `Personal Agent 已按「${b.textContent}」原地改稿。` })
      await refresh()
    }
  })
  const ci = $('chief-inline-input')
  if (ci) ci.onkeydown = async (ev) => {
    if (ev.key === 'Enter' && ci.value.trim()) {
      const cmd = ci.value.trim()
      await apiPost('/desk/draft', {
        episodeId: ep.id,
        text: `（按「${cmd}」调整）${ep.person}，关于「${ep.title.split('·').pop()?.trim()}」我已核对最新状态，稍后同步明确结论。`,
        feedback: `已按「${cmd}」原地改稿。`,
      })
      await refresh()
    }
  }
  const cbox = $('custom-draft-box')
  if (cbox) cbox.onchange = () => void apiPost('/desk/draft', { episodeId: ep.id, text: cbox.value })
  const rest = $('btn-restore-cite')
  if (rest) rest.onclick = async () => { await apiPost('/desk/draft', { episodeId: ep.id, text: null }); await refresh() }
  const appr = $('btn-approve')
  if (appr) appr.onclick = () => triggerApprove(ep)
  const snz = $('btn-snooze')
  if (snz) snz.onclick = () => { ui.snoozeOpen = !ui.snoozeOpen; renderEpisodeDetail() }
  document.querySelectorAll('[data-snz]').forEach((o) => {
    o.onclick = async () => {
      ui.snoozeOpen = false
      const val = o.dataset.snz
      if (val === 'evening') {
        await apiPost('/desk/editions/defer', { title: ep.title })
        await applyCoreSnooze(ep, { time: tomorrowMorningIso() }, '收进晚报并推迟至明早')
        return
      }
      if (val === '1h') await applyCoreSnooze(ep, { afterSeconds: 3600 }, '推迟 1 小时')
      else if (val === 'tomorrow') await applyCoreSnooze(ep, { time: tomorrowMorningIso() }, '推迟至明早 09:30')
      else if (val === 'complete') await applyCoreSnooze(ep, { condition: 'system_complete' }, '等办结再唤醒')
      else if (val.startsWith('reply:')) await applyCoreSnooze(ep, { condition: 'reply', token: val.slice(6) }, '等对方回复')
    }
  })
  const ign = $('btn-ignore-rule')
  if (ign) ign.onclick = () => void openRuleModal(ep.primaryId)
  const undoBtn = $('btn-core-undo')
  if (undoBtn) undoBtn.onclick = async () => { await applyCoreAction(ep, 'undo'); await refresh() }
  const resBtn = $('btn-core-resume')
  if (resBtn) resBtn.onclick = async () => { await applyCoreAction(ep, 'resume'); await refresh() }
  const rmW = $('btn-rm-watch')
  if (rmW) rmW.onclick = async () => { await apiPost('/desk/watches/remove', { to: ep.id }); await refresh() }
  const rWal = $('btn-reopen-wal')
  if (rWal) rWal.onclick = async () => { await apiPost('/desk/outbound/reopen', { episodeId: ep.id }); await refresh() }
}

async function applyCoreSnooze(ep, until, label) {
  try {
    const actionable = ep.members.filter((m) => m.actionVersion && (m.state === 'pending_me' || m.state === 'waiting_other'))
    for (const m of actionable) {
      await apiPost(`/core/obligations/${m.id}/actions`, { requestId: uuid(), baseVersion: m.actionVersion, action: 'snooze', until })
    }
    ui.shieldOpen = true
    await refresh()
    showUndo(`Core 已${label}：${ep.title.split('·').pop()?.trim()}`, () => {}, async () => {
      const fresh = ui.data.episodes.find((x) => x.primaryId === ep.primaryId)
      if (fresh) { await applyCoreAction(fresh, 'undo'); await refresh() }
    }, 5)
  } catch (err) {
    setBannerError(`推迟操作失败：${err.message}`)
  }
}

async function applyCoreAction(ep, action) {
  try {
    for (const m of ep.members) {
      if (!m.actionVersion) continue
      await apiPost(`/core/obligations/${m.id}/actions`, { requestId: uuid(), baseVersion: m.actionVersion, action })
    }
  } catch (err) {
    setBannerError(`${action} 失败：${err.message}`)
  }
}

function getDraftPlainText(ep) {
  if (ep.customDraft !== null) return ep.customDraft
  return (ep.draftParts || []).map((p) => p.text).join('')
}

function triggerApprove(ep) {
  if (ui.data.meta.frozen || !ep || ep.status !== 'pending' || ep.staleReason) return
  const key = uuid()
  const text = getDraftPlainText(ep)
  showUndo(
    t('undo_sending_to', { target: tx(ep.person) }),
    async () => {
      try {
        await apiPost('/desk/outbound/approve', { idempotencyKey: key, episodeId: ep.id, targetLabel: ep.targetLabel, text })
        ui.shieldOpen = true
        await refresh()
      } catch (err) {
        setBannerError(t('core_error', { msg: err.message }))
      }
    },
    () => {},
    5,
  )
}

/* ==================== 2D FUNCTIONAL SPATIAL CANVAS ==================== */
function computeCanvasLayout(episodes, axis) {
  const en = isEn()
  const groups = new Map()
  for (const ep of episodes) {
    const k = axis === 'project'
      ? tx(ep.project)
      : axis === 'person'
        ? tx(ep.person)
        : (ep.status === 'pending'
          ? (en ? 'To Do / In Progress' : '待处理 / 推进中')
          : ep.status === 'watching'
            ? (en ? 'Waiting / Snoozed / Blocked' : '等待对方 / 推迟 / 前置')
            : (en ? 'Completed' : '已完成'))
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(ep)
  }
  const keys = [...groups.keys()]
  const zones = []
  const pos = {}
  let xCursor = 24
  for (const k of keys) {
    const list = groups.get(k)
    const cols = list.length >= 3 && keys.length <= 2 ? 2 : 1
    const w = cols * 296 + 24
    const rows = Math.ceil(list.length / cols)
    const h = Math.max(460, rows * 186 + 78)
    const axisLabel = axis === 'project' ? (en ? 'Project' : '项目') : axis === 'person' ? (en ? 'Collaborator' : '协作人') : (en ? 'Stage' : '阶段')
    zones.push({ x: xCursor, y: 24, w, h, label: `${axisLabel} · ${k}` })
    list.forEach((ep, idx) => {
      const col = idx % cols
      const row = Math.floor(idx / cols)
      pos[ep.id] = ui.pins[ep.id] || { x: xCursor + 18 + col * 292, y: 68 + row * 182 }
    })
    xCursor += w + 38
  }
  return { zones, pos, worldW: Math.max(980, xCursor + 20), worldH: Math.max(540, ...zones.map((z) => z.h + 64)) }
}

function renderDeskCanvas() {
  const en = isEn()
  const layout = computeCanvasLayout(ui.data.episodes, ui.axis)
  $('stage-body').innerHTML = `
    <div class="canvas-col">
      <div class="canvas-bar text-xs">
        <div class="pill-switch">
          <button data-axis="project" class="${ui.axis === 'project' ? 'active' : ''}">${esc(en ? 'By Project' : '按所属项目')}</button>
          <button data-axis="person" class="${ui.axis === 'person' ? 'active' : ''}">${esc(en ? 'By Person' : '按协作人')}</button>
          <button data-axis="stage" class="${ui.axis === 'stage' ? 'active' : ''}">${esc(en ? 'By Status' : '按处理状态')}</button>
        </div>
        <div class="row-wrap">
          <button id="btn-connect" class="${ui.connectMode ? 'btn-agent' : 'btn-chip'}">
            ${esc(ui.connectMode ? (ui.connectFrom ? (en ? 'Click 2nd card (dependent)' : '请点第 2 张卡（被阻塞项）') : (en ? 'Click 1st card (prerequisite)' : '请点第 1 张卡（前置项）')) : (en ? '+ Link Dependency' : '+ 设置前置依赖'))}
          </button>
          <span class="btn-pill">
            <button id="z-out" style="border:0;background:transparent;cursor:pointer;">−</button>
            <span class="mono" style="width:38px;text-align:center;">${Math.round(ui.zoom * 100)}%</span>
            <button id="z-in" style="border:0;background:transparent;cursor:pointer;">+</button>
          </span>
          <button id="btn-relayout" class="btn-pill">${esc(en ? 'Reset layout' : '重置排布')}</button>
        </div>
      </div>

      <div id="canvas-scroller" class="canvas-scroller">
        <div id="canvas-world" class="canvas-world" style="width:${layout.worldW}px;height:${layout.worldH}px;transform:scale(${ui.zoom});">
          ${layout.zones.map((z) => `<div class="canvas-zone" style="left:${z.x}px;top:${z.y}px;width:${z.w}px;height:${z.h}px;">${esc(z.label)}</div>`).join('')}
          <svg id="canvas-svg" class="canvas-svg"></svg>
          <div id="canvas-nodes"></div>
          <div id="canvas-edge-labels" class="edge-labels-layer"></div>
          <div id="edge-pop" class="edge-pop hidden"></div>
        </div>

        <div class="canvas-dock">
          <span class="muted hide-sm">拖卡片到下方派活或写 Core：</span>
          <div data-dock="codex" class="dock-slot purple">${avatarHtml({ img: 'codex' }, 17)}<span>派给 Codex</span></div>
          <div data-dock="claude" class="dock-slot purple">${avatarHtml({ img: 'claude' }, 17)}<span>派给 Claude</span></div>
          <div data-dock="tomorrow" class="dock-slot green">推到明早 09:30</div>
          <div data-dock="evening" class="dock-slot neutral">收进晚报</div>
          <div data-dock="ignore" class="dock-slot danger">忽略建规则</div>
        </div>
      </div>
    </div>
  `

  $('canvas-nodes').innerHTML = ui.data.episodes.map((ep) => {
    const p = layout.pos[ep.id]
    const pinned = Boolean(ui.pins[ep.id])
    const running = ep.job?.status === 'running'
    return `
      <div data-node-id="${esc(ep.id)}" class="canvas-node ${ep.status === 'done' ? 'faded' : ''} ${ui.connectFrom === ep.id ? 'connect-picked' : ''}" style="left:${p.x}px;top:${p.y}px;">
        <div class="between text-xs">
          <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
          <div class="row" style="gap:4px">
            ${ep.job ? avatarHtml({ img: ep.job.agent }, 18) : ''}
            ${pinned ? `<button data-unpin="${esc(ep.id)}" class="btn-micro" title="取消钉住">已钉</button>` : ''}
          </div>
        </div>
        <div class="row" style="margin-top:8px;">
          ${avatarHtml(ep.avatar, 26)}
          <div class="text-sm bold truncate">${esc(ep.title)}</div>
        </div>
        <div class="row-wrap" style="margin-top:7px;gap:4px;">
          ${ep.subBadges.slice(0, 2).map((s) => `<span class="badge badge-neutral">${esc(s)}</span>`).join('')}
        </div>
        <div class="progress-track" style="margin-top:10px;">
          <div class="progress-fill ${running ? 'purple-fill pulse-bar' : (ep.urgency > 0.7 ? 'purple-fill' : 'green-fill')}" style="${running ? '' : `width:${Math.round(ep.urgency * 100)}%`}"></div>
        </div>
        <div class="between text-xs muted" style="margin-top:7px;">
          <span>${esc(ep.person)} · ${ep.ageHours}h</span>
          <button data-open-ep="${esc(ep.id)}" class="btn-link">展开处理</button>
        </div>
      </div>
    `
  }).join('')

  const drawEdges = (posMap) => {
    const svg = $('canvas-svg')
    const labels = $('canvas-edge-labels')
    const labelHtml = []
    svg.innerHTML = ui.data.edges.map((e) => {
      const a = posMap[e.from], b = posMap[e.to]
      if (!a || !b) return ''
      const x1 = a.x + 122, y1 = a.y + 66, x2 = b.x + 122, y2 = b.y + 66
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2 - (e.kind === 'dashed' ? 42 : 18)
      const color = e.kind === 'watch' ? '#0f766e' : e.kind === 'dashed' ? '#e04f33' : 'rgba(24,24,27,0.22)'
      const mx = 0.25 * x1 + 0.5 * cx + 0.25 * x2
      const my = 0.25 * y1 + 0.5 * cy + 0.25 * y2
      if (e.kind === 'dashed' || e.kind === 'watch') {
        labelHtml.push(`<button data-elbl="${esc(e.id)}" class="edge-pill ${e.kind}" style="left:${mx}px;top:${my}px;">${esc(e.label)}</button>`)
      }
      return `
        <g data-eid="${esc(e.id)}" style="cursor:${e.kind === 'dashed' ? 'pointer' : 'default'}">
          <path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" fill="none" stroke="transparent" stroke-width="18" />
          <path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="${e.kind === 'solid' ? 1.5 : 2.4}" ${e.kind === 'dashed' ? 'stroke-dasharray="6 5"' : ''} />
        </g>
      `
    }).join('')
    if (labels) labels.innerHTML = labelHtml.join('')

    const openEdgePop = (edge, ev) => {
      if (!edge || edge.kind !== 'dashed') return
      ev.stopPropagation()
      const a = posMap[edge.from], b = posMap[edge.to]
      const pop = $('edge-pop')
      pop.style.left = `${Math.max(14, Math.min(layout.worldW - 295, (a.x + b.x) / 2 - 20))}px`
      pop.style.top = `${Math.max(14, (a.y + b.y) / 2 + 12)}px`
      pop.innerHTML = `
        <div class="bold">AI 候选关联 · 可转 Watch</div>
        <div class="muted leading">把这条候选连线直接写成条件唤醒，前置完结后再提醒下游。</div>
        <button id="ep-watch" class="btn-green">设为 Watch 阻塞触发</button>
        <div class="row">
          <button id="ep-solid" class="btn-purple" style="flex:1;justify-content:center">确认为实线</button>
          <button id="ep-drop" class="btn-pill" style="flex:1;justify-content:center">移除</button>
        </div>
      `
      pop.classList.remove('hidden')
      $('ep-watch').onclick = async () => { await apiPost('/desk/watches', { from: edge.from, to: edge.to, kind: 'watch' }); ui.shieldOpen = true; await refresh() }
      $('ep-solid').onclick = async () => { await apiPost('/desk/edges/confirm', { edgeId: edge.id }); await refresh() }
      $('ep-drop').onclick = async () => { await apiPost('/desk/watches/remove', { edgeId: edge.id }); await refresh() }
    }
    svg.querySelectorAll('[data-eid]').forEach((g) => {
      g.onclick = (ev) => openEdgePop(ui.data.edges.find((x) => x.id === g.dataset.eid), ev)
    })
    labels?.querySelectorAll('[data-elbl]').forEach((btn) => {
      btn.onclick = (ev) => openEdgePop(ui.data.edges.find((x) => x.id === btn.dataset.elbl), ev)
    })
  }
  drawEdges(layout.pos)

  document.querySelectorAll('[data-axis]').forEach((b) => { b.onclick = () => { ui.axis = b.dataset.axis; renderDeskCanvas() } })
  $('btn-connect').onclick = () => { ui.connectMode = !ui.connectMode; ui.connectFrom = null; renderDeskCanvas() }
  $('z-out').onclick = () => { ui.zoom = Math.max(0.75, +(ui.zoom - 0.1).toFixed(2)); renderDeskCanvas() }
  $('z-in').onclick = () => { ui.zoom = Math.min(1.25, +(ui.zoom + 0.1).toFixed(2)); renderDeskCanvas() }
  $('btn-relayout').onclick = () => { ui.pins = {}; ui.zoom = 1; renderDeskCanvas() }
  $('canvas-scroller').onclick = () => $('edge-pop').classList.add('hidden')
  document.querySelectorAll('[data-open-ep]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); ui.selectedId = b.dataset.openEp; ui.deskSub = 'queue'; ui.mobileDetail = true; renderStage() }
  })
  document.querySelectorAll('[data-unpin]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); delete ui.pins[b.dataset.unpin]; renderDeskCanvas() }
  })

  document.querySelectorAll('.canvas-node').forEach((node) => {
    node.onpointerdown = (e) => {
      if (e.target.closest('button')) return
      const id = node.dataset.nodeId
      if (ui.connectMode) {
        e.stopPropagation()
        if (!ui.connectFrom) { ui.connectFrom = id; renderDeskCanvas() }
        else if (ui.connectFrom !== id) {
          const from = ui.connectFrom
          ui.connectMode = false; ui.connectFrom = null
          void apiPost('/desk/watches', { from, to: id, kind: 'watch' }).then(() => { ui.shieldOpen = true; return refresh() })
        }
        return
      }
      const start = layout.pos[id]
      const ox = e.clientX, oy = e.clientY
      let moved = false, hoverMerge = null, hoverDock = null
      node.setPointerCapture(e.pointerId)

      const onMove = (ev) => {
        const dx = (ev.clientX - ox) / ui.zoom
        const dy = (ev.clientY - oy) / ui.zoom
        if (!moved && Math.hypot(dx, dy) > 5) { moved = true; node.classList.add('dragging'); $('edge-pop').classList.add('hidden') }
        if (!moved) return
        const nx = Math.max(10, Math.min(layout.worldW - 256, start.x + dx))
        const ny = Math.max(10, Math.min(layout.worldH - 140, start.y + dy))
        node.style.left = `${nx}px`; node.style.top = `${ny}px`
        ui.pins[id] = { x: nx, y: ny }
        layout.pos[id] = { x: nx, y: ny }
        drawEdges(layout.pos)

        hoverMerge = null
        document.querySelectorAll('.canvas-node').forEach((o) => {
          o.classList.remove('merge-target')
          if (o.dataset.nodeId === id) return
          const op = layout.pos[o.dataset.nodeId]
          if (Math.abs(nx - op.x) < 105 && Math.abs(ny - op.y) < 70) { hoverMerge = o.dataset.nodeId; o.classList.add('merge-target') }
        })
        hoverDock = null
        document.querySelectorAll('.dock-slot').forEach((s) => {
          const r = s.getBoundingClientRect()
          const hit = ev.clientX >= r.left - 8 && ev.clientX <= r.right + 8 && ev.clientY >= r.top - 12 && ev.clientY <= r.bottom + 12
          s.classList.toggle('over', hit)
          if (hit) hoverDock = s.dataset.dock
        })
      }
      const onUp = async () => {
        node.removeEventListener('pointermove', onMove)
        node.removeEventListener('pointerup', onUp)
        if (!moved) return
        node.classList.remove('dragging')
        document.querySelectorAll('.canvas-node').forEach((o) => o.classList.remove('merge-target'))
        document.querySelectorAll('.dock-slot').forEach((s) => s.classList.remove('over'))
        const ep = ui.data.episodes.find((x) => x.id === id)
        if (hoverDock && ep) {
          delete ui.pins[id]
          if (hoverDock === 'codex' || hoverDock === 'claude') {
            await apiPost('/desk/jobs/dispatch', { agent: hoverDock, episodeId: id, episodeTitle: ep.title })
            await refresh()
          } else if (hoverDock === 'tomorrow') {
            await applyCoreSnooze(ep, { time: tomorrowMorningIso() }, '推迟至明早 09:30')
          } else if (hoverDock === 'evening') {
            await apiPost('/desk/editions/defer', { title: ep.title })
            await applyCoreSnooze(ep, { time: tomorrowMorningIso() }, '收进晚报')
          } else if (hoverDock === 'ignore') {
            renderDeskCanvas()
            void openRuleModal(ep.primaryId)
          }
          return
        }
        if (hoverMerge && ep) {
          const dst = ui.data.episodes.find((x) => x.id === hoverMerge)
          ui.mergePair = { srcId: id, dstId: hoverMerge }
          $('merge-desc').textContent = `将「${ep.title}」并入「${dst.title}」（原始 Core 义务保持独立，随时可点拆分或重置）。`
          $('modal-merge').classList.remove('hidden')
        }
        renderDeskCanvas()
      }
      node.addEventListener('pointermove', onMove)
      node.addEventListener('pointerup', onUp)
    }
  })
}

/* ==================== PERSONAL AGENT (#1 CORE STAGE: HUD + TOP 1-2 FOCUS + OMNIBAR) ==================== */
function renderChiefStage() {
  ui.chiefUnread = false
  const latest = ui.data.editions[0]
  const kwChat = ui.data.knowledge.find((k) => k.id.includes('聊天')) || ui.data.knowledge[0]
  const nextH = kwChat?.hours === 48 ? 72 : 48
  const pending = rankPending(ui.data.episodes.filter((e) => e.status === 'pending'), ui.queueMode)
  const topEp = pending[0] || null
  const secondEp = pending[1] || null
  const restCount = Math.max(0, pending.length - 2)
  const saved = Math.max(12, (ui.data.meta?.mergedSaved || 1) + 14)
  const workingSessions = (ui.data.runtime?.sessions || []).filter((s) => s.status === 'working' || s.status === 'blocked')
  const memCount = ui.data.me?.memorySentences?.length || 6
  const agentName = assistantDisplayName()

  $('stage-header').innerHTML = `
    <div class="row" style="gap:12px;">
      <button type="button" id="mec-hdr-av-btn" style="border:0;background:transparent;padding:0;cursor:pointer" title="${esc(t('avatar_tip'))}">
        ${renderLivingAssistantAvatar(38)}
      </button>
      <div>
        <div class="row" style="gap:6px;">
          ${ui.renamingAssistant === 'header'
            ? `<input id="mec-hdr-rename-inp" class="mec-inline-rename-input" type="text" value="${esc(agentName)}" maxlength="28" />`
            : `<h1 id="mec-hdr-title" class="stage-title" style="cursor:pointer" title="${esc(t('rename_tip'))}">${esc(agentName)}</h1>
               <button type="button" class="mec-rename-btn" id="mec-hdr-rename-btn" title="${esc(t('rename_tip'))}">✎</button>`
          }
          <button type="button" id="mec-hdr-role-pill" class="badge badge-purple mec-clickable-badge" title="${esc(t('role_pill_tip', { name: agentName }))}">${esc(t('role_pill'))}</button>
        </div>
        <div class="text-xs muted">${esc(tx(ui.data.me?.profile?.assistantRole || t('mec_default_role')))} · ${esc(isEn() ? 'Daily priorities, task drafts & direct chat' : '今日重点汇总、待办处理与随时对话')}</div>
      </div>
    </div>
    <div class="row-wrap">
      <button type="button" id="btn-hdr-lang" class="btn-pill" style="font-weight:700" title="${esc(t('rail_lang_tip'))}">${isEn() ? '中文' : 'EN'}</button>
      <a href="/mobile" class="btn-pill" style="text-decoration:none;font-weight:600" title="${esc(t('btn_mobile_tip'))}">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="3"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>
        <span>${esc(t('btn_mobile_ui'))}</span>
      </a>
      <button id="btn-mec-open-brain" class="btn-pill" style="font-weight:600">${esc(t('btn_mem_skills'))}</button>
      ${latest ? `<button id="btn-open-latest" class="btn-purple">${esc(t('btn_open_digest'))}</button>` : ''}
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  $('btn-hdr-lang')?.addEventListener('click', () => {
    toggleLanguage()
    renderAll()
  })
  $('mec-hdr-av-btn')?.addEventListener('click', () => meCtrl.openProfileModal('assistant'))
  $('mec-hdr-role-pill')?.addEventListener('click', () => meCtrl.openProfileModal('assistant'))
  const startHeaderRename = () => {
    ui.renamingAssistant = 'header'
    renderAll()
    const inp = document.getElementById('mec-hdr-rename-inp')
    if (inp) { inp.focus(); inp.select() }
  }
  $('mec-hdr-rename-btn')?.addEventListener('click', startHeaderRename)
  $('mec-hdr-title')?.addEventListener('dblclick', startHeaderRename)
  const hdrInp = document.getElementById('mec-hdr-rename-inp')
  if (hdrInp) {
    let canceled = false
    hdrInp.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void commitInlineAssistantRename(hdrInp.value) }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); canceled = true; ui.renamingAssistant = false; renderAll() }
    }
    hdrInp.onblur = () => { if (!canceled) void commitInlineAssistantRename(hdrInp.value) }
  }
  $('btn-mec-open-brain')?.addEventListener('click', () => {
    ui.brainDrawerOpen = !ui.brainDrawerOpen
    renderMecBrainDrawer()
  })
  const openBtn = $('btn-open-latest')
  if (openBtn && latest) openBtn.onclick = () => openPaper(latest.id)

  const stream = []
  for (const n of ui.data.notifications) stream.push({ type: 'notif', at: n.deliveredAt, n })
  for (const r of ui.data.chiefReplies) stream.push({ type: 'reply', at: r.at, r })

  const renderExpandedDecisionCard = (ep, rankLabel) => {
    const draftText = tx(ep.customDraft || getDraftPlainText(ep))
    const cleanTarget = tx(String(ep.targetLabel || ep.person || '').replace(/^(?:拟发往|发送至)\s*·\s*/, '').replace(/\s*（.*$/, ''))
    return `
      <article class="mec-focus-card">
        <div class="between">
          <div class="row" style="gap:7px;">
            <span class="badge badge-purple">${esc(rankLabel)}</span>
            <strong style="font-size:14.5px;">${esc(tx(ep.title))}</strong>
          </div>
          <span class="badge badge-green">${esc(t('synced_from', { sor: ep.systemOfRecord }))}</span>
        </div>
        <div class="text-xs muted" style="line-height:1.5;">${esc(ep.summary ? tx(ep.summary) : t('card_default_desc'))}</div>
        ${draftText ? `
          <div class="mec-draft-box">
            <div class="between" style="margin-bottom:4px;">
              <span class="text-xs bold" style="color:var(--pc-agent)">${esc(t('send_to_prefix', { target: cleanTarget }))}</span>
              <span class="text-xs muted">${esc(t('edit_by_voice_hint'))}</span>
            </div>
            <div>${esc(draftText)}</div>
          </div>
        ` : ''}
        <div class="between" style="flex-wrap:wrap;gap:8px;padding-top:2px;">
          <div class="row-wrap" style="gap:6px;">
            <button data-mec-dispatch="${esc(ep.id)}" data-mec-agent="codex" class="btn-purple" style="height:29px;padding:0 12px;">${esc(t('btn_ask_codex'))}</button>
            <button data-mec-rewrite="${esc(ep.id)}" class="btn-pill" style="height:29px;">${esc(t('btn_softer_tone'))}</button>
            <button data-go-desk="${esc(ep.id)}" class="btn-pill" style="height:29px;">${esc(t('btn_view_context'))}</button>
          </div>
          <button data-mec-approve="${esc(ep.id)}" class="btn-ink-sm" style="height:30px;padding:0 15px;">${esc(t('btn_confirm_send'))}</button>
        </div>
      </article>
    `
  }

  const headlineSentence = latest ? (tx(latest.headline) + (isEn() ? '.' : '。')) : ''
  const leadHtml = topEp
    ? t('briefing_lead_has_top', { headline: esc(headlineSentence), saved, top: esc(tx(topEp.title)) })
    : t('briefing_lead_clear', { headline: esc(headlineSentence), saved })

  $('stage-body').innerHTML = `
    <div class="mec-core-stage">
      <!-- Tier 1: Live Situational Pulse HUD -->
      <div class="mec-live-hud">
        <div class="row-wrap" style="gap:8px;">
          <span class="mec-hud-pill"><span class="mec-hud-dot"></span><span>${t('hud_filter', { n: saved })}</span></span>
          <span class="mec-hud-pill"><span class="mec-hud-dot verm"></span><span>${t('hud_sandbox', { n: workingSessions.length || 1 })}</span></span>
          <span class="mec-hud-pill"><span>${t('hud_memory', { n: memCount })}</span></span>
        </div>
        ${pending.length > 0 ? `<button data-go-desk="" class="btn-link" style="font-size:12px;">${esc(t('hud_go_tasks', { n: pending.length }))}</button>` : ''}
      </div>

      <!-- Tier 2: Proactive Report + Top 1-2 Priority Cards + Conversation Stream -->
      <div id="chief-scroll" class="mec-stream-scroll">
        <div class="mec-stream-inner">
          <div class="mec-lead-card">
            ${renderLivingAssistantAvatar(44)}
            <div style="flex:1;min-width:0;">
              <div class="between" style="margin-bottom:4px;">
                <div class="row" style="gap:7px;">
                  <strong style="font-size:14.5px;">${esc(t('briefing_title', { name: agentName }))}</strong>
                  ${latest ? `<span class="badge badge-neutral">${esc(tx(latest.tab))}</span>` : ''}
                </div>
                ${latest ? `<button data-open-iss="${esc(latest.id)}" class="btn-link" style="font-size:12px;">${esc(t('read_full_digest'))}</button>` : ''}
              </div>
              <div class="text-sm leading" style="color:var(--pc-ink);">${leadHtml}</div>
            </div>
          </div>

          ${topEp ? renderExpandedDecisionCard(topEp, t('prio_01')) : ''}

          ${secondEp ? (
            ui.expandedFoldEpId === secondEp.id
              ? renderExpandedDecisionCard(secondEp, t('prio_02'))
              : `
                <div class="mec-fold-card" data-mec-expand="${esc(secondEp.id)}">
                  <div class="row" style="gap:8px;min-width:0;">
                    <span class="badge badge-neutral">#02</span>
                    <strong class="truncate" style="font-size:13.5px;">${esc(tx(secondEp.title))}</strong>
                    <span class="text-xs muted truncate">· ${esc(tx(secondEp.person || secondEp.systemOfRecord))}</span>
                  </div>
                  <span class="text-xs bold" style="color:var(--pc-agent);white-space:nowrap;">${esc(t('btn_expand_inline'))}</span>
                </div>
              `
          ) : ''}

          ${restCount > 0 ? `
            <div class="between" style="padding:8px 14px;border-radius:12px;background:var(--sm-surface-2);border:1px solid var(--pc-line);font-size:12px;">
              <span class="muted">${esc(t('rest_items_note', { n: restCount }))}</span>
              <button data-go-desk="" class="btn-link" style="font-weight:700;">${esc(t('rest_items_cta'))}</button>
            </div>
          ` : ''}

          ${stream.map((s) => {
            if (s.type === 'notif') {
              return `
                <div class="chat-row">
                  ${assistantAv(34)}
                  <div class="stack-sm" style="gap:5px;">
                    <div class="row text-xs"><span class="bold">${esc(agentName)}</span><span class="badge badge-neutral">${esc(t('core_reminder', { id: s.n.decisionId }))}</span><span class="muted">${fmtTime(s.n.deliveredAt)}</span></div>
                    <div class="bubble-notice">
                      <div class="text-sm bold">${esc(tx(s.n.reason))}</div>
                      <div class="text-xs mono muted">${esc(t('ref_label', { refs: (s.n.knowledgeRefs || []).map(tx).join(', ') || t('none') }))}</div>
                      <div class="row-wrap">
                        ${s.n.episodeId ? `<button data-go-desk="${esc(s.n.episodeId)}" class="btn-agent">${esc(t('btn_view_item'))}</button>` : ''}
                        <button data-dec="${s.n.decisionId}" class="btn-chip">${esc(t('btn_view_reason'))}</button>
                      </div>
                    </div>
                  </div>
                </div>`
            }
            return `
              <div class="chat-row ${s.r.own ? 'own' : ''}">
                ${s.r.own ? ownerAv(34) : assistantAv(34)}
                <div class="stack-sm" style="gap:4px;align-items:${s.r.own ? 'flex-end' : 'flex-start'}">
                  <div class="row text-xs"><span class="bold">${esc(s.r.own ? ownerDisplayName() : agentName)}</span><span class="muted">${fmtTime(s.r.at)}</span></div>
                  <div class="${s.r.own ? 'bubble-human' : 'bubble-neutral'}">
                    ${esc(tx(s.r.text))}
                    ${s.r.ref ? `<div class="text-xs mono" style="color:var(--pc-agent);margin-top:4px;">${esc(t('ref_short', { ref: tx(s.r.ref) }))}</div>` : ''}
                  </div>
                </div>
              </div>`
          }).join('')}
        </div>
      </div>

      <!-- Tier 3: Unified Super Omnibar -->
      <div class="mec-omnibar-wrap">
        <div class="mec-omnibar">
          <div class="row-wrap" style="gap:6px;">
            ${topEp ? `<button data-qpa="${esc(t('qpa_cmd_codex', { title: topEp.title }))}" class="mec-omni-chip">${esc(t('qpa_codex_top'))}</button>` : ''}
            ${kwChat ? `<button data-qpa="${esc(t('qpa_cmd_sla', { h: nextH }))}" class="mec-omni-chip">${esc(t('qpa_change_sla', { h: nextH }))}</button>` : ''}
            <button data-qpa="${esc(t('qpa_cmd_remember'))}" class="mec-omni-chip">${esc(t('qpa_remember'))}</button>
            <button data-qpa="${esc(t('qpa_cmd_apr'))}" class="mec-omni-chip">${esc(t('qpa_why_apr'))}</button>
          </div>
          <div class="composer-row" style="margin:0;">
            <input id="pa-input" type="text" placeholder="${esc(t('omnibar_placeholder', { name: agentName }))}" />
            <button id="pa-send" class="send-circle">↑</button>
          </div>
        </div>
      </div>
    </div>
  `
  document.querySelectorAll('[data-open-iss]').forEach((b) => { b.onclick = () => openPaper(b.dataset.openIss) })
  document.querySelectorAll('[data-go-desk]').forEach((b) => {
    b.onclick = () => { if (b.dataset.goDesk) ui.selectedId = b.dataset.goDesk; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  })
  document.querySelectorAll('[data-mec-expand]').forEach((b) => {
    b.onclick = () => { ui.expandedFoldEpId = b.dataset.mecExpand; renderAll() }
  })
  document.querySelectorAll('[data-mec-dispatch]').forEach((b) => {
    b.onclick = async () => {
      const ep = ui.data.episodes.find((x) => x.id === b.dataset.mecDispatch)
      await apiPost('/desk/jobs/dispatch', {
        episodeId: b.dataset.mecDispatch,
        episodeTitle: ep?.title || b.dataset.mecDispatch,
        agent: b.dataset.mecAgent || 'codex',
      })
      await refresh()
    }
  })
  document.querySelectorAll('[data-mec-rewrite]').forEach((b) => {
    b.onclick = async () => {
      const ep = ui.data.episodes.find((x) => x.id === b.dataset.mecRewrite)
      if (!ep) return
      const nextText = `辛苦看下，${ep.title.split('·').pop() || '该项'} 我已安排 Codex 做只读预核，确认后第一时间同步结论～`
      await apiPost('/desk/draft', { episodeId: ep.id, text: nextText, feedback: `${agentName} 已原地将草稿调整为温和语气。` })
      await refresh()
    }
  })
  document.querySelectorAll('[data-mec-approve]').forEach((b) => {
    b.onclick = () => {
      const ep = ui.data.episodes.find((x) => x.id === b.dataset.mecApprove)
      if (ep) triggerApprove(ep)
    }
  })
  document.querySelectorAll('[data-dec]').forEach((b) => { b.onclick = () => void openDecisionDrawer(Number(b.dataset.dec)) })
  const send = async (text) => {
    const trimmed = String(text || '').trim()
    if (!trimmed) return
    if (trimmed.startsWith('记住') || trimmed.startsWith('/记住')) {
      await apiPost('/desk/me/memory', { action: 'chat', input: trimmed.replace(/^\//, '') })
    } else {
      await apiPost('/desk/chief/message', { text: trimmed })
    }
    await refresh()
    const sc = $('chief-scroll'); if (sc) sc.scrollTop = sc.scrollHeight
  }
  document.querySelectorAll('[data-qpa]').forEach((b) => { b.onclick = () => void send(b.dataset.qpa) })
  $('pa-send').onclick = () => void send($('pa-input').value)
  $('pa-input').onkeydown = (e) => { if (e.key === 'Enter') void send($('pa-input').value) }
  drawLivingMecCanvases()
}

function openPaper(issueId) {
  ui.selectedIssue = issueId
  renderPaperOverlay()
  $('paper-overlay').classList.remove('hidden')
}

function renderPaperOverlay() {
  $('issue-tabs').innerHTML = ui.data.editions.map((ed) => `
    <button data-iss="${esc(ed.id)}" class="${ui.selectedIssue === ed.id ? 'btn-ink-sm' : 'btn-pill'}">${esc(ed.tab)}${ui.data.readIssues[ed.id] ? ' · 已阅' : ''}</button>
  `).join('')
  document.querySelectorAll('[data-iss]').forEach((b) => { b.onclick = () => { ui.selectedIssue = b.dataset.iss; renderPaperOverlay() } })

  const ed = ui.data.editions.find((e) => e.id === ui.selectedIssue) || ui.data.editions[0]
  if (!ed) return
  const read = Boolean(ui.data.readIssues[ed.id])
  $('paper-sheet').innerHTML = `
    <div class="masthead">
      <div class="text-xs muted" style="letter-spacing:0.2em;text-transform:uppercase;">${esc(t('digest_eyebrow'))}</div>
      <h1 class="serif">${esc(t('digest_title'))}</h1>
      <div class="text-xs muted">${esc(tx(ed.vol))}</div>
    </div>
    <div class="paper-grid">
      <div class="stack-md">
        <div class="stack-sm">
          <div class="text-xs bold" style="color:var(--pc-agent)">${esc(t('digest_lead_tag'))}</div>
          <h2 class="serif" style="margin:0;font-size:22px;line-height:1.35;">${esc(tx(ed.headline))}</h2>
          <p class="text-sm muted leading" style="margin:0;">${esc(tx(ed.lead))}</p>
        </div>

        ${ed.items.length ? `
          <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
            <div class="text-xs bold muted">${esc(t('digest_changes_tag'))}</div>
            ${ed.items.map((it) => `
              <div class="paper-item">
                <div>
                  <span class="badge ${it.group === 'completed' ? 'badge-green' : 'badge-purple'}">${esc(it.group === 'completed' ? (isEn() ? 'Completed' : '已完成') : it.group === 'escalated' ? (isEn() ? 'Escalated' : '需关注') : (isEn() ? 'New' : '新增'))}</span>
                  <span class="text-sm bold" style="margin-left:6px;">${esc(tx(it.conclusion))}</span>
                </div>
                ${it.episodeId ? `<button data-p-desk="${esc(it.episodeId)}" class="btn-link">${esc(t('digest_open_in_tasks'))}</button>` : ''}
              </div>
            `).join('')}
          </div>` : ''}

        <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
          <div class="text-xs bold muted">${esc(t('digest_todo_tag'))}</div>
          ${ed.topPending.length ? ed.topPending.map((it, i) => `
            <div class="paper-item">
              <div>
                <div class="text-sm bold"><span class="serif" style="margin-right:6px;">${i + 1}.</span>${esc(tx(it.title))}</div>
                <div class="text-xs muted" style="margin-top:2px;">${esc(tx(it.meta))}</div>
              </div>
              <div class="row">
                <button data-p-desk="${esc(it.episodeId)}" class="btn-purple">${esc(t('digest_open_in_tasks'))}</button>
                <button data-p-canvas="${esc(it.episodeId)}" class="btn-pill">${esc(t('digest_locate_board'))}</button>
              </div>
            </div>
          `).join('') : `<div class="empty-box">${esc(t('digest_empty_todo'))}</div>`}
        </div>
      </div>

      <aside class="paper-side">
        <div class="stack-sm">
          <div class="text-xs bold muted">${esc(t('digest_quiet_tag'))}</div>
          <ul class="text-xs muted leading" style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;">
            ${ed.quiet.map((q) => `<li>${esc(tx(q))}</li>`).join('')}
          </ul>
        </div>
        <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
          <button id="btn-read-done" class="${read ? 'btn-green' : 'btn-ink'}">${esc(read ? (isEn() ? 'Marked as Read' : '已标记为已读') : (isEn() ? 'Mark as Read' : '标记为已读'))}</button>
        </div>
      </aside>
    </div>
  `
  document.querySelectorAll('[data-p-desk]').forEach((b) => {
    b.onclick = () => { $('paper-overlay').classList.add('hidden'); ui.selectedId = b.dataset.pDesk; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  })
  document.querySelectorAll('[data-p-canvas]').forEach((b) => {
    b.onclick = () => {
      const target = b.dataset.pCanvas
      $('paper-overlay').classList.add('hidden'); ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll()
      setTimeout(() => { const n = document.querySelector(`[data-node-id="${CSS.escape(target)}"]`); if (n) { n.classList.add('pulse-focus'); setTimeout(() => n.classList.remove('pulse-focus'), 2500) } }, 80)
    }
  })
  $('btn-read-done').onclick = async () => {
    await apiPost('/desk/editions/read', { id: ed.id, read: !read })
    await refresh()
    renderPaperOverlay()
  }
}

/* ==================== REAL FEISHU ACCOUNT CHATS ==================== */
async function ensureRoomMessages(roomId) {
  const session = ui.data?.chats?.session
  if (!session || ui.roomLoading[roomId]) return
  ui.roomLoading[roomId] = true
  try {
    const res = await apiGet(`/core/account/chats/${encodeURIComponent(roomId)}/messages?session=${encodeURIComponent(session)}`)
    ui.roomMessages[roomId] = [...(res.items || [])].reverse()
  } catch (err) {
    setBannerError(`读取会话 ${roomId} 失败：${err.message}`)
  } finally {
    ui.roomLoading[roomId] = false
    if (ui.route === `room:${roomId}`) renderRoomStage(roomId)
  }
}

function renderRoomStage(roomId) {
  const room = (ui.data.chats?.items || []).find((r) => r.id === roomId)
  if (!room) { $('stage-body').innerHTML = '<div class="empty-box" style="margin:24px;">会话不可见。</div>'; return }
  const linked = ui.data.episodes.find((e) => e.roomId === roomId && e.status === 'pending')
  const coreMsgs = ui.roomMessages[roomId]
  const simMsgs = (ui.data.simulatedMessages || []).filter((m) => m.roomId === roomId)

  $('stage-header').innerHTML = `
    <div>
      <h1 class="stage-title">${esc(room.name)}</h1>
      <div class="text-xs muted">飞书 · 真实 Core 只读历史与本地草稿（${esc(room.id)}）</div>
    </div>
    <div class="row-wrap">
      ${linked ? `<button id="btn-room-ep" class="btn-purple">${esc(isEn() ? 'Linked open task → Go to Tasks' : '关联待处理事项 → 去待办')}</button>` : ''}
      <button id="btn-room-reload" class="btn-pill">刷新历史</button>
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  const rEp = $('btn-room-ep')
  if (rEp && linked) rEp.onclick = () => { ui.selectedId = linked.id; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  $('btn-room-reload').onclick = () => void ensureRoomMessages(roomId)

  $('stage-body').innerHTML = `
    <div class="chat-col">
      <div class="chat-scroll">
        ${!coreMsgs
          ? '<div class="text-xs muted">正在从本机 Core 加载官方会话历史…</div>'
          : [
              ...coreMsgs.map((m) => `
                <div class="chat-row">
                  ${m.own ? ownerAv(36) : avatarHtml(roomAvatar(room), 36)}
                  <div class="stack-sm" style="gap:4px;">
                    <div class="row text-xs">
                      <span class="bold">${esc(m.name || m.author)}</span>
                      <span class="badge ${m.role === 'bot' ? 'badge-solid-purple' : 'badge-solid-green'}">${m.role === 'bot' ? 'Bot' : 'Human'}</span>
                      <span class="muted">${fmtTime(Date.parse(m.displayTime))}</span>
                    </div>
                    <div class="${m.role === 'bot' ? 'bubble-neutral' : 'bubble-human'}">${esc(m.text ?? `[${m.kind}]`)}</div>
                  </div>
                </div>
              `),
              ...simMsgs.map((m) => `
                <div class="chat-row">
                  ${avatarHtml(roomAvatar(room), 36)}
                  <div class="stack-sm" style="gap:4px;">
                    <div class="row text-xs">
                      <span class="bold">${esc(m.author)}</span>
                      <span class="badge badge-warn">模拟打断消息</span>
                      <span class="muted">${fmtTime(m.at)}</span>
                    </div>
                    <div class="bubble-human" style="border:1px dashed var(--pc-warn);">${esc(m.text)}</div>
                  </div>
                </div>
              `),
            ].join('')}
      </div>
      <div class="chat-foot">
        <div class="row text-xs muted">${ownerAv(18)}<span>发言身份 <strong>${esc(ownerDisplayName())}</strong> · 本地草稿持久化于浏览器 localStorage</span></div>
        <div class="composer-row">
          <input id="room-draft-in" type="text" value="${esc(ui.roomDrafts[roomId] || '')}" placeholder="在此会话保存草稿（切换视图或刷新页面保留）" />
          <span class="send-circle disabled" title="只读草稿模式">↑</span>
        </div>
      </div>
    </div>
  `
  $('room-draft-in').oninput = (e) => { saveDraft(roomId, e.target.value); renderSidebar() }
}

/* ==================== WORKER AGENT EXECUTION THREAD ==================== */
function renderAgentStage(agentId) {
  const ag = AGENTS[agentId]
  if (!ag) return
  const logs = ui.data.agentLogs?.[agentId] ?? []
  const rec = ui.data.episodes.find((e) => e.status === 'pending' && e.suggestedAgent === agentId) || ui.data.episodes.find((e) => e.status === 'pending')
  $('stage-header').innerHTML = `
    <div class="row" style="gap:12px;">
      ${avatarHtml({ img: ag.img }, 38)}
      <div>
        <div class="row"><h1 class="stage-title">${esc(ag.name)}</h1><span class="badge badge-purple">本机 Worker</span></div>
        <div class="text-xs muted">${esc(ag.role)} · ${esc(isEn() ? 'Results update task reply drafts' : '结果自动更新待办回复草稿')}</div>
      </div>
    </div>
    <div class="row-wrap">
      ${rec ? `<button id="btn-run-ag" class="btn-agent">执行：${esc(rec.title.split('·').pop()?.trim())}</button>` : ''}
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  const runBtn = $('btn-run-ag')
  if (runBtn && rec) runBtn.onclick = async () => { await apiPost('/desk/jobs/dispatch', { agent: agentId, episodeId: rec.id, episodeTitle: rec.title }); await refresh() }

  $('stage-body').innerHTML = `
    <div class="desk-detail">
      <div class="detail-inner">
        <div class="panel-neutral text-xs muted leading">
          <strong>阶段 1 说明：</strong>此处模拟 SupaMec 既有的 <code>LocalAgentJob</code> 只读备料通道，绑定真实 Core 义务 ID 与上下文版本号 <code>contextRev</code>。收到新消息时自动标为「已过期」，状态完结仍以记录系统实查为准。
        </div>
        ${logs.map((l) => `
          <div class="panel-card">
            <div class="between text-xs">
              <span class="bold">${esc(l.title)}</span>
              <span class="badge ${l.status === 'done' ? 'badge-green' : l.status === 'running' ? 'badge-purple' : l.status === 'stale' ? 'badge-warn' : 'badge-neutral'}">
                ${l.status === 'done' ? '已完成 · 已回填草稿' : l.status === 'running' ? '运行中…' : l.status === 'stale' ? '输入已过期' : '待命'}
              </span>
            </div>
            <div class="text-xs muted leading">${esc(l.detail)}</div>
            <div class="between text-xs muted">
              <span class="mono">${fmtTime(l.at)} · rev.${l.boundRev}</span>
              ${l.episodeId ? `<button data-ag-ep="${esc(l.episodeId)}" class="btn-link">${esc(isEn() ? 'Open in Tasks →' : '回待办查看 →')}</button>` : ''}
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `
  document.querySelectorAll('[data-ag-ep]').forEach((b) => {
    b.onclick = () => { ui.identity = 'me'; ui.selectedId = b.dataset.agEp; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  })
}

/* ==================== REAL EVIDENCE DRAWERS ==================== */
async function openObservationDrawer(oblId, obsId) {
  $('drawer-title').textContent = `业务查证 #${obsId}`
  $('drawer-sub').textContent = '来自本机 Core /api/obligations/.../observations'
  $('drawer-body').innerHTML = '<div class="text-xs muted">读取中…</div>'
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/obligations/${oblId}/observations/${obsId}`)
    $('drawer-body').innerHTML = `
      <div class="badge badge-green">SoR 实时查证 · ${esc(d.capability)}</div>
      <div class="text-xs muted mono">实体：${esc(d.entity)}</div>
      <div class="text-xs muted">观测时间：${fmtTime(d.observedAt)} · 核验时间：${fmtTime(d.checkedAt)}</div>
      <div class="stack-sm">
        ${(d.fields || []).map((f) => `<div class="kv-row"><span class="muted">${esc(f.label?.zh || f.key)}</span><span class="bold mono">${esc(typeof f.value === 'boolean' ? (f.value ? '是' : '否') : f.value)}</span></div>`).join('')}
      </div>
    `
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">读取失败：${esc(err.message)}</div>`
  }
}

async function openMessageDrawer(oblId, eventRef) {
  $('drawer-title').textContent = '原对话定位'
  $('drawer-sub').textContent = '来自本机 Core /api/obligations/.../message'
  $('drawer-body').innerHTML = '<div class="text-xs muted">读取中…</div>'
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/obligations/${oblId}/message?event=${encodeURIComponent(eventRef)}`)
    $('drawer-title').textContent = `原对话 · ${d.title}`
    $('drawer-body').innerHTML = (d.items || []).map((m) => {
      const hit = m.id === d.focus
      return `
        <div class="msg-anchor ${hit ? 'hit' : ''}">
          <div class="between text-xs muted"><span class="bold" style="color:var(--pc-ink)">${esc(m.name)}</span><span>${fmtTime(m.at)}</span></div>
          <div class="text-sm">${esc(m.text)}</div>
          ${hit ? '<div class="text-xs bold" style="color:var(--pc-agent)">▲ 当前引用锚点</div>' : ''}
        </div>
      `
    }).join('')
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">读取失败：${esc(err.message)}</div>`
  }
}

async function openDecisionDrawer(decId) {
  $('drawer-title').textContent = `判断依据 #${decId}`
  $('drawer-sub').textContent = '来自本机 Core /api/decisions'
  $('drawer-body').innerHTML = '<div class="text-xs muted">读取中…</div>'
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/decisions/${decId}`)
    $('drawer-body').innerHTML = `
      <div class="kv-row"><span class="muted">项目</span><span class="bold">${esc(d.project)}</span></div>
      <div class="kv-row"><span class="muted">决定</span><span class="bold">${esc(d.choice)}</span></div>
      <div class="kv-row"><span class="muted">判断时间</span><span class="mono">${fmtTime(d.asOf)}</span></div>
      <div class="panel-neutral text-xs leading">${esc(d.reason)}</div>
      <div class="text-xs bold">知识引用</div>
      ${(d.knowledgeRefs || []).map((k) => `<div class="kv-row"><span class="mono">${esc(k)}</span></div>`).join('') || '<div class="text-xs muted">无</div>'}
      <div class="text-xs bold">${esc(isEn() ? 'Original Sources' : '原文与来源引用')}</div>
      ${(d.evidenceRefs || []).map((e) => `<div class="kv-row"><span class="mono truncate">${esc(e)}</span></div>`).join('') || '<div class="text-xs muted">无</div>'}
    `
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">读取失败：${esc(err.message)}</div>`
  }
}

/* ==================== REAL E3 RULE DRY-RUN & MANAGER ==================== */
async function openRuleModal(originId) {
  $('rule-modal-body').innerHTML = '<div class="text-xs muted">正在向 Core 请求规则提案…</div>'
  $('modal-rule').classList.remove('hidden')
  try {
    const proposal = await apiGet(`/core/obligations/${originId}/rule`)
    const selected = new Set(proposal.conditions.map((c, i) => (c.selected ? i : -1)).filter((i) => i >= 0))
    ui.ruleState = { originId, proposal, selected, dryRun: null, ack: new Set(), busy: false, error: '' }
    await runRuleDryRun()
  } catch (err) {
    $('rule-modal-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">无法获取规则提案：${esc(err.message)}</div>`
  }
}

async function runRuleDryRun() {
  const rs = ui.ruleState
  if (!rs) return
  const leaves = rs.proposal.conditions.filter((_, i) => rs.selected.has(i)).map((c) => c.leaf)
  if (!leaves.length) { rs.dryRun = null; rs.error = '至少保留 1 条条件。'; renderRuleModal(); return }
  rs.busy = true; rs.error = ''; renderRuleModal()
  try {
    const dr = await apiPost('/core/rules/dry-run', { origin: rs.originId, predicate: { all: leaves } })
    rs.dryRun = dr
    rs.ack = new Set((dr.affected || []).map((a) => a.id))
  } catch (err) {
    rs.error = err.message
  } finally {
    rs.busy = false
    renderRuleModal()
  }
}

function renderRuleModal() {
  const rs = ui.ruleState
  if (!rs) return
  const dr = rs.dryRun
  const allAcked = dr && (dr.affected || []).every((a) => rs.ack.has(a.id))
  $('rule-modal-body').innerHTML = `
    <div class="text-xs bold">选择匹配条件（实时调用 Core /api/rules/dry-run）</div>
    <div class="stack-sm" style="gap:6px;">
      ${rs.proposal.conditions.map((c, i) => `
        <label class="check-row">
          <input type="checkbox" data-rc="${i}" ${rs.selected.has(i) ? 'checked' : ''} />
          <span>${esc(c.label)}</span>
        </label>
      `).join('')}
    </div>
    ${rs.error ? `<div class="text-xs" style="color:var(--pc-danger)">${esc(rs.error)}</div>` : ''}
    ${rs.busy ? '<div class="text-xs muted">正在干跑最近 7 天记录…</div>' : dr ? `
      <div class="panel-neutral text-xs stack-sm" style="gap:6px;">
        <div class="bold">${esc(dr.description)}</div>
        <div class="muted">共扫描 ${dr.total} 条 · 将一并忽略 ${(dr.affected || []).length} 条未结事项 · proof <span class="mono">${esc(dr.proof.slice(0, 10))}</span></div>
        ${(dr.affected || []).map((a) => `
          <label class="check-row" style="background:#fff;">
            <input type="checkbox" data-rack="${esc(a.id)}" ${rs.ack.has(a.id) ? 'checked' : ''} />
            <span>${esc(a.title)}</span>
          </label>
        `).join('')}
      </div>
    ` : ''}
    <div class="modal-foot">
      <button id="r-cancel" class="btn-pill">取消</button>
      <button id="r-activate" ${!dr || rs.busy || !allAcked ? 'disabled' : ''} class="btn-ink">启用规则（写入 Core）</button>
    </div>
  `
  document.querySelectorAll('[data-rc]').forEach((cb) => {
    cb.onchange = () => {
      const i = Number(cb.dataset.rc)
      if (cb.checked) rs.selected.add(i); else rs.selected.delete(i)
      void runRuleDryRun()
    }
  })
  document.querySelectorAll('[data-rack]').forEach((cb) => {
    cb.onchange = () => {
      if (cb.checked) rs.ack.add(cb.dataset.rack); else rs.ack.delete(cb.dataset.rack)
      renderRuleModal()
    }
  })
  $('r-cancel').onclick = () => $('modal-rule').classList.add('hidden')
  $('r-activate').onclick = async () => {
    rs.busy = true; renderRuleModal()
    try {
      await apiPost('/core/rules', {
        requestId: uuid(),
        origin: rs.originId,
        predicate: dr.predicate,
        proof: dr.proof,
        acknowledged: [...rs.ack],
      })
      $('modal-rule').classList.add('hidden')
      await refresh()
    } catch (err) {
      rs.busy = false; rs.error = err.message; renderRuleModal()
    }
  }
}

function openRulesManager() {
  const rules = ui.data.rules || []
  $('rules-list-body').innerHTML = rules.length
    ? rules.map((r) => `
        <div class="panel-card" style="padding:12px 14px;gap:8px;">
          <div class="between text-xs">
            <span class="bold">${esc(r.description)}</span>
            <span class="badge ${r.status === 'active' ? 'badge-green' : 'badge-neutral'}">${r.status === 'active' ? '生效中' : '已停用'}</span>
          </div>
          <div class="between text-xs muted">
            <span>已忽略 ${r.effects} 项 · v${r.version}</span>
            <div class="row">
              ${r.status === 'active' ? `<button data-rdis="${esc(r.id)}" data-rver="${r.version}" class="btn-pill">停用</button>` : ''}
              <button data-rdel="${esc(r.id)}" data-rver="${r.version}" class="btn-outline-danger">删除</button>
            </div>
          </div>
        </div>
      `).join('')
    : `<div class="empty-box">${esc(isEn() ? 'No active mute rules yet. Click "Mute similar…" on any task to create one.' : '暂无已启用过滤规则。可在任意待办事项中点「以后这类少提醒…」创建。')}</div>`
  $('modal-rules-list').classList.remove('hidden')
  document.querySelectorAll('[data-rdis]').forEach((b) => {
    b.onclick = async () => {
      await apiPost(`/core/rules/${b.dataset.rdis}/disable`, { requestId: uuid(), baseVersion: Number(b.dataset.rver) })
      await refresh(); openRulesManager()
    }
  })
  document.querySelectorAll('[data-rdel]').forEach((b) => {
    b.onclick = async () => {
      await apiPost(`/core/rules/${b.dataset.rdel}/delete`, { requestId: uuid(), baseVersion: Number(b.dataset.rver) })
      await refresh(); openRulesManager()
    }
  })
}

function openInfoModal(title, html) {
  $('info-title').textContent = title
  $('info-body').innerHTML = html
  $('modal-info').classList.remove('hidden')
}

/* ==================== VS CODE COLOR THEME QUICK PICK (⌘K ⌘T · LIVE PREVIEW & ESC ROLLBACK) ==================== */
const themePickerState = {
  open: false,
  query: '',
  focusIdx: 0,
}

function closeThemeQuickPick(commitId = null) {
  const modal = $('modal-theme-picker')
  if (!modal || modal.classList.contains('hidden')) return
  themePickerState.open = false
  $('btn-dock-theme')?.classList.remove('active')
  if (commitId) {
    const applied = themeEngine.commitTheme(commitId)
    meCtrl?.notifyThemeCommitted?.(`颜色主题已切换为：${applied.name}`)
  } else {
    themeEngine.cancelPreview()
  }
  modal.classList.add('hidden')
  modal.innerHTML = ''
}

function openThemeQuickPick() {
  $('modal-palette')?.classList.add('hidden')
  const modal = $('modal-theme-picker')
  if (!modal) return
  const st = themeEngine.getState()
  themePickerState.open = true
  themePickerState.query = ''
  const ordered = buildOrderedThemes('')
  const curIdx = ordered.findIndex((x) => x.id === st.committedId)
  themePickerState.focusIdx = curIdx >= 0 ? curIdx : 0
  $('btn-dock-theme')?.classList.add('active')
  modal.classList.remove('hidden')
  renderThemeQuickPick(true)
}

function buildOrderedThemes(query) {
  const q = String(query || '').trim().toLowerCase()
  const all = themeEngine.getAllThemes().filter((t) =>
    !q ||
    t.name.toLowerCase().includes(q) ||
    t.id.toLowerCase().includes(q) ||
    (t.subtitle || '').toLowerCase().includes(q) ||
    (isThemeHighContrast(t) ? 'high contrast 高对比' : isThemeDark(t) ? 'dark 深色 暗色' : 'light 浅色 亮色').includes(q)
  )
  const lights = all.filter((t) => !isThemeDark(t) && !isThemeHighContrast(t))
  const darks = all.filter((t) => isThemeDark(t) && !isThemeHighContrast(t))
  const hcs = all.filter((t) => isThemeHighContrast(t))
  return [...lights, ...darks, ...hcs]
}

function renderThemeQuickPick(focusInput = false) {
  const modal = $('modal-theme-picker')
  if (!modal || !themePickerState.open) return
  const st = themeEngine.getState()
  const list = buildOrderedThemes(themePickerState.query)
  if (themePickerState.focusIdx >= list.length) themePickerState.focusIdx = Math.max(0, list.length - 1)

  const renderGroup = (items, title, tagText) => {
    if (!items.length) return ''
    return `
      <div class="vsc-qp-group"><span>${esc(title)}</span><span>${esc(tagText)}</span></div>
      ${items.map((tItem) => {
        const idx = list.indexOf(tItem)
        const focused = idx === themePickerState.focusIdx
        const committed = tItem.id === st.committedId
        const stops = compileThemeVars(tItem, st.customizations).previewStops
        return `
          <button type="button" data-qp-theme="${esc(tItem.id)}" data-qp-idx="${idx}" class="vsc-qp-item ${focused ? 'focused' : ''}">
            <div class="row" style="gap:10px;min-width:0;flex:1">
              <span class="vsc-qp-swatches" aria-hidden="true">
                ${stops.slice(0, 5).map((col) => `<span style="background:${esc(col)}"></span>`).join('')}
              </span>
              <div style="min-width:0;flex:1">
                <div class="row" style="gap:6px">
                  <span class="bold truncate" style="font-size:13px">${esc(tx(tItem.name))}</span>
                  ${committed ? `<span class="badge badge-green" style="font-size:10px;padding:1px 6px">${esc(t('qp_active_badge'))}</span>` : ''}
                  ${!tItem.builtin ? '<span class="badge badge-purple" style="font-size:10px;padding:1px 6px">JSON</span>' : ''}
                </div>
                <div class="text-xs muted truncate" style="margin-top:1px">${esc(tx(tItem.subtitle || tItem.id))}</div>
              </div>
            </div>
            <span class="mono text-xs muted" style="flex-shrink:0">${esc(tItem.uiTheme || tItem.type)}</span>
          </button>
        `
      }).join('')}
    `
  }

  const lights = list.filter((tItem) => !isThemeDark(tItem) && !isThemeHighContrast(tItem))
  const darks = list.filter((tItem) => isThemeDark(tItem) && !isThemeHighContrast(tItem))
  const hcs = list.filter((tItem) => isThemeHighContrast(tItem))

  modal.innerHTML = `
    <div class="vsc-theme-picker" id="vsc-theme-dialog">
      <div class="vsc-qp-head">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--pc-agent);flex-shrink:0"><circle cx="13.5" cy="6.5" r="1" fill="currentColor"/><circle cx="17.5" cy="10.5" r="1" fill="currentColor"/><circle cx="8.5" cy="7.5" r="1" fill="currentColor"/><circle cx="6.5" cy="12.5" r="1" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9Z"/></svg>
        <input id="vsc-qp-search" class="vsc-qp-input" type="text" value="${esc(themePickerState.query)}" placeholder="${esc(t('qp_search_ph'))}" />
        <kbd>Esc</kbd>
      </div>
      <div class="vsc-qp-hint">
        <span>${esc(t('qp_hint_left'))}</span>
        <span>${esc(t('qp_hint_right'))}</span>
      </div>
      <div class="vsc-qp-list" id="vsc-qp-list">
        ${list.length
          ? renderGroup(lights, t('qp_group_light'), 'vs') +
            renderGroup(darks, t('qp_group_dark'), 'vs-dark') +
            renderGroup(hcs, t('qp_group_hc'), 'hc-black')
          : '<div class="empty-box" style="margin:10px">No matching theme</div>'
        }
      </div>
      <div class="vsc-qp-foot">
        <label class="row" style="gap:6px;cursor:pointer">
          <input id="vsc-qp-auto" type="checkbox" ${st.settings.autoDetectColorScheme ? 'checked' : ''} style="accent-color:var(--pc-agent)" />
          <span>${esc(t('qp_auto_os'))}</span>
        </label>
        <button type="button" id="vsc-qp-open-studio" class="btn-link">${esc(t('qp_import_link'))}</button>
      </div>
    </div>
  `

  const inp = $('vsc-qp-search')
  if (inp) {
    if (focusInput) {
      inp.focus()
      inp.setSelectionRange(inp.value.length, inp.value.length)
    }
    inp.oninput = () => {
      themePickerState.query = inp.value
      themePickerState.focusIdx = 0
      const nextList = buildOrderedThemes(themePickerState.query)
      if (nextList[0]) themeEngine.previewTheme(nextList[0].id)
      renderThemeQuickPick(true)
    }
    inp.onkeydown = (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (!list.length) return
        themePickerState.focusIdx = (themePickerState.focusIdx + 1) % list.length
        themeEngine.previewTheme(list[themePickerState.focusIdx].id)
        syncQuickPickFocusDom()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (!list.length) return
        themePickerState.focusIdx = (themePickerState.focusIdx - 1 + list.length) % list.length
        themeEngine.previewTheme(list[themePickerState.focusIdx].id)
        syncQuickPickFocusDom()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        const picked = list[themePickerState.focusIdx]
        if (picked) closeThemeQuickPick(picked.id)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeThemeQuickPick(null)
      }
    }
  }

  function syncQuickPickFocusDom() {
    modal.querySelectorAll('[data-qp-idx]').forEach((el) => {
      const active = Number(el.dataset.qpIdx) === themePickerState.focusIdx
      el.classList.toggle('focused', active)
      if (active) el.scrollIntoView({ block: 'nearest' })
    })
  }

  modal.querySelectorAll('[data-qp-theme]').forEach((btn) => {
    btn.onmouseenter = () => {
      const idx = Number(btn.dataset.qpIdx)
      themePickerState.focusIdx = idx
      themeEngine.previewTheme(btn.dataset.qpTheme)
      modal.querySelectorAll('[data-qp-idx]').forEach((el) => {
        el.classList.toggle('focused', Number(el.dataset.qpIdx) === idx)
      })
    }
    btn.onclick = () => closeThemeQuickPick(btn.dataset.qpTheme)
  })

  $('vsc-qp-auto')?.addEventListener('change', (e) => {
    themeEngine.updateSettings({ autoDetectColorScheme: Boolean(e.target.checked) })
    renderThemeQuickPick(true)
  })
  $('vsc-qp-open-studio')?.addEventListener('click', () => {
    closeThemeQuickPick(themeEngine.getActiveThemeId())
    meCtrl.openSettingsModal('appearance')
  })
  modal.onclick = (e) => {
    if (e.target === modal) closeThemeQuickPick(null)
  }
}

function openPalette() {
  const curTheme = themeEngine.getActiveTheme()
  const aName = assistantDisplayName()
  const cmds = [
    { label: t('cmd_theme', { name: tx(curTheme.name) }), hint: '⌘K ⌘T', kw: 'theme color dark light 主题 换肤 颜色 深色 浅色', fn: () => { openThemeQuickPick() } },
    { label: t('cmd_lang_toggle'), hint: '🌐', kw: 'language english chinese 语言 英文 中文 i18n', fn: () => { toggleLanguage(); renderAll() } },
    { label: t('cmd_mobile'), hint: '📱', kw: 'mobile phone ios 手机 移动 随身', fn: () => { window.location.href = '/mobile' } },
    { label: t('cmd_theme_json'), hint: '⌘,', kw: 'theme json vscode appearance 外观 导入 自定义', fn: () => { meCtrl.openSettingsModal('appearance') } },
    { label: t('cmd_me_space'), hint: '⌘0', kw: 'me space 我', fn: () => { meCtrl.toggleMeStage() } },
    { label: t('cmd_pages'), hint: '↵', kw: 'pages files 看板 文档', fn: () => { meCtrl.openMeStage('pages') } },
    { label: t('cmd_routines'), hint: '↵', kw: 'routines 自动任务', fn: () => { meCtrl.openMeStage('routines') } },
    { label: t('cmd_skills'), hint: '↵', kw: 'skills agent 技能 模板', fn: () => { meCtrl.openMeStage('skills') } },
    { label: t('cmd_conns'), hint: '↵', kw: 'connectors 连接 应用', fn: () => { meCtrl.openMeStage('connectors') } },
    { label: t('cmd_memory'), hint: '↵', kw: 'memory soul 记忆 偏好', fn: () => { meCtrl.openMeStage('memory') } },
    { label: t('cmd_tasks_list'), hint: '⌘1', kw: 'tasks list 待办 列表', fn: () => { ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() } },
    { label: t('cmd_tasks_board'), hint: '⌘2', kw: 'board canvas 关联看板', fn: () => { ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll() } },
    { label: t('cmd_mec_home', { name: aName }), hint: '⌘3', kw: 'mec chief personal agent', fn: () => { ui.route = 'chief'; ui.chiefUnread = false; renderAll() } },
    { label: t('cmd_profile'), hint: '↵', kw: 'avatar profile 头像 名字', fn: () => { meCtrl.openProfileModal('me') } },
    { label: t('cmd_vault'), hint: '↵', kw: 'vault 凭证 密钥', fn: () => { meCtrl.openSettingsModal('vault') } },
    { label: t('cmd_settings'), hint: '⌘,', kw: 'settings 设置', fn: () => { meCtrl.openSettingsModal('general') } },
    { label: t('cmd_toggle_rail'), hint: '⌘⇧B', kw: 'dock rail 左轨', fn: () => { rtCtrl.toggleDockCollapse() } },
  ]
  $('palette-input').placeholder = t('palette_placeholder', { name: aName })
  const paintCmds = (filter = '') => {
    const q = filter.trim().replace(/^>\s*/, '').toLowerCase()
    const matched = cmds
      .map((c, idx) => ({ ...c, idx }))
      .filter((c) => !q || c.label.toLowerCase().includes(q) || (c.kw || '').toLowerCase().includes(q))
    $('palette-list').innerHTML = matched.map((c) =>
      `<button data-pcmd="${c.idx}" class="palette-btn"><span>${esc(c.label)}</span><span class="mono muted">${esc(c.hint || '↵')}</span></button>`
    ).join('')
    $('palette-list').querySelectorAll('[data-pcmd]').forEach((b) => {
      b.onclick = async () => { $('modal-palette').classList.add('hidden'); await cmds[Number(b.dataset.pcmd)].fn() }
    })
    return matched
  }
  $('palette-input').value = ''
  paintCmds('')
  $('palette-input').oninput = () => paintCmds($('palette-input').value)
  $('modal-palette').dataset.matchedFirst = '0'
  $('modal-palette').classList.remove('hidden')
  $('palette-input').focus()
}

/* ==================== GLOBAL BINDINGS ==================== */
const btnPalette = $('btn-palette')
if (btnPalette) btnPalette.onclick = openPalette
$('palette-input').onkeydown = async (e) => {
  if (e.key === 'Enter' && $('palette-input').value.trim()) {
    const text = $('palette-input').value.trim()
    $('modal-palette').classList.add('hidden')
    await apiPost('/desk/chief/message', { text })
    ui.route = 'chief'; ui.chiefUnread = false
    await refresh()
  }
}
$('modal-palette').onclick = (e) => { if (e.target === $('modal-palette')) $('modal-palette').classList.add('hidden') }
$('drawer-close').onclick = () => $('source-drawer').classList.add('hidden')
$('paper-close').onclick = () => $('paper-overlay').classList.add('hidden')
$('paper-overlay').onclick = (e) => { if (e.target === $('paper-overlay')) $('paper-overlay').classList.add('hidden') }
$('rule-close').onclick = () => $('modal-rule').classList.add('hidden')
$('rules-list-close').onclick = () => $('modal-rules-list').classList.add('hidden')
$('info-close').onclick = () => $('modal-info').classList.add('hidden')
$('merge-cancel').onclick = () => { ui.mergePair = null; $('modal-merge').classList.add('hidden') }
$('merge-confirm').onclick = async () => {
  if (ui.mergePair) { await apiPost('/desk/episodes/merge', ui.mergePair); ui.mergePair = null }
  $('modal-merge').classList.add('hidden')
  await refresh()
}
$('btn-unfreeze').onclick = async () => { await apiPost('/desk/outbound/stop', { frozen: false }); await refresh() }
$('btn-privacy-off').onclick = () => { ui.privacy = false; $('stage-wrap').classList.remove('privacy-blur'); $('privacy-veil').classList.add('hidden') }
$('undo-btn').onclick = () => clearUndo(true)

$('btn-dock-lang')?.addEventListener('click', () => {
  toggleLanguage()
  renderAll()
})
$('btn-dock-theme')?.addEventListener('click', () => {
  if (themePickerState.open) closeThemeQuickPick(null)
  else openThemeQuickPick()
})
onLanguageChange(() => {
  renderAll()
})

let meCtrl = null
const rtCtrl = createRuntimeController({
  $, ui, esc, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, openInfoModal, avatarHtml,
  onDockCollapseChange: (collapsed) => meCtrl?.syncDockCollapsedFromRail(collapsed),
})
meCtrl = createMeController({
  $, ui, esc, uuid, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, showUndo, openPaper, bindStageChrome, rtCtrl,
  themeEngine, openThemeQuickPick,
})
meCtrl.applyInitialDockPref()

let cmdKChordUntil = 0
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey
  if (themePickerState.open && e.key === 'Escape') {
    e.preventDefault()
    closeThemeQuickPick(null)
    return
  }
  // Authentic VS Code Chord: ⌘K followed by ⌘T (or T while palette open with empty input), plus ⌘⇧T shortcut
  if ((Date.now() < cmdKChordUntil || !$('modal-palette').classList.contains('hidden')) && mod && e.key.toLowerCase() === 't') {
    e.preventDefault()
    cmdKChordUntil = 0
    openThemeQuickPick()
    return
  }
  if (mod && e.shiftKey && e.key.toLowerCase() === 't') {
    e.preventDefault()
    openThemeQuickPick()
    return
  }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); rtCtrl.toggleDockCollapse() }
  else if (e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); rtCtrl.focusSlotByNumber(Number(e.key)) }
  else if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); cmdKChordUntil = Date.now() + 2200; openPalette() }
  else if (mod && e.key === ',') { e.preventDefault(); meCtrl.openSettingsModal() }
  else if (mod && e.key === '0') { e.preventDefault(); meCtrl.toggleMeStage() }
  else if (mod && e.key === '1') { e.preventDefault(); ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  else if (mod && e.key === '2') { e.preventDefault(); ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll() }
  else if (mod && e.key === '3') { e.preventDefault(); ui.route = 'chief'; ui.chiefUnread = false; renderAll() }
  else if (mod && e.key === 'Enter' && ui.route === 'desk' && ui.deskSub === 'queue') {
    e.preventDefault()
    const ep = ui.data?.episodes?.find((x) => x.id === ui.selectedId)
    if (ep && ep.status === 'pending' && !ep.staleReason) triggerApprove(ep)
  } else if (e.key === 'Escape') {
    $('modal-palette').classList.add('hidden')
    $('source-drawer').classList.add('hidden')
    $('paper-overlay').classList.add('hidden')
    $('modal-rule').classList.add('hidden')
    $('modal-rules-list').classList.add('hidden')
    $('modal-merge').classList.add('hidden')
    $('modal-info').classList.add('hidden')
    meCtrl.closeProfileModal()
    meCtrl.closeSettingsModal()
    rtCtrl.closeModals()
    const ep = $('edge-pop'); if (ep) ep.classList.add('hidden')
  }
})
window.addEventListener('resize', () => { if (ui.data && ui.route === 'desk' && ui.deskSub === 'queue') renderDeskQueue() })

await refresh()
const bootBar = document.getElementById('mec-boot-bar')
const bootSplash = document.getElementById('mec-boot-splash')
if (bootBar) bootBar.style.width = '100%'
if (bootSplash) {
  bootSplash.style.pointerEvents = 'none'
  setTimeout(() => {
    bootSplash.style.opacity = '0'
    bootSplash.style.transform = 'scale(1.015)'
    setTimeout(() => bootSplash.remove(), 340)
  }, 180)
}
connectSse()
