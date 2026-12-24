import { approvalLocation, rankPending } from './data/desk-model.js'
import { askPrivately } from './data/chief.js'
/* SupaMec Mobile Companion (iOS Thumb-Zone Ergonomics × Ligne Claire × Theme Engine × Full i18n)
 * Reads and writes Core through data/desk-api.js, like the desk page:
 *   - on a paired phone it is served by the remote-access listener and calls `/api/*` with the device
 *     token from the pairing link (`/mobile#token=…`); core/remote/route-policy.ts decides what it may do;
 *   - on the Mac (`/mobile` on the web server) it goes through the local proxy.
 * Display preferences are local to this browser.
 */

import { createThemeEngine, compileThemeVars } from './theme-engine.js'
import * as i18n from './i18n.js'
import { cliIconHtml, icon, localized } from './session-view.js'
import { outboundRequest } from './data/outbound.js'
import { detailView } from './data/session-model.js'
import { hasAppSurface, mountSessionSurface } from './session-surface.js'
import { createDeskApi } from './data/desk-api.js'
import { confirmTaskReply } from './delivery-review.js'
import { forgetDeviceToken } from './data/transport.js'

const { isEn, themeText, toggleLanguage, setLanguageMode, getLanguageMode, onLanguageChange } = i18n
const t = (key, vars) => localized(i18n.MOBILE_COPY?.[key]) ?? i18n.t(key, vars)
const text = value => esc(localized(value))
const themeEngine = createThemeEngine()
const $ = (id) => document.getElementById(id)

const params = new URLSearchParams(window.location.search)
const barePreview = params.get('bare') === '1' || params.get('fullscreen') === '1'
const mui = {
  data: null,
  tab: 'chief',          // 'chief' | 'desk' | 'runtime' | 'brain'
  deskSub: 'queue',      // 'queue' | 'graph' | 'sessions'
  queueMode: 'leverage', // 'leverage' | 'quick' | 'deadline'
  brainTab: 'you',
  skillSrc: 'all',
  bare: barePreview,
  expandedFoldEpId: null,
  openDiffTurnId: null,
  sseLive: false,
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

function fmtTime(ms) {
  if (!ms) return ''
  return new Date(ms).toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

const deskApi = await createDeskApi({
  getData: () => mui.data,
  confirmRedLines: (risks, reply) => confirmTaskReply(esc, risks, reply),
})
const remote = deskApi.connection.mode === 'remote'
// On a paired phone there is no desk to go back to and no device frame to preview.
if (remote) mui.bare = true
$('m-back-desk-link')?.classList.toggle('hidden', remote)
const apiGet = (path) => deskApi.apiGet(path)
const apiPost = (path, body) => deskApi.apiPost(path, body)
const can = permission => mui.data?.can?.[permission] === true
const episode = id => mui.data?.episodes.find(ep => ep.id === id)
const workspaceSessions = () => mui.data?.workspace?.sessions ?? []
const runtimeSessions = () => mui.data?.runtime?.sessions ?? []
const pendingApproval = session => session.turns?.find(turn => turn.permission?.id && !turn.permission.decision)?.permission

function visibleAssistants() {
  return (mui.data?.runtime?.runtimes ?? []).filter(rt => rt.id && !rt.hidden && rt.enabled !== false)
}

function availableAssistants() {
  return can('harness') ? visibleAssistants().filter(rt => rt.auth === 'ok') : []
}

function denialText(err) {
  if (err?.status === 401 && remote) return t('mobile_pair')
  if (err?.status === 403 && remote) return t('mobile_forbidden')
  return err?.message || t('session_unsaved')
}

async function run(action, button) {
  if (button?.disabled) return
  if (button) button.disabled = true
  try {
    await action()
  } catch (err) {
    if (err?.status === 401 && remote) return unpaired()
    showToast(denialText(err))
  } finally {
    if (button) button.disabled = false
  }
}

function openDispatchSheet(epId, selectedId) {
  const ep = episode(epId)
  const agents = availableAssistants()
  if (!agents.length) return showToast(t('session_unavailable'))
  if (epId && ep?.status !== 'pending') return showToast(t('mobile_task_missing'))
  const chosen = selectedId || ep?.suggestedAgent
  openSheetHtml(esc(t('session_assistant')), `
    ${ep ? `<strong>${text(ep.title)}</strong>` : ''}
    <select id="m-dispatch-agent" class="m-field" aria-label="${esc(t('session_assistant'))}">
      ${agents.map(rt => `<option value="${esc(rt.id)}" ${rt.id === chosen ? 'selected' : ''}>${text(rt.name || rt.id)}</option>`).join('')}
    </select>
    ${ep ? '' : `<textarea id="m-dispatch-prompt" class="m-field" rows="4" maxlength="16000" placeholder="${esc(t('dispatch_prompt'))}"></textarea>`}
    <button type="button" id="m-dispatch-go" class="m-btn ink">${esc(t('dispatch_go'))}</button>
  `, () => {
    const go = $('m-dispatch-go')
    go.onclick = () => run(async () => {
      const id = $('m-dispatch-agent').value
      const rt = availableAssistants().find(item => item.id === id)
      if (!rt) return showToast(t('session_unavailable'))
      if (ep) {
        const current = episode(epId)
        if (current?.status !== 'pending' || current.primaryId !== ep.primaryId) return showToast(t('mobile_task_missing'))
        await apiPost('/desk/jobs/dispatch', { episodeId: epId, agent: rt.id })
      } else {
        const prompt = $('m-dispatch-prompt').value.trim()
        if (!prompt) return showToast(t('dispatch_missing'))
        await apiPost('/desk/sessions', { runtimeId: rt.id, prompt })
      }
      if (go.isConnected) closeSheet()
      showToast(t('mobile_dispatched'))
      await refresh()
    }, go)
  })
}

function showToast(msg) {
  const el = $('m-toast')
  if (!el) return
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(mui.toastTimer)
  mui.toastTimer = setTimeout(() => el.classList.add('hidden'), 2400)
}

function showUndo(text, onCommit, unchanged, seconds = 5) {
  if (mui.undoAction) return showToast(t('desk_action_busy'))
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
  const action = { isCurrent: () => mui.undoAction === action && unchanged() }
  mui.undoAction = action
  mui.undoTimer = setInterval(() => {
    if (mui.undoAction !== action) return
    const left = Math.max(0, total - (Date.now() - start))
    bar.style.width = `${(left / total) * 100}%`
    txt.textContent = `${text} (${Math.ceil(left / 1000)}s)`
    if (left <= 0) {
      clearInterval(mui.undoTimer)
      mui.undoTimer = null
      box.classList.add('hidden')
      void run(() => onCommit(action.isCurrent)).finally(() => {
        if (mui.undoAction === action) mui.undoAction = null
      })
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
  return mui.data?.me?.profile?.assistantName || t('profile_default_assistant')
}

function ownerName() {
  const name = mui.data?.me?.profile?.name
  return name || t('me_short')
}

function assistantAvatarHtml(size = 38, animated = false) {
  const p = mui.data?.me?.profile || {}
  if (p.assistantAvatarKind === 'data' && p.assistantAvatarDataUrl) {
    return `<img src="${esc(p.assistantAvatarDataUrl)}" alt="${esc(assistantName())}" class="m-av" style="width:${size}px;height:${size}px" />`
  }
  const asset = /^[a-z0-9_-]+$/i.test(p.assistantAvatarAsset ?? '') ? p.assistantAvatarAsset : 'supamec'
  if (animated && asset === 'supamec') {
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
  const rawCh = p.avatarText || p.name || t('me_short')
  const ch = [...rawCh].slice(0, 2).join('')
  const col = /^#[0-9a-fA-F]{6}$/.test(p.avatarColor || '') ? p.avatarColor : '#0f766e'
  return `<span class="m-av-mono" style="width:${size}px;height:${size}px;background:${esc(col)};font-size:${Math.round(size * (ch.length > 1 ? 0.36 : 0.42))}px">${esc(ch)}</span>`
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
  const lines = [d.meta?.ledgerAvailable === false ? t('tasks_sync_partial')
    : t('session_pending', { n: d.episodes.filter(ep => ep.status === 'pending').length })]
  const blocked = runtimeSessions().find(s => pendingApproval(s))
  if (blocked) lines.push(t('pulse_subagent', { title: blocked.title }))
  const running = runtimeSessions().filter(s => s.status === 'working').length
  if (running) lines.push(t('m_di_running', { n: running }))
  return lines
}

setInterval(() => {
  if (document.hidden) return
  spriteFrame = (spriteFrame + 1) % 16
  drawMecCanvases()
}, 125)

setInterval(() => {
  if (document.hidden || !mui.data) return
  const el = $('m-pulse-ticker')
  if (el) {
    const lines = buildPulseLines()
    pulseIdx = (pulseIdx + 1) % lines.length
    el.textContent = lines[pulseIdx]
  }
}, 2800)

function updateIosClock() {
  const el = $('m-ios-clock')
  if (!el) return
  el.textContent = fmtTime(Date.now())
}
setInterval(updateIosClock, 15_000)
updateIosClock()

/* ==================== PRIORITY RANKING & DRAFT HELPERS ==================== */
function getDraftText(ep) {
  const draft = localized(ep.draft?.text ?? ep.draft)
  return ep.customDraft ?? (typeof draft === 'string' ? draft :
    (ep.draftParts ?? ep.draftSegments ?? []).map(part => localized(part.text)).join(''))
}

function replyRequest(ep) {
  return outboundRequest(ep, mui.data)
}

function sameReply(expected, ep) {
  return expected && expected.version === replyRequest(ep)?.version
}

function approveEpisodeWithUndo(ep, input) {
  const request = replyRequest(ep)
  const text = input?.value ?? getDraftText(ep)
  const location = approvalLocation(ep.id, mui.tab, mui)
  const unchanged = () => location && approvalLocation(ep.id, mui.tab, mui) === location &&
    sameReply(request, episode(ep.id)) && (!input || (input.isConnected && input.value === text))
  if (!unchanged() || !text.trim()) return showToast(t('conv_blocked'))
  showUndo(t('undo_sending_to', { target: request.recipient }), async isCurrent => {
    if (!isCurrent()) return showToast(t('desk_action_changed'))
    const res = await apiPost('/desk/outbound/approve', { episodeId: ep.id, text, isCurrent })
    if (res.ok && input && isCurrent()) closeSheet()
    await refresh()
    showToast(t(res.cancelled ? 'toast_undone' : res.ok ? 'mobile_submitted' : res.error ?? 'delivery_unknown'))
  }, unchanged)
}

async function setFrozen(frozen) {
  if (!can('stop')) return
  if (frozen) clearUndo(false)
  await apiPost('/desk/outbound/stop', { frozen })
  await refresh()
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
  if (bar) bar.classList.toggle('hidden', remote || barePreview)
  if (frameBtn) frameBtn.textContent = mui.bare ? t('m_iphone_frame') : t('m_fullscreen_view')
  const backLbl = $('m-back-desk-lbl'); if (backLbl) backLbl.textContent = t('m_back_desk')
  const stTitle = $('m-studio-title'); if (stTitle) stTitle.textContent = t('m_studio_title')
  const stLang = $('m-studio-lang')
  if (stLang) {
    stLang.textContent = t('mobile_switch_language')
    stLang.title = t('rail_lang_tip')
  }
  $('m-studio-themes').setAttribute('aria-label', t('profile_appearance'))
  $('m-hud-strip').setAttribute('aria-label', t('settings_assistants'))
  $('m-drawer').setAttribute('aria-label', t('session_mobile'))
  $('m-tabbar').setAttribute('aria-label', t('mobile_nav'))
  $('m-dynamic-island').title = t('settings_assistants')

  const swBox = $('m-studio-themes')
  if (!swBox) return
  const st = themeEngine.getState()
  swBox.innerHTML = st.themes.slice(0, 8).map((tItem) => {
    const stops = compileThemeVars(tItem, st.customizations).previewStops
    const active = st.committedId === tItem.id
    return `<button type="button" data-studio-theme="${esc(tItem.id)}" class="m-sw-dot ${active ? 'active' : ''}" title="${esc(themeText(tItem))}" style="background:linear-gradient(135deg, ${esc(stops[0])} 0%, ${esc(stops[2])} 55%, ${esc(stops[3])} 100%)"></button>`
  }).join('')
  swBox.querySelectorAll('[data-studio-theme]').forEach((b) => {
    b.onclick = () => {
      const applied = themeEngine.commitTheme(b.dataset.studioTheme)
      renderAll()
      showToast(t('toast_theme_changed', { name: themeText(applied) }))
    }
  })
}

function showTab(tab, sub) {
  if (mui.tab !== tab || (sub && sub !== mui.deskSub)) clearUndo(false)
  mui.tab = tab
  if (tab === 'desk' && sub) mui.deskSub = sub
  $('m-viewport').scrollTop = 0
  renderAll()
}

function renderTopChrome() {
  const d = mui.data
  if (!d) return
  const frozen = Boolean(d.meta?.frozen)
  $('m-frozen-banner').classList.toggle('hidden', !frozen)
  $('m-frozen-text').textContent = t('mobile_paused')
  $('m-btn-unfreeze').classList.toggle('hidden', !can('stop'))
  $('m-btn-unfreeze').textContent = t('resume_send')

  const sessions = runtimeSessions()
  const blocked = sessions.filter(pendingApproval).length
  const running = sessions.filter(s => s.status === 'working').length
  const name = assistantName()
  const status = !mui.sseLive ? t('m_di_reconnecting') : blocked ? t('m_di_pending', { n: blocked })
    : running ? t('m_di_running', { n: running }) : t('status_online')
  $('m-di-dot').className = `m-di-dot ${!mui.sseLive ? 'offline' : blocked ? 'warn' : running ? 'run' : ''}`
  $('m-di-label').textContent = status

  const topNav = $('m-top-nav')
  const isChief = mui.tab === 'chief'
  topNav.classList.toggle('sub-page', !isChief)
  const themeSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r="1" fill="currentColor"/><circle cx="17.5" cy="10.5" r="1" fill="currentColor"/><circle cx="8.5" cy="7.5" r="1" fill="currentColor"/><circle cx="6.5" cy="12.5" r="1" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9Z"/></svg>`
  const drawerSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="16" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>`
  const titles = { chief: name, desk: t('m_tab_tasks'), runtime: t('settings_assistants'), brain: t('brain_title') }
  const pulseLines = buildPulseLines()
  topNav.innerHTML = `
    <div class="m-nav-left">
      <button type="button" id="m-open-drawer" class="m-drawer-btn" aria-label="${esc(t('mobile_nav'))}">${drawerSvg}</button>
      ${isChief ? `
        <button type="button" class="m-hdr-av-wrap" id="m-hdr-av-tap" aria-label="${esc(t('profile_people'))}">
          <span class="m-hdr-ring"></span>
          ${assistantAvatarHtml(34, true)}
        </button>` : ''}
      <div class="m-hdr-meta">
        <div class="m-hdr-title-row">
          <strong class="truncate" style="font-size:15px">${esc(titles[mui.tab])}</strong>
          ${isChief ? `<button type="button" id="m-btn-rename" class="m-rename-btn" aria-label="${esc(t('profile_edit'))}">✎</button>` : ''}
        </div>
        <div class="m-hdr-sub">
          <span class="m-led ${!mui.sseLive ? 'red' : blocked ? 'amber' : 'green'}"></span>
          ${isChief ? `<span id="m-pulse-ticker" class="truncate">${esc(pulseLines[pulseIdx % pulseLines.length])}</span>` : `<span class="truncate">${esc(status)}</span>`}
        </div>
      </div>
    </div>
    <div class="m-top-actions">
      <button type="button" id="m-btn-lang" class="m-icon-btn" style="font-size:10.5px;font-weight:800" title="${esc(t('rail_lang_tip'))}">${esc(t('mobile_switch_language'))}</button>
      <button type="button" id="m-btn-theme" class="m-icon-btn" title="${esc(t('profile_appearance'))}">${themeSvg}</button>
      ${can('stop') && !frozen ? `<button type="button" id="m-btn-stop" class="m-stop-pill" title="${esc(t('btn_stop_tip'))}"><span class="m-led red"></span>${esc(t('mobile_pause'))}</button>` : ''}
    </div>
  `
  $('m-open-drawer').onclick = openDirectoryDrawer
  $('m-hdr-av-tap')?.addEventListener('click', openAssistantProfileSheet)
  $('m-btn-rename')?.addEventListener('click', openAssistantProfileSheet)
  $('m-btn-lang').onclick = toggleLanguage
  $('m-btn-theme').onclick = openThemeSheet
  $('m-btn-stop')?.addEventListener('click', e => run(() => setFrozen(true), e.currentTarget))

  const hud = $('m-hud-strip')
  const approval = sessions.find(pendingApproval)
  const agents = visibleAssistants()
  hud.innerHTML = `
    <button type="button" id="m-hud-sessions" class="m-hud-chip paper">${esc(t('session_mobile'))}</button>
    ${approval ? `<button type="button" id="m-hud-approval" class="m-hud-chip warn"><span class="m-led amber"></span>${esc(t('m_perm_Needs_confirm'))} · ${text(approval.title)}</button>` : ''}
    ${agents.map(rt => {
      const active = sessions.filter(s => s.runtimeId === rt.id)
      const led = active.some(pendingApproval) ? 'amber' : active.some(s => s.status === 'working') ? 'verm' : rt.auth === 'ok' ? 'green' : 'red'
      return `<button type="button" data-mrt="${esc(rt.id)}" class="m-hud-chip"><span class="m-led ${led}"></span>${text(rt.name || rt.id)}</button>`
    }).join('')}
  `
  $('m-hud-sessions').onclick = () => showTab('desk', 'sessions')
  $('m-hud-approval')?.addEventListener('click', () => openSessionSheet(approval.id))
  hud.querySelectorAll('[data-mrt]').forEach(b => {
    b.onclick = () => {
      const id = b.dataset.mrt
      const pending = sessions.find(s => s.runtimeId === id && pendingApproval(s))
      if (pending) openSessionSheet(pending.id)
      else if (availableAssistants().some(rt => rt.id === id)) openDispatchSheet(null, id)
      else showTab('runtime')
    }
  })

  $('m-tabbar').classList.remove('hidden')
  $('m-tab-mec-lbl').textContent = name
  $('m-tab-desk-lbl').textContent = titles.desk
  $('m-tab-rt-lbl').textContent = titles.runtime
  $('m-tab-brain-lbl').textContent = titles.brain
  $('m-tab-brain-ico').innerHTML = icon('brain', 20)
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

const sessionName = s => localized(s.name ?? s.title) || s.id
const sessionSource = s => localized(s.source?.label ?? s.source)

function sessionRows() {
  const groups = new Map()
  for (const s of workspaceSessions()) {
    const scenario = s.scenario || ''
    if (!groups.has(scenario)) groups.set(scenario, [])
    groups.get(scenario).push(s)
  }
  return [...groups].map(([scenario, rows]) => {
    const key = `scenario_${scenario}`
    const label = !scenario ? t('session_mobile') : t(key) === key ? scenario : t(key)
    return `<details open class="m-session-group">
      <summary class="m-dir-sec">${esc(label)}</summary>
      ${rows.map(s => {
        const name = sessionName(s)
        const sub = [sessionSource(s), localized(s.sub ?? s.subtitle)].filter(Boolean).join(' · ')
        const count = s.count ?? s.attentionCount
        return `
          <button type="button" data-m-session="${esc(s.id)}" class="m-dir-entry">
            ${s.avatar?.cli ? cliIconHtml(s.avatar.cli, s.avatar.label, 34)
              : s.avatar?.img ? `<img src="/assets/${esc(s.avatar.img)}.png" alt="" class="m-av" style="width:34px;height:34px" />`
              : `<span class="m-av-mono"${s.avatar ? ` style="background:${esc(s.avatar.color)};color:#fff"` : ''}>${esc(s.avatar?.monogram ?? [...name][0])}</span>`}
            <span class="m-session-label">
              <strong class="truncate">${esc(name)}</strong>
              ${sub ? `<span class="muted truncate">${esc(sub)}</span>` : ''}
            </span>
            ${!s.muted && s.attention === 'needs' ? `<span class="m-badge verm">${Number.isSafeInteger(count) && count > 0 ? count : esc(t('conv_needs'))}</span>` : ''}
          </button>`
      }).join('')}
    </details>`
  }).join('')
}

function bindSessionLinks(root) {
  root.querySelectorAll('[data-m-session]').forEach(b => {
    b.onclick = () => {
      $('m-drawer-backdrop').classList.add('hidden')
      openWorkspaceSession(b.dataset.mSession)
    }
  })
}

function openDirectoryDrawer() {
  clearUndo(false)
  const bd = $('m-drawer-backdrop')
  const dr = $('m-drawer')
  const d = mui.data
  if (!bd || !dr || !d) return
  const pendingCnt = d.episodes.filter((e) => e.status === 'pending').length
  const sessions = d.runtime?.sessions || []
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
            ${mui.sseLive ? `<span class="m-live-pill">${esc(t('status_online'))}</span>` : ''}
          </div>
          <div class="muted truncate" style="font-size:11px;margin-top:1px">${esc(t('settings_chief'))}</div>
        </div>
      </button>

      <button type="button" data-dir-tab="desk" class="m-dir-entry ${mui.tab === 'desk' ? 'active' : ''}">
        <span class="m-av-mono">${icon('canvas', 17)}</span>
        <div style="min-width:0;flex:1">
          <div class="m-between">
            <strong style="font-size:13.5px">${esc(t('clues_tasks'))}</strong>
            ${pendingCnt > 0 ? `<span class="m-badge verm">${pendingCnt}</span>` : ''}
          </div>
        </div>
      </button>

      <button type="button" data-dir-tab="brain" class="m-dir-entry ${mui.tab === 'brain' ? 'active' : ''}">
        <span class="m-av-mono">${icon('brain', 18)}</span>
        <strong>${esc(t('brain_title'))}</strong>
      </button>

      ${sessionRows()}
      ${sessions.length ? `<div class="m-dir-sec">${esc(t('session_background'))}</div>` : ''}
      ${sessions.map((s) => `
        <button type="button" data-dir-sess="${esc(s.id)}" class="m-dir-entry">
          <span class="m-led ${s.status === 'blocked' ? 'amber' : s.status === 'working' ? 'verm' : s.status === 'failed' ? 'red' : 'green'}"></span>
          <div style="min-width:0;flex:1">
            <div class="bold truncate" style="font-size:12.5px">${text(s.title)}</div>
            <div class="mono muted truncate" style="font-size:10.5px">${esc(s.runtimeId)}</div>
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
    b.onclick = () => { close(); showTab(b.dataset.dirTab, 'queue') }
  })
  dr.querySelectorAll('[data-dir-sess]').forEach((b) => {
    b.onclick = () => { close(); showTab('runtime'); openSessionSheet(b.dataset.dirSess) }
  })
  bindSessionLinks(dr)
}

function taskActions(ep) {
  const id = esc(ep.id)
  return `<div class="m-wrap">
    ${availableAssistants().length ? `<button type="button" data-m-dispatch="${id}" class="m-btn verm">${esc(t('session_assistant'))}</button>` : ''}
    <button type="button" data-m-ep-sheet="${id}" class="m-btn soft">${esc(t('mobile_details'))}</button>
    ${ep.replyStatusKey ? `<span class="m-badge gray">${esc(t(ep.replyStatusKey))}</span>` : ''}
    ${replyRequest(ep) && getDraftText(ep).trim() ? `<button type="button" data-m-approve="${id}" class="m-btn ink" ${mui.data.meta.frozen ? 'disabled' : ''}>${esc(t('m_btn_send_short'))}</button>` : ''}
  </div>`
}

function bindTaskActions(root) {
  root.querySelectorAll('[data-m-dispatch]').forEach(b => {
    b.onclick = () => openDispatchSheet(b.dataset.mDispatch)
  })
  root.querySelectorAll('[data-m-approve]').forEach(b => {
    b.onclick = () => {
      const ep = episode(b.dataset.mApprove)
      if (ep) approveEpisodeWithUndo(ep)
    }
  })
  root.querySelectorAll('[data-m-ep-sheet]').forEach(b => {
    b.onclick = () => openEpisodeSheet(b.dataset.mEpSheet)
  })
}

function renderChiefTab() {
  const d = mui.data
  const vp = $('m-viewport')
  const dock = $('m-omnibar-dock')
  const briefings = (d.editions ?? []).filter(ed => ed.id !== 'live-snapshot')
  const pending = rankPending(d.episodes.filter(e => e.status === 'pending'), mui.queueMode)
  const [topEp, secondEp] = pending
  const renderFocusCard = (ep, tag) => {
    const draft = getDraftText(ep)
    return `
      <article class="m-card focus">
        <div class="m-between">
          <span class="m-badge verm">${esc(tag)}</span>
          ${ep.systemOfRecord ? `<span class="m-badge mint">${text(ep.systemOfRecord)}</span>` : ''}
        </div>
        <strong>${text(ep.title)}</strong>
        ${ep.summary ? `<div class="muted">${text(ep.summary)}</div>` : ''}
        ${ep.job?.status === 'running' ? `<div class="m-badge verm">${esc(t('m_perm_running'))}</div>` : ''}
        ${draft ? `<div class="m-draft-preview">
          <div class="bold">${text(ep.targetLabel || t('conv_draft'))}</div>
          <div class="m-pre">${esc(draft)}</div>
        </div>` : ''}
        ${taskActions(ep)}
      </article>
    `
  }
  const stream = []
  for (const n of d.notifications || []) stream.push({ type: 'notif', at: n.deliveredAt, n })
  const messages = d.workspace.chief.messages
  let at = 0
  for (const r of messages ?? []) {
    at = Math.max(at, r.at)
    stream.push({ type: 'reply', at, r })
  }
  stream.sort((a, b) => a.at - b.at)
  const heading = d.meta?.ledgerAvailable === false ? t('tasks_sync_partial') : t('session_pending', { n: pending.length })
  vp.innerHTML = `
    <div class="m-stream-divider">${esc(heading)}</div>
    ${briefings.length || topEp ? `<div class="m-agent-turn">
      ${assistantAvatarHtml(28, false)}
      <div class="m-agent-stack">
        ${briefings.map(ed => `
          <details class="m-bubble agent" style="max-width:100%">
            <summary><strong>${esc(t('brief_name'))}</strong> · ${text(ed.range || ed.vol)}</summary>
            <p>${text(ed.headline || ed.lead)}</p>
            ${(ed.items ?? []).map(it => episode(it.episodeId)
              ? `<button type="button" class="m-btn-link" data-m-ep-sheet="${esc(it.episodeId)}">${text(it.conclusion || it.title)}</button>`
              : `<p>${text(it.conclusion || it.title)}</p>`).join('')}
          </details>`).join('')}
        ${topEp ? renderFocusCard(topEp, t('prio_01')) : ''}
        ${secondEp ? mui.expandedFoldEpId === secondEp.id ? renderFocusCard(secondEp, t('prio_02')) : `
          <button type="button" class="m-fold-row" id="m-expand-second">
            <strong class="truncate">${text(secondEp.title)}</strong>
            <span class="m-badge verm">${esc(t('m_expand_short'))}</span>
          </button>` : ''}
        ${pending.length > 2 ? `<button type="button" id="m-jump-desk" class="m-btn-link">${esc(t('m_go_tasks', { n: pending.length }))}</button>` : ''}
      </div>
    </div>` : ''}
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
              <div class="bold" style="font-size:12.5px">${text(s.n.reason)}</div>
              <div class="mono muted" style="font-size:10.5px;margin-top:3px">${esc(t('ref_label', { refs: (s.n.knowledgeRefs || []).join(', ') || t('none') }))}</div>
            </div>
          </div>
        `
      }
      const own = s.r.isSelf
      return `
        <div class="m-chat-item ${own ? 'own' : ''}">
          ${own ? ownerAvatarHtml(28) : assistantAvatarHtml(28, false)}
          <div class="m-bubble ${own ? 'own' : 'agent'}">
            <div class="m-pre">${esc(s.r.text)}</div>
            ${s.r.reference ? `<div class="mono" style="font-size:10.5px;color:var(--pc-agent);margin-top:3px">${esc(t('ref_short', { ref: s.r.reference }))}</div>` : ''}
            ${[s.r.verificationBadge, s.r.slowSourceLabel].filter(Boolean).map(label => `<small class="muted">${esc(label)}</small>`).join('')}
          </div>
        </div>
      `
    }).join('')}
    ${messages === null ? `<div role="alert" class="m-card">${esc(t('chief_history_failed'))} <button type="button" id="m-chief-retry" class="m-btn soft">${esc(t('tree_retry'))}</button></div>` : ''}
  `
  $('m-chief-retry')?.addEventListener('click', () => void refresh())
  $('m-expand-second')?.addEventListener('click', () => { mui.expandedFoldEpId = secondEp.id; renderChiefTab() })
  $('m-jump-desk')?.addEventListener('click', () => showTab('desk', 'queue'))
  bindTaskActions(vp)

  dock.classList.toggle('hidden', !can('chief'))
  if (!can('chief')) return
  if (!$('m-omni-input')) {
    dock.innerHTML = `
      <div class="m-omni-box">
        <input id="m-omni-input" type="text" />
        <button type="button" id="m-omni-send" class="m-send-btn">↑</button>
      </div>`
    const input = $('m-omni-input')
    const send = $('m-omni-send')
    send.onclick = () => run(async () => {
      const value = input.value.trim()
      if (!value || !can('chief')) return
      send.textContent = '…'
      try {
        await apiPost('/desk/chief/message', { text: value })
        if (!input.isConnected) return
        if (input.value.trim() === value) input.value = ''
        await refresh()
        if (input.isConnected && mui.tab === 'chief') vp.scrollTop = vp.scrollHeight
      } catch (error) {
        if (input.isConnected) throw error
      } finally { send.textContent = '↑' }
    }, send)
    input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing && !e.repeat) send.click() }
  }
  $('m-omni-input').placeholder = t('mobile_ask_chief')
  $('m-omni-send').setAttribute('aria-label', t('session_send'))
}

function renderDeskTab() {
  const d = mui.data
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')

  const pending = rankPending(d.episodes.filter((e) => e.status === 'pending'), mui.queueMode)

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
      </div>
      ${pending.length ? pending.map((ep, idx) => `
        <article class="m-card">
          <div class="m-between">
            <div class="m-row">
              <span class="m-badge ${idx === 0 ? 'verm' : 'gray'}">#${String(idx + 1).padStart(2, '0')}</span>
              <span class="m-badge mint">${esc(ep.systemOfRecord)}</span>
              ${ep.mergedCount > 1 ? `<span class="m-badge mint">${esc(ep.mergedCount)}→1</span>` : ''}
            </div>
            <span class="muted" style="font-size:11px">${esc(ep.tag)}</span>
          </div>
          <div style="font-size:14px;font-weight:700">${text(ep.title)}</div>
          <div class="muted" style="font-size:12px;line-height:1.45">${esc(getDraftText(ep))}</div>
          ${taskActions(ep)}
        </article>
      `).join('') : `<div class="m-card"><div class="muted">${esc(t(d.meta.ledgerAvailable === false ? 'tasks_sync_partial' : 'digest_empty_todo'))}</div></div>`}
    `
  } else if (mui.deskSub === 'graph') {
    const byProj = new Map()
    for (const ep of d.episodes) {
      const k = localized(ep.project) || t('mobile_other')
      if (!byProj.has(k)) byProj.set(k, [])
      byProj.get(k).push(ep)
    }
    bodyHtml = `
      <div class="m-card lead">
        <div class="m-between">
          <strong style="font-size:13.5px">${esc(t('mobile_projects'))}</strong>
          <span class="m-badge verm">${esc(t('m_graph_nodes', { n: d.episodes.length }))}</span>
        </div>
      </div>
      ${[...byProj.entries()].map(([proj, list]) => `
        <div class="m-card">
          <div class="m-between">
            <strong style="font-size:13px">${esc(proj)}</strong>
            <span class="m-badge gray">${list.length}</span>
          </div>
          ${list.map((ep) => `
            <button type="button" class="m-fold-row" data-m-ep-sheet="${esc(ep.id)}">
              <span class="truncate" style="font-size:12.5px;font-weight:600">${text(ep.title)}</span>
              <span class="m-badge ${ep.status === 'pending' ? 'verm' : 'mint'}">${text(ep.stageLabel || ep.status)}</span>
            </button>
          `).join('')}
        </div>
      `).join('')}
    `
  } else {
    bodyHtml = sessionRows() || `<div class="m-card muted">${esc(t('mobile_no_sessions'))}</div>`
  }

  vp.innerHTML = `
    <div class="m-seg">
      <button type="button" data-mdesk="queue" class="${mui.deskSub === 'queue' ? 'active' : ''}">${esc(d.meta.ledgerAvailable === false ? t('m_tab_tasks') : t('m_desk_seg_todo', { n: pending.length }))}</button>
      <button type="button" data-mdesk="graph" class="${mui.deskSub === 'graph' ? 'active' : ''}">${esc(t('mobile_projects'))}</button>
      <button type="button" data-mdesk="sessions" class="${mui.deskSub === 'sessions' ? 'active' : ''}">${esc(t('session_mobile'))}</button>
    </div>
    ${bodyHtml}
  `

  vp.querySelectorAll('[data-mdesk]').forEach((b) => {
    b.onclick = () => showTab('desk', b.dataset.mdesk)
  })
  vp.querySelectorAll('[data-m-qmode]').forEach((b) => {
    b.onclick = () => { clearUndo(false); mui.queueMode = b.dataset.mQmode; renderDeskTab() }
  })
  bindTaskActions(vp)
  bindSessionLinks(vp)
}

function permissionCard(perm) {
  return `
    <div class="m-cmd-box mono">
      <div>${esc(perm.tool || t('m_perm_Needs_confirm'))}</div>
      <div class="m-pre">${esc(perm.command)}</div>
      ${perm.summary ? `<div>${esc(perm.summary)}</div>` : ''}
    </div>
    ${can('harness') ? `<div class="m-wrap">
      <button type="button" data-m-perm="${esc(perm.id)}" data-m-dec="once" class="m-btn ink">${esc(t('m_perm_allow_once'))}</button>
      <button type="button" data-m-perm="${esc(perm.id)}" data-m-dec="reject" class="m-btn soft">${esc(t('m_perm_reject'))}</button>
    </div>` : ''}`
}

function bindPermissions(root) {
  root.querySelectorAll('[data-m-perm]').forEach(b => {
    b.onclick = () => run(async () => {
      const { mDec: decision, mPerm: id } = b.dataset
      if (!['once', 'reject'].includes(decision) || !can('harness') || !runtimeSessions().some(s => pendingApproval(s)?.id === id)) return showToast(t('session_missing'))
      await apiPost(`/desk/permissions/${encodeURIComponent(id)}`, { decision })
      if (root === $('m-sheet') && b.isConnected) closeSheet()
      showToast(t(decision === 'reject' ? 'mobile_denied' : 'mobile_allowed'))
      await refresh()
      setTimeout(() => void refresh(), 950)
    }, b)
  })
}

function renderRuntimeTab() {
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')

  const priority = s => pendingApproval(s) ? 0 : s.status === 'working' ? 1 : 2
  const sessions = [...runtimeSessions()].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)
  const agents = visibleAssistants()
  const ready = availableAssistants()

  vp.innerHTML = `
    ${agents.length ? `<div class="m-card lead">
      ${agents.map(rt => `
        <div class="m-between">
          <strong class="truncate">${text(rt.name || rt.id)}</strong>
          ${ready.includes(rt) ? `<button type="button" class="m-btn verm" data-m-new="${esc(rt.id)}">${esc(t('session_new_task'))}</button>`
            : rt.auth !== 'ok' ? `<span class="muted">${esc(t('session_unavailable'))}</span>` : ''}
        </div>`).join('')}
    </div>` : ''}
    ${!sessions.length ? `<div class="m-card muted">${esc(t('mobile_no_runs'))}</div>` : ''}
    ${sessions.map((s) => {
      const rt = agents.find(r => r.id === s.runtimeId)
      const perm = pendingApproval(s)
      const diffTurn = s.turns?.find((tTurn) => tTurn.diffLines?.length)
      const showDiff = mui.openDiffTurnId === diffTurn?.id
      const badgeCls = s.status === 'blocked' ? 'warn' : s.status === 'working' ? 'verm' : s.status === 'done' ? 'mint' : 'gray'
      const status = { blocked: 'mobile_blocked', working: 'm_perm_running', done: 'm_perm_done', failed: 'mobile_failed', idle: 'mobile_waiting' }
      const badgeTxt = perm ? t('m_perm_Needs_confirm') : t(status[s.status] ?? 'session_background')
      return `
        <article class="m-card ${perm ? 'focus' : ''}">
          <div class="m-between">
            <div class="m-row" style="min-width:0">
              <strong class="truncate" style="font-size:13.5px">${text(s.title)}</strong>
            </div>
            <span class="m-badge ${badgeCls}">${esc(badgeTxt)}</span>
          </div>
          <div class="mono muted truncate" style="font-size:11px">
            ${esc([rt?.name || s.runtimeId, s.branch || s.cwd].filter(Boolean).join(' · '))}
          </div>

          ${perm ? permissionCard(perm) : ''}

          ${showDiff && diffTurn ? `
            <div class="m-diff-mini mono">
              ${diffTurn.diffLines.map((ln) => `
                <div class="m-diff-ln ${ln.kind === 'add' ? 'add' : ln.kind === 'del' ? 'del' : ''}">${ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '} ${esc(ln.text)}</div>
              `).join('')}
            </div>
          ` : ''}

          <div class="m-between" style="padding-top:2px">
            ${diffTurn ? `<button type="button" data-m-diff="${esc(diffTurn.id)}" class="m-btn-link">${esc(showDiff ? t('m_diff_hide') : t('mobile_diff'))}</button>` : '<span></span>'}
            <button type="button" data-m-pty="${esc(s.id)}" class="m-btn soft" style="height:28px;font-size:11.5px">${esc(t('mobile_details'))}</button>
          </div>
        </article>
      `
    }).join('')}
  `

  bindPermissions(vp)
  vp.querySelectorAll('[data-m-new]').forEach(b => {
    b.onclick = () => openDispatchSheet(null, b.dataset.mNew)
  })
  vp.querySelectorAll('[data-m-diff]').forEach((b) => {
    b.onclick = () => {
      mui.openDiffTurnId = mui.openDiffTurnId === b.dataset.mDiff ? null : b.dataset.mDiff
      renderRuntimeTab()
    }
  })
  vp.querySelectorAll('[data-m-pty]').forEach((b) => {
    b.onclick = () => openSessionSheet(b.dataset.mPty)
  })
}

const brainTabs = ['you', 'knowledge', 'skills', 'learning']
const skillSources = ['shared', 'cli', 'repo', 'learned', 'pack']

function memoryRecord(id) {
  return mui.data?.me?.memorySentences?.find(row => row.id === id && row.record?.key)
}

function renderBrainTab() {
  const vp = $('m-viewport')
  $('m-omnibar-dock').classList.add('hidden')
  const { brain = {}, skills = [] } = mui.data.workspace ?? {}
  const { you = {}, knowledge = {}, learning = {} } = brain
  const empty = `<div class="muted">${esc(t('brain_empty'))}</div>`
  const linkIds = new Set(workspaceSessions().map(s => s.id))

  function card(row, actions = '') {
    const { done, total } = row.progress ?? {}
    const progress = Number.isSafeInteger(done) && Number.isSafeInteger(total) && done >= 0 && done <= total && total > 0
    const meta = [row.time, row.meta].map(localized).filter(Boolean).join(' · ')
    return `<article class="m-card m-brain-item">
      <div class="m-wrap">
        ${row.kind || row.scope ? `<span class="m-badge gray">${text(row.kind || row.scope)}</span>` : ''}
        <strong>${text(row.title)}</strong>
      </div>
      ${row.desc ? `<div class="m-pre">${text(row.desc)}</div>` : ''}
      ${meta ? `<small class="muted">${esc(meta)}</small>` : ''}
      ${progress ? `<span>${done} / ${total}</span>` : ''}
      ${row.diff ? `<details><summary>${esc(t('brain_view_changes'))}</summary><div class="mono m-pre">${text(row.diff)}</div></details>` : ''}
      ${actions}
    </article>`
  }
  function group(key, rows, render = row => card(row)) {
    return `<strong class="m-dir-sec">${esc(t(`brain_${key}`))}</strong>${rows?.length ? rows.map(render).join('') : empty}`
  }
  function memoryActions(id, removable) {
    if (!can('memory') || !id || !memoryRecord(id)) return ''
    return `<div class="m-wrap">
      <button type="button" class="m-btn-link" data-m-memory="${esc(id)}">${esc(t('brain_edit'))}</button>
      ${removable ? `<button type="button" class="m-btn-link" data-m-undo-memory="${esc(id)}">${esc(t('brain_undo'))}</button>` : ''}
    </div>`
  }

  let content
  if (mui.brainTab === 'you') {
    const memory = row => card(row, row.fixed || localized(row.kind) === t('brain_rule') ? '' : memoryActions(row.id, true))
    content = `
      <div class="m-card lead">
        <div class="m-between">
          <strong>${esc(t('brain_identity'))}</strong>
          ${memoryActions(you.identityId, false)}
        </div>
        <div class="m-pre">${text(you.identity) || empty}</div>
        ${can('memory') ? `<button type="button" class="m-btn verm" data-m-memory="">${esc(t('mobile_add_memory'))}</button>` : ''}
      </div>
      ${group('learned', you.learned, memory)}
      ${group('told', you.told, memory)}`
  } else if (mui.brainTab === 'knowledge') {
    content = ['people', 'projects', 'materials'].map(key => group(key, knowledge[key], row => card(row,
      linkIds.has(row.sessionId) ? `<button type="button" class="m-btn-link" data-m-session="${esc(row.sessionId)}">${esc(t('brain_open_session'))}</button>` : ''
    ))).join('')
  } else if (mui.brainTab === 'skills') {
    const sources = [...new Set(skills.map(s => s.src).filter(Boolean))]
    const label = src => src === 'all' || skillSources.includes(src) ? t(`brain_source_${src}`) : localized(src)
    const selected = sources.includes(mui.skillSrc) ? mui.skillSrc : 'all'
    const filters = sources.length ? `<div class="m-wrap">${['all', ...sources].map(src =>
      `<button type="button" class="m-omni-chip" data-m-source="${esc(src)}" aria-pressed="${selected === src}">${esc(label(src))}</button>`
    ).join('')}</div>` : ''
    content = filters + (skills.filter(s => selected === 'all' || s.src === selected).map(s => card({
      title: s.name, kind: label(s.src), desc: s.desc,
      meta: [s.who && t('brain_usage', { who: localized(s.who) }), localized(s.where), localized(s.proof)].filter(Boolean).join(' · '),
    })).join('') || empty)
  } else {
    content = ['active', 'verifying', 'proposed'].map(key => group(key, learning[key])).join('')
  }

  vp.innerHTML = `
    <div class="m-seg m-brain-tabs">
      ${brainTabs.map(key => `<button type="button" data-m-brain="${key}" class="${mui.brainTab === key ? 'active' : ''}">${esc(t(`brain_${key}`))}</button>`).join('')}
    </div>
    ${content}`
  vp.querySelectorAll('[data-m-brain]').forEach(b => {
    b.onclick = () => { mui.brainTab = b.dataset.mBrain; renderBrainTab() }
  })
  vp.querySelectorAll('[data-m-source]').forEach(b => {
    b.onclick = () => { mui.skillSrc = b.dataset.mSource; renderBrainTab() }
  })
  bindSessionLinks(vp)
  vp.querySelectorAll('[data-m-memory]').forEach(b => {
    b.onclick = () => openMemorySheet(b.dataset.mMemory)
  })
  vp.querySelectorAll('[data-m-undo-memory]').forEach(b => {
    b.onclick = () => run(async () => {
      const id = b.dataset.mUndoMemory
      const record = memoryRecord(id)
      if (!can('memory') || !record) return showToast(t('brain_stale'))
      if (!window.confirm(`${t('brain_confirm_forget')}\n\n${record.text}`)) return
      await apiPost('/desk/me/memory', { action: 'delete', id })
      await refresh()
    }, b)
  })
}

function openMemorySheet(id) {
  const record = memoryRecord(id)
  if (id && !record) return showToast(t('brain_stale'))
  openSheetHtml(esc(t(id ? 'brain_edit_memory' : 'mobile_add_memory')), `
    <textarea id="m-memory-text" rows="4" maxlength="2000" class="m-field">${esc(record?.text)}</textarea>
    <button type="button" id="m-memory-save" class="m-btn ink">${esc(t('brain_save'))}</button>
  `, () => {
    const save = $('m-memory-save')
    save.onclick = () => run(async () => {
      const value = $('m-memory-text').value.trim()
      if (!can('memory')) return showToast(t('brain_no_write'))
      if (!value) return showToast(t('brain_memory_length', { max: 2000 }))
      if (id && memoryRecord(id)?.text !== record.text) return showToast(t('brain_stale'))
      const result = await apiPost('/desk/me/memory', { action: id ? 'edit' : 'add', id, text: value })
      if (save.isConnected) closeSheet()
      if (result.queued || result.applied === false) showToast(t('brain_queued'))
      await refresh()
    }, save)
  })
}

/* ==================== SLIDE-UP iOS BOTTOM SHEETS ==================== */
let sessionApp
function openSheetHtml(title, bodyHtml, onMount) {
  clearUndo(false)
  sessionApp?.close()
  sessionApp = undefined
  const bd = $('m-sheet-backdrop')
  const sh = $('m-sheet')
  if (!bd || !sh) return
  sh.innerHTML = `
    <div class="m-sheet-grab"></div>
    <div class="m-sheet-head">
      <strong id="m-sheet-title" class="truncate">${title}</strong>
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
  clearUndo(false)
  sessionApp?.close()
  sessionApp = undefined
  themeEngine.cancelPreview()
  $('m-sheet-backdrop')?.classList.add('hidden')
  if ($('m-sheet')) $('m-sheet').innerHTML = ''
}

function openThemeSheet() {
  const st = themeEngine.getState()
  openSheetHtml(esc(t('profile_appearance')), `
    <strong>${esc(t('profile_language'))}</strong>
    <div class="m-seg">
      ${['system', 'zh', 'en'].map(mode => `<button type="button" data-m-lang="${mode}" class="${mode === getLanguageMode() ? 'active' : ''}">${esc(t('profile_lang_' + mode))}</button>`).join('')}
    </div>
    <label class="m-between">${esc(t('profile_auto'))}
      <input id="m-auto-scheme" type="checkbox" ${st.settings.autoDetectColorScheme ? 'checked' : ''} />
    </label>
    <div class="m-theme-grid">
      ${st.themes.map((tItem) => {
        const comp = compileThemeVars(tItem, st.customizations)
        const v = comp.vars
        const active = st.committedId === tItem.id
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
            <span class="bold truncate" style="font-size:11.5px;width:100%">${esc(themeText(tItem))}</span>
          </button>
        `
      }).join('')}
    </div>
  `, (sh) => {
    sh.querySelectorAll('[data-m-lang]').forEach(b => {
      b.onclick = () => { setLanguageMode(b.dataset.mLang); openThemeSheet() }
    })
    $('m-auto-scheme').onchange = e => {
      themeEngine.updateSettings({ autoDetectColorScheme: e.target.checked })
      renderAll()
      openThemeSheet()
    }
    sh.querySelectorAll('[data-sh-theme]').forEach((b) => {
      b.onclick = () => {
        const applied = themeEngine.commitTheme(b.dataset.shTheme)
        renderAll()
        closeSheet()
        showToast(t('toast_theme_changed', { name: themeText(applied) }))
      }
    })
  })
}

function openEpisodeSheet(epId, sessionDraft) {
  const ep = episode(epId)
  if (!ep) return showToast(t('mobile_task_missing'))
  const draft = sessionDraft ?? getDraftText(ep)
  const editable = ep.status === 'pending' && !ep.replyStatusKey && can('send')
  const request = replyRequest(ep)
  const target = request?.recipient
  openSheetHtml(text(ep.title), `
    <div class="m-wrap">
      ${ep.systemOfRecord ? `<span class="m-badge mint">${text(ep.systemOfRecord)}</span>` : ''}
      ${ep.person ? `<span class="m-badge gray">${text(ep.person)}</span>` : ''}
      ${ep.status === 'pending' && availableAssistants().length ? `<button type="button" class="m-btn verm" data-m-dispatch="${esc(ep.id)}">${esc(t('session_assistant'))}</button>` : ''}
    </div>
    ${ep.summary ? `<div class="muted">${text(ep.summary)}</div>` : ''}
    ${ep.replyStatusKey ? `<strong>${esc(t(ep.replyStatusKey))}</strong>` : ''}
    ${draft || editable ? `<strong>${esc(t('conv_draft'))}</strong>` : ''}
    ${editable ? `
      <textarea id="m-ep-draft-ta" class="m-field" rows="4" aria-label="${esc(t('conv_draft'))}">${esc(draft)}</textarea>
      ${target ? `<div class="muted">${text(ep.targetLabel || target)}</div>` : ''}
      <div class="m-wrap">
        <button type="button" id="m-ep-save-draft" class="m-btn soft">${esc(t('mobile_save_draft'))}</button>
        ${target ? `<button type="button" id="m-ep-approve-now" class="m-btn ink" ${mui.data.meta.frozen ? 'disabled' : ''}>${esc(t('btn_confirm_send_short'))}</button>` : ''}
      </div>
    ` : draft ? `<div class="m-draft-preview m-pre">${esc(draft)}</div>` : ''}
    ${ep.wiki?.length ? `
      <strong>${esc(t('drawer_context_title'))}</strong>
      ${ep.wiki.map(w => `<div class="m-card m-pre">${text(w.text)}</div>`).join('')}
    ` : ''}
  `, sh => {
    bindTaskActions(sh)
    if (!editable) return
    const input = $('m-ep-draft-ta')
    const save = $('m-ep-save-draft')
    save.onclick = () => run(async () => {
      const current = episode(ep.id)
      if (!can('send') || current?.status !== 'pending' || current.primaryId !== ep.primaryId) return showToast(t('mobile_task_missing'))
      const value = input.value
      await apiPost('/desk/draft', { episodeId: ep.id, draftVersion: ep.draftVersion, text: value })
      await refresh()
      if (!save.isConnected) return
      if (episode(ep.id)?.customDraft !== value) return showToast(t('profile_storage_error'))
      closeSheet()
      showToast(t('mobile_draft_saved'))
    }, save)
    $('m-ep-approve-now')?.addEventListener('click', () => {
      const current = episode(ep.id)
      if (mui.data.meta.frozen || !sameReply(request, current) || !input.value.trim()) {
        return showToast(t('conv_blocked'))
      }
      approveEpisodeWithUndo(current, input)
    })
  })
}

function sessionMessages(s, messages) {
  if (!messages.length) return `<div class="muted">${esc(t('session_empty'))}</div>`
  return messages.map(m => {
    const mine = m.mine ?? m.me ?? m.own
    const sender = mine ? t('conv_you') : localized(m.sender || m.name || m.author) || sessionName(s)
    const time = localized(m.time ?? m.displayTime) || fmtTime(m.sentAt || m.createdAt)
    return `
      <div class="m-chat-item ${mine ? 'own' : ''}">
        <div class="m-bubble ${mine ? 'own' : 'agent'}">
          <small class="muted">${esc([sender, time].filter(Boolean).join(' · '))}</small>
          <div class="m-pre">${text(m.text ?? m.kind)}</div>
          ${m.parts?.length ? `<small class="muted" data-parts>${esc(m.parts.filter(kind => ['image', 'file', 'card', 'quote'].includes(kind)).map(kind => t('conv_part_' + kind)).join(' · '))}</small>` : ''}
        </div>
      </div>`
  }).join('')
}

/** The phone's chief composer sends text only, so the app is named in the question the owner completes. */
function modifyWithChief(focus) {
  closeSheet()
  showTab('chief')
  const input = $('m-omni-input')
  if (!input) return
  input.value = t('appsurf_modify_question', { title: focus.title, id: focus.targetId }) + (focus.stateSummary ?? '')
  input.focus()
}

function openWorkspaceSession(id) {
  const s = workspaceSessions().find(row => row.id === id)
  if (!s) return showToast(t('session_missing'))
  if (s.kind === 'superagent') { closeSheet(); return showTab('chief') }
  if (hasAppSurface(s)) {
    return openSheetHtml(esc(sessionName(s)), '', sh => {
      sessionApp = mountSessionSurface(sh.querySelector('.m-sheet-body'), s, {
        ui: mui, core: deskApi.core, apiGet, apiPost, esc, refresh, modifyWithChief, mobile: true,
      })
    })
  }
  const task = s.episodeId ? episode(s.episodeId) : mui.data.episodes.find(e => e.roomId === id && e.status === 'pending')
  const draft = task?.customDraft ?? (getDraftText(s) || (task && getDraftText(task)))
  const messages = s.messages ?? []
  const loadChat = !messages.length && ['person', 'group', 'github', 'connection'].includes(s.kind)
  const related = (s.related ?? []).flatMap(link => {
    const row = workspaceSessions().find(item => item.id === link.id)
    return row ? [`<button type="button" data-m-session="${esc(row.id)}" class="m-btn soft">${text(link.title || sessionName(row))}</button>`] : []
  })
  openSheetHtml(esc(sessionName(s)), `
    ${sessionSource(s) ? `<small class="muted">${esc(sessionSource(s))}</small>` : ''}
    ${task ? `<button type="button" class="m-fold-row" id="m-session-task">
      <strong class="truncate">${text(task.title)}</strong><span class="m-badge verm">${esc(t('conv_task'))}</span>
    </button>` : ''}
    ${draft ? `<article class="m-card focus">
      <strong>${esc(t('conv_draft'))}</strong>
      ${s.draft?.title && !task ? `<div>${text(s.draft.title)}</div>` : ''}
      <div class="m-draft-preview m-pre">${text(draft)}</div>
    </article>` : ''}
    <div id="m-session-messages">${loadChat ? esc(t('mobile_loading')) : sessionMessages(s, messages)}</div>
    ${related.length ? `<div class="m-wrap"><strong>${esc(t('conv_related'))}</strong>
      ${related.join('')}
    </div>` : ''}
  `, sh => {
    bindSessionLinks(sh)
    $('m-session-task')?.addEventListener('click', () => openEpisodeSheet(task.id, draft))
    if (!loadChat) return
    const list = $('m-session-messages')
    void run(async () => {
      try {
        const detail = await apiGet(`/core/sessions/${encodeURIComponent(id)}`)
        if (list.isConnected) list.innerHTML = sessionMessages(s, detailView(detail).messages)
      } catch (error) {
        if (list.isConnected) list.textContent = denialText(error)
        if (error.status === 401) throw error
      }
    })
  })
}

function openSessionSheet(sessId) {
  const session = () => runtimeSessions().find(s => s.id === sessId)
  const s = session()
  if (!s) return showToast(t('session_missing'))
  const perm = pendingApproval(s)
  const last = s.turns?.at(-1)
  const live = row => row && can('harness') && ['idle', 'working', 'blocked'].includes(row.status)
  openSheetHtml(text(s.title), `
    ${perm ? permissionCard(perm) : ''}
    ${last ? `
      <div class="m-card">
        <div class="muted m-pre">${esc(last.prompt)}</div>
        <div class="m-pre">${esc(last.response || t('mobile_no_reply'))}</div>
      </div>
    ` : ''}
    ${live(s) && !perm ? `
      <div class="m-omni-box">
        <input id="m-sh-steer" type="text" maxlength="8000" placeholder="${esc(t('mobile_steer'))}" />
        <button type="button" id="m-sh-steer-send" class="m-send-btn" aria-label="${esc(t('session_send'))}">↑</button>
      </div>
      ${s.status !== 'working' ? `<button type="button" id="m-sh-resume" class="m-btn soft">${esc(t('auto_resume'))}</button>` : ''}
    ` : ''}
    ${live(s) ? `<button type="button" id="m-sh-stop" class="m-btn soft">${esc(t('mobile_stop'))}</button>` : ''}
  `, sh => {
    bindPermissions(sh)
    const act = (button, action, body = {}) => run(async () => {
      const current = session()
      if (!live(current) || action !== 'stop' && pendingApproval(current)) return showToast(t('session_missing'))
      await apiPost(`/desk/sessions/${encodeURIComponent(sessId)}/${action}`, body)
      if (button.isConnected) closeSheet()
      await refresh()
    }, button)
    $('m-sh-resume')?.addEventListener('click', e => act(e.currentTarget, 'resume'))
    $('m-sh-stop')?.addEventListener('click', e => act(e.currentTarget, 'stop'))
    $('m-sh-steer-send')?.addEventListener('click', e => {
      const prompt = $('m-sh-steer').value.trim()
      if (prompt) return act(e.currentTarget, 'turns', { prompt })
    })
    $('m-sh-steer')?.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) $('m-sh-steer-send').click()
    })
  })
}

function openAssistantProfileSheet() {
  const assets = [['supamec', 'profile_supamec'], ['hermes', 'profile_badge']]
  const p = mui.data.me?.profile ?? {}
  openSheetHtml(esc(t('profile_people')), `
    <div class="m-row">${ownerAvatarHtml(38)}<span class="muted">${esc(t('profile_local'))}</span></div>
    <label>${esc(t('profile_name'))}
      <input id="m-owner-name" class="m-field" type="text" maxlength="24" value="${esc(ownerName())}" />
    </label>
    <label>${esc(t('profile_assistant_name'))}
      <input id="m-prof-name" class="m-field" type="text" maxlength="28" value="${esc(assistantName())}" />
    </label>
    <strong>${esc(t('profile_assets'))}</strong>
    <div class="m-row">
      ${assets.map(([id, label]) => `
        <button type="button" data-m-asset="${id}" class="m-asset m-card" aria-pressed="${p.assistantAvatarKind !== 'data' && p.assistantAvatarAsset === id}">
          <img src="/assets/${id}.png" alt="" class="m-av" width="40" height="40" />
          <span>${esc(t(label))}</span>
        </button>`).join('')}
    </div>
    <button type="button" id="m-prof-save" class="m-btn ink">${esc(t('profile_save'))}</button>
  `, sh => {
    const changes = {}
    const buttons = sh.querySelectorAll('[data-m-asset]')
    buttons.forEach(b => {
      b.onclick = () => {
        changes.assistantAvatarKind = 'asset'
        changes.assistantAvatarAsset = b.dataset.mAsset
        buttons.forEach(button => button.setAttribute('aria-pressed', String(b === button)))
      }
    })
    const save = $('m-prof-save')
    save.onclick = () => run(async () => {
      const name = $('m-owner-name').value.trim()
      const assistant = $('m-prof-name').value.trim()
      if (!assistant || !name) return showToast(t('conv_empty_text'))
      if (name !== ownerName()) {
        changes.name = name
        if (p.avatarText === p.name) changes.avatarText = [...name][0]
      }
      if (assistant !== assistantName()) changes.assistantName = assistant
      if (!Object.keys(changes).length) return closeSheet()
      await apiPost('/desk/me/identity', changes)
      await refresh()
      if (!save.isConnected) return
      if (Object.entries(changes).some(([key, value]) => mui.data.me.profile[key] !== value)) return showToast(t('profile_storage_error'))
      closeSheet()
      showToast(t('profile_saved'))
    }, save)
  })
}

function renderAll() {
  renderStudioBar()
  if (!mui.data) return
  renderTopChrome()
  if (mui.tab === 'chief') renderChiefTab()
  else if (mui.tab === 'desk') renderDeskTab()
  else if (mui.tab === 'runtime') renderRuntimeTab()
  else renderBrainTab()
}

let stopWatching
let revoked = false

function unpaired() {
  revoked = true
  forgetDeviceToken()
  stopWatching?.()
  clearInterval(mui.pollTimer)
  clearUndo(false)
  closeSheet()
  mui.data = null
  $('m-drawer-backdrop').classList.add('hidden')
  $('m-frozen-banner').classList.add('hidden')
  $('m-tabbar').classList.add('hidden')
  $('m-omnibar-dock').classList.add('hidden')
  for (const id of ['m-top-nav', 'm-hud-strip', 'm-drawer', 'm-omnibar-dock']) $(id).innerHTML = ''
  $('m-viewport').innerHTML = `<div class="m-card">${esc(t('mobile_pair'))}</div>`
}

let lastRefresh = 0
let lastApplied = 0
async function refresh() {
  if (revoked) return
  const request = ++lastRefresh
  try {
    // Bootstrap tolerates failed reads. Check pairing before its parallel requests hit the sign-in limit.
    if (remote && !deskApi.connection.token) return unpaired()
    if (remote) await apiGet('/core/health')
    const next = await apiGet('/desk/bootstrap')
    if (revoked || request < lastApplied) return
    lastApplied = request
    if (mui.data && mui.data.workspace.chief.scope !== next.workspace.chief.scope) {
      clearUndo(false)
      closeSheet()
      $('m-omnibar-dock').innerHTML = ''
      $('m-drawer').innerHTML = ''
      $('m-drawer-backdrop').classList.add('hidden')
    }
    mui.data = next
    if (mui.undoTimer && !mui.undoAction.isCurrent()) {
      clearUndo(false)
      showToast(t('desk_action_changed'))
    }
    if (sessionApp && !sessionApp.current()) closeSheet()
    const hasRunning = mui.data.episodes.some(e => e.job?.status === 'running') ||
      runtimeSessions().some(s => s.status === 'working')
    if (hasRunning && !mui.pollTimer) {
      mui.pollTimer = setInterval(() => {
        const tag = document.activeElement?.tagName
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') void refresh()
      }, 3000)
    } else if (!hasRunning && mui.pollTimer) {
      clearInterval(mui.pollTimer)
      mui.pollTimer = null
    }
    renderAll()
  } catch (err) {
    if (request !== lastRefresh || revoked) return
    if (err?.status === 401 && remote) return unpaired()
    if (!mui.data) $('m-viewport').textContent = t('chief_history_failed')
    showToast(denialText(err))
  }
}

$('m-toggle-frame').onclick = () => {
  mui.bare = !mui.bare
  renderStudioBar()
}
$('m-studio-lang').onclick = toggleLanguage
$('m-dynamic-island').onclick = () => showTab('runtime')
$('m-btn-unfreeze').onclick = e => run(() => setFrozen(false), e.currentTarget)
$('m-undo-btn').onclick = () => clearUndo(true)
document.addEventListener('visibilitychange', () => {
  if (document.hidden && mui.undoAction) clearUndo(false)
})

onLanguageChange(() => {
  renderAll()
  void refresh()
})

document.querySelectorAll('[data-mtab]').forEach(btn => {
  btn.onclick = () => showTab(btn.dataset.mtab)
})

renderStudioBar()
$('m-viewport').textContent = t('tree_loading')
await refresh()
if (!revoked) {
  stopWatching = deskApi.watch(() => void refresh(), live => {
    mui.sseLive = live
    renderTopChrome()
  })
}
