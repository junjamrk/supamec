/* Super Agent "我" Dual-Mode Sidebar + 5 Asset Workspaces + Native SupaMec 0.4.0 Settings (with Vault)
 * Converged model: Meta Muse (Spaces/Library/Connectors 3-tier/Identity+Soul+Memory.md)
 *                + xAI Grok Bot (Pages/Files/Routines/Skills/Apps/Vault)
 *                + supamec Core (7-day Dry-run, real Core KnowledgeVersion & Rules, WAL & allow_once)
 */

import { cliIconHtml } from './runtime-ui.js'
import { compileThemeVars, isThemeDark, isThemeHighContrast } from './theme-engine.js'
import { t, tx, isEn, setLanguageMode, getLanguageMode } from './i18n.js'

const PREFS_KEY = 'supamec.desk.prefs.v1'

const DEFAULT_PREFS = {
  showMenuBar: true,
  sound: true,
  notifications: false,
  loginItem: false,
  downloadDir: '~/Downloads',
  language: 'system',
  fontSize: 15.5,
  reduceMotion: false,
  expandLongMessages: false,
  dockCollapsed: false,
  strictHideOnResign: false,
  maskOnSleep: true,
  updateSource: 'local',
}

function readStoredPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    return { ...DEFAULT_PREFS, ...(raw && typeof raw === 'object' ? raw : {}) }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

function saveStoredPrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch { /* ignore storage quota */ }
}

function fmtRel(ms) {
  if (!ms) return '刚刚'
  const diff = Math.max(0, Date.now() - ms)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs} 小时前`
  return `${Math.floor(hrs / 24)} 天前`
}

function toggleSwitchHtml(attr, checked, label) {
  return `
    <button type="button" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${label}" class="pc-switch ${checked ? 'on' : ''}" ${attr}>
      <span class="pc-switch-knob"></span>
    </button>
  `
}

const NAV_ICONS = {
  pages: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>',
  routines: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/><path d="M12 7v5l3 2"/></svg>',
  skills: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>',
  connectors: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
  memory: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/><path d="M8 7h6"/><path d="M8 11h8"/></svg>',
}

const OWNER_SWATCHES = [
  { hex: '#0f766e', name: '雷达青绿' },
  { hex: '#e04f33', name: '达喀尔朱砂' },
  { hex: '#18181b', name: '炭墨黑' },
  { hex: '#c86442', name: '赤陶暖红' },
  { hex: '#264673', name: '大西洋蓝' },
  { hex: '#eaa825', name: '萨瓦纳赭金' },
]

const OWNER_PRESETS = [
  { id: 'aurora', name: '达喀尔朱砂' },
  { id: 'mint', name: '晨雾薄荷' },
  { id: 'dusk', name: '暮霞赤陶' },
  { id: 'slate', name: '大西洋蓝' },
]

const ASSISTANT_ASSETS = [
  { id: 'supamec', name: 'SupaMec' },
  { id: 'hermes', name: 'SupaMec 徽章' },
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude' },
  { id: 'manus', name: 'Manus' },
  { id: 'chatgpt', name: 'Spark' },
]

export function renderOwnerAvatarHtml(profile, size, esc, extraClass = '') {
  const p = profile || {}
  const rawLabel = p.avatarText || p.name || '我'
  const label = (isEn() && rawLabel === '我') ? 'Me' : rawLabel
  const text = [...String(label)].slice(0, 2).join('') || t('me_short')
  const fontPx = text.length > 1 ? Math.max(10, Math.round(size * 0.34)) : Math.max(11, Math.round(size * 0.42))
  if (p.avatarKind === 'data' && p.avatarDataUrl) {
    return `<img src="${esc(p.avatarDataUrl)}" alt="${esc(p.name || '我')}" class="avatar-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  if (p.avatarKind === 'preset') {
    const pre = ['aurora', 'mint', 'dusk', 'slate'].includes(p.avatarPreset) ? p.avatarPreset : 'aurora'
    return `<span class="avatar-mono avatar-preset-${pre} ${extraClass}" style="width:${size}px;height:${size}px;font-size:${fontPx}px;">${esc(text)}</span>`
  }
  const color = /^#[0-9a-fA-F]{6}$/.test(p.avatarColor || '') ? p.avatarColor : '#17634e'
  return `<span class="avatar-mono ${extraClass}" style="width:${size}px;height:${size}px;background:${esc(color)};font-size:${fontPx}px;">${esc(text)}</span>`
}

export function renderAssistantAvatarHtml(profile, size, esc, extraClass = '') {
  const p = profile || {}
  const alt = p.assistantName || 'Mec'
  if (p.assistantAvatarKind === 'data' && p.assistantAvatarDataUrl) {
    return `<img src="${esc(p.assistantAvatarDataUrl)}" alt="${esc(alt)}" class="avatar-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  const asset = ['supamec', 'hermes', 'codex', 'claude', 'manus', 'chatgpt'].includes(p.assistantAvatarAsset) ? p.assistantAvatarAsset : 'supamec'
  return `<img src="/assets/${esc(asset)}.png" alt="${esc(alt)}" class="avatar-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
}

async function cropImageFileToDataUrl(file, size = 160) {
  if (!file || !file.type.startsWith('image/')) {
    throw new Error('请选择 PNG、JPEG 或 WebP 格式的图片')
  }
  if (file.size > 12 * 1024 * 1024) {
    throw new Error('原图不能超过 12 MB')
  }
  const rawUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
  const img = await new Promise((resolve, reject) => {
    const el = new Image()
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error('无法解析该图片格式'))
    el.src = rawUrl
  })
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx2d = canvas.getContext('2d')
  if (!ctx2d) throw new Error('浏览器不支持画布裁切')
  const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height)
  const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2))
  const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2))
  ctx2d.imageSmoothingEnabled = true
  ctx2d.imageSmoothingQuality = 'high'
  ctx2d.fillStyle = '#ffffff'
  ctx2d.fillRect(0, 0, size, size)
  ctx2d.drawImage(img, sx, sy, side, side, 0, 0, size, size)
  let out = canvas.toDataURL('image/jpeg', 0.88)
  if (out.length > 130_000) out = canvas.toDataURL('image/jpeg', 0.72)
  if (out.length > 138_000) throw new Error('裁切后的图片仍偏大，请换一张图片')
  return out
}

export function createMeController(ctx) {
  const {
    $, ui, esc, uuid, fmtTime, apiPost, refresh, renderAll,
    stopBtnHtml, privacyBtnHtml, showUndo, openPaper, bindStageChrome, rtCtrl,
    themeEngine, openThemeQuickPick,
  } = ctx

  const mui = {
    section: 'pages', // 'pages' | 'routines' | 'skills' | 'connectors' | 'memory'
    lastNormalRoute: 'desk',
    wasInMe: false,
    selectedPageId: null, // null -> gallery, id -> full-bleed living page
    refreshingPageId: null,
    creatingPage: false,
    addingFile: false,
    fileFilter: 'all', // 'all' | 'artifacts' | 'files'
    fileSearch: '',
    previewFileId: null,
    creatingRoutine: false,
    runningRoutineId: null,
    openDryRunIds: new Set(),
    openLogsIds: new Set(),
    skillSub: 'all', // 'all' | 'skills' | 'agents'
    editingSkillId: null,
    creatingSkill: false,
    shakeConnId: null,
    memMode: 'summary', // 'summary' | 'markdown'
    mdFile: 'Memory.md', // 'Memory.md' | 'Soul.md' | 'Identity.md'
    mdDraft: null,
    editingSentId: null,
    flashSentId: null,
    organizingMem: false,
    settingsTab: 'general', // 'general' | 'appearance' | 'vault' | 'privacy' | 'about'
    themeJsonOpen: false,
    themeTokensOpen: false,
    themeImportError: '',
    addingVault: false,
    profileTab: 'me', // 'me' | 'assistant'
    profileDraft: null,
    profileError: '',
    profileSaving: false,
    prefs: readStoredPrefs(),
    toastTimer: null,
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
    clearTimeout(mui.toastTimer)
    mui.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  function getMe() {
    return ui.data?.me || {
      profile: { name: '我', title: '我的 Super Agent', pauseMemory: false, lastOrganizedAt: Date.now() },
      pages: [],
      files: [],
      routines: [],
      skills: [],
      connectors: [],
      memorySentences: [],
      filesMd: { 'Identity.md': '', 'Soul.md': '', 'Memory.md': '' },
      vault: [],
      lineCount: 0,
    }
  }

  function collectCliArtifacts() {
    const sessions = ui.data?.runtime?.sessions || []
    const runtimes = ui.data?.runtime?.runtimes || []
    const out = []
    for (const s of sessions) {
      const rt = runtimes.find((r) => r.id === s.runtimeId)
      for (const t of s.turns || []) {
        for (const a of t.artifacts || []) {
          out.push({
            ...a,
            sessionId: s.id,
            sessionTitle: s.title,
            runtimeId: s.runtimeId,
            preset: rt?.preset || 'custom',
            hostId: rt?.hostId || 'local',
            turnSeq: t.seq,
          })
        }
      }
    }
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  }

  function applyPrefs(syncDock = true) {
    const p = mui.prefs
    document.documentElement.style.setProperty('--pc-msg-size', `${Number(p.fontSize) || 15.5}px`)
    document.body.classList.toggle('reduce-motion', Boolean(p.reduceMotion))
    document.body.classList.toggle('expand-long-msg', Boolean(p.expandLongMessages))
    const mb = $('btn-menubar-sim')
    if (mb) mb.classList.toggle('hidden', !p.showMenuBar)
    if (p.reduceMotion && rtCtrl?.stopSpriteAnim) rtCtrl.stopSpriteAnim()
    if (syncDock && rtCtrl?.setDockCollapsed) rtCtrl.setDockCollapsed(Boolean(p.dockCollapsed))
    if (rtCtrl?.setStrictHide) rtCtrl.setStrictHide(Boolean(p.strictHideOnResign))
  }

  function updatePref(patch, toastMsg = '') {
    mui.prefs = { ...mui.prefs, ...patch }
    saveStoredPrefs(mui.prefs)
    applyPrefs(true)
    if (!$('modal-settings')?.classList.contains('hidden')) renderSettingsModal()
    if (toastMsg) showMicroToast(toastMsg)
  }

  function syncDockCollapsedFromRail(collapsed) {
    if (mui.prefs.dockCollapsed !== Boolean(collapsed)) {
      mui.prefs.dockCollapsed = Boolean(collapsed)
      saveStoredPrefs(mui.prefs)
      if (!$('modal-settings')?.classList.contains('hidden')) renderSettingsModal()
    }
  }

  function isMeRoute() {
    return ui.route === 'me'
  }

  function openMeStage(section = null, pageId = null) {
    if (ui.route !== 'me') {
      mui.lastNormalRoute = ui.route || 'chief'
    }
    if (section) mui.section = section
    mui.selectedPageId = pageId
    mui.mdDraft = null
    ui.route = 'me'
    ui.identity = 'me'
    renderAll()
  }

  function toggleMeStage() {
    if (ui.route === 'me') {
      exitMeStage()
    } else {
      openMeStage()
    }
  }

  function exitMeStage(target = null) {
    ui.route = target || mui.lastNormalRoute || 'chief'
    if (ui.route === 'me') ui.route = 'chief'
    renderAll()
  }

  function syncDockMe() {
    const active = isMeRoute()
    const prof = getMe().profile
    const btn = $('btn-dock-me')
    if (btn) {
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-current', active ? 'page' : 'false')
      btn.title = `${prof.name || '我'} · Super Agent 空间 (⌘0 · 右键换头像)`
    }
    const slot = $('dock-me-avatar-slot')
    if (slot) {
      slot.innerHTML = renderOwnerAvatarHtml(prof, 36, esc)
    }
    const paName = prof.assistantName || 'Personal Agent'
    const cta = $('palette-cta-label')
    if (cta) cta.textContent = `问 ${paName}`
    const palAv = $('palette-pa-avatar')
    if (palAv) palAv.innerHTML = renderAssistantAvatarHtml(prof, 24, esc)
    const palInp = $('palette-input')
    if (palInp) palInp.placeholder = `问 ${paName}（回车发送，如「把聊天时限改为 72 小时」）`
    const setBtn = $('btn-app-settings')
    if (setBtn) {
      setBtn.classList.toggle('active', !$('modal-settings')?.classList.contains('hidden'))
    }
    // Dual-mode 272px sidebar smooth cross-fade when entering/leaving "我"
    const normalEl = $('sidebar-normal')
    const meEl = $('sidebar-me')
    if (normalEl && meEl) {
      const transitioned = mui.wasInMe !== active
      mui.wasInMe = active
      if (active) {
        normalEl.classList.add('hidden')
        meEl.classList.remove('hidden')
        if (transitioned) {
          meEl.classList.remove('sa-mode-enter')
          void meEl.offsetWidth
          meEl.classList.add('sa-mode-enter')
        }
        renderMeSidebar()
      } else {
        meEl.classList.add('hidden')
        normalEl.classList.remove('hidden')
        if (transitioned) {
          normalEl.classList.remove('sa-mode-enter')
          void normalEl.offsetWidth
          normalEl.classList.add('sa-mode-enter')
        }
      }
    }
  }

  /* ==================== DUAL-MODE 272px "我" ASSET SIDEBAR ==================== */
  function renderMeSidebar() {
    const box = $('sidebar-me')
    if (!box) return
    const me = getMe()
    const cliArts = collectCliArtifacts()
    const specs = ui.data?.runtime?.specs || []
    const coreKw = ui.data?.knowledge || []
    const activeRoutines = me.routines.filter((r) => r.enabled).length
    const activeConns = me.connectors.filter((c) => c.level !== 'off').length
    const pinnedPages = me.pages.filter((p) => p.pinned)

    const nav = isEn() ? [
      { id: 'pages', label: 'Boards & Docs', sub: 'Live Boards · Files', count: me.pages.length + me.files.length + cliArts.length },
      { id: 'routines', label: 'Automations', sub: 'Schedules · Rules', count: activeRoutines },
      { id: 'skills', label: 'Skills & Templates', sub: 'SKILL.md · Agents', count: me.skills.length + specs.length },
      { id: 'connectors', label: 'Connected Apps', sub: '3-tier permissions', count: activeConns },
      { id: 'memory', label: 'Memory & Prefs', sub: 'Profile · Memory.md', count: me.memorySentences.length + coreKw.length },
    ] : [
      { id: 'pages', label: '常用看板与文档', sub: '实时看板 · 共享资料', count: me.pages.length + me.files.length + cliArts.length },
      { id: 'routines', label: '自动任务', sub: '定时任务 · 忽略规则', count: activeRoutines },
      { id: 'skills', label: '技能与助手模板', sub: 'SKILL.md · 角色预设', count: me.skills.length + specs.length },
      { id: 'connectors', label: '外部应用连接', sub: '三档权限管理', count: activeConns },
      { id: 'memory', label: '偏好与记忆', sub: '个人习惯 · Memory.md', count: me.memorySentences.length + coreKw.length },
    ]

    box.innerHTML = `
      <div class="sa-side-top">
        <button id="sa-back-btn" class="sa-back-pill" title="⌘0">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
          <span>${esc(t('m_dir_back_daily'))}</span>
        </button>
        <span class="sa-status-pill">
          <span class="dot-green ${ui.sseLive ? 'sa-pulse-dot' : ''}"></span>
          <span>${activeRoutines} ${esc(isEn() ? 'active' : '项启用')}</span>
        </span>
      </div>

      <button id="sa-edit-profile-btn" type="button" class="sa-owner-card clickable">
        <span class="sa-owner-av-wrap">
          ${renderOwnerAvatarHtml(me.profile, 36, esc, 'sa-owner-av-ring')}
          <span class="sa-owner-cam" aria-hidden="true">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
          </span>
        </span>
        <div style="min-width:0;flex:1;text-align:left">
          <div class="sa-owner-title truncate">${esc(tx(me.profile.title))}</div>
          <div class="sa-owner-sub truncate">${esc(tx(me.profile.name))} · ${esc(isEn() ? 'Edit profile & avatar' : '更换头像与资料')}</div>
        </div>
        <span class="sa-owner-chev" aria-hidden="true">›</span>
      </button>

      <div class="sa-side-scroll">
        <div class="side-section-label" style="padding-top:4px">资产与控制面</div>
        <div class="sa-nav-list">
          ${nav.map((n) => {
            const active = mui.section === n.id && !(n.id === 'pages' && mui.selectedPageId && pinnedPages.some((p) => p.id === mui.selectedPageId))
            return `
              <button data-sa-nav="${n.id}" class="sa-nav-row ${active ? 'active' : ''}">
                ${active ? '<span class="side-bar"></span>' : ''}
                <span class="sa-nav-ico">${NAV_ICONS[n.id]}</span>
                <div class="side-body">
                  <div class="sa-nav-label">${esc(n.label)}</div>
                  <div class="sa-nav-sub">${esc(n.sub)}</div>
                </div>
                <span class="sa-nav-cnt">${n.count}</span>
              </button>
            `
          }).join('')}
        </div>

        <div class="between side-section-label" style="margin-top:6px">
          <span>已钉选活页面</span>
          <button id="sa-quick-new-page" class="side-inline-link">+ 新建</button>
        </div>
        ${pinnedPages.length ? `
          <div class="sa-pin-list">
            ${pinnedPages.map((pg) => {
              const active = mui.section === 'pages' && mui.selectedPageId === pg.id
              return `
                <button data-sa-pin="${esc(pg.id)}" class="sa-pin-row ${active ? 'active' : ''}">
                  ${active ? '<span class="side-bar"></span>' : ''}
                  <span class="sa-pin-dot kind-${pg.kind}"></span>
                  <div class="side-body">
                    <div class="sa-pin-title truncate">${esc(pg.title)}</div>
                    <div class="sa-pin-sub truncate">${fmtRel(pg.updatedAt)}刷新</div>
                  </div>
                </button>
              `
            }).join('')}
          </div>
        ` : '<div class="sa-pin-empty">在「活页面」点图钉即可常驻此处</div>'}
      </div>

      <div class="sa-side-foot">
        <button id="sa-open-vault" class="sa-foot-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          <span>Vault 凭证保险箱</span>
          <span class="sa-nav-cnt ml-auto">${me.vault.length}</span>
        </button>
        <button id="sa-open-settings" class="sa-foot-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M4.93 4.93l2.12 2.12m9.9 9.9 2.12 2.12M2 12h3m14 0h3M4.93 19.07l2.12-2.12m9.9-9.9 2.12-2.12"/></svg>
          <span>软件设置与审计</span>
          <kbd class="ml-auto" style="font-size:10.5px">⌘,</kbd>
        </button>
      </div>
    `

    $('sa-back-btn').onclick = () => exitMeStage()
    $('sa-edit-profile-btn').onclick = () => openProfileModal('me')
    box.querySelectorAll('[data-sa-nav]').forEach((b) => {
      b.onclick = () => {
        mui.section = b.dataset.saNav
        mui.selectedPageId = null
        mui.mdDraft = null
        renderMeSidebar()
        renderMeStage(true)
      }
    })
    box.querySelectorAll('[data-sa-pin]').forEach((b) => {
      b.onclick = () => {
        mui.section = 'pages'
        mui.selectedPageId = b.dataset.saPin
        renderMeSidebar()
        renderMeStage(true)
      }
    })
    $('sa-quick-new-page').onclick = () => {
      mui.section = 'pages'
      mui.selectedPageId = null
      mui.creatingPage = true
      renderMeSidebar()
      renderMeStage(true)
      $('sa-page-prompt')?.focus()
    }
    $('sa-open-vault').onclick = () => openSettingsModal('vault')
    $('sa-open-settings').onclick = () => openSettingsModal('general')
  }

  /* ==================== MAIN FULL-BLEED SUPER AGENT STAGE ==================== */
  function renderMeStage(animate = false) {
    const me = getMe()
    if (mui.section === 'pages') {
      const selected = mui.selectedPageId ? me.pages.find((p) => p.id === mui.selectedPageId) : null
      if (selected) renderPageDetail(selected, animate)
      else renderPagesGallery(me, animate)
    } else if (mui.section === 'routines') {
      renderRoutinesStage(me, animate)
    } else if (mui.section === 'skills') {
      renderSkillsStage(me, animate)
    } else if (mui.section === 'connectors') {
      renderConnectorsStage(me, animate)
    } else {
      renderMemoryStage(me, animate)
    }
    bindStageChrome?.()
  }

  function wrapStageBody(html, animate) {
    const body = $('stage-body')
    body.innerHTML = `<div class="rt-stage-scroll"><div class="sa-inner ${animate ? 'sa-stage-enter' : ''}">${html}</div></div>`
    return body.querySelector('.sa-inner')
  }

  /* ---------- 1A. Pages & Files Gallery ---------- */
  function renderPagesGallery(me, animate) {
    const episodes = ui.data?.episodes || []
    const pendingCnt = episodes.filter((e) => e.status === 'pending').length
    const blockedSess = (ui.data?.runtime?.sessions || []).filter((s) => s.status === 'blocked').length
    const cliArts = collectCliArtifacts()
    const q = mui.fileSearch.trim().toLowerCase()

    const filteredArts = (mui.fileFilter === 'files' ? [] : cliArts).filter((a) =>
      !q || a.title.toLowerCase().includes(q) || a.summary.toLowerCase().includes(q) || a.runtimeId.toLowerCase().includes(q),
    )
    const filteredFiles = (mui.fileFilter === 'artifacts' ? [] : me.files).filter((f) =>
      !q || f.name.toLowerCase().includes(q) || f.folder.toLowerCase().includes(q) || f.preview.toLowerCase().includes(q),
    )

    $('stage-header').innerHTML = `
      <div>
        <div class="row" style="gap:8px">
          <h1 class="stage-title">活页面与文件</h1>
          <span class="badge badge-purple">${me.pages.length} 活页 · ${me.files.length + cliArts.length} 文件</span>
        </div>
        <div class="text-xs muted">Agent 持续更新的看板与报告，以及跨本机与 bj02 的共享产物库</div>
      </div>
      <div class="row-wrap">
        <button id="sa-btn-add-file" class="btn-pill">+ 存入资料</button>
        <button id="sa-btn-new-page" class="btn-ink">+ 新建活页面</button>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `
    $('sa-btn-new-page').onclick = () => {
      mui.creatingPage = !mui.creatingPage
      mui.addingFile = false
      renderMeStage()
      $('sa-page-prompt')?.focus()
    }
    $('sa-btn-add-file').onclick = () => {
      mui.addingFile = !mui.addingFile
      mui.creatingPage = false
      renderMeStage()
      $('sa-file-name')?.focus()
    }

    const pane = wrapStageBody(`
      ${mui.creatingPage ? `
        <form id="sa-new-page-form" class="sa-create-sheet sa-pop">
          <div class="between">
            <span class="text-xs bold" style="color:var(--pc-agent)">用一句话生成持续更新的活页面（Page / Space）</span>
            <button type="button" id="sa-page-cancel" class="btn-link muted">取消</button>
          </div>
          <div class="row-wrap" style="gap:8px">
            <input id="sa-page-title" class="sa-input" style="max-width:220px" placeholder="页面标题（可选）" />
            <input id="sa-page-prompt" class="sa-input" style="flex:1;min-width:240px" placeholder="例：持续追踪本周后端稳定性、待审 MR 与值班风险" />
            <button type="submit" class="btn-agent">生成并钉选</button>
          </div>
        </form>
      ` : ''}

      ${mui.addingFile ? `
        <form id="sa-new-file-form" class="sa-create-sheet sa-pop">
          <div class="between">
            <span class="text-xs bold">存入共享参考资料（所有 CLI 与 Session 可读）</span>
            <button type="button" id="sa-file-cancel" class="btn-link muted">取消</button>
          </div>
          <div class="row-wrap" style="gap:8px">
            <input id="sa-file-name" class="sa-input" style="max-width:220px" placeholder="文件名，如 oncall-sop.md" />
            <input id="sa-file-folder" class="sa-input" style="max-width:140px" placeholder="分组（默认：我的资料）" />
          </div>
          <textarea id="sa-file-body" rows="3" class="sa-textarea mono" placeholder="粘贴文档内容、口径说明或代码片段…"></textarea>
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="submit" class="btn-ink-sm">保存到共享区</button>
          </div>
        </form>
      ` : ''}

      <section class="stack-sm">
        <div class="between">
          <h2 class="sa-sec-title">活页面 · Pages</h2>
          <span class="text-xs muted">结论沉淀在固定页面里，不再埋没于聊天流</span>
        </div>
        <div class="sa-page-grid">
          ${me.pages.map((pg, idx) => {
            const refreshing = mui.refreshingPageId === pg.id
            return `
              <article data-open-page="${esc(pg.id)}" class="sa-page-card sa-stagger ${refreshing ? 'is-refreshing' : ''}" style="--i:${idx}">
                <div class="sa-page-accent kind-${pg.kind}"></div>
                <div class="between" style="align-items:flex-start;gap:8px">
                  <div style="min-width:0">
                    <div class="sa-page-title truncate">${esc(pg.title)}</div>
                    <div class="text-xs muted sa-page-sub">${esc(pg.subtitle)}</div>
                  </div>
                  <div class="row" style="gap:3px;flex-shrink:0">
                    <button data-pin-page="${esc(pg.id)}" class="sa-ico-btn ${pg.pinned ? 'pinned' : ''}" title="${pg.pinned ? '取消钉选' : '钉选到左侧栏'}" aria-label="钉选">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="${pg.pinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
                    </button>
                    <button data-ref-page="${esc(pg.id)}" class="sa-ico-btn" title="立即刷新此页" aria-label="刷新">↻</button>
                  </div>
                </div>
                <p class="sa-page-desc">${esc(pg.summary)}</p>
                ${pg.kind === 'tracker' ? `
                  <div class="sa-kpi-mini">
                    <span><strong>${pendingCnt}</strong> ${esc(isEn() ? 'To Do' : '待处理')}</span>
                    <span><strong>${blockedSess}</strong> 待审批</span>
                    <span class="mono" style="color:var(--pc-green)">+14 -2</span>
                  </div>
                ` : pg.kind === 'briefing' ? `
                  <div class="sa-kpi-mini">
                    <span><strong>${(ui.data?.editions || []).length}</strong> 期封刊</span>
                    <span>含全屏阅读器</span>
                  </div>
                ` : `
                  <div class="sa-kpi-mini">
                    <span>${esc(pg.sourceLabel)}</span>
                  </div>
                `}
                <div class="between sa-page-foot">
                  <span class="text-xs muted">${refreshing ? '正在同步最新状态…' : `${fmtRel(pg.updatedAt)}更新`}</span>
                  <span class="sa-open-hint">打开页面</span>
                </div>
              </article>
            `
          }).join('')}
        </div>
      </section>

      <section class="stack-sm">
        <div class="between" style="flex-wrap:wrap;gap:8px">
          <div class="row" style="gap:8px;flex-wrap:wrap">
            <h2 class="sa-sec-title">共享文件与 CLI 产物 · Files</h2>
            <div class="pill-switch compact">
              <button data-ff="all" class="${mui.fileFilter === 'all' ? 'active' : ''}">全部 (${cliArts.length + me.files.length})</button>
              <button data-ff="artifacts" class="${mui.fileFilter === 'artifacts' ? 'active' : ''}">CLI 产物 (${cliArts.length})</button>
              <button data-ff="files" class="${mui.fileFilter === 'files' ? 'active' : ''}">参考资料 (${me.files.length})</button>
            </div>
          </div>
          <input id="sa-file-search" class="inline-input" style="max-width:220px" value="${esc(mui.fileSearch)}" placeholder="搜索文件名、哈希或主机…" />
        </div>

        <div class="sa-file-list">
          ${filteredArts.map((a) => `
            <div class="sa-file-row">
              <span class="sa-file-badge art">${cliIconHtml(a.preset, a.runtimeId, 16)}</span>
              <div style="min-width:0;flex:1">
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <strong class="text-sm truncate">${esc(a.title)}</strong>
                  <span class="badge badge-purple">${esc(a.kind)}</span>
                  <span class="hash-pill mono">sha256:${esc((a.sha256 || '').slice(0, 8))}</span>
                </div>
                <div class="text-xs muted truncate" style="margin-top:2px">${esc(a.summary)} · ${esc(a.runtimeId)} Turn #${a.turnSeq}</div>
              </div>
              <button data-jump-sess="${esc(a.sessionId)}" class="btn-pill" style="padding:5px 11px;flex-shrink:0">查看 Session</button>
            </div>
          `).join('')}

          ${filteredFiles.map((f) => {
            const expanded = mui.previewFileId === f.id
            return `
              <div class="sa-file-row-wrap ${expanded ? 'expanded' : ''}">
                <div class="sa-file-row" data-toggle-file="${esc(f.id)}" style="cursor:pointer">
                  <span class="sa-file-badge doc">${f.kind === 'data' ? 'CSV' : 'MD'}</span>
                  <div style="min-width:0;flex:1">
                    <div class="row" style="gap:6px;flex-wrap:wrap">
                      <strong class="text-sm mono truncate">${esc(f.name)}</strong>
                      <span class="badge badge-neutral">${esc(f.folder)}</span>
                    </div>
                    <div class="text-xs muted" style="margin-top:2px">${esc(f.host)} · ${esc(f.sizeLabel)} · ${fmtRel(f.updatedAt)}</div>
                  </div>
                  <div class="row" style="gap:8px;flex-shrink:0">
                    <span class="btn-link">${expanded ? '收起' : '预览'}</span>
                    <button data-del-file="${esc(f.id)}" class="btn-link muted">删除</button>
                  </div>
                </div>
                ${expanded ? `<pre class="sa-file-preview mono">${esc(f.preview)}</pre>` : ''}
              </div>
            `
          }).join('')}

          ${!filteredArts.length && !filteredFiles.length ? '<div class="empty-box">没有匹配的文件或产物。</div>' : ''}
        </div>
      </section>
    `, animate)

    $('sa-page-cancel')?.addEventListener('click', () => { mui.creatingPage = false; renderMeStage() })
    $('sa-new-page-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const prompt = $('sa-page-prompt')?.value.trim()
      const title = $('sa-page-title')?.value.trim()
      if (!prompt) return
      const res = await apiPost('/desk/me/pages', { action: 'create', title, prompt })
      mui.creatingPage = false
      mui.selectedPageId = res.page?.id || null
      showMicroToast('已生成活页面并钉选到左侧栏')
      await refresh()
    })
    $('sa-file-cancel')?.addEventListener('click', () => { mui.addingFile = false; renderMeStage() })
    $('sa-new-file-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const name = $('sa-file-name')?.value.trim()
      const folder = $('sa-file-folder')?.value.trim()
      const preview = $('sa-file-body')?.value || ''
      if (!name) return
      await apiPost('/desk/me/files', { action: 'add', name, folder, preview })
      mui.addingFile = false
      showMicroToast(`已存入共享文件 ${name}`)
      await refresh()
    })
    pane.querySelectorAll('[data-pin-page]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation()
        await apiPost('/desk/me/pages', { action: 'pin', id: b.dataset.pinPage })
        await refresh()
      }
    })
    pane.querySelectorAll('[data-ref-page]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation()
        void triggerPageRefresh(b.dataset.refPage)
      }
    })
    pane.querySelectorAll('[data-open-page]').forEach((card) => {
      card.onclick = () => {
        mui.selectedPageId = card.dataset.openPage
        renderMeSidebar()
        renderMeStage(true)
      }
    })
    pane.querySelectorAll('[data-ff]').forEach((b) => {
      b.onclick = () => { mui.fileFilter = b.dataset.ff; renderMeStage() }
    })
    const searchEl = $('sa-file-search')
    if (searchEl) {
      searchEl.oninput = () => {
        const pos = searchEl.selectionStart
        mui.fileSearch = searchEl.value
        renderMeStage()
        const n = $('sa-file-search')
        if (n) { n.focus(); try { n.setSelectionRange(pos, pos) } catch { /* noop */ } }
      }
    }
    pane.querySelectorAll('[data-jump-sess]').forEach((b) => {
      b.onclick = () => rtCtrl.openSessionStage(b.dataset.jumpSess)
    })
    pane.querySelectorAll('[data-toggle-file]').forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest('[data-del-file]')) return
        const id = row.dataset.toggleFile
        mui.previewFileId = mui.previewFileId === id ? null : id
        renderMeStage()
      }
    })
    pane.querySelectorAll('[data-del-file]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation()
        await apiPost('/desk/me/files', { action: 'delete', id: b.dataset.delFile })
        showMicroToast('已移除共享文件')
        await refresh()
      }
    })
  }

  async function triggerPageRefresh(pageId) {
    mui.refreshingPageId = pageId
    renderMeStage()
    await new Promise((r) => setTimeout(r, mui.prefs.reduceMotion ? 120 : 520))
    await apiPost('/desk/me/pages', { action: 'refresh', id: pageId })
    mui.refreshingPageId = null
    showMicroToast('活页面已同步最新状态')
    await refresh()
  }

  /* ---------- 1B. Full-Bleed Live Page Canvas ---------- */
  function renderPageDetail(pg, animate) {
    const episodes = ui.data?.episodes || []
    const pendingEps = episodes.filter((e) => e.status === 'pending')
    const doneCnt = episodes.filter((e) => e.status === 'done').length
    const watchCnt = episodes.filter((e) => e.status === 'watching').length
    const sessions = ui.data?.runtime?.sessions || []
    const blockedSess = sessions.filter((s) => s.status === 'blocked')
    const latestEdition = (ui.data?.editions || [])[0]
    const refreshing = mui.refreshingPageId === pg.id

    $('stage-header').innerHTML = `
      <div class="row" style="gap:10px;min-width:0">
        <button id="pg-back" class="btn-pill" style="padding:5px 11px">← 全部活页</button>
        <div style="min-width:0">
          <div class="row" style="gap:7px">
            <h1 class="stage-title truncate">${esc(pg.title)}</h1>
            <span class="badge badge-green">活页面</span>
          </div>
          <div class="text-xs muted truncate">${esc(pg.autoRefresh)} · ${refreshing ? '同步中…' : `上次更新 ${fmtRel(pg.updatedAt)}`}</div>
        </div>
      </div>
      <div class="row-wrap">
        <button id="pg-pin" class="btn-pill">${pg.pinned ? '已钉选' : '钉选到侧栏'}</button>
        <button id="pg-refresh" class="btn-purple">${refreshing ? '同步中…' : '立即刷新'}</button>
        ${pg.kind === 'custom' ? '<button id="pg-del" class="btn-outline-danger">删除</button>' : ''}
        ${stopBtnHtml()}
      </div>
    `
    $('pg-back').onclick = () => { mui.selectedPageId = null; renderMeSidebar(); renderMeStage(true) }
    $('pg-pin').onclick = async () => { await apiPost('/desk/me/pages', { action: 'pin', id: pg.id }); await refresh() }
    $('pg-refresh').onclick = () => void triggerPageRefresh(pg.id)
    $('pg-del')?.addEventListener('click', async () => {
      await apiPost('/desk/me/pages', { action: 'delete', id: pg.id })
      mui.selectedPageId = null
      showMicroToast('已删除活页面')
      await refresh()
    })

    const pane = wrapStageBody(`
      <article class="sa-live-sheet ${refreshing ? 'is-refreshing' : ''}">
        <div class="between" style="flex-wrap:wrap;gap:8px">
          <span class="me-prov-pill">数据源 · ${esc(pg.sourceLabel)}</span>
          <span class="text-xs mono muted">${fmtTime(pg.updatedAt)}</span>
        </div>
        <p class="sa-sheet-lead">${esc(pg.summary)}</p>

        ${pg.kind === 'tracker' ? `
          <div class="sa-kpi-grid">
            <div class="sa-kpi-tile"><span class="muted text-xs">${esc(isEn() ? 'To Do' : '待处理')}</span><strong class="sa-kpi-num">${pendingEps.length}</strong></div>
            <div class="sa-kpi-tile"><span class="muted text-xs">CLI 待审批</span><strong class="sa-kpi-num" style="color:var(--pc-warn)">${blockedSess.length}</strong></div>
            <div class="sa-kpi-tile"><span class="muted text-xs">静默跟进</span><strong class="sa-kpi-num">${watchCnt}</strong></div>
            <div class="sa-kpi-tile"><span class="muted text-xs">今日已完结</span><strong class="sa-kpi-num" style="color:var(--pc-green)">${doneCnt}</strong></div>
          </div>

          <div class="stack-sm" style="gap:7px">
            <h3 class="sa-sheet-h3">${esc(isEn() ? 'Linked Open Tasks' : '关联待处理事项')}</h3>
            ${pendingEps.map((ep) => `
              <button data-pg-ep="${esc(ep.id)}" class="sa-live-item">
                <div style="min-width:0;text-align:left">
                  <div class="text-sm bold truncate">${esc(tx(ep.title))}</div>
                  <div class="text-xs muted truncate">${esc(tx(ep.tag))} · ${esc(tx(ep.person))}${ep.mergedCount > 1 ? ` · ${isEn() ? `${ep.mergedCount} grouped` : `已合并 ${ep.mergedCount} 条`}` : ''}</div>
                </div>
                <span class="btn-link" style="flex-shrink:0">${esc(isEn() ? 'Open in Tasks' : '去待办')}</span>
              </button>
            `).join('')}
          </div>

          ${blockedSess.length ? `
            <div class="stack-sm" style="gap:7px">
              <h3 class="sa-sheet-h3">待我审批的开发机 Session</h3>
              ${blockedSess.map((s) => `
                <button data-pg-sess="${esc(s.id)}" class="sa-live-item warn">
                  <div class="row" style="gap:8px;min-width:0">
                    <span class="led-dot amber"></span>
                    <div style="min-width:0;text-align:left">
                      <div class="text-sm bold truncate">${esc(s.title)}</div>
                      <div class="text-xs mono muted truncate">${esc(s.runtimeId)} · ${esc(s.worktree?.branch || s.cwd)}</div>
                    </div>
                  </div>
                  <span class="btn-link" style="color:var(--pc-warn);flex-shrink:0">立即审批</span>
                </button>
              `).join('')}
            </div>
          ` : ''}
        ` : ''}

        ${pg.kind === 'briefing' && latestEdition ? `
          <div class="sa-brief-banner">
            <div>
              <div class="text-xs muted">${esc(latestEdition.vol)}</div>
              <div class="bold" style="font-size:17px;margin-top:3px">${esc(latestEdition.headline)}</div>
              <div class="text-xs muted" style="margin-top:4px;line-height:1.5">${esc(latestEdition.lead)}</div>
            </div>
            <button id="pg-open-paper" class="btn-ink" style="flex-shrink:0">展开封刊阅读器</button>
          </div>
        ` : ''}

        ${pg.kind === 'report' ? `
          <div class="sa-brief-banner" style="background:var(--pc-pinned)">
            <div>
              <div class="text-xs mono" style="color:var(--pc-agent)">bj02:codex · wt/mr-17-retry</div>
              <div class="bold text-sm" style="margin-top:3px">go test ./pkg/retry/... -race 等待本人确认放行</div>
            </div>
            <button data-pg-sess="sess_mr17_bj02" class="btn-agent" style="flex-shrink:0">打开 Diff 与审批</button>
          </div>
        ` : ''}

        ${pg.sections.map((sec) => `
          <div class="stack-sm" style="gap:6px">
            <h3 class="sa-sheet-h3">${esc(sec.heading)}</h3>
            <ul class="sa-sheet-list">
              ${sec.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}
            </ul>
          </div>
        `).join('')}
      </article>
    `, animate)

    pane.querySelectorAll('[data-pg-ep]').forEach((b) => {
      b.onclick = () => {
        ui.selectedId = b.dataset.pgEp
        ui.deskSub = 'queue'
        exitMeStage('desk')
      }
    })
    pane.querySelectorAll('[data-pg-sess]').forEach((b) => {
      b.onclick = () => rtCtrl.openSessionStage(b.dataset.pgSess)
    })
    $('pg-open-paper')?.addEventListener('click', () => {
      if (openPaper && latestEdition) openPaper(latestEdition.id)
    })
  }

  /* ---------- 2. Routines (Scheduled / Event + 7-day Dry-run + Real Core Rules) ---------- */
  function renderRoutinesStage(me, animate) {
    const runtimes = ui.data?.runtime?.runtimes || []
    const rules = ui.data?.rules || []
    const enabledCnt = me.routines.filter((r) => r.enabled).length

    $('stage-header').innerHTML = `
      <div>
        <div class="row" style="gap:8px">
          <h1 class="stage-title">自动化 · Routines</h1>
          <span class="badge badge-green">${enabledCnt} 项启用</span>
        </div>
        <div class="text-xs muted">定时或事件触发，在独立子线程运行，支持 7 天历史预演（补齐无干跑风险）</div>
      </div>
      <div class="row-wrap">
        <button id="sa-new-rt-btn" class="btn-ink">+ 新建自动化</button>
        ${stopBtnHtml()}
        ${privacyBtnHtml()}
      </div>
    `
    $('sa-new-rt-btn').onclick = () => {
      mui.creatingRoutine = !mui.creatingRoutine
      renderMeStage()
      $('sa-rt-name')?.focus()
    }

    const pane = wrapStageBody(`
      ${mui.creatingRoutine ? `
        <form id="sa-new-rt-form" class="sa-create-sheet sa-pop">
          <div class="between">
            <span class="text-xs bold" style="color:var(--pc-agent)">新建后台自动化 Routine</span>
            <button type="button" id="sa-rt-cancel" class="btn-link muted">取消</button>
          </div>
          <div class="row-wrap" style="gap:8px">
            <input id="sa-rt-name" class="sa-input" style="flex:1;min-width:180px" placeholder="名称，如：每日 CI 失败巡检" />
            <select id="sa-rt-kind" class="mini-select" style="height:34px">
              <option value="schedule">定时触发</option>
              <option value="event">事件触发</option>
            </select>
            <input id="sa-rt-trig" class="sa-input" style="max-width:180px" placeholder="如：工作日 09:00" />
            <select id="sa-rt-host" class="mini-select" style="height:34px">
              ${runtimes.filter((r) => !r.hidden).map((r) => `<option value="${esc(r.id)}">${esc(r.id)}</option>`).join('')}
            </select>
          </div>
          <textarea id="sa-rt-inst" rows="2" class="sa-textarea" placeholder="告诉 Agent 触发后要做什么（默认只读，不自动外发）…"></textarea>
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="submit" class="btn-agent">创建并启用</button>
          </div>
        </form>
      ` : ''}

      <section class="stack-sm" style="gap:11px">
        ${me.routines.map((r, idx) => {
          const rt = runtimes.find((x) => x.id === r.runtimeId)
          const isRunning = mui.runningRoutineId === r.id
          const showDry = mui.openDryRunIds.has(r.id)
          const showLog = mui.openLogsIds.has(r.id)
          const lastRun = r.runs[0]
          return `
            <div class="sa-rt-card sa-stagger ${!r.enabled ? 'is-off' : ''} ${isRunning ? 'is-running' : ''}" style="--i:${idx}">
              ${isRunning ? '<div class="sa-shimmer-bar"></div>' : ''}
              <div class="between" style="align-items:flex-start;gap:12px">
                <div style="min-width:0;flex:1">
                  <div class="row-wrap" style="gap:7px">
                    <strong style="font-size:15px">${esc(r.name)}</strong>
                    <span class="badge ${r.triggerKind === 'schedule' ? 'badge-purple' : 'badge-green'}">${esc(r.triggerLabel)}</span>
                    <span class="sa-rt-chip">${cliIconHtml(rt?.preset || 'custom', rt?.name, 13)}<span class="mono">${esc(r.runtimeId)}</span></span>
                  </div>
                  <div class="text-sm muted leading" style="margin-top:5px">${esc(r.description)}</div>
                </div>
                ${toggleSwitchHtml(`data-rt-toggle="${esc(r.id)}"`, r.enabled, esc(r.name))}
              </div>

              <div class="between" style="flex-wrap:wrap;gap:8px;padding-top:4px">
                <div class="row-wrap" style="gap:6px">
                  <button data-rt-run="${esc(r.id)}" ${isRunning ? 'disabled' : ''} class="btn-pill" style="padding:5px 12px">
                    ${isRunning ? '独立子线程试跑中…' : '立即试跑'}
                  </button>
                  <button data-rt-dry="${esc(r.id)}" class="btn-chip ${showDry ? 'rec' : ''}">7 天预演</button>
                  <button data-rt-log="${esc(r.id)}" class="btn-link muted" style="padding:0 4px">记录 (${r.runs.length})</button>
                </div>
                <span class="text-xs muted">
                  ${isRunning ? '正在拉起只读沙箱…' : lastRun ? `上次运行：${fmtRel(lastRun.at)} · ${(lastRun.durationMs / 1000).toFixed(1)}s` : '尚未运行'}
                </span>
              </div>

              ${showDry ? `
                <div class="sa-dry-box sa-pop">
                  <div class="between text-xs">
                    <strong style="color:var(--pc-agent)">7 天历史回放预演（Dry-run · 零副作用）</strong>
                    <span class="mono muted">扫描 ${r.dryRunSample.scanned} · 命中 ${r.dryRunSample.matched}</span>
                  </div>
                  <ul class="sa-dry-list">
                    ${r.dryRunSample.examples.map((ex) => `<li>${esc(ex)}</li>`).join('')}
                  </ul>
                  <div class="text-xs muted">执行指令：${esc(r.instruction)}</div>
                </div>
              ` : ''}

              ${showLog ? `
                <div class="sa-log-box sa-pop">
                  ${r.runs.length ? r.runs.slice(0, 5).map((l) => `
                    <div class="between text-xs" style="gap:10px">
                      <span><span style="color:var(--pc-green);font-weight:700">✓</span> ${esc(l.summary)}</span>
                      <span class="mono muted" style="flex-shrink:0">${fmtRel(l.at)}</span>
                    </div>
                  `).join('') : '<div class="text-xs muted">暂无执行记录，点击「立即试跑」即可测试。</div>'}
                </div>
              ` : ''}
            </div>
          `
        }).join('')}
      </section>

      <section class="panel-card" style="margin-top:4px">
        <div class="between">
          <div>
            <h2 class="sa-sec-title">静默忽略规则（真实 Core）</h2>
            <div class="text-xs muted" style="margin-top:2px">${esc(isEn() ? 'Rules created via "Mute similar…" in Tasks sync here automatically' : '在待办中点击「以后这类少提醒…」预览启用后自动同步至此')}</div>
          </div>
          <span class="badge badge-neutral">${rules.length} 条</span>
        </div>
        ${rules.length ? rules.map((r) => `
          <div class="me-tile-row">
            <div style="min-width:0;flex:1">
              <div class="row" style="gap:6px">
                <strong class="text-xs">${esc(r.description)}</strong>
                <span class="badge ${r.status === 'active' ? 'badge-green' : 'badge-neutral'}">${r.status === 'active' ? '生效中' : '已停用'}</span>
              </div>
              <div class="text-xs muted" style="margin-top:2px">已过滤 ${r.effects} 项 · v${r.version}</div>
            </div>
            <div class="row" style="gap:6px">
              ${r.status === 'active' ? `<button data-core-rdis="${esc(r.id)}" data-core-rver="${r.version}" class="btn-pill" style="padding:4px 10px">停用</button>` : ''}
              <button data-core-rdel="${esc(r.id)}" data-core-rver="${r.version}" class="btn-outline-danger" style="padding:3px 9px">删除</button>
            </div>
          </div>
        `).join('') : '<div class="empty-box">暂无静默规则。</div>'}
      </section>
    `, animate)

    $('sa-rt-cancel')?.addEventListener('click', () => { mui.creatingRoutine = false; renderMeStage() })
    $('sa-new-rt-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const name = $('sa-rt-name')?.value.trim()
      const instruction = $('sa-rt-inst')?.value.trim()
      if (!name || !instruction) return
      await apiPost('/desk/me/routines', {
        action: 'create',
        name,
        triggerKind: $('sa-rt-kind').value,
        triggerLabel: $('sa-rt-trig').value.trim(),
        runtimeId: $('sa-rt-host').value,
        instruction,
      })
      mui.creatingRoutine = false
      showMicroToast(`已创建自动化「${name}」`)
      await refresh()
    })
    pane.querySelectorAll('[data-rt-toggle]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/me/routines', { action: 'toggle', id: b.dataset.rtToggle })
        await refresh()
      }
    })
    pane.querySelectorAll('[data-rt-run]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.rtRun
        mui.runningRoutineId = id
        mui.openLogsIds.add(id)
        renderMeStage()
        await new Promise((r) => setTimeout(r, mui.prefs.reduceMotion ? 150 : 720))
        await apiPost('/desk/me/routines', { action: 'run', id })
        mui.runningRoutineId = null
        showMicroToast('试跑完成，结果已记入执行记录')
        await refresh()
      }
    })
    pane.querySelectorAll('[data-rt-dry]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.rtDry
        if (mui.openDryRunIds.has(id)) mui.openDryRunIds.delete(id)
        else mui.openDryRunIds.add(id)
        renderMeStage()
      }
    })
    pane.querySelectorAll('[data-rt-log]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.rtLog
        if (mui.openLogsIds.has(id)) mui.openLogsIds.delete(id)
        else mui.openLogsIds.add(id)
        renderMeStage()
      }
    })
    pane.querySelectorAll('[data-core-rdis]').forEach((b) => {
      b.onclick = async () => {
        await apiPost(`/core/rules/${b.dataset.coreRdis}/disable`, { requestId: uuid(), baseVersion: Number(b.dataset.coreRver) })
        showMicroToast('已停用忽略规则')
        await refresh()
      }
    })
    pane.querySelectorAll('[data-core-rdel]').forEach((b) => {
      b.onclick = async () => {
        await apiPost(`/core/rules/${b.dataset.coreRdel}/delete`, { requestId: uuid(), baseVersion: Number(b.dataset.coreRver) })
        showMicroToast('已删除忽略规则')
        await refresh()
      }
    })
  }

  /* ---------- 3. Skills & Agent Blueprints ---------- */
  function renderSkillsStage(me, animate) {
    const specs = ui.data?.runtime?.specs || []
    const alreadyExtracted = me.skills.some((s) => s.command === '/retry-race-check')

    $('stage-header').innerHTML = `
      <div>
        <div class="row" style="gap:8px">
          <h1 class="stage-title">技能与 Agent</h1>
          <div class="pill-switch compact">
            <button data-sk-sub="all" class="${mui.skillSub === 'all' ? 'active' : ''}">全部</button>
            <button data-sk-sub="skills" class="${mui.skillSub === 'skills' ? 'active' : ''}">技能 (${me.skills.length})</button>
            <button data-sk-sub="agents" class="${mui.skillSub === 'agents' ? 'active' : ''}">Agent 蓝图 (${specs.length})</button>
          </div>
        </div>
        <div class="text-xs muted">做对一次就存成 <span class="mono">/</span> 可复用流程，跨本机与 bj02 所有 CLI 共享</div>
      </div>
      <div class="row-wrap">
        ${!alreadyExtracted ? '<button id="sa-extract-skill" class="btn-purple">从 MR!17 沉淀 Skill</button>' : ''}
        <button id="sa-new-skill-btn" class="btn-ink">+ 新建 Skill</button>
        ${stopBtnHtml()}
      </div>
    `
    document.querySelectorAll('[data-sk-sub]').forEach((b) => {
      b.onclick = () => { mui.skillSub = b.dataset.skSub; renderMeStage() }
    })
    $('sa-new-skill-btn').onclick = () => {
      mui.creatingSkill = !mui.creatingSkill
      renderMeStage()
      $('sa-sk-cmd')?.focus()
    }
    $('sa-extract-skill')?.addEventListener('click', async () => {
      await apiPost('/desk/me/skills', {
        action: 'create',
        command: 'retry-race-check',
        name: '重试上限与竞态核查',
        summary: '从 sess_mr17_bj02 自动提炼：核对 MaxRetries 兜底值并申请执行 go test -race。',
        source: '从 sess_mr17_bj02 沉淀',
        markdown: '# /retry-race-check\n\n## 来源\n从 `sess_mr17_bj02`（backend-core/pkg/retry）自动沉淀。\n\n## 步骤\n1. 检查 `MaxRetries == 0` 时的默认兜底上限。\n2. 核对单测是否覆盖超时与取消路径。\n3. 发起断网沙箱 `go test ./pkg/retry/... -race` 审批请求。\n4. 附 sha256 测试报告回填草稿。',
      })
      showMicroToast('已沉淀新技能 /retry-race-check')
      await refresh()
    })

    const showSkills = mui.skillSub !== 'agents'
    const showAgents = mui.skillSub !== 'skills'

    const pane = wrapStageBody(`
      ${mui.creatingSkill ? `
        <form id="sa-new-skill-form" class="sa-create-sheet sa-pop">
          <div class="between">
            <span class="text-xs bold" style="color:var(--pc-agent)">新建可复用技能（SKILL.md）</span>
            <button type="button" id="sa-sk-cancel" class="btn-link muted">取消</button>
          </div>
          <div class="row-wrap" style="gap:8px">
            <input id="sa-sk-cmd" class="sa-input mono" style="max-width:170px" placeholder="/weekly-sync" />
            <input id="sa-sk-name" class="sa-input" style="flex:1;min-width:180px" placeholder="技能名称，如：周五研发进度汇总" />
          </div>
          <input id="sa-sk-sum" class="sa-input" placeholder="一句话说明适用场景与产出格式" />
          <div class="row" style="justify-content:flex-end;gap:6px">
            <button type="submit" class="btn-agent">保存技能</button>
          </div>
        </form>
      ` : ''}

      ${showSkills ? `
        <section class="stack-sm" style="gap:10px">
          <h2 class="sa-sec-title">可复用技能 · Skills</h2>
          ${me.skills.map((sk, idx) => {
            const editing = mui.editingSkillId === sk.id
            return `
              <div class="sa-skill-card sa-stagger ${!sk.enabled ? 'is-off' : ''}" style="--i:${idx}">
                <div class="between" style="align-items:flex-start;gap:12px">
                  <div style="min-width:0;flex:1">
                    <div class="row-wrap" style="gap:7px">
                      <span class="sa-cmd-pill mono">${esc(sk.command)}</span>
                      <strong class="text-sm">${esc(sk.name)}</strong>
                      <span class="text-xs muted">已用 ${sk.usageCount} 次 · ${esc(sk.source)}</span>
                    </div>
                    <div class="text-xs muted leading" style="margin-top:5px">${esc(sk.summary)}</div>
                  </div>
                  <div class="row" style="gap:10px;flex-shrink:0">
                    <button data-sk-edit="${esc(sk.id)}" class="btn-link">${editing ? '收起' : '编辑 .md'}</button>
                    ${toggleSwitchHtml(`data-sk-toggle="${esc(sk.id)}"`, sk.enabled, esc(sk.name))}
                  </div>
                </div>
                ${editing ? `
                  <div class="stack-sm sa-pop" style="gap:7px;padding-top:6px">
                    <textarea id="sa-sk-md" rows="7" class="sa-md-editor mono">${esc(sk.markdown)}</textarea>
                    <div class="between">
                      <button data-sk-del="${esc(sk.id)}" class="btn-link muted">删除技能</button>
                      <button data-sk-save="${esc(sk.id)}" class="btn-ink-sm">保存 SKILL.md</button>
                    </div>
                  </div>
                ` : ''}
              </div>
            `
          }).join('')}
        </section>
      ` : ''}

      ${showAgents ? `
        <section class="stack-sm" style="gap:10px">
          <div class="between">
            <h2 class="sa-sec-title">Agent 蓝图 · AgentSpec</h2>
            <span class="text-xs muted">临时子 Agent 可一键固化为正式蓝图</span>
          </div>
          <div class="sa-agent-grid">
            ${specs.map((sp, idx) => `
              <div class="sa-agent-card sa-stagger" style="--i:${idx}">
                <div class="between" style="gap:8px">
                  <div class="row" style="gap:8px;min-width:0">
                    <span class="sa-agent-ico">${sp.iconAsset ? `<img src="/assets/${esc(sp.iconAsset)}.png" alt="" style="width:28px;height:28px;border-radius:8px;object-fit:cover" />` : esc(sp.name.slice(0, 2).toUpperCase())}</span>
                    <div style="min-width:0">
                      <div class="text-sm bold truncate">${esc(sp.name)}</div>
                      <div class="text-xs mono muted">${esc(sp.kind === 'configured' ? '已配置' : sp.kind === 'ephemeral' ? '临时子 Agent' : '外部服务 · V2')}</div>
                    </div>
                  </div>
                  ${sp.kind === 'ephemeral' ? `<button data-promote-sp="${esc(sp.id)}" class="btn-purple" style="padding:4px 10px">固化</button>` : ''}
                </div>
                <div class="text-xs muted leading">${esc(sp.summary)}</div>
                ${sp.defaultRuntimeId ? `<div class="me-prov-pill mono">默认 · ${esc(sp.defaultRuntimeId)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        </section>
      ` : ''}
    `, animate)

    $('sa-sk-cancel')?.addEventListener('click', () => { mui.creatingSkill = false; renderMeStage() })
    $('sa-new-skill-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const command = $('sa-sk-cmd')?.value.trim()
      const name = $('sa-sk-name')?.value.trim()
      const summary = $('sa-sk-sum')?.value.trim()
      if (!command || !name) return
      await apiPost('/desk/me/skills', { action: 'create', command, name, summary })
      mui.creatingSkill = false
      showMicroToast(`已创建技能 /${command.replace(/^\/+/, '')}`)
      await refresh()
    })
    pane.querySelectorAll('[data-sk-toggle]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/me/skills', { action: 'toggle', id: b.dataset.skToggle })
        await refresh()
      }
    })
    pane.querySelectorAll('[data-sk-edit]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.skEdit
        mui.editingSkillId = mui.editingSkillId === id ? null : id
        renderMeStage()
      }
    })
    pane.querySelector('[data-sk-save]')?.addEventListener('click', async (e) => {
      const id = e.currentTarget.dataset.skSave
      await apiPost('/desk/me/skills', { action: 'save', id, markdown: $('sa-sk-md')?.value || '' })
      mui.editingSkillId = null
      showMicroToast('已保存 SKILL.md')
      await refresh()
    })
    pane.querySelector('[data-sk-del]')?.addEventListener('click', async (e) => {
      await apiPost('/desk/me/skills', { action: 'delete', id: e.currentTarget.dataset.skDel })
      mui.editingSkillId = null
      showMicroToast('已删除技能')
      await refresh()
    })
    pane.querySelectorAll('[data-promote-sp]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/specs/promote', { specId: b.dataset.promoteSp })
        showMicroToast('已固化为正式 Agent 蓝图')
        await refresh()
      }
    })
  }

  /* ---------- 4. Apps & Connectors (Meta Muse 3-tier Sliding Switch) ---------- */
  function renderConnectorsStage(me, animate) {
    const activeCnt = me.connectors.filter((c) => c.level !== 'off').length
    const feeds = ui.data?.meta?.feedSources || []
    const larkLive = feeds.find((f) => f.ready)

    $('stage-header').innerHTML = `
      <div>
        <div class="row" style="gap:8px">
          <h1 class="stage-title">连接器与权限</h1>
          <span class="badge badge-green">${activeCnt} / ${me.connectors.length} 已连接</span>
        </div>
        <div class="text-xs muted">每个外部系统独立控制「关闭 / 只读 / 可交互」三档权限，随时降权</div>
      </div>
      <div class="row-wrap">
        <button id="sa-conn-cli" class="btn-pill">+ 接入 CLI / 主机</button>
        <button id="sa-conn-vault" class="btn-pill">凭证保险箱</button>
        ${stopBtnHtml()}
      </div>
    `
    $('sa-conn-cli').onclick = () => rtCtrl.openAddCliModal()
    $('sa-conn-vault').onclick = () => openSettingsModal('vault')

    const idxMap = { off: 0, read: 1, interact: 2 }

    const pane = wrapStageBody(`
      <div class="stack-sm" style="gap:10px">
        ${me.connectors.map((c, idx) => {
          const pos = idxMap[c.level] ?? 0
          const isLocked = c.maxLevel === 'read'
          const liveNote = c.id === 'conn_lark' && larkLive ? `${larkLive.name} · ${ui.sseLive ? 'SSE 在线' : '重连中'}` : c.statusText
          const shaking = mui.shakeConnId === c.id
          return `
            <div class="sa-conn-card sa-stagger level-${c.level} ${shaking ? 'sa-shake' : ''}" style="--i:${idx}">
              <div class="row" style="gap:13px;min-width:0;flex:1;align-items:flex-start">
                <span class="sa-conn-glyph" style="background:${esc(c.tint)}">${esc(c.glyph)}</span>
                <div style="min-width:0;flex:1">
                  <div class="row-wrap" style="gap:7px">
                    <strong style="font-size:14.5px">${esc(c.name)}</strong>
                    <span class="badge badge-neutral">${esc(c.category)}</span>
                    <span class="sa-conn-state ${c.level}">
                      <span class="led-dot ${c.level === 'off' ? 'gray' : c.level === 'read' ? 'green' : 'purple'}"></span>
                      ${esc(liveNote)}
                    </span>
                  </div>
                  <div class="text-xs muted leading" style="margin-top:4px">${esc(c.desc)}</div>
                  <div class="muted" style="font-size:11px;margin-top:4px">${esc(c.accountHint)}${isLocked ? ' · 锁定最高只读' : ''}</div>
                </div>
              </div>

              <div class="sa-tier-wrap lvl-${c.level}" role="radiogroup" aria-label="${esc(c.name)} 权限">
                <span class="sa-tier-thumb" style="transform:translateX(${pos * 100}%)"></span>
                ${[
                  { k: 'off', l: '关闭' },
                  { k: 'read', l: '只读' },
                  { k: 'interact', l: isLocked ? '锁定' : '可交互' },
                ].map((opt) => {
                  const dis = opt.k === 'interact' && isLocked
                  return `
                    <button
                      type="button"
                      data-conn-id="${esc(c.id)}"
                      data-conn-lvl="${opt.k}"
                      class="sa-tier-btn ${c.level === opt.k ? 'active' : ''} ${dis ? 'locked' : ''}"
                      title="${dis ? esc(c.lockReason || '权限已锁定') : ''}"
                    >${esc(opt.l)}</button>
                  `
                }).join('')}
              </div>
            </div>
          `
        }).join('')}
      </div>
    `, animate)

    pane.querySelectorAll('[data-conn-id]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.connId
        const level = b.dataset.connLvl
        try {
          await apiPost('/desk/me/connectors', { id, level })
          const labels = { off: '已关闭', read: '已切换为只读', interact: '已开启可交互（受门禁保护）' }
          showMicroToast(labels[level] || '已更新权限')
          await refresh()
        } catch (err) {
          mui.shakeConnId = id
          renderMeStage()
          showMicroToast(err.message)
          setTimeout(() => { mui.shakeConnId = null }, 340)
        }
      }
    })
  }

  /* ---------- 5. Memory & Knowledge (Editorial Narrative + Real Editable .md Files) ---------- */
  function renderMemoryStage(me, animate) {
    const coreKw = ui.data?.knowledge || []
    const sections = [
      { key: 'rhythm', title: '身份与工作节奏' },
      { key: 'focus', title: '当前重心' },
      { key: 'style', title: '沟通与表达偏好' },
    ]

    $('stage-header').innerHTML = `
      <div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <h1 class="stage-title">记忆与知识</h1>
          <div class="pill-switch compact">
            <button data-mm="summary" class="${mui.memMode === 'summary' ? 'active' : ''}">画像概览</button>
            <button data-mm="markdown" class="${mui.memMode === 'markdown' ? 'active' : ''}">Markdown 原文</button>
          </div>
          ${me.profile.pauseMemory ? '<span class="badge badge-warn">已暂停记录</span>' : `<span class="text-xs muted">后台自动整理 · ${fmtRel(me.profile.lastOrganizedAt)}</span>`}
        </div>
        <div class="text-xs muted">无需手工审提案，悬停任意一句即可改写或忘掉，或在底部直接对话告诉它</div>
      </div>
      <div class="row-wrap">
        <button id="sa-mem-org" class="btn-pill">${mui.organizingMem ? '整理中…' : '立即整理'}</button>
        <div class="row" style="gap:6px;padding:0 4px">
          <span class="text-xs muted">暂停</span>
          ${toggleSwitchHtml('id="sa-mem-pause"', me.profile.pauseMemory, '暂停自动记忆')}
        </div>
      </div>
    `
    document.querySelectorAll('[data-mm]').forEach((b) => {
      b.onclick = () => {
        mui.memMode = b.dataset.mm
        mui.mdDraft = null
        renderMeStage(true)
      }
    })
    $('sa-mem-pause').onclick = async () => {
      const next = !me.profile.pauseMemory
      await apiPost('/desk/me/memory', { action: 'pause', paused: next })
      showMicroToast(next ? '已暂停新记忆记录（已有内容保留）' : '已恢复后台自动整理')
      await refresh()
    }
    $('sa-mem-org').onclick = async () => {
      mui.organizingMem = true
      renderMeStage()
      await new Promise((r) => setTimeout(r, mui.prefs.reduceMotion ? 120 : 540))
      await apiPost('/desk/me/memory', { action: 'organize' })
      mui.organizingMem = false
      showMicroToast('Active Memory 已完成去重与整理')
      await refresh()
    }

    const body = $('stage-body')
    if (mui.memMode === 'summary') {
      body.innerHTML = `
        <div class="rt-stage-wrap">
          <div class="rt-stage-scroll">
            <div class="sa-inner ${animate ? 'sa-stage-enter' : ''}" style="max-width:760px">
              <!-- Real Core Locked Facts Strip -->
              ${coreKw.length ? `
                <section class="sa-locked-strip">
                  <div class="between" style="margin-bottom:8px">
                    <span class="text-xs bold" style="color:var(--pc-green)">锁定业务口径（真实 Core · 影响提醒与草稿引用）</span>
                    <span class="text-xs muted">修改后自动提醒相关会话复核</span>
                  </div>
                  <div class="row-wrap" style="gap:8px">
                    ${coreKw.map((k) => {
                      const alt = k.hours === 72 ? 48 : 72
                      return `
                        <div class="sa-fact-pill">
                          <span class="text-xs bold">${esc(k.id)}</span>
                          <span class="sa-fact-val">${k.hours != null ? `${k.hours} 小时` : '已锁定'}</span>
                          <span class="mono muted" style="font-size:10.5px">v${k.revision}</span>
                          ${k.canEdit ? `<button data-kw-rev="${esc(k.id)}" data-kw-base="${k.revision}" data-kw-h="${alt}" class="sa-fact-btn">改为 ${alt}h</button>` : ''}
                        </div>
                      `
                    }).join('')}
                  </div>
                </section>
              ` : ''}

              <!-- SupaMec Dual-Brain & Dream Engine Visual Strip -->
              <section style="margin-bottom:14px;background:#ffffff;border:1.5px solid #18181b;border-radius:16px;padding:12px;box-shadow:3px 3px 0 #18181b">
                <img src="/assets/dream-cycle.gif" alt="SupaMec 偏好记忆与夜间自动整理" style="width:100%;height:auto;border-radius:11px;display:block;border:1px solid rgba(24,24,27,0.12)" />
              </section>

              <!-- Clean Narrative Memory Document -->
              <article class="sa-doc-sheet ${mui.organizingMem ? 'is-refreshing' : ''}">
                ${sections.map((sec) => {
                  const list = me.memorySentences.filter((s) => s.section === sec.key)
                  return `
                    <section class="sa-doc-block">
                      <h2 class="sa-doc-h2">${esc(sec.title)}</h2>
                      ${list.length ? list.map((s) => {
                        const editing = mui.editingSentId === s.id
                        const flash = mui.flashSentId === s.id
                        return editing ? `
                          <div class="sa-sent-edit sa-pop">
                            <textarea id="sa-sent-ta" rows="2" class="sa-textarea">${esc(s.text)}</textarea>
                            <div class="row" style="justify-content:flex-end;gap:6px">
                              <button data-sent-cancel class="btn-pill" style="padding:4px 10px">取消</button>
                              <button data-sent-save="${esc(s.id)}" class="btn-ink-sm">保存</button>
                            </div>
                          </div>
                        ` : `
                          <div class="sa-sent-row ${flash ? 'is-flash' : ''}">
                            <p class="sa-sent-text">${esc(s.text)}<span class="sa-sent-src">${esc(s.source)}</span></p>
                            <div class="sa-sent-actions">
                              <button data-sent-edit="${esc(s.id)}" class="btn-link">编辑</button>
                              <button data-sent-del="${esc(s.id)}" class="btn-link muted">忘掉</button>
                            </div>
                          </div>
                        `
                      }).join('') : '<div class="text-xs muted" style="padding:6px 0">暂无记录。</div>'}
                    </section>
                  `
                }).join('')}
                <div class="between sa-doc-foot">
                  <span class="text-xs muted">仅保存在本机 · 不用于外发事实背书</span>
                  <button id="sa-jump-raw-md" class="btn-link">编辑 Identity.md / Soul.md / Memory.md</button>
                </div>
              </article>
            </div>
          </div>

          <!-- Conversational Bottom Memory Bar -->
          <div class="sa-mem-bar">
            <form id="sa-mem-chat-form" class="sa-mem-bar-inner">
              <input id="sa-mem-chat-input" type="text" class="composer-single" placeholder="直接说「记住周五下午不排评审会」或「忘掉小林补发」…" autocomplete="off" />
              <button type="submit" class="btn-ink" style="height:38px;padding:0 18px">更新记忆</button>
            </form>
          </div>
        </div>
      `

      body.querySelectorAll('[data-kw-rev]').forEach((b) => {
        b.onclick = async () => {
          const kid = b.dataset.kwRev
          const baseRevision = Number(b.dataset.kwBase)
          const hours = Number(b.dataset.kwH)
          b.disabled = true
          try {
            await apiPost(`/core/knowledge/${encodeURIComponent(kid)}/revisions`, {
              requestId: uuid(),
              baseRevision,
              value: String(hours * 3_600_000),
            })
            showMicroToast(`已更新真实 Core 口径：「${kid}」改为 ${hours} 小时`)
            await refresh()
          } catch (err) {
            showMicroToast(`修改失败：${err.message}`)
            b.disabled = false
          }
        }
      })
      body.querySelectorAll('[data-sent-edit]').forEach((b) => {
        b.onclick = () => { mui.editingSentId = b.dataset.sentEdit; renderMeStage(); $('sa-sent-ta')?.focus() }
      })
      body.querySelector('[data-sent-cancel]')?.addEventListener('click', () => { mui.editingSentId = null; renderMeStage() })
      body.querySelector('[data-sent-save]')?.addEventListener('click', async (e) => {
        const text = $('sa-sent-ta')?.value.trim()
        if (!text) return
        await apiPost('/desk/me/memory', { action: 'edit', id: e.currentTarget.dataset.sentSave, text })
        mui.editingSentId = null
        showMicroToast('已更新并同步到 Memory.md')
        await refresh()
      })
      body.querySelectorAll('[data-sent-del]').forEach((b) => {
        b.onclick = async () => {
          const res = await apiPost('/desk/me/memory', { action: 'delete', id: b.dataset.sentDel })
          await refresh()
          if (res?.removed) {
            showUndo('已忘掉该条记忆', null, async () => {
              await apiPost('/desk/me/memory', { action: 'restore', item: res.removed })
              showMicroToast('已恢复记忆')
              await refresh()
            }, 5)
          }
        }
      })
      $('sa-jump-raw-md').onclick = () => { mui.memMode = 'markdown'; mui.mdDraft = null; renderMeStage(true) }
      $('sa-mem-chat-form').onsubmit = async (e) => {
        e.preventDefault()
        const inp = $('sa-mem-chat-input')
        const text = inp.value.trim()
        if (!text) return
        inp.value = ''
        const res = await apiPost('/desk/me/memory', { action: 'add', text })
        if (res?.forgot) {
          showUndo(`已忘掉：${res.forgot.text.slice(0, 18)}…`, null, async () => {
            await apiPost('/desk/me/memory', { action: 'restore', item: res.forgot })
            await refresh()
          }, 5)
        } else if (res?.added) {
          mui.flashSentId = res.added.id
          showMicroToast('已记住并写入 Memory.md')
          setTimeout(() => { mui.flashSentId = null }, 1400)
        }
        await refresh()
      }
    } else {
      const files = ['Memory.md', 'Soul.md', 'Identity.md']
      const fileDesc = {
        'Memory.md': '长期记忆与近期背景，由 Active Memory 自动整理',
        'Soul.md': '表达风格、简洁要求与不可绕过的安全红线',
        'Identity.md': '你的称呼、助手角色、时区与深度工作时段',
      }
      const savedText = me.filesMd[mui.mdFile] || ''
      const curText = mui.mdDraft !== null ? mui.mdDraft : savedText
      const dirty = curText !== savedText

      const pane = wrapStageBody(`
        <div class="sa-md-shell">
          <div class="between" style="flex-wrap:wrap;gap:8px;padding:12px 16px;border-bottom:1px solid var(--pc-line);background:#fafafb">
            <div class="row" style="gap:6px">
              ${files.map((fn) => `<button data-md-f="${fn}" class="btn-chip mono ${mui.mdFile === fn ? 'rec' : ''}">${fn}</button>`).join('')}
            </div>
            <div class="row" style="gap:8px">
              <span class="text-xs muted">${dirty ? '未保存更改' : '已与磁盘同步'}</span>
              <button id="sa-md-save" ${dirty ? '' : 'disabled'} class="btn-ink-sm">保存</button>
            </div>
          </div>
          <div class="text-xs muted" style="padding:8px 16px;background:#fcfcfd;border-bottom:1px solid var(--pc-line)">
            ${esc(fileDesc[mui.mdFile])}
          </div>
          <textarea id="sa-md-raw" class="sa-md-full mono" spellcheck="false">${esc(curText)}</textarea>
          <div class="between" style="padding:9px 16px;border-top:1px solid var(--pc-line);background:#fafafb;font-size:11.5px;color:var(--pc-muted)">
            <span class="mono">~/.superagent/${esc(mui.mdFile)}</span>
            <span class="mono">三文件合计 ${me.lineCount} 行 · 纯文本可 Git 回滚</span>
          </div>
        </div>
      `, animate)

      pane.querySelectorAll('[data-md-f]').forEach((b) => {
        b.onclick = () => { mui.mdFile = b.dataset.mdFile || b.dataset.mdF; mui.mdDraft = null; renderMeStage() }
      })
      const ta = $('sa-md-raw')
      if (ta) {
        ta.oninput = () => {
          mui.mdDraft = ta.value
          const btn = $('sa-md-save')
          if (btn) btn.disabled = mui.mdDraft === savedText
        }
      }
      $('sa-md-save').onclick = async () => {
        await apiPost('/desk/me/memory', { action: 'saveMd', file: mui.mdFile, content: $('sa-md-raw').value })
        mui.mdDraft = null
        showMicroToast(`已保存 ${mui.mdFile}`)
        await refresh()
      }
    }
  }

  /* ==================== NATIVE SUPAMEC 0.4.0 ROUNDED-24 SETTINGS MODAL (WITH VAULT) ==================== */
  function openSettingsModal(tab = null) {
    if (tab) mui.settingsTab = tab
    const backdrop = $('modal-settings')
    if (backdrop) {
      backdrop.classList.remove('hidden')
      const dlg = $('settings-dialog')
      if (dlg) {
        dlg.classList.remove('sa-modal-enter')
        void dlg.offsetWidth
        dlg.classList.add('sa-modal-enter')
      }
    }
    renderSettingsModal()
    syncDockMe()
  }

  function closeSettingsModal() {
    $('modal-settings')?.classList.add('hidden')
    mui.addingVault = false
    syncDockMe()
  }

  function renderSettingsModal() {
    const dlg = $('settings-dialog')
    if (!dlg) return
    const p = mui.prefs
    const me = getMe()
    const accountRaw = String(ui.data?.chats?.account || '本地演示账号')
    const accountLabel = accountRaw.length > 20 ? `${accountRaw.slice(0, 8)}…${accountRaw.slice(-6)}` : accountRaw
    const coreUrl = ui.data?.meta?.coreUrl || 'http://127.0.0.1:8765'
    const wal = ui.data?.walReceipts || []
    const audit = ui.data?.runtime?.hubAuditLog || []

    const tabs = isEn() ? [
      { id: 'general', label: 'General' },
      { id: 'appearance', label: 'Appearance' },
      { id: 'vault', label: 'Vault' },
      { id: 'privacy', label: 'Privacy' },
      { id: 'about', label: 'About' },
    ] : [
      { id: 'general', label: '通用' },
      { id: 'appearance', label: '外观' },
      { id: 'vault', label: '密钥箱' },
      { id: 'privacy', label: '隐私与记录' },
      { id: 'about', label: '关于' },
    ]

    let contentHtml = ''
    if (mui.settingsTab === 'general') {
      contentHtml = `
        <div class="st-group-label">个人资料与助手形象</div>
        <button id="st-open-profile" type="button" class="st-tile st-profile-tile">
          <div class="row" style="gap:11px;min-width:0;flex:1">
            ${renderOwnerAvatarHtml(me.profile, 40, esc)}
            <div class="st-tile-text" style="text-align:left">
              <div class="st-tile-title truncate">${esc(me.profile.name || '我')} · ${esc(me.profile.title || '我的 Super Agent')}</div>
              <div class="st-tile-sub truncate">${esc(me.profile.role || '')} · 助手 ${esc(me.profile.assistantName || 'Personal Agent')}</div>
            </div>
          </div>
          <span class="st-chip-btn">更换头像</span>
        </button>
        <div class="st-group-label">通知与系统</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">桌面通知</div>
            <div class="st-tile-sub">仅推送高优阻塞或 CLI 待审批事件</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="notifications"', p.notifications, '桌面通知')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">提示音</div>
            <div class="st-tile-sub">任务完成与重点待办提醒音</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="sound"', p.sound, '提示音')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">在顶部菜单栏显示伴侣</div>
            <div class="st-tile-sub">同步控制侧栏右上角 MenuBarExtra 状态胶囊</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="showMenuBar"', p.showMenuBar, '在顶部菜单栏显示伴侣')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">登录 macOS 时自动启动</div>
            <div class="st-tile-sub">桌面端通过 SMAppService 生效</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="loginItem"', p.loginItem, '开机自启')}
        </div>
        <div class="st-group-label">文件</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">默认下载目录</div>
            <div class="st-tile-sub mono">${esc(p.downloadDir)}</div>
          </div>
          <button id="st-edit-dir" class="st-chip-btn">更改</button>
        </div>
        <div class="st-foot-note">
          <span>活页面、自动化、技能、连接器与记忆请点左下角 </span>
          <button id="st-goto-me" class="btn-link">「我」</button>
        </div>
      `
    } else if (mui.settingsTab === 'appearance') {
      const tst = themeEngine ? themeEngine.getState() : null
      const allThemes = tst ? tst.themes : []
      const lightThemes = allThemes.filter((t) => !isThemeDark(t))
      const darkThemes = allThemes.filter((t) => isThemeDark(t))
      const hasCustomTokens = tst && Object.keys(tst.customizations || {}).length > 0
      const activeCompiled = tst ? compileThemeVars(tst.activeTheme, tst.customizations) : null
      const hex6 = (val, fallback) => (/^#[0-9a-fA-F]{6}$/.test(String(val || '').trim()) ? String(val).trim() : fallback)

      contentHtml = `
        <div class="between" style="padding:2px 4px 0">
          <span class="st-group-label" style="padding:0">颜色主题（VS Code Color Theme）</span>
          <button type="button" id="st-open-qp" class="btn-link">速选实时预览 ⌘K ⌘T →</button>
        </div>

        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">跟随系统明暗自动切换</div>
            <div class="st-tile-sub mono">window.autoDetectColorScheme</div>
          </div>
          ${toggleSwitchHtml('id="st-theme-auto"', Boolean(tst?.settings?.autoDetectColorScheme), '跟随系统明暗自动切换')}
        </div>

        ${tst?.settings?.autoDetectColorScheme ? `
          <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:7px">
            <div class="between">
              <span class="text-xs bold">首选浅色主题</span>
              <select id="st-pref-light" class="mini-select" style="min-width:190px">
                ${lightThemes.map((t) => `<option value="${esc(t.id)}" ${tst.settings.preferredLightColorTheme === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
              </select>
            </div>
            <div class="between">
              <span class="text-xs bold">首选深色主题</span>
              <select id="st-pref-dark" class="mini-select" style="min-width:190px">
                ${darkThemes.map((t) => `<option value="${esc(t.id)}" ${tst.settings.preferredDarkColorTheme === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}
              </select>
            </div>
          </div>
        ` : ''}

        <div class="vsc-theme-grid">
          ${allThemes.map((t) => {
            const comp = compileThemeVars(t, tst?.customizations || {})
            const v = comp.vars
            const active = tst?.committedId === t.id
            const modeTag = isThemeHighContrast(t) ? '高对比' : isThemeDark(t) ? '深色' : '浅色'
            return `
              <div role="button" tabindex="0" data-st-theme="${esc(t.id)}" class="vsc-theme-card ${active ? 'active' : ''}">
                <div class="vsc-mini-workbench" style="background:${esc(v['--pc-bg'])}">
                  <div class="vsc-mini-rail" style="background:${esc(v['--sm-rail-bg'])}">
                    <i style="background:${esc(v['--sm-surface-1'])};border:1px solid ${esc(v['--pc-line'])}"></i>
                    <i style="background:${esc(v['--sm-surface-1'])};border:1px solid ${esc(v['--pc-line'])}"></i>
                    <i style="background:${esc(v['--pc-green'])};border-radius:99px;margin-top:auto;margin-bottom:4px"></i>
                  </div>
                  <div class="vsc-mini-side" style="background:${esc(v['--sm-sidebar-bg'])}">
                    <div class="vsc-mini-hero" style="background:${esc(v['--sm-hero-bg'])};border:1px solid ${esc(v['--sm-hero-border'])}"></div>
                    <div class="vsc-mini-line" style="background:${esc(v['--pc-ink'])};width:78%"></div>
                    <div class="vsc-mini-line" style="background:${esc(v['--pc-muted'])};width:56%"></div>
                  </div>
                  <div class="vsc-mini-stage" style="background:${esc(v['--sm-stage-bg'])}">
                    <div class="vsc-mini-card" style="background:${esc(v['--sm-surface-1'])};border:1px solid ${esc(v['--pc-line'])}">
                      <span class="vsc-mini-line" style="background:${esc(v['--pc-ink'])};width:45%;opacity:0.85"></span>
                      <span class="vsc-mini-pill" style="background:${esc(v['--pc-agent'])}"></span>
                    </div>
                    <div class="vsc-mini-bar" style="background:${esc(v['--sm-input-bg'])};border-color:${esc(v['--pc-ink'])}"></div>
                  </div>
                </div>
                <div class="between" style="gap:4px">
                  <span class="bold truncate" style="font-size:12.5px">${esc(t.name)}</span>
                  <div class="row" style="gap:4px;flex-shrink:0">
                    ${!t.builtin ? `<button type="button" data-del-theme="${esc(t.id)}" class="btn-link muted" title="移除自定义主题" style="font-size:11px">删除</button>` : ''}
                    <span class="badge ${active ? 'badge-purple' : 'badge-neutral'}" style="font-size:10px;padding:1px 6px">${active ? '生效中' : modeTag}</span>
                  </div>
                </div>
              </div>
            `
          }).join('')}
        </div>

        <details class="st-details" id="st-details-tokens" ${mui.themeTokensOpen ? 'open' : ''}>
          <summary>令牌级微调 · workbench.colorCustomizations ${hasCustomTokens ? '（已自定义）' : ''}</summary>
          <div class="stack-sm" style="gap:4px;padding-top:8px">
            <div class="vsc-token-row">
              <span>主强调色 <code class="mono text-xs muted">button.background</code></span>
              <input type="color" data-vsc-tok="button.background" class="vsc-color-input" value="${esc(hex6(activeCompiled?.vars['--pc-agent'], '#e04f33'))}" />
            </div>
            <div class="vsc-token-row">
              <span>主舞台底色 <code class="mono text-xs muted">editor.background</code></span>
              <input type="color" data-vsc-tok="editor.background" class="vsc-color-input" value="${esc(hex6(activeCompiled?.vars['--pc-bg'], '#fffdf9'))}" />
            </div>
            <div class="vsc-token-row">
              <span>侧栏底色 <code class="mono text-xs muted">sideBar.background</code></span>
              <input type="color" data-vsc-tok="sideBar.background" class="vsc-color-input" value="${esc(hex6(activeCompiled?.vars['--sm-sidebar-solid'], '#fffaf5'))}" />
            </div>
            <div class="vsc-token-row">
              <span>雷达状态绿 <code class="mono text-xs muted">testing.iconPassed</code></span>
              <input type="color" data-vsc-tok="testing.iconPassed" class="vsc-color-input" value="${esc(hex6(activeCompiled?.vars['--pc-green'], '#0f766e'))}" />
            </div>
            ${hasCustomTokens ? `
              <div class="row" style="justify-content:flex-end;padding-top:4px">
                <button type="button" id="st-reset-tokens" class="btn-pill" style="height:26px;font-size:11.5px">清除自定义覆盖</button>
              </div>
            ` : ''}
          </div>
        </details>

        <details class="st-details" id="st-details-json" ${mui.themeJsonOpen ? 'open' : ''}>
          <summary>导入 / 导出 VS Code 主题 JSON（*-color-theme.json）</summary>
          <div class="stack-sm" style="gap:8px;padding-top:9px">
            <div class="text-xs muted">支持任意标准 VS Code 颜色主题 JSON / JSONC（自动识别 <span class="mono">editor.background</span>、<span class="mono">sideBar.background</span>、<span class="mono">activityBar.background</span>、<span class="mono">button.background</span> 等令牌）。</div>
            <div class="row-wrap" style="gap:6px">
              <label class="st-chip-btn" style="cursor:pointer">
                上传 .json 文件
                <input id="st-theme-file" type="file" accept=".json,.jsonc,application/json" class="hidden" />
              </label>
              <button type="button" id="st-theme-export" class="st-chip-btn">导出当前主题 JSON</button>
            </div>
            <textarea id="st-theme-paste" rows="4" class="sa-textarea mono" style="font-size:11.5px" placeholder='粘贴 VS Code 主题 JSON，例：{"name":"Dracula","type":"dark","colors":{"editor.background":"#282a36","editor.foreground":"#f8f8f2","sideBar.background":"#21222c","activityBar.background":"#191a21","button.background":"#bd93f9"}}'></textarea>
            ${mui.themeImportError ? `<div class="text-xs" style="color:var(--pc-danger)">${esc(mui.themeImportError)}</div>` : ''}
            <div class="row" style="justify-content:flex-end">
              <button type="button" id="st-theme-apply-json" class="btn-ink-sm">解析并注册主题</button>
            </div>
          </div>
        </details>

        <div class="st-group-label">${esc(isEn() ? 'Language & Reading' : '语言与阅读')}</div>
        <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:9px">
          <div class="st-tile-title">${esc(isEn() ? 'Interface Language' : '界面语言')}</div>
          <div class="st-seg">
            ${[
              { k: 'system', l: isEn() ? 'System' : '跟随系统' },
              { k: 'zh', l: '简体中文' },
              { k: 'en', l: 'English' },
            ].map((o) => `<button data-st-lang="${o.k}" class="${getLanguageMode() === o.k ? 'active' : ''}">${o.l}</button>`).join('')}
          </div>
        </div>
        <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:8px">
          <div class="between">
            <div class="st-tile-title">消息与草稿字号</div>
            <span id="st-font-val" class="mono text-xs bold">${Number(p.fontSize).toFixed(1)} pt</span>
          </div>
          <input id="st-font-range" type="range" min="12" max="22" step="0.5" value="${Number(p.fontSize)}" class="st-range" />
          <div class="between" style="font-size:11px;color:var(--pc-muted)"><span>紧凑 12pt</span><span>默认 15.5pt</span><span>大号 22pt</span></div>
        </div>
        <div class="st-group-label">动效与布局</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">减弱动画（Reduce Motion）</div>
            <div class="st-tile-sub">同步冻结左轨 CLI 精灵动画、呼吸框与过渡动效</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="reduceMotion"', p.reduceMotion, '减弱动画')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">默认展开长消息</div>
            <div class="st-tile-sub">会话与 Turn 详情不折叠长文本</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="expandLongMessages"', p.expandLongMessages, '默认展开长消息')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">折叠左侧运行时轨（⌘⇧B）</div>
            <div class="st-tile-sub">收起为 4px 状态色边条，腾出主舞台宽度</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="dockCollapsed"', p.dockCollapsed, '折叠左侧运行时轨')}
        </div>
      `
    } else if (mui.settingsTab === 'vault') {
      contentHtml = `
        <div class="sa-vault-note">
          <strong>零明文暴露保险箱</strong>
          <span>Agent 可通过代理层调用以下登录态与密钥，但模型上下文与聊天日志永远看不到明文。</span>
        </div>
        <div class="between" style="padding:4px 2px 0">
          <span class="st-group-label" style="padding:0">已保存凭证（${me.vault.length}）</span>
          <button id="st-vault-add-btn" class="btn-link">${mui.addingVault ? '取消' : '+ 添加凭证'}</button>
        </div>
        ${mui.addingVault ? `
          <form id="st-vault-form" class="st-tile sa-pop" style="flex-direction:column;align-items:stretch;gap:7px">
            <div class="row" style="gap:6px">
              <input id="st-vk-name" class="sa-input" style="flex:1" placeholder="名称，如 npm 只读 Token" />
              <select id="st-vk-kind" class="mini-select" style="height:32px">
                <option value="token">Token</option>
                <option value="ssh">SSH</option>
                <option value="sso">SSO</option>
                <option value="session">Session</option>
              </select>
            </div>
            <input id="st-vk-scope" class="sa-input" placeholder="作用域，如 仅 devbox-bj-02 代理注入" />
            <input id="st-vk-val" type="password" class="sa-input mono" placeholder="输入密钥（保存后即刻脱敏，不回显）" />
            <div class="row" style="justify-content:flex-end">
              <button type="submit" class="btn-ink-sm">加密存入</button>
            </div>
          </form>
        ` : ''}
        ${me.vault.map((v) => `
          <div class="st-tile">
            <div class="st-tile-text">
              <div class="row" style="gap:6px">
                <span class="st-tile-title truncate">${esc(v.name)}</span>
                <span class="badge badge-neutral mono" style="font-size:10px">${esc(v.kind)}</span>
              </div>
              <div class="st-tile-sub mono">${esc(v.masked)}</div>
              <div class="st-tile-sub">${esc(v.scope)} · ${esc(v.expiresLabel)}</div>
            </div>
            <button data-vk-del="${esc(v.id)}" class="btn-link muted" style="flex-shrink:0">移除</button>
          </div>
        `).join('') || '<div class="empty-box">暂无已保存凭证。</div>'}
      `
    } else if (mui.settingsTab === 'privacy') {
      contentHtml = `
        <div class="st-group-label">屏幕隐私</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">严格失焦隐藏</div>
            <div class="st-tile-sub">默认关闭，窗口失焦时保持可见便于多屏对照</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="strictHideOnResign"', p.strictHideOnResign, '严格失焦隐藏')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">锁屏或休眠自动遮罩</div>
            <div class="st-tile-sub">离开工位时自动启用隐私遮罩层</div>
          </div>
          ${toggleSwitchHtml('data-st-toggle="maskOnSleep"', p.maskOnSleep, '锁屏自动遮罩')}
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">立即开启隐私遮罩</div>
            <div class="st-tile-sub">演示遮罩效果，可一键恢复显示</div>
          </div>
          <button id="st-veil-now" class="st-chip-btn">开启</button>
        </div>
        <div class="st-group-label">本机 Core 与连接</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">本机 Core 守护进程</div>
            <div class="st-tile-sub mono">${esc(coreUrl)}</div>
          </div>
          <span class="badge ${ui.sseLive ? 'badge-green' : 'badge-warn'}">${ui.sseLive ? 'SSE 在线' : '重连中'}</span>
        </div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">飞书只读感知账号</div>
            <div class="st-tile-sub" title="${esc(accountRaw)}"><span class="mono">${esc(accountLabel)}</span> · 锁定本地模拟 WAL</div>
          </div>
          <button id="st-goto-conn" class="st-chip-btn">连接器</button>
        </div>
        <div class="st-group-label">外发与审批审计</div>
        <details class="st-details">
          <summary>本地 WAL 外发记录（${wal.length}）</summary>
          <div class="stack-sm" style="gap:5px;padding-top:8px">
            ${wal.length ? wal.map((w) => `
              <div style="background:var(--sm-surface-1);border-radius:8px;padding:7px 9px;font-size:11.5px">
                <div class="between"><strong>${esc(w.targetLabel)}</strong><span class="mono muted">${fmtTime(w.recordedAt)}</span></div>
                <div style="margin-top:2px">${esc(w.text)}</div>
              </div>
            `).join('') : '<div class="text-xs muted">暂无已确认草稿记录（演示环境未实际发送）。</div>'}
          </div>
        </details>
        <details class="st-details">
          <summary>Hub 审批缓存日志（${audit.length} · 仅下发 allow_once）</summary>
          <div class="stack-sm" style="gap:4px;padding-top:8px">
            ${audit.slice(0, 8).map((a) => `
              <div class="between" style="font-size:11px;gap:8px;background:var(--sm-surface-1);padding:5px 8px;border-radius:7px">
                <span>${esc(a.text)}</span>
                <span class="mono muted" style="flex-shrink:0">${fmtRel(a.at)}</span>
              </div>
            `).join('') || '<div class="text-xs muted">暂无日志。</div>'}
          </div>
        </details>
      `
    } else {
      const shortcuts = [
        ['⌘ K', '唤起 Personal Agent 命令面板'],
        ['⌘ K  ⌘ T', '唤起 VS Code 实时预览颜色主题速选器'],
        ['⌘ 0', '打开 / 退出左下角「我」Super Agent 空间'],
        ['⌘ 1 / 2', '切换待办列表 / 关联看板'],
        ['⌘ 3', '打开 Personal Agent 对话与简报'],
        ['⌘ ⇧ B', '折叠 / 展开左侧运行时轨'],
        ['⌘ ,', '打开软件设置与凭证保险箱'],
        ['⌃ 1–9', '直达对应 CLI 运行时槽'],
        ['⌘ ↵', '确认发送当前草稿（含 5 秒撤回缓冲）'],
        ['Esc', '关闭弹窗、抽屉或 PTY 面板'],
      ]
      contentHtml = `
        <div class="st-group-label">全局快捷键</div>
        <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:6px;padding:10px 14px">
          ${shortcuts.map(([k, d]) => `
            <div class="between" style="font-size:12px">
              <span class="muted">${esc(d)}</span>
              <kbd class="st-kbd">${esc(k)}</kbd>
            </div>
          `).join('')}
        </div>
        <div class="st-group-label">版本与更新</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title">SupaMec</div>
            <div class="st-tile-sub mono">0.4.0 + v2-core · Web 交互原型</div>
          </div>
          <select id="st-upd-src" class="mini-select">
            <option value="local" ${p.updateSource === 'local' ? 'selected' : ''}>本地安装包</option>
            <option value="stable" ${p.updateSource === 'stable' ? 'selected' : ''}>稳定通道</option>
          </select>
        </div>
        <div class="st-group-label">演示数据维护</div>
        <div class="st-tile">
          <div class="st-tile-text">
            <div class="st-tile-title" style="color:var(--pc-danger)">重置本地演示叠加态</div>
            <div class="st-tile-sub">恢复活页面、Routine、记忆、Vault 与 Session 初值，不删 Core 真实数据</div>
          </div>
          <button id="st-reset-demo" class="btn-outline-danger" style="flex-shrink:0">重置</button>
        </div>
      `
    }

    dlg.innerHTML = `
      <div class="st-head">
        <h2 class="st-title">${esc(isEn() ? 'Settings' : '设置')}</h2>
        <button id="st-close" class="st-close-btn" aria-label="Close" title="Esc">✕</button>
      </div>
      <div class="st-tabs">
        ${tabs.map((t) => `<button data-st-tab="${t.id}" class="${mui.settingsTab === t.id ? 'active' : ''}">${esc(t.label)}</button>`).join('')}
      </div>
      <div class="st-body">${contentHtml}</div>
    `

    $('st-close').onclick = closeSettingsModal
    dlg.querySelectorAll('[data-st-tab]').forEach((b) => {
      b.onclick = () => { mui.settingsTab = b.dataset.stTab; mui.addingVault = false; renderSettingsModal() }
    })
    dlg.querySelectorAll('[data-st-toggle]').forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.stToggle
        const next = !mui.prefs[key]
        const note =
          key === 'reduceMotion' ? (next ? '已开启减弱动画，精灵与过渡动效已冻结' : '已恢复克制动效') :
          key === 'showMenuBar' ? (next ? '已显示菜单栏伴侣胶囊' : '已隐藏菜单栏伴侣胶囊') :
          key === 'dockCollapsed' ? (next ? '已折叠左侧运行时轨' : '已展开左侧运行时轨') :
          key === 'strictHideOnResign' ? (next ? '已开启严格失焦隐藏' : '已恢复默认失焦可见') : ''
        updatePref({ [key]: next }, note)
      }
    })
    dlg.querySelectorAll('[data-st-lang]').forEach((b) => {
      b.onclick = () => {
        setLanguageMode(b.dataset.stLang)
        updatePref({ language: b.dataset.stLang }, isEn() ? 'Language updated' : '已切换界面语言')
        renderAll()
        renderSettingsModal()
      }
    })
    $('st-open-qp')?.addEventListener('click', () => {
      closeSettingsModal()
      openThemeQuickPick?.()
    })
    $('st-theme-auto')?.addEventListener('click', () => {
      if (!themeEngine) return
      const next = !themeEngine.getState().settings.autoDetectColorScheme
      themeEngine.updateSettings({ autoDetectColorScheme: next })
      renderSettingsModal()
      showMicroToast(next ? '已开启跟随系统浅色/深色自动切换' : '已关闭跟随系统明暗切换')
    })
    $('st-pref-light')?.addEventListener('change', (e) => {
      themeEngine?.updateSettings({ preferredLightColorTheme: e.target.value })
      renderSettingsModal()
      showMicroToast('已更新首选浅色主题')
    })
    $('st-pref-dark')?.addEventListener('change', (e) => {
      themeEngine?.updateSettings({ preferredDarkColorTheme: e.target.value })
      renderSettingsModal()
      showMicroToast('已更新首选深色主题')
    })
    dlg.querySelectorAll('[data-st-theme]').forEach((card) => {
      const pick = () => {
        if (!themeEngine) return
        const applied = themeEngine.commitTheme(card.dataset.stTheme)
        renderSettingsModal()
        showMicroToast(`颜色主题已切换为：${applied.name}`)
      }
      card.onclick = (e) => {
        if (e.target.closest('[data-del-theme]')) return
        pick()
      }
      card.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() }
      }
    })
    dlg.querySelectorAll('[data-del-theme]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation()
        themeEngine?.removeCustomTheme(btn.dataset.delTheme)
        renderSettingsModal()
        showMicroToast('已移除导入的自定义主题')
      }
    })
    $('st-details-tokens')?.addEventListener('toggle', (e) => { mui.themeTokensOpen = e.target.open })
    $('st-details-json')?.addEventListener('toggle', (e) => { mui.themeJsonOpen = e.target.open })
    dlg.querySelectorAll('[data-vsc-tok]').forEach((inp) => {
      inp.oninput = () => {
        const tok = inp.dataset.vscTok
        const patch = { [tok]: inp.value }
        if (tok === 'sideBar.background') patch['supamec.sidebarGradient'] = inp.value
        if (tok === 'editor.background') patch['supamec.stageGradient'] = inp.value
        themeEngine?.setColorCustomizations(patch)
      }
      inp.onchange = () => {
        mui.themeTokensOpen = true
        renderSettingsModal()
        showMicroToast('已写入 workbench.colorCustomizations')
      }
    })
    $('st-reset-tokens')?.addEventListener('click', () => {
      themeEngine?.resetColorCustomizations()
      renderSettingsModal()
      showMicroToast('已清除自定义颜色令牌覆盖')
    })
    $('st-theme-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0]
      if (!file || !themeEngine) return
      try {
        const txt = await file.text()
        const entry = themeEngine.importVSCodeThemeJson(txt, file.name)
        mui.themeImportError = ''
        mui.themeJsonOpen = true
        renderSettingsModal()
        showMicroToast(`已导入并应用 VS Code 主题：${entry.name}`)
      } catch (err) {
        mui.themeImportError = err.message
        mui.themeJsonOpen = true
        renderSettingsModal()
      }
    })
    $('st-theme-apply-json')?.addEventListener('click', () => {
      const raw = $('st-theme-paste')?.value || ''
      if (!raw.trim() || !themeEngine) return
      try {
        const entry = themeEngine.importVSCodeThemeJson(raw)
        mui.themeImportError = ''
        mui.themeJsonOpen = true
        renderSettingsModal()
        showMicroToast(`已导入并应用 VS Code 主题：${entry.name}`)
      } catch (err) {
        mui.themeImportError = err.message
        mui.themeJsonOpen = true
        renderSettingsModal()
      }
    })
    $('st-theme-export')?.addEventListener('click', () => {
      if (!themeEngine) return
      const json = themeEngine.exportCurrentThemeJson()
      const active = themeEngine.getActiveTheme()
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${active.id}-color-theme.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      showMicroToast(`已导出 ${active.id}-color-theme.json`)
    })
    const range = $('st-font-range')
    if (range) {
      range.oninput = () => {
        const v = Number(range.value)
        const valEl = $('st-font-val')
        if (valEl) valEl.textContent = `${v.toFixed(1)} pt`
        mui.prefs.fontSize = v
        document.documentElement.style.setProperty('--pc-msg-size', `${v}px`)
      }
      range.onchange = () => {
        saveStoredPrefs(mui.prefs)
        showMicroToast(`消息字号已设为 ${Number(mui.prefs.fontSize).toFixed(1)} pt`)
      }
    }
    $('st-edit-dir')?.addEventListener('click', () => {
      const next = mui.prefs.downloadDir === '~/Downloads' ? '~/Desktop/SupaMec' : '~/Downloads'
      updatePref({ downloadDir: next }, `下载目录已切换为 ${next}`)
    })
    $('st-open-profile')?.addEventListener('click', () => openProfileModal('me'))
    $('st-goto-me')?.addEventListener('click', () => { closeSettingsModal(); openMeStage('pages') })
    $('st-goto-conn')?.addEventListener('click', () => { closeSettingsModal(); openMeStage('connectors') })
    $('st-veil-now')?.addEventListener('click', () => {
      closeSettingsModal()
      ui.privacy = true
      $('stage-wrap').classList.add('privacy-blur')
      $('privacy-veil').classList.remove('hidden')
    })
    $('st-vault-add-btn')?.addEventListener('click', () => {
      mui.addingVault = !mui.addingVault
      renderSettingsModal()
      $('st-vk-name')?.focus()
    })
    $('st-vault-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const name = $('st-vk-name')?.value.trim()
      const value = $('st-vk-val')?.value.trim()
      if (!name || !value) return
      await apiPost('/desk/me/vault', {
        action: 'add',
        name,
        kind: $('st-vk-kind').value,
        scope: $('st-vk-scope').value.trim(),
        value,
      })
      mui.addingVault = false
      showMicroToast('凭证已脱敏存入 Vault（模型不可见）')
      await refresh()
      renderSettingsModal()
    })
    dlg.querySelectorAll('[data-vk-del]').forEach((b) => {
      b.onclick = async () => {
        await apiPost('/desk/me/vault', { action: 'delete', id: b.dataset.vkDel })
        showMicroToast('已从 Vault 移除凭证')
        await refresh()
        renderSettingsModal()
      }
    })
    $('st-upd-src')?.addEventListener('change', (e) => {
      updatePref({ updateSource: e.target.value }, '已切换更新源')
    })
    $('st-reset-demo')?.addEventListener('click', async () => {
      await apiPost('/desk/reset')
      ui.pins = {}
      mui.selectedPageId = null
      mui.mdDraft = null
      mui.openDryRunIds.clear()
      mui.openLogsIds.clear()
      rtCtrl?.resetClientDrafts?.()
      closeSettingsModal()
      await refresh()
      showMicroToast('已重置全部本地演示叠加态（不删 Core 真实数据）')
    })
  }

  /* ==================== PROFILE & ASSISTANT AVATAR MODAL (Identity.md) ==================== */
  function openProfileModal(tab = 'me') {
    const prof = getMe().profile
    mui.profileTab = tab === 'assistant' ? 'assistant' : 'me'
    mui.profileDraft = {
      name: prof.name || '我',
      title: prof.title || '我的 Super Agent',
      role: prof.role || '技术负责人 · 研发平台',
      rhythm: prof.rhythm || '09:30 - 12:00',
      timezone: prof.timezone || 'Asia/Shanghai (UTC+8)',
      avatarKind: prof.avatarKind || 'mono',
      avatarText: prof.avatarText || prof.name || '我',
      avatarColor: prof.avatarColor || '#17634e',
      avatarPreset: prof.avatarPreset || 'aurora',
      avatarDataUrl: prof.avatarDataUrl || '',
      clearAvatarData: false,
      assistantName: prof.assistantName || 'Personal Agent',
      assistantRole: prof.assistantRole || '你的 Mec',
      assistantAvatarKind: prof.assistantAvatarKind || 'asset',
      assistantAvatarAsset: prof.assistantAvatarAsset || 'supamec',
      assistantAvatarDataUrl: prof.assistantAvatarDataUrl || '',
      clearAssistantData: false,
    }
    mui.profileError = ''
    mui.profileSaving = false
    const backdrop = $('modal-profile')
    if (backdrop) {
      backdrop.classList.remove('hidden')
      const dlg = $('profile-dialog')
      if (dlg) {
        dlg.classList.remove('sa-modal-enter')
        void dlg.offsetWidth
        dlg.classList.add('sa-modal-enter')
      }
    }
    renderProfileModal()
  }

  function closeProfileModal() {
    $('modal-profile')?.classList.add('hidden')
    mui.profileDraft = null
    mui.profileError = ''
  }

  function renderProfileModal() {
    const dlg = $('profile-dialog')
    const d = mui.profileDraft
    if (!dlg || !d) return
    const isMe = mui.profileTab === 'me'

    dlg.innerHTML = `
      <div class="st-head">
        <h2 class="st-title">头像与身份设定</h2>
        <button id="prof-close" class="st-close-btn" aria-label="关闭" title="关闭 Esc">✕</button>
      </div>
      <div class="st-tabs" style="grid-template-columns:1fr 1fr">
        <button data-prof-tab="me" class="${isMe ? 'active' : ''}">我的资料</button>
        <button data-prof-tab="assistant" class="${!isMe ? 'active' : ''}">助手形象</button>
      </div>
      <div class="st-body">
        ${isMe ? `
          <div class="prof-hero">
            <label class="prof-av-trigger" title="点击上传本地图片作为头像">
              <span id="prof-me-preview">${renderOwnerAvatarHtml(d, 72, esc, 'prof-av-shadow')}</span>
              <span class="prof-av-overlay">换图</span>
              <input id="prof-me-file" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" />
            </label>
            <div style="flex:1;min-width:0">
              <div class="bold" style="font-size:15px">${esc(d.name || '我')}</div>
              <div class="text-xs muted" style="margin-top:2px">自动居中裁切为高清圆标，仅保存在本机</div>
              <div class="row-wrap" style="gap:6px;margin-top:9px">
                <button type="button" id="prof-me-upload-btn" class="btn-ink-sm">上传本地图片</button>
                ${d.avatarKind === 'data' ? '<button type="button" id="prof-me-remove-img" class="btn-pill" style="padding:4px 10px">移除图片</button>' : ''}
              </div>
            </div>
          </div>

          <div class="st-group-label">单字与精选色板</div>
          <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:10px">
            <div class="between" style="gap:10px">
              <span class="text-xs muted">头像文字（1 至 2 字）</span>
              <input id="prof-av-text" class="sa-input" style="width:92px;text-align:center;font-weight:700" maxlength="2" value="${esc(d.avatarText)}" />
            </div>
            <div class="prof-swatch-row">
              ${OWNER_SWATCHES.map((sw) => `
                <button
                  type="button"
                  data-prof-color="${sw.hex}"
                  class="prof-swatch ${d.avatarKind === 'mono' && d.avatarColor === sw.hex ? 'active' : ''}"
                  style="background:${sw.hex}"
                  title="${sw.name}"
                  aria-label="${sw.name}"
                ></button>
              `).join('')}
            </div>
          </div>

          <div class="st-group-label">柔和渐变预设</div>
          <div class="prof-preset-grid">
            ${OWNER_PRESETS.map((pr) => `
              <button
                type="button"
                data-prof-preset="${pr.id}"
                class="prof-preset-btn ${d.avatarKind === 'preset' && d.avatarPreset === pr.id ? 'active' : ''}"
              >
                <span class="avatar-mono avatar-preset-${pr.id}" style="width:32px;height:32px;font-size:13px">${esc([...String(d.avatarText || '我')].slice(0, 1).join(''))}</span>
                <span class="text-xs">${pr.name}</span>
              </button>
            `).join('')}
          </div>

          <div class="st-group-label">基本信息（同步写入 Identity.md）</div>
          <div class="st-tile prof-fields">
            <label class="prof-field"><span>显示名称</span><input id="prof-name" class="sa-input" maxlength="24" value="${esc(d.name)}" placeholder="如：我 / 你的名字" /></label>
            <label class="prof-field"><span>空间标题</span><input id="prof-title" class="sa-input" maxlength="32" value="${esc(d.title)}" placeholder="如：我的 Super Agent" /></label>
            <label class="prof-field"><span>身份头衔</span><input id="prof-role" class="sa-input" maxlength="64" value="${esc(d.role)}" placeholder="如：技术负责人 · 研发平台" /></label>
            <label class="prof-field"><span>深度时段</span><input id="prof-rhythm" class="sa-input" maxlength="48" value="${esc(d.rhythm)}" placeholder="如：09:30 - 12:00" /></label>
          </div>
        ` : `
          <div class="prof-hero">
            <label class="prof-av-trigger" title="点击上传助手头像">
              <span id="prof-pa-preview">${renderAssistantAvatarHtml(d, 72, esc, 'prof-av-shadow')}</span>
              <span class="prof-av-overlay">换图</span>
              <input id="prof-pa-file" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" />
            </label>
            <div style="flex:1;min-width:0">
              <div class="bold" style="font-size:15px">${esc(d.assistantName || 'Personal Agent')}</div>
              <div class="text-xs muted" style="margin-top:2px">同步更新侧栏卡片、对话头像与 ⌘K 入口</div>
              <div class="row-wrap" style="gap:6px;margin-top:9px">
                <button type="button" id="prof-pa-upload-btn" class="btn-ink-sm">上传自定义图片</button>
                ${d.assistantAvatarKind === 'data' ? '<button type="button" id="prof-pa-remove-img" class="btn-pill" style="padding:4px 10px">恢复内置</button>' : ''}
              </div>
            </div>
          </div>

          <div class="st-group-label">内置助手形象</div>
          <div class="prof-asset-grid">
            ${ASSISTANT_ASSETS.map((a) => `
              <button
                type="button"
                data-prof-asset="${a.id}"
                class="prof-asset-btn ${d.assistantAvatarKind === 'asset' && d.assistantAvatarAsset === a.id ? 'active' : ''}"
              >
                <img src="/assets/${a.id}.png" alt="${a.name}" class="avatar-img" style="width:38px;height:38px" />
                <span style="font-size:11px">${a.name}</span>
              </button>
            `).join('')}
          </div>

          <div class="st-group-label">助手设定（同步写入 Identity.md）</div>
          <div class="st-tile prof-fields">
            <label class="prof-field"><span>助手名称</span><input id="prof-pa-name" class="sa-input" maxlength="28" value="${esc(d.assistantName)}" placeholder="如：Mec / Personal Agent" /></label>
            <label class="prof-field"><span>一句话简介</span><input id="prof-pa-role" class="sa-input" maxlength="64" value="${esc(d.assistantRole)}" placeholder="如：你的 Mec / 个人 AI 助手" /></label>
          </div>
        `}
        ${mui.profileError ? `<div class="text-xs" style="color:var(--pc-danger);padding:2px 4px">${esc(mui.profileError)}</div>` : ''}
      </div>
      <div class="prof-foot">
        <button type="button" id="prof-reset" class="btn-link muted">恢复默认</button>
        <div class="row" style="gap:8px">
          <button type="button" id="prof-cancel" class="btn-pill">取消</button>
          <button type="button" id="prof-save" ${mui.profileSaving ? 'disabled' : ''} class="btn-ink">${mui.profileSaving ? '保存中…' : '保存更改'}</button>
        </div>
      </div>
    `

    const syncInputsIntoDraft = () => {
      if (!mui.profileDraft) return
      if ($('prof-av-text')) mui.profileDraft.avatarText = [...$('prof-av-text').value].slice(0, 2).join('') || '我'
      if ($('prof-name')) mui.profileDraft.name = $('prof-name').value
      if ($('prof-title')) mui.profileDraft.title = $('prof-title').value
      if ($('prof-role')) mui.profileDraft.role = $('prof-role').value
      if ($('prof-rhythm')) mui.profileDraft.rhythm = $('prof-rhythm').value
      if ($('prof-pa-name')) mui.profileDraft.assistantName = $('prof-pa-name').value
      if ($('prof-pa-role')) mui.profileDraft.assistantRole = $('prof-pa-role').value
    }

    $('prof-close').onclick = closeProfileModal
    $('prof-cancel').onclick = closeProfileModal
    dlg.querySelectorAll('[data-prof-tab]').forEach((b) => {
      b.onclick = () => {
        syncInputsIntoDraft()
        mui.profileTab = b.dataset.profTab
        mui.profileError = ''
        renderProfileModal()
      }
    })
    $('prof-me-upload-btn')?.addEventListener('click', () => $('prof-me-file')?.click())
    $('prof-me-file')?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0]
      if (!f) return
      try {
        syncInputsIntoDraft()
        mui.profileDraft.avatarDataUrl = await cropImageFileToDataUrl(f, 160)
        mui.profileDraft.avatarKind = 'data'
        mui.profileDraft.clearAvatarData = false
        mui.profileError = ''
        renderProfileModal()
      } catch (err) {
        mui.profileError = err.message
        renderProfileModal()
      }
    })
    $('prof-me-remove-img')?.addEventListener('click', () => {
      syncInputsIntoDraft()
      mui.profileDraft.avatarKind = 'mono'
      mui.profileDraft.avatarDataUrl = ''
      mui.profileDraft.clearAvatarData = true
      renderProfileModal()
    })
    $('prof-av-text')?.addEventListener('input', (e) => {
      mui.profileDraft.avatarText = [...e.target.value].slice(0, 2).join('') || '我'
      if (mui.profileDraft.avatarKind === 'data') mui.profileDraft.avatarKind = 'mono'
      const prev = $('prof-me-preview')
      if (prev) prev.innerHTML = renderOwnerAvatarHtml(mui.profileDraft, 72, esc, 'prof-av-shadow')
    })
    dlg.querySelectorAll('[data-prof-color]').forEach((b) => {
      b.onclick = () => {
        syncInputsIntoDraft()
        mui.profileDraft.avatarKind = 'mono'
        mui.profileDraft.avatarColor = b.dataset.profColor
        renderProfileModal()
      }
    })
    dlg.querySelectorAll('[data-prof-preset]').forEach((b) => {
      b.onclick = () => {
        syncInputsIntoDraft()
        mui.profileDraft.avatarKind = 'preset'
        mui.profileDraft.avatarPreset = b.dataset.profPreset
        renderProfileModal()
      }
    })
    $('prof-pa-upload-btn')?.addEventListener('click', () => $('prof-pa-file')?.click())
    $('prof-pa-file')?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0]
      if (!f) return
      try {
        syncInputsIntoDraft()
        mui.profileDraft.assistantAvatarDataUrl = await cropImageFileToDataUrl(f, 160)
        mui.profileDraft.assistantAvatarKind = 'data'
        mui.profileDraft.clearAssistantData = false
        mui.profileError = ''
        renderProfileModal()
      } catch (err) {
        mui.profileError = err.message
        renderProfileModal()
      }
    })
    $('prof-pa-remove-img')?.addEventListener('click', () => {
      syncInputsIntoDraft()
      mui.profileDraft.assistantAvatarKind = 'asset'
      mui.profileDraft.assistantAvatarDataUrl = ''
      mui.profileDraft.clearAssistantData = true
      renderProfileModal()
    })
    dlg.querySelectorAll('[data-prof-asset]').forEach((b) => {
      b.onclick = () => {
        syncInputsIntoDraft()
        mui.profileDraft.assistantAvatarKind = 'asset'
        mui.profileDraft.assistantAvatarAsset = b.dataset.profAsset
        renderProfileModal()
      }
    })
    $('prof-reset').onclick = async () => {
      await apiPost('/desk/me/identity', { reset: true })
      closeProfileModal()
      await refresh()
      if (!$('modal-settings')?.classList.contains('hidden')) renderSettingsModal()
      showMicroToast('已恢复默认头像与身份设定')
    }
    $('prof-save').onclick = async () => {
      syncInputsIntoDraft()
      mui.profileSaving = true
      mui.profileError = ''
      renderProfileModal()
      try {
        await apiPost('/desk/me/identity', mui.profileDraft)
        closeProfileModal()
        await refresh()
        if (!$('modal-settings')?.classList.contains('hidden')) renderSettingsModal()
        showMicroToast('已更新头像与身份，并同步至 Identity.md')
      } catch (err) {
        mui.profileSaving = false
        mui.profileError = err.message
        renderProfileModal()
      }
    }
  }

  // Bind persistent rail buttons once
  $('btn-dock-me')?.addEventListener('click', () => toggleMeStage())
  $('btn-dock-me')?.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    openProfileModal('me')
  })
  $('btn-app-settings')?.addEventListener('click', () => openSettingsModal())
  $('modal-settings')?.addEventListener('click', (e) => {
    if (e.target === $('modal-settings')) closeSettingsModal()
  })
  $('modal-profile')?.addEventListener('click', (e) => {
    if (e.target === $('modal-profile')) closeProfileModal()
  })

  applyPrefs(false)

  return {
    syncDockMe,
    syncDockCollapsedFromRail,
    openMeStage,
    toggleMeStage,
    exitMeStage,
    renderMeStage,
    openSettingsModal,
    closeSettingsModal,
    openProfileModal,
    closeProfileModal,
    notifyThemeCommitted(msg) {
      if (!$('modal-settings')?.classList.contains('hidden')) renderSettingsModal()
      if (msg) showMicroToast(msg)
    },
    applyInitialDockPref() {
      if (mui.prefs.dockCollapsed && rtCtrl?.setDockCollapsed) rtCtrl.setDockCollapsed(true)
      if (rtCtrl?.setStrictHide) rtCtrl.setStrictHide(Boolean(mui.prefs.strictHideOnResign))
    },
  }
}
