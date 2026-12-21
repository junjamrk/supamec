import { compileThemeVars, isThemeDark, isThemeHighContrast } from './theme-engine.js'
import { t, themeText, getLanguageMode, setLanguageMode } from './i18n.js'

const PREFS_KEY = 'supamec.desk.prefs.v1'
const OWNER_SWATCHES = [
  ['#0f766e', 'profile_teal'], ['#e04f33', 'profile_vermilion'], ['#18181b', 'profile_ink'],
  ['#c86442', 'profile_clay'], ['#264673', 'profile_blue'], ['#eaa825', 'profile_ochre'],
]
const OWNER_PRESETS = [
  ['aurora', 'profile_vermilion'], ['mint', 'profile_mint'], ['dusk', 'profile_dusk'], ['slate', 'profile_blue'],
]
const ASSISTANT_ASSETS = [
  ['supamec', 'profile_supamec'], ['hermes', 'profile_badge'], ['codex', 'profile_codex'],
  ['claude', 'profile_claude'], ['manus', 'profile_manus'], ['chatgpt', 'profile_spark'],
]
const OWNER_FIELDS = [
  ['name', 'prof-name', 'profile_name', 24],
  ['title', 'prof-title', 'profile_title', 32],
  ['role', 'prof-role', 'profile_role', 64],
  ['rhythm', 'prof-rhythm', 'profile_rhythm', 48],
]
const ASSISTANT_FIELDS = [
  ['assistantName', 'prof-pa-name', 'profile_assistant_name', 28],
  ['assistantRole', 'prof-pa-role', 'profile_assistant_role', 64],
]

function readPrefs() {
  let prefs
  try { prefs = JSON.parse(localStorage.getItem(PREFS_KEY)) } catch {}
  const size = Number(prefs?.fontSize)
  return {
    fontSize: size >= 12 && size <= 22 ? size : 15.5,
    reduceMotion: prefs?.reduceMotion === true,
    dockCollapsed: false,
    strictHideOnResign: prefs?.strictHideOnResign === true,
  }
}

function isAvatarImage(url) {
  return typeof url === 'string' && /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(url)
}

export function renderOwnerAvatarHtml(profile, size, esc, extraClass = '') {
  const p = profile || {}
  size = Number.isFinite(size) && size > 0 ? size : 36
  const dimensions = `width:${size}px;height:${size}px;`
  if (p.avatarKind === 'data' && isAvatarImage(p.avatarDataUrl)) {
    return `<img src="${esc(p.avatarDataUrl)}" alt="${esc(p.name || t('me_short'))}" class="avatar-img ${esc(extraClass)}" style="${dimensions}" draggable="false" />`
  }
  const label = String(p.avatarText || p.name || t('me_short'))
  const text = [...label].slice(0, 2).join('')
  const fontPx = text.length > 1 ? Math.max(10, Math.round(size * 0.34)) : Math.max(11, Math.round(size * 0.42))
  if (p.avatarKind === 'preset') {
    const preset = OWNER_PRESETS.find(([id]) => id === p.avatarPreset) || OWNER_PRESETS[0]
    return `<span class="avatar-mono avatar-preset-${preset[0]} ${esc(extraClass)}" style="${dimensions}font-size:${fontPx}px;">${esc(text)}</span>`
  }
  const color = /^#[0-9a-f]{6}$/i.test(p.avatarColor) ? String(p.avatarColor) : '#17634e'
  return `<span class="avatar-mono ${esc(extraClass)}" style="${dimensions}background:${esc(color)};font-size:${fontPx}px;">${esc(text)}</span>`
}

export function renderAssistantAvatarHtml(profile, size, esc, extraClass = '') {
  const p = profile || {}
  size = Number.isFinite(size) && size > 0 ? size : 36
  const asset = ASSISTANT_ASSETS.find(([id]) => id === p.assistantAvatarAsset) || ASSISTANT_ASSETS[0]
  const src = p.assistantAvatarKind === 'data' && isAvatarImage(p.assistantAvatarDataUrl)
    ? p.assistantAvatarDataUrl : `/assets/${asset[0]}.png`
  return `<img src="${esc(src)}" alt="${esc(p.assistantName || t('profile_default_assistant'))}" class="avatar-img ${esc(extraClass)}" style="width:${size}px;height:${size}px;" draggable="false" />`
}

async function cropAvatar(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error(t('profile_image_format'))
  if (file.size > 12 * 1024 * 1024) throw new Error(t('profile_image_large'))
  const image = new Image()
  image.src = URL.createObjectURL(file)
  try {
    await image.decode()
  } catch {
    throw new Error(t('profile_image_read'))
  } finally {
    URL.revokeObjectURL(image.src)
  }
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 160
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error(t('profile_image_read'))
  const side = Math.min(image.naturalWidth, image.naturalHeight)
  const x = Math.floor((image.naturalWidth - side) / 2)
  const y = Math.floor((image.naturalHeight - side) / 2)
  ctx.imageSmoothingQuality = 'high'
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 160, 160)
  ctx.drawImage(image, x, y, side, side, 0, 0, 160, 160)
  return canvas.toDataURL('image/jpeg', 0.88)
}

const COLOR_FIELDS = [
  ['button.background', '--pc-agent', 'profile_accent'],
  ['editor.background', '--pc-bg', 'profile_stage', 'supamec.stageGradient'],
  ['sideBar.background', '--sm-sidebar-solid', 'profile_sidebar', 'supamec.sidebarGradient'],
  ['testing.iconPassed', '--pc-green', 'profile_status'],
]

function themeColor(value) {
  return typeof value === 'string'
    && /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([\d.,% ]+\)|linear-gradient\([#\da-f.,% degrb()-]+\))$/i.test(value)
    && CSS.supports('background', value)
}

function toHex(color) {
  if (/^#[\da-f]{6}/i.test(color)) return color.slice(0, 7)
  if (/^#[\da-f]{3}/i.test(color)) return color.slice(0, 4).replace(/[\da-f]/gi, digit => digit + digit)
  const rgb = String(color).match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/i)
  return rgb ? '#' + rgb.slice(1).map(n => Number(n).toString(16).padStart(2, '0')).join('') : '#000000'
}

// The theme engine applies imported colors to the document as soon as it parses them.
function checkedThemeJson(raw) {
  const json = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, part => part.startsWith('"') ? part : '')
    .replace(/,\s*([}\]])/g, '$1')
  const theme = JSON.parse(json)
  const colors = theme?.colors
  if (!colors || typeof colors !== 'object' || Array.isArray(colors) || !Object.keys(colors).length) return null
  for (const [key, value] of Object.entries(colors)) {
    if (key === 'supamec.previewStops') {
      if (!Array.isArray(value) || !value.every(themeColor)) return null
    } else if (!themeColor(value)) return null
  }
  if (typeof theme.id !== 'string') delete theme.id
  return JSON.stringify(theme)
}

function themeCard(theme, state, esc) {
  const { vars } = compileThemeVars(theme, state.customizations)
  const color = key => themeColor(vars[key]) ? esc(vars[key]) : 'transparent'
  const active = theme.id === state.committedId
  const mode = isThemeHighContrast(theme) ? 'profile_contrast' : isThemeDark(theme) ? 'profile_dark' : 'profile_light'
  const name = themeText(theme)
  return `
    <div style="display:grid;position:relative;min-width:0">
      <button type="button" class="vsc-theme-card ${active ? 'active' : ''}" data-st-theme="${esc(theme.id)}" aria-pressed="${active}" style="min-width:0">
        <span class="vsc-mini-workbench" aria-hidden="true" style="background:${color('--pc-bg')}">
          <span class="vsc-mini-rail" style="background:${color('--sm-rail-bg')}">
            <i style="background:${color('--sm-surface-1')};border:1px solid ${color('--pc-line')}"></i>
            <i style="background:${color('--sm-surface-1')};border:1px solid ${color('--pc-line')}"></i>
            <i style="background:${color('--pc-green')};border-radius:99px;margin-top:auto;margin-bottom:4px"></i>
          </span>
          <span class="vsc-mini-side" style="background:${color('--sm-sidebar-bg')}">
            <span class="vsc-mini-hero" style="background:${color('--sm-hero-bg')};border:1px solid ${color('--sm-hero-border')}"></span>
            <span class="vsc-mini-line" style="background:${color('--pc-ink')};width:78%"></span>
            <span class="vsc-mini-line" style="background:${color('--pc-muted')};width:56%"></span>
          </span>
          <span class="vsc-mini-stage" style="background:${color('--sm-stage-bg')}">
            <span class="vsc-mini-card" style="background:${color('--sm-surface-1')};border:1px solid ${color('--pc-line')}">
              <span class="vsc-mini-line" style="background:${color('--pc-ink')};width:45%;opacity:0.85"></span>
              <span class="vsc-mini-pill" style="background:${color('--pc-agent')}"></span>
            </span>
            <span class="vsc-mini-bar" style="background:${color('--sm-input-bg')};border-color:${color('--pc-ink')}"></span>
          </span>
        </span>
        <span class="between" style="gap:4px;${theme.builtin ? '' : 'padding-right:40px'}">
          <span class="bold truncate" style="font-size:12.5px" title="${esc(name)}">${esc(name)}</span>
          <span class="badge ${active ? 'badge-purple' : 'badge-neutral'}" style="font-size:10px;padding:1px 6px;flex-shrink:0">${esc(t(active ? 'profile_active' : mode))}</span>
        </span>
      </button>
      ${theme.builtin ? '' : `<button type="button" data-del-theme="${esc(theme.id)}" class="btn-link muted" aria-label="${esc(t('profile_remove_theme', { name }))}" style="position:absolute;right:10px;bottom:10px;font-size:11px">${esc(t('profile_delete'))}</button>`}
    </div>`
}

export function createProfileController(ctx) {
  const { $, ui, esc, apiPost, refresh, rtCtrl, themeEngine, openThemeQuickPick, showVeil } = ctx
  const copy = key => esc(t(key))
  const profile = () => ui.data?.me?.profile || {}
  const prefs = readPrefs()
  const settings = $('settings-dialog')
  const editor = $('profile-dialog')
  let section = 'general'
  let draft = null
  let toastTimer

  function toast(message) {
    let el = $('micro-toast')
    if (!el) {
      el = document.createElement('div')
      el.id = 'micro-toast'
      el.className = 'micro-toast'
      el.setAttribute('role', 'status')
      document.body.appendChild(el)
    }
    el.textContent = message
    el.classList.remove('hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600)
  }

  function savePrefs() {
    try {
      const { fontSize, reduceMotion, strictHideOnResign } = prefs
      localStorage.setItem(PREFS_KEY, JSON.stringify({ fontSize, reduceMotion, strictHideOnResign, language: getLanguageMode() }))
    } catch {
      toast(t('profile_storage_error'))
    }
  }

  let dockScope
  function syncDockMe() {
    const scope = ui.data?.workspace?.chief?.scope
    if (scope !== dockScope) {
      dockScope = scope
      prefs.dockCollapsed = ui.data?.meta?.dockCollapsed === true
      rtCtrl.setDockCollapsed(prefs.dockCollapsed)
    }
    const p = profile()
    const btn = $('btn-dock-me')
    if (btn) {
      btn.title = t('profile_dock_tip', { name: p.name || t('me_short') })
      btn.setAttribute('aria-label', btn.title)
      btn.setAttribute('aria-haspopup', 'dialog')
      btn.setAttribute('aria-expanded', String(Boolean(draft)))
      btn.classList.toggle('active', Boolean(draft))
    }
    const slot = $('dock-me-avatar-slot')
    if (slot) slot.innerHTML = renderOwnerAvatarHtml(p, 36, esc)
    const avatar = $('palette-pa-avatar')
    if (avatar) avatar.innerHTML = renderAssistantAvatarHtml(p, 24, esc)
  }

  function syncDockCollapsedFromRail(collapsed) {
    if (prefs.dockCollapsed === collapsed) return
    prefs.dockCollapsed = collapsed
    void apiPost('/desk/runtimes/collapse', { collapsed }).catch(() => toast(t('profile_storage_error')))
    const button = settings.querySelector('[data-st-toggle="dockCollapsed"]')
    if (button) setChecked(button, collapsed)
  }

  function applyMotion() {
    document.body.classList.toggle('reduce-motion', prefs.reduceMotion)
    if (prefs.reduceMotion) rtCtrl.stopSpriteAnim()
  }

  function applyInitialDockPref() {
    document.documentElement.style.setProperty('--pc-msg-size', `${prefs.fontSize}px`)
    applyMotion()
    rtCtrl.setDockCollapsed(prefs.dockCollapsed)
    syncDockMe()
  }

  function modal(id, close) {
    const backdrop = $(`modal-${id}`)
    const dialog = $(`${id}-dialog`)
    backdrop.setAttribute('aria-labelledby', id === 'settings' ? 'st-heading' : 'prof-heading')
    let opener
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop) close()
    })
    backdrop.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
      } else if (event.key === 'Tab') {
        const controls = [...dialog.querySelectorAll('button:enabled, input:enabled, select, textarea, summary')]
          .filter(el => el.getClientRects().length)
        const first = controls[0]
        const last = controls.at(-1)
        if (event.shiftKey ? event.target === first : event.target === last) {
          event.preventDefault()
          const next = event.shiftKey ? last : first
          next.focus()
        }
      }
    })
    return {
      visible: () => !backdrop.classList.contains('hidden'),
      open() {
        if (backdrop.classList.contains('hidden')) opener = document.activeElement
        backdrop.classList.remove('hidden')
        dialog.classList.remove('sa-modal-enter')
        void dialog.offsetWidth
        dialog.classList.add('sa-modal-enter')
        dialog.querySelector('.st-tabs .active')?.focus()
      },
      close() {
        if (backdrop.classList.contains('hidden')) return
        backdrop.classList.add('hidden')
        dialog.replaceChildren()
        opener?.focus()
      },
    }
  }

  const settingsModal = modal('settings', closeSettingsModal)
  const profileModal = modal('profile', closeProfileModal)

  function heading(id, key) {
    return `<div class="st-head">
      <h2 class="st-title" id="${id}-heading">${copy(key)}</h2>
      <button type="button" id="${id}-close" class="st-close-btn" aria-label="${copy('btn_close')}" title="${copy('btn_close_esc')}">✕</button>
    </div>`
  }

  function setChecked(button, checked) {
    button.setAttribute('aria-checked', String(checked))
    button.classList.toggle('on', checked)
  }

  function switchTile(attr, checked, title, detail) {
    return `<div class="st-tile">
      <div class="st-tile-text">
        <div class="st-tile-title">${copy(title)}</div>
        <div class="st-tile-sub">${copy(detail)}</div>
      </div>
      <button type="button" role="switch" aria-checked="${checked}" aria-label="${copy(title)}" class="pc-switch ${checked ? 'on' : ''}" ${attr}>
        <span class="pc-switch-knob"></span>
      </button>
    </div>`
  }

  function generalHtml() {
    const p = profile()
    const tile = (id, avatar, name, detail) => `
      <button type="button" id="${id}" class="st-tile st-profile-tile">
        <span class="row" style="gap:11px;min-width:0;flex:1">
          ${avatar}
          <span class="st-tile-text stack-sm" style="text-align:left;gap:0">
            <span class="st-tile-title truncate">${esc(name)}</span>
            <span class="st-tile-sub truncate">${esc(detail)}</span>
          </span>
        </span>
        <span class="st-chip-btn">${copy('profile_edit')}</span>
      </button>`
    return `<div class="st-group-label">${copy('profile_people')}</div>
      ${tile('st-open-profile', renderOwnerAvatarHtml(p, 40, esc), [p.name || t('me_short'), p.title].filter(Boolean).join(' · '), p.role || t('profile_owner'))}
      ${tile('st-open-assistant', renderAssistantAvatarHtml(p, 40, esc), p.assistantName || t('profile_default_assistant'), p.assistantRole || t('profile_assistant'))}
      <div class="st-foot-note">${copy('profile_local')}</div>`
  }

  function privacyHtml() {
    return `<div class="st-group-label">${copy('profile_screen')}</div>
      ${switchTile('data-st-toggle="strictHideOnResign"', prefs.strictHideOnResign, 'profile_blur', 'privacy_workspace_blur_hint')}
      <div class="st-tile">
        <div class="st-tile-text">
          <div class="st-tile-title">${copy('profile_veil')}</div>
          <div class="st-tile-sub">${copy('privacy_workspace_veil_hint')}</div>
        </div>
        <button type="button" id="st-veil-now" class="st-chip-btn">${copy('profile_enable')}</button>
      </div>`
  }

  function appearanceHtml() {
    const state = themeEngine.getState()
    const { themes, activeTheme, customizations } = state
    const { autoDetectColorScheme, preferredLightColorTheme, preferredDarkColorTheme } = state.settings
    const { vars } = compileThemeVars(activeTheme, customizations)
    const preferred = (dark, selected) => `
      <label class="between">
        <span class="text-xs bold">${copy(dark ? 'profile_preferred_dark' : 'profile_preferred_light')}</span>
        <select id="st-pref-${dark ? 'dark' : 'light'}" class="mini-select" style="min-width:0;max-width:62%">
          ${themes.filter(theme => isThemeDark(theme) === dark).map(theme => `
            <option value="${esc(theme.id)}" ${selected === theme.id ? 'selected' : ''}>${esc(themeText(theme))}</option>`).join('')}
        </select>
      </label>`
    return `
      <div class="between" style="padding:2px 4px 0">
        <span class="st-group-label" style="padding:0">${copy('profile_themes')}</span>
        <button type="button" id="st-open-qp" class="btn-link">${copy('profile_quick_pick')}</button>
      </div>
      ${switchTile('id="st-theme-auto"', autoDetectColorScheme, 'profile_auto', 'profile_auto_hint')}
      ${autoDetectColorScheme ? `
        <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:7px">
          ${preferred(false, preferredLightColorTheme)}
          ${preferred(true, preferredDarkColorTheme)}
        </div>` : ''}
      <div class="vsc-theme-grid" style="flex-shrink:0">${themes.map(theme => themeCard(theme, state, esc)).join('')}</div>
      <details class="st-details" id="st-details-tokens">
        <summary>${copy('profile_colors')}</summary>
        <div class="stack-sm" style="gap:4px;padding-top:8px">
          ${COLOR_FIELDS.map(([token, css, key]) => `
            <label class="vsc-token-row">
              <span>${copy(key)} <code class="mono text-xs muted">${esc(token)}</code></span>
              <input type="color" data-vsc-tok="${esc(token)}" class="vsc-color-input" value="${esc(toHex(vars[css]))}" />
            </label>`).join('')}
          ${Object.keys(customizations).length ? `
            <div class="row" style="justify-content:flex-end;padding-top:4px">
              <button type="button" id="st-reset-tokens" class="btn-pill">${copy('profile_reset_colors')}</button>
            </div>` : ''}
        </div>
      </details>
      <details class="st-details" id="st-details-json">
        <summary>${copy('profile_json')}</summary>
        <div class="stack-sm" style="gap:8px;padding-top:9px">
          <div class="text-xs muted">${copy('profile_json_hint')}</div>
          <div class="row-wrap" style="gap:6px">
            <button type="button" id="st-theme-upload" class="st-chip-btn">${copy('profile_json_upload')}</button>
            <input id="st-theme-file" type="file" accept=".json,.jsonc,application/json" class="hidden" />
            <button type="button" id="st-theme-export" class="st-chip-btn">${copy('profile_json_export')}</button>
          </div>
          <textarea id="st-theme-paste" rows="4" class="sa-textarea mono" style="font-size:11.5px" aria-label="${copy('profile_json_paste')}" placeholder="${copy('profile_json_paste')}" spellcheck="false"></textarea>
          <div role="alert" id="st-theme-error" class="text-xs hidden" style="color:var(--pc-danger)"></div>
          <div class="row" style="justify-content:flex-end">
            <button type="button" id="st-theme-apply-json" class="btn-ink-sm">${copy('profile_json_apply')}</button>
          </div>
        </div>
      </details>
      <div class="st-group-label">${copy('profile_reading')}</div>
      <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:9px">
        <div class="st-tile-title">${copy('profile_language')}</div>
        <div class="st-seg">
          ${['system', 'zh', 'en'].map(lang => `<button type="button" data-st-lang="${lang}" aria-pressed="${getLanguageMode() === lang}" class="${getLanguageMode() === lang ? 'active' : ''}">${copy(`profile_lang_${lang}`)}</button>`).join('')}
        </div>
      </div>
      <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:8px">
        <div class="between">
          <label class="st-tile-title" for="st-font-range">${copy('profile_font')}</label>
          <output id="st-font-val" for="st-font-range" class="mono text-xs bold">${prefs.fontSize.toFixed(1)} px</output>
        </div>
        <input id="st-font-range" type="range" min="12" max="22" step="0.5" value="${prefs.fontSize}" class="st-range" />
        <div class="between text-xs muted"><span>${copy('profile_small')}</span><span>${copy('profile_default_size')}</span><span>${copy('profile_large')}</span></div>
      </div>
      <div class="st-group-label">${copy('profile_layout')}</div>
      ${switchTile('data-st-toggle="reduceMotion"', prefs.reduceMotion, 'profile_motion', 'profile_motion_hint')}
      ${switchTile('data-st-toggle="dockCollapsed"', prefs.dockCollapsed, 'profile_collapse', 'profile_collapse_hint')}`
  }

  function renderSettingsModal() {
    const body = settings.querySelector('.st-body')
    const scroll = body?.scrollTop || 0
    const paste = $('st-theme-paste')?.value
    const openDetails = [...settings.querySelectorAll('details[open]')].map(el => el.id)
    const tabs = ['general', 'appearance', 'privacy']
    const selected = tabs.includes(section) ? section : 'general'
    const content = selected === 'appearance' ? appearanceHtml() : selected === 'privacy' ? privacyHtml() : generalHtml()
    settings.innerHTML = `
      ${heading('st', 'profile_settings')}
      <div class="st-tabs">
        ${tabs.map(tab => `<button type="button" data-st-tab="${tab}" class="${selected === tab ? 'active' : ''}" aria-pressed="${selected === tab}">${copy(`profile_${tab}`)}</button>`).join('')}
      </div>
      <div class="st-body" data-section="${selected}">${content}</div>`
    if (body?.dataset.section === selected) {
      for (const id of openDetails) $(id).open = true
      if (paste) $('st-theme-paste').value = paste
      settings.querySelector('.st-body').scrollTop = scroll
    }
  }

  function openSettingsModal(next = 'general') {
    section = next
    renderSettingsModal()
    settingsModal.open()
  }

  function closeSettingsModal() {
    settingsModal.close()
  }

  function notifyThemeCommitted(message) {
    if (settingsModal.visible()) renderSettingsModal()
    if (message) toast(message)
  }

  function importTheme(raw, filename) {
    try {
      const json = checkedThemeJson(raw)
      if (json) {
        const theme = themeEngine.importVSCodeThemeJson(json, filename)
        $('st-theme-paste').value = ''
        notifyThemeCommitted(t('toast_theme_changed', { name: theme.name }))
        return
      }
    } catch {}
    const error = $('st-theme-error')
    error.textContent = t('profile_json_error')
    error.classList.remove('hidden')
  }

  settings.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    const { stTab, stToggle, stLang, stTheme, delTheme } = button.dataset
    if (stTab) {
      section = stTab
      renderSettingsModal()
      settings.querySelector('.st-tabs .active').focus()
    } else if (stToggle === 'dockCollapsed') {
      syncDockCollapsedFromRail(!prefs.dockCollapsed)
      rtCtrl.setDockCollapsed(prefs.dockCollapsed)
    } else if (stToggle) {
      prefs[stToggle] = !prefs[stToggle]
      if (stToggle === 'reduceMotion') applyMotion()
      setChecked(button, prefs[stToggle])
      savePrefs()
    } else if (stLang) {
      setLanguageMode(stLang)
      renderSettingsModal()
      settings.querySelector('.st-seg .active').focus({ preventScroll: true })
    } else if (stTheme) {
      const theme = themeEngine.commitTheme(stTheme)
      notifyThemeCommitted(t('toast_theme_changed', { name: themeText(theme) }))
      settings.querySelector('.vsc-theme-card.active')?.focus({ preventScroll: true })
    } else if (delTheme) {
      themeEngine.removeCustomTheme(delTheme)
      renderSettingsModal()
    } else if (button.id === 'st-close') {
      closeSettingsModal()
    } else if (button.id === 'st-open-profile' || button.id === 'st-open-assistant') {
      openProfileModal(button.id === 'st-open-profile' ? 'me' : 'assistant')
    } else if (button.id === 'st-veil-now') {
      closeSettingsModal()
      showVeil()
    } else if (button.id === 'st-open-qp') {
      closeSettingsModal()
      openThemeQuickPick()
    } else if (button.id === 'st-theme-auto') {
      const state = themeEngine.getState()
      themeEngine.updateSettings({ autoDetectColorScheme: !state.settings.autoDetectColorScheme, colorTheme: state.committedId })
      renderSettingsModal()
      $('st-theme-auto').focus({ preventScroll: true })
    } else if (button.id === 'st-reset-tokens') {
      themeEngine.resetColorCustomizations()
      renderSettingsModal()
    } else if (button.id === 'st-theme-upload') {
      $('st-theme-file').click()
    } else if (button.id === 'st-theme-apply-json') {
      importTheme($('st-theme-paste').value)
    } else if (button.id === 'st-theme-export') {
      const blob = new Blob([themeEngine.exportCurrentThemeJson()], { type: 'application/json' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = `${themeEngine.getActiveTheme().id.replace(/[^\w.-]/g, '-')}-color-theme.json`
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
  })

  settings.addEventListener('input', ({ target }) => {
    if (target.id === 'st-font-range') {
      prefs.fontSize = Number(target.value)
      $('st-font-val').textContent = `${prefs.fontSize.toFixed(1)} px`
      document.documentElement.style.setProperty('--pc-msg-size', `${prefs.fontSize}px`)
    }
    if (target.dataset.vscTok) {
      const [token, , , gradient] = COLOR_FIELDS.find(([key]) => key === target.dataset.vscTok)
      const patch = { [token]: target.value }
      if (gradient) patch[gradient] = target.value
      themeEngine.setColorCustomizations(patch)
    }
  })

  settings.addEventListener('change', async ({ target }) => {
    if (target.id === 'st-font-range') {
      savePrefs()
    } else if (target.id === 'st-theme-file') {
      const file = target.files[0]
      if (!file) return
      target.value = ''
      const text = await file.text().catch(() => '')
      if (target.isConnected) importTheme(text, file.name)
    } else if (target.id === 'st-pref-light' || target.id === 'st-pref-dark') {
      const key = target.id === 'st-pref-light' ? 'preferredLightColorTheme' : 'preferredDarkColorTheme'
      themeEngine.updateSettings({ [key]: target.value })
      renderSettingsModal()
      $(target.id).focus({ preventScroll: true })
    } else if (target.dataset.vscTok) {
      renderSettingsModal()
    }
  })

  function openProfileModal(tab = 'me') {
    if ($('prof-save')?.disabled) return
    if (!draft) draft = { changes: {} }
    draft.tab = tab === 'assistant' ? 'assistant' : 'me'
    renderProfileModal()
    profileModal.open()
    syncDockMe()
  }

  function closeProfileModal() {
    if (!draft) return
    draft = null
    profileModal.close()
    syncDockMe()
  }

  function ownerOptions(p) {
    const initials = p.avatarText || p.name || t('me_short')
    return `
      <div class="st-group-label">${copy('profile_swatches')}</div>
      <div class="st-tile" style="flex-direction:column;align-items:stretch;gap:10px">
        <label class="between">
          <span class="text-xs muted">${copy('profile_initials')}</span>
          <input id="prof-av-text" class="sa-input" style="width:92px;text-align:center;font-weight:700" maxlength="2" value="${esc([...String(initials)].slice(0, 2).join(''))}" />
        </label>
        <div class="prof-swatch-row">
          ${OWNER_SWATCHES.map(([hex, key]) => {
            const active = p.avatarKind !== 'preset' && p.avatarKind !== 'data' && p.avatarColor === hex
            return `<button type="button" data-prof-color="${hex}" class="prof-swatch ${active ? 'active' : ''}" style="background:${hex}" title="${copy(key)}" aria-label="${copy(key)}" aria-pressed="${active}"></button>`
          }).join('')}
        </div>
      </div>
      <div class="st-group-label">${copy('profile_gradients')}</div>
      <div class="prof-preset-grid">
        ${OWNER_PRESETS.map(([id, key]) => {
          const active = p.avatarKind === 'preset' && p.avatarPreset === id
          return `<button type="button" data-prof-preset="${id}" class="prof-preset-btn ${active ? 'active' : ''}" aria-pressed="${active}">
            <span class="avatar-mono avatar-preset-${id}" style="width:32px;height:32px;font-size:13px">${esc([...String(initials)][0])}</span>
            <span class="text-xs">${copy(key)}</span>
          </button>`
        }).join('')}
      </div>`
  }

  function assistantOptions(p) {
    return `<div class="st-group-label">${copy('profile_assets')}</div>
      <div class="prof-asset-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
        ${ASSISTANT_ASSETS.map(([id, key]) => {
          const active = p.assistantAvatarKind !== 'data' && (p.assistantAvatarAsset || ASSISTANT_ASSETS[0][0]) === id
          return `<button type="button" data-prof-asset="${id}" class="prof-asset-btn ${active ? 'active' : ''}" aria-pressed="${active}">
            <img src="/assets/${id}.png" alt="" class="avatar-img" style="width:38px;height:38px" />
            <span style="font-size:11px">${copy(key)}</span>
          </button>`
        }).join('')}
      </div>`
  }

  function renderProfileModal() {
    const p = { ...profile(), ...draft.changes }
    const owner = draft.tab === 'me'
    const prefix = owner ? 'prof-me' : 'prof-pa'
    const avatar = owner ? renderOwnerAvatarHtml : renderAssistantAvatarHtml
    const hasImage = (owner ? p.avatarKind : p.assistantAvatarKind) === 'data'
    const name = owner ? p.name || t('me_short') : p.assistantName || t('profile_default_assistant')
    const fields = owner ? OWNER_FIELDS : ASSISTANT_FIELDS
    const scroll = editor.querySelector('.st-body')?.scrollTop || 0
    editor.innerHTML = `
      ${heading('prof', 'profile_heading')}
      <div class="st-tabs">
        <button type="button" data-prof-tab="me" aria-pressed="${owner}" class="${owner ? 'active' : ''}">${copy('profile_owner')}</button>
        <button type="button" data-prof-tab="assistant" aria-pressed="${!owner}" class="${owner ? '' : 'active'}">${copy('profile_assistant')}</button>
      </div>
      <div class="st-body">
        <div class="prof-hero">
          <label class="prof-av-trigger" title="${copy('profile_upload')}">
            <span id="${prefix}-preview">${avatar(p, 72, esc, 'prof-av-shadow')}</span>
            <span class="prof-av-overlay">${copy('profile_replace')}</span>
            <input id="${prefix}-file" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" />
          </label>
          <div style="flex:1;min-width:0">
            <div id="prof-display-name" class="bold truncate" style="font-size:15px">${esc(name)}</div>
            <div class="text-xs muted" style="margin-top:2px">${copy('profile_image_hint')}</div>
            <div class="row-wrap" style="gap:6px;margin-top:9px">
              <button type="button" id="${prefix}-upload-btn" class="btn-ink-sm">${copy('profile_upload')}</button>
              ${hasImage ? `<button type="button" id="${prefix}-remove-img" class="btn-pill" style="padding:4px 10px">${copy(owner ? 'profile_remove_image' : 'profile_restore_asset')}</button>` : ''}
            </div>
          </div>
        </div>
        ${owner ? ownerOptions(p) : assistantOptions(p)}
        <div class="st-group-label">${copy(owner ? 'profile_details' : 'profile_assistant_details')}</div>
        <div class="st-tile prof-fields">
          ${fields.map(([field, id, key, max]) => `
            <label class="prof-field">
              <span>${copy(key)}</span>
              <input id="${id}" data-prof-field="${field}" class="sa-input" style="min-width:0" maxlength="${max}" value="${esc(p[field] || '')}" />
            </label>`).join('')}
        </div>
      </div>
      <div id="prof-error" class="text-xs hidden" role="alert" style="color:var(--pc-danger);padding:4px 20px 10px;overflow-wrap:anywhere"></div>
      <div class="prof-foot">
        <button type="button" id="prof-reset" class="btn-link muted">${copy('profile_reset')}</button>
        <div class="row" style="gap:8px">
          <button type="button" id="prof-cancel" class="btn-pill">${copy('btn_cancel')}</button>
          <button type="button" id="prof-save" class="btn-ink">${copy('profile_save')}</button>
        </div>
      </div>`
    editor.querySelector('.st-body').scrollTop = scroll
  }

  function setBusy(key) {
    const busy = Boolean(key)
    editor.querySelector('.st-body').inert = busy
    editor.querySelector('.st-tabs').inert = busy
    $('prof-reset').disabled = busy
    $('prof-save').disabled = busy
    $('prof-save').textContent = t(key || 'profile_save')
    $('prof-error').classList.add('hidden')
  }

  function profileError(message) {
    setBusy()
    $('prof-error').textContent = message
    $('prof-error').classList.remove('hidden')
  }

  async function saveProfile(reset) {
    const session = draft
    const before = profile()
    const payload = reset ? { reset: true } : session.changes
    if (!Object.keys(payload).length) return closeProfileModal()
    setBusy('profile_saving')
    try {
      const result = await apiPost('/desk/me/identity', payload)
      if (result?.ok === false) {
        if (draft === session) profileError(t('profile_storage_error'))
        return
      }
      await refresh()
      if (draft !== session) return
      const saved = ui.data?.me?.profile
      if (!saved || (!reset && Object.entries(payload).some(([key, value]) => saved[key] !== value))) {
        return profileError(t('profile_storage_error'))
      }
      closeProfileModal()
      if (settingsModal.visible()) {
        const focusId = document.activeElement.id
        renderSettingsModal()
        $(focusId)?.focus()
      }
      if (reset && Object.keys(before).every(key => saved[key] === before[key])) {
        toast(t('profile_unchanged'))
      } else {
        toast(t(reset ? 'profile_reset_done' : 'profile_saved'))
      }
    } catch (error) {
      if (draft === session) profileError(t('profile_save_error', { error: error.message }))
    }
  }

  editor.addEventListener('input', ({ target }) => {
    const { changes } = draft
    const field = target.dataset.profField
    if (field) changes[field] = target.value
    if (field === 'name' || field === 'assistantName') {
      $('prof-display-name').textContent = target.value || t(field === 'name' ? 'me_short' : 'profile_default_assistant')
    }
    if (target.id === 'prof-av-text') {
      changes.avatarText = [...target.value].slice(0, 2).join('')
      if ((changes.avatarKind || profile().avatarKind) === 'data') {
        changes.avatarKind = 'mono'
        changes.avatarDataUrl = ''
        $('prof-me-remove-img')?.remove()
      }
    }
    if (field === 'name' || target.id === 'prof-av-text') {
      const p = { ...profile(), ...changes }
      $('prof-me-preview').innerHTML = renderOwnerAvatarHtml(p, 72, esc, 'prof-av-shadow')
      const initial = [...String(p.avatarText || p.name || t('me_short'))][0]
      editor.querySelectorAll('.prof-preset-btn .avatar-mono').forEach(el => { el.textContent = initial })
    }
  })

  editor.addEventListener('change', async ({ target }) => {
    const file = target.files?.[0]
    if (!file) return
    const session = draft
    const owner = target.id === 'prof-me-file'
    target.value = ''
    setBusy('profile_cropping')
    try {
      const url = await cropAvatar(file)
      if (session !== draft) return
      Object.assign(draft.changes, owner
        ? { avatarKind: 'data', avatarDataUrl: url }
        : { assistantAvatarKind: 'data', assistantAvatarDataUrl: url })
      renderProfileModal()
    } catch (error) {
      if (session === draft) profileError(error.message)
    }
  })

  editor.addEventListener('click', event => {
    const button = event.target.closest('button')
    if (!button) return
    const { profTab, profColor, profPreset, profAsset } = button.dataset
    const { changes } = draft
    if (button.id === 'prof-close' || button.id === 'prof-cancel') return closeProfileModal()
    if (button.id === 'prof-save' || button.id === 'prof-reset') return saveProfile(button.id === 'prof-reset')
    if (button.id === 'prof-me-upload-btn') return $('prof-me-file').click()
    if (button.id === 'prof-pa-upload-btn') return $('prof-pa-file').click()
    if (profTab) {
      draft.tab = profTab
      renderProfileModal()
      editor.querySelector('.st-body').scrollTop = 0
      editor.querySelector('.st-tabs .active').focus()
      return
    }
    if (profColor || profPreset || button.id === 'prof-me-remove-img') {
      changes.avatarKind = profPreset ? 'preset' : 'mono'
      changes.avatarDataUrl = ''
      if (profColor) changes.avatarColor = profColor
      if (profPreset) changes.avatarPreset = profPreset
    } else if (profAsset || button.id === 'prof-pa-remove-img') {
      changes.assistantAvatarKind = 'asset'
      changes.assistantAvatarDataUrl = ''
      if (profAsset) changes.assistantAvatarAsset = profAsset
    }
    renderProfileModal()
    editor.querySelector('.st-body button.active')?.focus({ preventScroll: true })
  })

  $('btn-dock-me').addEventListener('click', () => openProfileModal())
  $('btn-dock-me').addEventListener('contextmenu', event => {
    event.preventDefault()
    openProfileModal()
  })
  window.addEventListener('blur', () => {
    if (prefs.strictHideOnResign) showVeil()
  })

  return {
    syncDockMe,
    syncDockCollapsedFromRail,
    openSettingsModal,
    closeSettingsModal,
    openProfileModal,
    closeProfileModal,
    notifyThemeCommitted,
    applyInitialDockPref,
  }
}
