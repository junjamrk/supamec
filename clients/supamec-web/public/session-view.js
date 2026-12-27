import { t, isEn } from './i18n.js'

export function whenRevealed(show) {
  const veil = document.getElementById('privacy-veil')
  if (!veil?.open) return show()
  return new Promise(resolve => veil.addEventListener('close', resolve, { once: true }))
    .then(() => whenRevealed(show))
}

const svg = (d, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const GLYPH = {
  git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a4 4 0 0 0-4-4h-2"/>',
  chart: '<path d="M4 19V5M4 19h16M8 15l3-4 3 2 4-6"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13 5l-2 14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  canvas: '<circle cx="6" cy="7" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="13" cy="18" r="2.5"/><path d="M8.3 8.2 11.5 16M15.9 7.5 13.8 15.6M8.5 6.8h7"/>',
  brain: '<path d="M12 6.5V19M9.5 4A3 3 0 0 0 6.6 7.4 3.2 3.2 0 0 0 4.5 12a3.2 3.2 0 0 0 1.9 4.4A3 3 0 0 0 12 17.5M14.5 4a3 3 0 0 1 2.9 3.4A3.2 3.2 0 0 1 19.5 12a3.2 3.2 0 0 1-1.9 4.4A3 3 0 0 1 12 17.5M9.5 4A2.5 2.5 0 0 1 12 6.5 2.5 2.5 0 0 1 14.5 4"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/>',
}

function escapeIconName(name) {
  return String(name).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

export function cliIconHtml(preset, name = '', size = 26, extraClass = '') {
  const chars = Array.from((name || 'C').trim() || 'C')
  const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u.test(chars.slice(0, 2).join(''))
  const shortName = (size <= 18 && hasCjk ? chars[0] : chars.slice(0, 2).join('')).toUpperCase()
  const fontSize = size <= 18 && hasCjk
    ? Math.max(9, Math.round(size * 0.62))
    : Math.max(9, Math.round(size * 0.36))
  name = escapeIconName(name)
  if (preset === 'codex') {
    return `<img src="/sprites/codex-cut.png" alt="${name || 'Codex'}" class="cli-cut-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  if (preset === 'claude') {
    return `<img src="/sprites/claude-cut.png" alt="${name || 'Claude'}" class="cli-cut-img pixel-crisp ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  if (preset === 'opencode') {
    return `<img src="/sprites/opencode-cut.svg" alt="${name || 'OpenCode'}" class="cli-cut-img ${extraClass}" style="width:${size}px;height:${size}px;" draggable="false" />`
  }
  const ch = escapeIconName(shortName)
  return `<span class="cli-custom-glyph ${extraClass}" style="width:${size}px;height:${size}px;font-size:${fontSize}px;">${ch}</span>`
}

export const icon = (key, size) => svg(Object.hasOwn(GLYPH, key) ? GLYPH[key] : GLYPH.gear, size)
export const levels = ['observe', 'draft', 'ask', 'auto_undo', 'silent_auto']
export const levelLabel = level => t('level_' + levels[level])
const scenarios = ['work', 'code', 'github', 'apps']
const counts = count => count ? `<span class="us-quiet-count sx-sec-count">${count}</span>` : ''
const title = id => t('scenario_' + id)
const sectionOf = s => s.kind === 'app' ? 'apps' : s.kind === 'connection' ? 'github' : s.scenario
const label = name => `<div class="side-section-label sx-label">${name}</div>`
const scopeNames = { owner: 'setup_all', work: 'setup_work', run: 'setup_run', none: 'setup_none' }
export const scopeName = id => t(scopeNames[id] ?? 'setup_none')
export const localized = value => Array.isArray(value) ? value[isEn() ? 1 : 0] : value

export const pill = (html, tone = '') => `<span class="mec-hud-pill"><span class="mec-hud-dot ${tone}"></span><span>${html}</span></span>`
export const side = (name, body) => `<section class="sx-side-card"><h4>${name}</h4>${body}</section>`
export const group = (name, note = '') => `<div class="sx-group-title">${name}${note ? `<span>${note}</span>` : ''}</div>`
export const badge = (cls, text) => `<span class="badge ${cls}">${text}</span>`
export const item = ({ title, badge = '', desc = '', meta = '', actions = '' }) => `
  <div class="sx-item">
    <div class="sx-item-title">${badge}${title}</div>
    ${desc ? `<div class="sx-item-desc">${desc}</div>` : ''}
    ${meta ? `<div class="sx-item-meta">${meta}</div>` : ''}
    ${actions ? `<div class="sx-item-act">${actions}</div>` : ''}
  </div>`

export function frame(hud, stream, bar, inspector) {
  const hidden = Boolean(globalThis.__supamecInspectorHidden)
  return `<div class="sx-app ${inspector ? (hidden ? 'inspector-hidden' : '') : 'single'}" data-sx-app>
    <div class="mec-core-stage sx-stage">
      <div class="mec-live-hud">${hud}</div>
      <div class="mec-stream-scroll"><div class="mec-stream-inner sx-rise">${stream}</div></div>
      ${bar}
    </div>
    ${inspector ? `<aside class="sx-inspector sx-rise">${inspector}</aside>` : ''}
  </div>`
}

export function chiefSetupId(ws) {
  if (ws.chief?.specId) return ws.chief.specId
  // An unbound preset is display-only. Never infer the Chief from another assistant's ID.
  const preset = ws.setups?.mec
  return preset && !preset.spec ? 'mec' : null
}

export function setupButton(id, esc) {
  if (!id) return ''
  return `<button class="btn-pill sx-setup-btn" data-sx-setup="${esc(id)}">${icon('gear', 13)}<span>${t('setup_title')}</span></button>`
}

export function levelControl({ key, label, inherit, value, fallback, esc, choices = levels }) {
  const level = value ?? fallback
  const position = choices.indexOf(levels[level])
  const follows = inherit && value == null
  return `<div class="sx-eager ${follows ? 'following' : ''}" data-sx-eager="${esc(key)}" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="${choices.length - 1}" aria-valuenow="${position}" aria-valuetext="${levelLabel(level)}" aria-label="${esc(label)}">
    <span class="sx-eager-label">${esc(label)}</span>
    <span class="sx-eager-track">
      ${choices.map((name, i) => `<button tabindex="-1" class="sx-eager-seg ${i <= position ? 'on' : ''} ${i === position ? 'head' : ''}" data-sx-level="${levels.indexOf(name)}" title="${levelLabel(levels.indexOf(name))}：${t('hint_' + name)}"></button>`).join('')}
    </span>
    <span class="sx-eager-value">${levelLabel(level)}${follows ? ` · ${t('level_default')}` : ''}</span>
    ${inherit && !follows ? `<button class="sx-eager-reset" data-sx-eager-reset="${esc(key)}" title="${t('level_reset')}">↺</button>` : ''}
  </div>`
}

function marker(row) {
  if (row.muted) return ''
  if (row.attention === 'needs') return `<span class="count-pill">${Number(row.count) || 1}</span>`
  if (row.attention === 'undoable') return '<span class="sx-undo-ring"></span>'
  if (row.attention === 'suggest') return '<span class="us-quiet-dot"></span>'
  if (row.attention === 'working') return '<span class="led-dot purple"></span>'
  return ''
}

function platBadge(s) {
  const src = String(localized(s.source) || s.sourceId || '').toLowerCase()
  if (src.includes('飞书') || src.includes('feishu') || src.includes('lark')) return '<span class="us-plat-badge p-lark" title="Feishu">飞</span>'
  if (src.includes('slack')) return '<span class="us-plat-badge p-slack" title="Slack">S</span>'
  if (s.kind === 'connection' || src.includes('github') || src.includes('@')) return '<span class="us-plat-badge p-git" title="GitHub">G</span>'
  if (src.includes('telegram')) return '<span class="us-plat-badge p-lark" title="Telegram">T</span>'
  if (src.includes('微信') || src.includes('wechat') || src.includes('wecom')) return '<span class="us-plat-badge p-app" title="WeChat">微</span>'
  if (src.includes('钉钉') || src.includes('dingtalk')) return '<span class="us-plat-badge p-lark" title="DingTalk">钉</span>'
  if (s.kind === 'app' || src.includes('场景')) return '<span class="us-plat-badge p-app" title="App">✦</span>'
  return ''
}

export function detailStatus(s) {
  if (s.loading) return `<p role="status" class="text-xs muted">${t('tree_loading')}</p>`
  if (s.failed) return `<div role="alert">${t('tree_failed')} <button class="btn-link" data-sx-retry>${t('tree_retry')}</button></div>`
  return ''
}

export function sessionLinks(ctx, label, links) {
  const list = (links ?? []).map(link => {
    const target = ctx.ws.sessions.find(other => other.id === link.id)
    const open = target ? `<button type="button" class="btn-link" data-sx-session="${ctx.esc(target.id)}">${t('conv_open_link')}</button>` : ''
    return `<li><span>${ctx.text(link.title ?? target?.name ?? link.id)}</span>${open}</li>`
  }).join('')
  return list ? side(label, `<ul class="sx-links">${list}</ul>`) : ''
}

export function sessionHeader({ text, avatar }, s, sub, right = '') {
  const en = isEn()
  const inspectorToggle = `<button type="button" class="btn-pill" data-us-inspector-toggle title="${en ? 'Toggle Context Inspector (⌘I)' : '展开或收起右侧上下文栏 (⌘I)'}">${icon('panel', 13)}<span>${en ? 'Inspector' : '上下文'}</span><kbd class="us-kbd">⌘I</kbd></button>`
  return `<div class="row">
    ${avatar(s, 40)}
    <div>
      <div class="row" style="gap:8px">
        <h1 class="stage-title">${text(s.name)}</h1>
        ${s.source ? `<span class="badge badge-neutral">${text(s.source)}</span>` : ''}
      </div>
      <div class="text-xs muted">${sub}</div>
    </div>
  </div>
  <div class="row-wrap sx-head-right">${right}${inspectorToggle}</div>`
}

export function coalesceWorktreeRows(worktrees = [], currentRoute = '') {
  const byKey = new Map()
  for (const s of worktrees) {
    const sortedRuns = Array.isArray(s.runIds) && s.runIds.length
      ? [...new Set(s.runIds)].sort().join('\0')
      : ''
    const key = sortedRuns
      ? `runs:${Boolean(s.remote)}:${s.repository ?? ''}:${sortedRuns}`
      : `id:${s.id}`
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, s)
      continue
    }
    const sIsRoute = currentRoute === 'view:' + s.id
    const prevIsRoute = currentRoute === 'view:' + prev.id
    const preferS = sIsRoute || (!prevIsRoute && (
      (!s.muted && s.attention === 'needs' && !(!prev.muted && prev.attention === 'needs')) ||
      ((s.updatedAt ?? 0) > (prev.updatedAt ?? 0))
    ))
    const winner = preferS ? s : prev
    const other = preferS ? prev : s
    const execById = new Map()
    for (const ex of [...(winner.executions ?? []), ...(other.executions ?? [])]) {
      if (ex?.id && !execById.has(ex.id)) execById.set(ex.id, ex)
    }
    byKey.set(key, {
      ...winner,
      executions: execById.size ? [...execById.values()] : (winner.executions ?? []),
    })
  }
  return [...byKey.values()]
}

/** `assistantIcon(specId)` draws the CLI icon of the assistant working in a code session. */
export function scenarioList(ctx, worktrees, assistantIcon) {
  const { ui, ws, state, esc, text, avatar } = ctx
  const dedupedWorktrees = coalesceWorktreeRows(worktrees, ui.route)
  const en = isEn()

  const row = s => {
    const active = ui.route === 'view:' + s.id
    return `<button class="side-row sx-row us-clean-row ${active ? 'active' : ''}" data-sx-session="${esc(s.id)}">
      ${active ? '<span class="side-bar"></span>' : ''}
      <span class="us-av-wrap">${avatar(s, 36)}${platBadge(s)}</span>
      <div class="side-body">
        <div class="between"><span class="side-title">${text(s.name)}</span>${marker(s)}</div>
        <div class="side-sub truncate ${s.attention === 'undoable' ? 'sx-auto' : ''}">${text(s.sub || s.source)}</div>
      </div>
    </button>`
  }

  // One row per worktree (07 §3), drawn like the prototype's code rows: status light, title, assistant · host · branch.
  function treeRow(s) {
    const active = ui.route === 'view:' + s.id || s.executions.some(e => ui.route === 'session:' + e.id)
    const blocked = !s.muted && s.attention === 'needs'
    const latest = s.executions.reduce((a, b) => (!a || b.updatedAt > a.updatedAt ? b : a), null)
    const light = { blocked: 'amber', working: 'purple', done: 'green' }[blocked ? 'blocked' : latest?.status] ?? 'gray'
    const branch = latest?.branch
    const diff = latest?.diffStat
    return `<button data-sx-session="${esc(s.id)}" class="side-sess-row ${active ? 'active' : ''} ${blocked ? 'is-blocked' : ''}">
      ${active ? '<span class="side-bar"></span>' : ''}
      <span class="led-dot ${light}" style="flex-shrink:0;margin-top:5px"></span>
      <div class="side-body">
        <div class="between" style="gap:4px"><span class="side-sess-title truncate">${text(s.name)}</span>${blocked ? '<span class="count-pill">1</span>' : ''}</div>
        <div class="side-sess-meta">
          ${assistantIcon(s.foregroundSpecId ?? latest?.specId)}
          <span class="mono truncate">${esc(s.remote ? 'remote' : 'local')}${branch ? ' · ' + esc(branch) : ''}</span>
          ${diff ? `<span class="mono diff-micro">+${Number(diff.additions)} -${Number(diff.deletions)}</span>` : ''}
        </div>
      </div>
    </button>`
  }
  const urgentSessions = ws.sessions.filter(s =>
    !['superagent', 'assistant', 'brain', 'worktree'].includes(s.kind) &&
    !s.muted &&
    (s.attention === 'needs' || s.attention === 'undoable')
  )
  const urgentTrees = dedupedWorktrees.filter(tItem => !tItem.muted && tItem.attention === 'needs')
  const urgentItems = [...urgentSessions, ...urgentTrees]
  const urgentIds = new Set(urgentItems.map(item => item.id))
  const focusBlockHtml = urgentItems.length ? `<div class="us-focus-group">
    <div class="us-focus-head">
      <span>${en ? 'NEEDS ATTENTION' : '待你处理'}</span>
      <span class="count-pill">${urgentItems.length}</span>
    </div>
    <div class="stack-sm" style="gap:3px">
      ${urgentItems.map(s => s.kind === 'worktree' ? treeRow(s) : row(s)).join('')}
    </div>
  </div>` : ''

  const repo = s => s.repository ?? t('session_workspace')
  const treeList = trees => trees.length ? '<div class="sx-repositories">' + [...Map.groupBy(trees, repo)].map(([name, entries]) => `
    <div class="sx-codebase">${icon('code', 13)}<span>${esc(name)}</span></div>
    <div class="sx-nest">${entries.map(treeRow).join('')}</div>`).join('') + '</div>' : ''
  const section = id => {
    const closed = state.collapsed.has(id)
    const rows = ws.sessions.filter(s => sectionOf(s) === id && !['superagent', 'assistant', 'brain'].includes(s.kind) && !urgentIds.has(s.id))
    const remainingTrees = dedupedWorktrees.filter(tItem => !urgentIds.has(tItem.id))
    const forKind = kind => {
      const subset = rows.filter(s => s.kind === kind)
      return subset.length ? subset.map(row).join('') : ''
    }
    const counter = rows.reduce((n, s) => n + (!s.muted && s.attention === 'needs' ? (Number(s.count) || 1) : 0), 0)
      + (id === 'code' ? remainingTrees.filter(s => s.status === 'blocked').length : 0)
    const peopleHtml = id === 'work' ? forKind('person') : ''
    const groupsHtml = id === 'work' ? forKind('group') : ''
    const body = id === 'work'
      ? (peopleHtml ? label(t('people')) + peopleHtml : '') + (groupsHtml ? label(t('groups')) + groupsHtml : '')
      : id === 'code' ? treeList(remainingTrees) : rows.map(row).join('')
    if (id === 'work' && !rows.length || !body) return ''
    return `<button class="sx-sec ${closed ? 'closed' : ''}" data-sx-collapse="${id}" aria-expanded="${!closed}">
      <span class="sx-chev">▾</span><span>${title(id)}</span>${counts(counter)}
    </button>
    <div class="sx-sec-body ${closed ? 'hidden' : ''}">${body}</div>`
  }

  const active = ui.route === 'brain'
  const tidied = ws.brain.summary.tidied
  const brain = ws.sessions.find(s => s.kind === 'brain')
  return `<button class="us-nav-row sx-brain-card ${active ? 'active' : ''}" data-sx-session="${esc(brain?.id ?? 'brain')}">
    ${active ? '<span class="side-bar"></span>' : ''}
    <span class="us-nav-ico">${icon('brain', 16)}</span>
    <span class="us-nav-title">${t('brain_home')}</span>
    <span class="us-nav-meta" style="color:var(--pc-green)">${brain && !brain.muted && brain.attention !== 'quiet' ? marker(brain) : tidied ? t('brain_tidied', { n: Number(tidied) }) : ''}</span>
  </button>
  ${focusBlockHtml}
  <div class="sx-list">${scenarios.map(section).join('')}
    <button class="sx-add" data-sx-settings-open="market">${icon('plus', 14)} ${t('add_scenario')}</button>
  </div>`
}
