// PROTOTYPE overlay: throwaway, not production. Loaded by the hook prototype/server.ts appends to the real app.js.
//
// Question: how should the real shell present isomorphic sessions (one entry on the left, its app on the right)
// while keeping what already works: the animated dock, the living hero card, the clue canvas, drag-to-dispatch?
//
// The real client keeps rendering everything it already renders. This overlay only:
//   1. regroups the sidebar under the hero and clue cards into sessions, in three variants (?variant=A|B|C)
//   2. adds the right-hand apps the real client does not have yet: person, group, GitHub, a pack-supplied app
//   3. adds the eagerness bar (how proactive the twin is), global on the home screen and per session
// Variants:  A 分组 by scenario   B 筛选 one attention-ordered list with scenario chips   C 焦点 now / everything else

import { sampleWorktree } from './worktree-sample.js'
import { releasePage } from './release.js'
import { showDemoLimits } from './turn-limits.js'
import { replySuggestion } from './reply-suggestions.js'

// 已启动的原型服务器可能仍在引用旧版入口名。只在它读取入口参数时提供占位。
const previousHook = ['tx', 'meCtrl', 'roomAvatar'].filter(name => !(name in globalThis))
for (const name of previousHook) globalThis[name] = null

let app
const params = new URLSearchParams(location.search)
const VARIANTS = { A: ['分组', 'By scenario'], B: ['筛选', 'Filter chips'], C: ['焦点', 'Focus first'] }
const sx = {
  variant: Object.hasOwn(VARIANTS, (params.get('variant') || '').toUpperCase()) ? params.get('variant').toUpperCase() : 'A', // A is the layout the owner chose (2026-12-17), replacing the earlier pick of B
  scenario: 'all', // variant B
  collapsed: new Set(), // variant A
  levels: { global: 2 }, // eagerness per session id; 'global' is the default for everything
  brainTab: 'you', // which part of the brain is open
  skillSrc: 'all', // source filter on the skills list
  setup: null, // id of the assistant whose setup sheet is open
  settingsTab: 'market', // which part of settings and market is open
  treeDrafts: new Map(), savingTrees: new Set(),
  release: { view: params.get('view') === 'board' ? 'board' : 'table', owner: '', ascending: true },
  scopes: {}, // memory scope chosen per assistant in the setup sheet
}
const L = (zh, en) => (app.isEn() ? en : zh)
const T = (pair) => (Array.isArray(pair) ? L(pair[0], pair[1]) : pair)

// The eagerness scale is the autonomy scale, drawn as one bar instead of a menu.
const EAGER = [
  [['只看', 'Observe'], ['只留意，不起草', 'Notices only, drafts nothing']],
  [['拟稿', 'Draft'], ['写好草稿，由你来发', 'Writes a draft; you send it']],
  [['询问', 'Ask'], ['写好后问你，你点头才发', 'Writes it and sends after you approve']],
  [['自动 · 可撤回', 'Auto with undo'], ['发出前留 60 秒撤回', 'Sends after a 60-second undo window']],
  [['静默自动', 'Silent auto'], ['直接发，事后汇报', 'Sends at once, reports afterwards']],
]

const SCENARIOS = [
  { id: 'work', name: ['工作', 'Work'] },
  { id: 'code', name: ['代码', 'Code'] },
  { id: 'github', name: ['GitHub', 'GitHub'] },
  { id: 'apps', name: ['应用', 'Apps'] },
]

// Sessions the real client has no data for yet. Rooms with an id from the demo data reuse its avatars.
const SESSIONS = [
  { id: 'oc_demo_lin', scenario: 'work', kind: 'person', name: ['小林', 'Xiao Lin'], source: ['飞书', 'Feishu'], attention: 'needs', count: 1, level: null,
    sub: ['问了你两件事 · 回复已拟好', 'Asked you two things · reply drafted'], role: ['发布负责人', 'Release owner'] },
  { id: 'oc_demo_zhou', scenario: 'work', kind: 'person', name: ['小周', 'Xiao Zhou'], source: ['飞书', 'Feishu'], attention: 'suggest', level: null,
    sub: ['等你看灰度发布单 · 49 小时', 'Waiting on the rollout sheet · 49 h'], role: ['测试负责人', 'QA lead'] },
  { id: 'sl_chen', scenario: 'work', kind: 'person', name: ['陈默', 'Chen Mo'], source: ['Slack', 'Slack'], attention: 'auto', level: 3, color: '#0f766e',
    sub: ['分身已回复 · 0:42 内可撤回', 'Twin replied · undo within 0:42'], role: ['运营', 'Operations'] },
  { id: 'tg_zhao', scenario: 'work', kind: 'person', name: ['赵宁', 'Zhao Ning'], source: ['Telegram', 'Telegram'], attention: 'quiet', level: null, color: '#b45309',
    sub: ['昨天 · 没有待办', 'Yesterday · nothing open'], role: ['外部顾问', 'Outside consultant'] },
  { id: 'oc_demo_group', scenario: 'work', kind: 'group', name: ['发布 A 工作群', 'Release A group'], source: ['飞书 · 238 人', 'Feishu · 238 people'], attention: 'suggest', level: 0,
    sub: ['你承诺周四给灰度结论', 'You promised a rollout call by Thursday'] },
  { id: 'gh', scenario: 'github', kind: 'github', name: ['GitHub', 'GitHub'], source: ['已连接 · @you', 'Connected · @you'], attention: 'needs', count: 3, glyph: 'git',
    sub: ['3 个评审等你 · 1 个 CI 失败', '3 reviews waiting · 1 CI failing'] },
  { id: 'release', scenario: 'apps', kind: 'app', name: ['发布 A 清单', 'Release A checklist'], source: ['本地样例', 'Local sample'], attention: 'quiet', glyph: 'list',
    sub: ['表格和看板 · 共 6 项', 'Table and board · 6 tasks'] },
  { id: 'trade', scenario: 'apps', kind: 'app', name: ['模拟交易', 'Paper trading'], source: ['第三方场景包', 'Third-party pack'], attention: 'suggest', glyph: 'chart',
    sub: ['建议一笔模拟单 · 等你批准', 'Proposes a paper order · awaiting approval'] },
]
const sessionById = (id) => SESSIONS.find((s) => s.id === id) ?? app.ui.data?.workspace.sessions.find(s => s.kind === 'worktree' && s.id === id)
const RANK = { needs: 0, auto: 1, suggest: 2, working: 3, quiet: 4 }

const svg = (d, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const GLYPH = {
  git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a4 4 0 0 0-4-4h-2"/>',
  list: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18M9 9v11M3 14.5h18"/>',
  chart: '<path d="M4 19V5M4 19h16M8 15l3-4 3 2 4-6"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13 5l-2 14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  canvas: '<circle cx="6" cy="7" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="13" cy="18" r="2.5"/><path d="M8.3 8.2 11.5 16M15.9 7.5 13.8 15.6M8.5 6.8h7"/>',
  brain: '<path d="M12 6.5V19M9.5 4A3 3 0 0 0 6.6 7.4 3.2 3.2 0 0 0 4.5 12a3.2 3.2 0 0 0 1.9 4.4A3 3 0 0 0 12 17.5M14.5 4a3 3 0 0 1 2.9 3.4A3.2 3.2 0 0 1 19.5 12a3.2 3.2 0 0 1-1.9 4.4A3 3 0 0 1 12 17.5M9.5 4A2.5 2.5 0 0 1 12 6.5 2.5 2.5 0 0 1 14.5 4"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
}

// ---------- eagerness bar ----------

function eagerBar(key, { label, inherit = false } = {}) {
  const own = sx.levels[key]
  const level = own ?? sx.levels.global
  const following = inherit && own == null
  return `
    <div class="sx-eager ${following ? 'following' : ''}" data-sx-eager="${key}" role="slider" aria-valuemin="0" aria-valuemax="4" aria-valuenow="${level}" aria-label="${label}">
      <span class="sx-eager-label">${label}</span>
      <span class="sx-eager-track">
        ${EAGER.map((e, i) => `<button class="sx-eager-seg ${i <= level ? 'on' : ''} ${i === level ? 'head' : ''}" data-sx-level="${i}" title="${T(e[0])}：${T(e[1])}"></button>`).join('')}
      </span>
      <span class="sx-eager-value">${T(EAGER[level][0])}${following ? ` · ${L('跟随总表', 'follows the default')}` : ''}</span>
      ${inherit && !following ? `<button class="sx-eager-reset" data-sx-eager-reset="${key}" title="${L('恢复为跟随总表', 'Go back to following the default')}">↺</button>` : ''}
    </div>`
}

function bindEager(root) {
  root.querySelectorAll('[data-sx-eager]').forEach((bar) => {
    const key = bar.dataset.sxEager
    bar.querySelectorAll('[data-sx-level]').forEach((seg) => {
      seg.onclick = () => { sx.levels[key] = Number(seg.dataset.sxLevel); app.renderAll() }
    })
    const reset = bar.querySelector('[data-sx-eager-reset]')
    if (reset) reset.onclick = () => { delete sx.levels[key]; app.renderAll() }
  })
}

// ---------- sidebar ----------

function sessionAvatar(s, size = 40) {
  const room = app.ui.data?.chats?.items?.find((r) => r.id === s.id)
  if (room) return app.avatarHtml({ label: room.name, color: s.color }, size)
  if (s.glyph) return `<span class="sx-glyph" style="width:${size}px;height:${size}px">${svg(GLYPH[s.glyph], Math.round(size * 0.48))}</span>`
  return `<span class="avatar-mono" style="width:${size}px;height:${size}px;background:${s.color || '#264673'};font-size:${Math.round(size * 0.4)}px">${app.esc(T(s.name).slice(0, 1))}</span>`
}

function marker(s) {
  if (s.attention === 'needs') return `<span class="count-pill">${s.count || 1}</span>`
  if (s.attention === 'auto') return '<span class="sx-undo-ring" title="60s"></span>'
  if (s.attention === 'suggest') return '<span class="dot-purple"></span>'
  return ''
}

function sessionRow(s, { tag = false } = {}) {
  const active = app.ui.route === `sx:${s.id}`
  return `
    <button class="side-row sx-row ${active ? 'active' : ''}" data-sx-session="${s.id}">
      ${active ? '<span class="side-bar"></span>' : ''}
      ${sessionAvatar(s)}
      <div class="side-body">
        <div class="between"><span class="side-title">${app.esc(T(s.name))}</span>${marker(s)}</div>
        <div class="side-sub ${s.attention === 'auto' ? 'sx-auto' : ''}">${tag ? `<span class="sx-tag">${app.esc(T(SCENARIOS.find((c) => c.id === s.scenario).name))}</span>` : `<span class="sx-src">${app.esc(T(s.source))}</span>`}${app.esc(T(s.sub))}</div>
      </div>
    </button>`
}

const label = (text, extra = '') => `<div class="side-section-label sx-label">${text}${extra}</div>`
const codeSlot = () => '<div data-sx-code-slot></div>'
const of = (scenario, pred = () => true) => SESSIONS.filter((s) => s.scenario === scenario && pred(s))
const needs = (scenario) => of(scenario, (s) => s.attention === 'needs').reduce((n, s) => n + (s.count || 1), 0)

function scenarioBlock(id) {
  if (id === 'work') {
    return label(L('人', 'People')) + of('work', (s) => s.kind === 'person').map((s) => sessionRow(s)).join('') +
      label(L('群', 'Groups')) + of('work', (s) => s.kind === 'group').map((s) => sessionRow(s)).join('')
  }
  if (id === 'code') return codeSlot()
  return of(id).map((s) => sessionRow(s)).join('')
}

function listA(codeBlocked) {
  // One collapsible section per scenario.
  return SCENARIOS.map((sc) => {
    const closed = sx.collapsed.has(sc.id)
    const n = sc.id === 'code' ? codeBlocked : needs(sc.id)
    return `
      <button class="sx-sec ${closed ? 'closed' : ''}" data-sx-collapse="${sc.id}">
        <span class="sx-chev">▾</span><span>${T(sc.name)}</span>${n ? `<span class="count-pill sx-sec-count">${n}</span>` : ''}
      </button>
      <div class="sx-sec-body ${closed ? 'hidden' : ''}">${scenarioBlock(sc.id)}</div>`
  }).join('')
}

function chips(codeBlocked) {
  const all = [{ id: 'all', name: ['全部', 'All'] }, ...SCENARIOS]
  return `<div class="sx-chips">${all.map((sc) => {
    const n = sc.id === 'all' ? 0 : sc.id === 'code' ? codeBlocked : needs(sc.id)
    return `<button class="sx-chip ${sx.scenario === sc.id ? 'on' : ''}" data-sx-scenario="${sc.id}">${T(sc.name)}${n ? `<i>${n}</i>` : ''}</button>`
  }).join('')}</div>`
}

function listB(codeBlocked) {
  // One list ordered by attention; chips narrow it to a scenario.
  const pick = SESSIONS.filter((s) => sx.scenario === 'all' || s.scenario === sx.scenario).sort((a, b) => RANK[a.attention] - RANK[b.attention])
  const showCode = sx.scenario === 'all' || sx.scenario === 'code'
  const urgent = pick.filter((s) => RANK[s.attention] <= 1).map((s) => sessionRow(s, { tag: sx.scenario === 'all' })).join('')
  const rest = pick.filter((s) => RANK[s.attention] > 1).map((s) => sessionRow(s, { tag: sx.scenario === 'all' })).join('')
  return chips(codeBlocked) + urgent + (showCode ? codeSlot() : '') + rest
}

function listC() {
  // What needs you now on top; every scenario folded underneath.
  const now = SESSIONS.filter((s) => RANK[s.attention] <= 2).sort((a, b) => RANK[a.attention] - RANK[b.attention])
  const later = SESSIONS.filter((s) => RANK[s.attention] > 2)
  return label(L('现在', 'Now'), `<span class="sx-label-note">${L('等你、可撤回、建议', 'waiting, undoable, suggested')}</span>`) +
    now.map((s) => sessionRow(s, { tag: true })).join('') + codeSlot() +
    label(L('其余会话', 'Everything else')) + later.map((s) => sessionRow(s, { tag: true })).join('')
}

function renderSidebar() {
  // The separate "Me" space is gone: whatever still routes to it lands in the brain.
  if (app.ui.route === 'me') { app.ui.route = 'sx:brain'; app.renderAll(); return }
  app.original.renderSidebar()
  const box = app.$('sidebar-scroll')
  if (!box || !app.ui.data) return
  const hero = box.querySelector('#mec-hero-card')
  const desk = box.querySelector('.mec-desk-secondary-card')
  const repositories = box.querySelector('.sx-repositories')
  const codeBlocked = box.querySelectorAll('.side-sess-row.is-blocked').length
  ;[...box.children].forEach((child) => { if (child !== hero && child !== desk) child.remove() })

  // The task card becomes the way into the clue canvas.
  if (desk) {
    const title = desk.querySelector('.side-title')
    if (title) title.textContent = L('线索与待办', 'Clues and tasks')
    const icon = desk.querySelector('.icon-circle-purple')
    if (icon) icon.innerHTML = svg(GLYPH.canvas, 18)
  }

  // The assistant's card shows what it has for you. Memory and skills are not its own: they moved to the brain.
  const heroChips = hero?.querySelector('.mec-hero-shortcuts')
  if (heroChips) {
    const waiting = app.ui.data.episodes.filter((e) => e.status === 'pending').length
    heroChips.innerHTML = `
      <span class="mec-hero-chip sx-hero-chip"><b>${waiting}</b> ${L('需要你', 'need you')}</span>
      <span class="mec-hero-chip sx-hero-chip"><b>2</b> ${L('建议', 'suggested')}</span>
      <span class="mec-hero-chip sx-hero-chip">${L('简报 13:30', 'Briefing 13:30')}</span>`
  }

  // Third pinned entry: the brain. It belongs to the owner and every assistant reads it.
  if (desk) {
    const active = app.ui.route === 'sx:brain'
    desk.insertAdjacentHTML('afterend', `
      <button class="pinned-card mec-desk-secondary-card sx-brain-card ${active ? 'active' : ''}" data-sx-session="brain">
        ${active ? '<span class="side-bar"></span>' : ''}
        <span class="icon-circle-purple">${svg(GLYPH.brain, 19)}</span>
        <div class="side-body">
          <div class="between"><span class="side-title">${L('大脑', 'Brain')}</span><span class="text-xs bold" style="color:var(--pc-green)">${L('昨夜整理 3 处', '3 tidied overnight')}</span></div>
          <div class="side-sub">${L('关于你 · 知识 · 技能，所有助手共用', 'You · knowledge · skills, shared by all')}</div>
        </div>
      </button>`)
  }

  const body = sx.variant === 'A' ? listA(codeBlocked) : sx.variant === 'B' ? listB(codeBlocked) : listC()
  box.insertAdjacentHTML('beforeend', `<div class="sx-list sx-variant-${sx.variant}">${body}
    <button class="sx-add" data-sx-settings-open="market">${svg(GLYPH.plus, 14)} ${L('接入一个场景或来源', 'Add a scenario or source')}</button></div>`)

  if (repositories) {
    for (const row of repositories.querySelectorAll('[data-sx-session]')) {
      row.classList.toggle('active', app.ui.route === 'sx:' + row.dataset.sxSession)
    }
    box.querySelector('[data-sx-code-slot]')?.replaceWith(repositories)
  }

  if (app.ui.route === 'sx:release') box.querySelector('.sx-row.active')?.scrollIntoView({ block: 'center' })
  bindLinks(box)
  box.querySelectorAll('[data-sx-collapse]').forEach((el) => {
    el.onclick = event => { event.stopPropagation(); const id = el.dataset.sxCollapse; sx.collapsed.has(id) ? sx.collapsed.delete(id) : sx.collapsed.add(id); app.renderAll() }
  })
  box.querySelectorAll('[data-sx-scenario]').forEach((el) => {
    el.onclick = () => { sx.scenario = el.dataset.sxScenario; app.renderAll() }
  })
}

// ---------- right-hand apps ----------

const pill = (text, tone = '') => `<span class="mec-hud-pill"><span class="mec-hud-dot ${tone}"></span><span>${text}</span></span>`
const link = (id, text) => `<button class="btn-link" data-sx-session="${id}">${text}</button>`
const bubble = (who, text, me = false) => `<div class="sx-msg ${me ? 'me' : ''}"><div class="sx-msg-meta">${who}</div><div class="sx-bubble">${text}</div></div>`
const side = (title, body) => `<section class="sx-side-card"><h4>${title}</h4>${body}</section>`
const twin = () => `<span class="sx-twin">${app.renderLivingAssistantAvatar(26)}</span>`
const omnibar = (chipsList, placeholder) => `
  <div class="mec-omnibar-wrap"><div class="mec-omnibar">
    <div class="row-wrap">${chipsList.map((c) => `<button class="mec-omni-chip">${c}</button>`).join('')}</div>
    <div class="composer-row"><input type="text" placeholder="${placeholder}" /><button class="send-circle">↑</button></div>
  </div></div>`

function header(s, sub, right = '') {
  return `
    <div class="row">
      ${sessionAvatar(s, 44)}
      <div>
        <div class="row" style="gap:8px">
          <h1 class="stage-title">${app.esc(T(s.name))}</h1>
          <span class="badge badge-neutral">${app.esc(T(s.source))}</span>
          <span class="badge badge-purple">${T(SCENARIOS.find((c) => c.id === s.scenario).name)}</span>
        </div>
        <div class="text-xs muted">${sub}</div>
      </div>
    </div>
    <div class="row-wrap sx-head-right">${right}</div>`
}

function frame(hud, stream, bar, inspector) {
  return `
    <div class="sx-app ${inspector ? '' : 'single'}">
      <div class="mec-core-stage sx-stage">
        <div class="mec-live-hud">${hud}</div>
        <div class="mec-stream-scroll"><div class="mec-stream-inner sx-rise">${stream}</div></div>
        ${bar}
      </div>
      ${inspector ? `<aside class="sx-inspector sx-rise">${inspector}</aside>` : ''}
    </div>`
}

function appPerson(s) {
  const you = L('你', 'You')
  const name = app.esc(T(s.name))
  let stream
  let hud
  if (s.attention === 'auto') {
    hud = `<div class="row-wrap">${pill(L('分身刚替你回了 1 条', 'The twin just replied once for you'), 'amber')}${pill(L('没有未结的事', 'Nothing open'))}</div>`
    stream =
      bubble(`${name} · 15:02`, L('周报模板还是上周那个吗？', 'Is the weekly report template still last week’s?')) +
      bubble(`${L('分身代你', 'Twin, as you')} · 15:02`, L('是的，还是上周那个，链接在频道置顶里。', 'Yes, same as last week; the link is pinned in the channel.'), true) +
      `<article class="mec-focus-card sx-undo-card">
        <div class="between"><div class="row">${twin()}<span class="badge badge-warn">${L('已自动回复', 'Replied automatically')}</span><strong>${L('还能撤回', 'Still undoable')}</strong></div><span class="mono text-xs">0:42</span></div>
        <div class="sx-undo-bar"><span></span></div>
        <div class="text-xs muted">${L('涉及承诺、钱、敏感内容或第一次联系时，不管这里设多高，都会先问你。', 'Commitments, money, sensitive content and first contact always ask you first, whatever this is set to.')}</div>
        <div class="row-wrap"><button class="btn-ink">${L('撤回', 'Undo')}</button><button class="btn-pill">${L('以后这类先问我', 'Ask me first for these')}</button></div>
      </article>`
  } else if (s.attention === 'quiet') {
    hud = `<div class="row-wrap">${pill(L('没有未结的事', 'Nothing open'))}</div>`
    stream = `<div class="mec-fold-card"><span class="muted">${L('上次来往是昨天，没有待办。', 'Last contact was yesterday; nothing is open.')}</span></div>`
    const level = sx.levels[s.id] ?? sx.levels.global
    if (s.id === 'tg_zhao' && level > 0 && level < 4) {
      stream += replySuggestion(app.esc, s.id, [{
        id: 'missed-replies/' + s.id, sessionId: s.id, kind: 'suggestion', session: true,
        title: L('主动程度建议', 'Proactivity suggestion'),
        text: L('这个会话里有 3 次分身没有准备草稿，你随后自己回复了。可以考虑调高这个会话的主动程度。', 'You replied yourself three times when there was no draft. Consider raising proactivity for this conversation.'),
      }])
    }
  } else {
    hud = `<div class="row-wrap">${pill(L('等你 <strong>1</strong> 件', '<strong>1</strong> waiting on you'), 'verm')}${pill(L('你在等 1 件', 'You are waiting on 1'), 'amber')}${pill(L('上次来往 14 分钟前', 'Last contact 14 min ago'))}</div>
      <button class="btn-link" data-sx-canvas>${L('在线索画布中定位 →', 'Locate on the clue canvas →')}</button>`
    stream =
      bubble(`${name} · 14:18`, L('两件事：周报里的发布指标帮我核一下；下周迭代排期你这边能定吗？', 'Two things: can you check the release metrics in the weekly report, and can you settle next week’s iteration plan?')) +
      `<article class="mec-focus-card">
        <div class="between"><div class="row">${twin()}<span class="badge badge-purple">${L('需要你', 'Needs you')}</span><strong>${L('分身把两件事并成一条回复', 'The twin merged both into one reply')}</strong></div><span class="badge badge-green">${L('依据 2 条原文', 'Based on 2 messages')}</span></div>
        <div class="mec-draft-box">
          <div class="between"><span class="text-xs bold">${L('发送至', 'Send to')} · ${name}</span><span class="text-xs muted">${L('可以直接在下面说怎么改', 'Say below how to change it')}</span></div>
          <div>${L('小林，指标和排期我合并一起看。方便的话把最新材料链接发我一下，今天下班前给你明确结论。', 'Xiao Lin, I’ll look at the metrics and the plan together. Send me the latest material if you can; you’ll have a clear answer before end of day.')}</div>
        </div>
        <div class="between">
          <div class="row-wrap"><button class="btn-purple">${L('让分析师先看', 'Let Analyst look first')}</button><button class="btn-pill">${L('语气更委婉', 'Softer tone')}</button><button class="btn-pill" data-sx-drawer>${L('查看原文与上下文', 'See source and context')}</button></div>
          <button class="btn-ink">${L('确认发送 ⌘↵', 'Send ⌘↵')}</button>
        </div>
      </article>
      <div class="mec-fold-card"><div class="row"><span class="badge badge-neutral">${L('你在等', 'Waiting')}</span><strong class="truncate">${L('压测报告', 'Load-test report')}</strong><span class="text-xs muted truncate">· ${L('3 天前说今天给', 'promised for today, 3 days ago')}</span></div><span class="text-xs bold">${L('要不要催一下 ▾', 'Nudge? ▾')}</span></div>`
  }
  const inspector =
    side(L('名片 · 从来往里推导', 'Card · derived from traffic'), `<dl class="sx-kv">
      <dt>${L('来源', 'Source')}</dt><dd>${app.esc(T(s.source))}</dd>
      <dt>${L('角色', 'Role')}</dt><dd>${app.esc(T(s.role))}</dd>
      <dt>${L('回复习惯', 'Reply habit')}</dt><dd>${L('通常 1 小时内回你', 'Usually replies within an hour')}</dd>
      <dt>${L('排序', 'Ranking')}</dt><dd>${L('你最常来往的前 5 位', 'Among your top 5 contacts')}</dd></dl>
      <button class="btn-link sx-card-link" data-sx-brain-open="knowledge">${L('大脑里关于这个人的一页 →', 'This person’s page in the brain →')}</button>`) +
    side(L('关系 · 推导，不用录入', 'Relationships · derived, never entered'), `<p>${L('和你同在发布 A 工作群；常找你要上线决定。', 'Shares the Release A group with you; usually asks you for launch decisions.')}</p>`) +
    side(L('相关会话', 'Linked sessions'), `<ul class="sx-links">
      <li><span>${L('发布 A 工作群', 'Release A group')}</span>${link('oc_demo_group', L('打开', 'Open'))}</li>
      <li><span>GitHub · PR #214</span>${link('gh', L('打开', 'Open'))}</li></ul>`)
  return {
    header: header(s, `${app.esc(T(s.role))} · ${L('同一个人在别的平台是另一个会话', 'the same person on another platform is a separate session')}`,
      eagerBar(s.id, { label: L('对这个人', 'For this person'), inherit: true }) + `<button class="btn-pill">${L('静音', 'Mute')}</button>`),
    body: frame(hud, stream, omnibar([L('@分析师 帮我想想怎么回', '@Analyst help me think this through'), L('对分身耳语（只有你看得到）', 'Whisper to the twin (only you see it)'), L('以后这类自动回', 'Auto-reply to these from now on')],
      L(`回复${T(s.name)}，或者告诉分身怎么改草稿…`, `Reply to ${T(s.name)}, or tell the twin how to change the draft…`)), inspector),
  }
}

function appGroup(s) {
  const hud = `<div class="row-wrap">${pill(L('折叠了 <strong>12</strong> 条无关消息', '<strong>12</strong> unrelated messages folded'))}${pill(L('v2 灰度：等你拍板', 'v2 rollout: your call'), 'verm')}${pill(L('值班换班：已结清', 'On-call swap: settled'))}</div>
    <button class="btn-link" data-sx-canvas>${L('在线索画布中定位 →', 'Locate on the clue canvas →')}</button>`
  const stream =
    bubble(`${L('小林', 'Xiao Lin')} · 14:18`, L('@你 今晚 8 点切 v2 灰度，首轮比例需要你拍板。', '@you v2 rollout at 8 tonight; the first-round ratio is your call.')) +
    `<article class="mec-focus-card sx-suggest">
      <div class="between"><div class="row">${twin()}<span class="badge badge-green">${L('建议', 'Suggestion')}</span><strong>${L('你承诺周四给灰度结论，还剩 1 天', 'You promised a rollout call by Thursday; 1 day left')}</strong></div></div>
      <div class="text-xs muted">${L('要我起草一条进度说明吗？238 人的大群：不管这里设多高，都只会先问你。', 'Shall I draft a progress note? With 238 people it asks you first, whatever this is set to.')}</div>
      <div class="row-wrap"><button class="btn-ink">${L('开始', 'Start')}</button><button class="btn-pill">${L('忽略', 'Dismiss')}</button><button class="btn-pill">${L('30 天内不再提', 'Dismiss for 30 days')}</button></div>
    </article>`
  const inspector =
    side(L('在这个话题里的人', 'People in this thread'), `<ul class="sx-links">
      <li><span>${L('小林', 'Xiao Lin')}</span>${link('oc_demo_lin', L('打开', 'Open'))}</li>
      <li><span>${L('小周', 'Xiao Zhou')}</span>${link('oc_demo_zhou', L('打开', 'Open'))}</li></ul>`) +
    side(L('相关会话', 'Linked sessions'), `<ul class="sx-links"><li><span>GitHub · PR #214</span>${link('gh', L('打开', 'Open'))}</li></ul>`)
  return {
    header: header(s, L('群也是一个会话：有自己的受众规则', 'A group is a session too, with its own audience rules'),
      eagerBar(s.id, { label: L('对这个群', 'For this group'), inherit: true }) + `<button class="btn-pill">${L('静音', 'Mute')}</button>`),
    body: frame(hud, stream, omnibar([L('对分身耳语（只有你看得到）', 'Whisper to the twin (only you see it)'), L('总结我错过了什么', 'Summarise what I missed')], L('在群里发言…', 'Post in the group…')), inspector),
  }
}

function appGithub(s) {
  const rows = [
    ['#214', L('修复会话列表排序', 'Fix session list ordering'), 'supamec', L('小林', 'Xiao Lin'), L('等了 2 天', 'waiting 2 days'), 'badge-green', L('CI 通过', 'CI passing')],
    ['#209', L('大脑适配器换用 MCP', 'Move the brain adapter to MCP'), 'supamec', L('陈默', 'Chen Mo'), L('等了 5 小时', 'waiting 5 h'), 'badge-warn', L('CI 失败', 'CI failing')],
    ['#31', L('更新部署说明', 'Update deploy notes'), 'notes-site', L('赵宁', 'Zhao Ning'), L('等了 1 小时', 'waiting 1 h'), 'badge-green', L('CI 通过', 'CI passing')],
  ]
  const hud = `<div class="row-wrap">${pill(L('<strong>3</strong> 个评审等你', '<strong>3</strong> reviews waiting on you'), 'verm')}${pill(L('1 个 CI 失败', '1 CI failing'), 'amber')}${pill(L('你的 PR 2 个', '2 PRs of yours'))}</div>
    <button class="btn-link" data-sx-canvas>${L('在线索画布中定位 →', 'Locate on the clue canvas →')}</button>`
  const [first, ...rest] = rows
  const stream = `
    <article class="mec-focus-card">
      <div class="between"><div class="row">${twin()}<span class="badge badge-purple">${L('优先', 'First')} ${first[0]}</span><strong>${first[1]}</strong></div><span class="badge ${first[5]}">${first[6]}</span></div>
      <div class="text-xs muted">${first[2]} · ${first[3]} · ${first[4]} · ${L('PR 是这个会话里的内容，不是左边的条目', 'a PR is content inside this session, not an entry on the left')}</div>
      <div class="between">
        <div class="row-wrap"><button class="btn-purple">${L('交给工程师预审', 'Hand to Coder for a pre-review')}</button><button class="btn-pill">${L('看 Diff', 'View diff')}</button><button class="btn-pill">${L('打开工作树', 'Open the worktree')}</button></div>
        <button class="btn-ink">${L('批准', 'Approve')}</button>
      </div>
    </article>
    ${rest.map((r) => `<div class="mec-fold-card"><div class="row"><span class="badge badge-neutral">${r[0]}</span><strong class="truncate">${r[1]}</strong><span class="text-xs muted truncate">· ${r[2]} · ${r[3]} · ${r[4]}</span></div><span class="badge ${r[5]}">${r[6]}</span></div>`).join('')}`
  return {
    header: header(s, L('接入后就是一个会话；和其他来源同一套接入流程', 'Once connected it is one session; the same connect flow as every other source'),
      eagerBar(s.id, { label: L('对 GitHub', 'For GitHub'), inherit: true })),
    body: frame(hud, stream, omnibar([L('@工程师 先看 #209 的 CI', '@Coder look at CI on #209 first'), L('只看等我的', 'Only what waits on me')], L('交代一件 GitHub 上的事…', 'Hand off something on GitHub…')), null),
  }
}

function appPack(s) {
  if (s.id === 'release') return releasePage(s, sx.release, header, frame)
  const hud = `<div class="row-wrap">${pill(L('这块界面由场景包自己提供', 'This surface is supplied by the pack'), 'amber')}${pill(L('运行在沙箱里，只能调用本会话的接口', 'Sandboxed; can call only this session’s API'))}</div>`
  const stream = `
    <div class="sx-webframe">
      <div class="sx-tiles">
        <div class="sx-tile"><b>$10,412</b><span>${L('模拟净值', 'Paper equity')}</span></div>
        <div class="sx-tile"><b>+4.1%</b><span>${L('本月', 'This month')}</span></div>
        <div class="sx-tile"><b>2</b><span>${L('持仓', 'Positions')}</span></div>
      </div>
      <div class="sx-placeholder">${L('图表由场景包自己画，原型里不画', 'The pack draws its own chart here; the prototype does not')}</div>
    </div>
    <article class="mec-focus-card sx-suggest">
      <div class="between"><div class="row">${twin()}<span class="badge badge-green">${L('建议', 'Suggestion')}</span><strong>${L('买入 0.10 BTC（模拟），市价', 'Buy 0.10 BTC (paper) at market')}</strong></div></div>
      <div class="text-xs muted">${L('「下模拟单」是这个场景包带来的一种动作，主动程度由你单独设。', '“Place paper order” is an action this pack brings; you set its eagerness separately.')}</div>
      <div class="between"><div class="row-wrap"><button class="btn-pill">${L('拒绝', 'Reject')}</button></div><button class="btn-ink">${L('批准', 'Approve')}</button></div>
    </article>`
  return {
    header: header(s, L('别人做的场景包：自带界面、工具和动作', 'A pack built by someone else: its own surface, tools and actions'),
      eagerBar(s.id, { label: L('下模拟单', 'Place paper order'), inherit: true })),
    body: frame(hud, stream, omnibar([L('为什么建议这一笔？', 'Why this order?')], L('问这个场景…', 'Ask this scenario…')), null),
  }
}

// ---------- brain: belongs to the owner; the superagent, the twin and every assistant read the same one ----------

const BRAIN_TABS = [['you', ['关于你', 'About you']], ['knowledge', ['知识', 'Knowledge']], ['skills', ['技能', 'Skills']], ['learning', ['学习动态', 'Learning']]]
const SKILL_SOURCES = [
  ['all', ['全部', 'All']], ['shared', ['共享文件夹', 'Shared folder']], ['cli', ['各 CLI 自带', 'From your CLIs']],
  ['repo', ['代码库里的', 'In a codebase']], ['learned', ['学会的', 'Learned']], ['pack', ['场景包带来的', 'From packs']],
]
const SKILLS = [
  { name: 'weekly-report-reply', src: 'learned', where: '~/.agents/skills', who: ['所有助手', 'Every assistant'], desc: ['周报口径类问题怎么回', 'How to answer weekly-report questions'],
    proof: ['来自 6 次相同处理 · 回放 12 个旧案例通过 · 可撤回', 'From 6 identical handlings · passed replay on 12 past cases · undoable'] },
  { name: 'release-checklist', src: 'repo', where: 'supamec/.agents/skills', who: ['supamec 的代码会话', 'Code sessions in supamec'], desc: ['发版前逐项检查并给出结论', 'Walks the pre-release checks and gives a verdict'] },
  { name: 'computer-use', src: 'shared', where: '~/.agents/skills', who: ['所有助手', 'Every assistant'], desc: ['操作没有接口的桌面应用', 'Operates desktop apps that have no API'] },
  { name: 'code-review', src: 'cli', where: '~/.claude/skills', who: ['分析师（Claude Code）', 'Analyst (Claude Code)'], desc: ['按仓库规范审阅改动', 'Reviews a change against the repo’s standards'], share: true },
  { name: 'skill-creator', src: 'cli', where: '~/.codex/skills', who: ['工程师（Codex）', 'Engineer (Codex)'], desc: ['把一段做法写成技能', 'Turns a way of working into a skill'], share: true },
  { name: 'paper-order-rules', src: 'pack', where: ['模拟交易场景包', 'Paper trading pack'], who: ['「模拟交易」会话', 'The Paper trading session'], desc: ['下模拟单前的风控检查', 'Risk checks before a paper order'] },
]
const SRC_BADGE = { shared: 'badge-neutral', cli: 'badge-neutral', repo: 'badge-purple', learned: 'badge-green', pack: 'badge-warn' }

// One shape for every automation: when, who does it, where the result lands.
const AUTOS = [
  { by: 'mec', name: ['简报', 'Briefing'], when: ['每天 09:00 · 13:30 · 18:30', 'Daily 09:00 · 13:30 · 18:30'], to: ['幕僚首页', 'Superagent home'], note: ['没有新事就不出声', 'Silent when nothing is new'] },
  { by: 'mec', name: ['四处看看', 'Look around'], when: ['工作日每 4 小时', 'Weekdays, every 4 h'], to: ['「建议」通道', 'The Suggestions lane'], note: ['只读，不发任何东西', 'Read-only; sends nothing'] },
  { by: 'mec', name: ['夜间整理大脑', 'Brain upkeep'], when: ['每晚 03:00 之后', 'Nightly after 03:00'], to: ['大脑 › 学习动态', 'Brain › Learning'], note: ['每处改动可撤回', 'Every change is undoable'] },
  { by: 'opencode', name: ['开盘前检查', 'Pre-market check'], when: ['工作日 09:15', 'Weekdays 09:15'], to: ['「模拟交易」会话 + 简报里一行', 'Paper trading session + one briefing line'], note: ['场景包带来的', 'Brought by the pack'] },
  { by: 'codex', name: ['等我评审的 PR', 'PRs waiting on me'], when: ['工作日 10:00', 'Weekdays 10:00'], to: ['GitHub 会话 + 简报里一行', 'GitHub session + one briefing line'], note: ['没有就不出声', 'Silent when there are none'] },
]

const SETUPS = {
  mec: { program: ['内置的幕僚循环', 'Built-in superagent loop'], model: ['你绑定的主模型', 'The main model you bound'], brief: ['替我盯住所有会话；只在需要我的时候出声。', 'Watch every session for me; speak only when I am needed.'], skills: ['大脑里的全部技能 · 6', 'Every skill in the brain · 6'], scope: 'owner' },
  codex: { program: ['Codex · 通过 ACP', 'Codex · over ACP'], model: ['跟随程序默认', 'The program’s default'], brief: ['写代码、跑检查；改动先给我看 Diff。', 'Write code and run checks; show me the diff first.'], skills: ['共享 2 · 自带 1 · 代码库里的', 'Shared 2 · own 1 · the codebase’s'], scope: 'work' },
  claude: { program: ['Claude Code · 通过 ACP', 'Claude Code · over ACP'], model: ['Fable（你绑定的）', 'Fable (bound by you)'], brief: ['只做分析，帮我把问题想清楚；不动手改东西。', 'Analyse only and help me think; change nothing.'], skills: ['共享 2 · 自带 1', 'Shared 2 · own 1'], scope: 'work' },
  opencode: { program: ['OpenCode · 通过 ACP', 'OpenCode · over ACP'], model: ['Opus（你绑定的）', 'Opus (bound by you)'], brief: ['做调研：先查一手资料，结论带出处。', 'Research: primary sources first, conclusions with citations.'], skills: ['共享 2', 'Shared 2'], scope: 'run' },
}
const SCOPES = [['owner', ['全部', 'Everything']], ['work', ['工作', 'Work only']], ['run', ['仅本任务', 'This task only']], ['none', ['不读', 'Nothing']]]

const mecName = () => document.querySelector('#mec-hero-card .side-title')?.textContent?.trim() || 'Mec'
const assistantName = (id) => (id === 'mec' ? mecName() : app.ui.data.runtime?.runtimes?.find((r) => r.id === id || r.cli === id || r.preset === id)?.name || id)
const setupKey = (id) => (SETUPS[id] ? id : Object.keys(SETUPS).find((k) => k !== 'mec' && String(id).includes(k)) || 'codex')

const item = ({ title, badge = '', desc = '', meta = '', actions = '' }) => `
  <div class="sx-item">
    <div class="sx-item-title">${badge}${title}</div>
    ${desc ? `<div class="sx-item-desc">${desc}</div>` : ''}
    ${meta ? `<div class="sx-item-meta">${meta}</div>` : ''}
    ${actions ? `<div class="sx-item-act">${actions}</div>` : ''}
  </div>`
const group = (title, note = '') => `<div class="sx-group-title">${title}${note ? `<span>${note}</span>` : ''}</div>`
const act = (text) => `<button class="btn-link">${text}</button>`
const tagBadge = (cls, text) => `<span class="badge ${cls}">${text}</span>`

function brainYou() {
  return `
    <article class="mec-focus-card">
      <div class="between"><div class="row">${tagBadge('badge-purple', L('身份', 'Identity'))}<strong>${L('你是谁', 'Who you are')}</strong></div>${act(L('编辑', 'Edit'))}</div>
      <div class="text-sm leading">${L('发布 A 的研发负责人。工作日 10:00–19:00 在线；内部用中文，对外邮件用英文。', 'Engineering lead for Release A. Online 10:00–19:00 on weekdays; Chinese internally, English for outside email.')}</div>
      <div class="text-xs muted">${L('这一段只有你能写，任何助手都改不了。', 'Only you write this part; no assistant can change it.')}</div>
    </article>
    ${group(L('它从你身上学到的', 'What it learned from you'), L('每一条都写明从哪来，说一句「不对」就撤掉', 'Each says where it came from; say “not right” to retract it'))}
    ${item({ badge: tagBadge('badge-green', L('风格', 'Style')), title: L('回复先给结论，再给依据；不用感叹号', 'Lead with the conclusion, then the grounds; no exclamation marks'), meta: L('学自你改过的 14 份草稿', 'Learned from 14 drafts you edited'), actions: act(L('不对', 'Not right')) })}
    ${item({ badge: tagBadge('badge-green', L('偏好', 'Preference')), title: L('周报口径类的问题可以直接回', 'Weekly-report questions can be answered directly'), meta: L('推导自 6 次相同处理', 'Derived from 6 identical handlings'), actions: act(L('不对', 'Not right')) })}
    ${item({ badge: tagBadge('badge-green', L('偏好', 'Preference')), title: L('小周的消息通常当天回', 'Xiao Zhou’s messages are usually answered the same day'), meta: L('推导自来往记录', 'Derived from traffic'), actions: act(L('不对', 'Not right')) })}
    ${group(L('你告诉它的', 'What you told it'))}
    ${item({ badge: tagBadge('badge-neutral', L('事实', 'Fact')), title: L('压测环境周四 20:00 之后才可用', 'The load-test environment is free only after 20:00 on Thursday'), meta: L('来自「发布 A 工作群」 · 有效到 12-25', 'From the Release A group · valid until 25 Dec'), actions: act(L('改', 'Edit')) + act(L('忘掉', 'Forget')) })}
    ${item({ badge: tagBadge('badge-warn', L('底线', 'Hard rule')), title: L('涉及承诺、钱、敏感内容、第一次联系：一律先问你', 'Commitments, money, sensitive content, first contact: always ask you first'), meta: L('固定规则，主动程度调多高都不会越过', 'Fixed; no eagerness setting overrides it') })}`
}

function brainKnowledge() {
  const open = (id) => `<button class="btn-link" data-sx-session="${id}">${L('打开会话', 'Open session')}</button>`
  const scope = (text) => tagBadge('badge-neutral', text)
  return `
    ${group(L('人', 'People'), L('挂在这个人的会话上；名片和关系从来往里推导', 'Attached to the person’s session; card and relationships derived from traffic'))}
    ${item({ title: L('小林', 'Xiao Lin'), badge: scope(L('飞书', 'Feishu')), desc: L('发布负责人，常找你要上线决定。', 'Release owner; usually asks you for launch decisions.'), meta: L('摘要 + 7 条依据 · 14 分钟前更新', 'Summary + 7 pieces of evidence · updated 14 min ago'), actions: open('oc_demo_lin') })}
    ${item({ title: L('陈默', 'Chen Mo'), badge: scope('Slack'), desc: L('运营；多数问题是周报口径。', 'Operations; mostly asks about weekly-report wording.'), meta: L('摘要 + 4 条依据', 'Summary + 4 pieces of evidence'), actions: open('sl_chen') })}
    ${group(L('代码库与项目', 'Codebases and projects'), L('只在它所属的会话里被读到', 'Read only inside the sessions it belongs to'))}
    ${item({ title: 'supamec', badge: scope(L('代码库', 'Codebase')), desc: L('约定、发布流程、踩过的坑。3 个工作树共用。', 'Conventions, release flow, known pitfalls. Shared by 3 worktrees.'), meta: L('12 页 · 昨天更新', '12 pages · updated yesterday') })}
    ${item({ title: L('发布 A', 'Release A'), badge: scope(L('项目', 'Project')), desc: L('灰度计划、时间线、谁在等谁。', 'Rollout plan, timeline, who is waiting on whom.'), meta: L('5 页', '5 pages'), actions: open('oc_demo_group') })}
    ${group(L('拖进来的资料', 'Material you dropped in'), L('文件、文件夹、仓库、链接：分块、索引，回答时带出处', 'Files, folders, repos, links: chunked, indexed, cited in answers'))}
    ${item({ title: L('发布手册.pdf', 'Release handbook.pdf'), badge: scope(L('所有会话', 'All sessions')), meta: L('34 块 · 已索引', '34 chunks · indexed') })}
    ${item({ title: L('notes-site 仓库', 'notes-site repository'), badge: scope(L('所有会话', 'All sessions')), meta: L('212 个文件 · 已索引', '212 files · indexed') })}`
}

function brainSkills() {
  const rows = SKILLS.filter((s) => sx.skillSrc === 'all' || s.src === sx.skillSrc)
  const srcName = (id) => T(SKILL_SOURCES.find(([key]) => key === id)[1])
  return `
    <div class="mec-fold-card sx-note"><span>${L('你在各个 CLI 里已经装好的技能直接沿用，不用在这里再装一遍。', 'Skills you already installed for your CLIs are picked up as they are; nothing to install twice.')}</span><span class="row-wrap">${act(L('从链接安装', 'Install from a link'))}${act(L('查看扫描的文件夹', 'Scanned folders'))}</span></div>
    <div class="sx-chips">${SKILL_SOURCES.map(([id, name]) => `<button class="sx-chip ${sx.skillSrc === id ? 'on' : ''}" data-sx-skill-src="${id}">${T(name)}${id === 'all' ? '' : `<i>${SKILLS.filter((s) => s.src === id).length}</i>`}</button>`).join('')}</div>
    ${rows.map((s) => item({
      title: `<span class="mono">${s.name}</span>`,
      badge: tagBadge(SRC_BADGE[s.src], srcName(s.src)),
      desc: T(s.desc),
      meta: `${L('谁能用', 'Used by')}：${T(s.who)} · <span class="mono">${T(s.where)}</span>${s.proof ? `<br>${T(s.proof)}` : ''}`,
      actions: (s.share ? act(L('共享给所有助手', 'Share with every assistant')) : '') + (s.src === 'learned' ? act(L('撤回', 'Undo')) : '') + act(L('查看', 'View')),
    })).join('')}`
}

function brainLearning() {
  return `
    ${group(L('已经生效', 'In effect'), L('都经过机器验证，都可以撤回', 'All machine-verified, all undoable'))}
    ${item({ badge: tagBadge('badge-neutral', L('今天 03:10', 'Today 03:10')), title: L('夜间整理', 'Overnight upkeep'), desc: L('合并 2 条重复的事实，归档 1 页过期内容。', 'Merged 2 duplicate facts and archived 1 stale page.'), actions: act(L('看改动', 'See changes')) + act(L('撤回', 'Undo')) })}
    ${item({ badge: tagBadge('badge-green', L('学会技能', 'New skill')), title: '<span class="mono">weekly-report-reply</span>', desc: L('6 次相同处理 → 回放 12 个旧案例全部通过 → 已启用。', '6 identical handlings → replayed 12 past cases, all passed → enabled.'), actions: `<button class="btn-link" data-sx-brain-tab="skills">${L('看技能', 'See the skill')}</button>` + act(L('撤回', 'Undo')) })}
    ${item({ badge: tagBadge('badge-green', L('学到偏好', 'New preference')), title: L('小周的消息通常当天回', 'Xiao Zhou’s messages are usually answered the same day'), actions: act(L('不对', 'Not right')) })}
    ${group(L('验证中', 'Being verified'))}
    <div class="sx-item">
      <div class="sx-item-title">${tagBadge('badge-purple', L('候选技能', 'Candidate skill'))}<span class="mono">rollout-ratio-advice</span></div>
      <div class="sx-item-desc">${L('正在用旧案例回放：通过了才启用，不通过就丢弃，都不用你操心。', 'Replaying on past cases: enabled only if it passes, dropped if not; nothing for you to do.')}</div>
      <div class="sx-progress"><span style="width:58%"></span></div>
      <div class="sx-item-meta">7 / 12</div>
    </div>
    ${group(L('只提议，不自动生效', 'Proposed only, never automatic'))}
    ${item({ badge: tagBadge('badge-warn', L('改自身代码', 'Change to its own code')), title: L('会话列表排序的修正', 'A fix to session list ordering'), desc: L('对自身代码的修改只以提议的形式交给你合并。', 'Changes to its own code reach you only as a proposal to merge.'), actions: act(L('看提议', 'See proposal')) })}`
}

function appBrain() {
  const tabs = { you: brainYou, knowledge: brainKnowledge, skills: brainSkills, learning: brainLearning }
  const reader = (id, scope) => `<li><span>${app.esc(assistantName(id))}<small> · ${scope}</small></span><button class="btn-link" data-sx-setup="${id}">${L('改', 'Change')}</button></li>`
  const inspector =
    side(L('谁在读这个大脑', 'Who reads this brain'), `<ul class="sx-links">
      ${reader('mec', L('全部', 'everything'))}
      ${reader('codex', L('工作', 'work only'))}
      ${reader('claude', L('工作', 'work only'))}
      ${reader('opencode', L('仅本任务', 'this task only'))}</ul>`) +
    side(L('一个大脑，三个范围', 'One brain, three scopes'), `<p>${L('<b>关于你</b>：处处生效。<br><b>知识</b>：挂在它所属的会话上，那个人、那个代码库、那个场景包。<br><b>助手的笔记</b>：只有那个助手读。', '<b>About you</b>: applies everywhere.<br><b>Knowledge</b>: attached to the session it belongs to, that person, codebase or pack.<br><b>An assistant’s notes</b>: read by that assistant only.')}</p>`) +
    side(L('存在哪里', 'Where it lives'), `<p>${L('你电脑上的一个文件夹，普通的 Markdown 文件，加一个检索索引。每次改动都有记录，可以整段撤回。', 'A folder on your computer: plain Markdown files plus a search index. Every change is recorded and can be rolled back.')}</p>`)
  const hud = `<div class="row-wrap">${pill(L('关于你 <strong>14</strong> 条', '<strong>14</strong> about you'))}${pill(L('知识 <strong>23</strong> 页', '<strong>23</strong> pages'))}${pill(L('技能 <strong>${SKILLS.length}</strong> 个', `<strong>${SKILLS.length}</strong> skills`))}${pill(L('1 个候选技能验证中', '1 candidate skill being verified'), 'amber')}</div>`
  return {
    header: `
      <div class="row">
        <span class="sx-glyph" style="width:44px;height:44px">${svg(GLYPH.brain, 22)}</span>
        <div>
          <div class="row" style="gap:8px"><h1 class="stage-title">${L('大脑', 'Brain')}</h1><span class="badge badge-purple">${L('属于你，不属于哪一个助手', 'Yours, not any one assistant’s')}</span></div>
          <div class="text-xs muted">${L('幕僚、分身和每个助手读的是同一个大脑；各自能读多少，在它们的设定里定', 'The superagent, the twin and every assistant read the same brain; each one’s setup says how much')}</div>
        </div>
      </div>
      <div class="row-wrap sx-head-right"><div class="pill-switch">${BRAIN_TABS.map(([id, name]) => `<button data-sx-brain-tab="${id}" class="${sx.brainTab === id ? 'active' : ''}">${T(name)}</button>`).join('')}</div></div>`,
    body: frame(hud, tabs[sx.brainTab](), omnibar([L('记住：周五不排上线', 'Remember: no launches on Fridays'), L('你知道小林什么？', 'What do you know about Xiao Lin?'), L('导入一个文件夹或仓库', 'Import a folder or repository')],
      L('告诉大脑一件事，问它知道什么，或者把文件、文件夹、链接拖进来…', 'Tell the brain something, ask what it knows, or drop in files, folders and links…')), inspector),
  }
}

// ---------- automations and the setup sheet: the same for the superagent and every assistant ----------

const autoRow = (a, { showBy = true } = {}) => `
  <div class="mec-fold-card sx-auto-row">
    <div class="row" style="min-width:0">${svg(GLYPH.clock, 15)}<strong class="truncate">${T(a.name)}</strong><span class="text-xs muted truncate">· ${T(a.when)}${showBy ? ` · ${app.esc(assistantName(a.by))}` : ''}</span></div>
    <span class="text-xs muted truncate">→ ${T(a.to)} · ${T(a.note)}</span>
  </div>`

function autosSection() {
  return `
    <section class="sx-autos">
      ${group(L('自动任务', 'Automations'), L('简报只是其中一条：什么时候、谁来做、结果去哪', 'The briefing is just one of them: when, who does it, where the result lands'))}
      ${AUTOS.map((a) => autoRow(a)).join('')}
      <button class="sx-add">${svg(GLYPH.plus, 14)} ${L('新建自动任务', 'New automation')}</button>
    </section>`
}

function renderSetup() {
  document.getElementById('sx-demo-setup')?.remove()
  if (!sx.setup) return showDemoLimits(null)
  const id = sx.setup
  const key = setupKey(id)
  const s = SETUPS[key]
  const scope = sx.scopes[key] ?? s.scope
  const mine = AUTOS.filter((a) => a.by === key)
  const row = (title, body, action = '') => `<section class="sx-setup-row"><h5><span>${title}</span>${action}</h5>${body}</section>`
  const el = document.createElement('aside')
  el.id = 'sx-demo-setup'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', L('设定', 'Setup') + ' · ' + assistantName(id))
  el.className = 'mec-brain-drawer sx-setup'
  el.innerHTML = `
    <div class="sx-setup-head">
      <div><div class="sx-setup-title">${L('设定', 'Setup')} · ${app.esc(assistantName(id))}</div><div class="text-xs muted">${L('幕僚和每个助手都是这同一张设定', 'The superagent and every assistant have this same sheet')}</div></div>
      <button class="btn-pill" data-sx-setup-close>${L('收起', 'Close')}</button>
    </div>
    <div class="sx-setup-body">
      ${row(L('程序', 'Program'), `<div>${T(s.program)}</div>`, act(L('换', 'Change')))}
      ${row(L('模型', 'Model'), `<div>${T(s.model)}</div>`, act(L('换', 'Change')))}
      ${row(L('常驻指令', 'Standing instructions'), `<div>${T(s.brief)}</div>`, act(L('编辑', 'Edit')))}
      ${row(L('能用的技能', 'Skills it may use'), `<div>${T(s.skills)}</div>`, `<button class="btn-link" data-sx-brain-open="skills">${L('在大脑里选', 'Choose in the brain')}</button>`)}
      ${row(L('能读大脑的多少', 'How much of the brain it reads'), `<div class="pill-switch compact">${SCOPES.map(([v, name]) => `<button data-sx-scope="${v}" class="${scope === v ? 'active' : ''}">${T(name)}</button>`).join('')}</div>`)}
      ${row(L('主动程度', 'Eagerness'), eagerBar(`asst:${key}`, { label: L('这个助手', 'This assistant'), inherit: true }))}
      ${row(L('自动任务', 'Automations'), mine.length ? mine.map((a) => autoRow(a, { showBy: false })).join('') : `<div class="text-xs muted">${L('还没有', 'None yet')}</div>`, act(L('新建', 'New')))}
    </div>`
  document.body.appendChild(el)
  showDemoLimits(el, id === 'mec' || id.includes(':') ? id : 'local:' + id)
  el.querySelector('[data-sx-setup-close]').onclick = () => { sx.setup = null; renderSetup() }
  el.querySelectorAll('[data-sx-scope]').forEach((b) => { b.onclick = event => { event.stopPropagation(); sx.scopes[key] = b.dataset.sxScope; renderSetup() } })
  bindEager(el)
  bindLinks(el)
}

// Links shared by every prototype screen: open a session, the clue canvas, a brain tab, or a setup sheet.
function bindLinks(root) {
  root.querySelectorAll('[data-sx-session]').forEach((el) => { el.onclick = event => { event.stopPropagation(); app.ui.route = `sx:${el.dataset.sxSession}`; app.renderAll() } })
  root.querySelectorAll('[data-sx-canvas]').forEach((el) => { el.onclick = () => { app.ui.route = 'desk'; app.ui.deskSub = 'canvas'; app.renderAll() } })
  root.querySelectorAll('[data-sx-brain-tab]').forEach((el) => { el.onclick = () => { sx.brainTab = el.dataset.sxBrainTab; app.renderAll() } })
  root.querySelectorAll('[data-sx-brain-open]').forEach((el) => { el.onclick = () => { sx.brainTab = el.dataset.sxBrainOpen; sx.setup = null; app.ui.route = 'sx:brain'; app.renderAll() } })
  root.querySelectorAll('[data-sx-skill-src]').forEach((el) => { el.onclick = () => { sx.skillSrc = el.dataset.sxSkillSrc; app.renderAll() } })
  root.querySelectorAll('[data-sx-setup]').forEach((el) => { el.onclick = event => { event.stopPropagation(); sx.setup = el.dataset.sxSetup; renderSetup() } })
  root.querySelectorAll('[data-sx-settings-tab]').forEach((el) => { el.onclick = event => { event.stopPropagation(); sx.settingsTab = el.dataset.sxSettingsTab; app.renderAll() } })
  root.querySelectorAll('[data-sx-settings-open]').forEach((el) => { el.onclick = () => { sx.settingsTab = el.dataset.sxSettingsOpen; app.ui.route = 'sx:settings'; app.renderAll() } })
  root.querySelectorAll('[data-sx-real-settings]').forEach((el) => { el.onclick = () => app.meCtrl ? app.meCtrl.openSettingsModal() : app.$('btn-app-settings').onclick() })
}

// ---------- settings and market: what is plugged in, who uses which model, how far it may go ----------

const SETTINGS_TABS = [['market', ['市场', 'Market']], ['sources', ['来源', 'Sources']], ['assistants', ['助手', 'Assistants']], ['models', ['模型', 'Models']], ['eager', ['主动程度', 'Eagerness']], ['more', ['其他', 'More']]]
const TRUST = { data: ['仅数据', 'Data only'], ui: ['沙箱界面', 'Sandboxed UI'], worker: ['受信进程', 'Trusted worker'] }
const PACKS = [
  { name: ['工作', 'Work'], trust: 'worker', on: true, desc: ['把所有 IM 来源里的人和群变成会话', 'Turns people and groups from every IM source into sessions'], by: ['内置', 'Built in'] },
  { name: ['代码', 'Code'], trust: 'worker', on: true, desc: ['一个工作树一个会话，归在代码库下', 'One session per worktree, grouped by codebase'], by: ['内置', 'Built in'] },
  { name: ['GitHub', 'GitHub'], trust: 'worker', on: true, desc: ['自带来源；一个连接一个会话', 'Brings its own source; one session per connection'], by: ['内置', 'Built in'] },
  { name: ['模拟交易', 'Paper trading'], trust: 'ui', on: true, desc: ['自带界面、行情来源和「下模拟单」动作', 'Its own surface, a market-data source and a “place paper order” action'], by: ['第三方', 'Third party'] },
  { name: ['日程与邮件', 'Calendar and mail'], trust: 'worker', on: false, desc: ['每个日历、每个邮箱一个会话', 'One session per calendar and mailbox'], by: ['内置', 'Built in'] },
  { name: ['阅读清单', 'Reading list'], trust: 'data', on: false, desc: ['只往大脑里送资料，没有动作', 'Only feeds material to the brain; no actions'], by: ['社区', 'Community'] },
]
const SOURCE_MARKET = [
  { name: ['飞书 · 完整数据', 'Feishu · full data'], on: true, can: ['历史 · 实时 · 以你的身份发', 'History · live · sends as you'], risk: ['有账号风险', 'Account risk'] },
  { name: ['飞书 · 官方命令行', 'Feishu · official CLI'], on: false, can: ['历史 · 实时 · 以你的身份发', 'History · live · sends as you'] },
  { name: ['Slack', 'Slack'], on: true, can: ['历史 · 实时 · 以你的身份发', 'History · live · sends as you'] },
  { name: ['Telegram', 'Telegram'], on: true, can: ['历史 · 实时 · 以你的身份发', 'History · live · sends as you'] },
  { name: ['钉钉 · 官方命令行', 'DingTalk · official CLI'], on: false, can: ['事件 · 历史 · 以你的身份发', 'Events · history · sends as you'], note: ['需要组织管理员开启', 'Needs an org admin to enable it'] },
  { name: ['微信 · 本地读取', 'WeChat · local reader'], on: false, can: ['联系人 · 群 · 历史 · 只读', 'Contacts · groups · history · read-only'] },
  { name: ['微信 · 发送（iPad 协议）', 'WeChat · send (iPad protocol)'], on: false, can: ['完整实时体验', 'Full live experience'], risk: ['有账号风险', 'Account risk'] },
  { name: ['微信 · 发送（桌面自动化）', 'WeChat · send (desktop automation)'], on: false, can: ['较慢，风险低', 'Slower, low risk'] },
  { name: ['GitHub', 'GitHub'], on: true, can: ['PR · Issue · 评论与推送', 'PRs · issues · comments and pushes'] },
]
const MATRIX_ACTIONS = [['本地工作', 'Local work'], ['起草', 'Drafting'], ['一对一回复', '1:1 reply'], ['群里发言', 'Group post'], ['PR 评论与推送', 'PR comment / push'], ['改日程', 'Calendar change']]
const MATRIX_AUDIENCES = [['自己', 'Yourself'], ['认识的人', 'People you know'], ['群', 'Groups'], ['外部', 'Outsiders']]
// Same defaults as Core: local work runs on its own, drafts are written, anything that leaves the machine asks.
const matrixLevel = (action, audience) => (action === 0 ? 4 : action === 1 ? (audience === 0 ? 4 : 1) : 2)

const installBtn = (on) => (on ? `<span class="badge badge-green">${L('已装', 'Installed')}</span>` : `<button class="btn-pill">${L('安装', 'Install')}</button>`)

function settingsMarket() {
  return `
    ${group(L('场景包', 'Scenario packs'), L('把来源变成会话，并带来右侧的应用', 'Turn sources into sessions and bring the app on the right'))}
    ${PACKS.map((k) => item({ title: T(k.name), badge: tagBadge(k.trust === 'worker' ? 'badge-purple' : k.trust === 'ui' ? 'badge-warn' : 'badge-neutral', T(TRUST[k.trust])), desc: T(k.desc), meta: T(k.by), actions: installBtn(k.on) })).join('')}
    ${group(L('来源', 'Sources'), L('只负责把事件带进来、把动作带出去；点一下安装，和产品本身解耦', 'Only carry events in and actions out; one click to install, decoupled from the product'))}
    ${SOURCE_MARKET.map((k) => item({ title: T(k.name), badge: k.risk ? tagBadge('badge-warn', T(k.risk)) : '', desc: T(k.can), meta: k.note ? T(k.note) : '', actions: installBtn(k.on) })).join('')}`
}

function settingsSources() {
  const row = (name, who, made, tone = 'badge-green') => item({ title: name, badge: tagBadge(tone, L('已连接', 'Connected')), desc: who, meta: made, actions: act(L('重新连接', 'Reconnect')) + act(L('断开', 'Disconnect')) })
  return `
    ${group(L('已连接的账号', 'Connected accounts'), L('每个账号只连一次；哪些场景在用，写在下面', 'Each account is connected once; the scenarios using it are listed below'))}
    ${row(L('飞书', 'Feishu'), L('以你的身份 · 历史、实时、可发送', 'As you · history, live, can send'), L('工作场景在用 · 产生了 2 个人、1 个群的会话', 'Used by Work · produced sessions for 2 people and 1 group'))}
    ${row('Slack', L('以你的身份 · 历史、实时、可发送', 'As you · history, live, can send'), L('工作场景在用 · 1 个人的会话', 'Used by Work · 1 person session'))}
    ${row('Telegram', L('以你的身份 · 历史、实时、可发送', 'As you · history, live, can send'), L('工作场景在用 · 1 个人的会话', 'Used by Work · 1 person session'))}
    ${row('GitHub', L('@you · PR、Issue、评论与推送', '@you · PRs, issues, comments and pushes'), L('GitHub 场景在用 · 1 个会话；代码场景读它的 PR', 'Used by GitHub · 1 session; Code reads its PRs'))}
    <button class="sx-add" data-sx-settings-tab="market">${svg(GLYPH.plus, 14)} ${L('去市场接入新的来源', 'Add a source from the market')}</button>`
}

function settingsAssistants() {
  const row = (id) => { const s = SETUPS[id]; return item({ title: app.esc(assistantName(id)), badge: id === 'mec' ? tagBadge('badge-purple', L('幕僚', 'Superagent')) : '', desc: `${T(s.program)} · ${T(s.model)}`, meta: T(s.brief), actions: `<button class="btn-pill" data-sx-setup="${id}">${L('设定', 'Setup')}</button>` }) }
  return `
    ${group(L('你的助手', 'Your assistants'), L('一个助手 = 一个程序 + 一个模型 + 常驻指令；没有「角色」', 'An assistant = a program + a model + standing instructions; there are no “roles”'))}
    ${['mec', 'codex', 'claude', 'opencode'].map(row).join('')}
    <button class="sx-add">${svg(GLYPH.plus, 14)} ${L('新建助手', 'New assistant')}</button>`
}

function settingsModels() {
  const row = (name, models, used) => item({ title: name, badge: tagBadge('badge-neutral', L('你的密钥', 'Your key')), desc: models, meta: used, actions: act(L('管理', 'Manage')) })
  return `
    <div class="mec-fold-card sx-note"><span>${L('产品不内置任何模型。这里只登记你自己的提供方；哪个助手用哪个，在它的设定里选。', 'No model is built in. Only your own providers are listed here; each assistant picks one in its setup.')}</span></div>
    ${group(L('你配置的提供方', 'Providers you configured'))}
    ${row(L('提供方 A', 'Provider A'), 'Opus · Fable', L('研究员用 Opus；分析师用 Fable', 'Researcher uses Opus; Analyst uses Fable'))}
    ${row(L('提供方 B', 'Provider B'), L('1 个模型', '1 model'), L('幕僚的主模型', 'The superagent’s main model'))}
    ${row(L('本机模型', 'Local model'), L('1 个模型', '1 model'), L('只用于私密内容的整理', 'Used only to tidy private content'))}
    <button class="sx-add">${svg(GLYPH.plus, 14)} ${L('添加提供方', 'Add a provider')}</button>`
}

function settingsEager() {
  return `
    <div class="mec-fold-card sx-note"><span>${L('平时只用首页那一条。这里是它背后的明细：每种动作对每类对象放手到哪一级。', 'Day to day you use the one bar on the home page. This is the detail behind it: how far each action may go for each audience.')}</span>${eagerBar('global', { label: L('总默认', 'Default') })}</div>
    <div class="sx-item sx-matrix-wrap"><table class="sx-matrix">
      <thead><tr><th></th>${MATRIX_AUDIENCES.map((a) => `<th>${T(a)}</th>`).join('')}</tr></thead>
      <tbody>${MATRIX_ACTIONS.map((a, i) => `<tr><th>${T(a)}</th>${MATRIX_AUDIENCES.map((_, j) => { const lv = matrixLevel(i, j); return `<td><button class="sx-cell lv${lv}">${T(EAGER[lv][0])}</button></td>` }).join('')}</tr>`).join('')}</tbody>
    </table></div>
    ${item({ badge: tagBadge('badge-warn', L('底线', 'Hard rule')), title: L('涉及承诺、钱、敏感内容、第一次联系：一律先问你', 'Commitments, money, sensitive content, first contact: always ask you first'), meta: L('上面怎么调都不会越过', 'No setting above overrides it') })}
    ${item({ title: L('场景包带来的动作', 'Actions brought by packs'), desc: L('「下模拟单」 · 模拟交易', '“Place paper order” · Paper trading'), meta: L('每个动作单独一条，默认「询问」', 'Each action has its own bar; the default is Ask'), actions: `<button class="btn-link" data-sx-session="trade">${L('打开会话', 'Open session')}</button>` })}`
}

function settingsMore() {
  const row = (title, desc, action = act(L('打开', 'Open'))) => item({ title, desc, actions: action })
  return `
    ${row(L('工具', 'Tools'), L('2 个 MCP 服务器；场景包带来的工具也列在这里', '2 MCP servers; tools brought by packs are listed here too'))}
    ${row(L('密钥', 'Secrets'), L('提供方密钥和来源凭据，存在本机的保险箱里', 'Provider keys and source credentials, kept in the local vault'))}
    ${row(L('远程访问与手机', 'Remote access and phone'), L('配对设备、手机版', 'Paired devices, the mobile view'))}
    ${row(L('外观、语言与隐私', 'Appearance, language and privacy'), L('主题、字号、隐私遮罩', 'Themes, font size, the privacy veil'), `<button class="btn-link" data-sx-real-settings>${L('打开', 'Open')}</button>`)}
    ${row(L('忽略规则', 'Mute rules'), L('只有一个管理入口，在「线索与待办」里', 'One place to manage them, inside Clues and tasks'), `<button class="btn-link" data-sx-canvas>${L('去那里', 'Go there')}</button>`)}`
}

function appSettings() {
  const tabs = { market: settingsMarket, sources: settingsSources, assistants: settingsAssistants, models: settingsModels, eager: settingsEager, more: settingsMore }
  const hud = `<div class="row-wrap">${pill(L('场景包 <strong>4</strong> 个', '<strong>4</strong> packs'))}${pill(L('来源 <strong>4</strong> 个已连接', '<strong>4</strong> sources connected'))}${pill(L('助手 <strong>4</strong> 个', '<strong>4</strong> assistants'))}</div>`
  return {
    header: `
      <div class="row">
        <span class="sx-glyph" style="width:44px;height:44px">${svg(GLYPH.gear, 22)}</span>
        <div>
          <div class="row" style="gap:8px"><h1 class="stage-title">${L('设置与市场', 'Settings and market')}</h1></div>
          <div class="text-xs muted">${L('接了什么、谁用哪个模型、放手到什么程度。原来「我」空间里的东西，分到了这里、大脑和幕僚', 'What is plugged in, who uses which model, how far it may go. The old “Me” space was split between here, the brain and the superagent')}</div>
        </div>
      </div>
      <div class="row-wrap sx-head-right"><div class="pill-switch">${SETTINGS_TABS.map(([id, name]) => `<button data-sx-settings-tab="${id}" class="${sx.settingsTab === id ? 'active' : ''}">${T(name)}</button>`).join('')}</div></div>`,
    body: frame(hud, tabs[sx.settingsTab](), '', null),
  }
}

const APPS = { person: appPerson, group: appGroup, github: appGithub, app: appPack }

function renderStage() {
  const route = app.ui.route || ''
  if (!route.startsWith('sx:')) {
    app.original.renderStage()
    decorateReal()
    renderSetup()
    return
  }
  const id = route.slice(3)
  const s = sessionById(id)
  const view = id === 'brain' ? appBrain() : id === 'settings' ? appSettings()
    : s.kind === 'worktree' ? sampleWorktree(app, sx, s, header, eagerBar, assistantName) : APPS[s.kind](s)
  app.$('source-drawer')?.classList.add('hidden')
  const head = app.$('stage-header')
  const body = app.$('stage-body')
  head.innerHTML = view.header
  body.innerHTML = view.body
  ;[head, body].forEach((root) => {
    bindEager(root)
    bindLinks(root)
  })
  view.bind?.(app.$('stage-wrap'))
  renderSetup()
}

const setupButton = (id) => `<button class="btn-pill sx-setup-btn" data-sx-setup="${app.esc(id)}">${svg(GLYPH.gear, 13)}<span>${L('设定', 'Setup')}</span></button>`

// Small additions on screens the real client already draws.
function decorateReal() {
  const route = app.ui.route || ''
  const head = app.$('stage-header')
  const hud = document.querySelector('#stage-body .mec-live-hud')
  if (route === 'chief' && hud && !hud.querySelector('.sx-eager')) {
    hud.querySelector('.row-wrap')?.insertAdjacentHTML('beforeend', eagerBar('global', { label: L('主动程度', 'Eagerness') }))
    bindEager(hud)
  }
  if (route === 'chief') {
    // Memory and skills left for the brain; the briefing keeps one name and becomes one automation among several.
    const oldBrain = document.getElementById('btn-mec-open-brain')
    if (oldBrain) oldBrain.outerHTML = setupButton('mec')
    const past = document.getElementById('btn-open-latest')
    if (past) past.textContent = L('往期简报', 'Past briefings')
    const lead = document.querySelector('.mec-lead-card strong')
    if (lead) lead.textContent = L('简报', 'Briefing')
    const full = document.querySelector('.mec-lead-card [data-open-iss]')
    if (full) full.textContent = L('看全文 →', 'Read in full →')
    const stream = document.querySelector('#chief-scroll .mec-stream-inner')
    if (stream && !stream.querySelector('.sx-autos')) stream.insertAdjacentHTML('beforeend', autosSection())
  }
  if (route.startsWith('runtime:') && head && !head.querySelector('.sx-setup-btn')) {
    // An assistant's page gets the same setup sheet as the superagent.
    head.lastElementChild?.insertAdjacentHTML('afterbegin', setupButton(route.slice(8)))
  }
  if (head) bindLinks(head)
  if (app.ui.route === 'desk') {
    const title = document.querySelector('#stage-header .stage-title')
    if (title && /待办|Tasks/.test(title.textContent)) title.firstChild.textContent = L('线索与待办', 'Clues and tasks')
    document.querySelectorAll('#stage-header [data-sub="canvas"]').forEach((b) => { b.textContent = L('线索画布', 'Clue canvas') })
  }
}

// ---------- variant switcher (not part of the design being judged) ----------

function renderSwitcher() {
  if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return
  let bar = document.getElementById('sx-switcher')
  if (!bar) {
    bar = document.createElement('div')
    bar.id = 'sx-switcher'
    bar.className = 'sx-switcher'
    document.body.appendChild(bar)
  }
  bar.innerHTML = `<button data-step="-1" aria-label="Previous variant">←</button><span><b>${sx.variant}</b> · ${T(VARIANTS[sx.variant])} <small>· ${app.esc(app.ui.route || '')}</small></span><button data-step="1" aria-label="Next variant">→</button>`
  bar.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => step(Number(b.dataset.step)) })
}

function step(delta) {
  const keys = Object.keys(VARIANTS)
  sx.variant = keys[(keys.indexOf(sx.variant) + delta + keys.length) % keys.length]
  const q = new URLSearchParams(location.search)
  q.set('variant', sx.variant)
  history.replaceState(null, '', `${location.pathname}?${q}`)
  app.renderAll()
}

export function install(host) {
  for (const name of previousHook) delete globalThis[name]
  app = host
  window.__mec = host
  app.replace.renderSidebar(() => { renderSidebar(); renderSwitcher() })
  app.replace.renderStage(renderStage)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sx.setup && !event.isComposing) {
      sx.setup = null
      renderSetup()
      return
    }
    if (event.target.closest('input, textarea, select, [contenteditable]') || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'ArrowLeft') step(-1)
    if (event.key === 'ArrowRight') step(1)
  })
  // The Dock avatar opens the profile only; the gear opens settings and market. Neither opens the old "Me" space.
  document.addEventListener('click', (event) => {
    const me = event.target.closest('#btn-dock-me')
    const gear = event.target.closest('#btn-app-settings')
    if ((!me && !gear) || (me && !app.meCtrl)) return
    event.stopImmediatePropagation()
    event.preventDefault()
    if (me) return app.meCtrl.openProfileModal('me')
    sx.setup = null
    app.ui.route = 'sx:settings'
    app.renderAll()
  }, true)
  const open = params.get('session')
  if (open === 'settings' && Object.hasOwn(SETUPS, params.get('setup'))) {
    sx.settingsTab = 'assistants'
    sx.setup = params.get('setup')
  }
  if (open && (sessionById(open) || ['brain', 'settings'].includes(open))) app.ui.route = `sx:${open}`
  if (app.ui.data) app.renderAll()
}
