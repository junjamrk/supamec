import { createRuntimeController } from './runtime-ui.js'
import { createMeController, renderAssistantAvatarHtml, renderOwnerAvatarHtml } from './me-ui.js'

const AGENTS = {
  codex: { id: 'codex', name: 'Codex', role: '代码与 MR 评审（模拟只读）', img: 'codex' },
  claude: { id: 'claude', name: 'Claude', role: '会话核对与起草（模拟只读）', img: 'claude' },
  manus: { id: 'manus', name: 'Manus', role: '跨系统前置整理（模拟只读）', img: 'manus' },
}

const ui = {
  data: null,
  identity: 'me',
  route: 'desk',          // 'desk' | 'chief' | 'room:<id>' | 'agent:<id>'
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
    return JSON.parse(localStorage.getItem('pachat.desk.drafts.v1') || '{}')
  } catch {
    return {}
  }
}
function saveDraft(roomId, text) {
  ui.roomDrafts[roomId] = text
  try {
    localStorage.setItem('pachat.desk.drafts.v1', JSON.stringify(ui.roomDrafts))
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
  return ui.data?.me?.profile?.name || '我'
}
function assistantDisplayName() {
  return ui.data?.me?.profile?.assistantName || 'Personal Agent'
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
    ui.data = await apiGet('/desk/bootstrap')
    setBannerError('')
    const hasRunning =
      ui.data.episodes.some((e) => e.job?.status === 'running') ||
      (ui.data.runtime?.sessions || []).some((s) => s.status === 'working')
    if (hasRunning && !ui.pollTimer) {
      ui.pollTimer = setInterval(() => void refresh(), 550)
    } else if (!hasRunning && ui.pollTimer) {
      clearInterval(ui.pollTimer); ui.pollTimer = null
    }
    if (!ui.selectedIssue && ui.data.editions.length) ui.selectedIssue = ui.data.editions[0].id
    renderAll()
  } catch (err) {
    setBannerError(`无法连接本机 Core：${err.message}`)
  }
}

function connectSse() {
  const es = new EventSource('/core/events')
  const mark = (ok) => {
    ui.sseLive = ok
    $('sse-dot').classList.toggle('live', ok)
    $('sse-dot').title = ok ? 'Core SSE 实时流已连接' : 'Core SSE 重连中'
  }
  es.addEventListener('ready', () => { mark(true); void refresh() })
  es.addEventListener('inbox.changed', () => { mark(true); void refresh() })
  es.onopen = () => mark(true)
  es.onerror = () => mark(false)
}

function renderAll() {
  if (!ui.data) return
  $('frozen-banner').classList.toggle('hidden', !ui.data.meta.frozen)
  rtCtrl.renderDock()
  meCtrl.syncDockMe()
  renderSidebar()
  renderStage()
  rtCtrl.renderPtyIfOpen()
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

function renderSidebar() {
  const box = $('sidebar-scroll')
  const rooms = ui.data.chats?.items ?? []
  const pendingCnt = ui.data.episodes.filter((e) => e.status === 'pending').length
  const runningCnt =
    ui.data.episodes.filter((e) => e.job?.status === 'running').length +
    (ui.data.runtime?.sessions || []).filter((s) => s.status === 'working').length
  const blockedCnt = (ui.data.runtime?.sessions || []).filter((s) => s.status === 'blocked' || s.ptyNeedsOtp).length
  const latestEd = ui.data.editions[0]

  box.innerHTML = `
    <button data-route="desk" class="pinned-card ${ui.route === 'desk' ? 'active' : ''}">
      ${ui.route === 'desk' ? '<span class="side-bar"></span>' : ''}
      <span class="icon-circle-purple">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 12h6l2 3h2l2-3h6"/></svg>
      </span>
      <div class="side-body">
        <div class="between">
          <span class="side-title">幕僚台</span>
          ${pendingCnt > 0 ? `<span class="count-pill">${pendingCnt}</span>` : '<span class="text-xs bold" style="color:var(--pc-green)">已清</span>'}
        </div>
        <div class="side-sub">${blockedCnt ? `${blockedCnt} 项待审批 · 含画布` : runningCnt ? `${runningCnt} 项运行中 · 含画布` : '智能队列与空间画布'}</div>
      </div>
    </button>

    <button data-route="chief" class="pinned-card ${ui.route === 'chief' ? 'active' : ''}">
      ${ui.route === 'chief' ? '<span class="side-bar"></span>' : ''}
      ${assistantAv(40)}
      <div class="side-body">
        <div class="between">
          <span class="side-title">${esc(assistantDisplayName())}</span>
          ${ui.chiefUnread ? '<span class="dot-purple"></span>' : ''}
        </div>
        <div class="side-sub">${latestEd ? `[${esc(latestEd.tab)}] · ${ui.data.notifications.length} 条提醒` : '早晚报与私人对话'}</div>
      </div>
    </button>

    ${rtCtrl.renderSidebarSessionsHtml()}

    <div class="side-section-label">飞书会话（Core 实读）</div>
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
              <span class="side-title">${esc(r.name)}</span>
              ${hasPending ? '<span class="dot-purple" title="有关联待拍板事态"></span>' : ''}
            </div>
            <div class="side-sub">${draft ? `<span style="color:var(--pc-agent)">[草稿]</span> ${esc(draft)}` : (r.kind === 'group' ? '飞书群聊 · 只读' : '飞书单聊 · 只读')}</div>
          </div>
        </button>
      `
    }).join('')}
  `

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
}

function roomAvatar(r) {
  if (r.kind === 'group') return { img: 'group-launch', label: r.name }
  if (r.name === '小林') return { monogram: '林', color: '#8f4736' }
  if (r.name === '小周') return { monogram: '周', color: '#3b5f8a' }
  return { monogram: r.name.slice(0, 1), color: '#5945c6' }
}

function stopBtnHtml() {
  return ui.data.meta.frozen
    ? '<button id="btn-stop" class="btn-danger"><span class="dot-white"></span>已冻结</button>'
    : '<button id="btn-stop" class="btn-pill" title="紧急冻结全部待发外发意图"><span class="dot-red"></span>Stop</button>'
}

function privacyBtnHtml() {
  return '<button id="btn-privacy" class="btn-icon-circle" title="手动隐私遮罩（默认失焦保留）" aria-label="隐私遮罩"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button>'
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
  $('stage-header').innerHTML = `
    <div>
      <div class="row">
        <h1 class="stage-title">幕僚台</h1>
        <span class="badge ${incomplete ? 'badge-warn' : 'badge-green'}">
          <span class="dot-green" style="${incomplete ? 'background:var(--pc-warn)' : ''}"></span>
          ${incomplete ? '部分待核验' : '直连 Core · SoR 已核验'}
        </span>
      </div>
      <div class="text-xs muted">原始待办 ${ui.data.meta.rawCounts.pending_me} 条${ui.data.meta.mergedSaved > 0 ? ` · 智能合并省去 ${ui.data.meta.mergedSaved} 条` : ''} · 早晚报见左侧 Personal Agent</div>
    </div>
    <div class="row-wrap">
      <div class="pill-switch">
        <button data-sub="queue" class="${ui.deskSub === 'queue' ? 'active' : ''}">队列</button>
        <button data-sub="canvas" class="${ui.deskSub === 'canvas' ? 'active' : ''}">空间画布</button>
      </div>
      <button id="btn-sim-msg" class="btn-purple" title="模拟收到新消息，测试感知过时保护">模拟新消息打断</button>
      <button id="btn-refresh" class="btn-icon-circle" title="刷新 Core 数据" aria-label="刷新">↻</button>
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
  const mrPending = allPending.find((x) => x.systemOfRecord === 'codebase-mr')
  const aprPending = allPending.find((x) => x.systemOfRecord === 'lark-approval')
  if (ep.staleReason) {
    return { signal: '新消息已暂停', cls: 'badge-warn', why: `${ep.person}发来新变更，旧草稿已停发`, qLabel: '重跑 Claude', qAct: 'dispatch', qAgent: ep.suggestedAgent || 'claude' }
  }
  if (ep.job?.status === 'running') {
    const nm = AGENTS[ep.job.agent].name
    return { signal: `${nm} 备料中…`, cls: 'badge-purple', why: '后台只读执行，不阻塞处理其他项', qLabel: '看执行日志', qAct: 'agent', qAgent: ep.job.agent }
  }
  if (ep.job?.status === 'done') {
    return { signal: '产出已填草稿', cls: 'badge-green', why: '草稿已写入最新备料，核对即可签发', qLabel: ui.data.meta.frozen ? '已冻结' : '直接签发', qAct: 'approve' }
  }
  if (ep.systemOfRecord === 'codebase-mr') {
    return {
      signal: aprPending ? '关键前置 · 解锁审批' : '仅差本人评审',
      cls: 'badge-purple',
      why: mode === 'quick' ? '需代码预审 · 建议先派 Codex' : (aprPending ? '审完可顺带解锁同窗口飞书审批' : '等待本人有效审批结论'),
      qLabel: '派 Codex 预审',
      qAct: 'dispatch',
      qAgent: 'codex',
    }
  }
  if (ep.mergedCount > 1) {
    return {
      signal: `已合并 ${ep.mergedCount} → 1 条`,
      cls: 'badge-green',
      why: mode === 'quick' ? `快速回复 · 1 次收口 ${ep.mergedCount} 项` : `已把 ${ep.person} 的 ${ep.mergedCount} 条请求合写 1 份草稿`,
      qLabel: '派 Claude 预核',
      qAct: 'dispatch',
      qAgent: 'claude',
    }
  }
  if (ep.systemOfRecord === 'lark-approval') {
    return {
      signal: mrPending ? '受 MR 牵制' : '需亲办审批',
      cls: 'badge-neutral',
      why: mrPending ? '可先挂条件 Watch，等 MR 完结再唤醒' : '不代点审批，需前往飞书亲办',
      qLabel: mrPending ? '等 MR 完结后提醒' : '派 Manus 预检',
      qAct: mrPending ? 'watch-mr' : 'dispatch',
      qAgent: 'manus',
      watchFrom: mrPending?.id,
    }
  }
  return {
    signal: `已逾 ${ep.ageHours}h`,
    cls: 'badge-neutral',
    why: mode === 'quick' ? '单条会话请求 · 可直接预核回复' : `来自 ${ep.person} 的未结请求`,
    qLabel: '派 Claude 预核',
    qAct: 'dispatch',
    qAgent: 'claude',
  }
}

function buildStrategy(pending) {
  if (!pending.length) {
    return { headline: '当前待拍板已全部清空', body: 'Core 正按约定静默盯盘，有状态变化或到期前不会打扰你。', batch: [] }
  }
  const stale = pending.find((e) => e.staleReason)
  const running = pending.filter((e) => e.job?.status === 'running')
  const ready = pending.filter((e) => e.job?.status === 'done')
  const batch = pending.filter((e) => !e.job && (e.suggestedAgent === 'codex' || e.suggestedAgent === 'claude')).slice(0, 3)
  if (stale) return { headline: `先重跑：${stale.title.split('·').pop()?.trim()}`, body: '感知层刚收到新变更，已暂停旧草稿并将其提到首位。', batch: [] }
  if (running.length) {
    const names = [...new Set(running.map((e) => AGENTS[e.job.agent].name))].join('、')
    const other = pending.find((e) => e.job?.status !== 'running')
    return { headline: `${names} 正在后台备料`, body: other ? `趁执行间隙，可以先看「${other.title.split('·').pop()?.trim()}」。` : '备料完成后会自动回填进草稿。', batch: [] }
  }
  if (ready.length === pending.length) return { headline: `${ready.length} 项备料已全部就绪`, body: '依次核对引用即可签发（演示模式仅落本地 WAL）。', batch: [] }
  if (ready.length > 0) return { headline: `${ready.length} 项产出就绪，优先签发`, body: `「${ready[0].title.split('·').pop()?.trim()}」已完成预核，可直接确认。`, batch }
  const top = pending[0]
  const short = top.title.split('·').pop()?.trim() || top.title
  if (ui.queueMode === 'quick') return { headline: `先清最快的一项：${short}`, body: '已按处理轻重重排，合并后的请求一次回复即可收口。', batch }
  if (ui.queueMode === 'deadline') return { headline: `最长已等待 ${top.ageHours} 小时`, body: '已按最早发起时间排序；也可切「解阻塞」优先打通前置。', batch }
  return {
    headline: `建议先办 ${short}`,
    body: ui.data.meta.mergedSaved > 0 ? `已将同人重复请求自动合并（省 ${ui.data.meta.mergedSaved} 条）；可一键并行预跑只读备料。` : '已按前置依赖与就绪度排序。',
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
          <span class="muted">${esc(ep.person)}</span>
        </div>
        <div class="q-title">${esc(ep.title)}</div>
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
            <span class="bold" style="color:var(--pc-agent)">幕僚编排</span>
          </div>
          <span class="mono muted">${pending.length} 项待拍板</span>
        </div>
        <div class="strategy-head">${esc(strat.headline)}</div>
        <div class="text-xs muted leading">${esc(strat.body)}</div>
        ${strat.batch.length >= 2 ? `<button id="btn-batch-prep" class="btn-agent">一键并行预跑 ${strat.batch.length} 项只读备料</button>` : ''}
      </div>

      <div class="between text-xs" style="padding:0 2px;">
        <span class="muted">排序依据</span>
        <div class="pill-switch compact">
          <button data-qmode="leverage" class="${ui.queueMode === 'leverage' ? 'active' : ''}">解阻塞</button>
          <button data-qmode="quick" class="${ui.queueMode === 'quick' ? 'active' : ''}">先易后难</button>
          <button data-qmode="deadline" class="${ui.queueMode === 'deadline' ? 'active' : ''}">按逾期</button>
        </div>
      </div>

      <div class="stack-sm">
        ${pending.length ? pending.map(cardHtml).join('') : '<div class="empty-box">当前待拍板已全部清空</div>'}
      </div>

      <div class="shield-card">
        <button id="t-shield" class="shield-toggle">
          <span class="row" style="gap:6px;min-width:0"><span class="dot-green"></span><span class="truncate">已静默消化 ${shieldedCount} 项</span></span>
          <span class="muted">${ui.shieldOpen ? '收起 ▾' : '核验 ▸'}</span>
        </button>
        <div class="row-wrap" style="gap:5px">
          ${ui.data.meta.mergedSaved ? `<span class="badge badge-neutral">合并省 ${ui.data.meta.mergedSaved}</span>` : ''}
          <span class="badge badge-neutral">完结 ${done.length}</span>
          <span class="badge badge-neutral">等待/推迟 ${watching.length}</span>
        </div>
        <div class="${ui.shieldOpen ? '' : 'hidden'} stack-sm" style="padding-top:8px;border-top:1px solid var(--pc-line);">
          ${watching.length ? `<div class="text-xs muted bold">等待对方 / 已推迟 / 前置条件</div><div>${watching.map(compactHtml).join('')}</div>` : ''}
          ${done.length ? `<div class="text-xs muted bold">今日已自动完结（SoR / WAL）</div><div>${done.map(compactHtml).join('')}</div>` : ''}
        </div>
      </div>

      ${showTip ? `
        <div class="tip-card">
          <div class="between">
            <span class="bold" style="color:var(--pc-agent)">规则提案 · 真实干跑</span>
            <button id="btn-dismiss-tip" class="btn-link muted">忽略</button>
          </div>
          <div class="muted leading">${esc(mergedEp.person)} 有 ${mergedEp.mergedCount} 条同类聊天核对，是否用 Core 预览 7 天忽略规则干跑？</div>
          <div><button id="btn-tip-run" class="btn-purple">预览 7 天干跑</button></div>
        </div>
      ` : ''}

      <div class="between text-xs muted" style="padding:2px 4px;">
        <span>本机 Core 忽略规则</span>
        <button id="btn-manage-rules" class="btn-link">${ui.data.rules.length} 条 · 管理</button>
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
  if (!ep) { box.innerHTML = '<div class="empty-box">暂无选中事态。</div>'; return }

  const primaryMember = ep.members[0]
  const citeMap = {}
  if (ep.draftParts) ep.draftParts.forEach((p) => { if (p.cite) citeMap[p.cite.id] = p.cite })
  const activeCite = ui.activeCite ? citeMap[ui.activeCite] : null
  const canSend = !ui.data.meta.frozen && !ep.staleReason
  const undoAllowed = primaryMember?.undoUntil && Date.parse(primaryMember.undoUntil) > Date.now()

  box.innerHTML = `
    ${window.innerWidth <= 960 ? '<div><button id="btn-back-q" class="btn-pill">← 返回队列</button></div>' : ''}

    <div>
      <div class="row-wrap text-xs">
        <span class="badge ${ep.status === 'pending' ? 'badge-purple' : ep.status === 'done' ? 'badge-green' : 'badge-neutral'}">${esc(ep.stageLabel)}</span>
        <span class="muted">${esc(ep.ownerLabel)}</span>
        ${ep.subBadges.map((s) => `<span class="badge badge-neutral">${esc(s)}</span>`).join('')}
        ${ep.isManualMerge ? '<button id="btn-unmerge" class="btn-link muted">拆分合并</button>' : ''}
        <button id="btn-to-canvas" class="btn-link ml-auto">在空间画布中定位 →</button>
      </div>
      <h2 class="detail-h2">${esc(ep.title)}</h2>
    </div>

    ${ep.staleReason ? `
      <div class="panel-warn">
        <span><strong>感知联动保护 ·</strong> ${esc(ep.staleReason)}</span>
        <button id="btn-rerun-stale" class="btn-ink-sm" style="background:var(--pc-warn)">用新消息重跑 ${esc(AGENTS[ep.suggestedAgent || 'claude'].name)}</button>
      </div>
    ` : ''}

    <!-- Living Wiki Summary -->
    <section class="panel-neutral">
      <div class="between text-xs muted">
        <span class="bold" style="color:var(--pc-ink)">活体百科 · 现状摘要</span>
        <span>逐句绑定真实 Core 观测与消息锚点</span>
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
          <span class="bold">① 执行与委派（谁来做 · 在哪做）</span>
          <span class="muted">阶段 1 模拟只读 Worker · 产出自动回填草稿</span>
        </div>
        <div class="row-wrap">
          ${Object.values(AGENTS).map((ag) => `
            <button data-dispatch="${ag.id}" class="btn-chip ${ep.suggestedAgent === ag.id ? 'rec' : ''}">
              ${avatarHtml({ img: ag.img }, 18)}
              <span>交给 ${esc(ag.name)}${ep.suggestedAgent === ag.id ? '（推荐）' : ''}</span>
            </button>
          `).join('')}
          ${ep.externalLink ? `<button id="btn-ext-link" class="btn-ink-sm">${esc(ep.externalLink.label)}</button>` : ''}
        </div>
        ${ep.job ? `
          <div class="job-strip ${ep.job.status === 'stale' ? 'stale' : ''}">
            <div class="between">
              <div class="row bold">
                ${avatarHtml({ img: ep.job.agent }, 20)}
                <span>${esc(ep.job.summary)}</span>
              </div>
              <button data-goto-agent="${ep.job.agent}" class="btn-link">打开执行会话 →</button>
            </div>
            ${ep.job.status === 'running' ? '<div class="progress-track"><div class="progress-fill purple-fill pulse-bar"></div></div>' : ''}
            ${ep.job.bullets?.length ? `<ul>${ep.job.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
          </div>
        ` : '<div class="text-xs muted">点击上方按钮快速预跑，或直接把左侧事态卡拖到最左 64px CLI 运行时槽中派发。</div>'}
        ${rtCtrl.renderEpisodeSessionsHtml(ep)}
      </section>

      <!-- Step 2: Cited Ghost Draft & REAL Core Actions -->
      ${ep.draftParts ? `
        <section class="panel-card elevated">
          <div class="between row-wrap text-xs" style="gap:6px;">
            <div class="row" style="gap:8px;min-width:0;">
              <span class="bold" style="white-space:nowrap;">② 幽灵草稿</span>
              <span class="muted truncate">${esc(ep.targetLabel.replace('（仅演示 WAL，不真发）', ''))}</span>
            </div>
            <span class="muted" style="white-space:nowrap;">点击虚线核对或修订依据</span>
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
            <input id="chief-inline-input" type="text" class="inline-input" placeholder="吩咐改稿，如「语气更温和」" />
            <button data-tone="soft" class="btn-pill">语气更温和</button>
            <button data-tone="short" class="btn-pill">压成一句话</button>
            ${ep.customDraft !== null ? '<button id="btn-restore-cite" class="btn-pill">恢复引用版</button>' : ''}
          </div>

          <div class="action-bar">
            <button id="btn-approve" ${canSend ? '' : 'disabled'} class="btn-ink">${ep.staleReason ? '上下文已过期 · 请先重跑' : '批准外发 ⌘↵'}</button>
            <div style="position:relative">
              <button id="btn-snooze" class="btn-pill">推迟（写 Core） ▾</button>
              <div id="snooze-menu" class="popover-menu ${ui.snoozeOpen ? '' : 'hidden'}">
                <button data-snz="1h">1 小时后提醒（Core）</button>
                <button data-snz="tomorrow">明早 09:30（Core）</button>
                <button data-snz="complete">等这件事办结（Core）</button>
                ${(primaryMember?.replyTargets ?? []).map((rt) => `<button data-snz="reply:${esc(rt.token)}">等回复：${esc(rt.label)}</button>`).join('')}
                <button data-snz="evening">收进今晚晚报</button>
              </div>
            </div>
            <button id="btn-ignore-rule" class="btn-pill muted">以后这类不用管…</button>
            <span class="text-xs muted ml-auto">5s 撤回 · 仅落本地 WAL</span>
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
        <span class="bold" style="color:var(--pc-ink)">进展与交接（${ep.timeline.length}）</span>
        <span>来源真实 Core obligation_history</span>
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
    `准备登记 WAL（发往 ${ep.person}）`,
    async () => {
      try {
        await apiPost('/desk/outbound/approve', { idempotencyKey: key, episodeId: ep.id, targetLabel: ep.targetLabel, text })
        ui.shieldOpen = true
        await refresh()
      } catch (err) {
        setBannerError(`登记 WAL 失败：${err.message}`)
      }
    },
    () => {},
    5,
  )
}

/* ==================== 2D FUNCTIONAL SPATIAL CANVAS ==================== */
function computeCanvasLayout(episodes, axis) {
  const groups = new Map()
  for (const ep of episodes) {
    const k = axis === 'project' ? ep.project : axis === 'person' ? ep.person : (ep.status === 'pending' ? '待我拍板 / 推进中' : ep.status === 'watching' ? '等待对方 / 推迟 / 前置' : '已自动完结')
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
    zones.push({ x: xCursor, y: 24, w, h, label: `${axis === 'project' ? '项目' : axis === 'person' ? '协作对象' : '推进阶段'} · ${k}` })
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
  const layout = computeCanvasLayout(ui.data.episodes, ui.axis)
  $('stage-body').innerHTML = `
    <div class="canvas-col">
      <div class="canvas-bar text-xs">
        <div class="pill-switch">
          <button data-axis="project" class="${ui.axis === 'project' ? 'active' : ''}">按项目事态</button>
          <button data-axis="person" class="${ui.axis === 'person' ? 'active' : ''}">按协作对象</button>
          <button data-axis="stage" class="${ui.axis === 'stage' ? 'active' : ''}">按推进阶段</button>
        </div>
        <div class="row-wrap">
          <button id="btn-connect" class="${ui.connectMode ? 'btn-agent' : 'btn-chip'}">
            ${ui.connectMode ? (ui.connectFrom ? '请点第 2 张卡（被阻塞项）' : '请点第 1 张卡（前置项）') : '+ 连线建 Watch 触发'}
          </button>
          <span class="btn-pill">
            <button id="z-out" style="border:0;background:transparent;cursor:pointer;">−</button>
            <span class="mono" style="width:38px;text-align:center;">${Math.round(ui.zoom * 100)}%</span>
            <button id="z-in" style="border:0;background:transparent;cursor:pointer;">+</button>
          </span>
          <button id="btn-relayout" class="btn-pill">重置排布</button>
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
      const color = e.kind === 'watch' ? '#17634e' : e.kind === 'dashed' ? '#5945c6' : 'rgba(20,20,20,0.22)'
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

/* ==================== PERSONAL AGENT CHAT (Briefings live here!) ==================== */
function renderChiefStage() {
  const latest = ui.data.editions[0]
  const kwChat = ui.data.knowledge.find((k) => k.id.includes('聊天')) || ui.data.knowledge[0]
  const nextH = kwChat?.hours === 48 ? 72 : 48

  $('stage-header').innerHTML = `
    <div class="row" style="gap:12px;">
      ${assistantAv(38)}
      <div>
        <div class="row"><h1 class="stage-title">${esc(assistantDisplayName())}</h1><span class="badge badge-purple">Agent</span></div>
        <div class="text-xs muted">独立私人会话 · 真实 Core 简报以刊物卡投递 · 可直接改知识与派活</div>
      </div>
    </div>
    <div class="row-wrap">
      ${latest ? '<button id="btn-open-latest" class="btn-purple">展开最新简报刊物</button>' : ''}
      ${stopBtnHtml()}
      ${privacyBtnHtml()}
    </div>
  `
  const openBtn = $('btn-open-latest')
  if (openBtn && latest) openBtn.onclick = () => openPaper(latest.id)

  const stream = []
  for (const ed of ui.data.editions) stream.push({ type: 'edition', at: ui.data.meta.fetchedAt - 2_000, ed })
  for (const n of ui.data.notifications) stream.push({ type: 'notif', at: n.deliveredAt, n })
  for (const r of ui.data.chiefReplies) stream.push({ type: 'reply', at: r.at, r })

  $('stage-body').innerHTML = `
    <div class="chat-col">
      <div id="chief-scroll" class="chat-scroll">
        ${stream.map((s) => {
          if (s.type === 'edition') {
            const read = Boolean(ui.data.readIssues[s.ed.id])
            return `
              <div class="chat-row">
                ${assistantAv(34)}
                <div class="stack-sm" style="gap:5px;">
                  <div class="row text-xs"><span class="bold">${esc(assistantDisplayName())}</span><span class="badge badge-purple">刊物</span><span class="muted">${esc(s.ed.vol)}</span></div>
                  <div class="edition-card">
                    <div class="between" style="align-items:flex-start;gap:12px;">
                      <div class="stack-sm" style="gap:4px;">
                        <div class="text-xs bold" style="color:var(--pc-agent)">个人日刊 · ${esc(s.ed.tab)}${read ? ' · 已阅' : ''}</div>
                        <div class="serif" style="font-size:18px;font-weight:600;line-height:1.35;">${esc(s.ed.headline)}</div>
                        <div class="text-xs muted">窗口 ${esc(s.ed.range)} · 变化 ${s.ed.items.length} 项</div>
                      </div>
                      <img src="/assets/group-news.png" alt="" class="edition-thumb" />
                    </div>
                    <div class="row-wrap" style="padding-top:8px;border-top:1px solid var(--pc-line);">
                      <button data-open-iss="${esc(s.ed.id)}" class="btn-ink-sm">展开阅读完整刊物</button>
                      <button data-go-desk="" class="btn-pill">去幕僚台拍板</button>
                    </div>
                  </div>
                </div>
              </div>`
          }
          if (s.type === 'notif') {
            return `
              <div class="chat-row">
                ${assistantAv(34)}
                <div class="stack-sm" style="gap:5px;">
                  <div class="row text-xs"><span class="bold">${esc(assistantDisplayName())}</span><span class="badge badge-neutral">Core 提醒 #${s.n.decisionId}</span><span class="muted">${fmtTime(s.n.deliveredAt)}</span></div>
                  <div class="bubble-notice">
                    <div class="text-sm bold">${esc(s.n.reason)}</div>
                    <div class="text-xs mono muted">引用：${esc((s.n.knowledgeRefs || []).join('、') || '无')}</div>
                    <div class="row-wrap">
                      ${s.n.episodeId ? `<button data-go-desk="${esc(s.n.episodeId)}" class="btn-agent">在幕僚台处理 →</button>` : ''}
                      <button data-dec="${s.n.decisionId}" class="btn-chip">查看判断依据</button>
                    </div>
                  </div>
                </div>
              </div>`
          }
          return `
            <div class="chat-row ${s.r.own ? 'own' : ''}">
              ${s.r.own ? ownerAv(34) : assistantAv(34)}
              <div class="stack-sm" style="gap:4px;align-items:${s.r.own ? 'flex-end' : 'flex-start'}">
                <div class="row text-xs"><span class="bold">${esc(s.r.own ? ownerDisplayName() : assistantDisplayName())}</span><span class="muted">${fmtTime(s.r.at)}</span></div>
                <div class="${s.r.own ? 'bubble-human' : 'bubble-neutral'}">
                  ${esc(s.r.text)}
                  ${s.r.ref ? `<div class="text-xs mono" style="color:var(--pc-agent);margin-top:4px;">依据：${esc(s.r.ref)}</div>` : ''}
                </div>
              </div>
            </div>`
        }).join('')}
      </div>

      <div class="chat-foot">
        <div class="row-wrap">
          ${kwChat ? `<button data-qpa="把聊天提醒时限改为 ${nextH} 小时" class="btn-pill">把聊天提醒时限改为 ${nextH} 小时（写 Core）</button>` : ''}
          <button data-qpa="让 Codex 先预审 MR!17" class="btn-pill">让 Codex 先预审 MR!17</button>
          <button data-qpa="上次为什么提醒 APR_801？" class="btn-pill">上次为什么提醒 APR_801？</button>
        </div>
        <div class="composer-row">
          <input id="pa-input" type="text" placeholder="向 Personal Agent 追问依据、在线修订时限或委派任务..." />
          <button id="pa-send" class="send-circle">↑</button>
        </div>
      </div>
    </div>
  `
  document.querySelectorAll('[data-open-iss]').forEach((b) => { b.onclick = () => openPaper(b.dataset.openIss) })
  document.querySelectorAll('[data-go-desk]').forEach((b) => {
    b.onclick = () => { if (b.dataset.goDesk) ui.selectedId = b.dataset.goDesk; ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() }
  })
  document.querySelectorAll('[data-dec]').forEach((b) => { b.onclick = () => void openDecisionDrawer(Number(b.dataset.dec)) })
  const send = async (text) => {
    if (!text.trim()) return
    await apiPost('/desk/chief/message', { text: text.trim() })
    await refresh()
    const sc = $('chief-scroll'); if (sc) sc.scrollTop = sc.scrollHeight
  }
  document.querySelectorAll('[data-qpa]').forEach((b) => { b.onclick = () => void send(b.dataset.qpa) })
  $('pa-send').onclick = () => void send($('pa-input').value)
  $('pa-input').onkeydown = (e) => { if (e.key === 'Enter') void send($('pa-input').value) }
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
      <div class="text-xs muted" style="letter-spacing:0.2em;text-transform:uppercase;">Pachat.ai · Personal Edition</div>
      <h1 class="serif">个人日刊</h1>
      <div class="text-xs muted">${esc(ed.vol)}</div>
    </div>
    <div class="paper-grid">
      <div class="stack-md">
        <div class="stack-sm">
          <div class="text-xs bold" style="color:var(--pc-agent)">头版导语（Core 实读）</div>
          <h2 class="serif" style="margin:0;font-size:22px;line-height:1.35;">${esc(ed.headline)}</h2>
          <p class="text-sm muted leading" style="margin:0;">${esc(ed.lead)}</p>
        </div>

        ${ed.items.length ? `
          <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
            <div class="text-xs bold muted">本窗口状态变化（/api/briefings）</div>
            ${ed.items.map((it) => `
              <div class="paper-item">
                <div>
                  <span class="badge ${it.group === 'completed' ? 'badge-green' : 'badge-purple'}">${it.group === 'completed' ? '已完结' : it.group === 'escalated' ? '升级' : '新增'}</span>
                  <span class="text-sm bold" style="margin-left:6px;">${esc(it.conclusion)}</span>
                </div>
                ${it.episodeId ? `<button data-p-desk="${esc(it.episodeId)}" class="btn-link">查看档案</button>` : ''}
              </div>
            `).join('')}
          </div>` : ''}

        <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
          <div class="text-xs bold muted">当前最该拍板</div>
          ${ed.topPending.length ? ed.topPending.map((it, i) => `
            <div class="paper-item">
              <div>
                <div class="text-sm bold"><span class="serif" style="margin-right:6px;">${i + 1}.</span>${esc(it.title)}</div>
                <div class="text-xs muted" style="margin-top:2px;">${esc(it.meta)}</div>
              </div>
              <div class="row">
                <button data-p-desk="${esc(it.episodeId)}" class="btn-purple">送进幕僚台</button>
                <button data-p-canvas="${esc(it.episodeId)}" class="btn-pill">定位画布</button>
              </div>
            </div>
          `).join('') : '<div class="empty-box">暂无待拍板事项</div>'}
          ${ui.data.deferredToEvening.length ? `<div class="badge badge-purple" style="padding:8px 12px;border-radius:12px;">本次收进晚报：${esc(ui.data.deferredToEvening.join('、'))}</div>` : ''}
        </div>
      </div>

      <aside class="paper-side">
        <div class="stack-sm">
          <div class="text-xs bold muted">静默替你盯完</div>
          <ul class="text-xs muted leading" style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;">
            ${ed.quiet.map((q) => `<li>${esc(q)}</li>`).join('')}
          </ul>
        </div>
        <div class="stack-sm" style="padding-top:14px;border-top:1px solid var(--pc-line);">
          <div class="text-xs muted leading">刊物内不塞重编辑表单，读完合卷即可回 Personal Agent 会话追问。</div>
          <button id="btn-read-done" class="${read ? 'btn-green' : 'btn-ink'}">${read ? '本期已阅毕归档' : '标记本期阅毕'}</button>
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
      ${linked ? '<button id="btn-room-ep" class="btn-purple">关联待拍板事态 → 去幕僚台</button>' : ''}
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
        <div class="text-xs muted">${esc(ag.role)} · 产出自动回填幕僚台草稿</div>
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
          <strong>阶段 1 说明：</strong>此处模拟 Pachat 既有的 <code>LocalAgentJob</code> 只读备料通道，绑定真实 Core 义务 ID 与上下文版本号 <code>contextRev</code>。收到新消息时自动标为「已过期」，状态完结仍以记录系统实查为准。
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
              ${l.episodeId ? `<button data-ag-ep="${esc(l.episodeId)}" class="btn-link">回幕僚台查看 →</button>` : ''}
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
      <div class="text-xs bold">证据引用</div>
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
    : '<div class="empty-box">暂无已启用规则。可在任意事态中点「以后这类不用管…」或在画布拖入忽略槽创建。</div>'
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

function openPalette() {
  const cmds = [
    { label: '打开 / 退出「我」Super Agent 空间 (⌘0)', fn: () => { meCtrl.toggleMeStage() } },
    { label: '我 · 活页面与文件（Pages & Files）', fn: () => { meCtrl.openMeStage('pages') } },
    { label: '我 · 自动化（Routines · 7 天预演）', fn: () => { meCtrl.openMeStage('routines') } },
    { label: '我 · 技能与 Agent 蓝图（SKILL.md）', fn: () => { meCtrl.openMeStage('skills') } },
    { label: '我 · 连接器与三档权限（Apps）', fn: () => { meCtrl.openMeStage('connectors') } },
    { label: '我 · 记忆与知识（Memory.md / Soul.md）', fn: () => { meCtrl.openMeStage('memory') } },
    { label: '切到幕僚台 · 智能队列 (⌘1)', fn: () => { ui.route = 'desk'; ui.deskSub = 'queue'; renderAll() } },
    { label: '切到幕僚台 · 空间画布 (⌘2)', fn: () => { ui.route = 'desk'; ui.deskSub = 'canvas'; renderAll() } },
    { label: '打开 Personal Agent 会话与简报 (⌘3)', fn: () => { ui.route = 'chief'; ui.chiefUnread = false; renderAll() } },
    { label: '更换头像、昵称与助手形象', fn: () => { meCtrl.openProfileModal('me') } },
    { label: '打开 Vault 凭证保险箱', fn: () => { meCtrl.openSettingsModal('vault') } },
    { label: '打开软件设置 (⌘,)', fn: () => { meCtrl.openSettingsModal('general') } },
    { label: '折叠 / 展开左侧 Runtime Dock (⌘⇧B)', fn: () => { rtCtrl.toggleDockCollapse() } },
  ]
  $('palette-input').value = ''
  $('palette-list').innerHTML = cmds.map((c, i) => `<button data-pcmd="${i}" class="palette-btn"><span>${esc(c.label)}</span><span class="muted">↵</span></button>`).join('')
  $('palette-list').querySelectorAll('[data-pcmd]').forEach((b) => {
    b.onclick = async () => { $('modal-palette').classList.add('hidden'); await cmds[Number(b.dataset.pcmd)].fn() }
  })
  $('modal-palette').classList.remove('hidden')
  $('palette-input').focus()
}

/* ==================== GLOBAL BINDINGS ==================== */
$('btn-palette').onclick = openPalette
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

let meCtrl = null
const rtCtrl = createRuntimeController({
  $, ui, esc, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, openInfoModal, avatarHtml,
  onDockCollapseChange: (collapsed) => meCtrl?.syncDockCollapsedFromRail(collapsed),
})
meCtrl = createMeController({
  $, ui, esc, uuid, fmtTime, apiPost, refresh, renderAll, stopBtnHtml, privacyBtnHtml, showUndo, openPaper, bindStageChrome, rtCtrl,
})
meCtrl.applyInitialDockPref()

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey
  if (mod && e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); rtCtrl.toggleDockCollapse() }
  else if (e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); rtCtrl.focusSlotByNumber(Number(e.key)) }
  else if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette() }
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
connectSse()
