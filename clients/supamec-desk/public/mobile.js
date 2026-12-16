/* SupaMec Mobile Companion (iOS Thumb-Zone Ergonomics × Ligne Claire × VS Code Theme Engine × Full i18n)
 * Connected live to local Core & Desk overlay (/desk/bootstrap, /core/events, etc.)
 * Shares localStorage VS Code Themes & Language (zh / en / system) with Desktop
 */

import { createThemeEngine, compileThemeVars, isThemeDark, isThemeHighContrast } from './theme-engine.js'
import { t, tx, isEn, toggleLanguage, setLanguageMode, getLanguageMode, onLanguageChange } from './i18n.js'

const themeEngine = createThemeEngine()
const $ = (id) => document.getElementById(id)

const params = new URLSearchParams(window.location.search)
const mui = {
  data: null,
  tab: 'chief',          // 'chief' (#1 Mec) | 'desk' (#2 待办/Tasks) | 'runtime' (#3 运行环境/Runtimes) | 'me' (#4 我/Me)
  deskSub: 'queue',      // 'queue' | 'graph' | 'feishu'
  queueMode: 'leverage', // 'leverage' | 'quick' | 'deadline'
  meSub: 'themes',       // 'themes' | 'memory' | 'connectors' | 'pages'
  bare: params.get('bare') === '1' || params.get('fullscreen') === '1',
  renaming: false,
  expandedSecond: false,
  openDiffTurnId: null,
  sseLive: true,
  roomMessages: {},
  pollTimer: null,
  undoTimer: null,
  undoAction: null,
  toastTimer: null,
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
  return new Date(ms).toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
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

function showToast(msg) {
  const el = $('m-toast')
  if (!el) return
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(mui.toastTimer)
  mui.toastTimer = setTimeout(() => el.classList.add('hidden'), 2400)
}

function showUndo(text, onCommit, seconds = 5) {
  clearUndo(false)
  const box = $('m-undo-toast')
  const txt = $('m-undo-text')
  const bar = $('m-undo-bar')
  const uBtn = $('m-undo-btn')
  if (!box || !txt || !bar) return
  if (uBtn) uBtn.textContent = t('btn_undo')
  txt.textContent = `${text} (${seconds}s)`
  bar.style.width = '100%'
  box.classList.remove('hidden')
  const start = Date.now()
  const total = seconds * 1000
  mui.undoAction = { onCommit }
  mui.undoTimer = setInterval(() => {
    const left = Math.max(0, total - (Date.now() - start))
    bar.style.width = `${(left / total) * 100}%`
    txt.textContent = `${text} (${Math.ceil(left / 1000)}s)`
    if (left <= 0) {
      clearInterval(mui.undoTimer)
      mui.undoTimer = null
      box.classList.add('hidden')
      const fn = mui.undoAction?.onCommit
      mui.undoAction = null
      if (fn) void fn()
    }
  }, 100)
}

function clearUndo(canceledByUser = true) {
  if (mui.undoTimer) {
    clearInterval(mui.undoTimer)
    mui.undoTimer = null
  }
  $('m-undo-toast')?.classList.add('hidden')
  mui.undoAction = null
  if (canceledByUser) showToast(t('toast_undone'))
}

function assistantName() {
  return mui.data?.me?.profile?.assistantName || 'Mec'
}

function ownerName() {
  return tx(mui.data?.me?.profile?.name || t('me_short'))
}

function assistantAvatarHtml(size = 38, animated = false) {
  const p = mui.data?.me?.profile || {}
  if (p.assistantAvatarKind === 'data' && p.assistantAvatarDataUrl) {
    return `<img src="${esc(p.assistantAvatarDataUrl)}" alt="${esc(assistantName())}" class="m-av" style="width:${size}px;height:${size}px" />`
  }
  const asset = p.assistantAvatarAsset || 'supamec'
  if (animated && (asset === 'supamec' || asset === 'hermes')) {
    const px = size * 2
    return `<canvas class="m-live-canvas" width="${px}" height="${px}" style="width:${size}px;height:${size}px;border-radius:999px;background:var(--sm-surface-1);border:1.5px solid var(--pc-ink);position:relative;z-index:2"></canvas>`
  }
  return `<img src="/assets/${esc(asset)}.png" alt="${esc(assistantName())}" class="m-av" style="width:${size}px;height:${size}px" />`
}

function ownerAvatarHtml(size = 34) {
  const p = mui.data?.me?.profile || {}
  if (p.avatarKind === 'data' && p.avatarDataUrl) {
    return `<img src="${esc(p.avatarDataUrl)}" alt="${esc(ownerName())}" class="m-av" style="width:${size}px;height:${size}px" />`
  }
  const rawCh = p.avatarText || p.name || '我'
  const ch = (isEn() && rawCh === '我') ? 'Me' : [...String(rawCh)].slice(0, 1).join('') || t('me_short')
  const col = /^#[0-9a-fA-F]{6}$/.test(p.avatarColor || '') ? p.avatarColor : '#0f766e'
  return `<span class="m-av-mono" style="width:${size}px;height:${size}px;background:${esc(col)};font-size:${Math.round(size * (ch.length > 1 ? 0.36 : 0.42))}px">${esc(ch)}</span>`
}

function cliSpriteSrc(preset) {
  if (preset === 'codex') return '/sprites/codex-cut.png'
  if (preset === 'claude') return '/sprites/claude-cut.png'
  if (preset === 'opencode') return '/sprites/opencode-cut.svg'
  return '/sprites/supamec-cut.png'
}

/* ==================== 16-FRAME ANIMATED MEC SPRITE & LIVE TICKER ==================== */
let mecSheet = null
let spriteFrame = 0
let pulseIdx = 0
{
  const img = new Image()
  img.src = '/sprites/supamec-sheet.png'
  img.onload = () => { mecSheet = img; drawMecCanvases() }
}

function drawMecCanvases() {
  if (!mecSheet) return
  const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const f = reduced ? 0 : spriteFrame % 16
  const fw = mecSheet.naturalWidth / 16
  const fh = mecSheet.naturalHeight
  document.querySelectorAll('canvas.m-live-canvas').forEach((cv) => {
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, cv.width, cv.height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(mecSheet, f * fw, 0, fw, fh, 0, 0, cv.width, cv.height)
  })
}

function buildPulseLines() {
  const d = mui.data
  if (!d) return [t('boot_greeting')]
  const saved = Math.max(12, (d.meta?.mergedSaved || 1) + 14)
  const blk = (d.runtime?.sessions || []).find((s) => s.status === 'blocked' || s.ptyNeedsOtp)
  const memCnt = d.me?.memorySentences?.length || 6
  return [
    t('pulse_filter', { n: saved }),
    blk ? t('pulse_subagent', { title: tx(blk.title) }) : t('pulse_sandbox_ready'),
    t('pulse_memory', { n: memCnt }),
  ]
}

setInterval(() => {
  if (document.hidden) return
  spriteFrame = (spriteFrame + 1) % 16
  drawMecCanvases()
}, 125)

setInterval(() => {
  if (document.hidden || !mui.data) return
  pulseIdx = (pulseIdx + 1) % 3
  const el = $('m-pulse-ticker')
  if (el) {
    const lines = buildPulseLines()
    el.textContent = lines[pulseIdx % lines.length]
  }
}, 2800)

function updateIosClock() {
  const el = $('m-ios-clock')
  if (!el) return
  const now = new Date()
  el.textContent = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}
setInterval(updateIosClock, 15_000)
updateIosClock()

/* ==================== PRIORITY RANKING & DRAFT HELPERS ==================== */
function rankPending(list, mode) {
  const pendingMr = list.find((e) => e.systemOfRecord === 'codebase-mr')
  const scoreLev = (e) => (e.systemOfRecord === 'codebase-mr' ? 1 : e.mergedCount > 1 ? 2 : e.systemOfRecord === 'chat' ? 3 : 4)
  const scoreQuick = (e) => (e.systemOfRecord === 'chat' && e.mergedCount > 1 ? 1 : e.systemOfRecord === 'chat' ? 2 : e.systemOfRecord === 'codebase-mr' ? 3 : 4)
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

function getDraftText(ep) {
  if (!ep) return ''
  if (ep.customDraft) return tx(ep.customDraft)
  if (typeof ep.draft === 'string') return tx(ep.draft)
  if (Array.isArray(ep.draftParts)) return tx(ep.draftParts.map((s) => s.text).join(''))
  if (Array.isArray(ep.draftSegments)) return tx(ep.draftSegments.map((s) => s.text).join(''))
  return isEn()
    ? `Reviewed ${tx(ep.title)} — looks good to proceed as agreed.`
    : `好的，${tx(ep.title)} 我已核对完毕，按约定推进。`
}

function cleanTargetName(ep) {
  return tx(String(ep?.targetLabel || ep?.person || '').replace(/^(?:拟发往|发送至)\s*·\s*/, '').replace(/\s*（.*$/, ''))
}

function approveEpisodeWithUndo(ep) {
  if (!ep || mui.data?.meta?.frozen) return
  const key = uuid()
  const text = getDraftText(ep)
  const target = cleanTargetName(ep)
  showUndo(t('undo_sending_to', { target }), async () => {
    await apiPost('/desk/outbound/approve', {
      idempotencyKey: key,
      episodeId: ep.id,
      targetLabel: ep.targetLabel || ep.person || target,
      text,
    })
    showToast(t('toast_sent_recorded'))
    await refresh()
  })
}

/* ==================== STUDIO BAR & FRAME MODE ==================== */
function renderStudioBar() {
  document.title = t('app_title_mobile')
  const host = $('m-stage-host')
  const bar = $('m-studio-bar')
  const frameBtn = $('m-toggle-frame')
  if (host) {
    host.classList.toggle('bare', mui.bare)
    host.classList.toggle('framed', !mui.bare)
  }
  if (bar) bar.classList.toggle('hidden', mui.bare)
  if (frameBtn) frameBtn.textContent = mui.bare ? t('m_iphone_frame') : t('m_fullscreen_view')
  const backLbl = $('m-back-desk-lbl'); if (backLbl) backLbl.textContent = t('m_back_desk')
  const stTitle = $('m-studio-title'); if (stTitle) stTitle.textContent = t('m_studio_title')
  const stBadge = $('m-studio-badge'); if (stBadge) stBadge.textContent = t('m_studio_badge')
  const stLang = $('m-studio-lang')
  if (stLang) stLang.textContent = isEn() ? '中文' : 'EN'

  const swBox = $('m-studio-themes')
  if (!swBox) return
  const st = themeEngine.getState()
  swBox.innerHTML = st.themes.slice(0, 8).map((tItem) => {
    const stops = compileThemeVars(tItem, st.customizations).previewStops
    const active = st.committedId === tItem.id
    return `<button type="button" data-studio-theme="${esc(tItem.id)}" class="m-sw-dot ${active ? 'active' : ''}" title="${esc(tx(tItem.name))}" style="background:linear-gradient(135deg, ${esc(stops[0])} 0%, ${esc(stops[2])} 55%, ${esc(stops[3])} 100%)"></button>`
  }).join('')
  swBox.querySelectorAll('[data-studio-theme]').forEach((b) => {
    b.onclick = () => {
      const applied = themeEngine.commitTheme(b.dataset.studioTheme)
      renderAll()
      showToast(t('toast_theme_changed', { name: tx(applied.name) }))
    }
  })
}

/* ==================== TOP CONTEXTUAL NAVIGATION HEADER, SLIM HUD & DIRECTORY DRAWER ==================== */
function renderTopChrome() {
  const d = mui.data
  if (!d) return
  const frozen = Boolean(d.meta?.frozen)
  const fb = $('m-frozen-banner')
  if (fb) fb.classList.toggle('hidden', !frozen)
  const ft = $('m-frozen-text'); if (ft) ft.textContent = t('frozen_banner')
  const uf = $('m-btn-unfreeze'); if (uf) uf.textContent = t('resume_send')

  const sessions = d.runtime?.sessions || []
  const blocked = sessions.filter((s) => s.status === 'blocked' || s.ptyNeedsOtp).length
  const running =
    sessions.filter((s) => s.status === 'working').length +
    d.episodes.filter((e) => e.job?.status === 'running').length
  const memCnt = d.me?.memorySentences?.length || 6
  const latest = d.editions?.[0]
  const name = assistantName()

  // Dynamic Island
  const diDot = $('m-di-dot')
  const diLbl = $('m-di-label')
  if (diDot && diLbl) {
    diDot.className = `m-di-dot ${blocked > 0 ? 'warn' : running > 0 ? 'run' : ''}`
    diLbl.textContent = !mui.sseLive
      ? t('m_di_reconnecting')
      : blocked > 0
        ? t('m_di_pending', { n: blocked })
        : running > 0
          ? t('m_di_running', { n: running })
          : t('m_di_online')
  }

  const topNav = $('m-top-nav')
  if (topNav) {
    const isChief = mui.tab === 'chief'
    topNav.classList.toggle('sub-page', !isChief)
    const themeSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r="1" fill="currentColor"/><circle cx="17.5" cy="10.5" r="1" fill="currentColor"/><circle cx="8.5" cy="7.5" r="1" fill="currentColor"/><circle cx="6.5" cy="12.5" r="1" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9Z"/></svg>`
    const drawerSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="16" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>`
    const stopInner = frozen
      ? `<span class="m-led" style="background:#fff"></span><span>${esc(t('btn_stopped'))}</span>`
      : `<span class="m-led red"></span><span>${esc(isEn() ? 'Pause' : '暂停')}</span>`

    if (isChief) {
      const pulseLines = buildPulseLines()
      topNav.innerHTML = `
        <div class="m-nav-left">
          <button type="button" id="m-open-drawer" class="m-drawer-btn" aria-label="Menu">${drawerSvg}</button>
          <div class="m-hdr-av-wrap" id="m-hdr-av-tap" title="${esc(t('avatar_tip'))}">
            <span class="m-hdr-ring"></span>
            ${assistantAvatarHtml(34, true)}
          </div>
          <div class="m-hdr-meta">
            <div class="m-hdr-title-row">
              ${mui.renaming
                ? `<input id="m-rename-inp" class="m-rename-inp" type="text" value="${esc(name)}" maxlength="24" />`
                : `<strong style="font-size:15px;white-space:nowrap">${esc(name)}</strong>
                   <button type="button" id="m-btn-rename" class="m-rename-btn" title="${esc(t('rename_tip'))}">✎</button>`
              }
              <button type="button" id="m-hdr-role-btn" class="m-badge verm" style="border:0;cursor:pointer;font-size:9.5px">${esc(t('role_pill'))}</button>
            </div>
            <div class="m-hdr-sub">
              <span class="m-led green"></span>
              <span id="m-pulse-ticker" class="truncate">${esc(pulseLines[pulseIdx % pulseLines.length])}</span>
            </div>
          </div>
        </div>
        <div class="m-top-actions">
          <button type="button" id="m-btn-lang" class="m-icon-btn" style="font-size:10.5px;font-weight:800" title="${esc(t('rail_lang_tip'))}">${isEn() ? '中' : 'EN'}</button>
          <button type="button" id="m-btn-theme" class="m-icon-btn" title="${esc(t('rail_theme_tip'))}">${themeSvg}</button>
          <button type="button" id="m-btn-stop" class="m-stop-pill ${frozen ? 'frozen' : ''}">${stopInner}</button>
        </div>
      `
    } else {
      const pageTitle = mui.tab === 'desk' ? t('m_tab_tasks') : mui.tab === 'runtime' ? t('m_tab_runtime') : t('m_tab_me')
      const statusHtml = !mui.sseLive
        ? `<span class="m-led red"></span><span>${esc(t('status_offline'))}</span>`
        : blocked > 0
          ? `<span class="m-led amber"></span><span>${esc(t('status_pending_only', { blk: blocked }))}</span>`
          : running > 0
            ? `<span class="m-led verm"></span><span>${esc(t('status_running_only', { run: running }))}</span>`
            : `<span class="m-led green"></span><span>${esc(t('status_online'))}</span>`
      topNav.innerHTML = `
        <div class="m-nav-left">
          <button type="button" id="m-open-drawer" class="m-drawer-btn" aria-label="Menu">${drawerSvg}</button>
          <strong class="truncate" style="font-size:15px">${esc(pageTitle)}</strong>
          <button type="button" id="m-status-pill" class="m-status-pill">${statusHtml}</button>
        </div>
        <div class="m-top-actions">
          <button type="button" id="m-btn-lang" class="m-icon-btn" style="font-size:10.5px;font-weight:800" title="${esc(t('rail_lang_tip'))}">${isEn() ? '中' : 'EN'}</button>
          <button type="button" id="m-btn-theme" class="m-icon-btn" title="${esc(t('rail_theme_tip'))}">${themeSvg}</button>
          <button type="button" id="m-btn-stop" class="m-stop-pill ${frozen ? 'frozen' : ''}">${stopInner}</button>
        </div>
      `
    }

    $('m-open-drawer')?.addEventListener('click', () => openDirectoryDrawer())
    $('m-hdr-av-tap')?.addEventListener('click', () => openAssistantProfileSheet())
    $('m-hdr-role-btn')?.addEventListener('click', () => openAssistantProfileSheet())
    $('m-btn-lang')?.addEventListener('click', () => { toggleLanguage(); renderAll() })
    $('m-btn-theme')?.addEventListener('click', () => openThemeSheet())
    $('m-status-pill')?.addEventListener('click', () => { mui.tab = 'runtime'; renderAll() })
    $('m-btn-stop')?.addEventListener('click', async () => {
      const next = !mui.data?.meta?.frozen
      if (next) clearUndo(false)
      await apiPost('/desk/outbound/stop', { frozen: next })
      showToast(next ? (isEn() ? 'All outbound messages paused' : '已暂停全部对外发送') : (isEn() ? 'Sending resumed' : '已恢复对外发送'))
      await refresh()
    })
    $('m-btn-rename')?.addEventListener('click', () => {
      mui.renaming = true
      renderTopChrome()
      const inp = $('m-rename-inp')
      if (inp) { inp.focus(); inp.select() }
    })
    const renInp = $('m-rename-inp')
    if (renInp) {
      let canceled = false
      const commit = async () => {
        const next = renInp.value.trim().slice(0, 24)
        mui.renaming = false
        if (next && next !== assistantName()) {
          await apiPost('/desk/me/identity', { assistantName: next })
          showToast(isEn() ? `Renamed to ${next}` : `已改名为 ${next}`)
          await refresh()
        } else {
          renderAll()
        }
      }
      renInp.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); void commit() }
        else if (e.key === 'Escape') { canceled = true; mui.renaming = false; renderAll() }
      }
      renInp.onblur = () => { if (!canceled) void commit() }
    }
  }

  // Slim Edge-to-Edge Situational HUD & CLI Runtime Strip
  const hud = $('m-hud-strip')
  if (hud) {
    const rts = (d.runtime?.runtimes || []).filter((r) => !r.hidden)
    const blkSess = sessions.find((s) => s.status === 'blocked' || s.ptyNeedsOtp)
    hud.innerHTML = `
      ${latest ? `<button type="button" id="m-hud-paper" class="m-hud-chip paper"><span class="m-led verm"></span><span>${esc(tx(latest.tab))}</span></button>` : ''}
      ${blkSess ? `<button type="button" data-hud-sess="${esc(blkSess.id)}" class="m-hud-chip warn"><span class="m-led amber"></span><span>${esc(t('m_hud_pending', { title: tx(blkSess.title).slice(0, 12) }))}</span></button>` : ''}
      <button type="button" id="m-hud-mem" class="m-hud-chip"><span class="m-led green"></span><span>${esc(t('m_hud_memory', { n: memCnt }))}</span></button>
      ${rts.slice(0, 4).map((rt) => {
        const rtSess = sessions.filter((s) => s.runtimeId === rt.id)
        const isBlk = rtSess.some((s) => s.status === 'blocked' || s.ptyNeedsOtp) || rt.auth === 'login_required'
        const isRun = rtSess.some((s) => s.status === 'working')
        const ledCls = rt.auth === 'offline' ? '' : isBlk ? 'amber' : isRun ? 'verm' : 'green'
        const hostLbl = rt.hostId === 'local' ? t('host_local') : rt.hostId
        return `
          <button type="button" data-mrt="${esc(rt.id)}" class="m-hud-chip" style="${rt.auth === 'offline' ? 'opacity:0.5' : ''}">
            <img src="${esc(cliSpriteSrc(rt.preset))}" alt="" style="width:14px;height:14px" />
            <span>${esc(hostLbl)}·${esc(rt.name.split(' ')[0])}</span>
            ${ledCls ? `<span class="m-led ${ledCls}"></span>` : ''}
          </button>
        `
      }).join('')}
    `
    $('m-hud-paper')?.addEventListener('click', () => openNewspaperSheet())
    $('m-hud-mem')?.addEventListener('click', () => openBrainSheet('memory'))
    hud.querySelectorAll('[data-hud-sess]').forEach((b) => {
      b.onclick = () => openPtyOrPermSheet(b.dataset.hudSess)
    })
    hud.querySelectorAll('[data-mrt]').forEach((b) => {
      b.onclick = () => {
        const rtId = b.dataset.mrt
        const s = sessions.find((x) => x.runtimeId === rtId && (x.status === 'blocked' || x.ptyNeedsOtp))
        if (s) openPtyOrPermSheet(s.id)
        else { mui.tab = 'runtime'; renderAll() }
      }
    })
  }

  // Bottom 4-Tab Bar labels & badges
  const mecLbl = $('m-tab-mec-lbl'); if (mecLbl) mecLbl.textContent = name
  const deskLbl = $('m-tab-desk-lbl'); if (deskLbl) deskLbl.textContent = t('m_tab_tasks')
  const rtLbl = $('m-tab-rt-lbl'); if (rtLbl) rtLbl.textContent = t('m_tab_runtime')
  const meLbl = $('m-tab-me-lbl'); if (meLbl) meLbl.textContent = t('m_tab_me')

  const pendingCnt = d.episodes.filter((e) => e.status === 'pending').length
  const bDesk = $('m-badge-desk')
  if (bDesk) {
    bDesk.textContent = String(pendingCnt)
    bDesk.classList.toggle('hidden', pendingCnt === 0)
  }
  const bRt = $('m-badge-rt')
  if (bRt) {
    bRt.textContent = String(blocked || running)
    bRt.classList.toggle('warn', blocked > 0)
    bRt.classList.toggle('hidden', blocked === 0 && running === 0)
  }
  document.querySelectorAll('[data-mtab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mtab === mui.tab)
  })

  drawMecCanvases()
  themeEngine.syncWordmarkImages(themeEngine.getState().isDark)
}

function openDirectoryDrawer() {
  const bd = $('m-drawer-backdrop')
  const dr = $('m-drawer')
  const d = mui.data
  if (!bd || !dr || !d) return
  const pendingCnt = d.episodes.filter((e) => e.status === 'pending').length
  const sessions = d.runtime?.sessions || []
  const rooms = d.chats?.items || []
  const name = assistantName()

  dr.innerHTML = `
    <div class="m-drawer-head">
      <img src="/assets/wordmark.png" alt="SupaMec" class="wordmark m-wordmark" style="height:23px" />
      <button type="button" id="m-drawer-close" class="m-btn soft" style="height:26px;padding:0 10px;font-size:11px">${esc(t('btn_collapse'))}</button>
    </div>
    <div class="m-drawer-scroll">
      <button type="button" data-dir-tab="chief" class="m-dir-entry hero ${mui.tab === 'chief' ? 'active' : ''}">
        ${assistantAvatarHtml(38, false)}
        <div style="min-width:0;flex:1">
          <div class="m-between">
            <strong class="truncate" style="font-size:14px">${esc(name)}</strong>
            <span class="m-live-pill">${esc(t('live_badge'))}</span>
          </div>
          <div class="muted truncate" style="font-size:11px;margin-top:1px">${esc(t('mec_sub_default'))}</div>
        </div>
      </button>

      <button type="button" data-dir-tab="desk" class="m-dir-entry ${mui.tab === 'desk' ? 'active' : ''}">
        <span class="m-av-mono" style="width:34px;height:34px;background:var(--pc-purple);color:var(--pc-agent);font-size:13px">${isEn() ? 'T' : '办'}</span>
        <div style="min-width:0;flex:1">
          <div class="m-between">
            <strong style="font-size:13.5px">${esc(t('tasks_title'))}</strong>
            ${pendingCnt > 0 ? `<span class="m-badge verm">${pendingCnt}</span>` : ''}
          </div>
          <div class="muted truncate" style="font-size:11px">${esc(t('tasks_sub_default'))}</div>
        </div>
      </button>

      <div class="m-dir-sec">${esc(t('active_sessions'))}</div>
      ${sessions.map((s) => `
        <button type="button" data-dir-sess="${esc(s.id)}" class="m-dir-entry">
          <span class="m-led ${s.status === 'blocked' ? 'amber' : s.status === 'working' ? 'verm' : 'green'}"></span>
          <div style="min-width:0;flex:1">
            <div class="bold truncate" style="font-size:12.5px">${esc(tx(s.title))}</div>
            <div class="mono muted truncate" style="font-size:10.5px">${esc(s.runtimeId)}</div>
          </div>
        </button>
      `).join('')}

      <div class="m-dir-sec">${esc(t('feishu_chats'))}</div>
      ${rooms.map((r) => `
        <button type="button" data-dir-room="${esc(r.id)}" class="m-dir-entry">
          ${r.kind === 'group'
            ? `<img src="/assets/group-launch.png" alt="" class="m-av" style="width:32px;height:32px" />`
            : `<span class="m-av-mono" style="width:32px;height:32px;background:${r.name === '小林' ? '#8f4736' : '#3b5f8a'};font-size:12.5px">${esc(tx(r.name).slice(0, 1))}</span>`
          }
          <div style="min-width:0;flex:1">
            <div class="bold truncate" style="font-size:13px">${esc(tx(r.name))}</div>
            <div class="muted truncate" style="font-size:10.5px">${esc(r.kind === 'group' ? t('feishu_group_ro') : t('feishu_dm_ro'))}</div>
          </div>
        </button>
      `).join('')}
    </div>
  `
  bd.classList.remove('hidden')
  themeEngine.syncWordmarkImages(themeEngine.getState().isDark)
  const close = () => bd.classList.add('hidden')
  $('m-drawer-close').onclick = close
  bd.onclick = (e) => { if (e.target === bd) close() }
  dr.querySelectorAll('[data-dir-tab]').forEach((b) => {
    b.onclick = () => { close(); mui.tab = b.dataset.dirTab; renderAll() }
  })
  dr.querySelectorAll('[data-dir-sess]').forEach((b) => {
    b.onclick = () => { close(); mui.tab = 'runtime'; renderAll(); openPtyOrPermSheet(b.dataset.dirSess) }
  })
  dr.querySelectorAll('[data-dir-room]').forEach((b) => {
    b.onclick = () => { close(); void openRoomSheet(b.dataset.dirRoom) }
  })
}

/* ==================== TAB 1: PURE CONVERSATION & DECISION STREAM WITH "Mec" ==================== */
function renderChiefTab() {
  const d = mui.data
  const vp = $('m-viewport')
  const dock = $('m-omnibar-dock')
  dock.classList.remove('hidden')

  const name = assistantName()
  const latest = d.editions?.[0]
  const pending = rankPending(d.episodes.filter((e) => e.status === 'pending'), mui.queueMode)
  const topEp = pending[0] || null
  const secondEp = pending[1] || null
  const restCnt = Math.max(0, pending.length - 2)
  const saved = Math.max(12, (d.meta?.mergedSaved || 1) + 14)

  const renderFocusCard = (ep, tag) => {
    const draft = getDraftText(ep)
    const jobRunning = ep.job?.status === 'running'
    const target = cleanTargetName(ep)
    return `
      <article class="m-card focus">
        <div class="m-between">
          <span class="m-badge verm">${esc(tag)}</span>
          <span class="m-badge mint">${esc(t('synced_from', { sor: ep.systemOfRecord }))}</span>
        </div>
        <div style="font-size:14px;font-weight:700;line-height:1.35">${esc(tx(ep.title))}</div>
        <div class="muted" style="font-size:12px;line-height:1.48">${esc(ep.summary ? tx(ep.summary) : t('card_default_desc'))}</div>
        ${jobRunning ? `<div class="m-badge verm">⚡ ${esc(ep.job.agent.toUpperCase())} ${esc(isEn() ? 'reviewing in sandbox…' : '正在后台检查中…')}</div>` : ''}
        <div class="m-draft-preview">
          <div class="m-between" style="margin-bottom:3px;font-size:11px">
            <span class="bold truncate" style="color:var(--pc-agent)">${esc(t('send_to_prefix', { target }))}</span>
            <button type="button" data-m-ep-sheet="${esc(ep.id)}" class="m-btn-link" style="font-size:11px;flex-shrink:0">${esc(t('m_context_edit'))}</button>
          </div>
          <div>${esc(draft)}</div>
        </div>
        <div class="m-between" style="padding-top:2px">
          <div class="m-wrap">
            <button type="button" data-m-dispatch="${esc(ep.id)}" class="m-btn verm">${esc(t('m_btn_codex_short'))}</button>
            <button type="button" data-m-tone="${esc(ep.id)}" class="m-btn soft">${esc(t('m_btn_softer_short'))}</button>
          </div>
          <button type="button" data-m-approve="${esc(ep.id)}" class="m-btn ink" ${d.meta.frozen ? 'disabled' : ''}>${esc(t('m_btn_send_short'))}</button>
        </div>
      </article>
    `
  }

  const stream = []
  for (const n of d.notifications || []) stream.push({ type: 'notif', at: n.deliveredAt, n })
  for (const r of d.chiefReplies || []) stream.push({ type: 'reply', at: r.at, r })

  const headlineSentence = latest ? (tx(latest.headline) + (isEn() ? '.' : '。')) : ''
  const leadHtml = topEp
    ? t('briefing_lead_has_top', { headline: esc(headlineSentence), saved, top: esc(tx(topEp.title)) })
    : t('briefing_lead_clear', { headline: esc(headlineSentence), saved })

  vp.innerHTML = `
    <div class="m-stream-divider">${esc(t('m_divider_today', { n: saved }))}</div>

    <div class="m-agent-turn">
      ${assistantAvatarHtml(28, false)}
      <div class="m-agent-stack">
        <div class="m-bubble agent" style="max-width:100%">
          <div style="font-size:13px;line-height:1.55">${leadHtml}</div>
          <div class="m-wrap" style="margin-top:7px">
            ${latest ? `<button type="button" id="m-lead-paper" class="m-btn-link" style="font-size:11.5px">${esc(t('read_full_digest'))}</button>` : ''}
            <button type="button" data-m-brain="skills" class="m-btn-link" style="font-size:11.5px;color:var(--pc-muted)">${esc(t('m_brief_skills', { n: d.me?.skills?.length || 3 }))}</button>
          </div>
        </div>

        ${topEp ? renderFocusCard(topEp, t('prio_01')) : ''}

        ${secondEp ? (
          mui.expandedSecond
            ? renderFocusCard(secondEp, t('prio_02'))
            : `<div class="m-fold-row" id="m-expand-second">
                 <div class="m-row" style="min-width:0">
                   <span class="m-badge gray">#02</span>
                   <strong class="truncate" style="font-size:12.5px">${esc(tx(secondEp.title))}</strong>
                 </div>
                 <span style="font-size:11.5px;font-weight:700;color:var(--pc-agent);flex-shrink:0">${esc(t('m_expand_short'))}</span>
               </div>`
        ) : ''}

        ${restCnt > 0 ? `
          <div class="m-between" style="padding:7px 11px;border-radius:11px;background:var(--sm-surface-2);border:1px solid var(--pc-line);font-size:11.5px">
            <span class="muted">${esc(t('m_rest_note', { n: restCnt }))}</span>
            <button type="button" id="m-jump-desk" class="m-btn-link">${esc(t('m_go_tasks', { n: pending.length }))}</button>
          </div>
        ` : ''}
      </div>
    </div>

    ${stream.map((s) => {
      if (s.type === 'notif') {
        return `
          <div class="m-chat-item">
            ${assistantAvatarHtml(28, false)}
            <div class="m-bubble notice">
              <div class="m-between" style="margin-bottom:3px;font-size:10.5px">
                <span class="bold" style="color:var(--pc-agent)">${esc(t('core_reminder', { id: s.n.decisionId }))}</span>
                <span class="muted">${fmtTime(s.n.deliveredAt)}</span>
              </div>
              <div class="bold" style="font-size:12.5px">${esc(tx(s.n.reason))}</div>
              <div class="mono muted" style="font-size:10.5px;margin-top:3px">${esc(t('ref_label', { refs: (s.n.knowledgeRefs || []).map(tx).join(', ') || t('none') }))}</div>
            </div>
          </div>
        `
      }
      const own = Boolean(s.r.own)
      return `
        <div class="m-chat-item ${own ? 'own' : ''}">
          ${own ? ownerAvatarHtml(28) : assistantAvatarHtml(28, false)}
          <div class="m-bubble ${own ? 'own' : 'agent'}">
            <div>${esc(tx(s.r.text))}</div>
            ${s.r.ref ? `<div class="mono" style="font-size:10.5px;color:var(--pc-agent);margin-top:3px">${esc(t('ref_short', { ref: tx(s.r.ref) }))}</div>` : ''}
          </div>
        </div>
      `
    }).join('')}
  `

  // Sticky Bottom Super Omnibar
  const kwChat = d.knowledge?.find((k) => k.id.includes('聊天')) || d.knowledge?.[0]
  const nextH = kwChat?.hours === 48 ? 72 : 48
  dock.innerHTML = `
    <div class="m-omni-chips">
      ${topEp ? `<button type="button" data-m-qpa="${esc(t('qpa_cmd_codex', { title: topEp.title }))}" class="m-omni-chip">${esc(t('qpa_codex_top'))}</button>` : ''}
      <button type="button" data-m-qpa="${esc(t('qpa_cmd_remember'))}" class="m-omni-chip">${esc(t('qpa_remember'))}</button>
      <button type="button" data-m-qpa="${esc(t('qpa_cmd_sla', { h: nextH }))}" class="m-omni-chip">${esc(t('qpa_change_sla', { h: nextH }))}</button>
      <button type="button" data-m-qpa="${esc(t('qpa_cmd_apr'))}" class="m-omni-chip">${esc(t('qpa_why_apr'))}</button>
    </div>
    <div class="m-omni-box">
      <input id="m-omni-input" type="text" placeholder="${esc(t('omnibar_placeholder_mobile', { name }))}" />
      <button type="button" id="m-omni-send" class="m-send-btn" aria-label="Send">↑</button>
    </div>
  `

  vp.querySelectorAll('[data-m-brain]').forEach((b) => {
    b.onclick = () => openBrainSheet(b.dataset.mBrain)
  })
  $('m-lead-paper')?.addEventListener('click', () => openNewspaperSheet())
  $('m-expand-second')?.addEventListener('click', () => { mui.expandedSecond = true; renderChiefTab() })
  $('m-jump-desk')?.addEventListener('click', () => { mui.tab = 'desk'; mui.deskSub = 'queue'; renderAll() })

  vp.querySelectorAll('[data-m-dispatch]').forEach((b) => {
    b.onclick = async () => {
      const ep = d.episodes.find((x) => x.id === b.dataset.mDispatch)
      await apiPost('/desk/jobs/dispatch', { episodeId: b.dataset.mDispatch, episodeTitle: ep?.title || b.dataset.mDispatch, agent: 'codex' })
      showToast(isEn() ? 'Delegated review to Codex' : '已交给 Codex 检查')
      await refresh()
    }
  })
  vp.querySelectorAll('[data-m-tone]').forEach((b) => {
    b.onclick = async () => {
      const ep = d.episodes.find((x) => x.id === b.dataset.mTone)
      if (!ep) return
      const nextText = isEn()
        ? `Thanks for the heads-up — I asked Codex to double-check ${ep.title.split('·').pop()?.trim() || 'this'} and will share the result right away.`
        : `辛苦看下，${ep.title.split('·').pop() || '这项'}我已让 Codex 先做检查，确认后第一时间同步你～`
      await apiPost('/desk/draft', { episodeId: ep.id, text: nextText, feedback: isEn() ? 'Adjusted to a softer tone.' : '已调整为更委婉的语气。' })
      showToast(isEn() ? 'Updated to softer tone' : '已调整为委婉语气')
      await refresh()
    }
  })
  vp.querySelectorAll('[data-m-approve]').forEach((b) => {
    b.onclick = () => {
      const ep = d.episodes.find((x) => x.id === b.dataset.mApprove)
      if (ep) approveEpisodeWithUndo(ep)
    }
  })
  vp.querySelectorAll('[data-m-ep-sheet]').forEach((b) => {
    b.onclick = () => openEpisodeSheet(b.dataset.mEpSheet)
  })

  const sendChief = async (raw) => {
    const text = String(raw || '').trim()
    if (!text) return
    const low = text.toLowerCase()
    if (text.startsWith('记住') || text.startsWith('/记住') || low.startsWith('remember ') || low.startsWith('/remember ')) {
      const clean = text.replace(/^\/?(记住|remember)\s*/i, '')
      await apiPost('/desk/me/memory', { action: 'chat', input: clean })
      showToast(isEn() ? 'Saved to preferences' : '已记住该偏好')
    } else {
      await apiPost('/desk/chief/message', { text })
    }
    await refresh()
    vp.scrollTop = vp.scrollHeight
  }
  dock.querySelectorAll('[data-m-qpa]').forEach((b) => { b.onclick = () => void sendChief(b.dataset.mQpa) })
  $('m-omni-send').onclick = () => void sendChief($('m-omni-input').value)
  $('m-omni-input').onkeydown = (e) => { if (e.key === 'Enter') void sendChief($('m-omni-input').value) }

  drawMecCanvases()
}

/* ==================== TAB 2: 待办 / TASKS (LIST / DEPENDENCIES / CHATS) ==================== */
function renderDeskTab() {
  const d = mui.data
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')

  const pending = rankPending(d.episodes.filter((e) => e.status === 'pending'), mui.queueMode)
  const rooms = d.chats?.items || []

  let bodyHtml = ''
  if (mui.deskSub === 'queue') {
    bodyHtml = `
      <div class="m-between" style="padding:0 2px">
        <div class="m-wrap">
          ${[
            { k: 'leverage', l: t('sort_leverage') },
            { k: 'quick', l: t('sort_quick') },
            { k: 'deadline', l: t('sort_deadline') },
          ].map((m) => `<button type="button" data-m-qmode="${m.k}" class="m-omni-chip" style="${mui.queueMode === m.k ? 'background:var(--pc-purple);color:var(--pc-agent);border-color:var(--pc-agent)' : ''}">${esc(m.l)}</button>`).join('')}
        </div>
        <button type="button" id="m-sim-incoming" class="m-btn-link">+ ${esc(t('btn_sim_incoming'))}</button>
      </div>
      ${pending.length ? pending.map((ep, idx) => `
        <article class="m-card" data-m-open-ep="${esc(ep.id)}" style="cursor:pointer">
          <div class="m-between">
            <div class="m-row">
              <span class="m-badge ${idx === 0 ? 'verm' : 'gray'}">#0${idx + 1}</span>
              <span class="m-badge mint">${esc(ep.systemOfRecord)}</span>
              ${ep.mergedCount > 1 ? `<span class="m-badge mint">${esc(isEn() ? `${ep.mergedCount}→1` : `合并 ${ep.mergedCount}→1`)}</span>` : ''}
            </div>
            <span class="muted" style="font-size:11px">${esc(isEn() ? `${ep.ageHours}h` : `等待 ${ep.ageHours}h`)}</span>
          </div>
          <div style="font-size:14px;font-weight:700">${esc(tx(ep.title))}</div>
          <div class="muted" style="font-size:12px;line-height:1.45">${esc(getDraftText(ep))}</div>
          <div class="m-between" style="padding-top:3px">
            <button type="button" data-m-qdisp="${esc(ep.id)}" class="m-btn verm" style="height:29px">${esc(isEn() ? `Ask ${ep.systemOfRecord === 'codebase-mr' ? 'Codex' : 'Claude'}` : `交给 ${ep.systemOfRecord === 'codebase-mr' ? 'Codex' : 'Claude'}`)}</button>
            <div class="m-row">
              <button type="button" data-m-qdetail="${esc(ep.id)}" class="m-btn soft" style="height:29px">${esc(isEn() ? 'Context' : '看原文')}</button>
              <button type="button" data-m-qapp="${esc(ep.id)}" class="m-btn ink" style="height:29px">${esc(t('m_btn_send_short'))}</button>
            </div>
          </div>
        </article>
      `).join('') : `<div class="m-card"><div class="muted">${esc(t('digest_empty_todo'))}</div></div>`}
    `
  } else if (mui.deskSub === 'graph') {
    const mrEp = d.episodes.find((e) => e.systemOfRecord === 'codebase-mr')
    const aprEp = d.episodes.find((e) => e.systemOfRecord === 'lark-approval')
    const hasWatch = (d.watchLinks || []).some((w) => mrEp && aprEp && w.from === mrEp.id && w.to === aprEp.id)
    const byProj = new Map()
    for (const ep of d.episodes) {
      const k = tx(ep.project || (isEn() ? 'Other' : '其他事项'))
      if (!byProj.has(k)) byProj.set(k, [])
      byProj.get(k).push(ep)
    }
    bodyHtml = `
      <div class="m-card lead">
        <div class="m-between">
          <strong style="font-size:13.5px">${esc(t('m_graph_title'))}</strong>
          <span class="m-badge verm">${esc(t('m_graph_nodes', { n: d.episodes.length }))}</span>
        </div>
        <div class="muted" style="font-size:12px">${esc(t('m_graph_desc'))}</div>
        ${mrEp && aprEp ? `
          <div class="m-graph-lane">
            <div class="m-between">
              <span class="bold" style="font-size:12.5px">1. ${esc(tx(mrEp.title))}</span>
              <span class="m-badge verm">${esc(t('m_graph_prereq'))}</span>
            </div>
            <div class="m-graph-edge">
              <span>${esc(t('m_graph_unlock'))}</span>
              ${hasWatch ? `<span class="m-badge mint">${esc(t('m_graph_watched'))}</span>` : `<button type="button" id="m-add-watch" class="m-btn solid-verm" style="height:24px;padding:0 9px;font-size:11px">${esc(t('m_graph_add_watch'))}</button>`}
            </div>
            <div class="m-between">
              <span class="bold" style="font-size:12.5px">2. ${esc(tx(aprEp.title))}</span>
              <span class="m-badge gray">${esc(t('m_graph_blocked'))}</span>
            </div>
          </div>
        ` : ''}
      </div>
      ${[...byProj.entries()].map(([proj, list]) => `
        <div class="m-card">
          <div class="m-between">
            <strong style="font-size:13px">${esc(proj)}</strong>
            <span class="m-badge gray">${list.length}</span>
          </div>
          ${list.map((ep) => `
            <div class="m-between" data-m-open-ep="${esc(ep.id)}" style="padding:7px 9px;border-radius:10px;background:var(--sm-surface-2);cursor:pointer">
              <span class="truncate" style="font-size:12.5px;font-weight:600">${esc(tx(ep.title))}</span>
              <span class="m-badge ${ep.status === 'pending' ? 'verm' : 'mint'}">${esc(ep.status === 'pending' ? (isEn() ? 'Open' : '待处理') : (isEn() ? 'Done' : '已完成'))}</span>
            </div>
          `).join('')}
        </div>
      `).join('')}
    `
  } else {
    bodyHtml = `
      <div class="muted" style="font-size:11.5px;padding:0 3px">${esc(t('m_feishu_note'))}</div>
      ${rooms.map((r) => {
        const hasPending = d.episodes.some((e) => e.roomId === r.id && e.status === 'pending')
        return `
          <article class="m-card" data-m-room="${esc(r.id)}" style="cursor:pointer">
            <div class="m-row" style="gap:10px">
              ${r.kind === 'group'
                ? `<img src="/assets/group-launch.png" alt="" class="m-av" style="width:38px;height:38px" />`
                : `<span class="m-av-mono" style="width:38px;height:38px;background:${r.name === '小林' ? '#8f4736' : '#3b5f8a'};font-size:14px">${esc(tx(r.name).slice(0, 1))}</span>`
              }
              <div style="flex:1;min-width:0">
                <div class="m-between">
                  <strong style="font-size:14px">${esc(tx(r.name))}</strong>
                  ${hasPending ? `<span class="m-badge verm">${esc(t('m_has_todo'))}</span>` : `<span class="m-badge gray">${esc(t('m_ro_sync'))}</span>`}
                </div>
                <div class="muted truncate" style="font-size:11.5px;margin-top:2px">${esc(r.kind === 'group' ? t('feishu_group_ro') : t('feishu_dm_ro'))}</div>
              </div>
            </div>
          </article>
        `
      }).join('')}
    `
  }

  vp.innerHTML = `
    <div class="m-seg">
      <button type="button" data-mdesk="queue" class="${mui.deskSub === 'queue' ? 'active' : ''}">${esc(t('m_desk_seg_todo', { n: pending.length }))}</button>
      <button type="button" data-mdesk="graph" class="${mui.deskSub === 'graph' ? 'active' : ''}">${esc(t('m_desk_seg_graph'))}</button>
      <button type="button" data-mdesk="feishu" class="${mui.deskSub === 'feishu' ? 'active' : ''}">${esc(t('m_desk_seg_feishu', { n: rooms.length }))}</button>
    </div>
    ${bodyHtml}
  `

  vp.querySelectorAll('[data-mdesk]').forEach((b) => {
    b.onclick = () => { mui.deskSub = b.dataset.mdesk; renderDeskTab() }
  })
  vp.querySelectorAll('[data-m-qmode]').forEach((b) => {
    b.onclick = () => { mui.queueMode = b.dataset.mQmode; renderDeskTab() }
  })
  $('m-sim-incoming')?.addEventListener('click', async () => {
    await apiPost('/desk/simulate/incoming')
    showToast(isEn() ? 'New message arrived — stale draft paused' : '收到新消息，已自动暂停旧草稿')
    await refresh()
  })
  vp.querySelectorAll('[data-m-qdisp]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation()
      const ep = d.episodes.find((x) => x.id === b.dataset.mQdisp)
      const agent = ep?.systemOfRecord === 'codebase-mr' ? 'codex' : 'claude'
      await apiPost('/desk/jobs/dispatch', { episodeId: b.dataset.mQdisp, episodeTitle: ep?.title || '', agent })
      showToast(isEn() ? `Delegated to ${agent.toUpperCase()}` : `已交给 ${agent.toUpperCase()} 检查`)
      await refresh()
    }
  })
  vp.querySelectorAll('[data-m-qapp]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      const ep = d.episodes.find((x) => x.id === b.dataset.mQapp)
      if (ep) approveEpisodeWithUndo(ep)
    }
  })
  vp.querySelectorAll('[data-m-qdetail], [data-m-open-ep]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('button') && !el.hasAttribute('data-m-qdetail')) return
      const id = el.dataset.mQdetail || el.dataset.mOpenEp
      openEpisodeSheet(id)
    }
  })
  $('m-add-watch')?.addEventListener('click', async () => {
    const mrEp = d.episodes.find((e) => e.systemOfRecord === 'codebase-mr')
    const aprEp = d.episodes.find((e) => e.systemOfRecord === 'lark-approval')
    if (mrEp && aprEp) {
      await apiPost('/desk/watches', { from: mrEp.id, to: aprEp.id, kind: 'watch' })
      showToast(isEn() ? 'Reminder set: will notify once MR completes' : '已设置：等前置 MR 完成后再提醒你')
      await refresh()
    }
  })
  vp.querySelectorAll('[data-m-room]').forEach((el) => {
    el.onclick = () => void openRoomSheet(el.dataset.mRoom)
  })
}

/* ==================== TAB 3: 运行环境 / RUNTIMES (APPROVALS / DIFF / TERMINAL) ==================== */
function renderRuntimeTab() {
  const d = mui.data
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')

  const st = d.runtime || { hosts: [], runtimes: [], sessions: [] }
  const priority = (s) => (s.status === 'blocked' || s.ptyNeedsOtp ? 0 : s.status === 'working' ? 1 : 2)
  const sessions = [...st.sessions].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)

  vp.innerHTML = `
    <div class="m-card lead">
      <div class="m-between">
        <strong style="font-size:13.5px">${esc(t('m_rt_lead_title'))}</strong>
        <span class="m-badge mint">${esc(t('m_rt_hosts_online', { n: st.hosts.length }))}</span>
      </div>
      <div class="muted" style="font-size:12px">${esc(t('m_rt_lead_desc'))}</div>
    </div>

    ${sessions.map((s) => {
      const rt = st.runtimes.find((r) => r.id === s.runtimeId)
      const perm = s.turns?.find((tTurn) => tTurn.status === 'blocked' && tTurn.permission && !tTurn.permission.decision)?.permission
      const diffTurn = s.turns?.find((tTurn) => tTurn.diffLines?.length)
      const showDiff = mui.openDiffTurnId === diffTurn?.id
      const badgeCls = s.status === 'blocked' || s.ptyNeedsOtp ? 'warn' : s.status === 'working' ? 'verm' : s.status === 'done' ? 'mint' : 'gray'
      const badgeTxt = s.status === 'blocked' ? t('m_perm_Needs_confirm') : s.ptyNeedsOtp ? t('m_perm_needs_otp') : s.status === 'working' ? t('m_perm_running') : s.status === 'done' ? t('m_perm_done') : s.status
      const hostLbl = (rt?.hostId === 'local' || !rt) ? t('host_local') : rt.hostId
      return `
        <article class="m-card ${perm ? 'focus' : ''}">
          <div class="m-between">
            <div class="m-row" style="min-width:0">
              <img src="${esc(cliSpriteSrc(rt?.preset))}" alt="" style="width:20px;height:20px" />
              <strong class="truncate" style="font-size:13.5px">${esc(tx(s.title))}</strong>
            </div>
            <span class="m-badge ${badgeCls}">${esc(badgeTxt)}</span>
          </div>
          <div class="mono muted truncate" style="font-size:11px">
            ${esc(hostLbl)} · ${esc(s.worktree?.branch || s.cwd)} · ${esc(s.sandbox)}
          </div>

          ${perm ? `
            <div class="m-cmd-box mono">
              <div style="color:#f6c065;font-size:10.5px;margin-bottom:3px">⚠ ${esc(t('m_perm_cmd_warn', { net: perm.network ? 'on' : 'off' }))}</div>
              <div>$ ${esc(perm.command)}</div>
            </div>
            <div class="m-between">
              <div class="m-wrap">
                <button type="button" data-m-perm="${esc(perm.id)}" data-m-dec="once" class="m-btn ink">${esc(t('m_perm_allow_once'))}</button>
                <button type="button" data-m-perm="${esc(perm.id)}" data-m-dec="session" class="m-btn verm">${esc(t('m_perm_session'))}</button>
              </div>
              <button type="button" data-m-perm="${esc(perm.id)}" data-m-dec="reject" class="m-btn soft">${esc(t('m_perm_reject'))}</button>
            </div>
          ` : ''}

          ${showDiff && diffTurn ? `
            <div class="m-diff-mini mono">
              ${diffTurn.diffLines.slice(0, 12).map((ln) => `
                <div class="m-diff-ln ${ln.kind === 'add' ? 'add' : ln.kind === 'del' ? 'del' : ''}">${ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '} ${esc(ln.text)}</div>
              `).join('')}
            </div>
          ` : ''}

          <div class="m-between" style="padding-top:2px">
            ${diffTurn ? `<button type="button" data-m-diff="${esc(diffTurn.id)}" class="m-btn-link">${esc(showDiff ? t('m_diff_hide') : t('m_diff_show'))}</button>` : '<span></span>'}
            <button type="button" data-m-pty="${esc(s.id)}" class="m-btn soft" style="height:28px;font-size:11.5px">${esc(t('m_pty_btn'))}</button>
          </div>
        </article>
      `
    }).join('')}
  `

  vp.querySelectorAll('[data-m-perm]').forEach((b) => {
    b.onclick = async () => {
      const dec = b.dataset.mDec
      await apiPost(`/desk/permissions/${encodeURIComponent(b.dataset.mPerm)}`, { decision: dec })
      showToast(dec === 'reject' ? (isEn() ? 'Command denied' : '已拒绝该命令') : (isEn() ? 'Approved (allow_once)' : '已允许执行'))
      await refresh()
      setTimeout(() => void refresh(), 950)
    }
  })
  vp.querySelectorAll('[data-m-diff]').forEach((b) => {
    b.onclick = () => {
      mui.openDiffTurnId = mui.openDiffTurnId === b.dataset.mDiff ? null : b.dataset.mDiff
      renderRuntimeTab()
    }
  })
  vp.querySelectorAll('[data-m-pty]').forEach((b) => {
    b.onclick = () => openPtyOrPermSheet(b.dataset.mPty)
  })
}

/* ==================== TAB 4: 我 / ME (THEMES & LANGUAGE / MEMORY / APPS / BOARDS) ==================== */
function renderMeTab() {
  const d = mui.data
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')
  const me = d.me || { profile: {}, memorySentences: [], connectors: [], pages: [] }
  const tst = themeEngine.getState()
  const langMode = getLanguageMode()

  let subHtml = ''
  if (mui.meSub === 'themes') {
    subHtml = `
      <div class="m-card" style="gap:7px">
        <div class="bold" style="font-size:12.5px">${esc(isEn() ? 'Interface Language / 界面语言' : '界面语言 / Language')}</div>
        <div class="m-seg">
          ${[
            { k: 'system', l: isEn() ? 'System' : '跟随系统' },
            { k: 'zh', l: '简体中文' },
            { k: 'en', l: 'English' },
          ].map((o) => `<button type="button" data-m-lang="${o.k}" class="${langMode === o.k ? 'active' : ''}">${o.l}</button>`).join('')}
        </div>
      </div>

      <div class="m-card">
        <div class="m-between">
          <div>
            <div class="bold" style="font-size:13px">${esc(t('qp_auto_os'))}</div>
            <div class="mono muted" style="font-size:10.5px">window.autoDetectColorScheme</div>
          </div>
          <input id="m-auto-scheme" type="checkbox" ${tst.settings.autoDetectColorScheme ? 'checked' : ''} style="width:18px;height:18px;accent-color:var(--pc-agent)" />
        </div>
      </div>
      <div class="m-theme-grid">
        ${tst.themes.map((tItem) => {
          const comp = compileThemeVars(tItem, tst.customizations)
          const v = comp.vars
          const active = tst.committedId === tItem.id
          const tag = isThemeHighContrast(tItem) ? 'HC' : isThemeDark(tItem) ? (isEn() ? 'Dark' : '深色') : (isEn() ? 'Light' : '浅色')
          const cleanName = tx(tItem.name).replace('（默认）', '').replace('（默认深色）', '').replace(' (Default)', '').replace(' (Default Dark)', '')
          return `
            <button type="button" data-m-pick-theme="${esc(tItem.id)}" class="m-theme-tile ${active ? 'active' : ''}">
              <div class="m-theme-preview" style="background:${esc(v['--pc-bg'])}">
                <div style="background:${esc(v['--sm-rail-bg'])}"></div>
                <div style="background:${esc(v['--sm-sidebar-bg'])};padding:4px">
                  <div style="height:10px;border-radius:3px;background:${esc(v['--sm-hero-bg'])};border:1px solid ${esc(v['--sm-hero-border'])}"></div>
                </div>
                <div style="background:${esc(v['--sm-stage-bg'])};padding:5px;display:flex;align-items:flex-end;justify-content:flex-end">
                  <span style="width:18px;height:6px;border-radius:99px;background:${esc(v['--pc-agent'])}"></span>
                </div>
              </div>
              <div class="m-between" style="width:100%">
                <span class="bold truncate" style="font-size:11.5px">${esc(cleanName)}</span>
                <span class="m-badge ${active ? 'verm' : 'gray'}" style="font-size:9.5px;padding:1px 5px">${esc(active ? t('qp_active_badge') : tag)}</span>
              </div>
            </button>
          `
        }).join('')}
      </div>
    `
  } else if (mui.meSub === 'memory') {
    subHtml = `
      <div class="m-card">
        <div class="m-between">
          <strong style="font-size:13px">${esc(t('m_mem_quick_title'))}</strong>
          <span class="m-badge mint">Memory.md</span>
        </div>
        <div class="m-omni-box" style="height:36px">
          <input id="m-mem-inp" type="text" placeholder="${esc(t('m_mem_quick_ph'))}" />
          <button type="button" id="m-mem-add" class="m-send-btn">+</button>
        </div>
      </div>
      ${(me.memorySentences || []).map((m) => `
        <div class="m-card" style="padding:11px 13px;gap:5px">
          <div style="font-size:12.8px;font-weight:600">${esc(tx(m.text))}</div>
          <div class="m-between">
            <span class="muted" style="font-size:11px">${esc(tx(m.source))}</span>
            <button type="button" data-m-del-mem="${esc(m.id)}" class="m-btn-link" style="font-size:11px;color:var(--pc-muted)">${esc(isEn() ? 'Remove' : '移除')}</button>
          </div>
        </div>
      `).join('')}
    `
  } else if (mui.meSub === 'connectors') {
    subHtml = (me.connectors || []).map((c) => `
      <div class="m-card" style="padding:12px 13px">
        <div class="m-between">
          <div>
            <div class="bold" style="font-size:13.5px">${esc(tx(c.name))}</div>
            <div class="muted" style="font-size:11px">${esc(tx(c.statusText))} · ${esc(tx(c.accountHint))}</div>
          </div>
          <span class="m-badge ${c.level === 'interact' ? 'verm' : c.level === 'read' ? 'mint' : 'gray'}">${esc(c.level)}</span>
        </div>
        <div class="m-seg">
          ${[
            { k: 'off', l: t('m_conn_off') },
            { k: 'read', l: t('m_conn_read') },
            { k: 'interact', l: t('m_conn_interact') },
          ].map((lv) => `<button type="button" data-m-conn="${esc(c.id)}" data-m-lv="${lv.k}" class="${c.level === lv.k ? 'active' : ''}">${esc(lv.l)}</button>`).join('')}
        </div>
      </div>
    `).join('')
  } else {
    subHtml = (me.pages || []).map((pg) => `
      <article class="m-card">
        <div class="m-between">
          <strong style="font-size:13.5px">${esc(tx(pg.title))}</strong>
          <span class="m-badge ${pg.pinned ? 'verm' : 'gray'}">${esc(pg.pinned ? (isEn() ? 'Pinned' : '常驻') : (isEn() ? 'Board' : '看板'))}</span>
        </div>
        <div class="muted" style="font-size:12px;line-height:1.5">${esc(tx(pg.summary))}</div>
      </article>
    `).join('')
  }

  vp.innerHTML = `
    <section class="m-hero-card" style="padding:12px 13px">
      <div class="m-row" style="gap:11px">
        ${ownerAvatarHtml(42)}
        <div style="flex:1;min-width:0">
          <div class="bold truncate" style="font-size:15px">${esc(ownerName())} · ${esc(tx(me.profile?.title || '我的个人空间'))}</div>
          <div class="muted truncate" style="font-size:11.5px;margin-top:2px">${esc(t('m_me_sync_sub', { name: assistantName() }))}</div>
        </div>
        <button type="button" id="m-edit-agent" class="m-btn soft" style="height:28px;font-size:11.5px">${esc(t('m_me_avatar_btn'))}</button>
      </div>
    </section>

    <div class="m-seg">
      <button type="button" data-mmesub="themes" class="${mui.meSub === 'themes' ? 'active' : ''}">${esc(t('m_me_sub_themes'))}</button>
      <button type="button" data-mmesub="memory" class="${mui.meSub === 'memory' ? 'active' : ''}">${esc(t('m_me_sub_memory'))}</button>
      <button type="button" data-mmesub="connectors" class="${mui.meSub === 'connectors' ? 'active' : ''}">${esc(t('m_me_sub_conns'))}</button>
      <button type="button" data-mmesub="pages" class="${mui.meSub === 'pages' ? 'active' : ''}">${esc(t('m_me_sub_pages'))}</button>
    </div>

    ${subHtml}
  `

  $('m-edit-agent')?.addEventListener('click', () => openAssistantProfileSheet())
  vp.querySelectorAll('[data-mmesub]').forEach((b) => {
    b.onclick = () => { mui.meSub = b.dataset.mmesub; renderMeTab() }
  })
  vp.querySelectorAll('[data-m-lang]').forEach((b) => {
    b.onclick = () => {
      setLanguageMode(b.dataset.mLang)
      renderAll()
      showToast(isEn() ? 'Switched to English' : '已切换为简体中文')
    }
  })
  $('m-auto-scheme')?.addEventListener('change', (e) => {
    themeEngine.updateSettings({ autoDetectColorScheme: Boolean(e.target.checked) })
    renderAll()
  })
  vp.querySelectorAll('[data-m-pick-theme]').forEach((b) => {
    b.onclick = () => {
      const applied = themeEngine.commitTheme(b.dataset.mPickTheme)
      renderAll()
      showToast(t('toast_theme_changed', { name: tx(applied.name) }))
    }
  })
  const addMem = async () => {
    const val = $('m-mem-inp')?.value.trim()
    if (!val) return
    await apiPost('/desk/me/memory', { action: 'add', section: 'rhythm', text: val })
    showToast(isEn() ? 'Saved to Memory.md' : '已存入个人偏好')
    await refresh()
  }
  $('m-mem-add')?.addEventListener('click', () => void addMem())
  $('m-mem-inp')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') void addMem() })
  vp.querySelectorAll('[data-m-del-mem]').forEach((b) => {
    b.onclick = async () => {
      await apiPost('/desk/me/memory', { action: 'delete', id: b.dataset.mDelMem })
      showToast(isEn() ? 'Preference removed' : '已移除该条偏好')
      await refresh()
    }
  })
  vp.querySelectorAll('[data-m-conn]').forEach((b) => {
    b.onclick = async () => {
      await apiPost('/desk/me/connectors', { id: b.dataset.mConn, level: b.dataset.mLv })
      showToast(isEn() ? 'Permission updated' : '已更新应用连接权限')
      await refresh()
    }
  })
}

/* ==================== SLIDE-UP iOS BOTTOM SHEETS ==================== */
function openSheetHtml(title, bodyHtml, onMount) {
  const bd = $('m-sheet-backdrop')
  const sh = $('m-sheet')
  if (!bd || !sh) return
  sh.innerHTML = `
    <div class="m-sheet-grab"></div>
    <div class="m-sheet-head">
      <strong style="font-size:14.5px">${title}</strong>
      <button type="button" id="m-sheet-close" class="m-btn soft" style="height:27px;padding:0 11px;font-size:11.5px">${esc(t('btn_done'))}</button>
    </div>
    <div class="m-sheet-body">${bodyHtml}</div>
  `
  bd.classList.remove('hidden')
  $('m-sheet-close').onclick = () => closeSheet()
  bd.onclick = (e) => { if (e.target === bd) closeSheet() }
  if (onMount) onMount(sh)
}

function closeSheet() {
  themeEngine.cancelPreview()
  $('m-sheet-backdrop')?.classList.add('hidden')
  if ($('m-sheet')) $('m-sheet').innerHTML = ''
}

function openThemeSheet() {
  const st = themeEngine.getState()
  openSheetHtml(esc(isEn() ? 'Color Theme (VS Code Sync)' : '切换颜色主题（与桌面同步）'), `
    <div class="m-theme-grid">
      ${st.themes.map((tItem) => {
        const comp = compileThemeVars(tItem, st.customizations)
        const v = comp.vars
        const active = st.committedId === tItem.id
        const cleanName = tx(tItem.name).replace('（默认）', '').replace('（默认深色）', '').replace(' (Default)', '').replace(' (Default Dark)', '')
        return `
          <button type="button" data-sh-theme="${esc(tItem.id)}" class="m-theme-tile ${active ? 'active' : ''}">
            <div class="m-theme-preview" style="background:${esc(v['--pc-bg'])}">
              <div style="background:${esc(v['--sm-rail-bg'])}"></div>
              <div style="background:${esc(v['--sm-sidebar-bg'])};padding:4px">
                <div style="height:10px;border-radius:3px;background:${esc(v['--sm-hero-bg'])}"></div>
              </div>
              <div style="background:${esc(v['--sm-stage-bg'])};padding:5px;display:flex;align-items:flex-end;justify-content:flex-end">
                <span style="width:18px;height:6px;border-radius:99px;background:${esc(v['--pc-agent'])}"></span>
              </div>
            </div>
            <span class="bold truncate" style="font-size:11.5px;width:100%">${esc(cleanName)}</span>
          </button>
        `
      }).join('')}
    </div>
  `, (sh) => {
    sh.querySelectorAll('[data-sh-theme]').forEach((b) => {
      b.onclick = () => {
        const applied = themeEngine.commitTheme(b.dataset.shTheme)
        renderAll()
        closeSheet()
        showToast(t('toast_theme_changed', { name: tx(applied.name) }))
      }
    })
  })
}

function openBrainSheet(tab = 'memory') {
  const me = mui.data?.me || {}
  const rows = tab === 'skills'
    ? (me.skills || []).map((s) => `<div class="m-card" style="padding:10px 12px"><div class="m-between"><strong>${esc(tx(s.name))}</strong><span class="m-badge mint">${esc(tx(s.sourceLabel || '已启用'))}</span></div><div class="muted" style="font-size:11.5px">${esc(tx(s.desc))}</div></div>`).join('')
    : `<img src="/assets/dream-cycle.gif" alt="" style="width:100%;border-radius:13px;border:1px solid var(--pc-line)" />` +
      (me.memorySentences || []).slice(0, 6).map((m) => `<div class="m-card" style="padding:10px 12px"><div class="bold" style="font-size:12.5px">${esc(tx(m.text))}</div><div class="muted" style="font-size:11px">${esc(tx(m.source))}</div></div>`).join('')
  openSheetHtml(esc(t('brain_drawer_title', { name: assistantName() })), rows)
}

function openNewspaperSheet() {
  const ed = mui.data?.editions?.[0]
  if (!ed) return
  openSheetHtml(`${esc(t('digest_title'))} · ${esc(tx(ed.tab))}`, `
    <div style="text-align:center;padding:8px 0;border-top:2px solid var(--pc-ink);border-bottom:1px solid var(--pc-ink)">
      <div class="muted" style="font-size:10px;letter-spacing:0.18em;text-transform:uppercase">${esc(t('digest_eyebrow'))}</div>
      <div class="serif" style="font-size:22px;font-weight:700;margin-top:2px">${esc(t('digest_title'))}</div>
      <div class="muted" style="font-size:11px">${esc(tx(ed.vol))}</div>
    </div>
    <div class="serif" style="font-size:17px;font-weight:700;line-height:1.4">${esc(tx(ed.headline))}</div>
    <div class="muted" style="font-size:12.5px;line-height:1.55">${esc(tx(ed.lead))}</div>
    ${(ed.topPending || []).map((it, i) => `
      <div class="m-card" style="padding:10px 12px">
        <div class="bold" style="font-size:13px">${i + 1}. ${esc(tx(it.title))}</div>
        <div class="muted" style="font-size:11.5px">${esc(tx(it.meta))}</div>
      </div>
    `).join('')}
  `)
}

function openEpisodeSheet(epId) {
  const ep = mui.data?.episodes?.find((x) => x.id === epId)
  if (!ep) return
  const draft = getDraftText(ep)
  openSheetHtml(esc(tx(ep.title)), `
    <div class="m-wrap">
      <span class="m-badge mint">${esc(t('synced_from', { sor: ep.systemOfRecord }))}</span>
      <span class="m-badge gray">${esc(tx(ep.person))}</span>
    </div>
    <div class="muted" style="font-size:12.5px;line-height:1.5">${esc(ep.summary ? tx(ep.summary) : t('card_default_desc'))}</div>
    <div class="bold" style="font-size:12px">${esc(isEn() ? 'Reply Draft (editable):' : '回复草稿（可直接编辑）：')}</div>
    <textarea id="m-ep-draft-ta" rows="4" style="width:100%;padding:10px;border-radius:12px;border:1.25px solid var(--pc-ink);background:var(--sm-input-bg);font-size:13px;line-height:1.5;outline:none">${esc(draft)}</textarea>
    <div class="m-between">
      <button type="button" id="m-ep-save-draft" class="m-btn soft">${esc(isEn() ? 'Save Draft' : '保存修改')}</button>
      <button type="button" id="m-ep-approve-now" class="m-btn ink">${esc(t('btn_confirm_send_short'))}</button>
    </div>
    ${(ep.wiki || []).length ? `
      <div class="bold" style="font-size:12px;padding-top:4px">${esc(isEn() ? 'Original Context & Sources:' : '原始消息与来源记录：')}</div>
      ${ep.wiki.map((w) => `<div class="m-card" style="padding:9px 11px;font-size:12px">${esc(tx(w.text))}</div>`).join('')}
    ` : ''}
  `, () => {
    $('m-ep-save-draft')?.addEventListener('click', async () => {
      const txt = $('m-ep-draft-ta').value.trim()
      await apiPost('/desk/draft', { episodeId: ep.id, text: txt, feedback: isEn() ? 'Draft updated on mobile.' : '已在手机端更新草稿。' })
      closeSheet()
      showToast(isEn() ? 'Draft saved' : '已保存草稿修改')
      await refresh()
    })
    $('m-ep-approve-now')?.addEventListener('click', async () => {
      const txt = $('m-ep-draft-ta').value.trim()
      if (txt !== draft) await apiPost('/desk/draft', { episodeId: ep.id, text: txt })
      closeSheet()
      await refresh()
      const fresh = mui.data?.episodes?.find((x) => x.id === ep.id)
      if (fresh) approveEpisodeWithUndo(fresh)
    })
  })
}

async function openRoomSheet(roomId) {
  const room = (mui.data?.chats?.items || []).find((r) => r.id === roomId)
  if (!room) return
  if (!mui.roomMessages[roomId]) {
    try {
      const res = await apiGet(`/core/account/chats/${encodeURIComponent(roomId)}/messages`)
      mui.roomMessages[roomId] = res.items || []
    } catch {
      mui.roomMessages[roomId] = []
    }
  }
  const msgs = mui.roomMessages[roomId]
  openSheetHtml(`${esc(tx(room.name))} (${esc(t('m_ro_sync'))})`, msgs.length
    ? msgs.slice(-8).map((m) => `
        <div class="m-card" style="padding:9px 11px;gap:3px">
          <div class="m-between" style="font-size:11px"><span class="bold">${esc(tx(m.senderName || m.sender || '成员'))}</span><span class="muted">${fmtTime(m.sentAt || m.createdAt)}</span></div>
          <div style="font-size:12.5px;line-height:1.48">${esc(tx(m.text || m.content || ''))}</div>
        </div>
      `).join('')
    : `<div class="muted">${esc(isEn() ? 'No recent messages.' : '暂无更多消息记录。')}</div>`)
}

function openPtyOrPermSheet(sessId) {
  const s = (mui.data?.runtime?.sessions || []).find((x) => x.id === sessId)
  if (!s) return
  const perm = s.turns?.find((tTurn) => tTurn.status === 'blocked' && tTurn.permission && !tTurn.permission.decision)?.permission
  openSheetHtml(`${esc(isEn() ? 'Terminal' : '交互终端')} · ${esc(tx(s.title))}`, `
    ${perm ? `
      <div class="m-card focus" style="padding:10px 12px">
        <div class="bold" style="font-size:12px;color:var(--pc-warn)">${esc(t('m_perm_Needs_confirm'))}</div>
        <div class="m-cmd-box mono">$ ${esc(perm.command)}</div>
        <div class="m-wrap">
          <button type="button" id="m-sh-allow-once" class="m-btn ink">${esc(t('m_perm_allow_once'))}</button>
          <button type="button" id="m-sh-reject" class="m-btn soft">${esc(t('m_perm_reject'))}</button>
        </div>
      </div>
    ` : ''}
    <div class="m-cmd-box mono" id="m-pty-log" style="max-height:180px;overflow-y:auto">
      ${(s.ptyLog || []).map((l) => `<div style="color:${l.kind === 'warn' ? '#f6c065' : l.kind === 'ok' ? '#6ee7b7' : l.kind === 'in' ? '#b7a9ff' : '#d4d4dc'}">${esc(l.text)}</div>`).join('')}
    </div>
    <div class="m-wrap">
      ${['123456', 'sso-login', 'git status', 'go test'].map((cmd) => `<button type="button" data-sh-pty="${esc(cmd)}" class="m-omni-chip mono">${esc(cmd === '123456' ? 'OTP 123456' : cmd)}</button>`).join('')}
    </div>
  `, (sh) => {
    $('m-sh-allow-once')?.addEventListener('click', async () => {
      await apiPost(`/desk/permissions/${encodeURIComponent(perm.id)}`, { decision: 'once' })
      closeSheet()
      showToast(isEn() ? 'Approved (allow_once)' : '已允许本次执行')
      await refresh()
      setTimeout(() => void refresh(), 950)
    })
    $('m-sh-reject')?.addEventListener('click', async () => {
      await apiPost(`/desk/permissions/${encodeURIComponent(perm.id)}`, { decision: 'reject' })
      closeSheet()
      showToast(isEn() ? 'Command denied' : '已拒绝执行')
      await refresh()
    })
    sh.querySelectorAll('[data-sh-pty]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/pty/exec', { sessionId: s.id, runtimeId: s.runtimeId, cmd: b.dataset.shPty })
        await refresh()
        openPtyOrPermSheet(s.id)
      }
    })
  })
}

function openAssistantProfileSheet() {
  const assets = [
    { id: 'supamec', l: 'SupaMec' },
    { id: 'hermes', l: isEn() ? 'Badge' : '徽章版' },
    { id: 'codex', l: 'Codex' },
    { id: 'claude', l: 'Claude' },
    { id: 'manus', l: 'Manus' },
    { id: 'chatgpt', l: 'Spark' },
  ]
  const p = mui.data?.me?.profile || {}
  openSheetHtml(esc(isEn() ? 'Customize Assistant' : '自定义个人助手'), `
    <div class="m-row" style="gap:8px">
      <input id="m-prof-name" type="text" value="${esc(assistantName())}" maxlength="24" style="flex:1;height:36px;padding:0 11px;border-radius:10px;border:1.25px solid var(--pc-ink);background:var(--sm-input-bg);font-weight:700" placeholder="${esc(isEn() ? 'Assistant name' : '助手名字')}" />
      <button type="button" id="m-prof-save" class="m-btn ink">${esc(isEn() ? 'Save' : '保存')}</button>
    </div>
    <div class="muted" style="font-size:11.5px">${esc(isEn() ? 'Choose character avatar:' : '选择助手头像形象：')}</div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">
      ${assets.map((a) => `
        <button type="button" data-m-asset="${a.id}" class="m-card" style="align-items:center;padding:10px;cursor:pointer;border-color:${(p.assistantAvatarAsset || 'supamec') === a.id ? 'var(--pc-agent)' : 'var(--pc-line)'}">
          <img src="/assets/${a.id}.png" alt="" class="m-av" style="width:40px;height:40px" />
          <span class="bold" style="font-size:11.5px">${esc(a.l)}</span>
        </button>
      `).join('')}
    </div>
  `, (sh) => {
    $('m-prof-save')?.addEventListener('click', async () => {
      const next = $('m-prof-name').value.trim()
      if (!next) return
      await apiPost('/desk/me/identity', { assistantName: next })
      closeSheet()
      showToast(isEn() ? `Renamed to ${next}` : `已更新名字为 ${next}`)
      await refresh()
    })
    sh.querySelectorAll('[data-m-asset]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/me/identity', { assistantAvatarKind: 'asset', assistantAvatarAsset: b.dataset.mAsset })
        closeSheet()
        showToast(isEn() ? 'Avatar updated' : '已更新助手形象')
        await refresh()
      }
    })
  })
}

/* ==================== RENDER LOOP & SSE LIFECYCLE ==================== */
function renderAll() {
  renderStudioBar()
  if (!mui.data) return
  renderTopChrome()
  if (mui.tab === 'chief') renderChiefTab()
  else if (mui.tab === 'desk') renderDeskTab()
  else if (mui.tab === 'runtime') renderRuntimeTab()
  else renderMeTab()
}

async function refresh() {
  try {
    const nextData = await apiGet('/desk/bootstrap')
    if (mui.buildId && nextData.uiBuildId && mui.buildId !== nextData.uiBuildId) {
      window.location.reload()
      return
    }
    mui.buildId = nextData.uiBuildId
    mui.data = nextData
    const hasRunning =
      mui.data.episodes.some((e) => e.job?.status === 'running') ||
      (mui.data.runtime?.sessions || []).some((s) => s.status === 'working')
    if (hasRunning && !mui.pollTimer) {
      mui.pollTimer = setInterval(() => {
        const tag = document.activeElement?.tagName
        if (mui.renaming || tag === 'INPUT' || tag === 'TEXTAREA') return
        void refresh()
      }, 950)
    } else if (!hasRunning && mui.pollTimer) {
      clearInterval(mui.pollTimer)
      mui.pollTimer = null
    }
    renderAll()
  } catch (err) {
    showToast(t('core_error', { msg: err.message }))
  }
}

let es = null
function connectSse() {
  if (es) { try { es.close() } catch {}; es = null }
  es = new EventSource('/core/events')
  es.onopen = () => { mui.sseLive = true; renderTopChrome() }
  es.addEventListener('ready', () => { mui.sseLive = true; void refresh() })
  es.addEventListener('inbox.changed', () => { mui.sseLive = true; void refresh() })
  es.onerror = () => {
    mui.sseLive = false
    renderTopChrome()
    if (document.hidden && es) { try { es.close() } catch {}; es = null }
  }
}
window.addEventListener('pagehide', () => { if (es) { try { es.close() } catch {}; es = null } })
window.addEventListener('beforeunload', () => { if (es) { try { es.close() } catch {}; es = null } })
document.addEventListener('visibilitychange', () => { if (!document.hidden && !es) connectSse() })

/* ==================== PERSISTENT GLOBAL BINDINGS ==================== */
$('m-toggle-frame')?.addEventListener('click', () => {
  mui.bare = !mui.bare
  renderStudioBar()
})
$('m-studio-lang')?.addEventListener('click', () => {
  toggleLanguage()
  renderAll()
})
$('m-dynamic-island')?.addEventListener('click', () => {
  mui.tab = 'runtime'
  renderAll()
})
$('m-btn-unfreeze')?.addEventListener('click', async () => {
  await apiPost('/desk/outbound/stop', { frozen: false })
  showToast(isEn() ? 'Sending resumed' : '已恢复对外发送')
  await refresh()
})
$('m-undo-btn')?.addEventListener('click', () => clearUndo(true))

onLanguageChange(() => {
  renderAll()
})

document.querySelectorAll('[data-mtab]').forEach((btn) => {
  btn.onclick = () => {
    mui.tab = btn.dataset.mtab
    renderAll()
  }
})

await refresh()
connectSse()
