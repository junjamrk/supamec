import { approvalLocation, rankPending } from './data/desk-model.js'
import { askPrivately } from './data/chief.js'
import { createRuntimeController } from './runtime-ui.js'
import { PICTURES } from './data/pictures.js'
import { createProfileController, renderAssistantAvatarHtml, renderOwnerAvatarHtml } from './profile-ui.js'
import { createWorkspace } from './workspace-ui.js'
import { chiefSetupId, cliIconHtml, icon, setupButton } from './session-view.js'
import { createThemeEngine, compileThemeVars, isThemeDark, isThemeHighContrast } from './theme-engine.js'
import { t, themeText, isEn, toggleLanguage, onLanguageChange } from './i18n.js'
import { createDeskApi } from './data/desk-api.js'
import { confirmTaskReply } from './delivery-review.js'
import { outboundRequest } from './data/outbound.js'

const themeEngine = createThemeEngine()

const AGENTS = Object.create(null)
function agentOf(id) {
  const known = typeof AGENTS !== 'undefined' ? AGENTS[id] : null
  return known || { id: id || 'agent', name: id || 'Agent', role: 'ACP', img: 'supamec' }
}
function agentAvatar(id, size) {
  const ag = agentOf(id)
  if (typeof PICTURES !== 'undefined' && PICTURES.has(ag.img)) {
    return avatarHtml({ img: ag.img, label: ag.name }, size)
  }
  return typeof cliIconHtml === 'function' ? cliIconHtml(ag.preset ?? 'custom', ag.name, size) : ''
}
function syncAgents(list) {
  for (const key of Object.keys(AGENTS)) delete AGENTS[key]
  for (const ag of list || []) AGENTS[ag.id] = ag
}

function loadLookMode() {
  try {
    if (typeof localStorage === 'undefined') return 'standard'
    const v = localStorage.getItem('supamec.look.v1')
    return (v === 'glass' || v === 'studio' || v === 'standard') ? v : 'standard'
  } catch {
    return 'standard'
  }
}

function applyLookMode(mode) {
  const valid = (mode === 'glass' || mode === 'studio') ? mode : 'standard'
  if (typeof document !== 'undefined' && document.documentElement?.dataset) {
    document.documentElement.dataset.smLook = valid
  }
  return valid
}

function setLookMode(nextMode) {
  const valid = applyLookMode(nextMode)
  ui.lookMode = valid
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('supamec.look.v1', valid)
  } catch {}
  if (typeof renderStage === 'function' && ui.data) renderStage()
}

function renderLookSwitchHtml() {
  const cur = ui.lookMode || 'standard'
  const items = [
    { id: 'studio', label: 'Studio' },
    { id: 'standard', label: 'Standard' },
    { id: 'glass', label: 'Glass' },
  ]
  return `<div class="us-look-switch" role="group" aria-label="${esc(isEn() ? 'Surface Look' : '表面质感')}">${items.map((it) => `<button type="button" data-us-look="${it.id}" class="${cur === it.id ? 'active' : ''}">${it.label}</button>`).join('')}</div>`
}

function aiDotMatrixSvg(size = 15) {
  const pts = [
    [2, 2], [7, 2], [12, 2],
    [2, 7], [7, 7], [12, 7],
    [2, 12], [7, 12], [12, 12],
  ]
  return `<svg class="us-ai-matrix" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" style="flex-shrink:0">${pts.map(([x, y], i) => `<rect x="${x}" y="${y}" width="2.4" height="2.4" rx="0.8" fill="${i % 2 === 0 ? 'var(--pc-agent)' : 'var(--pc-green)'}"/>`).join('')}</svg>`
}

function onlineSourcesCountOf(data) {
  const wsSources = data?.workspace?.sources
  if (Array.isArray(wsSources)) {
    return wsSources.filter((s) => s.on || s.phase === 'connected').length
  }
  const summaryCount = data?.workspace?.settings?.summary?.connectedSources
  if (Number.isFinite(summaryCount)) return summaryCount
  const accounts = data?.workspace?.settings?.accounts
  if (Array.isArray(accounts)) return accounts.length
  const sessions = data?.workspace?.sessions
  if (Array.isArray(sessions)) {
    return new Set(sessions.map((s) => s.sourceId).filter(Boolean)).size
  }
  return 0
}

function renderDraftCitationsHtml(ep) {
  if (ep.customDraft || !Array.isArray(ep.draftParts) || !ep.draftParts.length) {
    return esc(getDraftPlainText(ep))
  }
  return ep.draftParts.map((part) => {
    if (!part.cite) return esc(part.text)
    const c = part.cite
    const attrs = c.obsId
      ? `data-cite-obl="${esc(c.obligationId)}" data-cite-obs="${esc(c.obsId)}"`
      : c.eventRef
        ? `data-cite-obl="${esc(c.obligationId)}" data-cite-ev="${esc(c.eventRef)}"`
        : ''
    return `<button type="button" class="us-cite-chip" ${attrs} title="${esc(c.detail || c.label || '')}">${esc(part.text)} <span class="mono" style="opacity:0.75">[${esc(c.label || '1')}]</span></button>`
  }).join('')
}

const veil = document.getElementById('privacy-veil')
const ui = {
  data: null,
  route: 'chief',
  renamingAssistant: false, // false | 'sidebar' | 'header'
  expandedFoldEpId: null,
  deskSub: 'canvas',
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
  get privacy() { return veil.open },
  chiefUnread: false,
  sseLive: false,
  pollTimer: null,
  ruleState: null,        // { originId, proposal, selectedIndices, dryRun, ackIds, busy, error }
  undoAction: null,
  hudBentoOpen: false,
  appearPopOpen: false,
  canvasInspectId: null,
  lookMode: loadLookMode(),
}

applyLookMode(ui.lookMode)

const $ = (id) => document.getElementById(id)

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

function nextEveningIso() {
  const clock = ui.data.workspace.chief.eveningTime || '18:30'
  const [hour, minute] = clock.split(':').map(Number)
  const date = new Date()
  date.setHours(hour, minute, 0, 0)
  if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1)
  return date.toISOString()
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

const deskApi = await createDeskApi({
  getData: () => ui.data,
  activeExecution: () => ui.route.startsWith('session:') ? ui.route.slice(8) : undefined,
  confirmRedLines: (risks, reply) => confirmTaskReply(esc, risks, reply),
})
const apiGet = (path) => deskApi.apiGet(path)
const apiPost = (path, body = {}) => deskApi.apiPost(path, body)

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
  return ui.data?.me?.profile?.name || t('me_short')
}
function assistantDisplayName() {
  return ui.data?.me?.profile?.assistantName || 'Mec'
}

function avatarHtml(opts, size = 40) {
  if (opts?.cli) return cliIconHtml(opts.cli, opts.label, size)
  if (opts?.img) {
    return `<img src="/assets/${esc(opts.img)}.png" alt="${esc(opts.label || '')}" class="avatar-img" style="width:${size}px;height:${size}px;" />`
  }
  const bg = opts?.color || '#17634e'
  const initial = Array.from(opts?.label || t('me_short'))[0]
  const ch = opts?.monogram || initial
  // The prototype uses 40% for title initials and 42% for a distinct room mark.
  const scale = Array.from(ch).length > 1 ? 0.36 : ch === initial ? 0.4 : 0.42
  return `<span class="avatar-mono" style="width:${size}px;height:${size}px;background:${esc(bg)};font-size:${Math.max(12, Math.round(size * scale))}px;">${esc(ch)}</span>`
}

function showUndo(text, onCommit, onCancel, seconds = 5, approval = null) {
  if (ui.undoAction) return setBannerError(t('desk_action_busy'))
  const action = { approval, onCancel, timer: null }
  ui.undoAction = action
  $('undo-text').textContent = `${text}（${seconds}s）`
  $('undo-bar').style.width = '100%'
  $('undo-toast').classList.remove('hidden')
  const total = seconds * 1000
  action.remaining = total
  action.since = ui.privacy || document.hidden ? null : Date.now()
  action.timer = setInterval(async () => {
    if (ui.undoAction !== action || !action.timer || action.since === null || document.hidden || ui.privacy) return
    const left = Math.max(0, action.remaining - (Date.now() - action.since))
    $('undo-bar').style.width = `${(left / total) * 100}%`
    $('undo-text').textContent = `${text}（${Math.ceil(left / 1000)}s）`
    if (left <= 0) {
      clearInterval(action.timer)
      action.timer = null
      $('undo-toast').classList.add('hidden')
      try { await onCommit() } finally { ui.undoAction = null }
    }
  }, 100)
}

function clearUndo() {
  const action = ui.undoAction
  if (!action?.timer) return
  clearInterval(action.timer)
  $('undo-toast').classList.add('hidden')
  ui.undoAction = null
  void action.onCancel?.()
}

let lastRefresh = 0
let lastApplied = 0
const draftEdits = new Map()
const rewrites = new Map()
let chiefRequest
async function refresh() {
  const request = ++lastRefresh
  try {
    const nextData = await apiGet('/desk/bootstrap')
    if (request < lastApplied) return
    lastApplied = request
    if (ui.data && ui.data.workspace.chief.scope !== nextData.workspace.chief.scope) {
      draftEdits.clear()
      rewrites.clear()
      chiefRequest = null
      ui.chiefDraft = ''
      ui.renamingAssistant = false
      ui.route = 'chief'
      ui.selectedId = null
      clearUndo()
      profileCtrl.closeProfileModal()
      profileCtrl.closeSettingsModal()
      rtCtrl.closeModals()
      rtCtrl.resetClientDrafts()
      workspace.closeSetup()
      $('modal-palette').classList.add('hidden')
      $('palette-input').value = ''
    }
    for (const [id, edit] of draftEdits) {
      if (request > edit.through || !updateDraft(nextData, id, edit.version, edit.text)) draftEdits.delete(id)
    }
    ui.data = nextData
    syncAgents(nextData.agents)
    setBannerError('')
    cancelChangedApproval()
    const hasRunning =
      ui.data.episodes.some((e) => e.job?.status === 'running') ||
      (ui.data.runtime?.sessions || []).some((s) => s.status === 'working')
    if (hasRunning && !ui.pollTimer) {
      ui.pollTimer = setInterval(() => {
        const activeTag = document.activeElement?.tagName
        if (ui.renamingAssistant || activeTag === 'INPUT' || activeTag === 'TEXTAREA') return
        void refresh()
      }, 3000)
    } else if (!hasRunning && ui.pollTimer) {
      clearInterval(ui.pollTimer); ui.pollTimer = null
    }
    const active = document.activeElement
    const input = ['custom-draft-box', 'pa-input', 'sess-turn-input', 'rt-draft-cwd', 'rt-draft-prompt'].includes(active?.id) ? active : null
    renderAll()
    if (input) {
      const field = $(input.id)
      if (field && !field.disabled && field.dataset.episode === input.dataset.episode && field.value === input.value) {
        field.focus({ preventScroll: true })
        field.setSelectionRange(input.selectionStart, input.selectionEnd)
      }
    }
  } catch (err) {
    if (request !== lastRefresh) return
    setBannerError(t('session_connection_error', { msg: err.message }))
  }
}

function connectSse() {
  deskApi.watch(() => void refresh(), (ok) => {
    ui.sseLive = ok
    const dot = $('sse-dot')
    if (dot) {
      dot.classList.toggle('live', ok)
      dot.title = t(ok ? 'sse_live' : 'sse_reconnecting')
    }
    rtCtrl?.renderDock()
  })
}

function applyStaticLocaleDom() {
  document.title = t('app_title_desk')
  const bg = $('boot-greeting-text'); if (bg) bg.textContent = t('boot_greeting')
  const unknown = ui.data?.meta.stopUnknown
  $('frozen-banner-text').textContent = t(unknown ? 'pauseUnknown' : 'frozen_banner')
  $('btn-unfreeze').textContent = t(unknown ? 'macRetry' : 'resume_send')
  $('btn-unfreeze').disabled = pauseChanging
  const langBtn = $('btn-dock-lang')
  if (langBtn) {
    langBtn.textContent = isEn() ? '中' : 'EN'
    langBtn.title = t('rail_lang_tip')
    langBtn.setAttribute('aria-label', t('railLanguage'))
  }
  $('btn-dock-theme').title = t('rail_theme_tip')
  $('btn-dock-theme').setAttribute('aria-label', t('railTheme'))
  $('modal-theme-picker').setAttribute('aria-label', t('railTheme'))
  $('dock-telemetry').setAttribute('aria-label', t('dockTelemetry'))
  $('dock-edge-strip').title = t('railShow') + ' (⌘⇧B)'
  $('dock-edge-strip').setAttribute('aria-label', t('railShow'))
  const stBtn = $('btn-app-settings')
  stBtn.title = t('setup_toggle') + ' (⌘,)'
  stBtn.setAttribute('aria-label', t('setup_toggle'))
  $('runtime-dock').setAttribute('aria-label', t('session_nav'))
  $('dispatch-close').textContent = t('session_cancel')
  $('info-close').textContent = t('session_close')
  $('rule-title').textContent = t('desk_detail_rule_title')
  $('rule-close').textContent = t('session_close')
  $('rules-list-title').textContent = t('desk_detail_rules_title')
  $('rules-list-close').textContent = t('session_close')
  const dt = $('drawer-title'); if (dt) dt.textContent = t('drawer_context_title')
  const ds = $('drawer-sub'); if (ds) ds.textContent = t('drawer_context_sub')
  const dc = $('drawer-close'); if (dc) dc.textContent = t('btn_close_esc')
  const ub = $('undo-btn'); if (ub) ub.textContent = t('btn_undo')
}

function renderAll() {
  applyStaticLocaleDom()
  if (!ui.data) return
  $('frozen-banner').classList.toggle('hidden', !ui.data.meta.frozen)
  rtCtrl.renderDock()
  profileCtrl.syncDockMe()
  renderSidebar()
  renderStage()
  workspace.renderSetup()
  drawLivingMecCanvases()
  themeEngine.syncWordmarkImages(themeEngine.getState().isDark)
}

function buildMecPulseLines() {
  const d = ui.data
  if (!d) return [t('boot_greeting')]
  const saved = d.meta.filteredCount ?? d.meta.mergedSaved
  const working = (d.runtime?.sessions || []).find((s) => s.status === 'working' || s.status === 'blocked')
  const memCnt = d.me?.memorySentences?.length ?? 0
  return [
    t('pulse_filter', { n: saved }),
    working ? t('pulse_subagent', { title: working.title }) : t('pulse_sandbox_ready'),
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
  try { await apiPost('/desk/me/identity', { assistantName: next }) }
  catch (error) { renderAll(); return setBannerError(error.message) }
  await refresh()
}

function renderSidebar() {
  const box = $('sidebar-scroll')
  const { chief } = ui.data.workspace
  const pendingCnt = ui.data.episodes.filter((e) => e.status === 'pending').length
  const runningCnt =
    ui.data.episodes.filter((e) => e.job?.status === 'running').length +
    (ui.data.runtime?.sessions || []).filter((s) => s.status === 'working').length
  const blockedCnt = (ui.data.runtime?.sessions || []).filter((s) => s.status === 'blocked' || s.ptyNeedsOtp).length
  const pulseLines = buildMecPulseLines()
  const chiefActive = ui.route === 'chief' || ui.route === 'briefings'
  const locale = isEn() ? 'en-US' : 'zh-CN'
  const next = chief.nextBriefingAt ? new Date(chief.nextBriefingAt) : null
  const nextTitle = next && t('next_briefing', {
    stamp: next.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }),
  })
  const briefingTime = chief.briefingTime || next?.toLocaleTimeString(locale, { timeStyle: 'short', hourCycle: 'h23' }) || ''

  box.innerHTML = `
    <button type="button" id="btn-side-search" class="us-side-search" title="${esc(isEn() ? 'Search tasks, commands, or ask Mec (⌘K)' : '搜索待办、命令或直接问 ' + assistantDisplayName() + ' (⌘K)')}">
      <span class="row" style="gap:7px;min-width:0">
        <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.75"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <span class="truncate">${esc(isEn() ? 'Search or ask…' : '搜索或问 ' + assistantDisplayName() + '…')}</span>
      </span>
      <kbd class="us-kbd">⌘K</kbd>
    </button>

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
            ${chief.briefingTime ? esc(t('mec_sub_ready', { tab: t('brief_name') })) : esc(t('mec_sub_default'))}
          </div>
        </div>
      </div>

      <div class="mec-hero-pulse-bar">
        ${aiDotMatrixSvg(14)}
        <svg width="32" height="13" viewBox="0 0 42 16" aria-hidden="true" style="flex-shrink:0">
          <path class="mec-ecg-svg-path" d="M0 9 L9 9 L13 2 L18 14 L23 5 L27 9 L42 9" />
        </svg>
        <span id="mec-hero-ticker" class="truncate" style="font-size:11px;font-weight:600;color:var(--pc-ink)">${esc(pulseLines[mecPulseIdx % pulseLines.length])}</span>
      </div>

      <div class="mec-hero-shortcuts">
        <span class="mec-hero-chip sx-hero-chip"><b>${Number(chief.needs)}</b> ${t('need_you')}</span>
        <span class="mec-hero-chip sx-hero-chip"><b>${Number(chief.suggested)}</b> ${t('suggestions')}</span>
        <span class="mec-hero-chip sx-hero-chip"${nextTitle ? ` title="${esc(nextTitle)}"` : ''}>${t('brief_name')} ${esc(briefingTime)}</span>
      </div>
    </div>

    <button data-route="desk" class="us-nav-row ${ui.route === 'desk' ? 'active' : ''}">
      ${ui.route === 'desk' ? '<span class="side-bar"></span>' : ''}
      <span class="us-nav-ico">${icon('canvas', 16)}</span>
      <span class="us-nav-title">${esc(t('clues_tasks'))}</span>
      ${pendingCnt > 0
        ? `<span class="count-pill">${pendingCnt}</span>`
        : `<span class="us-nav-meta" style="color:var(--pc-green)">${esc(t('tasks_all_clear'))}</span>`}
    </button>

    ${workspace.sidebar()}
  `

  document.getElementById('btn-side-search')?.addEventListener('click', () => openPalette())
  const heroCard = document.getElementById('mec-hero-card')
  const activateChiefHome = () => {
    const wasAlreadyChief = ui.route === 'chief'
    ui.route = 'chief'
    ui.chiefUnread = false
    workspace.closeSetup()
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
      if (e.target.closest('input') || e.target.closest('[data-mec-rename]') || e.target.closest('[data-mec-customize]')) return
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
    brandLogo.title = t('brand_home', { name: assistantDisplayName() })
    brandLogo.onclick = () => activateChiefHome()
  }
  box.querySelector('[data-mec-customize]')?.addEventListener('click', (e) => {
    e.stopPropagation()
    profileCtrl.openProfileModal('assistant')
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
  box.querySelectorAll('[data-route]').forEach(button => {
    button.onclick = () => {
      const target = button.dataset.route
      workspace.closeSetup()
      if (target.startsWith('session:')) rtCtrl.openSessionStage(target.slice(8))
      else workspace.go(target)
    }
  })
  drawLivingMecCanvases()
}

let pauseChanging = false
async function changePause(frozen) {
  if (pauseChanging) return
  pauseChanging = true
  if (frozen) {
    if (ui.undoAction?.approval) clearUndo()
    if (ui.route === 'chief' || (ui.route === 'desk' && ui.deskSub === 'queue')) renderStage()
  }
  $('btn-unfreeze').disabled = true
  if ($('btn-stop')) $('btn-stop').disabled = true
  try {
    const saved = await apiPost('/desk/outbound/stop', { frozen })
    if (saved?.stopped !== frozen || saved.on !== frozen) throw Error(t('pauseUnconfirmed'))
    ui.data.meta.frozen = frozen
    ui.data.meta.stopUnknown = false
  } catch {
    ui.data.meta.frozen = true
    ui.data.meta.stopUnknown = true
  } finally {
    lastApplied = ++lastRefresh
    pauseChanging = false
    renderAll()
  }
  await refresh()
  if (ui.data.meta.stopUnknown || ui.data.meta.frozen !== frozen) setBannerError(t('pauseUnconfirmed'))
}

function stopBtnHtml() {
  return ui.data.meta.frozen && !ui.data.meta.stopUnknown
    ? `<button id="btn-stop" class="btn-danger"><span class="dot-white"></span>${esc(t('btn_stopped'))}</button>`
    : `<button id="btn-stop" class="btn-pill" title="${esc(t('btn_stop_tip'))}"><span class="dot-red"></span>${esc(t('btn_stop'))}</button>`
}

function privacyBtnHtml() {
  return `<button id="btn-privacy" class="btn-icon-circle" title="${esc(t('btn_privacy_tip'))}" aria-label="${esc(t('btn_privacy_tip'))}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>`
}

function syncUndoVisibility() {
  const action = ui.undoAction
  if (!action?.timer) return
  if (ui.privacy || document.hidden) {
    if (action.since !== null) action.remaining -= Math.max(0, Date.now() - action.since)
    action.since = null
  } else if (action.since === null) action.since = Date.now()
}

function showVeil() {
  if (ui.privacy) return
  $('privacy-title').textContent = t('privacy_title')
  $('privacy-desc').textContent = t('privacy_desc')
  $('btn-privacy-off').textContent = t('privacy_resume')
  veil.showModal()
  syncUndoVisibility()
}

function bindStageChrome() {
  const stopBtn = $('btn-stop')
  if (stopBtn) {
    stopBtn.disabled = pauseChanging
    stopBtn.onclick = () => changePause(ui.data.meta.stopUnknown || !ui.data.meta.frozen)
  }
  const privBtn = $('btn-privacy')
  if (privBtn) privBtn.onclick = showVeil
}

function renderStage() {
  cancelChangedApproval()
  $('source-drawer').classList.add('hidden')
  if (ui.route === 'desk') renderDeskStage()
  else if (ui.route === 'chief') renderChiefStage()
  else if (ui.route.startsWith('runtime:')) {
    rtCtrl.renderRuntimeStage(ui.route.slice(8))
    if (ui.route.startsWith('runtime:')) workspace.assistantResults()
  } else if (ui.route.startsWith('session:')) rtCtrl.renderSessionStage(ui.route.slice(8))
  else workspace.renderPage()
  bindStageChrome()
}

function renderDeskStage() {
  const incomplete = ui.data.meta.verificationIncomplete
  const mergedPart = ui.data.meta.mergedSaved > 0 ? t('tasks_merged_part', { n: ui.data.meta.mergedSaved }) : ''
  $('stage-header').innerHTML = `
    <div>
      <div class="row">
        <h1 class="stage-title">${esc(t('clues_tasks'))}</h1>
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
        <button data-sub="canvas" class="${ui.deskSub === 'canvas' ? 'active' : ''}">${esc(t('clues_canvas'))}</button>
      </div>
      <button id="btn-refresh" class="btn-icon-circle" title="${esc(t('computer_refresh'))}" aria-label="${esc(t('computer_refresh'))}">↻</button>
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  document.querySelectorAll('[data-sub]').forEach((b) => {
    b.onclick = () => { ui.deskSub = b.dataset.sub; renderStage() }
  })
  $('btn-refresh').onclick = () => void refresh()

  if (ui.deskSub === 'queue') renderDeskQueue()
  else renderDeskCanvas()
}

function describeIntel(ep, allPending, mode) {
  const en = isEn()
  const person = ep.person
  if (ep.staleReason) {
    return {
      signal: en ? 'Paused · New update' : '新消息已暂停',
      cls: 'badge-warn',
      why: en ? `New update from ${person}; previous draft paused` : `${person}发来新消息，旧草稿已暂停`,
      ...agentSuggestion(ep, en),
    }
  }
  if (ep.job?.status === 'running') {
    const nm = agentOf(ep.job.agent).name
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
    const send = approvalControl(ep)
    return {
      signal: en ? 'Draft updated' : '草稿已更新',
      cls: 'badge-green',
      why: send.disabled ? t('desk_action_review') : (en ? 'Draft updated with latest findings; ready to send' : '草稿已填入最新核对结果，确认后即可发送'),
      qLabel: send.label,
      disabled: send.disabled,
      qAct: 'approve',
    }
  }
  if (ep.mergedCount > 1) {
    return {
      signal: en ? `Grouped ${ep.mergedCount} → 1` : `已合并 ${ep.mergedCount} → 1 条`,
      cls: 'badge-green',
      why: mode === 'quick'
        ? (en ? `Quick reply · Resolve ${ep.mergedCount} pings in one message` : `快速回复 · 1 条回复同时处理 ${ep.mergedCount} 项`)
        : (en ? `Combined ${ep.mergedCount} messages from ${person} into 1 draft` : `已把 ${person} 的 ${ep.mergedCount} 条消息合并为 1 份草稿`),
      ...agentSuggestion(ep, en),
    }
  }
  return {
    signal: en ? `Waiting ${ep.ageHours}h` : `已等待 ${ep.ageHours}h`,
    cls: 'badge-neutral',
    why: mode === 'quick' ? (en ? 'Single request · Ready to reply' : '单条请求 · 可直接核对回复') : (en ? `Open request from ${person}` : `来自 ${person} 的待回复消息`),
    ...agentSuggestion(ep, en),
  }
}

/** Hand the item to the first available ACP agent, or just open it when none is configured. */
function agentSuggestion(ep, en) {
  if (!ep.suggestedAgent) return { qLabel: en ? 'Open' : '查看', qAct: 'open' }
  const name = agentOf(ep.suggestedAgent).name
  return { qLabel: en ? `Check with ${name}` : `让 ${name} 核对`, qAct: 'dispatch', qAgent: ep.suggestedAgent }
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
  const ready = pending.filter((e) => e.job?.status === 'done' && !approvalControl(e).disabled)
  const batch = pending.filter((e) => !e.job && e.suggestedAgent).slice(0, 3)
  if (stale) {
    const sTitle = stale.title.split('·').pop()?.trim()
    return {
      headline: en ? `Re-run first: ${sTitle}` : `先更新草稿：${sTitle}`,
      body: en ? 'A new message arrived — previous draft was paused and moved to the top.' : '刚收到对方的新消息，已暂停旧草稿并将其排到第一位。',
      batch: [],
    }
  }
  if (running.length) {
    const names = [...new Set(running.map((e) => agentOf(e.job.agent).name))].join(en ? ', ' : '、')
    const other = pending.find((e) => e.job?.status !== 'running')
    const oTitle = other ? other.title.split('·').pop()?.trim() : ''
    return {
      headline: en ? `${names} working in background` : `${names} 正在后台准备`,
      body: other ? (en ? `Meanwhile, you can review "${oTitle}".` : `等待期间，可以先处理「${oTitle}」。`) : (en ? 'Results will update the reply draft automatically.' : '完成后会自动填入回复草稿。'),
      batch: [],
    }
  }
  if (ready.length === pending.length) {
    return {
      headline: en ? `${ready.length} drafts ready to send` : `${ready.length} 项草稿已准备就绪`,
      body: en ? 'Review sources, then confirm sending.' : '依次核对原文来源即可确认发送。',
      batch: [],
    }
  }
  if (ready.length > 0) {
    const rTitle = ready[0].title.split('·').pop()?.trim()
    return {
      headline: en ? `${ready.length} ready — review & send` : `${ready.length} 项已就绪，可优先发送`,
      body: en ? `"${rTitle}" has been verified and is ready for your confirmation.` : `「${rTitle}」已完成核对，可直接确认发送。`,
      batch,
    }
  }
  const top = pending[0]
  const short = top.title.split('·').pop()?.trim() || top.title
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
  cancelChangedApproval()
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
          <span class="muted">${esc(ep.person)}</span>
        </div>
        <div class="q-title">${esc(ep.title)}</div>
        <div class="q-why">${esc(intel.why)}</div>
        ${ep.job?.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
        <div class="between">
          <button data-qact="${intel.qAct}" data-qid="${esc(ep.id)}" data-qagent="${esc(intel.qAgent)}" ${intel.disabled ? 'disabled' : ''} class="${intel.qAct === 'approve' ? 'btn-ink-sm' : `btn-chip ${intel.qAct === 'dispatch' ? 'accent' : ''}`}">
            ${intel.qAct === 'dispatch' && intel.qAgent ? agentAvatar(intel.qAgent, 15) : ''}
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
        <div class="bold truncate">${esc(ep.title)}</div>
        <div class="muted truncate">${esc(ep.tag)}</div>
      </div>
      <span class="badge ${ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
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
        <div class="strategy-head">${esc(strat.headline)}</div>
        <div class="text-xs muted leading">${esc(strat.body)}</div>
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
        <button id="t-shield" class="shield-toggle" aria-expanded="${ui.shieldOpen}">
          <span class="row" style="gap:6px;min-width:0"><span class="dot-green"></span><span class="truncate">${esc(t('desk_detail_quiet', { n: shieldedCount }))}</span></span>
          <span class="muted">${esc(ui.shieldOpen ? `${t('docs_hide')} ▾` : `${t('rtui_view')} ▸`)}</span>
        </button>
        <div class="row-wrap" style="gap:5px">
          ${ui.data.meta.mergedSaved ? `<span class="badge badge-neutral">${esc(t('desk_detail_grouped', { n: ui.data.meta.mergedSaved }))}</span>` : ''}
          <span class="badge badge-neutral">${esc(t('desk_detail_done', { n: done.length }))}</span>
          <span class="badge badge-neutral">${esc(t('desk_detail_waiting', { n: watching.length }))}</span>
        </div>
        <div class="${ui.shieldOpen ? '' : 'hidden'} stack-sm" style="padding-top:8px;border-top:1px solid var(--pc-line);">
          ${watching.length ? `<div class="text-xs muted bold">${esc(t('desk_detail_waiting_group'))}</div><div>${watching.map(compactHtml).join('')}</div>` : ''}
          ${done.length ? `<div class="text-xs muted bold">${esc(t('desk_detail_completed_today'))}</div><div>${done.map(compactHtml).join('')}</div>` : ''}
        </div>
      </div>

      ${showTip ? `
        <div class="tip-card">
          <div class="between">
            <span class="bold" style="color:var(--pc-agent)">${esc(t('desk_detail_rule_tip'))}</span>
            <button id="btn-dismiss-tip" class="btn-link muted">${esc(t('learning_dismiss'))}</button>
          </div>
          <div class="muted leading">${esc(mergedEp.person)} ${esc(t('desk_detail_rule_prompt', { n: mergedEp.mergedCount }))}</div>
          <div><button id="btn-tip-run" class="btn-purple">${esc(t('desk_detail_rule_preview'))}</button></div>
        </div>
      ` : ''}

      <div class="between text-xs muted" style="padding:2px 4px;">
        <span>${esc(t('desk_detail_rules'))}</span>
        <button id="btn-manage-rules" class="btn-link">${esc(t('desk_detail_manage_rules', { n: ui.data.rules.length }))}</button>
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
        await apiPost('/desk/jobs/dispatch', { agent: b.dataset.qagent, episodeId: qid, episodeTitle: ep.title })
        await refresh()
      } else if (act === 'agent') {
        rtCtrl.openRuntimePanel(b.dataset.qagent)
      } else if (act === 'approve') {
        triggerApprove(ep)
      } else if (act === 'open') {
        ui.selectedId = qid; ui.mobileDetail = true; renderDeskQueue()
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
  if (!ep) { box.innerHTML = `<div class="empty-box">${esc(t('desk_detail_no_selection'))}</div>`; return }

  const primaryMember = ep.members[0]
  const citeMap = {}
  if (ep.draftParts) ep.draftParts.forEach((p) => { if (p.cite) citeMap[p.cite.id] = p.cite })
  const activeCite = ui.activeCite ? citeMap[ui.activeCite] : null
  const send = approvalControl(ep, true)
  const undoAllowed = primaryMember?.undoUntil && Date.parse(primaryMember.undoUntil) > Date.now()

  box.innerHTML = `
    ${window.innerWidth <= 960 ? `<div><button id="btn-back-q" class="btn-pill">${esc(t('desk_detail_back'))}</button></div>` : ''}

    <div>
      <div class="row-wrap text-xs">
        <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
        <span class="muted">${esc(ep.ownerLabel)}</span>
        ${ep.subBadges.map((s) => `<span class="badge badge-neutral">${esc(s)}</span>`).join('')}
        <button id="btn-to-canvas" class="btn-link ml-auto">${esc(t('desk_detail_locate'))}</button>
      </div>
      <h2 class="detail-h2">${esc(ep.title)}</h2>
    </div>

    ${ep.staleReason ? `
      <div class="panel-warn">
        <span><strong>感知联动保护 ·</strong> ${esc(ep.staleReason)}</span>
        <button id="btn-rerun-stale" class="btn-ink-sm" style="background:var(--pc-warn)">用新消息重跑 ${esc(agentOf(ep.suggestedAgent).name)}</button>
      </div>
    ` : ''}

    <!-- Summary & Context -->
    <section class="panel-neutral">
      <div class="between text-xs muted">
        <span class="bold" style="color:var(--pc-ink)">${esc(t('desk_detail_context'))}</span>
        <span>${esc(t('desk_detail_linked'))}</span>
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

    ${ep.status === 'pending' ? (() => {
      const allAgents = Object.values(AGENTS)
      const recAgent = allAgents.find((ag) => ag.id === ep.suggestedAgent) || allAgents[0]
      const altAgents = recAgent ? allAgents.filter((ag) => ag.id !== recAgent.id) : []
      return `
      <!-- Step 1: Delegation & Execution -->
      <section class="panel-card">
        <div class="between text-xs">
          <span class="bold">${esc(t('desk_detail_delegate'))}</span>
          <span class="muted">${esc(t('desk_detail_precheck'))}</span>
        </div>
        <div class="row-wrap" style="align-items:center">
          ${recAgent ? `
            <button data-dispatch="${esc(recAgent.id)}" class="btn-chip rec">
              ${agentAvatar(recAgent.id, 18)}
              <span>${esc(t(ep.suggestedAgent === recAgent.id ? 'desk_detail_ask_suggested' : 'desk_detail_ask', { name: recAgent.name }))}</span>
            </button>
          ` : ''}
          ${altAgents.length ? `
            <details class="us-more-agents">
              <summary class="btn-chip">${esc(isEn() ? 'Other agent ▾' : '换个助手 ▾')}</summary>
              <div class="us-more-agents-pop">
                ${altAgents.map((ag) => `
                  <button type="button" data-dispatch="${esc(ag.id)}" class="us-pop-row">
                    ${agentAvatar(ag.id, 16)}
                    <span>${esc(t('desk_detail_ask', { name: ag.name }))}</span>
                  </button>
                `).join('')}
              </div>
            </details>
          ` : ''}
          ${ep.externalLink ? `<button id="btn-ext-link" class="btn-ink-sm">${esc(ep.externalLink.label)}</button>` : ''}
        </div>
        ${ep.job ? `
          <div class="job-strip ${ep.job.status === 'stale' ? 'stale' : ''}">
            <div class="between">
              <div class="row bold">
                ${agentAvatar(ep.job.agent, 20)}
                <span>${esc(ep.job.summary)}</span>
              </div>
              <button data-goto-agent="${esc(ep.job.agent)}" class="btn-link">${esc(t('desk_detail_open_run'))}</button>
            </div>
            ${ep.job.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
            ${ep.job.bullets?.length ? `<ul>${ep.job.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
          </div>
        ` : `<div class="text-xs muted">${esc(t('desk_dispatch_hint'))}</div>`}
        ${rtCtrl.renderEpisodeSessionsHtml(ep)}
      </section>`
    })() + `

      <!-- Step 2: Cited Reply Draft & Actions -->
      ${ep.replyStatusKey ? `<div class="panel-card bold">${esc(t(ep.replyStatusKey))}</div>` : ''}
      ${ep.draftParts ? `
        <section class="panel-card elevated">
          <div class="between row-wrap text-xs" style="gap:6px;">
            <div class="row" style="gap:8px;min-width:0;">
              <span class="bold" style="white-space:nowrap;">② ${esc(t('conv_draft'))}</span>
              <span class="muted truncate">${esc(ep.targetLabel)}</span>
            </div>
            <span class="muted" style="white-space:nowrap;">${esc(t('desk_detail_cite_hint'))}</span>
          </div>

          ${ep.customDraft !== null
            ? `<textarea id="custom-draft-box" data-episode="${esc(ep.id)}" rows="3" class="composer-textarea"></textarea>`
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
                    ${esc(t('desk_detail_revise_hours', { hours: activeCite.knowledgeHours === 48 ? 72 : 48 }))}
                  </button>` : ''}
                ${activeCite.obsId ? `<button data-inspect-obs="${esc(activeCite.obligationId)}:${esc(activeCite.obsId)}" class="btn-chip">${esc(t('desk_detail_view_observation'))}</button>` : ''}
                ${activeCite.eventRef ? `<button data-inspect-msg="${esc(activeCite.obligationId)}|${esc(activeCite.eventRef)}" class="btn-chip">${esc(t('desk_detail_find_message'))}</button>` : ''}
              </div>
            </div>
          ` : ''}

          ${ep.feedback ? `<div class="text-xs bold" style="color:var(--pc-green)">${esc(ep.feedback)}</div>` : ''}

          <div class="row-wrap">
            <input id="chief-inline-input" type="text" class="inline-input" placeholder="${esc(t('desk_detail_revise_hint'))}" />
            <button data-tone="soft" class="btn-pill">${esc(isEn() ? 'Friendlier' : '语气更温和')}</button>
            <button data-tone="short" class="btn-pill">${esc(isEn() ? 'One-liner' : '精简成一句')}</button>
            ${ep.customDraft !== null ? `<button id="btn-restore-cite" class="btn-pill">${esc(t('macDeskRestoreDraft'))}</button>` : ''}
          </div>

          <div class="action-bar">
            <button id="btn-approve" ${send.disabled ? 'disabled' : ''} class="btn-ink">${esc(send.label)}</button>
            <div style="position:relative">
              <button id="btn-snooze" class="btn-pill">${esc(isEn() ? 'Snooze ▾' : '稍后提醒 ▾')}</button>
              <div id="snooze-menu" class="popover-menu ${ui.snoozeOpen ? '' : 'hidden'}">
                <button data-snz="1h">${esc(isEn() ? 'In 1 hour' : '1 小时后提醒')}</button>
                <button data-snz="tomorrow">${esc(isEn() ? 'Tomorrow 09:30' : '明早 09:30')}</button>
                <button data-snz="complete">${esc(isEn() ? 'Until resolved' : '等事项办结')}</button>
                ${(primaryMember?.replyTargets ?? []).map((rt) => `<button data-snz="reply:${esc(rt.token)}">${esc(isEn() ? `Wait for reply: ${rt.label}` : `等对方回复：${rt.label}`)}</button>`).join('')}
                <button data-snz="evening">${esc(isEn() ? 'Move to evening digest' : '收进晚间简报')}</button>
              </div>
            </div>
            <button id="btn-ignore-rule" class="btn-pill muted">${esc(t('desk_detail_mute_similar'))}</button>
            ${!send.disabled ? `<span class="text-xs muted ml-auto">${esc(isEn() ? '5s undo before it leaves' : '发出前 5 秒内可撤回')}</span>` : ''}
          </div>
        </section>` : ''}
    ` : `
      <section class="panel-dashed">
        <span>
          ${ep.blockedBy ? `条件 Watch 生效中：等待「${esc(ep.blockedBy.title)}」完结后自动唤醒。`
            : ep.coreBucket === 'snoozed' ? esc(t('desk_detail_snoozed', { tag: ep.tag }))
            : ep.status === 'done' ? esc(t('desk_detail_completed'))
            : esc(t('desk_detail_monitoring'))}
        </span>
        <div class="row-wrap">
          ${undoAllowed ? `<button id="btn-core-undo" class="btn-purple">${esc(t('desk_detail_undo_snooze'))}</button>` : ''}
          ${ep.coreBucket === 'snoozed' ? `<button id="btn-core-resume" class="btn-ink-sm">${esc(t('desk_detail_resume'))}</button>` : ''}
        </div>
      </section>
    `}
    <details class="us-tl-fold" ${ep.status !== 'pending' ? 'open' : ''}>
      <summary class="us-tl-summary">
        <span class="bold" style="color:var(--pc-ink)">${esc(t('desk_detail_history', { n: ep.timeline.length }))} ▾</span>
        <span class="muted">${esc(t('desk_detail_synced'))}</span>
      </summary>
      <div class="timeline" style="margin-top:10px">
        ${ep.timeline.map((entry) => `
          <div class="tl-item">
            <span class="tl-dot"></span>
            <div class="row-wrap text-xs muted">
              <span class="mono">${esc(entry.at)}</span>
              <span class="bold" style="color:var(--pc-ink)">${esc(entry.actor)}</span>
              <span class="badge badge-neutral">${esc(entry.kind)}</span>
              ${entry.obsId ? `<button data-inspect-obs="${esc(entry.obligationId)}:${esc(entry.obsId)}" class="btn-link">${esc(t('desk_detail_view_observation'))}</button>` : ''}
              ${entry.eventRef ? `<button data-inspect-msg="${esc(entry.obligationId)}|${esc(entry.eventRef)}" class="btn-link">${esc(t('desk_detail_view_thread'))}</button>` : ''}
            </div>
            <p class="tl-text">${esc(entry.text)}</p>
          </div>
        `).join('')}
      </div>
    </details>
  `

  const back = $('btn-back-q')
  if (back) back.onclick = () => { ui.mobileDetail = false; renderDeskQueue() }
  $('btn-to-canvas').onclick = () => {
    ui.deskSub = 'canvas'; renderStage()
    setTimeout(() => {
      const n = document.querySelector(`[data-node-id="${CSS.escape(ep.id)}"]`)
      if (n) { n.classList.add('pulse-focus'); setTimeout(() => n.classList.remove('pulse-focus'), 2500) }
    }, 60)
  }
  const rerun = $('btn-rerun-stale')
  if (rerun) rerun.onclick = async () => { await apiPost('/desk/jobs/dispatch', { agent: ep.suggestedAgent, episodeId: ep.id, episodeTitle: ep.title }); await refresh() }
  document.querySelectorAll('[data-dispatch]').forEach((b) => {
    b.onclick = async () => { await apiPost('/desk/jobs/dispatch', { agent: b.dataset.dispatch, episodeId: ep.id, episodeTitle: ep.title }); await refresh() }
  })
  document.querySelectorAll('[data-goto-agent]').forEach((b) => {
    b.onclick = () => {
      const a = b.dataset.gotoAgent
      if (AGENTS[a]) rtCtrl.openRuntimePanel(a)
      else { workspace.settings('assistants') }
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
          draftVersion: ep.draftVersion,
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
  document.querySelectorAll('[data-tone]').forEach(b => {
    b.onclick = () => reviseDraft(ep, b.textContent.trim())
  })
  const ci = $('chief-inline-input')
  if (ci) ci.onkeydown = event => {
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.isComposing && ci.value.trim()) void reviseDraft(ep, ci.value.trim())
  }
  const appr = $('btn-approve')
  const cbox = $('custom-draft-box')
  const displayed = getDraftPlainText(ep)
  if (appr) appr.onclick = () => triggerApprove(ep, cbox?.value ?? displayed)
  if (cbox) {
    cbox.value = displayed
    cbox.oninput = cbox.onchange = () => {
      if (!cbox.isConnected || ep.customDraft === cbox.value) return
      void saveDraft(ep, cbox.value).catch(error => setBannerError(error.message))
      const next = approvalControl(ep, true)
      appr.disabled = next.disabled
      appr.textContent = next.label
      const quick = document.querySelector('.q-card.active [data-qact="approve"]')
      if (quick) {
        quick.disabled = next.disabled
        quick.querySelector('span').textContent = next.disabled ? next.label : t('btn_confirm_send_short')
      }
    }
  }
  const rest = $('btn-restore-cite')
  if (rest) rest.onclick = async () => { await saveDraft(ep, null); await refresh() }
  const snz = $('btn-snooze')
  if (snz) snz.onclick = () => { ui.snoozeOpen = !ui.snoozeOpen; renderEpisodeDetail() }
  document.querySelectorAll('[data-snz]').forEach((o) => {
    o.onclick = async () => {
      ui.snoozeOpen = false
      const val = o.dataset.snz
      if (val === 'evening') {
        await applyCoreSnooze(ep, { time: nextEveningIso() }, t('session_earlier'))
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
}

async function applyCoreSnooze(ep, until, label) {
  if (ui.undoAction) return setBannerError(t('desk_action_busy'))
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
  return ep.customDraft ?? (ep.draftParts || []).map((p) => p.text).join('')
}

function updateDraft(data, id, version, text) {
  const ep = data.episodes.find(e => e.id === id)
  if (!ep || ep.draftVersion !== version) return false
  ep.customDraft = text
  for (const row of data.workspace.sessions) {
    if (row.episodeId === id && row.draft) row.draft.text = getDraftPlainText(ep)
  }
  return true
}

async function saveDraft(ep, text) {
  if (!updateDraft(ui.data, ep.id, ep.draftVersion, text)) throw Error(t('session_draft_changed'))
  draftEdits.set(ep.id, { text, version: ep.draftVersion, through: lastRefresh })
  cancelChangedApproval()
  return apiPost('/desk/draft', { episodeId: ep.id, draftVersion: ep.draftVersion, text })
}

async function reviseDraft(ep, instruction, edit) {
  const draft = edit?.text ?? (ep && getDraftPlainText(ep))
  if (!draft?.trim()) return setBannerError(t('session_draft_empty'))
  if (ui.privacy || rewrites.has(ep.id)) return
  if (!ui.data.meta.owner || ep.members.some(m => m.owner !== ui.data.meta.owner)) {
    return setBannerError(t('session_draft_changed'))
  }
  const request = {}
  rewrites.set(ep.id, request)
  const version = task => JSON.stringify([task.draftVersion, task.primaryId, task.roomId, task.originStream, task.status,
    task.members.map(m => [m.id, m.owner, m.actionVersion]), getDraftPlainText(task)])
  const before = version(ep)
  try {
    const question = [t('session_revise'), instruction, draft].join('\n\n')
    const answer = (await askPrivately(apiPost, question, ep.originStream)).trim()
    if (rewrites.get(ep.id) !== request) return
    if (answer.length > 4000) return setBannerError(t('mac_room_replyLimit'))
    const current = ui.data.episodes.find(e => e.id === ep.id)
    if (!current || current.staleReason || version(current) !== before || (edit && !edit.current())) {
      return setBannerError(t('session_draft_changed'))
    }
    await saveDraft(current, answer)
    await refresh()
  } catch (error) {
    if (rewrites.get(ep.id) === request) setBannerError(error.message)
  } finally {
    if (rewrites.get(ep.id) === request) rewrites.delete(ep.id)
  }
}

function sendingEnabled() {
  return !pauseChanging && ui.data?.can?.send === true && ui.data.meta?.frozen === false && !ui.data.meta.stopUnknown
}

function approvalControl(ep, shortcut = false) {
  if (ep.replyStatusKey) return { disabled: true, label: t(ep.replyStatusKey) }
  if (sendingEnabled() && getDraftPlainText(ep).trim() && outboundRequest(ep, ui.data)) {
    return { disabled: false, label: t(shortcut ? 'btn_confirm_send' : 'btn_confirm_send_short') }
  }
  let label = t('desk_action_unavailable')
  if (ui.data.meta.frozen && !ui.data.meta.stopUnknown) label = t('btn_stopped')
  else if (ep.staleReason) label = isEn() ? 'Context updated · Re-run first' : '有新消息 · 请先重新生成'
  return { disabled: true, label }
}

function matchesApproval({ id, version, text, location, edited, cancelled }) {
  if (cancelled || !location || approvalLocation(id, ui.route, ui) !== location) return false
  const current = ui.data.episodes.find(e => e.id === id)
  const editor = document.querySelector('[data-conv-draft]')
  if (!sendingEnabled() || outboundRequest(current, ui.data)?.version !== version) return false
  return edited ? editor?.dataset.episode === id && editor.value === text : editor?.dataset.episode !== id || editor.value === text
}

function cancelChangedApproval() {
  const action = ui.undoAction
  if (action?.approval && !action.approval.cancelled && !matchesApproval(action.approval)) {
    action.approval.cancelled = true
    clearUndo()
    setBannerError(t('desk_action_changed'))
  }
}

function replyTarget(ep) {
  return String(ep.targetLabel || ep.person || '').replace(/^(?:拟发往|发送至|To)\s*·\s*/, '')
}

function triggerApprove(ep, text = ep && getDraftPlainText(ep), room) {
  if (!ep || !text?.trim()) return setBannerError(t('session_no_send'))
  if (text !== getDraftPlainText(ep) && document.querySelector('[data-conv-draft]')?.dataset.episode !== ep.id) {
    return setBannerError(t('desk_action_changed'))
  }
  const request = outboundRequest(ep, ui.data, room)
  if (!request) return setBannerError(t('conv_blocked'))
  const approval = {
    id: ep.id, version: request.version, text,
    location: approvalLocation(ep.id, ui.route, ui),
    edited: document.querySelector('[data-conv-draft]')?.dataset.episode === ep.id,
  }
  const isCurrent = () => matchesApproval(approval)
  if (!isCurrent()) return setBannerError(t('conv_blocked'))
  showUndo(
    t('undo_sending_to', { target: request.recipient }),
    async () => {
      if (!isCurrent()) return setBannerError(t('desk_action_changed'))
      try {
        const res = await apiPost('/desk/outbound/approve', { episodeId: ep.id, text, replyRevision: room?.replyRevision, isCurrent })
        if (res.ok && isCurrent() && ep.customDraft === text) await saveDraft(ep, null)
        ui.shieldOpen = true
        await refresh()
        if (!res.ok) setBannerError(t(res.cancelled ? 'toast_undone' : res.error ?? 'delivery_unknown'))
      } catch (err) {
        setBannerError(t('core_error', { msg: err.message }))
      }
    },
    null,
    5,
    approval,
  )
}

/* ==================== 2D FUNCTIONAL SPATIAL CANVAS ==================== */
function computeCanvasLayout(episodes, axis) {
  const groups = new Map()
  for (const ep of episodes) {
    const k = axis === 'project'
      ? ep.project
      : axis === 'person'
        ? ep.person
        : (ep.status === 'pending'
          ? t('desk_detail_pending_zone')
          : ep.status === 'watching'
            ? t('desk_detail_waiting_zone')
            : t('rtui_done'))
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
    const axisLabel = t(axis === 'project' ? 'desk_detail_project' : axis === 'person' ? 'desk_detail_person' : 'desk_detail_stage')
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
  const inspectEp = ui.canvasInspectId ? ui.data.episodes.find((e) => e.id === ui.canvasInspectId) : null
  const connectedIds = new Set()
  if (inspectEp) {
    connectedIds.add(inspectEp.id)
    for (const ed of ui.data.edges) {
      if (ed.from === inspectEp.id) connectedIds.add(ed.to)
      if (ed.to === inspectEp.id) connectedIds.add(ed.from)
    }
  }

  const renderCanvasSheetHtml = (ep) => {
    if (!ep) return ''
    const allAgents = Object.values(AGENTS)
    const recAg = allAgents.find((ag) => ag.id === ep.suggestedAgent) || allAgents[0] || null
    const draftTxt = getDraftPlainText(ep)
    const send = approvalControl(ep, false)
    return `
      <aside class="us-canvas-sheet" aria-label="${esc(ep.title)}">
        <div class="between">
          <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
          <div class="row" style="gap:6px">
            <button type="button" class="btn-link" data-canvas-jump-queue="${esc(ep.id)}">${esc(en ? 'Edit in list ->' : '在列表中编辑 ->')}</button>
            <button type="button" class="btn-pill" style="height:26px;padding:0 9px" data-canvas-close-sheet>${esc(en ? 'Close' : '收起')}</button>
          </div>
        </div>
        <strong style="font-size:15.5px;line-height:1.35">${esc(ep.title)}</strong>
        <div class="text-xs muted">${esc(ep.person)} · ${esc(ep.systemOfRecord)} · ${ep.ageHours}h</div>

        ${ep.staleReason ? `
          <div class="panel-warn" style="padding:8px 10px;font-size:12px">
            <span><strong>${esc(en ? 'Context updated ·' : '感知联动保护 ·')}</strong> ${esc(ep.staleReason)}</span>
          </div>
        ` : ''}

        <div class="us-plan-tray">
          ${(ep.wiki || []).map((w, i) => `
            <div class="text-xs leading">
              ${esc(w.text)}
              ${w.obsId ? `<button type="button" data-canvas-obs="${esc(w.obligationId)}:${esc(w.obsId)}" class="us-cite-chip">[${i + 1}] ${esc(w.refLabel)}</button>`
                : w.eventRef ? `<button type="button" data-canvas-msg="${esc(w.obligationId)}|${esc(w.eventRef)}" class="us-cite-chip">[${i + 1}] ${esc(w.refLabel)}</button>`
                : w.refLabel ? `<span class="badge badge-purple mono">[${i + 1}] ${esc(w.refLabel)}</span>` : ''}
            </div>
          `).join('')}
          ${draftTxt ? `
            <div style="border-top:1px solid var(--us-edge);padding-top:8px;margin-top:2px">
              <div class="text-xs bold" style="color:var(--pc-agent);margin-bottom:4px">${esc(t('send_to_prefix', { target: replyTarget(ep) }))}</div>
              <div class="us-plan-draft sx-auto-text">${esc(draftTxt)}</div>
            </div>
          ` : ''}
        </div>

        <div class="between row-wrap" style="gap:6px;margin-top:auto">
          ${recAg ? `
            <button type="button" class="btn-purple" style="height:30px;padding:0 12px" data-canvas-dispatch="${esc(ep.id)}" data-canvas-agent="${esc(recAg.id)}">
              ${agentAvatar(recAg.id, 15)}<span>${esc(t(ep.suggestedAgent === recAg.id ? 'desk_detail_ask_suggested' : 'desk_detail_ask', { name: recAg.name }))}</span>
            </button>
          ` : '<span></span>'}
          ${ep.status === 'pending' && draftTxt ? `
            <button type="button" class="btn-ink-sm" style="height:30px;padding:0 13px" ${send.disabled ? 'disabled' : ''} data-canvas-approve="${esc(ep.id)}">${esc(send.label)}</button>
          ` : ''}
        </div>
      </aside>
    `
  }

  $('stage-body').innerHTML = `
    <div class="canvas-col" style="position:relative">
      <div class="canvas-bar us-canvas-float-bar text-xs">
        <div class="pill-switch">
          <button data-axis="project" class="${ui.axis === 'project' ? 'active' : ''}">${esc(t('desk_detail_by_project'))}</button>
          <button data-axis="person" class="${ui.axis === 'person' ? 'active' : ''}">${esc(t('macDeskByPerson'))}</button>
          <button data-axis="stage" class="${ui.axis === 'stage' ? 'active' : ''}">${esc(t('desk_detail_by_status'))}</button>
        </div>
        <div class="row-wrap">
          <span class="btn-pill" style="height:28px">
            <button id="z-out" style="border:0;background:transparent;cursor:pointer;">−</button>
            <span class="mono us-tabular" style="width:38px;text-align:center;">${Math.round(ui.zoom * 100)}%</span>
            <button id="z-in" style="border:0;background:transparent;cursor:pointer;">+</button>
          </span>
          <button id="btn-relayout" class="btn-pill" style="height:28px">${esc(t('desk_detail_reset_layout'))}</button>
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

        <div class="canvas-dock us-canvas-dock-clean">
          <span class="muted hide-sm">${t('session_drop')}</span>
          ${Object.values(AGENTS).slice(0, 3).map((ag) => `<div data-dock="${esc(ag.id)}" class="dock-slot purple">${agentAvatar(ag.id, 16)}<span>${esc(t('desk_detail_send_to'))} ${esc(ag.name)}</span></div>`).join('')}
          <div data-dock="tomorrow" class="dock-slot green">${t('session_tomorrow')}</div>
          <div data-dock="evening" class="dock-slot neutral">${t('session_evening')}</div>
          <div data-dock="ignore" class="dock-slot danger">${t('session_ignore')}</div>
        </div>
      </div>

      ${inspectEp ? renderCanvasSheetHtml(inspectEp) : ''}
    </div>
  `

  $('canvas-nodes').innerHTML = ui.data.episodes.map((ep) => {
    const p = layout.pos[ep.id]
    const pinned = Boolean(ui.pins[ep.id])
    const running = ep.job?.status === 'running'
    const isSelected = inspectEp?.id === ep.id
    const isDimmed = inspectEp && !connectedIds.has(ep.id)
    return `
      <div data-node-id="${esc(ep.id)}" class="canvas-node ${ep.status === 'done' ? 'faded' : ''} ${isSelected ? 'is-selected-node' : ''} ${isDimmed ? 'is-dim-node' : ''}" style="left:${p.x}px;top:${p.y}px;">
        <div class="between text-xs">
          <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
          <div class="row" style="gap:4px">
            ${ep.job ? agentAvatar(ep.job.agent, 18) : ''}
            ${pinned ? `<button data-unpin="${esc(ep.id)}" class="btn-micro" title="${esc(t('desk_detail_unpin'))}">${esc(t('desk_detail_pinned'))}</button>` : ''}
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
          <button data-open-ep="${esc(ep.id)}" class="btn-link">${esc(t('desk_detail_open_task'))}</button>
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
      const activeEdge = inspectEp && (e.from === inspectEp.id || e.to === inspectEp.id)
      const dimEdge = inspectEp && !activeEdge
      const x1 = a.x + 122, y1 = a.y + 66, x2 = b.x + 122, y2 = b.y + 66
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2 - (e.kind === 'dashed' ? 42 : 18)
      const color = activeEdge ? 'var(--pc-agent)' : e.kind === 'watch' ? '#0f766e' : e.kind === 'dashed' ? '#e04f33' : 'rgba(24,24,27,0.22)'
      const mx = 0.25 * x1 + 0.5 * cx + 0.25 * x2
      const my = 0.25 * y1 + 0.5 * cy + 0.25 * y2
      if ((e.kind === 'dashed' || e.kind === 'watch') && !dimEdge) {
        labelHtml.push(`<button data-elbl="${esc(e.id)}" class="edge-pill ${e.kind}" style="left:${mx}px;top:${my}px;">${esc(e.label)}</button>`)
      }
      return `
        <g data-eid="${esc(e.id)}" style="cursor:${e.kind === 'dashed' ? 'pointer' : 'default'};opacity:${dimEdge ? '0.2' : '1'}">
          <path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" fill="none" stroke="transparent" stroke-width="18" />
          <path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="${activeEdge ? 3 : e.kind === 'solid' ? 1.5 : 2.4}" ${e.kind === 'dashed' ? 'stroke-dasharray="6 5"' : ''} />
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
        <div class="bold">${esc(edge.label)}</div>
        <div class="muted leading">${esc(edge.id.startsWith('clue')
          ? (en ? 'Linked by a Core clue: shared anchors, conversations or open loops across sources.' : '由 Core 线索关联：跨来源共享的锚点、会话或待办。')
          : (en ? 'Same project, both waiting on you.' : '同一项目，且都在等你处理。'))}</div>
      `
      pop.classList.remove('hidden')
    }
    svg.querySelectorAll('[data-eid]').forEach((g) => {
      g.onclick = (ev) => openEdgePop(ui.data.edges.find((x) => x.id === g.dataset.eid), ev)
    })
    labels?.querySelectorAll('[data-elbl]').forEach((btn) => {
      btn.onclick = (ev) => openEdgePop(ui.data.edges.find((x) => x.id === btn.dataset.elbl), ev)
    })
  }
  drawEdges(layout.pos)

  let justDragged = false
  document.querySelectorAll('[data-axis]').forEach((b) => { b.onclick = () => { ui.axis = b.dataset.axis; renderDeskCanvas() } })
  $('z-out').onclick = () => { ui.zoom = Math.max(0.75, +(ui.zoom - 0.1).toFixed(2)); renderDeskCanvas() }
  $('z-in').onclick = () => { ui.zoom = Math.min(1.25, +(ui.zoom + 0.1).toFixed(2)); renderDeskCanvas() }
  $('btn-relayout').onclick = () => { ui.pins = {}; ui.zoom = 1; ui.canvasInspectId = null; renderDeskCanvas() }
  $('canvas-scroller').onclick = (e) => {
    $('edge-pop').classList.add('hidden')
    if (justDragged) return
    if (!e.target.closest('.canvas-node, .us-canvas-sheet, .edge-pill, #edge-pop, .canvas-dock') && ui.canvasInspectId) {
      ui.canvasInspectId = null
      renderDeskCanvas()
    }
  }
  document.querySelectorAll('[data-open-ep]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      const id = b.dataset.openEp
      ui.canvasInspectId = ui.canvasInspectId === id ? null : id
      renderDeskCanvas()
    }
  })
  document.querySelectorAll('[data-canvas-close-sheet]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); ui.canvasInspectId = null; renderDeskCanvas() }
  })
  document.querySelectorAll('[data-canvas-jump-queue]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      ui.selectedId = b.dataset.canvasJumpQueue
      ui.deskSub = 'queue'
      ui.mobileDetail = true
      renderStage()
    }
  })
  document.querySelectorAll('[data-canvas-dispatch]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); rtCtrl.dispatchTo(b.dataset.canvasDispatch, b.dataset.canvasAgent) }
  })
  document.querySelectorAll('[data-canvas-approve]').forEach((b) => {
    const ep = ui.data.episodes.find((x) => x.id === b.dataset.canvasApprove)
    if (!ep) return
    const displayed = getDraftPlainText(ep)
    b.onclick = (e) => {
      e.stopPropagation()
      triggerApprove(ep, displayed)
    }
  })
  document.querySelectorAll('[data-canvas-obs]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      const [oblId, obsId] = b.dataset.canvasObs.split(':')
      void openObservationDrawer(oblId, obsId)
    }
  })
  document.querySelectorAll('[data-canvas-msg]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation()
      const [oblId, eventRef] = b.dataset.canvasMsg.split('|')
      void openMessageDrawer(oblId, eventRef)
    }
  })
  document.querySelectorAll('[data-unpin]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); delete ui.pins[b.dataset.unpin]; renderDeskCanvas() }
  })

  document.querySelectorAll('.canvas-node').forEach((node) => {
    node.onclick = (e) => {
      if (e.target.closest('button') || justDragged) return
      e.stopPropagation()
      const id = node.dataset.nodeId
      ui.canvasInspectId = ui.canvasInspectId === id ? null : id
      renderDeskCanvas()
    }
    node.onpointerdown = (e) => {
      if (e.target.closest('button')) return
      const id = node.dataset.nodeId
      const start = layout.pos[id]
      const ox = e.clientX, oy = e.clientY
      let moved = false, hoverDock = null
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

        hoverDock = null
        document.querySelectorAll('.dock-slot').forEach((s) => {
          const r = s.getBoundingClientRect()
          const hit = ev.clientX >= r.left - 8 && ev.clientX <= r.right + 8 && ev.clientY >= r.top - 12 && ev.clientY <= r.bottom + 12
          s.classList.toggle('over', hit)
          if (hit) hoverDock = s.dataset.rt || s.dataset.dock
        })
      }
      const onUp = async () => {
        node.removeEventListener('pointermove', onMove)
        node.removeEventListener('pointerup', onUp)
        if (!moved) return
        justDragged = true
        setTimeout(() => { justDragged = false }, 0)
        node.classList.remove('dragging')
        document.querySelectorAll('.canvas-node').forEach((o) => o.classList.remove('merge-target'))
        document.querySelectorAll('.dock-slot').forEach((s) => s.classList.remove('over'))
        const ep = ui.data.episodes.find((x) => x.id === id)
        if (hoverDock && ep) {
          delete ui.pins[id]
          if (AGENTS[hoverDock]) {
            renderDeskCanvas()
            rtCtrl.dispatchTo(id, hoverDock)
          } else if (hoverDock === 'tomorrow') {
            await applyCoreSnooze(ep, { time: tomorrowMorningIso() }, '推迟至明早 09:30')
          } else if (hoverDock === 'evening') {
            await applyCoreSnooze(ep, { time: nextEveningIso() }, t('session_earlier'))
          } else if (hoverDock === 'ignore') {
            renderDeskCanvas()
            void openRuleModal(ep.primaryId)
          }
          return
        }
        renderDeskCanvas()
      }
      node.addEventListener('pointermove', onMove)
      node.addEventListener('pointerup', onUp)
    }
  })
}

/* ==================== PERSONAL AGENT (#1 CORE STAGE: HUD + TOP 1-2 FOCUS + OMNIBAR) ==================== */
function renderChiefAttention({ workspace, runtime }) {
  if (!workspace.sessionsAvailable) return ''
  const sessions = new Map(workspace.sessions.map(row => [row.id, row]))
  const chief = sessions.get(workspace.chief.sessionId)
  if (!chief?.owner) return ''
  const visible = [...sessions.values()].filter(row =>
    row.owner === chief.owner && row.kind !== 'superagent' && !row.muted &&
    (row.kind !== 'assistant' || runtime.runtimes.some(r => r.id === row.specId && !r.hidden)))
  const text = value => esc(Array.isArray(value) ? value[isEn() ? 1 : 0] : value)
  const lane = (attention, label) => {
    const rows = visible.filter(row => row.attention === attention)
    if (!rows.length) return ''
    return `<section class="stack-sm sx-brief-pending" aria-labelledby="chief-${attention}">
      <h2 class="sx-group-title" id="chief-${attention}">${esc(t(label))}</h2>
      ${rows.map(row => `<button type="button" class="sx-brief-line" data-sx-session="${esc(row.id)}">
        <strong class="truncate">${text(row.name)}</strong>
        <span>${text(row.sub ?? row.source)}</span>
        <span class="row">${attention === 'needs' ? `<span class="count-pill">${esc(row.count)}</span>` : '<span class="dot-purple"></span>'}
          <span aria-hidden="true">→</span></span>
      </button>`).join('')}
    </section>`
  }
  return lane('needs', 'need_you') + lane('suggest', 'suggestions')
}

function finishChiefRequest(request) {
  if (chiefRequest !== request) return
  chiefRequest = null
  const send = $('pa-send')
  if (send) {
    send.disabled = false
    send.textContent = '↑'
  }
}

// The card only has delegated navigation. Never reuse it across accounts or
// permission changes, even when the resulting text happens to be identical.
const briefingScopes = new WeakMap()

// Keep the focused branch connected while refreshing everything on either side.
function refreshSiblings(current, next) {
  // Include text and comment nodes. Insert from the outside in so all
  // approval and composer controls come from the newly rendered markup.
  while (current.previousSibling) current.previousSibling.remove()
  while (current.nextSibling) current.nextSibling.remove()
  while (next.previousSibling) current.before(next.parentNode.firstChild)
  while (next.nextSibling) current.after(next.parentNode.lastChild)
}

function renderChiefBody(markup) {
  const stage = $('stage-body')
  const template = stage.ownerDocument?.createElement('template')
  if (!template) {
    stage.innerHTML = markup
    return
  }
  template.innerHTML = markup
  const selector = '.mec-core-stage > #chief-scroll > .mec-stream-inner > .mec-lead-card'
  const current = stage.querySelector(selector)
  const next = template.content.querySelector(selector)
  const { chief, sessionsAvailable, automationResults } = ui.data.workspace
  const scope = sessionsAvailable && automationResults && chief.scope && ui.data.can.chief
    ? JSON.stringify([chief.scope, ui.data.can]) : null
  if (scope && current && next && briefingScopes.get(current) === scope) {
    // The replay animation belongs to the existing card, not the briefing.
    const snapshot = current.cloneNode(true)
    snapshot.classList.remove('mec-card-flash')
    if (snapshot.isEqualNode(next)) {
      const scroll = current.closest('#chief-scroll')
      const top = scroll.scrollTop
      refreshSiblings(current, next)
      refreshSiblings(scroll, next.closest('#chief-scroll'))
      scroll.scrollTop = top
      return
    }
  }
  if (scope && next) briefingScopes.set(next, scope)
  stage.replaceChildren(template.content)
}

function renderChiefStage() {
  ui.chiefUnread = false
  const kwChat = ui.data.knowledge.find((k) => k.id.includes('聊天')) || ui.data.knowledge[0]
  const nextH = kwChat?.hours === 48 ? 72 : 48
  const pending = rankPending(ui.data.episodes.filter((e) => e.status === 'pending'), ui.queueMode)
  const topEp = pending[0] || null
  const secondEp = pending[1] || null
  const shortcutEp = secondEp && ui.expandedFoldEpId === secondEp.id ? secondEp : topEp
  const restCount = Math.max(0, pending.length - 2)
  const saved = ui.data.meta.filteredCount ?? ui.data.meta.mergedSaved
  const workingSessions = (ui.data.runtime?.sessions || []).filter((s) => s.status === 'working' || s.status === 'blocked')
  const memCount = ui.data.me?.memorySentences?.length ?? 0
  const agentName = assistantDisplayName()
  const available = (ui.data.runtime?.runtimes || []).filter(r => r.auth === 'ok' && !r.hidden)
  const delegate = item => available.find(r => r.id === item?.suggestedAgent) || available[0]
  const helper = delegate(topEp)
  const reference = pending.map(e => e.title.match(/\b[A-Z]+[_-]\d+\b/)?.[0]).find(Boolean) || topEp?.title
  const en = isEn()
  const onlineSourcesCount = onlineSourcesCountOf(ui.data)
  const curThemeLabel = typeof themeEngine !== 'undefined' && typeof themeText === 'function'
    ? t('cmd_theme', { name: themeText(themeEngine.getActiveTheme()) })
    : (en ? 'Color Theme' : '颜色主题')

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
        <div class="text-xs muted">${esc(ui.data.me?.profile?.assistantRole || t('mec_default_role'))} · ${esc(t('session_chief_details'))}</div>
      </div>
    </div>
    <div class="row-wrap" style="position:relative">
      <div style="position:relative">
        <button type="button" id="btn-hdr-appear" class="btn-pill" aria-expanded="${Boolean(ui.appearPopOpen)}">
          <span>${esc(en ? 'Appearance ▾' : '外观 ▾')}</span>
        </button>
        ${ui.appearPopOpen ? `
          <div class="us-hud-pop" style="right:0;top:38px;min-width:240px">
            <div class="text-xs bold muted">${esc(en ? 'Surface Look' : '表面质感')}</div>
            ${renderLookSwitchHtml()}
            <button type="button" id="btn-hdr-theme" class="btn-pill" style="width:100%;justify-content:space-between;height:28px">
              <span class="truncate">${esc(curThemeLabel)}</span>
              <kbd class="us-kbd">⌘K ⌘T</kbd>
            </button>
            <div class="between" style="padding-top:6px;border-top:1px solid var(--us-edge)">
              <button type="button" id="btn-hdr-lang" class="btn-pill" style="height:27px;font-weight:700" title="${esc(t('rail_lang_tip'))}">${en ? '中文' : 'EN'}</button>
              <a href="/mobile" class="btn-pill" style="height:27px;text-decoration:none;font-weight:600" title="${esc(t('btn_mobile_tip'))}">${esc(t('btn_mobile_ui'))} ↗</a>
            </div>
          </div>
        ` : ''}
      </div>
      ${setupButton(chiefSetupId(ui.data.workspace), esc)}
      <button id="btn-open-latest" data-briefing class="btn-purple">${esc(t('past_briefings'))}</button>
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  $('btn-hdr-appear')?.addEventListener('click', (e) => {
    e.stopPropagation()
    ui.appearPopOpen = !ui.appearPopOpen
    renderChiefStage()
  })
  $('stage-header')?.querySelectorAll?.('[data-us-look]')?.forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation()
      setLookMode(btn.dataset.usLook)
    }
  })
  $('btn-hdr-theme')?.addEventListener('click', () => {
    ui.appearPopOpen = false
    if (typeof openThemeQuickPick === 'function') openThemeQuickPick()
  })
  $('btn-hdr-lang')?.addEventListener('click', () => {
    ui.appearPopOpen = false
    if (typeof toggleLanguage === 'function') toggleLanguage()
    if (typeof renderAll === 'function') renderAll()
  })
  $('mec-hdr-av-btn')?.addEventListener('click', () => profileCtrl.openProfileModal('assistant'))
  $('mec-hdr-role-pill')?.addEventListener('click', () => profileCtrl.openProfileModal('assistant'))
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

  const stream = []
  for (const n of ui.data.notifications) stream.push({ type: 'notif', at: n.deliveredAt, n })
  const messages = ui.data.workspace.chief.messages
  for (const r of messages ?? []) stream.push({ type: 'reply', at: r.at, r })

  const renderExpandedDecisionCard = (ep, rankLabel) => {
    const delegateTo = delegate(ep)
    const draftText = getDraftPlainText(ep)
    const send = approvalControl(ep, ep === shortcutEp)
    const job = ep.job
    const agName = delegateTo?.name || agentName
    let stepsHtml = ''
    if (job?.status === 'running') {
      stepsHtml = `<div class="us-plan-steps">
        <div class="us-step-row is-done"><span class="us-step-check">✓</span><span>${esc(en ? `Synced context (${ep.systemOfRecord})` : `已同步原始上下文（${ep.systemOfRecord}）`)}</span></div>
        <div class="us-step-row">${aiDotMatrixSvg(15)}<span class="us-shiny-text">${esc(job.summary || (en ? 'Running pre-check…' : '正在后台预检…'))}</span></div>
      </div>`
    } else if (job?.status === 'done') {
      const takeaways = (job.bullets?.length ? job.bullets : [job.summary]).filter(Boolean).slice(0, 3)
      stepsHtml = `<div class="us-plan-steps">${takeaways.map((b) => `<div class="us-step-row is-done"><span class="us-step-check">✓</span><span>${esc(b)}</span></div>`).join('')}</div>`
    } else {
      stepsHtml = `<div class="us-plan-steps">
        <div class="us-step-row is-done"><span class="us-step-check">✓</span><span>${esc(ep.summary ? ep.summary : t('card_default_desc'))}</span></div>
        <div class="us-step-row"><span class="us-step-ring"></span><span>${esc(en ? `Ready for pre-check by ${agName} or direct confirmation` : `可交由 ${agName} 预审，或核对引用与草稿后确认发送`)}</span></div>
      </div>`
    }
    return `
      <article class="us-plan-card mec-focus-card">
        <div class="us-plan-head">
          <div class="between" style="gap:8px;flex-wrap:wrap">
            <div class="row" style="gap:7px;min-width:0">
              <span class="badge badge-purple">${esc(rankLabel)}</span>
              <strong class="us-plan-title truncate">${esc(ep.title)}</strong>
            </div>
            <div class="row" style="gap:6px;flex-shrink:0">
              ${ep.ageHours ? `<span class="badge badge-neutral mono us-tabular">${ep.ageHours}h</span>` : ''}
              <span class="badge badge-green">${esc(t('synced_from', { sor: ep.systemOfRecord }))}</span>
            </div>
          </div>
        </div>
        <div class="us-plan-tray">
          ${stepsHtml}
          ${draftText ? `
            <div class="mec-draft-box" style="background:var(--sm-surface-1);border:0;box-shadow:var(--us-shadow-hairline);border-radius:12px;padding:10px 12px">
              <div class="between" style="margin-bottom:5px;gap:8px;flex-wrap:wrap">
                <span class="text-xs bold" style="color:var(--pc-agent)">${esc(t('send_to_prefix', { target: replyTarget(ep) }))}</span>
                <span class="text-xs muted">${esc(t('edit_by_voice_hint'))}</span>
              </div>
              <div class="us-plan-draft sx-auto-text">${renderDraftCitationsHtml(ep)}</div>
            </div>
          ` : ''}
        </div>
        <div class="us-plan-actions">
          <div class="row-wrap" style="gap:6px;">
            ${delegateTo ? `<button data-mec-dispatch="${esc(ep.id)}" data-mec-agent="${esc(delegateTo.id)}" class="btn-purple" style="height:30px;padding:0 12px;">${esc(t('session_assign', { agent: delegateTo.name }))}</button>` : ''}
            ${ep.replyStatusKey ? '' : `<button data-mec-rewrite="${esc(ep.id)}" class="btn-pill" style="height:30px;">${esc(t('btn_softer_tone'))}</button>`}
            <button data-go-desk="${esc(ep.id)}" class="btn-pill" style="height:30px;">${esc(t('btn_view_context'))}</button>
          </div>
          <button data-mec-approve="${esc(ep.id)}" ${ep === shortcutEp ? 'id="btn-approve"' : ''} ${send.disabled ? 'disabled' : ''} class="btn-ink-sm" style="height:30px;padding:0 15px;">${esc(send.label)}</button>
        </div>
      </article>
    `
  }

  renderChiefBody(`
    <div class="mec-core-stage">
      <div class="us-hud-v-b-wrap">
        <div class="mec-live-hud us-hud-single">
          <div class="row-wrap" style="gap:7px;">
            <button type="button" id="btn-hud-sources" class="us-conn-strip">
              <span class="dot-green"></span>
              <span class="us-tabular">${esc(en ? `${onlineSourcesCount} online` : `${onlineSourcesCount} 在线`)}</span>
            </button>
            <span class="mec-hud-pill"><span class="mec-hud-dot"></span><span>${t('hud_filter', { n: saved })}</span></span>
            <span class="mec-hud-pill"><span class="mec-hud-dot verm"></span><span>${t('hud_sandbox', { n: workingSessions.length })}</span></span>
            <span class="mec-hud-pill"><span>${t('hud_memory', { n: memCount })}</span></span>
          </div>
          <div class="row" style="gap:8px;">
            <button type="button" id="btn-hud-bento" class="us-hud-pill-btn" aria-expanded="${Boolean(ui.hudBentoOpen)}">${esc(ui.hudBentoOpen ? (en ? 'Hide Telemetry ▴' : '收起遥测 ▴') : (en ? 'Live Telemetry ▾' : '展开实时遥测 ▾'))}</button>
            ${pending.length > 0 ? `<button data-go-desk="" class="btn-link" style="font-size:12px;">${esc(t('hud_go_tasks', { n: pending.length }))}</button>` : ''}
          </div>
        </div>
        ${ui.hudBentoOpen ? `
          <div class="us-hud-bento">
            <div class="us-bento-tile">
              <span class="text-xs muted">${esc(en ? 'Sources' : '数据源')}</span>
              <strong class="us-tabular">${esc(en ? `${onlineSourcesCount} Online` : `${onlineSourcesCount} 个在线来源`)}</strong>
              <button type="button" id="btn-bento-sources" class="btn-link" style="font-size:11.5px;padding:0;text-align:left">${esc(en ? 'Manage sources ->' : '管理来源 ->')}</button>
            </div>
            <div class="us-bento-tile">
              <span class="text-xs muted">${esc(en ? '4-Stage Perception' : '四段感知')}</span>
              <strong class="us-tabular">${t('hud_filter', { n: saved })}</strong>
              <button type="button" class="btn-link" style="font-size:11.5px;padding:0;text-align:left" data-sx-settings-open="models">${esc(en ? 'Reading & budget ->' : '阅读收据与预算 ->')}</button>
            </div>
            <div class="us-bento-tile">
              <span class="text-xs muted">${esc(en ? 'Clues & Sandbox' : '线索与沙箱')}</span>
              <strong class="us-tabular">${esc(en ? `${pending.length} open · ${workingSessions.length} sandbox` : `${pending.length} 待办 · ${workingSessions.length} 沙箱`)}</strong>
              <button type="button" class="btn-link" style="font-size:11.5px;padding:0;text-align:left" data-go-desk="">${esc(en ? 'Open desk ->' : '查看线索工作台 ->')}</button>
            </div>
            <div class="us-bento-tile">
              <div class="between text-xs">
                <span class="muted">${esc(en ? 'Brain & Autonomy' : '大脑与主动度')}</span>
                <button type="button" class="btn-link" style="font-size:11.5px;padding:0" data-sx-brain-open="you">${t('hud_memory', { n: memCount })}</button>
              </div>
              ${workspace.eagerBar('global', { label: t('level_title') })}
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Tier 2: Proactive Report + Top 1-2 Priority Cards + Conversation Stream -->
      <div id="chief-scroll" class="mec-stream-scroll">
        <div class="mec-stream-inner">
          ${workspace.chiefBriefing()}

          ${topEp ? renderExpandedDecisionCard(topEp, t('prio_01')) : ''}

          ${secondEp ? (
            ui.expandedFoldEpId === secondEp.id
              ? renderExpandedDecisionCard(secondEp, t('prio_02'))
              : `
                <div class="mec-fold-card" data-mec-expand="${esc(secondEp.id)}">
                  <div class="row" style="gap:8px;min-width:0;">
                    <span class="badge badge-neutral mono">#02</span>
                    <strong class="truncate" style="font-size:13.5px;">${esc(secondEp.title)}</strong>
                    <span class="text-xs muted truncate">· ${esc(secondEp.person || secondEp.systemOfRecord)}</span>
                  </div>
                  <span class="text-xs bold" style="color:var(--pc-agent);white-space:nowrap;">${esc(t('btn_expand_inline'))}</span>
                </div>
              `
          ) : ''}

          ${restCount > 0 ? `
            <div class="between" style="padding:8px 14px;border-radius:14px;background:var(--us-subtle);box-shadow:var(--us-shadow-hairline);font-size:12px;">
              <span class="muted">${esc(t('rest_items_note', { n: restCount }))}</span>
              <button data-go-desk="" class="btn-link" style="font-weight:700;">${esc(t('rest_items_cta'))}</button>
            </div>
          ` : ''}

          ${workspace.automations?.() ?? ''}
          ${renderChiefAttention(ui.data)}
          ${stream.map((s) => {
            if (s.type === 'notif') {
              return `
                <div class="chat-row">
                  ${assistantAv(34)}
                  <div class="stack-sm" style="gap:5px;">
                    <div class="row text-xs"><span class="bold">${esc(agentName)}</span><span class="badge badge-neutral">${esc(t('core_reminder', { id: s.n.decisionId }))}</span><span class="muted">${fmtTime(s.n.deliveredAt)}</span></div>
                    <div class="bubble-notice" style="box-shadow:var(--us-shadow-hairline)">
                      <div class="text-sm bold">${esc(s.n.reason)}</div>
                      <div class="text-xs mono muted">${esc(t('ref_label', { refs: (s.n.knowledgeRefs || []).join(', ') || t('none') }))}</div>
                      <div class="row-wrap">
                        ${s.n.episodeId ? `<button data-go-desk="${esc(s.n.episodeId)}" class="btn-agent">${esc(t('btn_view_item'))}</button>` : ''}
                        <button data-dec="${esc(s.n.decisionId)}" class="btn-chip">${esc(t('btn_view_reason'))}</button>
                      </div>
                    </div>
                  </div>
                </div>`
            }
            return `
              <div class="chat-row ${s.r.isSelf ? 'own' : ''}">
                ${s.r.isSelf ? ownerAv(34) : assistantAv(34)}
                <div class="stack-sm" style="gap:4px;align-items:${s.r.isSelf ? 'flex-end' : 'flex-start'}">
                  <div class="row text-xs"><span class="bold">${esc(s.r.isSelf ? ownerDisplayName() : agentName)}</span><span class="muted">${fmtTime(s.r.at)}</span></div>
                  <div class="${s.r.isSelf ? 'bubble-human' : 'bubble-neutral'}" style="box-shadow:var(--us-shadow-hairline)">
                    <div class="sx-auto-text">${esc(s.r.text)}</div>
                    ${s.r.reference ? `<div class="text-xs mono" style="color:var(--pc-agent);margin-top:4px;">${esc(t('ref_short', { ref: s.r.reference }))}</div>` : ''}
                    ${[s.r.verificationBadge, s.r.slowSourceLabel].filter(Boolean).map(label => `<div class="text-xs muted">${esc(label)}</div>`).join('')}
                  </div>
                </div>
              </div>`
          }).join('')}
          ${messages === null ? `<div role="alert" class="text-xs muted">${esc(t('chief_history_failed'))} <button class="btn-link" id="chief-retry">${t('tree_retry')}</button></div>` : ''}
          ${workspace.chiefResults()}
        </div>
      </div>
      <div class="mec-omnibar-wrap sx-omnibar-dock">
        <div class="mec-omnibar us-prompt-card comp-b">
          <div class="row-wrap us-comp-b-chips">
            ${topEp && helper ? `<button data-mec-dispatch="${esc(topEp.id)}" data-mec-agent="${esc(helper.id)}" class="mec-omni-chip">${esc(t('session_assist', { agent: helper.name }))}</button>` : ''}
            ${kwChat ? `<button data-qpa="${esc(t('qpa_cmd_sla', { h: nextH }))}" class="mec-omni-chip">${esc(t('qpa_change_sla', { h: nextH }))}</button>` : ''}
            <button data-add-memory class="mec-omni-chip">${esc(t('qpa_remember'))}</button>
            ${reference ? `<button data-qpa="${esc(t('session_question', { task: reference }))}" class="mec-omni-chip">${esc(t('session_remind', { task: reference }))}</button>` : ''}
          </div>
          <div class="composer-row us-prompt-row">
            <span class="us-capsule-av">${renderLivingAssistantAvatar(24)}</span>
            <input id="pa-input" class="us-prompt-input" type="text" value="${esc(ui.chiefDraft ?? '')}" placeholder="${esc(t(helper ? 'session_default_prompt' : 'session_no_agent', { name: agentName, agent: helper?.name }))}" autocomplete="off" />
            <button id="pa-send" class="send-circle us-send-btn" ${chiefRequest ? 'disabled' : ''} aria-label="${esc(t('session_send'))}">${chiefRequest ? '…' : '↑'}</button>
          </div>
        </div>
      </div>
    </div>
  `)
  $('btn-hud-sources')?.addEventListener('click', () => workspace.settings?.('sources'))
  $('btn-bento-sources')?.addEventListener('click', () => workspace.settings?.('sources'))
  $('btn-hud-bento')?.addEventListener('click', () => {
    ui.hudBentoOpen = !ui.hudBentoOpen
    renderChiefStage()
  })
  document.querySelectorAll('[data-cite-obl]').forEach((chip) => {
    chip.onclick = (e) => {
      e.stopPropagation()
      if (chip.dataset.citeObs) void openObservationDrawer(chip.dataset.citeObl, chip.dataset.citeObs)
      else if (chip.dataset.citeEv) void openMessageDrawer(chip.dataset.citeObl, chip.dataset.citeEv)
    }
  })
  document.querySelectorAll('[data-go-desk]').forEach((b) => {
    b.onclick = () => { if (b.dataset.goDesk) ui.selectedId = b.dataset.goDesk; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  })
  document.querySelectorAll('[data-mec-expand]').forEach((b) => {
    b.onclick = () => {
      ui.expandedFoldEpId = b.dataset.mecExpand
      renderAll()
      $('btn-approve')?.closest('.mec-focus-card')?.scrollIntoView({ block: 'nearest' })
    }
  })
  document.querySelectorAll('[data-mec-dispatch]').forEach(b => {
    b.onclick = () => rtCtrl.dispatchTo(b.dataset.mecDispatch, b.dataset.mecAgent)
  })
  document.querySelectorAll('[data-mec-rewrite]').forEach(b => {
    b.onclick = () => reviseDraft(ui.data.episodes.find(ep => ep.id === b.dataset.mecRewrite), t('session_request'))
  })
  document.querySelectorAll('[data-mec-approve]').forEach((b) => {
    const ep = pending.find(x => x.id === b.dataset.mecApprove)
    if (!ep) return
    const displayed = getDraftPlainText(ep)
    b.onclick = () => triggerApprove(ep, displayed)
  })
  document.querySelectorAll('[data-dec]').forEach((b) => { b.onclick = () => void openDecisionDrawer(Number(b.dataset.dec)) })
  $('chief-retry')?.addEventListener('click', () => void refresh())
  const send = async text => {
    const trimmed = String(text || '').trim()
    if (!trimmed || ui.privacy || chiefRequest || $('pa-send').disabled) return
    const request = chiefRequest = {}
    const mention = available.find(r => trimmed.startsWith('@' + r.name + ' '))
    $('pa-send').disabled = true
    $('pa-send').textContent = '…'
    try {
      if (mention) {
        const result = await apiPost('/desk/sessions', { runtimeId: mention.id, prompt: trimmed.slice(mention.name.length + 2) })
        if (chiefRequest !== request) return
        if (ui.chiefDraft?.trim() === trimmed) ui.chiefDraft = ''
        await refresh()
        if (chiefRequest === request) return rtCtrl.openSessionStage(result.session.id)
        return
      }
      if (/^\/?(?:记住|remember\b)/i.test(trimmed)) {
        const input = trimmed.replace(/^\/?(?:记住|remember\b)[：:\s]*/i, '')
        if (!input) return $('pa-input').focus()
        await apiPost('/desk/me/memory', { action: 'chat', input })
      } else {
        await apiPost('/desk/chief/message', { text: trimmed })
      }
      if (chiefRequest !== request) return
      if (ui.chiefDraft?.trim() === trimmed) ui.chiefDraft = ''
      await refresh()
      if (chiefRequest !== request) return
      const sc = $('chief-scroll')
      if (sc) sc.scrollTop = sc.scrollHeight
    } catch (error) {
      if (chiefRequest === request) setBannerError(error.message)
    } finally {
      finishChiefRequest(request)
    }
  }
  document.querySelector('[data-add-memory]').onclick = () => {
    const input = $('pa-input')
    input.value = t('session_remember') + input.value
    ui.chiefDraft = input.value
    input.focus()
  }
  document.querySelectorAll('[data-qpa]').forEach(b => { b.onclick = () => void send(b.dataset.qpa) })
  $('pa-send').onclick = () => void send($('pa-input').value)
  $('pa-input').oninput = e => { ui.chiefDraft = e.target.value }
  $('pa-input').onkeydown = e => { if (e.key === 'Enter' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.isComposing) void send(e.target.value) }
  drawLivingMecCanvases()
}

async function openObservationDrawer(oblId, obsId) {
  $('drawer-title').textContent = t('desk_detail_observation', { id: obsId })
  $('drawer-sub').textContent = t('desk_detail_source', { path: '/api/obligations/.../observations' })
  $('drawer-body').innerHTML = `<div class="text-xs muted">${esc(t('desk_detail_loading'))}</div>`
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/obligations/${oblId}/observations/${obsId}`)
    $('drawer-body').innerHTML = `
      <div class="badge badge-green">${esc(t('desk_detail_live_check'))} · ${esc(d.capability)}</div>
      <div class="text-xs muted mono">${esc(t('desk_detail_entity'))}${esc(d.entity)}</div>
      <div class="text-xs muted">${esc(t('desk_detail_check_times', { observed: fmtTime(d.observedAt), checked: fmtTime(d.checkedAt) }))}</div>
      <div class="stack-sm">
        ${(d.fields || []).map((f) => `<div class="kv-row"><span class="muted">${esc(f.label?.[isEn() ? 'en' : 'zh'] || f.key)}</span><span class="bold mono">${esc(typeof f.value === 'boolean' ? t(f.value ? 'mac_settings_yes' : 'mac_settings_no') : f.value)}</span></div>`).join('')}
      </div>
    `
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">${esc(t('desk_detail_read_failed'))}${esc(err.message)}</div>`
  }
}

async function openMessageDrawer(oblId, eventRef) {
  $('drawer-title').textContent = t('desk_detail_message_location')
  $('drawer-sub').textContent = t('desk_detail_source', { path: '/api/obligations/.../message' })
  $('drawer-body').innerHTML = `<div class="text-xs muted">${esc(t('desk_detail_loading'))}</div>`
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/obligations/${oblId}/message?event=${encodeURIComponent(eventRef)}`)
    $('drawer-title').textContent = `${t('desk_detail_original_thread')} · ${d.title}`
    $('drawer-body').innerHTML = (d.items || []).map((m) => {
      const hit = m.id === d.focus
      return `
        <div class="msg-anchor ${hit ? 'hit' : ''}">
          <div class="between text-xs muted"><span class="bold" style="color:var(--pc-ink)">${esc(m.name)}</span><span>${fmtTime(m.at)}</span></div>
          <div class="text-sm">${esc(m.text)}</div>
          ${hit ? `<div class="text-xs bold" style="color:var(--pc-agent)">${esc(t('desk_detail_cited_message'))}</div>` : ''}
        </div>
      `
    }).join('')
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">${esc(t('desk_detail_read_failed'))}${esc(err.message)}</div>`
  }
}

async function openDecisionDrawer(decId) {
  $('drawer-title').textContent = t('desk_detail_decision_title', { id: decId })
  $('drawer-sub').textContent = t('desk_detail_source', { path: '/api/decisions' })
  $('drawer-body').innerHTML = `<div class="text-xs muted">${esc(t('desk_detail_loading'))}</div>`
  $('source-drawer').classList.remove('hidden')
  try {
    const d = await apiGet(`/core/decisions/${decId}`)
    $('drawer-body').innerHTML = `
      <div class="kv-row"><span class="muted">${esc(t('desk_detail_project'))}</span><span class="bold">${esc(d.project)}</span></div>
      <div class="kv-row"><span class="muted">${esc(t('desk_detail_decision'))}</span><span class="bold">${esc(d.choice)}</span></div>
      <div class="kv-row"><span class="muted">${esc(t('desk_detail_decision_time'))}</span><span class="mono">${fmtTime(d.asOf)}</span></div>
      <div class="panel-neutral text-xs leading">${esc(d.reason)}</div>
      <div class="text-xs bold">${esc(t('desk_detail_knowledge_refs'))}</div>
      ${(d.knowledgeRefs || []).map((k) => `<div class="kv-row"><span class="mono">${esc(k)}</span></div>`).join('') || `<div class="text-xs muted">${esc(t('none'))}</div>`}
      <div class="text-xs bold">${esc(t('desk_detail_original_sources'))}</div>
      ${(d.evidenceRefs || []).map((e) => `<div class="kv-row"><span class="mono truncate">${esc(e)}</span></div>`).join('') || `<div class="text-xs muted">${esc(t('none'))}</div>`}
    `
  } catch (err) {
    $('drawer-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">${esc(t('desk_detail_read_failed'))}${esc(err.message)}</div>`
  }
}

/* ==================== REAL E3 RULE DRY-RUN & MANAGER ==================== */
async function openRuleModal(originId) {
  $('rule-modal-body').innerHTML = `<div class="text-xs muted">${esc(t('desk_detail_rule_loading'))}</div>`
  $('modal-rule').classList.remove('hidden')
  try {
    const proposal = await apiGet(`/core/obligations/${originId}/rule`)
    const selected = new Set(proposal.conditions.map((c, i) => (c.selected ? i : -1)).filter((i) => i >= 0))
    ui.ruleState = { originId, proposal, selected, dryRun: null, ack: new Set(), busy: false, error: '' }
    await runRuleDryRun()
  } catch (err) {
    $('rule-modal-body').innerHTML = `<div class="text-xs" style="color:var(--pc-danger)">${esc(t('desk_detail_rule_failed'))}${esc(err.message)}</div>`
  }
}

async function runRuleDryRun() {
  const rs = ui.ruleState
  if (!rs) return
  const leaves = rs.proposal.conditions.filter((_, i) => rs.selected.has(i)).map((c) => c.leaf)
  if (!leaves.length) { rs.dryRun = null; rs.error = t('desk_detail_rule_required'); renderRuleModal(); return }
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
    <div class="text-xs bold">${esc(t('desk_detail_rule_conditions'))}</div>
    <div class="stack-sm" style="gap:6px;">
      ${rs.proposal.conditions.map((c, i) => `
        <label class="check-row">
          <input type="checkbox" data-rc="${i}" ${rs.selected.has(i) ? 'checked' : ''} />
          <span>${esc(c.label)}</span>
        </label>
      `).join('')}
    </div>
    ${rs.error ? `<div class="text-xs" style="color:var(--pc-danger)">${esc(rs.error)}</div>` : ''}
    ${rs.busy ? `<div class="text-xs muted">${esc(t('desk_detail_rule_busy'))}</div>` : dr ? `
      <div class="panel-neutral text-xs stack-sm" style="gap:6px;">
        <div class="bold">${esc(dr.description)}</div>
        <div class="muted">${esc(t('desk_detail_rule_results', { total: dr.total, affected: (dr.affected || []).length }))} <span class="mono">${esc(dr.proof.slice(0, 10))}</span></div>
        ${(dr.affected || []).map((a) => `
          <label class="check-row" style="background:#fff;">
            <input type="checkbox" data-rack="${esc(a.id)}" ${rs.ack.has(a.id) ? 'checked' : ''} />
            <span>${esc(a.title)}</span>
          </label>
        `).join('')}
      </div>
    ` : ''}
    <div class="modal-foot">
      <button id="r-cancel" class="btn-pill">${esc(t('session_cancel'))}</button>
      <button id="r-activate" ${!dr || rs.busy || !allAcked ? 'disabled' : ''} class="btn-ink">${esc(t('desk_detail_rule_activate'))}</button>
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
            <span class="badge ${r.status === 'active' ? 'badge-green' : 'badge-neutral'}">${esc(t(r.status === 'active' ? 'profile_active' : 'settings_disabled'))}</span>
          </div>
          <div class="between text-xs muted">
            <span>${esc(t('desk_detail_rule_effects', { n: r.effects, version: r.version }))}</span>
            <div class="row">
              ${r.status === 'active' ? `<button data-rdis="${esc(r.id)}" data-rver="${r.version}" class="btn-pill">${esc(t('package_disable'))}</button>` : ''}
              <button data-rdel="${esc(r.id)}" data-rver="${r.version}" class="btn-outline-danger">${esc(t('profile_delete'))}</button>
            </div>
          </div>
        </div>
      `).join('')
    : `<div class="empty-box">${esc(t('desk_detail_rules_empty'))}</div>`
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
    profileCtrl?.notifyThemeCommitted?.(`颜色主题已切换为：${applied.name}`)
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
                  <span class="bold truncate" style="font-size:13px">${esc(themeText(tItem))}</span>
                  ${committed ? `<span class="badge badge-green" style="font-size:10px;padding:1px 6px">${esc(t('qp_active_badge'))}</span>` : ''}
                  ${!tItem.builtin ? '<span class="badge badge-purple" style="font-size:10px;padding:1px 6px">JSON</span>' : ''}
                </div>
                <div class="text-xs muted truncate" style="margin-top:1px">${esc(themeText(tItem, 'subtitle') || tItem.id)}</div>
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
    profileCtrl.openSettingsModal('appearance')
  })
  modal.onclick = (e) => {
    if (e.target === modal) closeThemeQuickPick(null)
  }
}

function openPalette() {
  const curTheme = themeEngine.getActiveTheme()
  const aName = assistantDisplayName()
  const cmds = [
    { label: t('cmd_theme', { name: themeText(curTheme) }), hint: '⌘K ⌘T', kw: 'theme color dark light 主题 换肤 颜色 深色 浅色', fn: () => { openThemeQuickPick() } },
    { label: isEn() ? `Surface Look: Studio / Standard / Glass (${ui.lookMode})` : `切换表面质感：Studio / Standard / Glass（当前 ${ui.lookMode}）`, hint: '✦', kw: 'look glass studio standard uistacks 毛玻璃 质感 外观', fn: () => { const order = ['standard', 'glass', 'studio']; setLookMode(order[(order.indexOf(ui.lookMode) + 1) % order.length]) } },
    { label: t('cmd_lang_toggle'), hint: '🌐', kw: 'language english chinese 语言 英文 中文 i18n', fn: () => { toggleLanguage(); renderAll() } },
    { label: t('cmd_mobile'), hint: '📱', kw: 'mobile phone ios 手机 移动 随身', fn: () => { window.location.href = '/mobile' } },
    { label: t('cmd_theme_json'), hint: '↵', kw: 'theme json vscode appearance 外观 导入 自定义', fn: () => { profileCtrl.openSettingsModal('appearance') } },
    { label: t('brain_title'), hint: '⌘0', kw: 'brain 大脑', fn: () => workspace.brain() },
    { label: t('cmd_routines'), hint: '↵', kw: 'routines 自动任务', fn: () => { workspace.go('chief'); document.querySelector('.sx-autos')?.scrollIntoView() } },
    { label: t('cmd_skills'), hint: '↵', kw: 'skills 技能', fn: () => { workspace.brain('skills') } },
    { label: t('cmd_conns'), hint: '↵', kw: 'sources connectors 来源 连接', fn: () => { workspace.settings('sources') } },
    { label: t('cmd_memory'), hint: '↵', kw: 'memory soul 记忆 偏好', fn: () => { workspace.brain('you') } },
    { label: t('cmd_tasks_list'), hint: '⌘1', kw: 'tasks list 待办 列表', fn: () => { ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() } },
    { label: t('cmd_tasks_board'), hint: '⌘2', kw: 'board canvas 关联看板', fn: () => { ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll() } },
    { label: t('cmd_mec_home', { name: aName }), hint: '⌘3', kw: 'mec chief personal agent', fn: () => { ui.route = 'chief'; ui.chiefUnread = false; renderAll() } },
    { label: t('cmd_profile'), hint: '↵', kw: 'avatar profile 头像 名字', fn: () => { profileCtrl.openProfileModal('me') } },
    { label: t('cmd_settings'), hint: '⌘,', kw: 'settings market 设置 市场', fn: () => { workspace.settings() } },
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
    if (!matched.length && filter.trimStart().startsWith('>')) {
      $('palette-list').innerHTML = `<p class="text-xs muted" role="status">${esc(t('palette_no_match'))}</p>`
    }
    return matched
  }
  $('palette-input').value = ''
  paintCmds('')
  const input = $('palette-input')
  input.oninput = () => paintCmds(input.value)
  input.onkeydown = async event => {
    if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
      event.isComposing || event.keyCode === 229 || ui.privacy) return
    event.preventDefault()
    const text = input.value.trim()
    if (!text || event.repeat || $('modal-palette').classList.contains('hidden')) return
    if (text.startsWith('>')) {
      const [first] = paintCmds(text)
      if (!first || text === '>') return
      $('modal-palette').classList.add('hidden')
      return first.fn()
    }
    if (chiefRequest) return setBannerError(t('mac_assistant_wait'))
    const request = chiefRequest = {}
    $('modal-palette').classList.add('hidden')
    try {
      await apiPost('/desk/chief/message', { text })
      if (chiefRequest !== request) return
      workspace.go('chief')
      await refresh()
    } catch (error) {
      if (chiefRequest === request) {
        if (!ui.chiefDraft) ui.chiefDraft = text
        workspace.go('chief')
        setBannerError(error.message)
      }
    } finally { finishChiefRequest(request) }
  }
  $('modal-palette').classList.remove('hidden')
  $('palette-input').focus()
}

/* ==================== GLOBAL BINDINGS ==================== */
const btnPalette = $('btn-palette')
if (btnPalette) btnPalette.onclick = openPalette
$('modal-palette').onclick = (e) => { if (e.target === $('modal-palette')) $('modal-palette').classList.add('hidden') }
$('drawer-close').onclick = () => $('source-drawer').classList.add('hidden')
$('rule-close').onclick = () => $('modal-rule').classList.add('hidden')
$('rules-list-close').onclick = () => $('modal-rules-list').classList.add('hidden')
$('info-close').onclick = () => $('modal-info').classList.add('hidden')
$('btn-unfreeze').onclick = () => ui.data.meta.stopUnknown ? refresh() : changePause(false)
veil.addEventListener('cancel', event => event.preventDefault())
$('btn-privacy-off').onclick = () => {
  veil.close()
  syncUndoVisibility()
}
document.addEventListener('visibilitychange', syncUndoVisibility)
$('undo-btn').onclick = () => clearUndo()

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
  void refresh()
})

let profileCtrl = null
const rtCtrl = createRuntimeController({
  $, ui, esc, fmtTime, apiGet, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, openInfoModal, avatarHtml,
  onAssistants: () => workspace.settings('assistants'),
  onNewAssistant: () => workspace.newAssistant(),
  onDockCollapseChange: (collapsed) => profileCtrl?.syncDockCollapsedFromRail(collapsed),
})
profileCtrl = createProfileController({
  $, ui, esc, uuid, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, showUndo, bindStageChrome, rtCtrl,
  themeEngine, openThemeQuickPick, showVeil,
})
profileCtrl.applyInitialDockPref()
const workspace = createWorkspace({
  $, ui, esc, apiGet, apiPost, apiWrite: deskApi.apiWrite, refresh, renderAll,
  avatarHtml, renderLivingAssistantAvatar, drawLivingMecCanvases, assistantDisplayName,
  openInfo: openInfoModal, openSettings: profileCtrl.openSettingsModal, openRules: openRulesManager,
  error: setBannerError, rtCtrl, reviseDraft,
  triggerApprove,
})
$('btn-app-settings').onclick = () => workspace.settings()

function approveShortcut(e) {
  if (e.defaultPrevented || (ui.route !== 'chief' && !(ui.route === 'desk' && ui.deskSub === 'queue'))) return
  e.preventDefault()
  if (e.repeat || e.isComposing || e.altKey || e.shiftKey || document.hidden || ui.privacy || !sendingEnabled()) return
  const editing = el => el?.isContentEditable || el?.closest?.('input, textarea, select, [contenteditable], [role="textbox"]')
  if (editing(e.target) || editing(document.activeElement)) return
  if (document.querySelector(`dialog[open], #mec-boot-splash, #sx-setup,
    :is(.modal-backdrop, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .drawer,
        .popover-menu, .floating-menu, .dock-overflow-pop, .menubar-pop, .micro-toast, .undo-toast):not(.hidden):not([hidden])`)) return
  const button = $('btn-approve')
  if (!button || button.disabled || button.closest('.hidden, [hidden], [inert]')) return
  if (e.target?.closest?.('button') && e.target !== button) return
  const draft = button.closest('.panel-card, .mec-focus-card')?.querySelector('#custom-draft-box, .composer-box, .mec-draft-box')
  if (!draft) return
  const box = draft.getBoundingClientRect()
  if (!draft.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) return
  button.click()
}

let cmdKChordUntil = 0
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey
  if (ui.privacy) {
    if (mod || e.altKey || e.repeat || e.key === 'Escape') e.preventDefault()
    return
  }
  if (e.isComposing || e.keyCode === 229 || document.querySelector('dialog[open]')) return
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
  else if (mod && e.key === ',') { e.preventDefault(); workspace.settings() }
  else if (mod && e.key === '0') { e.preventDefault(); $('modal-palette').classList.add('hidden'); workspace.brain() }
  else if (mod && e.key === '1') { e.preventDefault(); ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  else if (mod && e.key === '2') { e.preventDefault(); ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll() }
  else if (mod && e.key === '3') { e.preventDefault(); ui.route = 'chief'; ui.chiefUnread = false; renderAll() }
  else if (mod && e.key === 'Enter') approveShortcut(e)
  else if (e.key === 'Escape') {
    $('modal-palette').classList.add('hidden')
    $('source-drawer').classList.add('hidden')
    $('modal-rule').classList.add('hidden')
    $('modal-rules-list').classList.add('hidden')
    workspace.closeSetup()
    $('modal-info').classList.add('hidden')
    profileCtrl.closeProfileModal()
    profileCtrl.closeSettingsModal()
    rtCtrl.closeModals()
    const ep = $('edge-pop'); if (ep) ep.classList.add('hidden')
    if (ui.appearPopOpen) {
      ui.appearPopOpen = false
      if (ui.route === 'chief' && ui.data) renderChiefStage()
    }
    if (ui.canvasInspectId) {
      ui.canvasInspectId = null
      if (ui.route === 'desk' && ui.deskSub === 'canvas' && ui.data) renderDeskCanvas()
    }
  }
})
document.addEventListener('click', (e) => {
  if (ui.appearPopOpen && !e.target?.closest?.('.us-hud-pop, #btn-hdr-appear')) {
    ui.appearPopOpen = false
    if (ui.route === 'chief' && ui.data) renderChiefStage()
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
