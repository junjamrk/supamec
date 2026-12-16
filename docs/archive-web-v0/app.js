// SupaMec · Personal Digital Twin Web Workspace
// Calm, high-signal desktop UI (Linear × Things 3 × Raycast)
// Zero build step · Live SSE observability · Unified Focus Drawer

const state = {
  view: 'home', // 'home' | 'tracking' | 'memory' | 'coding' | 'meeting' | 'settings'
  radarOpen: false,
  radarTab: 'all', // 'all' | 'accepted' | 'filtered'
  trackingFilter: 'all', // 'all' | 'waiting' | 'investigating' | 'needs_you' | 'done'
  memoryTab: 'all', // 'all' | 'project' | 'doc' | 'me'
  memorySearch: '',
  codingSessionKey: null,
  meetingSessionKey: null,
  teleprompter: false,

  // Live backend state
  identity: null,
  capabilities: {},
  sseState: 'connecting',
  autonomy: { paused: false, paused_until: null, preset: 'balanced', rules: [], markdown: '' },
  sessions: new Map(),
  sessionDetails: new Map(),
  matters: new Map(),
  liveWatchers: [],
  connectors: [],
  activeLanes: [],
  tracesByTurn: new Map(),
  radarSignals: [],
  radarStats: {
    windowMinutes: 60,
    acceptedCount: 0,
    filteredCount: 0,
    watcherHitCount: 0,
    autoHandledCount: 0,
    knowledgeLearnedCount: 0,
    lastSignalAt: null,
  },
  knowledgeSummary: {
    sourceCount: 0,
    nodeCount: 0,
    recentSources: [],
    autoLearnUsedToday: 0,
    autoLearnDailyLimit: 20,
    ignoredPatterns: [],
  },
  knowledgeSources: [],
  knowledgeDetails: new Map(),
  knowledgeExcerpts: new Map(),
  profileTraits: [],
  ledger: [],
  memoryFiles: [],
  selectedMemoryFile: 'SOUL.md',
  memoryDraft: '',
  memoryDirty: false,
  pulseSummary: null,
  activeMeetingId: null,
  meetingPaused: false,
  meetingWhispers: new Map(),
  meetingTranscripts: new Map(),
  earAlert: null,
  badge: { needs_you: 0, active_watchers: 0, knowledge_sources: 0, active_lanes: 0 },

  // v5 Overhaul state: real-time personal Feishu, opt-in repo learning, voice/minutes, Codex isolation
  larkChatOps: null,
  voiceStatus: null,
  feishuMinutes: [],
  repoCandidates: [],
  repoCandidatesLoaded: false,
  selectedRepoPaths: new Set(),
  knowledgeProgress: new Map(), // job_id -> KnowledgeProgressEvent
  codexCleanupReport: null,
  isolatedCodexHomeDir: null,
  syncingMinutes: false,

  // v5.1 Transparency & Agent Plan state
  liveFeedFilter: 'all', // 'all' | 'processing' | 'handled' | 'unhandled'
  planStepSelection: new Map(), // matterId -> Set<stepId>
  rethinkState: new Map(), // matterId -> { open, text, loading }
  excludedBanner: new Map(), // matterId -> { title, sourceId }
  forcingSignals: new Set(), // signalId
  approvingMatters: new Set(), // matterId

  // v6.0 2-Column Case-Centric SuperAgent Workbench state
  availableRepos: [], // [{ name, path, learned, keywords }]
  wbTab: 'inbox', // 'inbox' | 'running' | 'feed'
  wbSelected: null, // { kind: 'matter' | 'watcher' | 'worktree' | 'signal', id: string }
  wbReplyOpen: new Set(), // matterId
  wbInvestigateOpen: new Set(), // matterId
  wbAlsoInvestigate: new Set(), // matterId
  wbRepoSelection: new Map(), // matterId -> Set<repoName>
  wbGoalDraft: new Map(), // matterId -> string
  wbTracesBySession: new Map(), // sessionKey -> TraceEvent[]
  wbLoadedKeys: new Set(), // cache key for lazy detail fetches
  wbDispatching: new Set(), // matterId
  wbSpawningFix: new Set(), // matterId
  wbAutoOpenDetails: new Set(), // matterId
  wbRepoPickerOpen: new Set(), // matterId
  wbTaskStripCollapsed: new Set(), // matterId
  wbPendingSessions: new Set(), // sessionKey currently awaiting partner reply
  wbOptimisticMsgs: new Map(), // sessionKey -> [{ id, text, created_at }]
  wbRunningSteps: new Set(), // stepId
  wbDraftingReply: new Set(), // matterId
  globalAutopilotMode: 'default', // 'default' (need my confirm) | 'auto' (AI advances, asks on sensitive)
  engineLogs: {
    loading: false,
    entries: [],
    log_file: '~/.supamec/logs/engine.log',
    crash_file: '~/.supamec/logs/crash.log',
    crash_tail: '',
    level: 'all',
    scope: '',
    error: '',
  },
  providersState: {
    loading: false,
    activeProviderId: '',
    activeModel: '',
    providers: [],
    probeResult: null,
    probing: false,
    switching: false,
    showCustomForm: false,
    draftModels: {},
    error: '',
  },
  newTaskKind: 'investigate', // 'investigate' | 'worktree_fix' | 'watcher'

  // Inline edits & floating global command reply
  draftEdits: new Map(), // matterId -> { editing, text }
  inlineTurn: null, // { prompt, reply, entities, loading, turnId, sessionKey }
  smartPaste: null, // { label, text }

  // Unified Right Focus Drawer
  drawerOpen: false,
  drawerMode: null, // 'matter' | 'tracking' | 'knowledge' | 'feishu'
  drawerPayload: null,
  feishuCtxCache: new Map(),

  // Misc
  sse: null,
  sseRetryMs: 1200,
  theme: 'auto',
  busy: new Set(),
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// ============================================================================
// UTILITIES
// ============================================================================

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? n : n * 1000;
}

function relTime(ts) {
  const ms = toMs(ts);
  if (!ms) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 30) return '刚刚';
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}小时前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function clockTime(ts) {
  const ms = toMs(ts);
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function waitDurationText(w) {
  const now = Date.now();
  const created = toMs(w.created_at);
  const deadline = toMs(w.deadline_at);
  const waitedMin = created ? Math.max(1, Math.floor((now - created) / 60_000)) : 0;
  const waitedStr = waitedMin >= 60 ? `已等 ${Math.floor(waitedMin / 60)} 小时` : `已等 ${waitedMin} 分钟`;
  if (deadline && deadline > now && w.status === 'active') {
    const remMin = Math.max(1, Math.ceil((deadline - now) / 60_000));
    const remStr = remMin >= 60 ? `${Math.ceil(remMin / 60)} 小时后提醒` : `${remMin} 分钟后提醒`;
    return `${waitedStr} · ${remStr}`;
  }
  if (w.status === 'expired') return `${waitedStr} · 已超期`;
  return waitedStr;
}

function initialsOf(name, fb = '我') {
  const clean = String(name || '').replace(/^[^\w\u4e00-\u9fa5]+/, '').trim();
  return clean ? clean.slice(0, 2) : fb;
}

function renderSimpleMarkdown(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const safe = esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br/>');
  return safe;
}

function toast(msg, kind = 'info') {
  const stack = $('#toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'error' : kind === 'success' ? 'success' : ''}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 2800);
}

async function apiJson(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (/load failed|failed to fetch|networkerror|fetch failed|econnrefused/i.test(raw)) {
      throw new Error(
        `本地分身引擎未连接（请先在终端启动 npm start，排查日志：~/.supamec/logs/engine.log）`,
      );
    }
    throw err;
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error(body?.error || body?.message || `HTTP ${res.status}`);
  }
  return body;
}

function openExternalUrl(url) {
  if (!url) return;
  if (window.webkit?.messageHandlers?.spyMac?.postMessage) {
    try {
      window.webkit.messageHandlers.spyMac.postMessage({ action: 'openExternal', url });
      return;
    } catch {
      // fall through
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function openInMacTerminal({ repo = '.', thread = '', command = '' } = {}) {
  const cmd = command || (thread ? `cd "${repo}" && codex resume ${thread}` : `cd "${repo}"`);
  if (window.webkit?.messageHandlers?.spyMac?.postMessage) {
    try {
      window.webkit.messageHandlers.spyMac.postMessage({
        action: 'openTerminal',
        cwd: repo,
        worktree: repo,
        threadId: thread,
        thread_id: thread,
        command: cmd,
      });
      toast('已拉起本地终端', 'success');
      return;
    } catch {
      // fall through
    }
  }
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(cmd).then(() => toast('已复制终端命令到剪贴板', 'success')).catch(() => toast(cmd));
  } else {
    toast(cmd);
  }
}

function detectSmartPaste(raw) {
  const t = String(raw || '').trim();
  if (!t) return null;
  if (/https?:\/\/[^\s]*?(feishu\.cn|larkoffice\.com|doubao\.com)\/(docx|docs|wiki|base)\//i.test(t)) {
    return { label: '飞书文档 / Wiki 链接', text: t };
  }
  if (/https?:\/\/[^\s]*?(code\.byted\.org|github\.com)\//i.test(t)) {
    return { label: '代码仓 / MR 链接', text: t };
  }
  if (/^https?:\/\/\S+$/i.test(t)) {
    return { label: '网页链接', text: t };
  }
  if (/^(\/Users\/|~\/|\.\.?\/)\S+$/.test(t)) {
    return { label: '本地代码路径', text: t };
  }
  return null;
}

function isAutonomyPaused() {
  return Boolean(state.autonomy.paused || state.autonomy.preset === 'ask_all');
}

function hasHumanBlocker(m) {
  return Boolean(m?.autopilot_blocker && !m.autopilot_blocker.auto_requested);
}

function getActiveTasks() {
  return Array.from(state.matters.values())
    .filter((m) => Boolean(m.is_task) && m.task_stage !== 'resolved' && m.status !== 'dismissed')
    .sort((a, b) => {
      const aRun = a.status === 'investigating' ? 0 : 1;
      const bRun = b.status === 'investigating' ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return toMs(b.updated_at) - toMs(a.updated_at);
    });
}

function getPendingMatters() {
  const openSet = new Set(['pending_approval', 'delayed_countdown', 'intercepted']);
  const raw = Array.from(state.matters.values())
    .filter((m) => (!m.is_task && openSet.has(m.status)) || (Boolean(m.is_task) && m.task_stage !== 'resolved' && m.status !== 'dismissed' && hasHumanBlocker(m)))
    .sort((a, b) => {
      const aBlk = hasHumanBlocker(a) ? 0 : 1;
      const bBlk = hasHumanBlocker(b) ? 0 : 1;
      if (aBlk !== bBlk) return aBlk - bBlk;
      const aRed = Array.isArray(a.redline_reasons) && a.redline_reasons.length > 0 ? 0 : 1;
      const bRed = Array.isArray(b.redline_reasons) && b.redline_reasons.length > 0 ? 0 : 1;
      if (aRed !== bRed) return aRed - bRed;
      return toMs(b.updated_at) - toMs(a.updated_at);
    });

  // v5 Defense-in-Depth Invariant: at most 1 live conversational reply card per Feishu chat
  const seenReplySession = new Set();
  const deduped = [];
  for (const m of raw) {
    if ((m.kind === 'reply' || m.kind === 'send') && m.origin_session_key?.startsWith('lark:')) {
      if (seenReplySession.has(m.origin_session_key)) continue;
      seenReplySession.add(m.origin_session_key);
    }
    deduped.push(m);
  }
  return deduped;
}

function getRecentHandledMatters() {
  return Array.from(state.matters.values())
    .filter(
      (m) =>
        m.status === 'sent' ||
        m.status === 'undone' ||
        (m.status === 'dismissed' &&
          (m.resolved_via === 'human_replied_in_feishu' || m.resolved_via === 'task_resolved')),
    )
    .sort((a, b) => toMs(b.updated_at) - toMs(a.updated_at))
    .slice(0, 14);
}

function computeWatcherStage(w) {
  if (w.status === 'cancelled') return 'done';
  if (w.stage && ['waiting', 'investigating', 'needs_you', 'done'].includes(w.stage)) {
    return w.stage;
  }
  if (w.status === 'triggered' || w.status === 'expired') return 'needs_you';
  return 'waiting';
}

function getUnifiedTrackingItems() {
  const items = [];
  const coveredTopicKeys = new Set();

  for (const w of state.liveWatchers) {
    const stage = computeWatcherStage(w);
    if (w.route_session_key && w.route_session_key.startsWith('topic:')) {
      coveredTopicKeys.add(w.route_session_key);
    }
    const linkedMatter = w.matter_id ? state.matters.get(w.matter_id) : null;
    items.push({
      id: w.id,
      kind: 'watcher',
      title: w.title,
      stage,
      status: w.status,
      sourceKind: w.source_kind || 'feishu',
      targetName: w.target_sender_name || '',
      chatId: w.target_chat_id || null,
      routeSessionKey: w.route_session_key || 'chief',
      note:
        w.progress_note ||
        w.trigger_summary ||
        (stage === 'waiting' ? waitDurationText(w) : w.condition_desc),
      waitText: waitDurationText(w),
      matterId: w.matter_id || null,
      matter: linkedMatter || null,
      watcher: w,
      updatedAt: toMs(w.updated_at || w.created_at),
    });
  }

  // Merge standalone topic:* sessions cleanly into the same Tracking view
  for (const sess of state.sessions.values()) {
    if (sess.kind !== 'topic' || coveredTopicKeys.has(sess.session_key)) continue;
    const lane = state.activeLanes.find((l) => l.session_key === sess.session_key);
    const openM = Array.from(state.matters.values()).find(
      (m) =>
        (m.origin_session_key === sess.session_key || m.origin_title === sess.title) &&
        ['pending_approval', 'delayed_countdown', 'intercepted'].includes(m.status),
    );
    const stage = lane ? 'investigating' : openM ? 'needs_you' : 'waiting';
    items.push({
      id: sess.session_key,
      kind: 'topic',
      title: sess.title,
      stage,
      status: 'active',
      sourceKind: 'feishu',
      targetName: '',
      chatId: sess.metadata?.origin_chat_id || sess.metadata?.chat_ids?.[0] || null,
      routeSessionKey: sess.session_key,
      note: lane?.step_label || sess.last_message_preview || sess.subtitle || '持续跟进中',
      waitText: relTime(sess.last_activity_at),
      matterId: openM?.id || null,
      matter: openM || null,
      session: sess,
      updatedAt: toMs(sess.last_activity_at),
    });
  }

  const stageRank = { investigating: 0, needs_you: 1, waiting: 2, done: 3 };
  return items.sort(
    (a, b) => (stageRank[a.stage] ?? 9) - (stageRank[b.stage] ?? 9) || b.updatedAt - a.updatedAt,
  );
}

function getCodingSessions() {
  return Array.from(state.sessions.values())
    .filter((s) => s.kind === 'codex')
    .sort((a, b) => toMs(b.last_activity_at) - toMs(a.last_activity_at));
}

function getMeetingSessions() {
  return Array.from(state.sessions.values())
    .filter((s) => s.kind === 'meeting')
    .sort((a, b) => toMs(b.last_activity_at) - toMs(a.last_activity_at));
}

function stageLabel(stage) {
  if (stage === 'investigating') return '⚡ 查证中';
  if (stage === 'needs_you') return '🟠 待拍板';
  if (stage === 'done') return '✅ 已闭环';
  return '🔵 等回复';
}

function sourceBadgeLabel(kind) {
  const map = {
    feishu: '飞书',
    meego: 'Meego',
    codebase: 'Codebase',
    bits: 'BITS',
    oncall: 'Oncall',
    meeting: '会议',
    browser: '文档',
    git: '本地代码',
    any: '全平台',
  };
  return map[kind] || '综合';
}

function memoryOriginLabel(mode) {
  if (mode === 'auto_doc') return '✨ 工作文档';
  if (mode === 'auto_repo') return '📦 代码仓';
  if (mode === 'auto_meeting') return '🎙️ 会议纪要';
  if (mode === 'auto_browser') return '🌐 常看文档';
  if (mode === 'auto_conversation') return '💬 对话排障沉淀';
  return '👤 手动授权';
}

// ============================================================================
// DATA LOADING & SSE LIVE CONNECTION
// ============================================================================

async function loadBootstrap({ silent = false } = {}) {
  try {
    const data = await apiJson('/api/bootstrap-state');
    state.identity = data.identity || null;
    state.capabilities = data.capabilities || {};
    state.activeLanes = Array.isArray(data.activeLanes) ? data.activeLanes : [];
    state.liveWatchers = Array.isArray(data.liveWatchers) ? data.liveWatchers : [];
    state.connectors = Array.isArray(data.connectors) ? data.connectors : [];
    state.radarSignals = Array.isArray(data.radarSignals) ? data.radarSignals : [];
    if (data.radarStats) state.radarStats = { ...state.radarStats, ...data.radarStats };
    state.profileTraits = Array.isArray(data.profileTraits) ? data.profileTraits : [];
    state.pulseSummary = data.pulseSummary || null;
    state.activeMeetingId = data.activeMeetingId || null;
    state.meetingPaused = Boolean(data.meetingPaused);
    if (data.badge) state.badge = { ...state.badge, ...(data.badge.counts || {}), ...data.badge };
    if (data.larkChatOps !== undefined) state.larkChatOps = data.larkChatOps;
    if (data.voiceStatus !== undefined) state.voiceStatus = data.voiceStatus;
    if (Array.isArray(data.feishuMinutes)) state.feishuMinutes = data.feishuMinutes;
    if (data.isolatedCodexHomeDir !== undefined) state.isolatedCodexHomeDir = data.isolatedCodexHomeDir;
    if (Array.isArray(data.availableRepos)) state.availableRepos = data.availableRepos;
    if (Array.isArray(data.activeKnowledgeProgress)) {
      state.knowledgeProgress.clear();
      for (const p of data.activeKnowledgeProgress) {
        if (p?.job_id) state.knowledgeProgress.set(p.job_id, p);
      }
    }

    if (data.autonomy) {
      state.autonomy = {
        paused: Boolean(data.autonomy.paused),
        paused_until: data.autonomy.paused_until || null,
        preset: data.autonomy.preset || (data.autonomy.paused ? 'ask_all' : 'balanced'),
        rules: Array.isArray(data.autonomy.rules) ? data.autonomy.rules : [],
        markdown: data.autonomy.markdown || '',
      };
    }

    if (data.knowledgeSummary) {
      state.knowledgeSummary = { ...state.knowledgeSummary, ...data.knowledgeSummary };
      if (Array.isArray(data.knowledgeSummary.recentSources)) {
        state.knowledgeSources = data.knowledgeSummary.recentSources;
      }
    }

    state.sessions.clear();
    for (const s of data.sessions || []) {
      if (s?.session_key) state.sessions.set(s.session_key, s);
    }

    state.matters.clear();
    for (const m of [...(data.openMatters || []), ...(data.recentHandledMatters || [])]) {
      if (m?.id) state.matters.set(m.id, m);
    }

    if (data.globalAutopilotMode) {
      state.globalAutopilotMode =
        data.globalAutopilotMode === 'auto' || data.globalAutopilotMode === 'autopilot' ? 'auto' : 'default';
    }
    if (data.providerSelection) {
      state.providersState.activeProviderId = data.providerSelection.providerId || '';
      state.providersState.activeModel = data.providerSelection.model || '';
    }
    if (state.activeMeetingId) {
      state.meetingSessionKey = `meeting:${state.activeMeetingId}`;
    }

    renderAll();
  } catch (err) {
    if (!silent) toast(`加载状态失败：${err.message}`, 'error');
  }
}

async function loadSessionDetail(sessionKey) {
  if (!sessionKey) return null;
  try {
    const data = await apiJson(`/api/sessions/${encodeURIComponent(sessionKey)}`);
    state.sessionDetails.set(sessionKey, data);
    if (data.session?.session_key) state.sessions.set(data.session.session_key, data.session);
    for (const m of data.matters || []) {
      if (m?.id) state.matters.set(m.id, m);
    }
    if (data.tracesByTurn && typeof data.tracesByTurn === 'object') {
      for (const [tid, evs] of Object.entries(data.tracesByTurn)) {
        state.tracesByTurn.set(tid, evs);
      }
    }
    return data;
  } catch {
    return null;
  }
}

async function loadKnowledgeList() {
  try {
    const data = await apiJson('/api/knowledge');
    state.knowledgeSources = Array.isArray(data.sources) ? data.sources : [];
    state.knowledgeSummary = {
      ...state.knowledgeSummary,
      sourceCount: data.sourceCount ?? state.knowledgeSources.length,
      nodeCount: data.nodeCount ?? state.knowledgeSummary.nodeCount,
      autoLearnUsedToday: data.autoLearnUsedToday ?? state.knowledgeSummary.autoLearnUsedToday,
      autoLearnDailyLimit: data.autoLearnDailyLimit ?? state.knowledgeSummary.autoLearnDailyLimit,
      ignoredPatterns: Array.isArray(data.ignoredPatterns)
        ? data.ignoredPatterns
        : state.knowledgeSummary.ignoredPatterns,
    };
    const prof = await apiJson('/api/memory/profile').catch(() => null);
    if (prof?.traits) state.profileTraits = prof.traits;
    await loadRepoCandidates();
  } catch {
    // ignore
  }
}

async function loadRepoCandidates() {
  try {
    const res = await apiJson('/api/knowledge/repos');
    if (Array.isArray(res?.candidates)) {
      state.repoCandidates = res.candidates;
      state.repoCandidatesLoaded = true;
    }
    if (Array.isArray(res?.activeProgress)) {
      for (const p of res.activeProgress) {
        if (p?.job_id) state.knowledgeProgress.set(p.job_id, p);
      }
    }
  } catch {
    // ignore
  }
}

async function loadMinutesRecords() {
  try {
    const res = await apiJson('/api/minutes');
    if (Array.isArray(res?.records)) state.feishuMinutes = res.records;
    if (res?.voiceStatus) state.voiceStatus = res.voiceStatus;
  } catch {
    // ignore
  }
}

async function loadKnowledgeDetail(sourceId) {
  if (!sourceId) return null;
  try {
    const detail = await apiJson(`/api/knowledge/${encodeURIComponent(sourceId)}`);
    state.knowledgeDetails.set(sourceId, detail);
    return detail;
  } catch {
    return null;
  }
}

async function loadKnowledgeNodeExcerpt(sourceId, nodeId) {
  if (!sourceId || !nodeId) return null;
  const key = `${sourceId}::${nodeId}`;
  try {
    const res = await apiJson(
      `/api/knowledge/${encodeURIComponent(sourceId)}/nodes/${encodeURIComponent(nodeId)}`,
    );
    state.knowledgeExcerpts.set(key, res);
    return res;
  } catch {
    return null;
  }
}

async function loadFeishuContext(chatId) {
  if (!chatId) return null;
  try {
    const data = await apiJson(`/api/channels/lark/${encodeURIComponent(chatId)}/context?limit=40`);
    state.feishuCtxCache.set(chatId, data);
    return data;
  } catch {
    return null;
  }
}

async function loadSettingsData() {
  try {
    const [led, mem, auto] = await Promise.all([
      apiJson('/api/ledger?limit=40').catch(() => null),
      apiJson('/api/memory').catch(() => null),
      apiJson('/api/autonomy').catch(() => null),
    ]);
    if (led?.ledger) state.ledger = led.ledger;
    else if (Array.isArray(led?.entries)) state.ledger = led.entries;
    if (Array.isArray(mem?.files)) {
      state.memoryFiles = mem.files;
      const active = state.memoryFiles.find((f) => f.name === state.selectedMemoryFile) || state.memoryFiles[0];
      if (active && !state.memoryDirty) {
        state.selectedMemoryFile = active.name;
        state.memoryDraft = active.content || '';
      }
    }
    if (auto?.autonomy) {
      state.autonomy = { ...state.autonomy, ...auto.autonomy };
    }
  } catch {
    // ignore
  }
}

async function loadMeetingData(meetingId) {
  if (!meetingId) return;
  try {
    const [wh, tr] = await Promise.all([
      apiJson(`/api/meetings/${encodeURIComponent(meetingId)}/whispers`).catch(() => null),
      apiJson(`/api/meetings/${encodeURIComponent(meetingId)}/transcript`).catch(() => null),
    ]);
    if (Array.isArray(wh?.whispers)) state.meetingWhispers.set(meetingId, wh.whispers);
    if (Array.isArray(tr?.entries)) state.meetingTranscripts.set(meetingId, tr.entries);
  } catch {
    // ignore
  }
}

function connectSSE() {
  if (state.sse) {
    try { state.sse.close(); } catch {}
    state.sse = null;
  }
  state.sseState = 'connecting';
  renderChrome();

  const es = new EventSource('/api/events');
  state.sse = es;

  es.onopen = () => {
    state.sseState = 'online';
    state.sseRetryMs = 1200;
    renderChrome();
  };

  es.onerror = () => {
    state.sseState = 'offline';
    renderChrome();
    try { es.close(); } catch {}
    state.sse = null;
    setTimeout(connectSSE, state.sseRetryMs);
    state.sseRetryMs = Math.min(10_000, Math.round(state.sseRetryMs * 1.6));
  };

  const on = (eventName, handler) => {
    es.addEventListener(eventName, (ev) => {
      try {
        handler(JSON.parse(ev.data));
      } catch {
        // ignore parse errors
      }
    });
  };

  on('radar.signal', (data) => {
    if (data.signal) {
      state.radarSignals = [data.signal, ...state.radarSignals.filter((s) => s.id !== data.signal.id)].slice(0, 120);
    }
    if (data.stats) state.radarStats = { ...state.radarStats, ...data.stats };
    renderPulseBar();
    if (state.radarOpen) renderRadarPanel();
    if (state.view === 'home') {
      renderHomeHeaderStatsOnly();
      renderLiveFeishuFeedSlotOnly();
    }
  });

  on('watcher.updated', (data) => {
    if (Array.isArray(data.watchers)) {
      state.liveWatchers = data.watchers;
    } else if (data.watcher) {
      const idx = state.liveWatchers.findIndex((w) => w.id === data.watcher.id);
      if (idx >= 0) state.liveWatchers[idx] = data.watcher;
      else state.liveWatchers.unshift(data.watcher);
    }
    renderChrome();
    if (state.view === 'home' || state.view === 'tracking') renderStage();
    if (state.drawerOpen && state.drawerMode === 'tracking') renderDrawer();
  });

  on('matter.updated', (data) => {
    const prev = data.matter?.id ? state.matters.get(data.matter.id) : null;
    if (data.matter?.id) {
      state.matters.set(data.matter.id, data.matter);
      if (
        prev?.status === 'investigating' &&
        data.matter.status === 'pending_approval' &&
        data.matter.recommended_action === 'investigated'
      ) {
        toast(`📋 「${data.matter.title}」根因排查已完成，点击查看结论`, 'success');
        if (state.wbSelected?.kind === 'matter' && state.wbSelected.id === data.matter.id) {
          state.wbTab = data.matter.is_task ? 'running' : 'inbox';
        }
      }
    }
    renderChrome();
    if ((state.view === 'home' || state.view === 'tracking') && !isWorkbenchInputFocused()) {
      renderStage();
    } else if (state.view === 'home') {
      const listPane = $('#wb-list-pane');
      if (listPane) listPane.innerHTML = renderWorkbenchListInner();
    }
    if (state.drawerOpen && (state.drawerMode === 'matter' || state.drawerMode === 'tracking')) {
      renderDrawer();
    }
  });

  on('connector.updated', (data) => {
    if (Array.isArray(data.connectors)) state.connectors = data.connectors;
    renderPulseBar();
    if (state.radarOpen) renderRadarPanel();
    if (state.view === 'settings') renderStage();
  });

  on('autonomy.updated', (data) => {
    if (data.autonomy) {
      state.autonomy = {
        ...state.autonomy,
        ...data.autonomy,
        preset: data.autonomy.preset || (data.autonomy.paused ? 'ask_all' : 'balanced'),
      };
      if (data.autonomy.autopilot_mode) {
        state.globalAutopilotMode =
          data.autonomy.autopilot_mode === 'auto' || data.autonomy.autopilot_mode === 'autopilot' ? 'auto' : 'default';
      } else if (typeof data.autonomy.paused === 'boolean') {
        state.globalAutopilotMode = data.autonomy.paused ? 'default' : state.globalAutopilotMode;
      }
    }
    renderChrome();
    if (state.view === 'settings') renderStage();
  });

  on('knowledge.updated', (data) => {
    if (data.summary) {
      state.knowledgeSummary = { ...state.knowledgeSummary, ...data.summary };
      if (Array.isArray(data.summary.recentSources)) {
        state.knowledgeSources = data.summary.recentSources;
      }
    }
    if (data.deletedSourceId) {
      state.knowledgeSources = state.knowledgeSources.filter((s) => s.id !== data.deletedSourceId);
      state.knowledgeDetails.delete(data.deletedSourceId);
    }
    renderChrome();
    if (state.view === 'memory') {
      void loadRepoCandidates().then(() => renderStage());
    }
  });

  on('knowledge.progress', (data) => {
    const p = data.progress || data;
    if (!p?.job_id) return;
    if (p.stage === 'done' || p.stage === 'error') {
      state.knowledgeProgress.set(p.job_id, p);
      if (state.view === 'memory') renderStage();
      setTimeout(() => {
        state.knowledgeProgress.delete(p.job_id);
        if (state.view === 'memory') {
          void loadRepoCandidates().then(() => renderStage());
        }
      }, 2200);
      if (p.stage === 'done') {
        toast(`✅ ${p.detail || `「${p.title}」学习完成`}`, 'success');
      } else {
        toast(`⚠️ ${p.detail || `「${p.title}」学习失败`}`, 'error');
      }
    } else {
      state.knowledgeProgress.set(p.job_id, p);
      if (state.view === 'memory') renderStage();
    }
  });

  on('lane.status', (data) => {
    state.activeLanes = Array.isArray(data.activeLanes) ? data.activeLanes : [];
    renderChrome();
    if (state.view === 'home') {
      if (!isWorkbenchInputFocused()) renderStage();
      else renderWorkbenchLiveTimelineSlot();
    } else if (state.view === 'tracking') {
      renderStage();
    }
  });

  on('trace.event', (data) => {
    const ev = data.event || data;
    if (!ev?.turn_id) return;
    // v7.0 Q9: STRICTLY ignore noisy per-token streaming fragments (`draft_delta`, `reasoning_delta`, `tool_output`, `turn_start`)!
    if (
      ev.kind === 'draft_delta' ||
      ev.kind === 'reasoning_delta' ||
      ev.kind === 'tool_output' ||
      ev.kind === 'turn_start'
    ) {
      return;
    }
    const list = state.tracesByTurn.get(ev.turn_id) || [];
    list.push(ev);
    state.tracesByTurn.set(ev.turn_id, list);
    if (ev.session_key) {
      const sList = state.wbTracesBySession.get(ev.session_key) || [];
      sList.push(ev);
      if (sList.length > 30) sList.shift();
      state.wbTracesBySession.set(ev.session_key, sList);
      renderWorkbenchLiveTimelineSlot();
    }
    if (state.inlineTurn?.loading && ev.session_key === 'chief') {
      state.inlineTurn.stepText = ev.title || ev.content || '思考与查证中…';
      renderInlineTurn();
    }
    if (state.drawerOpen) renderDrawer();
  });

  on('session.updated', (data) => {
    if (data.session?.session_key) {
      state.sessions.set(data.session.session_key, data.session);
    }
    renderChrome();
    if (state.view === 'tracking' || state.view === 'coding' || state.view === 'meeting') renderStage();
  });

  on('message.created', (data) => {
    const sKey = data.session_key;
    const msg = data.message;
    if (!sKey || !msg) return;
    const detail = state.sessionDetails.get(sKey) || { session: state.sessions.get(sKey) || null, messages: [] };
    detail.messages = detail.messages || [];
    if (!detail.messages.some((m) => m.id === msg.id || (msg.ext_id && m.ext_id === msg.ext_id))) {
      detail.messages.push(msg);
    }
    state.sessionDetails.set(sKey, detail);
    if (msg.role === 'whisper_user' || msg.role === 'topic_user') {
      state.wbOptimisticMsgs.delete(sKey);
    }
    if (msg.role === 'whisper_twin' || msg.role === 'topic_twin') {
      state.wbPendingSessions.delete(sKey);
      state.wbOptimisticMsgs.delete(sKey);
    }
    if (msg.role === 'peer' || msg.role === 'me') {
      if (sKey.startsWith('lark:')) {
        const cid = sKey.slice(5);
        const fc = state.feishuCtxCache.get(cid);
        if (fc) {
          fc.messages = fc.messages || [];
          if (!fc.messages.some((x) => x.id === msg.id)) {
            fc.messages.push({
              id: msg.id,
              sender_name: msg.sender_name || (msg.role === 'me' ? '我' : '对方'),
              is_self: msg.role === 'me',
              content: msg.content,
              created_at: msg.created_at,
            });
          }
        }
      }
    }
    // Live-update active workbench chat stream WITHOUT stealing focus from composer!
    if (state.view === 'home' && state.wbSelected) {
      const selM = state.wbSelected.kind === 'matter' ? state.matters.get(state.wbSelected.id) : null;
      const selSk =
        state.wbSelected.kind === 'matter'
          ? selM?.origin_session_key
          : state.wbSelected.kind === 'worktree'
            ? state.wbSelected.id
            : null;
      if (selSk === sKey) {
        const chatSlot = $('#wb-chat-stream-slot');
        if (chatSlot && selM) {
          chatSlot.innerHTML = renderWorkbenchChatStreamInner(selM);
          scrollWorkbenchChatToBottom();
        } else if (!isWorkbenchInputFocused()) {
          const dp = $('#wb-detail-pane');
          if (dp) dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
          scrollWorkbenchChatToBottom();
        }
      }
    }
    if (state.drawerOpen && (state.drawerMode === 'tracking' || state.drawerMode === 'matter')) {
      renderDrawer();
    }
    if (state.view === 'coding' && state.codingSessionKey === sKey) renderStage();
  });

  on('badge', (data) => {
    const c = data.counts || data;
    state.badge = { ...state.badge, ...c };
    if (typeof c.in_meeting === 'boolean') {
      state.activeMeetingId = c.in_meeting ? c.active_meeting_id || state.activeMeetingId : null;
    }
    if (typeof c.meeting_paused === 'boolean') state.meetingPaused = c.meeting_paused;
    renderChrome();
  });

  on('ear.status', (data) => {
    state.earAlert = data.ok === false ? data.alert || '未检测到系统音频输入' : null;
    renderChrome();
  });

  on('whisper', (data) => {
    const mid = data.meeting_id;
    if (!mid || !data.whisper) return;
    const arr = state.meetingWhispers.get(mid) || [];
    arr.unshift(data.whisper);
    state.meetingWhispers.set(mid, arr.slice(0, 60));
    if (state.view === 'meeting') renderStage();
  });

  on('transcript', (data) => {
    const mid = data.meeting_id;
    if (!mid || !data.entry) return;
    const arr = state.meetingTranscripts.get(mid) || [];
    arr.push(data.entry);
    state.meetingTranscripts.set(mid, arr.slice(-120));
    if (state.view === 'meeting') renderStage();
  });

  on('ledger.update', (data) => {
    if (data.ledger) {
      state.ledger = [data.ledger, ...state.ledger.filter((l) => l.id !== data.ledger.id)].slice(0, 60);
      if (state.view === 'settings') renderStage();
    }
  });
}

// ============================================================================
// RENDER: CHROME (SIDEBAR + TOP PULSE BAR + PERCEPTION RADAR)
// ============================================================================

function renderAll() {
  renderChrome();
  renderStage();
  renderInlineTurn();
  renderSmartPaste();
  if (state.drawerOpen) renderDrawer();
}

function renderChrome() {
  // Identity & Pause
  const name = state.identity?.userName || state.identity?.name || '我的数字分身';
  const nameEl = $('#me-name');
  if (nameEl) nameEl.textContent = name;

  const img = $('#me-avatar-img');
  const fb = $('#me-avatar-fallback');
  if (fb) fb.textContent = initialsOf(name);
  if (img && !img.dataset.bound) {
    img.dataset.bound = '1';
    img.src = '/api/avatar/me';
    img.onload = () => {
      img.classList.remove('hidden');
      fb?.classList.add('hidden');
    };
    img.onerror = () => {
      img.classList.add('hidden');
      fb?.classList.remove('hidden');
    };
  }

  const paused = isAutonomyPaused();
  const onlineDot = $('#me-online-dot');
  const statusTxt = $('#me-status-text');
  if (onlineDot) {
    onlineDot.dataset.state =
      state.sseState === 'offline' ? 'error' : paused ? 'paused' : state.sseState === 'online' ? 'online' : 'connecting';
  }
  if (statusTxt) {
    statusTxt.textContent =
      state.sseState === 'offline'
        ? '连接断开，重连中…'
        : paused
          ? '已暂停自动代办'
          : state.autonomy.preset === 'proactive'
            ? '放手守护中'
            : '默契守护中';
  }

  const pauseBtn = $('#btn-pause-toggle');
  const pauseIcon = $('#pause-icon');
  if (pauseBtn) pauseBtn.setAttribute('aria-pressed', String(paused));
  if (pauseIcon) pauseIcon.textContent = paused ? '▶' : '⏸';
  $('#pause-notice')?.classList.toggle('hidden', !paused);

  const earEl = $('#ear-notice');
  if (earEl) {
    earEl.classList.toggle('hidden', !state.earAlert);
    if (state.earAlert) $('#ear-notice-text').textContent = state.earAlert;
  }

  // Nav active states & badges
  $('#app')?.setAttribute('data-view', state.view);
  $$('[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === state.view);
  });

  const pendingCount = getPendingMatters().length;
  const activeTracking = getUnifiedTrackingItems().filter((x) => x.stage !== 'done').length;
  const memCount = state.knowledgeSummary.sourceCount || state.knowledgeSources.length;
  const codingCount = getCodingSessions().filter((s) => s.subkind === 'twin_worktree').length;

  setBadge('#badge-home', pendingCount);
  setBadge('#badge-tracking', activeTracking);
  setBadge('#badge-memory', memCount);
  setBadge('#badge-coding', codingCount);

  const meetingLive = Boolean(state.activeMeetingId);
  $('#nav-meeting')?.classList.toggle('is-meeting-live', meetingLive);
  $('#badge-meeting-live')?.classList.toggle('hidden', !meetingLive);
  setBadge('#badge-meeting', meetingLive ? 0 : (state.feishuMinutes || []).length);
  const mtgLbl = $('#nav-meeting-label');
  if (mtgLbl) mtgLbl.textContent = meetingLive ? '正在开会' : '会议与纪要';

  // Live background work card in sidebar (ONLY visible while actively working!)
  const liveBox = $('#sidebar-live-activity');
  const firstLane = state.activeLanes[0];
  const investigatingW = state.liveWatchers.find((w) => computeWatcherStage(w) === 'investigating');
  if (liveBox) {
    if (firstLane || investigatingW) {
      liveBox.classList.remove('hidden');
      liveBox.innerHTML = `
        <div class="sidebar-live-head">
          <span class="status-dot investigating"></span>
          <span>分身正在查证</span>
        </div>
        <div class="sidebar-live-step">${esc(firstLane ? `${firstLane.session_title}：${firstLane.step_label || '推理中…'}` : `${investigatingW.title}：${investigatingW.progress_note || '查证中…'}`)}</div>
      `;
    } else {
      liveBox.classList.add('hidden');
    }
  }

  // Show global command dock only on Home (other views have contextual controls/drawers)
  $('#command-dock')?.classList.toggle('hidden', state.view !== 'home');

  renderPulseBar();
  if (state.radarOpen) renderRadarPanel();
}

function setBadge(sel, num) {
  const el = $(sel);
  if (!el) return;
  if (num > 0) {
    el.textContent = String(num);
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function renderPulseBar() {
  const dot = $('#pulse-dot');
  const txt = $('#pulse-text');
  const liveMtgBtn = $('#btn-enter-live-meeting');
  if (liveMtgBtn) {
    liveMtgBtn.classList.toggle('hidden', !state.activeMeetingId);
  }
  $$('[data-set-global-autopilot]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.setGlobalAutopilot === state.globalAutopilotMode);
  });
  const provPill = $('#provider-pill-label');
  if (provPill) {
    const activeModel = state.providersState?.activeModel || '';
    const activePid = state.providersState?.activeProviderId || '';
    const shortModel = activeModel
      ? activeModel.length > 26
        ? `${activeModel.slice(0, 24)}…`
        : activeModel
      : activePid || '模型';
    provPill.textContent = `🔌 ${shortModel}`;
  }

  const firstLane = state.activeLanes[0];
  const investigatingW = state.liveWatchers.find((w) => computeWatcherStage(w) === 'investigating');
  const feishuConn = state.connectors.find((c) => c.kind === 'feishu_im');
  const feishuErr = feishuConn?.last_error ? String(feishuConn.last_error).trim() : '';

  if (dot) {
    dot.dataset.mode =
      state.sseState === 'offline'
        ? 'offline'
        : firstLane || investigatingW
          ? 'working'
          : feishuErr
            ? 'paused'
            : 'live';
  }

  if (txt) {
    if (state.sseState === 'offline') {
      txt.textContent = '与本地分身引擎断开连接，正在自动重连…';
    } else if (firstLane) {
      txt.textContent = `正在执行「${firstLane.session_title}」：${firstLane.step_label || '读取截图与代码上下文…'}`;
    } else if (investigatingW) {
      txt.textContent = `正在推进「${investigatingW.title}」：${investigatingW.progress_note || '核对依据并准备方案…'}`;
    } else if (feishuErr) {
      txt.textContent = `⚠️ 飞书同步异常：${feishuErr.slice(0, 72)}（点击右侧雷达可查看并重试）`;
    } else if (state.globalAutopilotMode === 'auto') {
      txt.textContent = '⚡ Auto 自动推进中 · AI 自动看图/修代码/发 PPE/接力，敏感与线上红线问你';
    } else {
      const syncStr = feishuConn?.last_polled_at ? `${relTime(feishuConn.last_polled_at)}同步` : '实时守护中';
      const activeTasks = getActiveTasks().length;
      const parts = [`🛡️ Default 模式（需我确认）`, `飞书${syncStr}`];
      if (activeTasks > 0) parts.push(`${activeTasks} 个任务推进中`);
      txt.textContent = parts.join(' · ');
    }
  }

  $('#btn-toggle-radar')?.setAttribute('aria-expanded', String(state.radarOpen));
  $('#btn-radar-pill')?.setAttribute('aria-expanded', String(state.radarOpen));
  const caret = $('#radar-caret');
  if (caret) caret.textContent = state.radarOpen ? '▴' : '▾';
  $('#radar-panel')?.classList.toggle('hidden', !state.radarOpen);
}

function renderRadarPanel() {
  const body = $('#radar-panel-body');
  if (!body) return;

  const sensorCatalog = [
    { kind: 'feishu_im', label: '飞书', icon: '💬' },
    { kind: 'meego_mine', label: 'Meego', icon: '🎫' },
    { kind: 'codebase_mrs', label: 'Codebase', icon: '🔀' },
    { kind: 'bits_mrs', label: 'BITS', icon: '🧰' },
    { kind: 'lark_oncall', label: 'Oncall', icon: '🚨' },
  ];
  const byKind = new Map(state.connectors.map((c) => [c.kind, c]));

  const sensorChips = sensorCatalog
    .map((sc) => {
      const conn = byKind.get(sc.kind);
      const enabled = Boolean(conn?.enabled);
      const dotCls = !enabled ? '' : conn?.last_error ? 'warn' : 'ok';
      const sub = !enabled
        ? '未开启'
        : conn?.last_error
          ? '待重试'
          : conn?.last_polled_at
            ? relTime(conn.last_polled_at)
            : '在线';
      return `<span class="sensor-chip"><span class="sensor-dot ${dotCls}"></span><span>${sc.icon} ${sc.label}</span><span style="color:var(--ink-3);">${esc(sub)}</span></span>`;
    })
    .join('');

  const allSignals = state.radarSignals || [];
  const acceptedList = allSignals.filter((s) => s.decision !== 'filtered');
  const filteredList = allSignals.filter((s) => s.decision === 'filtered');
  const shown =
    state.radarTab === 'accepted'
      ? acceptedList
      : state.radarTab === 'filtered'
        ? filteredList
        : allSignals;

  const badgeText = (d) =>
    d === 'processing'
      ? '⚡ 查证中'
      : d === 'filtered'
        ? 'AI未处理'
        : d === 'watcher_hit'
          ? '追踪命中'
          : d === 'auto_handled'
            ? 'AI已代办'
            : d === 'knowledge_learned'
              ? '新记住了'
              : 'AI已处理';

  body.innerHTML = `
    <div class="radar-sensors-row">
      <div class="radar-sensor-chips">${sensorChips}</div>
      <button type="button" class="btn btn-secondary btn-xs" data-action="sync-all-radar">↻ 立即同步全部</button>
    </div>
    <div class="radar-filter-row">
      <div class="tab-strip">
        <button type="button" class="tab-btn ${state.radarTab === 'all' ? 'active' : ''}" data-radar-tab="all">全部动态 (${allSignals.length})</button>
        <button type="button" class="tab-btn ${state.radarTab === 'accepted' ? 'active' : ''}" data-radar-tab="accepted">✅ AI已处理 (${acceptedList.length})</button>
        <button type="button" class="tab-btn ${state.radarTab === 'filtered' ? 'active' : ''}" data-radar-tab="filtered">⏭️ AI未处理 (${filteredList.length})</button>
      </div>
      <span style="font-size:12px;color:var(--ink-3);">每条消息的处理状态与原因完全透明，可随时指派分身介入</span>
    </div>
    <div class="radar-signal-list">
      ${
        shown.length === 0
          ? `<div style="padding:18px;text-align:center;color:var(--ink-3);font-size:13px;">暂未收到新信号，分身正在后台实时监听中…</div>`
          : shown
              .slice(0, 30)
              .map((sig) => {
                const isFiltered = sig.decision === 'filtered';
                const isForcing = state.forcingSignals.has(Number(sig.id));
                const forceBtn =
                  isFiltered && sig.id
                    ? `<button type="button" class="radar-micro-btn" data-force-process-signal="${esc(sig.id)}" ${isForcing ? 'disabled' : ''}>${isForcing ? '处理中…' : '🤖 让分身处理'}</button>`
                    : sig.related_matter_id && state.matters.has(sig.related_matter_id)
                      ? `<button type="button" class="radar-micro-btn" data-open-matter="${esc(sig.related_matter_id)}">查看方案</button>`
                      : '';
                const feedbackBtn = sig.chat_id
                  ? isFiltered
                    ? `<button type="button" class="radar-micro-btn" data-radar-feedback="unmute" data-chat-id="${esc(sig.chat_id)}" data-chat-name="${esc(sig.channel_title)}">以后别挡</button>`
                    : `<button type="button" class="radar-micro-btn" data-radar-feedback="mute" data-chat-id="${esc(sig.chat_id)}" data-chat-name="${esc(sig.channel_title)}">静默挡掉</button>`
                  : '';
                return `
                  <div class="radar-row">
                    <span class="radar-row-time">${esc(clockTime(sig.created_at))}</span>
                    <span class="radar-row-badge ${esc(sig.decision)}">${badgeText(sig.decision)}</span>
                    <div class="radar-row-main">
                      <div class="radar-row-top">
                        <span class="radar-row-channel">${esc(sig.channel_title)}</span>
                        ${sig.sender_name ? `<span style="color:var(--ink-3);">${esc(sig.sender_name)}：</span>` : ''}
                        <span class="radar-row-preview">${esc(sig.preview)}</span>
                      </div>
                      <div class="radar-row-reason">${esc(sig.reason_human)}</div>
                    </div>
                    <div style="display:flex;gap:4px;flex-shrink:0;">
                      ${forceBtn}
                      ${feedbackBtn}
                    </div>
                  </div>
                `;
              })
              .join('')
      }
    </div>
  `;
}

// ============================================================================
// RENDER: MAIN STAGE VIEWS
// ============================================================================

function renderStage() {
  const inner = $('#stage-inner');
  if (!inner) return;
  if (state.view === 'home') inner.innerHTML = renderHomeView();
  else if (state.view === 'tracking') inner.innerHTML = renderTrackingView();
  else if (state.view === 'memory') inner.innerHTML = renderMemoryView();
  else if (state.view === 'coding') inner.innerHTML = renderCodingView();
  else if (state.view === 'meeting') inner.innerHTML = renderMeetingView();
  else if (state.view === 'settings') inner.innerHTML = renderSettingsView();
}

function buildHomeSubtext() {
  const pending = getPendingMatters().length;
  const handled = getRecentHandledMatters().filter((m) => m.status === 'sent').length;
  const filtered = state.radarStats.filteredCount || 0;
  const parts = [];
  if (filtered > 0) parts.push(`替你挡掉 ${filtered} 条闲聊噪音`);
  if (handled > 0) parts.push(`自主办完 ${handled} 件事`);
  if (pending > 0) parts.push(`当前有 ${pending} 件事等你拍板`);
  else parts.push('目前没有需要你操心的待拍板事项');
  return parts.join(' · ');
}

function renderHomeHeaderStatsOnly() {
  const el = $('#home-subtext');
  if (el) el.textContent = buildHomeSubtext();
}

function renderLarkChannelBanner() {
  const st = state.larkChatOps;
  if (!st) return '';
  if (st.state === 'connected') {
    return `
      <div class="v5-channel-banner is-ok">
        <div class="v5-channel-meta">
          <strong>🟢 飞书个人实时通道已连接（${esc(st.account || 'work')}）</strong>
          <span style="color:var(--ink-3);font-size:11.5px;">毫秒级收发 · 本人回复后自动秒清待办卡片 · 1 个会话至多 1 张活卡片</span>
        </div>
        <div class="v5-channel-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-action="reconcile-matters">🧹 校验已回卡片</button>
        </div>
      </div>
    `;
  }
  if (st.state === 'needs_login' || st.state === 'missing_venv') {
    return `
      <div class="v5-channel-banner is-warn">
        <div class="v5-channel-meta">
          <strong>🟡 飞书个人实时通道待扫码登录（当前已自动降级为 lark-cli 轮询）</strong>
          <code class="v5-channel-cmd" title="${esc(st.loginCommand || '')}">${esc(st.loginCommand || '')}</code>
        </div>
        <div class="v5-channel-actions">
          <button type="button" class="btn btn-secondary btn-xs" data-copy-text="${esc(st.loginCommand || '')}">📋 复制登录命令</button>
          <button type="button" class="btn btn-primary btn-xs" data-action="check-lark-login">我已扫码</button>
        </div>
      </div>
    `;
  }
  return '';
}

function getSelectedPlanStepIds(m) {
  const plan = Array.isArray(m.follow_up_plan) ? m.follow_up_plan : [];
  if (!state.planStepSelection.has(m.id)) {
    const init = new Set(plan.filter((s) => s.default_checked !== false).map((s) => s.id));
    state.planStepSelection.set(m.id, init);
  }
  return state.planStepSelection.get(m.id);
}

function planStepIcon(kind) {
  if (kind === 'followup_send') return '📨';
  if (kind === 'create_watcher') return '🔭';
  if (kind === 'investigate_worktree') return '⌨️';
  if (kind === 'create_todo') return '☑️';
  if (kind === 'remember') return '🧠';
  return '💬';
}

function renderLiveFeishuFeedInner() {
  const all = (state.radarSignals || []).filter((s) => s.source_kind === 'feishu' || s.chat_id);
  const processingList = all.filter((s) => s.decision === 'processing');
  const handledList = all.filter(
    (s) => s.decision === 'accepted' || s.decision === 'auto_handled' || s.decision === 'watcher_hit',
  );
  const unhandledList = all.filter((s) => s.decision === 'filtered');

  const shown =
    state.liveFeedFilter === 'processing'
      ? processingList
      : state.liveFeedFilter === 'handled'
        ? handledList
        : state.liveFeedFilter === 'unhandled'
          ? unhandledList
          : all;

  const badgeLabel = (sig) => {
    if (sig.decision === 'processing') return '⚡ 查证中';
    if (sig.decision === 'auto_handled') return '✅ AI已代办';
    if (sig.decision === 'watcher_hit') return '🔭 追踪命中';
    if (sig.decision === 'accepted') return sig.related_matter_id ? '🟠 已出方案' : '✅ AI已处理';
    if (sig.decision === 'knowledge_learned') return '🧠 已记入';
    return '⏭️ AI未处理';
  };

  return `
    <div class="live-feed-panel">
      <div class="live-feed-toolbar">
        <div class="tab-strip">
          <button type="button" class="tab-btn ${state.liveFeedFilter === 'all' ? 'active' : ''}" data-live-feed-filter="all">全部 (${all.length})</button>
          <button type="button" class="tab-btn ${state.liveFeedFilter === 'processing' ? 'active' : ''}" data-live-feed-filter="processing">⚡ 处理中 (${processingList.length})</button>
          <button type="button" class="tab-btn ${state.liveFeedFilter === 'handled' ? 'active' : ''}" data-live-feed-filter="handled">✅ AI已处理 (${handledList.length})</button>
          <button type="button" class="tab-btn ${state.liveFeedFilter === 'unhandled' ? 'active' : ''}" data-live-feed-filter="unhandled">⏭️ AI未处理 (${unhandledList.length})</button>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" data-action="sync-all-radar">↻ 刷新消息</button>
      </div>
      <div class="live-feed-list">
        ${
          shown.length === 0
            ? `<div style="padding:20px;text-align:center;color:var(--ink-3);font-size:12.5px;">
                ${
                  all.length === 0
                    ? '实时通道正在监听你的飞书消息：每一条新消息到达后都会秒级出现在这里，清楚展示 AI 是已处理、查证中还是跳过及原因。'
                    : '该筛选条件下暂无消息。'
                }
              </div>`
            : shown
                .slice(0, 20)
                .map((sig) => {
                  const isFiltered = sig.decision === 'filtered';
                  const isForcing = state.forcingSignals.has(Number(sig.id));
                  const hasMatter = Boolean(sig.related_matter_id && state.matters.has(sig.related_matter_id));
                  return `
                    <div class="live-feed-row">
                      <span class="live-feed-time">${esc(clockTime(sig.created_at) || relTime(sig.created_at))}</span>
                      <span class="live-feed-badge ${esc(sig.decision)}">${badgeLabel(sig)}</span>
                      <div class="live-feed-main">
                        <div class="live-feed-top">
                          <span class="live-feed-channel">${esc(sig.channel_title || '飞书会话')}</span>
                          ${sig.sender_name && sig.sender_name !== sig.channel_title ? `<span class="live-feed-sender"> · ${esc(sig.sender_name)}</span>` : ''}
                          <span>：${esc(sig.preview)}</span>
                        </div>
                        <div class="live-feed-reason">原因：${esc(sig.reason_human || '已记录')}</div>
                      </div>
                      <div class="live-feed-actions">
                        ${
                          hasMatter
                            ? `<button type="button" class="btn btn-secondary btn-xs" data-open-matter="${esc(sig.related_matter_id)}">查看方案</button>`
                            : ''
                        }
                        ${
                          isFiltered && sig.id
                            ? `<button type="button" class="btn btn-primary btn-xs" data-force-process-signal="${esc(sig.id)}" ${isForcing ? 'disabled' : ''}>${isForcing ? '⏳ 处理中…' : '🤖 让分身处理'}</button>`
                            : ''
                        }
                        ${
                          sig.chat_id
                            ? `<button type="button" class="btn btn-ghost btn-xs" data-open-feishu="${esc(sig.chat_id)}" data-feishu-title="${esc(sig.channel_title || '')}">原现场</button>`
                            : ''
                        }
                        ${
                          sig.chat_id && isFiltered
                            ? `<button type="button" class="btn btn-ghost btn-xs" data-radar-feedback="unmute" data-chat-id="${esc(sig.chat_id)}" data-chat-name="${esc(sig.channel_title || '')}">以后别挡</button>`
                            : ''
                        }
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    </div>
  `;
}

function renderLiveFeishuFeedSlotOnly() {
  const slot = $('#live-feishu-feed-slot');
  if (slot) slot.innerHTML = renderLiveFeishuFeedInner();
  if (state.view === 'home' && state.wbTab === 'feed') {
    const listPane = $('#wb-list-pane');
    if (listPane) listPane.innerHTML = renderWorkbenchListInner();
  }
}

// ============================================================================
// v6.0 · 2-COLUMN CASE-CENTRIC SUPERAGENT WORKBENCH
// ============================================================================

function isWorkbenchInputFocused() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
  return Boolean(active.closest('.wb-detail-pane'));
}

function isMatterActivelyRunning(m) {
  if (!m) return false;
  const sk = m.origin_session_key || 'chief';
  return (
    m.status === 'investigating' ||
    state.wbDispatching.has(m.id) ||
    state.wbPendingSessions.has(sk) ||
    state.activeLanes.some((l) => l.session_key === sk)
  );
}

function getInvestigatingMatters() {
  return Array.from(state.matters.values())
    .filter((m) => m.status === 'investigating')
    .sort((a, b) => toMs(b.updated_at) - toMs(a.updated_at));
}

function getWorkbenchRunningItems() {
  const activeTasks = getActiveTasks();
  const invMatters = getInvestigatingMatters().filter((m) => !m.is_task);
  const linkedWorktreeKeys = new Set();
  const closedMatterIds = new Set();
  for (const m of state.matters.values()) {
    const isClosed = m.status === 'dismissed' || m.task_stage === 'resolved';
    if (isClosed) closedMatterIds.add(m.id);
    if (m.is_task || isClosed) {
      if (m.investigation_report?.worktree_session_key) {
        linkedWorktreeKeys.add(m.investigation_report.worktree_session_key);
      }
      for (const st of m.task_steps || []) {
        if (st.worktree_session_key) linkedWorktreeKeys.add(st.worktree_session_key);
      }
    }
  }
  const activeTaskIds = new Set(activeTasks.map((m) => m.id));
  const unlinkedWorktrees = getCodingSessions().filter((s) => {
    if (s.subkind !== 'twin_worktree') return false;
    if (linkedWorktreeKeys.has(s.session_key)) return false;
    const metaMid = s.metadata?.matter_id;
    if (metaMid && (activeTaskIds.has(metaMid) || closedMatterIds.has(metaMid))) return false;
    return true;
  });
  const isWtRunning = (s) =>
    state.activeLanes.some((l) => l.session_key === s.session_key) ||
    state.wbPendingSessions.has(s.session_key);
  const runningWorktrees = unlinkedWorktrees.filter(isWtRunning);
  const idleWorktrees = unlinkedWorktrees.filter((s) => !isWtRunning(s));
  const activeWatchers = (state.liveWatchers || []).filter(
    (w) => w.status === 'active' || (w.status === 'triggered' && w.stage === 'investigating'),
  );
  const liveRunningCount =
    activeTasks.filter(isMatterActivelyRunning).length +
    invMatters.length +
    runningWorktrees.length +
    activeWatchers.filter((w) => w.stage === 'investigating').length;

  return {
    activeTasks,
    invMatters,
    worktrees: unlinkedWorktrees,
    runningWorktrees,
    idleWorktrees,
    activeWatchers,
    liveRunningCount,
    total: activeTasks.length + invMatters.length + unlinkedWorktrees.length + activeWatchers.length,
  };
}

function getWorkbenchFeedSignals() {
  const all = (state.radarSignals || []).filter((s) => s.source_kind === 'feishu' || s.chat_id);
  if (state.liveFeedFilter === 'processing') return all.filter((s) => s.decision === 'processing');
  if (state.liveFeedFilter === 'handled') {
    return all.filter((s) => ['accepted', 'auto_handled', 'watcher_hit'].includes(s.decision));
  }
  if (state.liveFeedFilter === 'unhandled') return all.filter((s) => s.decision === 'filtered');
  return all;
}

function inferMatterActionMode(m) {
  if (!m) return 'reply';
  if (m.recommended_action === 'investigated' && m.investigation_report) return 'investigated';
  if (m.recommended_action === 'investigate') return 'investigate';
  const hasWorktreePlan =
    Array.isArray(m.follow_up_plan) && m.follow_up_plan.some((s) => s.kind === 'investigate_worktree');
  const text = `${m.title || ''} ${m.judgment || ''}`;
  if (
    hasWorktreePlan ||
    /排查|根因|定位|转圈|报错|白屏|进不去|打不开|抓包|待核实|还不能确定|卡点|ugflow|息流|lynx/i.test(text)
  ) {
    return 'investigate';
  }
  return 'reply';
}

function getSelectedReposForMatter(m) {
  if (!state.wbRepoSelection.has(m.id)) {
    const initial = new Set();
    for (const r of m.investigation_repos || []) {
      if (r && String(r).trim()) initial.add(String(r).trim());
    }
    if (initial.size === 0 && Array.isArray(m.follow_up_plan)) {
      for (const s of m.follow_up_plan) {
        if (s.kind === 'investigate_worktree' && s.params?.repo_name) {
          initial.add(String(s.params.repo_name).trim());
        }
      }
    }
    if (initial.size === 0 && state.availableRepos.length > 0) {
      const hay = `${m.origin_title || ''} ${m.title || ''} ${m.judgment || ''}`.toLowerCase();
      const isUgflow = /ugflow|息流|剧本|参与码|lynx|转圈/i.test(hay);
      for (const r of state.availableRepos) {
        if ((isUgflow && r.name.toLowerCase().includes('ugflow')) || hay.includes(r.name.toLowerCase())) {
          initial.add(r.name);
        }
      }
    }
    state.wbRepoSelection.set(m.id, initial);
  }
  return state.wbRepoSelection.get(m.id);
}

function getGoalDraftForMatter(m) {
  if (state.wbGoalDraft.has(m.id)) return state.wbGoalDraft.get(m.id);
  if (m.investigation_goal) return m.investigation_goal;
  const wtStep = Array.isArray(m.follow_up_plan)
    ? m.follow_up_plan.find((s) => s.kind === 'investigate_worktree')
    : null;
  if (wtStep?.params?.prompt) return String(wtStep.params.prompt);
  return `排查「${m.title}」的源码路径与真实根因，给出带文件行号的结论`;
}

function resolveValidWorkbenchSelection() {
  const pending = getPendingMatters();
  const running = getWorkbenchRunningItems();
  const handled = getRecentHandledMatters();
  const signals = getWorkbenchFeedSignals();

  const cur = state.wbSelected;
  if (cur) {
    if (cur.kind === 'matter') {
      const cm = state.matters.get(cur.id);
      if (
        cm &&
        (cm.status !== 'dismissed' ||
          cm.resolved_via === 'human_replied_in_feishu' ||
          cm.resolved_via === 'task_resolved')
      ) {
        return cur;
      }
    }
    if (cur.kind === 'watcher' && state.liveWatchers.some((w) => w.id === cur.id)) return cur;
    if (cur.kind === 'worktree' && state.sessions.has(cur.id)) return cur;
    if (cur.kind === 'signal' && state.radarSignals.some((s) => String(s.id) === String(cur.id))) return cur;
  }

  if (state.wbTab === 'inbox') {
    if (pending[0]) return { kind: 'matter', id: pending[0].id };
    if (running.activeTasks[0]) return { kind: 'matter', id: running.activeTasks[0].id };
    if (handled[0]) return { kind: 'matter', id: handled[0].id };
  } else if (state.wbTab === 'running') {
    if (running.activeTasks[0]) return { kind: 'matter', id: running.activeTasks[0].id };
    if (running.invMatters[0]) return { kind: 'matter', id: running.invMatters[0].id };
    if (running.worktrees[0]) return { kind: 'worktree', id: running.worktrees[0].session_key };
    if (running.activeWatchers[0]) return { kind: 'watcher', id: running.activeWatchers[0].id };
  } else if (state.wbTab === 'feed') {
    if (signals[0]) return { kind: 'signal', id: String(signals[0].id) };
  }

  if (pending[0]) return { kind: 'matter', id: pending[0].id };
  if (running.activeTasks[0]) return { kind: 'matter', id: running.activeTasks[0].id };
  if (running.invMatters[0]) return { kind: 'matter', id: running.invMatters[0].id };
  return null;
}

function hydrateWorkbenchSelectionAsync(sel) {
  if (!sel) return;
  if (sel.kind === 'matter') {
    const m = state.matters.get(sel.id);
    if (!m) return;
    const chatId = m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : null;
    const sessKey = m.origin_session_key || 'chief';
    const cacheKey = `matter:${m.id}:${sessKey}`;
    if (state.wbLoadedKeys.has(cacheKey)) return;
    state.wbLoadedKeys.add(cacheKey);
    Promise.all([
      chatId && !state.feishuCtxCache.has(chatId) ? loadFeishuContext(chatId) : Promise.resolve(),
      loadSessionDetail(sessKey),
    ]).then(() => {
      if (state.view === 'home' && state.wbSelected?.id === sel.id && !isWorkbenchInputFocused()) {
        const dp = $('#wb-detail-pane');
        if (dp) dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      }
    });
  } else if (sel.kind === 'watcher') {
    const w = state.liveWatchers.find((x) => x.id === sel.id);
    if (!w) return;
    const chatId = w.target_chat_id || null;
    const cacheKey = `watcher:${w.id}`;
    if (state.wbLoadedKeys.has(cacheKey)) return;
    state.wbLoadedKeys.add(cacheKey);
    if (chatId && !state.feishuCtxCache.has(chatId)) {
      loadFeishuContext(chatId).then(() => {
        if (state.view === 'home' && state.wbSelected?.id === sel.id) {
          const dp = $('#wb-detail-pane');
          if (dp) dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
        }
      });
    }
  } else if (sel.kind === 'worktree') {
    const cacheKey = `wt:${sel.id}`;
    if (state.wbLoadedKeys.has(cacheKey)) return;
    state.wbLoadedKeys.add(cacheKey);
    loadSessionDetail(sel.id).then(() => {
      if (state.view === 'home' && state.wbSelected?.id === sel.id && !isWorkbenchInputFocused()) {
        const dp = $('#wb-detail-pane');
        if (dp) dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      }
    });
  } else if (sel.kind === 'signal') {
    const sig = state.radarSignals.find((s) => String(s.id) === String(sel.id));
    if (sig?.chat_id && !state.feishuCtxCache.has(sig.chat_id)) {
      const cacheKey = `sig:${sig.chat_id}`;
      if (state.wbLoadedKeys.has(cacheKey)) return;
      state.wbLoadedKeys.add(cacheKey);
      loadFeishuContext(sig.chat_id).then(() => {
        if (state.view === 'home' && state.wbSelected?.id === sel.id) {
          const dp = $('#wb-detail-pane');
          if (dp) dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
        }
      });
    }
  }
}

function taskStageLabel(stage) {
  if (stage === 'investigating') return '🔍 排查中';
  if (stage === 'waiting') return '⏳ 等验证';
  if (stage === 'resolved') return '✅ 已解决';
  return '🛠️ 处理中';
}

function getMatterBadgeHtml(m) {
  if (isMatterActivelyRunning(m)) {
    return `<span class="wb-pill wb-pill-running"><span class="wb-pulse-dot" style="width:6px;height:6px;"></span> 自动推进中</span>`;
  }
  if (m.is_task && m.task_stage !== 'resolved' && m.status !== 'dismissed') {
    const blk = m.autopilot_blocker;
    if (blk && !blk.auto_requested) {
      return `<span class="wb-pill wb-pill-redline">🔴 卡点待拍板</span>${m.ppe_env ? `<span class="wb-ppe-badge">${esc(m.ppe_env)}</span>` : ''}`;
    }
    const relayChip = blk?.auto_requested
      ? `<span class="wb-pill wb-pill-running">⏳ 等${esc(blk.target_person || '对方')}回复自动续跑</span>`
      : '';
    const autoChip = m.autopilot_mode === 'auto' ? `<span class="wb-pill wb-pill-investigated">⚡ Auto</span>` : '';
    const unreadChip =
      Number(m.task_unread_count || 0) > 0
        ? `<span class="wb-unread-badge">+${Number(m.task_unread_count)} 新动态</span>`
        : '';
    return `${relayChip || `<span class="wb-pill wb-pill-investigate">${taskStageLabel(m.task_stage)}</span>`}${autoChip}${unreadChip}`;
  }
  if (m.resolved_via === 'task_resolved') {
    return `<span class="wb-pill wb-pill-investigated">✅ 任务已解决</span>`;
  }
  if (m.resolved_via === 'human_replied_in_feishu') {
    return `<span class="wb-pill wb-pill-reply">💬 你已在飞书回复</span>`;
  }
  if (m.status === 'sent') {
    return `<span class="wb-pill wb-pill-investigated">✅ 已发出</span>`;
  }
  if (m.status === 'undone') {
    return `<span class="wb-pill wb-pill-reply">↩ 已撤回</span>`;
  }
  const mode = inferMatterActionMode(m);
  if (mode === 'investigated') {
    return `<span class="wb-pill wb-pill-investigated">📋 已查明</span>`;
  }
  if (mode === 'investigate') {
    return `<span class="wb-pill wb-pill-investigate">🔍 可交 AI 推进排查</span>`;
  }
  if (Array.isArray(m.redline_reasons) && m.redline_reasons.length > 0) {
    return `<span class="wb-pill wb-pill-redline">⚠️ 红线待拍板</span>`;
  }
  return `<span class="wb-pill wb-pill-reply">💬 待回复</span>`;
}

function renderWorkbenchListInner() {
  const pending = getPendingMatters();
  const running = getWorkbenchRunningItems();
  const handled = getRecentHandledMatters();
  const allSignals = (state.radarSignals || []).filter((s) => s.source_kind === 'feishu' || s.chat_id);
  const shownSignals = getWorkbenchFeedSignals();
  const sel = state.wbSelected;

  let listHtml = '';
  if (state.wbTab === 'inbox') {
    if (pending.length === 0) {
      listHtml = `
        <div class="calm-empty" style="padding:28px 16px;">
          <div class="calm-empty-icon">✨</div>
          <div class="calm-empty-title" style="font-size:14px;">待处理已清空</div>
          <div class="calm-empty-sub" style="font-size:12px;">新来的飞书待看事项会先到这里；已立项的问题都在「🎯 任务中」。</div>
        </div>
      `;
    } else {
      listHtml = pending
        .map((m) => {
          const isSel = sel?.kind === 'matter' && sel.id === m.id;
          return `
            <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="matter" data-wb-select-id="${esc(m.id)}">
              <div class="wb-row-top">
                <span class="wb-row-source">${esc(m.origin_title || '协作会话')}${m.sender_name && m.sender_name !== m.origin_title ? ` · ${esc(m.sender_name)}` : ''}</span>
                <span class="wb-row-time">${esc(relTime(m.updated_at))}</span>
              </div>
              <div class="wb-row-title">${esc(m.title)}</div>
              <div class="wb-row-meta">${getMatterBadgeHtml(m)}</div>
            </button>
          `;
        })
        .join('');
    }
    if (handled.length > 0) {
      listHtml += `
        <details class="wb-handled-fold">
          <summary>
            <span>✅ 今日已回复 / 已解决 (${handled.length})</span>
            <span>▾</span>
          </summary>
          <div style="display:flex;flex-direction:column;gap:3px;margin-top:4px;">
            ${handled
              .slice(0, 12)
              .map((m) => {
                const isSel = sel?.kind === 'matter' && sel.id === m.id;
                return `
                  <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="matter" data-wb-select-id="${esc(m.id)}">
                    <div class="wb-row-top">
                      <span class="wb-row-source">${esc(m.origin_title || '')}</span>
                      <span class="wb-row-time">${esc(relTime(m.updated_at))}</span>
                    </div>
                    <div class="wb-row-title" style="font-weight:500;">${esc(m.title)}</div>
                    <div class="wb-row-meta">${getMatterBadgeHtml(m)}</div>
                  </button>
                `;
              })
              .join('')}
          </div>
        </details>
      `;
    }
  } else if (state.wbTab === 'running') {
    const parts = [];
    if (running.activeTasks.length > 0) {
      parts.push(`<div class="wb-group-label">🎯 进行中的解决任务 (${running.activeTasks.length})</div>`);
      for (const m of running.activeTasks) {
        const isSel = sel?.kind === 'matter' && sel.id === m.id;
        parts.push(`
          <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="matter" data-wb-select-id="${esc(m.id)}">
            <div class="wb-row-top">
              <span class="wb-row-source">${esc(m.origin_title || '解决任务')}</span>
              <span class="wb-row-time">${esc(relTime(m.updated_at))}</span>
            </div>
            <div class="wb-row-title">${esc(m.title)}</div>
            <div class="wb-row-meta">${getMatterBadgeHtml(m)}</div>
          </button>
        `);
      }
    }
    if (running.invMatters.length > 0 || running.runningWorktrees.length > 0) {
      parts.push(
        `<div class="wb-group-label">⚙️ 后台运行中 (${running.invMatters.length + running.runningWorktrees.length})</div>`,
      );
      for (const m of running.invMatters) {
        const isSel = sel?.kind === 'matter' && sel.id === m.id;
        const lane = state.activeLanes.find((l) => l.session_key === m.origin_session_key);
        parts.push(`
          <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="matter" data-wb-select-id="${esc(m.id)}">
            <div class="wb-row-top">
              <span class="wb-row-source">${esc(m.origin_title || '根因排查')}</span>
              <span class="wb-row-time">${esc(relTime(m.updated_at))}</span>
            </div>
            <div class="wb-row-title">${esc(m.title)}</div>
            <div class="wb-row-meta">
              <span class="wb-pill wb-pill-running"><span class="wb-pulse-dot" style="width:6px;height:6px;"></span> ${esc(lane?.step_label || '正在查证…')}</span>
            </div>
          </button>
        `);
      }
      for (const wt of running.runningWorktrees) {
        const isSel = sel?.kind === 'worktree' && sel.id === wt.session_key;
        const lane = state.activeLanes.find((l) => l.session_key === wt.session_key);
        parts.push(`
          <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="worktree" data-wb-select-id="${esc(wt.session_key)}">
            <div class="wb-row-top">
              <span class="wb-row-source">⌨️ ${esc(wt.subtitle || '隔离区写代码')}</span>
              <span class="wb-row-time">${esc(relTime(wt.last_activity_at))}</span>
            </div>
            <div class="wb-row-title">${esc(wt.title)}</div>
            <div class="wb-row-meta">
              <span class="wb-pill wb-pill-running"><span class="wb-pulse-dot" style="width:6px;height:6px;"></span> ${esc(lane?.step_label || '正在改代码…')}</span>
            </div>
          </button>
        `);
      }
    }
    if (running.idleWorktrees.length > 0) {
      parts.push(`<div class="wb-group-label">🌿 独立隔离分支 (${running.idleWorktrees.length})</div>`);
      for (const wt of running.idleWorktrees) {
        const isSel = sel?.kind === 'worktree' && sel.id === wt.session_key;
        parts.push(`
          <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="worktree" data-wb-select-id="${esc(wt.session_key)}">
            <div class="wb-row-top">
              <span class="wb-row-source">⌨️ ${esc(wt.subtitle || '隔离区分支')}</span>
              <span class="wb-row-time">${esc(relTime(wt.last_activity_at))}</span>
            </div>
            <div class="wb-row-title">${esc(wt.title)}</div>
            <div class="wb-row-meta"><span class="wb-pill wb-pill-reply">⏸️ 已静止 · Worktree</span></div>
          </button>
        `);
      }
    }
    if (running.activeWatchers.length > 0) {
      parts.push(`<div class="wb-group-label">🔭 等待对方回复 (${running.activeWatchers.length})</div>`);
      for (const w of running.activeWatchers) {
        const isSel = sel?.kind === 'watcher' && sel.id === w.id;
        parts.push(`
          <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="watcher" data-wb-select-id="${esc(w.id)}">
            <div class="wb-row-top">
              <span class="wb-row-source">${esc(w.target_sender_name || sourceBadgeLabel(w.source_kind))}</span>
              <span class="wb-row-time">${esc(waitDurationText(w))}</span>
            </div>
            <div class="wb-row-title">${esc(w.title)}</div>
            <div class="wb-row-meta"><span class="wb-pill wb-pill-watch">🔭 盯盘中</span></div>
          </button>
        `);
      }
    }
    listHtml =
      parts.length > 0
        ? parts.join('')
        : `<div class="calm-empty" style="padding:28px 16px;">
            <div class="calm-empty-icon">🎯</div>
            <div class="calm-empty-title" style="font-size:14px;">当前没有进行中的任务</div>
            <div class="calm-empty-sub" style="font-size:12px;">在「待处理」中把需要根治的问题点「📌 转为解决任务」，或点上方「+ 新建任务」。</div>
          </div>`;
  } else {
    const filterStrip = `
      <div style="display:flex;gap:4px;padding:4px 4px 8px;flex-wrap:wrap;">
        <button type="button" class="btn ${state.liveFeedFilter === 'all' ? 'btn-secondary' : 'btn-ghost'} btn-xs" data-live-feed-filter="all">全部 (${allSignals.length})</button>
        <button type="button" class="btn ${state.liveFeedFilter === 'unhandled' ? 'btn-secondary' : 'btn-ghost'} btn-xs" data-live-feed-filter="unhandled">未处理</button>
        <button type="button" class="btn ${state.liveFeedFilter === 'handled' ? 'btn-secondary' : 'btn-ghost'} btn-xs" data-live-feed-filter="handled">已处理</button>
        <button type="button" class="btn btn-ghost btn-xs" data-action="sync-all-radar" style="margin-left:auto;">↻</button>
      </div>
    `;
    const rowsHtml =
      shownSignals.length === 0
        ? `<div style="padding:24px 12px;text-align:center;color:var(--ink-3);font-size:12.5px;">暂无飞书动态消息</div>`
        : shownSignals
            .slice(0, 35)
            .map((sig) => {
              const isSel = sel?.kind === 'signal' && String(sel.id) === String(sig.id);
              const badge =
                sig.decision === 'processing'
                  ? `<span class="wb-pill wb-pill-running">⚡ 查证中</span>`
                  : sig.decision === 'filtered'
                    ? `<span class="wb-pill wb-pill-reply">⏭️ 未处理</span>`
                    : `<span class="wb-pill wb-pill-investigated">✅ 已处理</span>`;
              return `
                <button type="button" class="wb-row ${isSel ? 'is-selected' : ''}" data-wb-select-kind="signal" data-wb-select-id="${esc(sig.id)}">
                  <div class="wb-row-top">
                    <span class="wb-row-source">${esc(sig.channel_title || '飞书会话')}${sig.sender_name && sig.sender_name !== sig.channel_title ? ` · ${esc(sig.sender_name)}` : ''}</span>
                    <span class="wb-row-time">${esc(clockTime(sig.created_at) || relTime(sig.created_at))}</span>
                  </div>
                  <div class="wb-row-title" style="font-weight:500;font-size:12.5px;">${esc(sig.preview)}</div>
                  <div class="wb-row-meta">${badge}</div>
                </button>
              `;
            })
            .join('');
    listHtml = filterStrip + rowsHtml;
  }

  return `
    <div class="wb-list-head">
      <div class="wb-list-title-row">
        <h1 class="wb-list-title">⚡ 事项工作台</h1>
        <div class="wb-list-head-actions">
          <button type="button" class="btn btn-primary btn-xs" data-action="open-coding-modal">+ 新建任务</button>
          <button type="button" class="icon-subtle-btn" data-action="reconcile-matters" title="核对已回复的普通事项（不会关闭进行中的任务）">🧹</button>
        </div>
      </div>
      <div class="wb-tabs" role="tablist">
        <button type="button" class="wb-tab-btn ${state.wbTab === 'inbox' ? 'active' : ''}" data-wb-tab="inbox">
          🔴 需拍板 <span class="wb-tab-count">${pending.length}</span>
        </button>
        <button type="button" class="wb-tab-btn ${state.wbTab === 'running' ? 'active' : ''}" data-wb-tab="running" title="${running.liveRunningCount > 0 ? `当前有 ${running.liveRunningCount} 项正在后台执行` : '当前无后台执行中的 Agent，展示进行中任务与盯盘'}">
          ${
            running.liveRunningCount > 0
              ? `<span class="wb-pulse-dot" style="width:6px;height:6px;display:inline-block;vertical-align:middle;margin-right:3px;"></span>⚡ 推进中 <span class="wb-tab-count">${running.liveRunningCount}/${running.total}</span>`
              : `🎯 跟进任务 <span class="wb-tab-count">${running.total}</span>`
          }
        </button>
        <button type="button" class="wb-tab-btn ${state.wbTab === 'feed' ? 'active' : ''}" data-wb-tab="feed">
          消息流 <span class="wb-tab-count">${allSignals.length}</span>
        </button>
      </div>
    </div>
    <div class="wb-list-scroll">${listHtml}</div>
  `;
}

function filterCleanHumanTraces(rawList) {
  const out = [];
  for (const ev of rawList || []) {
    if (!ev) continue;
    if (
      ev.kind === 'draft_delta' ||
      ev.kind === 'reasoning_delta' ||
      ev.kind === 'tool_output' ||
      ev.kind === 'turn_start'
    ) {
      continue;
    }
    out.push(ev);
  }
  return out;
}

function formatHumanTraceLabel(tr) {
  if (!tr) return '';
  if (tr.kind === 'tool_start' || tr.kind === 'tool_end') {
    const label = tr.title || tr.tool_name || '调用只读工具';
    const cmd = tr.command ? ` <code>${esc(String(tr.command).slice(0, 76))}</code>` : '';
    const dur = tr.duration_ms ? ` <span style="color:var(--ink-3);">(${(tr.duration_ms / 1000).toFixed(1)}s)</span>` : '';
    return `🔍 ${esc(label)}${cmd}${dur}`;
  }
  if (tr.kind === 'preliminary_judgment') {
    return `💡 ${esc(tr.title || tr.content || '')}`;
  }
  if (tr.kind === 'steered' || tr.kind === 'steer') {
    return `⚡ ${esc(tr.title || tr.content || '实时插话纠偏')}`;
  }
  if (tr.kind === 'turn_end') {
    return `✅ ${esc(tr.title || tr.content || '查证完成')}`;
  }
  return `• ${esc(tr.title || tr.content || tr.kind)}`;
}

function scrollWorkbenchChatToBottom() {
  requestAnimationFrame(() => {
    const el = $('#wb-chat-scroll');
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function renderWorkbenchLiveTimelineInner(sessionKey, matter) {
  const liveLane = state.activeLanes.find((l) => l.session_key === sessionKey);
  const turnTraces = matter?.turn_id ? state.tracesByTurn.get(matter.turn_id) || [] : [];
  const sessTraces = state.wbTracesBySession.get(sessionKey) || [];
  const traces = filterCleanHumanTraces(sessTraces.length > 0 ? sessTraces : turnTraces).slice(-10);

  return `
    <div class="wb-live-head">
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="wb-pulse-dot"></span>
        <strong style="font-size:13.5px;">工程搭档正在查证执行中…</strong>
      </div>
      <button type="button" class="btn btn-danger-ghost btn-xs" data-stop-investigate="${esc(sessionKey)}">⏹ 停止</button>
    </div>
    <div style="font-size:12.5px;color:var(--ink-2);">
      ${esc(liveLane?.step_label || '正在检索关联代码仓源码、TCE/平台状态与对话上下文（只读，绝不擅自外发或改代码）…')}
    </div>
    ${
      traces.length > 0
        ? `<div class="wb-trace-list">
            ${traces
              .map(
                (tr) => `
                  <div class="wb-trace-item">
                    <span class="wb-trace-time">${esc(clockTime(tr.created_at) || '·')}</span>
                    <span>${formatHumanTraceLabel(tr)}</span>
                  </div>
                `,
              )
              .join('')}
          </div>`
        : ''
    }
    <div style="font-size:11.5px;color:var(--ink-3);">💡 中途可直接用底部输入框插话纠偏，实时生效无需重跑。</div>
  `;
}

function renderWorkbenchLiveTimelineSlot() {
  const slot = $('#wb-live-timeline-slot');
  if (!slot) return;
  const sk = slot.dataset.sessionKey;
  const mid = slot.dataset.matterId;
  if (!sk) return;
  const m = mid ? state.matters.get(mid) : null;
  slot.innerHTML = renderWorkbenchLiveTimelineInner(sk, m);
  scrollWorkbenchChatToBottom();
}

function stepKindActionBtn(m, step) {
  const isRunning = step.status === 'running' || state.wbRunningSteps.has(step.id);
  if (step.status === 'done' && step.worktree_session_key) {
    return `<button type="button" class="btn btn-secondary btn-xs" data-wb-select-kind="worktree" data-wb-select-id="${esc(step.worktree_session_key)}">📄 看代码改动</button>`;
  }
  if (step.status === 'done') return '';
  if (isRunning) {
    return `<button type="button" class="btn btn-ghost btn-xs" disabled>⏳ 执行中…</button>`;
  }
  if (step.kind === 'investigate') {
    return `<button type="button" class="btn btn-secondary btn-xs" data-run-task-step="${esc(m.id)}" data-step-id="${esc(step.id)}">🔍 派 Agent 查</button>`;
  }
  if (step.kind === 'worktree_fix') {
    return `<button type="button" class="btn btn-secondary btn-xs" data-run-task-step="${esc(m.id)}" data-step-id="${esc(step.id)}">⌨️ 隔离区写代码</button>`;
  }
  if (step.kind === 'feishu_reply') {
    return `<button type="button" class="btn btn-secondary btn-xs" data-run-task-step="${esc(m.id)}" data-step-id="${esc(step.id)}">💬 拟飞书回复</button>`;
  }
  return `<button type="button" class="btn btn-ghost btn-xs" data-toggle-task-step="${esc(m.id)}" data-step-id="${esc(step.id)}">✓ 完成</button>`;
}

function renderWorkbenchTaskStrip(m) {
  const selectedRepos = Array.from(getSelectedReposForMatter(m));
  const pickerOpen = state.wbRepoPickerOpen.has(m.id);
  const collapsed = state.wbTaskStripCollapsed.has(m.id);
  // v8.0: NEVER render passive human `manual` homework! Only show genuinely Agent-executable steps!
  const agentSteps = (m.task_steps || []).filter((s) => s.kind !== 'manual');
  const timeline = m.autopilot_timeline || [];
  const blocker = m.autopilot_blocker || null;
  const availableToAdd = state.availableRepos.filter((r) => !selectedRepos.includes(r.name));
  const isRunning = isMatterActivelyRunning(m);
  const lastTl = timeline.length > 0 ? timeline[timeline.length - 1] : null;
  const hasStaleDanglingBanner =
    !isRunning &&
    Boolean(lastTl && /正在自主排查|正在自动看图|正在续跑修复/.test(String(lastTl.label || '')));

  return `
    <div class="wb-task-strip">
      <div class="wb-task-strip-head">
        <div class="wb-repo-inline-bar">
          <span>📦 代码仓:</span>
          ${
            selectedRepos.length === 0
              ? `<span style="color:var(--ink-3);">自动匹配</span>`
              : selectedRepos
                  .map(
                    (rname) => `
                      <span class="wb-repo-tag">
                        <span>${esc(rname)}</span>
                        <button type="button" data-toggle-wb-repo="${esc(m.id)}" data-repo-name="${esc(rname)}" title="移除代码仓">✕</button>
                      </span>
                    `,
                  )
                  .join('')
          }
          ${
            state.availableRepos.length > 0
              ? `<button type="button" class="btn btn-ghost btn-xs" data-toggle-repo-picker="${esc(m.id)}">${pickerOpen ? '收起仓' : '+ 添加仓'}</button>`
              : ''
          }
          ${m.ppe_env ? `<span class="wb-ppe-badge" title="已识别 PPE 测试泳道">🧪 ${esc(m.ppe_env)}</span>` : ''}
        </div>
        ${
          agentSteps.length > 0 || timeline.length > 0
            ? `<button type="button" class="btn btn-ghost btn-xs" data-toggle-task-strip="${esc(m.id)}">
                🤖 自动推进轨迹 (${timeline.length})${agentSteps.length > 0 ? ` · ${agentSteps.length} 动作` : ''} ${collapsed ? '▸' : '▾'}
              </button>`
            : ''
        }
      </div>

      ${
        pickerOpen
          ? `<div class="wb-repo-picker-pop">
              ${
                availableToAdd.length === 0
                  ? `<span style="font-size:12px;color:var(--ink-3);">已全部选中所有可用代码仓</span>`
                  : availableToAdd
                      .slice(0, 10)
                      .map(
                        (r) => `
                          <button type="button" class="repo-chip-btn" data-toggle-wb-repo="${esc(m.id)}" data-repo-name="${esc(r.name)}">+ ${esc(r.name)}</button>
                        `,
                      )
                      .join('')
              }
            </div>`
          : ''
      }

      <!-- v8.0 Blocker / Automated External Relay Banner -->
      ${
        blocker
          ? blocker.auto_requested
            ? `<div class="wb-blocker-banner is-relay">
                <div class="wb-blocker-head">
                  <strong>⏳ 自动接力等待中：${esc(blocker.summary)}</strong>
                  <button type="button" class="btn btn-secondary btn-xs" data-run-autopilot="${esc(m.id)}" data-resume-blocker="1" ${isRunning ? 'disabled' : ''}>⚡ 立即续跑</button>
                </div>
                <div style="font-size:12px;color:var(--ink-2);">已向群里发出精准请求，一旦「${esc(blocker.target_person || '对方')}」回复，Autopilot 将自动醒来继续发布 PPE 与验证。</div>
              </div>`
            : `<div class="wb-blocker-banner is-human">
                <div class="wb-blocker-head">
                  <strong>🔴 卡点需你拍板：${esc(blocker.summary)}</strong>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    ${
                      m.origin_session_key?.startsWith('lark:') && m.draft_text && blocker.kind !== 'prod_approval'
                        ? `<button type="button" class="btn btn-primary btn-xs" data-approve-blocker-relay="${esc(m.id)}">📨 批准发出并开启自动接力</button>`
                        : ''
                    }
                    <button type="button" class="btn btn-secondary btn-xs" data-run-autopilot="${esc(m.id)}" data-resume-blocker="1" ${isRunning ? 'disabled' : ''}>🚀 继续自动推进</button>
                  </div>
                </div>
                ${m.draft_text && blocker.kind !== 'prod_approval' ? `<div style="font-size:12px;color:var(--ink-2);">拟发消息：「${esc(m.draft_text)}」</div>` : ''}
              </div>`
          : ''
      }

      <!-- v8.0 Autopilot Progress Timeline Rail (what the Agent has ALREADY done!) -->
      ${
        !collapsed && timeline.length > 0
          ? `<div class="wb-timeline-rail">
              ${timeline
                .slice(-5)
                .map((ev, idx, arr) => {
                  const isLast = idx === arr.length - 1;
                  return `<span class="wb-tl-chip ${isLast && !hasStaleDanglingBanner ? 'is-latest' : ''}" title="${esc(ev.detail || ev.label)}">${esc(ev.label)}</span>`;
                })
                .join('')}
              ${
                hasStaleDanglingBanner
                  ? `<span class="wb-tl-chip is-latest" title="上轮自动推进因重启或中断未跑完">⏹️ 已中断未完成</span>
                     ${
                       !blocker
                         ? `<button type="button" class="btn btn-secondary btn-xs" data-run-autopilot="${esc(m.id)}" data-resume-blocker="1">🚀 继续自动推进</button>`
                         : ''
                     }`
                  : ''
              }
            </div>`
          : ''
      }

      <!-- Only Agent-Executable Actions (ZERO passive manual human homework!) -->
      ${
        !collapsed && agentSteps.length > 0
          ? `<div class="wb-checklist">
              ${agentSteps
                .map(
                  (st) => `
                    <div class="wb-check-row ${st.status === 'done' ? 'is-done' : ''}">
                      <div class="wb-check-main">
                        <div class="wb-check-title" title="${esc(st.detail || st.title)}">🤖 ${esc(st.title)}</div>
                        ${st.result_summary ? `<div class="wb-check-sub">${esc(st.result_summary)}</div>` : ''}
                      </div>
                      <div class="wb-check-actions">
                        ${stepKindActionBtn(m, st)}
                        <button type="button" class="btn btn-ghost btn-xs" data-delete-task-step="${esc(m.id)}" data-step-id="${esc(st.id)}" title="移除">✕</button>
                      </div>
                    </div>
                  `,
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderInlineWorktreeCard(worktreeKey) {
  const wtSess = state.sessions.get(worktreeKey);
  const wtDetail = state.sessionDetails.get(worktreeKey);
  if (!wtDetail && !state.wbLoadedKeys.has(`wt_inline:${worktreeKey}`)) {
    state.wbLoadedKeys.add(`wt_inline:${worktreeKey}`);
    loadSessionDetail(worktreeKey).then(() => {
      if (state.view === 'home' && state.wbSelected?.kind === 'matter') {
        const m = state.matters.get(state.wbSelected.id);
        const slot = $('#wb-chat-stream-slot');
        if (slot && m) slot.innerHTML = renderWorkbenchChatStreamInner(m);
      }
    });
  }
  const wtMsgs = wtDetail?.messages || [];
  const latestDiffMsg = [...wtMsgs].reverse().find((x) => x.rich_meta?.diff);
  const isWtRunning = state.activeLanes.some((l) => l.session_key === worktreeKey);
  const repoPath = wtSess?.metadata?.cwd || wtSess?.metadata?.repo_path || '';
  return `
    <div class="wb-inline-wt">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="font-size:12.5px;font-weight:700;display:flex;align-items:center;gap:6px;">
          ${isWtRunning ? '<span class="wb-pulse-dot" style="width:7px;height:7px;"></span>' : '⌨️'}
          <span>隔离 Worktree 修复分支${wtSess?.subtitle ? ` · ${esc(wtSess.subtitle)}` : ''}</span>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          ${repoPath ? `<button type="button" class="btn btn-ghost btn-xs" data-open-terminal="${esc(repoPath)}">💻 终端</button>` : ''}
          <button type="button" class="btn btn-secondary btn-xs" data-wb-select-kind="worktree" data-wb-select-id="${esc(worktreeKey)}">展开工作区</button>
          <button type="button" class="btn btn-primary btn-xs" data-draft-pr="${esc(worktreeKey)}">📤 Draft PR</button>
        </div>
      </div>
      ${
        latestDiffMsg?.rich_meta?.diff
          ? `<div class="diff-viewer" style="max-height:200px;">
              <pre class="diff-pre">${String(latestDiffMsg.rich_meta.diff)
                .split('\n')
                .slice(0, 60)
                .map((line) => {
                  const cls = line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-del' : '';
                  return `<span class="${cls}">${esc(line)}</span>`;
                })
                .join('\n')}</pre>
            </div>`
          : `<div style="font-size:12px;color:var(--ink-3);">${isWtRunning ? '研发分身正在隔离分支编写修复与测试…' : '隔离 Worktree 已就绪，可点「展开工作区」继续指挥或准备 Draft PR。'}</div>`
      }
    </div>
  `;
}

function renderWorkbenchAgentBubble(m, msg) {
  const meta = msg.rich_meta || {};
  const cleanSteps = filterCleanHumanTraces(
    Array.isArray(meta.trace_steps) && meta.trace_steps.length > 0
      ? meta.trace_steps
      : meta.turn_id
        ? state.tracesByTurn.get(meta.turn_id) || []
        : [],
  );
  const traceSummary = meta.trace_summary || (cleanSteps.length > 0 ? `已查证 ${cleanSteps.length} 步` : '');
  const suggestedSteps = Array.isArray(meta.suggested_steps) ? meta.suggested_steps : [];
  const memCitations = Array.isArray(meta.memory_citations) ? meta.memory_citations : [];
  const existingTitles = new Set((m.task_steps || []).map((s) => s.title.toLowerCase()));
  const unadoptedSteps = suggestedSteps.filter((s) => !existingTitles.has(String(s.title || '').toLowerCase()));

  return `
    <div class="wb-msg">
      <div class="wb-msg-meta">
        <strong>${esc(msg.sender_name || '🤖 工程搭档')}</strong>
        <span>${esc(clockTime(msg.created_at) || relTime(msg.created_at))}</span>
      </div>
      <div class="wb-msg-agent-card">
        ${
          traceSummary || cleanSteps.length > 0
            ? `<details class="wb-trace-pill-fold">
                <summary>
                  <span>✓ ${esc(traceSummary || `已执行 ${cleanSteps.length} 步查证`)}</span>
                  <span style="color:var(--ink-3);font-weight:400;">查看步骤 ▸</span>
                </summary>
                <div class="wb-trace-clean-list">
                  ${
                    cleanSteps.length > 0
                      ? cleanSteps.map((tr) => `<div>${formatHumanTraceLabel(tr)}</div>`).join('')
                      : `<div>${esc(traceSummary)}</div>`
                  }
                </div>
              </details>`
            : ''
        }

        <div class="wb-msg-agent-body">${renderSimpleMarkdown(msg.content)}</div>

        ${meta.worktree_session_key ? renderInlineWorktreeCard(meta.worktree_session_key) : ''}

        ${
          unadoptedSteps.length > 0
            ? `<div class="wb-suggest-box">
                <div class="wb-suggest-head">
                  <span>✨ 可落地的下一步解决动作 (${unadoptedSteps.length})</span>
                  <button
                    type="button"
                    class="btn btn-primary btn-xs"
                    data-adopt-all-steps="${esc(m.id)}"
                    data-steps-json="${esc(JSON.stringify(unadoptedSteps))}"
                  >📌 全部采纳到解决清单</button>
                </div>
                ${unadoptedSteps
                  .map(
                    (st) => `
                      <div class="wb-suggest-item">
                        <span>${st.kind === 'worktree_fix' ? '⌨️' : st.kind === 'investigate' ? '🔍' : st.kind === 'feishu_reply' ? '💬' : '☑️'} ${esc(st.title)}</span>
                        <button
                          type="button"
                          class="btn btn-ghost btn-xs"
                          data-adopt-single-step="${esc(m.id)}"
                          data-step-json="${esc(JSON.stringify(st))}"
                        >+ 加入清单</button>
                      </div>
                    `,
                  )
                  .join('')}
              </div>`
            : ''
        }

        ${
          meta.suggested_reply && m.origin_session_key?.startsWith('lark:')
            ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid var(--border);">
                <button type="button" class="btn btn-primary btn-xs" data-open-draft-reply="${esc(m.id)}" data-draft-preset="${esc(meta.suggested_reply)}">💬 编辑并发送这条飞书回复</button>
              </div>`
            : ''
        }

        ${
          memCitations.length > 0
            ? `<div class="chips-row" style="padding-top:4px;border-top:1px solid var(--border);">
                ${memCitations
                  .map((mc, idx) => renderEvidenceChip(m, { source_id: mc.source_id, title: `记忆·${mc.title}` }, idx))
                  .join('')}
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderWorkbenchChatStreamInner(m) {
  const chatId = m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : null;
  const sessKey = m.origin_session_key || 'chief';
  const feishuCtx = chatId ? state.feishuCtxCache.get(chatId) : null;
  const detail = state.sessionDetails.get(sessKey);
  const partnerMsgs = (detail?.messages || []).filter(
    (msg) =>
      msg.role === 'whisper_user' ||
      msg.role === 'whisper_twin' ||
      msg.role === 'topic_user' ||
      msg.role === 'topic_twin',
  );
  const optimistic = state.wbOptimisticMsgs.get(sessKey) || [];
  const isRunning =
    m.status === 'investigating' ||
    state.wbPendingSessions.has(sessKey) ||
    state.activeLanes.some((l) => l.session_key === sessKey);
  const unreadCount = Number(m.task_unread_count || 0);
  const feishuMsgs = feishuCtx?.messages || [];
  const latestFeishuPreview = feishuMsgs.length > 0 ? feishuMsgs[feishuMsgs.length - 1] : null;
  const excludedBanner = state.excludedBanner.get(m.id);

  return `
    ${renderLarkChannelBanner()}

    <!-- Compact Collapsible Feishu Source Context (expands automatically when unread updates arrive or before chat begins!) -->
    ${
      chatId
        ? `<details class="wb-source-fold" ${partnerMsgs.length === 0 || unreadCount > 0 ? 'open' : ''} data-clear-task-unread="${unreadCount > 0 ? esc(m.id) : ''}">
            <summary>
              <span style="display:flex;align-items:center;gap:6px;min-width:0;">
                <span>💬 飞书原现场（${esc(m.origin_title || '会话')}）</span>
                ${unreadCount > 0 ? `<span class="wb-unread-badge">+${unreadCount} 条新消息</span>` : ''}
                ${
                  latestFeishuPreview && partnerMsgs.length > 0 && unreadCount === 0
                    ? `<span style="font-weight:400;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px;">· ${esc(latestFeishuPreview.sender_name || '')}：${esc(latestFeishuPreview.content)}</span>`
                    : ''
                }
              </span>
              <span style="font-size:11.5px;color:var(--ink-3);flex-shrink:0;">展开/收起 ▾</span>
            </summary>
            <div style="margin-top:10px;">
              ${
                !feishuCtx
                  ? `<div style="font-size:12.5px;color:var(--ink-3);">正在加载飞书对话上下文…</div>`
                  : `<div class="bubble-list">
                      ${feishuMsgs
                        .slice(-5)
                        .map(
                          (fm) => `
                            <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                              <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                              <div>${esc(fm.content)}</div>
                            </div>
                          `,
                        )
                        .join('')}
                    </div>`
              }
            </div>
          </details>`
        : ''
    }

    <!-- Initial AI Triage Card (concise, actionable launchpad when chat hasn't started yet!) -->
    ${
      partnerMsgs.length === 0 && m.judgment
        ? `<div class="wb-msg">
            <div class="wb-msg-meta">
              <strong>🤖 工程搭档 · 初步研判</strong>
              <span>${esc(relTime(m.updated_at))}</span>
            </div>
            <div class="wb-msg-agent-card">
              <div class="wb-msg-agent-body">${renderSimpleMarkdown(m.judgment)}</div>
              ${
                Array.isArray(m.redline_reasons) && m.redline_reasons.length > 0
                  ? `<div class="redline-note" style="margin:0;">⚠️ ${esc(m.redline_reasons[0])}</div>`
                  : ''
              }
              <div class="wb-actions-row">
                <div class="wb-actions-left">
                  <button type="button" class="btn btn-primary btn-sm" data-run-autopilot="${esc(m.id)}" ${isRunning ? 'disabled' : ''}>⚡ AI 自动推进（改码/测包/发 PPE）</button>
                  ${
                    !m.is_task
                      ? `<button type="button" class="btn btn-secondary btn-sm" data-promote-task="${esc(m.id)}">📌 转为任务只读查根因</button>`
                      : `<button type="button" class="btn btn-secondary btn-sm" data-start-investigate="${esc(m.id)}" ${isRunning ? 'disabled' : ''}>🔍 只读深查根因</button>`
                  }
                  ${
                    chatId
                      ? `<button type="button" class="btn btn-secondary btn-sm" data-toggle-wb-reply="${esc(m.id)}">💬 拟飞书回复</button>`
                      : ''
                  }
                </div>
              </div>
              ${
                (m.evidence || []).some((e) => e.source_id || String(e.title || '').startsWith('记忆·'))
                  ? `<div class="chips-row" style="padding-top:4px;border-top:1px solid var(--border);">
                      ${(m.evidence || [])
                        .filter((e) => e.source_id || String(e.title || '').startsWith('记忆·'))
                        .slice(0, 4)
                        .map((ev, idx) => renderEvidenceChip(m, ev, idx))
                        .join('')}
                    </div>`
                  : ''
              }
            </div>
          </div>`
        : ''
    }

    <!-- Main Chronological Partner Chat Stream (ALWAYS visible right here, NEVER hidden in <details>!) -->
    ${partnerMsgs
      .map((msg) => {
        if (msg.role === 'whisper_user' || msg.role === 'topic_user') {
          return `
            <div class="wb-msg wb-msg-user">
              <div class="wb-msg-meta">
                <span>我</span>
                <span>${esc(clockTime(msg.created_at) || relTime(msg.created_at))}</span>
              </div>
              <div class="wb-msg-user-bubble">${esc(msg.content)}</div>
            </div>
          `;
        }
        return renderWorkbenchAgentBubble(m, msg);
      })
      .join('')}

    ${
      m.investigation_report?.worktree_session_key &&
      !partnerMsgs.some((pm) => pm.rich_meta?.worktree_session_key === m.investigation_report.worktree_session_key)
        ? renderInlineWorktreeCard(m.investigation_report.worktree_session_key)
        : ''
    }

    <!-- Optimistic User Bubbles (instant 0ms feedback when sending!) -->
    ${optimistic
      .map(
        (om) => `
          <div class="wb-msg wb-msg-user">
            <div class="wb-msg-meta"><span>我</span><span>刚刚</span></div>
            <div class="wb-msg-user-bubble">${esc(om.text)}</div>
          </div>
        `,
      )
      .join('')}

    <!-- Live Active Tool Execution Bubble -->
    ${
      isRunning
        ? `<div class="wb-live-panel" id="wb-live-timeline-slot" data-session-key="${esc(sessKey)}" data-matter-id="${esc(m.id)}">
            ${renderWorkbenchLiveTimelineInner(sessKey, m)}
          </div>`
        : ''
    }

    ${
      excludedBanner
        ? `<div class="excluded-mem-banner">
            <span>已剔除错误记忆「<strong>${esc(excludedBanner.title)}</strong>」</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${
                excludedBanner.sourceId
                  ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-purge-excluded-memory="${esc(m.id)}" data-source-id="${esc(excludedBanner.sourceId)}">🗑️ 永久删除此记忆</button>`
                  : ''
              }
              <button type="button" class="btn btn-ghost btn-xs" data-dismiss-excluded-banner="${esc(m.id)}">知道了</button>
            </div>
          </div>`
        : ''
    }
  `;
}

function renderWorkbenchMatterDetail(m) {
  const chatId = m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : null;
  const sessKey = m.origin_session_key || 'chief';
  const detail = state.sessionDetails.get(sessKey);
  const sessMeta = detail?.session?.metadata || state.sessions.get(sessKey)?.metadata || {};
  const hasThread = Boolean(sessMeta.thread_id);
  const threadTurns = Math.max(1, Number(sessMeta.thread_turns || 1));
  const isRunning =
    m.status === 'investigating' ||
    state.wbPendingSessions.has(sessKey) ||
    state.activeLanes.some((l) => l.session_key === sessKey);
  const replyOpen = state.wbReplyOpen.has(m.id);
  const isDraftingReply = state.wbDraftingReply.has(m.id);
  const isApproving = state.approvingMatters.has(m.id);
  const isSpawningFix = state.wbSpawningFix.has(m.id);
  const isDispatching = state.wbDispatching.has(m.id);
  const editState = state.draftEdits.get(m.id);
  const draftVal = editState ? editState.text : m.draft_text || '';
  const isTaskActive = Boolean(m.is_task) && m.task_stage !== 'resolved' && m.status !== 'dismissed';

  return `
    <!-- Zone 1: Ultra-Crisp Top Header -->
    <div class="wb-chat-header">
      <div class="wb-chat-header-left">
        <div class="wb-detail-sub">
          <strong>${esc(m.origin_title || '协作事项')}</strong>
          ${m.sender_name && m.sender_name !== m.origin_title ? `<span>· ${esc(m.sender_name)}</span>` : ''}
          <span>· ${esc(relTime(m.updated_at))}</span>
          ${hasThread ? `<span style="color:var(--accent);font-weight:600;">· 🧵 连续上下文（第 ${threadTurns} 轮）</span>` : ''}
        </div>
        <h2 class="wb-chat-header-title" title="${esc(m.title)}">${esc(m.title)}</h2>
      </div>
      <div class="wb-chat-header-actions">
        <select class="wb-stage-select" data-task-autopilot-select="${esc(m.id)}" aria-label="本任务运行模式" title="为当前群/任务单独设置 Default 或 Auto 模式">
          <option value="inherit" ${!m.autopilot_mode ? 'selected' : ''}>模式：跟随全局（当前 ${state.globalAutopilotMode === 'auto' ? '⚡ Auto' : '🛡️ 需确认'}）</option>
          <option value="default" ${m.autopilot_mode === 'default' ? 'selected' : ''}>🛡️ Default（需我确认）</option>
          <option value="auto" ${m.autopilot_mode === 'auto' ? 'selected' : ''}>⚡ Auto（自动推进）</option>
        </select>
        ${
          isTaskActive
            ? `<select class="wb-stage-select" data-task-stage-select="${esc(m.id)}" aria-label="任务状态">
                <option value="investigating" ${(m.task_stage || 'working') === 'investigating' ? 'selected' : ''}>🔍 排查中</option>
                <option value="working" ${(m.task_stage || 'working') === 'working' ? 'selected' : ''}>🛠️ 处理中</option>
                <option value="waiting" ${m.task_stage === 'waiting' ? 'selected' : ''}>⏳ 等验证/反馈</option>
                <option value="resolved">✅ 标记已解决</option>
              </select>
              ${
                m.external_task_id
                  ? `<span class="wb-pill wb-pill-investigated" title="${esc(m.external_task_id)}">✓ 已同步飞书任务</span>`
                  : `<button type="button" class="btn btn-ghost btn-xs" data-export-feishu-task="${esc(m.id)}">↗ 同步飞书任务</button>`
              }`
            : `<button type="button" class="btn btn-primary btn-xs" data-run-autopilot="${esc(m.id)}" ${isDispatching || isRunning ? 'disabled' : ''}>
                ${isDispatching || isRunning ? '⏳ AI 推进中…' : '⚡ 交 AI 推进解决'}
              </button>`
        }
        ${
          chatId
            ? `<button type="button" class="btn btn-ghost btn-xs" data-open-feishu="${esc(chatId)}" data-feishu-title="${esc(m.origin_title || '')}">💬 原现场</button>`
            : ''
        }
        ${
          !isTaskActive && m.status !== 'dismissed' && m.status !== 'sent'
            ? `<button type="button" class="btn btn-ghost btn-xs" data-matter-dismiss="${esc(m.id)}">忽略</button>`
            : ''
        }
        ${
          m.status === 'sent' && m.can_undo && m.ledger_id
            ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-undo-ledger="${esc(m.ledger_id)}">↩ 撤回</button>`
            : ''
        }
      </div>
    </div>

    <!-- Zone 2: Compact Collapsible Top Task Strip (Repos + Executable Action Checklist) -->
    ${renderWorkbenchTaskStrip(m)}

    <!-- Zone 3: Spacious 80% Chat-First Engineering Partner Stream -->
    <div class="wb-chat-scroll" id="wb-chat-scroll">
      <div class="wb-chat-stream" id="wb-chat-stream-slot" data-matter-id="${esc(m.id)}" data-session-key="${esc(sessKey)}">
        ${renderWorkbenchChatStreamInner(m)}
      </div>
    </div>

    <!-- Sticky Bottom Composer + Quick Actions + Optional Explicit Feishu Reply Drawer -->
    <div class="wb-composer-shell">
      <div class="wb-composer-inner">
        ${
          replyOpen && chatId
            ? `<div class="wb-reply-drawer">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                  <span style="font-size:12px;font-weight:700;color:var(--accent);">💬 拟以你本人身份发送给「${esc(m.origin_title || '对方')}」（100% 无痕，未点发送绝不发出）</span>
                  <div style="display:flex;gap:6px;">
                    <button type="button" class="btn btn-ghost btn-xs" data-ai-draft-reply="${esc(m.id)}" ${isDraftingReply ? 'disabled' : ''}>${isDraftingReply ? '⏳ 拟稿中…' : '✨ 让搭档重拟'}</button>
                    <button type="button" class="btn btn-ghost btn-xs" data-toggle-wb-reply="${esc(m.id)}">收起</button>
                  </div>
                </div>
                <textarea
                  id="wb-draft-textarea"
                  class="draft-textarea"
                  data-draft-input="${esc(m.id)}"
                  rows="3"
                  placeholder="编辑要发给对方的飞书消息…"
                >${esc(draftVal)}</textarea>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                  <span style="font-size:11.5px;color:var(--ink-3);">${isTaskActive ? '发送后不会关闭当前解决任务' : '发出后支持 2 分钟内一键撤回'}</span>
                  <button type="button" class="btn btn-primary btn-xs" data-wb-send-reply="${esc(m.id)}" ${isApproving ? 'disabled' : ''}>
                    ${isApproving ? '⏳ 发送中…' : '✅ 确认无痕发出'}
                  </button>
                </div>
              </div>`
            : ''
        }

        <div class="wb-quick-bar">
          <button type="button" class="wb-quick-chip is-active" data-run-autopilot="${esc(m.id)}" ${isDispatching || isRunning ? 'disabled' : ''}>
            ⚡ AI 自动推进（查图/修代码/发 PPE）
          </button>
          <button type="button" class="wb-quick-chip" data-start-investigate="${esc(m.id)}" ${isDispatching || isRunning ? 'disabled' : ''}>
            🔍 只读查原因
          </button>
          <button type="button" class="wb-quick-chip" data-wb-spawn-fix="${esc(m.id)}" ${isSpawningFix ? 'disabled' : ''}>
            ${isSpawningFix ? '⏳ 创建隔离区…' : '⌨️ 隔离区写代码'}
          </button>
          ${
            chatId
              ? `<button type="button" class="wb-quick-chip ${replyOpen ? 'is-active' : ''}" data-toggle-wb-reply="${esc(m.id)}">
                  💬 拟飞书回复
                </button>`
              : ''
          }
        </div>

        <form
          id="wb-composer-form"
          class="wb-composer-form"
          style="max-width:none;margin:0;"
          data-session-key="${esc(sessKey)}"
          data-matter-id="${esc(m.id)}"
          data-is-running="${isRunning ? '1' : '0'}"
        >
          <textarea
            id="wb-composer-input"
            class="wb-composer-input"
            rows="1"
            placeholder="${
              isRunning
                ? 'Agent 执行中，直接输入即可实时插话纠偏…'
                : '直接向工程搭档提问或下指令（如「怎么解决」「查下华6为什么0副本」「按这个结论拆分步骤」）…'
            }"
          ></textarea>
          <button type="submit" class="btn btn-primary btn-sm">${isRunning ? '⚡ 插话纠偏' : '发送'}</button>
        </form>
      </div>
    </div>
  `;
}

function renderWorkbenchWatcherDetail(w) {
  const chatId = w.target_chat_id || null;
  const feishuCtx = chatId ? state.feishuCtxCache.get(chatId) : null;
  const linkedMatter = w.matter_id ? state.matters.get(w.matter_id) : null;
  return `
    <div class="wb-detail-scroll">
      <div class="wb-detail-inner">
        <div class="wb-detail-header">
          <div>
            <div class="wb-detail-sub">
              <span>🔭 追踪盯盘</span>
              <span>· ${esc(w.target_sender_name || sourceBadgeLabel(w.source_kind))}</span>
              <span>· ${esc(waitDurationText(w))}</span>
            </div>
            <h2 class="wb-detail-title">${esc(w.title)}</h2>
          </div>
          <div style="display:flex;gap:6px;">
            ${
              w.status === 'active'
                ? `<button type="button" class="btn btn-ghost btn-xs" data-watcher-op="pause" data-watcher-id="${esc(w.id)}">暂停</button>`
                : w.status === 'paused'
                  ? `<button type="button" class="btn btn-secondary btn-xs" data-watcher-op="resume" data-watcher-id="${esc(w.id)}">恢复</button>`
                  : ''
            }
            <button type="button" class="btn btn-danger-ghost btn-xs" data-watcher-op="cancel" data-watcher-id="${esc(w.id)}">关闭追踪</button>
          </div>
        </div>

        <div class="wb-block">
          <div class="wb-block-label"><span>追踪条件与当前状态</span></div>
          <div style="font-size:13.5px;line-height:1.6;">${esc(w.condition_desc)}</div>
          <div style="font-size:12.5px;color:var(--ink-3);">${esc(w.progress_note || '等待对方新动态，命中后自动在同一会话上下文查证')}</div>
          ${
            linkedMatter
              ? `<div><button type="button" class="btn btn-primary btn-sm" data-wb-select-kind="matter" data-wb-select-id="${esc(linkedMatter.id)}">查看关联事项方案 →</button></div>`
              : ''
          }
        </div>

        ${
          chatId
            ? `<div class="wb-block">
                <div class="wb-block-label"><span>飞书原现场</span></div>
                ${
                  !feishuCtx
                    ? `<div style="font-size:12.5px;color:var(--ink-3);">正在加载原现场…</div>`
                    : `<div class="bubble-list">
                        ${(feishuCtx.messages || [])
                          .slice(-6)
                          .map(
                            (fm) => `
                              <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                                <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                                <div>${esc(fm.content)}</div>
                              </div>
                            `,
                          )
                          .join('')}
                      </div>`
                }
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderWorkbenchWorktreeDetail(sess) {
  const detail = state.sessionDetails.get(sess.session_key);
  const msgs = detail?.messages || [];
  const latestDiffMsg = [...msgs].reverse().find((m) => m.rich_meta?.diff);
  const repoPath = sess.metadata?.cwd || sess.metadata?.repo_path || '';
  const isActive = state.activeLanes.some((l) => l.session_key === sess.session_key);
  return `
    <div class="wb-detail-scroll">
      <div class="wb-detail-inner">
        <div class="wb-detail-header">
          <div>
            <div class="wb-detail-sub">
              <span>⌨️ 隔离区 Worktree 写代码</span>
              <span>· ${esc(sess.subtitle || '独立分支，不碰主仓')}</span>
            </div>
            <h2 class="wb-detail-title">${esc(sess.title)}</h2>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${repoPath ? `<button type="button" class="btn btn-ghost btn-xs" data-open-terminal="${esc(repoPath)}" data-codex-thread="${esc(sess.metadata?.thread_id || '')}">💻 终端打开</button>` : ''}
            <button type="button" class="btn btn-primary btn-xs" data-draft-pr="${esc(sess.session_key)}">📤 准备 Draft PR</button>
          </div>
        </div>

        ${
          isActive
            ? `<div class="wb-live-panel" id="wb-live-timeline-slot" data-session-key="${esc(sess.session_key)}">
                ${renderWorkbenchLiveTimelineInner(sess.session_key, null)}
              </div>`
            : ''
        }

        ${
          latestDiffMsg?.rich_meta?.diff
            ? `<div class="wb-block">
                <div class="wb-block-label">
                  <span>代码改动预览（隔离分支）</span>
                  <span>${esc(latestDiffMsg.rich_meta.diff_stat ? `${latestDiffMsg.rich_meta.diff_stat.files} 文件 · +${latestDiffMsg.rich_meta.diff_stat.insertions} / -${latestDiffMsg.rich_meta.diff_stat.deletions}` : '')}</span>
                </div>
                <div class="diff-viewer">
                  <pre class="diff-pre">${String(latestDiffMsg.rich_meta.diff)
                    .split('\n')
                    .slice(0, 140)
                    .map((line) => {
                      const cls = line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-del' : '';
                      return `<span class="${cls}">${esc(line)}</span>`;
                    })
                    .join('\n')}</pre>
                </div>
              </div>`
            : ''
        }

        <div class="wb-block">
          <div class="wb-block-label"><span>隔离区研发进展 (${msgs.length})</span></div>
          <div class="bubble-list">
            ${
              msgs.length === 0
                ? `<div style="font-size:12.5px;color:var(--ink-3);">研发分身正在隔离 Worktree 中分析并编写修复…</div>`
                : msgs
                    .slice(-10)
                    .map(
                      (m) => `
                        <div class="ctx-bubble ${m.role === 'codex_user' ? 'is-me' : ''}">
                          <div class="ctx-bubble-meta"><span>${esc(m.sender_name || m.role)}</span><span>${esc(clockTime(m.created_at))}</span></div>
                          <div>${renderSimpleMarkdown(m.content)}</div>
                        </div>
                      `,
                    )
                    .join('')
            }
          </div>
        </div>
      </div>
    </div>

    <div class="wb-composer-wrap">
      <form id="wb-composer-form" class="wb-composer-form" data-session-key="${esc(sess.session_key)}" data-is-running="${isActive ? '1' : '0'}">
        <textarea id="wb-composer-input" class="wb-composer-input" rows="1" placeholder="继续向隔离区研发分身下指令，例如：把单测补齐并运行验证…"></textarea>
        <button type="submit" class="btn btn-primary btn-sm">${isActive ? '⚡ 插话' : '发送'}</button>
      </form>
    </div>
  `;
}

function renderWorkbenchSignalDetail(sig) {
  const isFiltered = sig.decision === 'filtered';
  const isForcing = state.forcingSignals.has(Number(sig.id));
  const feishuCtx = sig.chat_id ? state.feishuCtxCache.get(sig.chat_id) : null;
  const linkedMatter = sig.related_matter_id ? state.matters.get(sig.related_matter_id) : null;
  return `
    <div class="wb-detail-scroll">
      <div class="wb-detail-inner">
        <div class="wb-detail-header">
          <div>
            <div class="wb-detail-sub">
              <strong>${esc(sig.channel_title || '飞书会话')}</strong>
              ${sig.sender_name && sig.sender_name !== sig.channel_title ? `<span>· ${esc(sig.sender_name)}</span>` : ''}
              <span>· ${esc(clockTime(sig.created_at) || relTime(sig.created_at))}</span>
            </div>
            <h2 class="wb-detail-title">${esc(sig.preview.slice(0, 80))}</h2>
            <div class="wb-row-meta" style="margin-top:6px;">
              <span class="wb-pill ${isFiltered ? 'wb-pill-reply' : 'wb-pill-investigated'}">${isFiltered ? '⏭️ AI 未处理' : '✅ AI 已处理'}</span>
              <span style="font-size:12px;color:var(--ink-3);">${esc(sig.reason_human || '')}</span>
            </div>
          </div>
          ${
            sig.chat_id
              ? `<button type="button" class="btn btn-ghost btn-xs" data-open-feishu="${esc(sig.chat_id)}" data-feishu-title="${esc(sig.channel_title || '')}">💬 飞书原现场</button>`
              : ''
          }
        </div>

        <div class="wb-block">
          <div class="wb-block-label"><span>操作</span></div>
          <div class="wb-actions-left">
            ${
              linkedMatter
                ? `<button type="button" class="btn btn-primary btn-sm" data-wb-select-kind="matter" data-wb-select-id="${esc(linkedMatter.id)}">查看已生成的事项方案 →</button>`
                : `<button type="button" class="btn btn-primary btn-sm" data-force-process-signal="${esc(sig.id)}" ${isForcing ? 'disabled' : ''}>${isForcing ? '⏳ 正在交给分身…' : '🤖 捞进待处理并让分身查证'}</button>`
            }
            ${
              sig.chat_id && isFiltered
                ? `<button type="button" class="btn btn-ghost btn-sm" data-radar-feedback="unmute" data-chat-id="${esc(sig.chat_id)}" data-chat-name="${esc(sig.channel_title || '')}">以后这个会话别挡</button>`
                : ''
            }
          </div>
        </div>

        ${
          sig.chat_id && feishuCtx
            ? `<div class="wb-block">
                <div class="wb-block-label"><span>原会话上下文</span></div>
                <div class="bubble-list">
                  ${(feishuCtx.messages || [])
                    .slice(-6)
                    .map(
                      (fm) => `
                        <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                          <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                          <div>${esc(fm.content)}</div>
                        </div>
                      `,
                    )
                    .join('')}
                </div>
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderWorkbenchDetailInner(sel) {
  if (!sel) {
    return `
      <div class="wb-detail-scroll">
        <div class="wb-detail-inner" style="padding-top:48px;">
          ${renderLarkChannelBanner()}
          <div class="calm-empty">
            <div class="calm-empty-icon">⚡</div>
            <div class="calm-empty-title">当前没有待你拍板的事项</div>
            <div class="calm-empty-sub">左侧「消息流」可查看所有飞书实时动态；也可以点「+ 新建任务」直接派 Agent 去查某个代码仓根因或在隔离区写修复。</div>
            <div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
              <button type="button" class="btn btn-primary btn-sm" data-action="open-coding-modal">+ 新建 Agent 任务</button>
              <button type="button" class="btn btn-secondary btn-sm" data-wb-tab="feed">查看飞书消息流</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }
  if (sel.kind === 'matter') {
    const m = state.matters.get(sel.id);
    if (m) return renderWorkbenchMatterDetail(m);
  }
  if (sel.kind === 'watcher') {
    const w = state.liveWatchers.find((x) => x.id === sel.id);
    if (w) return renderWorkbenchWatcherDetail(w);
  }
  if (sel.kind === 'worktree') {
    const sess = state.sessions.get(sel.id);
    if (sess) return renderWorkbenchWorktreeDetail(sess);
  }
  if (sel.kind === 'signal') {
    const sig = state.radarSignals.find((s) => String(s.id) === String(sel.id));
    if (sig) return renderWorkbenchSignalDetail(sig);
  }
  return renderWorkbenchDetailInner(null);
}

// ── VIEW 1: ⚡ 事项工作台 (2-Column Master-Detail Case Workbench) ──
function renderHomeView() {
  state.wbSelected = resolveValidWorkbenchSelection();
  hydrateWorkbenchSelectionAsync(state.wbSelected);

  return `
    <div class="wb-shell">
      <aside class="wb-list-pane" id="wb-list-pane">
        ${renderWorkbenchListInner()}
      </aside>
      <section class="wb-detail-pane" id="wb-detail-pane">
        ${renderWorkbenchDetailInner(state.wbSelected)}
      </section>
    </div>
  `;
}

function renderEvidenceChip(m, ev, idx) {
  const isMemory = Boolean(ev.source_id || String(ev.title || '').startsWith('记忆·'));
  const cleanLabel = String(ev.title || '依据').slice(0, 26);
  if (isMemory) {
    return `
      <span class="cite-chip-group">
        <button
          type="button"
          class="cite-chip-main"
          data-open-evidence-memory="${esc(ev.source_id || '')}"
          data-evidence-title="${esc(ev.title || '')}"
          data-evidence-matter="${esc(m.id)}"
          data-stop-prop="1"
          title="点击查看这条记忆详情"
        >🧠 ${esc(cleanLabel)}</button>
        <button
          type="button"
          class="cite-chip-remove"
          data-exclude-evidence="${esc(m.id)}"
          data-evidence-idx="${idx}"
          data-evidence-source="${esc(ev.source_id || '')}"
          data-evidence-title="${esc(ev.title || '')}"
          data-stop-prop="1"
          title="这条记忆不对/无关？点此剔除"
          aria-label="剔除此记忆"
        >✕</button>
      </span>
    `;
  }
  if (ev.url) {
    return `<button type="button" class="cite-chip" data-open-url="${esc(ev.url)}" data-stop-prop="1">📎 ${esc(cleanLabel)}</button>`;
  }
  return `<button type="button" class="cite-chip" data-open-matter="${esc(m.id)}" data-stop-prop="1">📌 ${esc(cleanLabel)}</button>`;
}

function renderDecisionCard(m) {
  const editState = state.draftEdits.get(m.id);
  const isEditing = Boolean(editState?.editing);
  const draftVal = editState ? editState.text : m.draft_text || '';
  const hasRedline = Array.isArray(m.redline_reasons) && m.redline_reasons.length > 0;
  const chatId = m.origin_session_key?.startsWith('lark:')
    ? m.origin_session_key.slice(5)
    : null;
  const evidenceChips = (m.evidence || []).slice(0, 4);
  const followUpSteps = Array.isArray(m.follow_up_plan) ? m.follow_up_plan.filter((s) => s.kind !== 'reply') : [];
  const selectedSteps = getSelectedPlanStepIds(m);
  const totalExecSteps = 1 + followUpSteps.filter((s) => selectedSteps.has(s.id)).length;
  const rethink = state.rethinkState.get(m.id) || { open: false, text: '', loading: false };
  const excludedBanner = state.excludedBanner.get(m.id);
  const isApproving = state.approvingMatters.has(m.id);

  return `
    <article class="card card-decision is-clickable ${hasRedline ? 'is-redline' : ''}" data-open-matter="${esc(m.id)}">
      <div class="card-top">
        <div class="card-source">
          <strong>${esc(m.origin_title || '协作消息')}</strong>
          ${m.sender_name && m.sender_name !== m.origin_title ? `<span>· ${esc(m.sender_name)}</span>` : ''}
        </div>
        <span class="card-time">${esc(relTime(m.updated_at))}</span>
      </div>

      <h3 class="card-title">${esc(m.title)}</h3>
      ${m.judgment ? `<p class="card-summary">${esc(m.judgment)}</p>` : ''}
      ${hasRedline ? `<div class="redline-note">⚠️ ${esc(m.redline_reasons[0])}</div>` : ''}

      ${
        isEditing
          ? `<textarea class="draft-textarea" data-draft-input="${esc(m.id)}" rows="4">${esc(draftVal)}</textarea>`
          : draftVal
            ? `<div class="draft-box">${esc(draftVal)}</div>`
            : ''
      }

      <!-- Post-Approve Multi-Step Agent Execution Plan -->
      ${
        followUpSteps.length > 0
          ? `<div class="plan-box">
              <div class="plan-box-head">
                <span>🤖 你同意后，分身将按以下计划干活（未同意前绝不外发/不执行）</span>
                <span>共 ${totalExecSteps} 步</span>
              </div>
              <div class="plan-step-row is-locked">
                <input type="checkbox" checked disabled />
                <div class="plan-step-main">
                  <div class="plan-step-label">1. 💬 以你本人身份发送上方回复给「${esc(m.origin_title || '对方')}」</div>
                </div>
              </div>
              ${followUpSteps
                .map((step, i) => {
                  const checked = selectedSteps.has(step.id);
                  return `
                    <label class="plan-step-row" data-no-card-open="1">
                      <input
                        type="checkbox"
                        data-toggle-plan-step="${esc(m.id)}"
                        data-step-id="${esc(step.id)}"
                        ${checked ? 'checked' : ''}
                      />
                      <div class="plan-step-main">
                        <div class="plan-step-label">${i + 2}. ${planStepIcon(step.kind)} ${esc(step.label)}</div>
                        ${step.detail ? `<div class="plan-step-detail">${esc(step.detail)}</div>` : ''}
                      </div>
                    </label>
                  `;
                })
                .join('')}
            </div>`
          : ''
      }

      ${
        excludedBanner
          ? `<div class="excluded-mem-banner">
              <span>已剔除引用「<strong>${esc(excludedBanner.title)}</strong>」</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${
                  excludedBanner.sourceId
                    ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-purge-excluded-memory="${esc(m.id)}" data-source-id="${esc(excludedBanner.sourceId)}" data-stop-prop="1">🗑️ 永久删除此记忆并重算</button>`
                    : ''
                }
                <button type="button" class="btn btn-secondary btn-xs" data-quick-rethink="${esc(m.id)}" data-stop-prop="1">🔄 按干净上下文重算</button>
                <button type="button" class="btn btn-ghost btn-xs" data-dismiss-excluded-banner="${esc(m.id)}" data-stop-prop="1">知道了</button>
              </div>
            </div>`
          : ''
      }

      ${
        evidenceChips.length > 0 || chatId
          ? `<div class="chips-row">
              ${
                chatId
                  ? `<button type="button" class="cite-chip" data-open-feishu="${esc(chatId)}" data-feishu-title="${esc(m.origin_title || '')}" data-stop-prop="1">💬 看飞书原现场</button>`
                  : ''
              }
              ${evidenceChips.map((ev, idx) => renderEvidenceChip(m, ev, idx)).join('')}
            </div>`
          : ''
      }

      ${
        rethink.open
          ? `<div class="rethink-bar">
              <div class="rethink-presets">
                <button type="button" class="rethink-preset-btn" data-fill-rethink="${esc(m.id)}" data-preset-text="先调用只读工具/查文档核实清楚再重写回复，别发空洞敷衍的话" data-stop-prop="1">🔍 先深查再重写</button>
                <button type="button" class="rethink-preset-btn" data-fill-rethink="${esc(m.id)}" data-preset-text="把后续需要找第三方核实或跟进的事做成同意后执行计划" data-stop-prop="1">📋 补齐后续执行计划</button>
                <button type="button" class="rethink-preset-btn" data-fill-rethink="${esc(m.id)}" data-preset-text="语气更简洁直接，去掉不确定表述" data-stop-prop="1">✂️ 语气更精简</button>
              </div>
              <div class="rethink-input-row">
                <input
                  type="text"
                  class="rethink-input"
                  data-rethink-input="${esc(m.id)}"
                  value="${esc(rethink.text || '')}"
                  placeholder="告诉分身怎么重查或改方案，例如：先查一下 TCC 空间再重新拟稿…"
                  ${rethink.loading ? 'disabled' : ''}
                />
                <button
                  type="button"
                  class="btn btn-primary btn-xs"
                  data-submit-rethink="${esc(m.id)}"
                  data-stop-prop="1"
                  ${rethink.loading ? 'disabled' : ''}
                >${rethink.loading ? '⏳ 重查中…' : '🚀 重新查证'}</button>
              </div>
            </div>`
          : ''
      }

      <div class="card-actions">
        <div class="card-actions-left">
          <button type="button" class="btn btn-primary btn-sm" data-matter-approve="${esc(m.id)}" data-stop-prop="1" ${isApproving ? 'disabled' : ''}>
            ${
              isApproving
                ? '⏳ 执行中…'
                : followUpSteps.length > 0
                  ? `✅ 同意并执行 (${totalExecSteps}步)`
                  : isEditing
                    ? '✅ 按修改发出'
                    : '✅ 同意发出'
            }
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-matter-edit="${esc(m.id)}" data-stop-prop="1">
            ${isEditing ? '收起改稿' : '改稿'}
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-rethink="${esc(m.id)}" data-stop-prop="1">
            ${rethink.open ? '收起指挥' : '🤖 指挥重做'}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-open-matter="${esc(m.id)}" data-stop-prop="1">
            详情
          </button>
        </div>
        <div class="card-actions-right">
          <button type="button" class="btn btn-ghost btn-xs" data-matter-dismiss="${esc(m.id)}" data-stop-prop="1">忽略</button>
        </div>
      </div>
    </article>
  `;
}

function renderTrackingRow(item) {
  return `
    <div class="list-row" data-open-tracking="${esc(item.id)}" data-tracking-kind="${esc(item.kind)}">
      <span class="status-dot ${esc(item.stage)}"></span>
      <div class="list-row-main">
        <div class="list-row-title">${esc(item.title)}</div>
        <div class="list-row-sub">${esc(item.note)}</div>
      </div>
      <div class="list-row-right">
        <span style="font-size:12px;color:var(--ink-3);">${esc(sourceBadgeLabel(item.sourceKind))}</span>
        <span class="stage-pill ${esc(item.stage)}">${stageLabel(item.stage)}</span>
      </div>
    </div>
  `;
}

function renderHandledRow(m) {
  const isUndone = m.status === 'undone';
  const chatId = m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : null;
  return `
    <div class="list-row" data-open-matter="${esc(m.id)}">
      <span class="status-dot done" style="${isUndone ? 'opacity:0.35;' : ''}"></span>
      <div class="list-row-main">
        <div class="list-row-title">${esc(m.origin_title || m.title)} ${isUndone ? '<span style="color:var(--ink-3);font-weight:400;">(已撤回)</span>' : ''}</div>
        <div class="list-row-sub">${esc(m.draft_text || m.judgment || '已完成')}</div>
      </div>
      <div class="list-row-right">
        <span class="card-time">${esc(relTime(m.updated_at))}</span>
        ${
          chatId
            ? `<button type="button" class="btn btn-ghost btn-xs" data-open-feishu="${esc(chatId)}" data-feishu-title="${esc(m.origin_title || '')}" data-stop-prop="1">原现场</button>`
            : ''
        }
        ${
          !isUndone && m.can_undo && m.ledger_id
            ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-undo-ledger="${esc(m.ledger_id)}" data-stop-prop="1">↩ 撤回</button>`
            : ''
        }
        ${
          !isUndone
            ? `<button type="button" class="btn btn-ghost btn-xs" data-ask-first-matter="${esc(m.id)}" data-stop-prop="1">下次先问我</button>`
            : ''
        }
      </div>
    </div>
  `;
}

// ── VIEW 2: 🔭 追踪中 ──
function renderTrackingView() {
  const all = getUnifiedTrackingItems();
  const counts = {
    all: all.filter((x) => x.stage !== 'done').length,
    waiting: all.filter((x) => x.stage === 'waiting').length,
    investigating: all.filter((x) => x.stage === 'investigating').length,
    needs_you: all.filter((x) => x.stage === 'needs_you').length,
    done: all.filter((x) => x.stage === 'done').length,
  };
  const filtered =
    state.trackingFilter === 'all'
      ? all.filter((x) => x.stage !== 'done')
      : all.filter((x) => x.stage === state.trackingFilter);

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">追踪中</h1>
        <p class="page-sub">自动从你的飞书对话、Meego 和代码 MR 长出来的跟进线，命中后分身会主动查证并推进到可拍板态</p>
      </div>
    </div>

    <form id="quick-track-form" class="quick-add-bar">
      <input
        id="quick-track-input"
        type="text"
        placeholder="一句话交代一件要盯的事，例如：盯着李四发压测结论，他回消息就帮我核对指标…"
      />
      <button type="submit" class="btn btn-primary btn-sm">+ 开始追踪</button>
    </form>

    <div class="tab-strip">
      <button type="button" class="tab-btn ${state.trackingFilter === 'all' ? 'active' : ''}" data-track-filter="all">进行中 (${counts.all})</button>
      <button type="button" class="tab-btn ${state.trackingFilter === 'investigating' ? 'active' : ''}" data-track-filter="investigating">⚡ 分身查证中 (${counts.investigating})</button>
      <button type="button" class="tab-btn ${state.trackingFilter === 'needs_you' ? 'active' : ''}" data-track-filter="needs_you">🟠 待你拍板 (${counts.needs_you})</button>
      <button type="button" class="tab-btn ${state.trackingFilter === 'waiting' ? 'active' : ''}" data-track-filter="waiting">🔵 等对方回复 (${counts.waiting})</button>
      <button type="button" class="tab-btn ${state.trackingFilter === 'done' ? 'active' : ''}" data-track-filter="done">✅ 已闭环 (${counts.done})</button>
    </div>

    ${
      filtered.length === 0
        ? `<div class="calm-empty">
            <div class="calm-empty-icon">🔭</div>
            <div class="calm-empty-title">这个状态下暂无追踪事项</div>
            <div class="calm-empty-sub">在上方输入一句话即可挂起追踪，或等待你在飞书发信 / Meego / Codebase 有新协作时自动长出来。</div>
          </div>`
        : `<div class="list-surface">${filtered.map(renderTrackingRow).join('')}</div>`
    }
  `;
}

function renderKnowledgeProgressStack() {
  const jobs = Array.from(state.knowledgeProgress.values());
  if (jobs.length === 0) return '';
  return `
    <div class="progress-stack">
      ${jobs
        .map(
          (j) => `
            <div class="progress-card">
              <div class="progress-card-top">
                <span>⏳ 正在深度学习：${esc(j.title)}</span>
                <span>${Math.min(100, Math.max(0, Number(j.percent) || 0))}%</span>
              </div>
              <div class="progress-bar-track">
                <div class="progress-bar-fill" style="width:${Math.min(100, Math.max(4, Number(j.percent) || 0))}%;"></div>
              </div>
              <div class="progress-card-detail">${esc(j.detail || '正在处理…')}${j.files_total ? `（${j.files_done ?? 0}/${j.files_total} 文件）` : ''}</div>
            </div>
          `,
        )
        .join('')}
    </div>
  `;
}

function renderRepoOptInSection() {
  const candidates = (state.repoCandidates || []).filter((r) => r.status !== 'ignored');
  const selectedCount = state.selectedRepoPaths.size;

  return `
    <section class="repo-optin-panel">
      <div class="repo-optin-head">
        <div>
          <h2 class="section-title" style="margin:0;">📦 本地代码仓库（需你勾选同意后才开始学习）</h2>
          <p style="margin:3px 0 0;font-size:12px;color:var(--ink-3);">已关闭自动扫盘：个人项目绝不会自动混入工作记忆，请只勾选你希望分身掌握的工作仓库。</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-shrink:0;">
          <button type="button" class="btn btn-ghost btn-xs" data-action="refresh-repo-candidates">↻ 重新扫描</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="learn-selected-repos" ${selectedCount === 0 ? 'disabled' : ''}>
            🧠 开始学习所选 (${selectedCount})
          </button>
        </div>
      </div>

      ${renderKnowledgeProgressStack()}

      ${
        !state.repoCandidatesLoaded
          ? `<div style="font-size:12.5px;color:var(--ink-3);padding:8px 0;">正在扫描本地代码仓列表（仅只读检测，不会自动入库）…</div>`
          : candidates.length === 0
            ? `<div style="font-size:12.5px;color:var(--ink-3);padding:8px 0;">未在 ~/Documents 下发现待学习的 Git 仓库，可在上方直接粘贴任意仓库本地路径。</div>`
            : `<div class="repo-optin-list">
                ${candidates
                  .map((r) => {
                    const checked = state.selectedRepoPaths.has(r.repo_path);
                    const isWork = r.suggested_scope === 'work';
                    const isLearned = r.status === 'learned';
                    const isLearning = r.status === 'learning';
                    return `
                      <div class="repo-row">
                        <input
                          type="checkbox"
                          data-toggle-repo="${esc(r.repo_path)}"
                          ${checked ? 'checked' : ''}
                          ${isLearning ? 'disabled' : ''}
                        />
                        <div class="repo-row-main">
                          <div class="repo-row-title">
                            <span>${esc(r.name)}</span>
                            <span class="repo-badge ${isWork ? 'repo-badge-work' : 'repo-badge-personal'}">${isWork ? '🏢 工作仓' : '🧪 个人项目'}</span>
                            ${isLearned ? '<span class="repo-badge repo-badge-learned">✓ 已学习</span>' : ''}
                            ${isLearning ? '<span class="repo-badge repo-badge-work">⏳ 学习中…</span>' : ''}
                          </div>
                          <div class="repo-row-sub" title="${esc(r.repo_path)}">
                            分支 ${esc(r.branch)} · 可读 ${r.included_files} 份源码/文档（跳过 ${r.excluded_files} 依赖目录）${r.remote_url ? ` · ${esc(r.remote_url)}` : ''}
                          </div>
                        </div>
                        <div style="display:flex;gap:6px;flex-shrink:0;">
                          ${
                            isLearned && r.source_id
                              ? `<button type="button" class="btn btn-ghost btn-xs" data-open-knowledge="${esc(r.source_id)}">查看知识页</button>`
                              : ''
                          }
                          ${
                            !isLearned && !isLearning
                              ? `<button type="button" class="btn btn-ghost btn-xs" data-ignore-repo="${esc(r.repo_path)}" data-ignore-repo-name="${esc(r.name)}">隐藏</button>`
                              : ''
                          }
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
      }
    </section>
  `;
}

// ── VIEW 3: 🧠 记忆与资料 ──
function renderMemoryView() {
  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">记忆与资料（GBrain 工作外脑）</h1>
        <p class="page-sub">代码仓先勾选同意再深度学习；实时工作对话、排障结论与飞书会议纪要自动沉淀为「当前共识 + 时间线」，工作与个人严格隔离</p>
      </div>
    </div>

    ${renderRepoOptInSection()}

    <form id="quick-memory-form" class="quick-add-bar">
      <input
        id="quick-memory-input"
        type="text"
        placeholder="粘贴飞书文档/Wiki、Codebase 链接、本地路径，或写一句话让我记住…"
      />
      <button type="submit" class="btn btn-primary btn-sm" id="btn-quick-memory">🧠 记住</button>
    </form>

    <div class="memory-toolbar">
      <div class="tab-strip">
        <button type="button" class="tab-btn ${state.memoryTab === 'all' ? 'active' : ''}" data-memory-tab="all">全部资料</button>
        <button type="button" class="tab-btn ${state.memoryTab === 'project' ? 'active' : ''}" data-memory-tab="project">已学代码仓</button>
        <button type="button" class="tab-btn ${state.memoryTab === 'doc' ? 'active' : ''}" data-memory-tab="doc">文档、对话与纪要</button>
        <button type="button" class="tab-btn ${state.memoryTab === 'me' ? 'active' : ''}" data-memory-tab="me">关于我 (${state.profileTraits.length})</button>
      </div>
      ${
        state.memoryTab !== 'me'
          ? `<input id="memory-search-input" class="search-pill" type="search" value="${esc(state.memorySearch)}" placeholder="全文检索（FTS5 + 图谱）…" />`
          : ''
      }
    </div>

    <div id="memory-cards-slot">${state.memoryTab === 'me' ? renderAboutMeSection() : renderKnowledgeCardsSection()}</div>
  `;
}

function renderKnowledgeCardsSection() {
  const q = state.memorySearch.trim().toLowerCase();
  const list = (state.knowledgeSources || []).filter((s) => {
    const cat =
      s.category ||
      (s.source_kind === 'local_code' || s.source_kind === 'codebase_repo_or_mr' || s.source_kind === 'github'
        ? 'project'
        : 'doc');
    if (state.memoryTab === 'project' && cat !== 'project') return false;
    if (state.memoryTab === 'doc' && cat !== 'doc') return false;
    if (q && !`${s.title} ${s.summary} ${(s.tags || []).join(' ')}`.toLowerCase().includes(q)) return false;
    return true;
  });

  if (list.length === 0) {
    return `
      <div class="calm-empty">
        <div class="calm-empty-icon">🌱</div>
        <div class="calm-empty-title">还没有沉淀这方面的资料</div>
        <div class="calm-empty-sub">在上方粘贴一篇飞书文档、代码目录或一句话，分身会立刻整理成可精准回溯原文的长期记忆。</div>
      </div>
    `;
  }

  return `
    <div class="memory-grid">
      ${list
        .map((src) => {
          const cites = Number(src.citation_count || 0);
          return `
            <article class="memory-card" data-open-knowledge="${esc(src.id)}">
              <div class="memory-card-head">
                <div class="memory-card-title">${esc(src.title)}</div>
                <span style="font-size:11.5px;color:var(--ink-3);flex-shrink:0;">${esc(relTime(src.updated_at))}</span>
              </div>
              <div class="memory-card-summary">${esc(src.summary)}</div>
              <div class="memory-card-foot">
                <span class="memory-origin-tag">${memoryOriginLabel(src.origin_mode)}</span>
                <span>${cites > 0 ? `已引用 ${cites} 次` : `${src.node_count || 0} 个要点`}</span>
              </div>
            </article>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderAboutMeSection() {
  const sections = [
    { key: 'style', title: '💬 我的沟通风格' },
    { key: 'coding', title: '⌨️ 我的研发与代码习惯' },
    { key: 'identity', title: '🧭 个人角色与工作节奏' },
    { key: 'contacts', title: '👥 重点联系人与群' },
  ];

  return `
    <form id="add-trait-form" class="quick-add-bar">
      <select id="add-trait-section" style="border:none;background:transparent;font-size:12.5px;color:var(--ink-2);outline:none;">
        <option value="style">沟通风格</option>
        <option value="coding">研发习惯</option>
        <option value="identity">工作节奏</option>
        <option value="contacts">重点联系人</option>
      </select>
      <input id="add-trait-input" type="text" placeholder="补充一条希望分身记住的个人偏好，例如：给研发同学回复直接贴代码行号和结论…" />
      <button type="submit" class="btn btn-secondary btn-sm">+ 补充</button>
    </form>

    ${sections
      .map((sec) => {
        const items = state.profileTraits.filter((t) => t.section === sec.key);
        if (items.length === 0) return '';
        return `
          <div class="trait-group">
            <h3 class="section-title">${sec.title}</h3>
            ${items
              .map(
                (t) => `
                  <div class="trait-row">
                    <span>${esc(t.text)}</span>
                    <button type="button" class="btn btn-ghost btn-xs" data-delete-trait="${esc(t.id)}">删除</button>
                  </div>
                `,
              )
              .join('')}
          </div>
        `;
      })
      .join('')}
  `;
}

// ── ON-DEMAND VIEW: ⌨️ 研发任务 (Codex Worktree) ──
function renderCodingView() {
  const sessions = getCodingSessions();
  const activeKey = state.codingSessionKey || sessions[0]?.session_key || null;
  const activeSess = activeKey ? state.sessions.get(activeKey) : null;
  const detail = activeKey ? state.sessionDetails.get(activeKey) : null;
  const msgs = detail?.messages || [];
  const lastDiffMsg = [...msgs].reverse().find((m) => m.rich_meta?.diff);

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">研发任务</h1>
        <p class="page-sub">在独立隔离工作区里排查、改代码、跑测试并准备 Draft PR，绝不污染当前分支</p>
      </div>
      <button type="button" class="btn btn-primary btn-sm" data-action="open-coding-modal">+ 新建隔离区任务</button>
    </div>

    ${
      sessions.length === 0
        ? `<div class="calm-empty">
            <div class="calm-empty-icon">⌨️</div>
            <div class="calm-empty-title">当前没有进行中的研发任务</div>
            <div class="calm-empty-sub">点击右上角「+ 新建隔离区任务」，或在任意待拍板/追踪事项里点击「⌨️ 改代码」一键拉起。</div>
          </div>`
        : `
          <div class="tab-strip">
            ${sessions
              .slice(0, 8)
              .map(
                (s) => `
                  <button type="button" class="tab-btn ${s.session_key === activeKey ? 'active' : ''}" data-select-coding="${esc(s.session_key)}">
                    ${esc(s.title.slice(0, 22))}
                  </button>
                `,
              )
              .join('')}
          </div>

          ${
            activeSess
              ? `<div class="card">
                  <div class="card-top">
                    <div>
                      <h3 class="card-title">${esc(activeSess.title)}</h3>
                      <div class="drawer-sub">${esc(activeSess.metadata?.worktree_path || activeSess.metadata?.cwd || activeSess.subtitle || '')} ${activeSess.metadata?.branch ? `· 分支 ${esc(activeSess.metadata.branch)}` : ''}</div>
                    </div>
                    <div style="display:flex;gap:6px;">
                      <button type="button" class="btn btn-secondary btn-xs" data-open-terminal="${esc(activeSess.metadata?.worktree_path || activeSess.metadata?.cwd || '.')}" data-codex-thread="${esc(activeSess.session_key.slice(6))}">在终端打开</button>
                      <button type="button" class="btn btn-primary btn-xs" data-draft-pr="${esc(activeSess.session_key)}">发起 Draft PR</button>
                    </div>
                  </div>

                  ${
                    lastDiffMsg?.rich_meta?.diff
                      ? `<pre class="diff-pre">${esc(lastDiffMsg.rich_meta.diff).replace(/^(\+.*)$/gm, '<span class="diff-add">$1</span>').replace(/^(-.*)$/gm, '<span class="diff-del">$1</span>')}</pre>`
                      : ''
                  }

                  <div class="bubble-list">
                    ${msgs
                      .slice(-12)
                      .map(
                        (m) => `
                          <div class="ctx-bubble ${m.role.endsWith('_user') || m.role === 'me' ? 'is-me' : ''}">
                            <div class="ctx-bubble-meta">
                              <span>${esc(m.sender_name || (m.role.endsWith('_user') ? '我' : '研发分身'))}</span>
                              <span>${esc(clockTime(m.created_at))}</span>
                            </div>
                            <div>${renderSimpleMarkdown(m.content)}</div>
                          </div>
                        `,
                      )
                      .join('')}
                  </div>

                  <form id="coding-reply-form" class="drawer-chat-form" data-session-key="${esc(activeSess.session_key)}">
                    <textarea id="coding-reply-input" class="drawer-chat-input" rows="2" placeholder="继续交代修改要求、补充单测或检查边界…"></textarea>
                    <button type="submit" class="btn btn-primary btn-sm">发送</button>
                  </form>
                </div>`
              : ''
          }
        `
    }
  `;
}

// ── ON-DEMAND VIEW: 🎙️ 会议参谋 ──
function renderVoiceAndMinutesSection() {
  const vs = state.voiceStatus;
  const records = state.feishuMinutes || [];
  const engineLabel =
    vs?.activeEngine === 'volcengine_seed_asr'
      ? '☁️ 官方火山豆包 Seed-ASR 2.0'
      : vs?.activeEngine === 'sherpa_onnx'
        ? '⚡ 本地免费 Sherpa-ONNX 中英流式'
        : '🎙️ 原生双轨录音 + 会后飞书官方妙记';

  return `
    <section class="section-block">
      <div class="section-head">
        <h2 class="section-title">🎧 语音采集与官方飞书会议纪要</h2>
        <button type="button" class="btn btn-primary btn-xs" data-action="sync-feishu-minutes" ${state.syncingMinutes ? 'disabled' : ''}>
          ${state.syncingMinutes ? '⏳ 同步中…' : '🔄 同步飞书官方会议纪要'}
        </button>
      </div>
      <div class="v5-info-card">
        <div class="v5-info-row">
          <div>
            <strong>${vs?.nativeCaptureAvailable ? '🟢 macOS 原生双轨音频采集已就绪' : '🟡 等待编译 SpyMac 原生音频模块'}</strong>
            <div style="font-size:12px;color:var(--ink-3);margin-top:2px;">
              Core Audio Process Tap（系统音无紫点）+ AVAudioEngine（麦克风） · 当前引擎：${esc(engineLabel)}
            </div>
            ${vs?.hint ? `<div style="font-size:11.5px;color:var(--ink-2);margin-top:4px;">${esc(vs.hint)}</div>` : ''}
          </div>
        </div>
        <details class="advanced-details" style="margin-top:4px;">
          <summary>可选配置：接入官方火山引擎豆包 Seed-ASR 2.0 实时流式识别</summary>
          <form id="voice-config-form" style="margin-top:10px;display:flex;flex-direction:column;gap:8px;">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              <input id="voice-volc-appid" type="text" placeholder="火山引擎 App ID（官方控制台获取）" style="padding:7px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--ink-1);font-size:12.5px;" />
              <input id="voice-volc-token" type="password" placeholder="火山引擎 Access Token" style="padding:7px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--ink-1);font-size:12.5px;" />
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <label style="font-size:12px;color:var(--ink-2);display:flex;align-items:center;gap:6px;">
                <input id="voice-auto-minutes" type="checkbox" ${vs?.autoUploadToFeishuMinutes !== false ? 'checked' : ''} />
                本地会议结束后自动上传录音生成飞书官方妙记（含多人说话人分离与待办）
              </label>
              <button type="submit" class="btn btn-secondary btn-xs">保存语音配置</button>
            </div>
          </form>
        </details>
      </div>
    </section>

    <section class="section-block">
      <div class="section-head">
        <h2 class="section-title">📝 已同步的飞书官方会议纪要 (${records.length})</h2>
      </div>
      ${
        records.length === 0
          ? `<div class="calm-empty" style="padding:18px;">
              <div class="calm-empty-sub">点击右上角「同步飞书官方会议纪要」，立即拉取最近 48 小时飞书会议的官方逐字稿（带同事姓名）、AI 总结与待办并沉淀进 GBrain 记忆。</div>
            </div>`
          : `<div style="display:flex;flex-direction:column;gap:10px;">
              ${records
                .map(
                  (r) => `
                    <article class="minutes-card">
                      <div class="v5-info-row">
                        <strong>${esc(r.title)}</strong>
                        <span style="font-size:11.5px;color:var(--ink-3);">${esc(relTime(r.synced_at))} · ${r.source === 'feishu_vc' ? '飞书视频会议' : '飞书妙记转写'}</span>
                      </div>
                      <div style="font-size:12.5px;color:var(--ink-2);line-height:1.5;">${esc(r.summary)}</div>
                      ${
                        Array.isArray(r.action_items) && r.action_items.length > 0
                          ? `<ul class="minutes-todos">${r.action_items
                              .slice(0, 4)
                              .map((a) => `<li>${esc(a.task)}${a.owner ? `（${esc(a.owner)}）` : ''}</li>`)
                              .join('')}</ul>`
                          : ''
                      }
                      <div style="display:flex;gap:8px;margin-top:4px;">
                        ${r.url ? `<button type="button" class="btn btn-ghost btn-xs" data-open-url="${esc(r.url)}">🔗 打开飞书妙记原文</button>` : ''}
                        ${r.knowledge_source_id ? `<button type="button" class="btn btn-ghost btn-xs" data-open-knowledge="${esc(r.knowledge_source_id)}">🧠 查看已沉淀知识页</button>` : ''}
                      </div>
                    </article>
                  `,
                )
                .join('')}
            </div>`
      }
    </section>
  `;
}

function renderMeetingView() {
  const meetings = getMeetingSessions();
  const activeKey = state.meetingSessionKey || (state.activeMeetingId ? `meeting:${state.activeMeetingId}` : meetings[0]?.session_key) || null;
  const sess = activeKey ? state.sessions.get(activeKey) : null;
  const meetingId = activeKey?.startsWith('meeting:') ? activeKey.slice(8) : null;
  const isLive = Boolean(meetingId && (state.activeMeetingId === meetingId || sess?.subkind === 'live'));
  const whispers = meetingId ? state.meetingWhispers.get(meetingId) || [] : [];
  const transcripts = meetingId ? state.meetingTranscripts.get(meetingId) || [] : [];

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">${sess ? esc(sess.title) : '会议与纪要'}</h1>
        <p class="page-sub">${isLive ? '正在原生双轨听会 · 关键提示同步浮现在隐形 HUD，会后自动闭环飞书官方纪要' : '原生 macOS 双轨录音 + 会后飞书官方会议纪要自动沉淀'}</p>
      </div>
      <div style="display:flex;gap:8px;">
        ${
          isLive
            ? `<button type="button" class="btn btn-secondary btn-sm" data-meeting-ctrl="${state.meetingPaused ? 'resume' : 'pause'}" data-meeting-id="${esc(meetingId)}">${state.meetingPaused ? '▶ 恢复听会' : '⏸ 暂停'}</button>
               <button type="button" class="btn btn-danger-ghost btn-sm" data-meeting-ctrl="end_now" data-meeting-id="${esc(meetingId)}">⏹ 结束并生成飞书纪要</button>`
            : `<button type="button" class="btn btn-primary btn-sm" data-action="start-manual-meeting">🎙️ 开始会议录音</button>`
        }
        ${
          sess
            ? `<button type="button" class="btn btn-ghost btn-sm" data-action="toggle-teleprompter">${state.teleprompter ? '退出大字提词' : '📺 大字提词'}</button>`
            : ''
        }
      </div>
    </div>

    ${renderVoiceAndMinutesSection()}

    ${
      !sess
        ? ''
        : `
          <form id="meeting-ask-form" class="quick-add-bar" data-meeting-id="${esc(meetingId)}">
            <input id="meeting-ask-input" type="text" placeholder="会中悄悄问分身一个问题（仅你可见，例如：刚才那个接口超时阈值是多少？）…" />
            <button type="submit" class="btn btn-primary btn-sm">悄悄问</button>
          </form>

          <section class="section-block">
            <h2 class="section-title">✨ 实时参谋提示 (${whispers.length})</h2>
            ${
              whispers.length === 0
                ? `<div class="calm-empty" style="padding:18px;"><div class="calm-empty-sub">正在安静听会，发现数据冲突、逻辑缺口或点名到你时会立刻提示。</div></div>`
                : whispers
                    .map(
                      (w) => `
                        <div class="card">
                          <div class="card-top">
                            <strong>${esc(w.icon || '💡')} ${esc(w.kind || '提示')}</strong>
                            <span class="card-time">${esc(clockTime(w.created_at || w.at))}</span>
                          </div>
                          <div class="whisper-text">${esc(w.text || w.content || '')}</div>
                        </div>
                      `,
                    )
                    .join('')
            }
          </section>

          ${
            transcripts.length > 0
              ? `<section class="section-block">
                  <h2 class="section-title">📝 实时转写 (${transcripts.length})</h2>
                  <div class="card">
                    ${transcripts
                      .slice(-20)
                      .map((t) => `<div style="font-size:13px;color:var(--ink-2);"><strong>${esc(t.speaker || '参会人')}：</strong>${esc(t.text || '')}</div>`)
                      .join('')}
                  </div>
                </section>`
              : ''
          }
        `
    }
  `;
}

// ── VIEW: ⚙️ 设置与审计 (Diagnostic Logs + Isolation + Autonomy + Sensors + Undo Ledger) ──
function renderEngineLogsSection() {
  const lg = state.engineLogs || {};
  const entries = Array.isArray(lg.entries) ? lg.entries : [];
  const level = lg.level || 'all';
  const scope = lg.scope || '';
  const fmtMeta = (meta) => {
    if (!meta || typeof meta !== 'object') return '';
    return Object.entries(meta)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
  };

  return `
    <section class="section-block" id="diag-logs-section">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
        <h2 class="section-title" style="margin:0;">📋 实时诊断日志（排查问题）</h2>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <button type="button" class="wb-quick-chip ${level === 'all' && !scope ? 'is-active' : ''}" data-logs-filter="all">全部</button>
          <button type="button" class="wb-quick-chip ${level === 'warn' ? 'is-active' : ''}" data-logs-filter="warn">⚠️ 警告与错误</button>
          <button type="button" class="wb-quick-chip ${scope === 'autopilot' ? 'is-active' : ''}" data-logs-scope="autopilot">⚡ Autopilot</button>
          <button type="button" class="wb-quick-chip ${scope === 'http' ? 'is-active' : ''}" data-logs-scope="http">🌐 HTTP</button>
          <button type="button" class="wb-quick-chip ${scope === 'vision' ? 'is-active' : ''}" data-logs-scope="vision">👁️ 读图</button>
          <button type="button" class="btn btn-secondary btn-xs" data-logs-refresh="1" ${lg.loading ? 'disabled' : ''}>${lg.loading ? '刷新中…' : '↻ 刷新'}</button>
          <button type="button" class="btn btn-ghost btn-xs" data-logs-copy="1">📋 复制日志</button>
        </div>
      </div>
      <div class="v5-info-card">
        <div style="font-size:12px;color:var(--ink-3);display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <span>持久化日志文件：<code>${esc(lg.log_file || '~/.supamec/logs/engine.log')}</code>（自动轮转，含崩溃堆栈 <code>crash.log</code>）</span>
          <span>共 ${entries.length} 条</span>
        </div>
        ${
          lg.crash_tail
            ? `<div class="diag-log-crash"><strong>💥 检测到近期崩溃记录（crash.log）：</strong><pre>${esc(lg.crash_tail)}</pre></div>`
            : ''
        }
        ${
          lg.error
            ? `<div class="diag-log-crash">⚠️ 拉取日志失败：${esc(lg.error)}</div>`
            : ''
        }
        <div class="diag-log-box">
          ${
            entries.length === 0
              ? `<div style="color:var(--ink-3);padding:10px;">${lg.loading ? '正在读取引擎日志…' : '暂无符合筛选条件的日志（引擎启动与每次调用后会自动写入）。'}</div>`
              : [...entries]
                  .reverse()
                  .map((e) => {
                    const lvl = String(e.level || 'info').toLowerCase();
                    const tShort = String(e.ts || '').slice(11, 23) || '';
                    const metaStr = fmtMeta(e.meta);
                    return `<div class="diag-log-line is-${esc(lvl)}"><span class="diag-ts">${esc(tShort)}</span> <span class="diag-lvl">[${esc(lvl.toUpperCase())}]</span> <span class="diag-scope">[${esc(e.scope || 'engine')}]</span> <span class="diag-msg">${esc(e.msg || '')}</span>${metaStr ? ` <span class="diag-meta">${esc(metaStr)}</span>` : ''}</div>`;
                  })
                  .join('')
          }
        </div>
      </div>
    </section>
  `;
}

function renderProvidersSection() {
  const ps = state.providersState || {};
  const list = Array.isArray(ps.providers) ? ps.providers : [];
  const probe = ps.probeResult;

  return `
    <section class="section-block" id="providers-section">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
        <h2 class="section-title" style="margin:0;">🔌 模型 Provider 与 SupaMec Gateway Codex</h2>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-xs" data-provider-refresh="1" ${ps.loading ? 'disabled' : ''}>${ps.loading ? '探测中…' : '↻ 刷新模型目录'}</button>
          <button type="button" class="btn btn-ghost btn-xs" data-provider-toggle-custom="1">${ps.showCustomForm ? '收起表单' : '+ 添加自定义 Responses 网关'}</button>
        </div>
      </div>

      ${
        ps.error
          ? `<div class="diag-log-crash" style="margin-bottom:8px;">⚠️ 获取 Provider 状态失败：${esc(ps.error)}</div>`
          : ''
      }

      ${
        probe
          ? `<div class="provider-probe-banner ${probe.ok ? 'is-ok' : 'is-err'}" style="margin-bottom:10px;">
              <div>
                <strong>${probe.ok ? '✅ 实测联通成功' : '❌ 实测失败'}</strong>
                <span> · ${esc(probe.providerId)} / <code>${esc(probe.model)}</code> · ${Number(probe.latencyMs || 0)}ms</span>
                ${probe.upstreamModel ? `<span> · 上游实际模型 <code>${esc(probe.upstreamModel)}</code></span>` : ''}
              </div>
              <div style="font-size:12px;margin-top:4px;opacity:.92;">
                ${esc(probe.ok ? probe.responsePreview || 'OK' : probe.error || '未知错误')}
              </div>
              ${
                !probe.ok && probe.suggestedModel
                  ? `<div style="margin-top:6px;">
                      <button type="button" class="btn btn-primary btn-xs" data-provider-select="${esc(probe.providerId)}" data-provider-force-model="${esc(probe.suggestedModel)}">⚡ 一键切到推荐方舟模型 ${esc(probe.suggestedModel)}</button>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }

      ${
        ps.showCustomForm
          ? `<div class="v5-info-card" style="margin-bottom:10px;">
              <div style="font-weight:600;font-size:13px;margin-bottom:6px;">添加自定义 OpenAI Responses 兼容网关（零代码接入）</div>
              <div class="provider-custom-grid">
                <input id="custom-prov-id" class="wb-input" placeholder="唯一 ID，如 my-gateway" />
                <input id="custom-prov-name" class="wb-input" placeholder="展示名称，如 内部方舟网关" />
                <input id="custom-prov-url" class="wb-input" placeholder="Responses Base URL，如 http://127.0.0.1:8788/v1" />
                <input id="custom-prov-envkey" class="wb-input" placeholder="密钥环境变量名（可选），如 MY_GW_API_KEY" />
                <input id="custom-prov-models" class="wb-input" style="grid-column:1 / -1;" placeholder="模型列表（逗号分隔），如 gpt-6-astra, deepseek-v4" />
              </div>
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
                <button type="button" class="btn btn-primary btn-xs" data-provider-save-custom="1">💾 保存并注册 Provider</button>
              </div>
            </div>`
          : ''
      }

      <div class="provider-grid">
        ${
          list.length === 0
            ? `<div class="v5-info-card" style="color:var(--ink-3);font-size:12.5px;">${ps.loading ? '正在探测本地 SupaMec Gateway 与 Codex Provider…' : '点击上方「刷新模型目录」加载可用 Provider。'}</div>`
            : list
                .map((p) => {
                  const isActive = p.id === ps.activeProviderId || p.active;
                  const models = Array.isArray(p.models) ? p.models : [];
                  const selectedModel =
                    ps.draftModels?.[p.id] ||
                    (isActive && ps.activeModel ? ps.activeModel : '') ||
                    p.defaultModel ||
                    models[0]?.id ||
                    '';
                  const statusTone =
                    p.health?.status === 'healthy'
                      ? '🟢 在线'
                      : p.health?.status === 'degraded'
                        ? '🟡 降级'
                        : '🔴 不可用';
                  const latencyLabel = typeof p.health?.latencyMs === 'number' ? ` · ${p.health.latencyMs}ms` : '';
                  const routingBadge = p.health?.routing?.ppeEnv
                    ? `<span class="wb-ppe-badge">PPE: ${esc(p.health.routing.ppeEnv)}</span>`
                    : '';
                  return `
                    <div class="provider-card ${isActive ? 'is-active' : ''}">
                      <div class="provider-card-head">
                        <div>
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                            <strong>${esc(p.name)}</strong>
                            ${isActive ? `<span class="wb-pill wb-pill-investigated">✓ 当前使用中</span>` : ''}
                            <span class="wb-pill">${statusTone}${latencyLabel}</span>
                            ${routingBadge}
                          </div>
                          <div style="font-size:11.5px;color:var(--ink-3);margin-top:3px;">
                            ${esc(p.health?.detail || '')}
                          </div>
                        </div>
                        ${
                          p.kind === 'custom-responses'
                            ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-provider-delete-custom="${esc(p.id)}">删除</button>`
                            : ''
                        }
                      </div>

                      <div class="provider-card-controls">
                        <select class="wb-stage-select provider-model-select" data-provider-model-select="${esc(p.id)}" aria-label="选择 ${esc(p.name)} 模型">
                          ${
                            models.length > 0
                              ? models
                                  .map((m) => {
                                    const ctxK = m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k` : '';
                                    const noteStr = m.note ? ` (${m.note})` : '';
                                    return `<option value="${esc(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>${esc(m.displayName || m.id)}${ctxK}${esc(noteStr)}</option>`;
                                  })
                                  .join('')
                              : `<option value="${esc(selectedModel)}">${esc(selectedModel || '默认模型')}</option>`
                          }
                        </select>
                        <button type="button" class="btn btn-secondary btn-xs" data-provider-probe="${esc(p.id)}" ${ps.probing ? 'disabled' : ''}>
                          ${ps.probing ? '探活中…' : '⚡ 探活实测'}
                        </button>
                        <button type="button" class="btn btn-primary btn-xs" data-provider-select="${esc(p.id)}" ${ps.switching ? 'disabled' : ''}>
                          ${isActive ? '🔄 应用模型' : '✅ 切换使用'}
                        </button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    </section>
  `;
}

function renderSettingsView() {
  const preset = state.autonomy.preset || (state.autonomy.paused ? 'ask_all' : 'balanced');
  const rules = state.autonomy.rules || [];
  const ledger = state.ledger || [];

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">设置与审计</h1>
        <p class="page-sub">管理模型 Provider / SupaMec Gateway Codex、默契边界与实时诊断日志</p>
      </div>
    </div>

    ${renderProvidersSection()}

    ${renderEngineLogsSection()}

    <!-- 0. 🛡️ Codex 会话隔离与历史污染清理 -->
    <section class="section-block">
      <h2 class="section-title">🛡️ Codex 会话隔离与历史污染清理</h2>
      <div class="v5-info-card">
        <div class="v5-info-row">
          <div>
            <strong>🟢 已开启独立 CODEX_HOME 隔离（绝不污染你的 Codex App 侧边栏）</strong>
            <div style="font-size:12px;color:var(--ink-3);margin-top:2px;">
              后台推理隔离目录：<code>${esc(state.isolatedCodexHomeDir || '~/.supamec/codex-home')}</code> · 默认 <code>--ephemeral</code>
            </div>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn btn-secondary btn-xs" data-action="codex-cleanup-scan">🔍 扫描历史污染</button>
            <button type="button" class="btn btn-danger-ghost btn-xs" data-action="codex-cleanup-run">🧹 一键清理污染会话</button>
          </div>
        </div>
        ${
          state.codexCleanupReport
            ? `<div style="font-size:12px;color:var(--ink-2);padding-top:6px;border-top:1px solid var(--border);">
                ${
                  state.codexCleanupReport.dryRun
                    ? `扫描结果：发现 <strong>${state.codexCleanupReport.matchedFiles}</strong> 个由旧版 supamec 写入 ~/.codex/sessions 的污染文件（约 ${Math.round((state.codexCleanupReport.freedBytes || 0) / 1024)} KB），你的正常个人研发会话不会被触碰。`
                    : `清理完成：已安全移除 <strong>${state.codexCleanupReport.deletedFiles}</strong> 个污染会话文件（释放 ${Math.round((state.codexCleanupReport.freedBytes || 0) / 1024)} KB）与 ${state.codexCleanupReport.deletedDbSessions} 条镜像记录。`
                }
              </div>`
            : ''
        }
      </div>
    </section>

    <!-- 1. 三档默契度 -->
    <section class="section-block">
      <h2 class="section-title">🧭 分身默契度（什么时候先问你）</h2>
      <div class="preset-grid">
        <button type="button" class="preset-card ${preset === 'ask_all' ? 'active' : ''}" data-set-preset="ask_all">
          <div class="preset-title">✋ 保守 · 全部先问我</div>
          <div class="preset-desc">暂停一切自动外发，所有消息草稿都推到工作台等你点一下再发。</div>
        </button>
        <button type="button" class="preset-card ${preset === 'balanced' ? 'active' : ''}" data-set-preset="balanced">
          <div class="preset-title">✨ 默契 · 默认推荐</div>
          <div class="preset-desc">查文档/代码有确凿依据的事实问答直接办完给回执，其余先问你。</div>
        </button>
        <button type="button" class="preset-card ${preset === 'proactive' ? 'active' : ''}" data-set-preset="proactive">
          <div class="preset-title">⚡ 放手 · 更多自动办</div>
          <div class="preset-desc">日常同事的常规事实与日程协调也可直接办完，并随时可撤回。</div>
        </button>
      </div>
      <div class="redline-strip">
        <strong>🛡️ 始终生效的安全底线：</strong>无论选择哪一档，涉及 4 类红线（「排期/DDL/人力承诺」「审批/线上变更/事故定性」「@所有人/外部租户/百人大群」「跨私聊隐私信息」）以及发给「老板/重点上级」的消息，分身都<strong>绝不擅自发出</strong>，一定先请你拍板。
      </div>
    </section>

    <!-- 2. 你教过我的习惯 -->
    <section class="section-block">
      <h2 class="section-title">📌 你教过我的习惯 (${rules.length})</h2>
      ${
        rules.length === 0
          ? `<div class="calm-empty" style="padding:18px;"><div class="calm-empty-sub">日常使用中点击任意卡片上的「下次先问我」或对分身说“以后张三问进度直接自己回”，学会的习惯会列在这里。</div></div>`
          : `<div class="list-surface">
              ${rules
                .map(
                  (r) => `
                    <div class="list-row" style="cursor:default;">
                      <div class="list-row-main">
                        <div class="list-row-title">${esc(r.description || r.scope_hint)}</div>
                        <div class="list-row-sub">${r.direction === 'auto_handle' ? '⚡ 可自动办完汇报' : '✋ 先问我再发'}</div>
                      </div>
                      <div class="list-row-right">
                        <button type="button" class="btn btn-ghost btn-xs" data-flip-rule="${esc(r.id)}" data-next-dir="${r.direction === 'auto_handle' ? 'ask_first' : 'auto_handle'}" data-scope="${esc(r.scope_hint || '')}">切换</button>
                        <button type="button" class="btn btn-danger-ghost btn-xs" data-delete-rule="${esc(r.id)}">删除</button>
                      </div>
                    </div>
                  `,
                )
                .join('')}
            </div>`
      }
    </section>

    <!-- 3. 已连接的感官 -->
    <section class="section-block">
      <div class="section-head">
        <h2 class="section-title">📡 已连接的感官</h2>
        <button type="button" class="btn btn-secondary btn-xs" data-action="sync-all-radar">↻ 立即同步</button>
      </div>
      <div class="list-surface">
        ${state.connectors
          .map(
            (c) => `
              <div class="list-row" style="cursor:default;">
                <span class="sensor-dot ${c.enabled ? (c.last_error ? 'warn' : 'ok') : ''}"></span>
                <div class="list-row-main">
                  <div class="list-row-title">${esc(c.name || c.kind)}</div>
                  <div class="list-row-sub">${!c.enabled ? '未开启' : c.last_error ? `⚠️ ${esc(c.last_error)}` : c.last_polled_at ? `上次同步：${relTime(c.last_polled_at)}` : c.kind === 'feishu_im' ? '实时在线监听中' : '已开启，等待首次同步'}</div>
                </div>
                <div class="list-row-right">
                  <button type="button" class="btn ${c.enabled ? 'btn-ghost' : 'btn-secondary'} btn-xs" data-toggle-connector="${esc(c.id)}" data-next-enabled="${String(!c.enabled)}">${c.enabled ? '暂停' : '开启'}</button>
                </div>
              </div>
            `,
          )
          .join('')}
      </div>
    </section>

    <!-- 4. 动作撤回账本 -->
    <section class="section-block">
      <h2 class="section-title">📜 近期外发动作与撤回账本 (${ledger.length})</h2>
      ${
        ledger.length === 0
          ? `<div class="calm-empty" style="padding:18px;"><div class="calm-empty-sub">分身替你发出的每一条外部消息与操作都会记录在这里，并支持一键撤回。</div></div>`
          : `<div class="list-surface">
              ${ledger
                .slice(0, 20)
                .map(
                  (l) => `
                    <div class="list-row" style="cursor:default;">
                      <div class="list-row-main">
                        <div class="list-row-title">${esc(l.display_title || l.thread_key || l.id)}</div>
                        <div class="list-row-sub">${esc(l.rule_summary || l.choice || l.via || '')} · ${esc(relTime(l.executed_at || l.decided_at))}</div>
                      </div>
                      <div class="list-row-right">
                        <span class="stage-pill ${l.outcome === 'undone' ? 'waiting' : 'done'}">${l.outcome === 'undone' ? '已撤回' : '已执行'}</span>
                        ${
                          l.can_undo && l.outcome !== 'undone'
                            ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-undo-ledger="${esc(l.id)}">↩ 撤回</button>`
                            : ''
                        }
                      </div>
                    </div>
                  `,
                )
                .join('')}
            </div>`
      }
    </section>

    <!-- 5. 高级：查看原始记忆与规则文本 -->
    <details class="advanced-details">
      <summary>高级：查看或手动编辑原始记忆与规则文本（.md）</summary>
      <div style="margin-top:12px;display:flex;flex-direction:column;gap:8px;">
        <div class="tab-strip">
          ${(state.memoryFiles || [])
            .map(
              (f) => `
                <button type="button" class="tab-btn ${f.name === state.selectedMemoryFile ? 'active' : ''}" data-select-md="${esc(f.name)}">${esc(f.name)}</button>
              `,
            )
            .join('')}
        </div>
        <textarea id="raw-md-textarea" class="md-editor-area" spellcheck="false">${esc(state.memoryDraft)}</textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-save-raw-md" ${state.memoryDirty ? '' : 'disabled'}>保存修改</button>
        </div>
      </div>
    </details>
  `;
}

// ============================================================================
// RENDER: FLOATING INLINE COMMAND RESULT & SMART PASTE
// ============================================================================

function renderInlineTurn() {
  const slot = $('#inline-turn-slot');
  if (!slot) return;
  const t = state.inlineTurn;
  if (!t) {
    slot.classList.add('hidden');
    slot.innerHTML = '';
    return;
  }
  slot.classList.remove('hidden');
  const cites = (t.entities || []).filter((e) => e.kind === 'knowledge_node' || e.url);
  slot.innerHTML = `
    <div class="card-top">
      <span style="font-size:12px;color:var(--ink-3);">你：${esc(t.prompt)}</span>
      <button type="button" class="icon-subtle-btn" data-action="close-inline-turn" title="收起">✕</button>
    </div>
    ${
      t.loading
        ? `<div style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--accent);">
            <span class="status-dot investigating"></span>
            <span>${esc(t.stepText || '分身正在查证记忆与上下文…')}</span>
          </div>`
        : `<div style="font-size:13.5px;line-height:1.6;">${renderSimpleMarkdown(t.reply || '')}</div>
           ${
             cites.length > 0
               ? `<div class="chips-row">
                   ${cites
                     .map((c) =>
                       c.kind === 'knowledge_node' && c.source_id
                         ? `<button type="button" class="cite-chip" data-open-knowledge="${esc(c.source_id)}" data-node-id="${esc(c.node_id || '')}">🧠 ${esc(c.label)}</button>`
                         : c.url
                           ? `<button type="button" class="cite-chip" data-open-url="${esc(c.url)}">↗ ${esc(c.label)}</button>`
                           : '',
                     )
                     .join('')}
                 </div>`
               : ''
           }`
    }
  `;
}

function renderSmartPaste() {
  const slot = $('#smart-paste-slot');
  if (!slot) return;
  if (!state.smartPaste) {
    slot.classList.add('hidden');
    slot.innerHTML = '';
    return;
  }
  slot.classList.remove('hidden');
  slot.innerHTML = `
    <span>已识别为 <strong>${esc(state.smartPaste.label)}</strong>，要直接沉淀进你的长期记忆吗？</span>
    <div style="display:flex;gap:6px;">
      <button type="button" class="btn btn-primary btn-xs" data-action="smart-paste-ingest">🧠 存入记忆</button>
      <button type="button" class="btn btn-ghost btn-xs" data-action="smart-paste-dismiss">取消</button>
    </div>
  `;
}

// ============================================================================
// RENDER: UNIFIED SLIDE-OVER FOCUS DRAWER
// ============================================================================

function openDrawer(mode, payload) {
  state.drawerOpen = true;
  state.drawerMode = mode;
  state.drawerPayload = payload;
  $('#app')?.setAttribute('data-drawer-open', 'true');
  renderDrawer();
}

function closeDrawer() {
  state.drawerOpen = false;
  state.drawerMode = null;
  state.drawerPayload = null;
  $('#app')?.setAttribute('data-drawer-open', 'false');
}

function renderDrawer() {
  const head = $('#drawer-header');
  const body = $('#drawer-body');
  const foot = $('#drawer-footer');
  if (!head || !body || !foot) return;

  if (!state.drawerOpen || !state.drawerMode) return;

  if (state.drawerMode === 'matter') {
    const m = state.matters.get(state.drawerPayload?.matterId);
    if (!m) {
      closeDrawer();
      return;
    }
    const chatId = m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : null;
    const feishuCtx = chatId ? state.feishuCtxCache.get(chatId) : null;
    const traces = m.turn_id ? state.tracesByTurn.get(m.turn_id) || [] : [];
    const sessKey = m.origin_session_key || 'chief';
    const detail = state.sessionDetails.get(sessKey);
    const msgs = (detail?.messages || []).slice(-10);
    const sessMeta = detail?.session?.metadata || state.sessions.get(sessKey)?.metadata || {};
    const hasContinuousThread = Boolean(sessMeta.thread_id);
    const threadTurns = Math.max(1, Number(sessMeta.thread_turns || 1));

    head.innerHTML = `
      <div style="min-width:0;">
        <h3 class="drawer-title">${esc(m.title)}</h3>
        <div class="drawer-sub">
          ${esc(m.origin_title || '')} · ${esc(relTime(m.updated_at))}
          ${hasContinuousThread ? ` · <span style="color:var(--accent);font-weight:600;">🧵 同会话连续上下文（第 ${threadTurns} 轮）</span>` : ''}
        </div>
      </div>
      <button type="button" class="icon-subtle-btn" data-action="close-drawer" title="关闭 (Esc)">✕</button>
    `;

    const evidenceChips = m.evidence || [];
    const followUpSteps = Array.isArray(m.follow_up_plan)
      ? m.follow_up_plan.filter((s) => s.kind !== 'reply')
      : [];
    const selectedSteps = getSelectedPlanStepIds(m);
    const isApproving = state.approvingMatters.has(m.id);

    body.innerHTML = `
      <div class="drawer-section">
        <div class="drawer-section-label">分身判断与依据</div>
        <div style="font-size:13.5px;line-height:1.6;">${esc(m.judgment || '已结合上下文完成核查')}</div>
        ${
          Array.isArray(m.redline_reasons) && m.redline_reasons.length > 0
            ? `<div class="redline-note">⚠️ ${esc(m.redline_reasons.join('；'))}</div>`
            : ''
        }
        ${
          evidenceChips.length > 0
            ? `<div class="chips-row" style="margin-top:6px;">
                ${evidenceChips.map((ev, idx) => renderEvidenceChip(m, ev, idx)).join('')}
              </div>`
            : ''
        }
      </div>

      ${
        followUpSteps.length > 0
          ? `<div class="drawer-section">
              <div class="drawer-section-label">你同意后，分身将执行的后续计划</div>
              <div class="plan-box">
                ${followUpSteps
                  .map((step, i) => {
                    const checked = selectedSteps.has(step.id);
                    const doneBadge =
                      step.status === 'executed'
                        ? ' · ✅ 已执行'
                        : step.status === 'failed'
                          ? ' · ⚠️ 失败'
                          : step.status === 'skipped'
                            ? ' · ⏭️ 已跳过'
                            : '';
                    return `
                      <label class="plan-step-row" data-no-card-open="1">
                        <input
                          type="checkbox"
                          data-toggle-plan-step="${esc(m.id)}"
                          data-step-id="${esc(step.id)}"
                          ${checked ? 'checked' : ''}
                          ${m.status === 'sent' ? 'disabled' : ''}
                        />
                        <div class="plan-step-main">
                          <div class="plan-step-label">${i + 1}. ${planStepIcon(step.kind)} ${esc(step.label)}${doneBadge}</div>
                          ${step.result_note ? `<div class="plan-step-detail">${esc(step.result_note)}</div>` : step.detail ? `<div class="plan-step-detail">${esc(step.detail)}</div>` : ''}
                        </div>
                      </label>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        m.draft_text
          ? `<div class="drawer-section">
              <div class="drawer-section-label">拟发内容</div>
              <textarea id="drawer-matter-draft" class="draft-textarea">${esc(m.draft_text)}</textarea>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${
                  ['pending_approval', 'delayed_countdown', 'intercepted'].includes(m.status)
                    ? `<button type="button" class="btn btn-primary btn-sm" data-drawer-approve="${esc(m.id)}" ${isApproving ? 'disabled' : ''}>${isApproving ? '⏳ 执行中…' : followUpSteps.length > 0 ? '✅ 同意并执行计划' : '✅ 确认发出'}</button>
                       <button type="button" class="btn btn-secondary btn-sm" data-quick-rethink="${esc(m.id)}">🤖 重新查证重写</button>
                       <button type="button" class="btn btn-ghost btn-sm" data-matter-dismiss="${esc(m.id)}">忽略</button>`
                    : m.status === 'sent' && m.can_undo && m.ledger_id
                      ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-undo-ledger="${esc(m.ledger_id)}">↩ 撤回消息</button>
                         <button type="button" class="btn btn-secondary btn-sm" data-open-correction="${esc(m.id)}">✏️ 补一句更正</button>`
                      : ''
                }
              </div>
            </div>`
          : ''
      }

      ${
        chatId
          ? `<div class="drawer-section">
              <div class="drawer-section-label">飞书原现场（最近对话）</div>
              ${
                !feishuCtx
                  ? `<div style="font-size:12.5px;color:var(--ink-3);">正在拉取原现场上下文…</div>`
                  : `<div class="bubble-list">
                      ${(feishuCtx.messages || [])
                        .slice(-6)
                        .map(
                          (fm) => `
                            <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                              <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                              <div>${esc(fm.content)}</div>
                            </div>
                          `,
                        )
                        .join('')}
                    </div>`
              }
            </div>`
          : ''
      }

      ${
        traces.length > 0
          ? `<details class="advanced-details" style="padding:8px 12px;">
              <summary style="font-size:12px;">查看分身查证过程 (${traces.length} 步)</summary>
              <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--ink-2);">
                ${traces.map((tr) => `<div>• ${esc(tr.title || tr.kind)}${tr.content ? `：${esc(tr.content.slice(0, 120))}` : ''}</div>`).join('')}
              </div>
            </details>`
          : ''
      }

      ${
        msgs.length > 0
          ? `<div class="drawer-section">
              <div class="drawer-section-label">围绕此事的对话</div>
              <div class="bubble-list">
                ${msgs
                  .map(
                    (msg) => `
                      <div class="ctx-bubble ${msg.role.endsWith('_user') || msg.role === 'me' ? 'is-me' : ''}">
                        <div class="ctx-bubble-meta"><span>${esc(msg.sender_name || msg.role)}</span><span>${esc(clockTime(msg.created_at))}</span></div>
                        <div>${renderSimpleMarkdown(msg.content)}</div>
                      </div>
                    `,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }
    `;

    foot.classList.remove('hidden');
    foot.innerHTML = `
      <form id="drawer-chat-form" class="drawer-chat-form" data-session-key="${esc(sessKey)}" data-context-hint="关于「${esc(m.title)}」：">
        <textarea id="drawer-chat-input" class="drawer-chat-input" rows="2" placeholder="让分身改口吻、再查某个细节或补充背景…"></textarea>
        <button type="submit" class="btn btn-primary btn-sm">发送</button>
      </form>
    `;
    return;
  }

  if (state.drawerMode === 'tracking') {
    const item = getUnifiedTrackingItems().find((x) => x.id === state.drawerPayload?.id);
    if (!item) {
      closeDrawer();
      return;
    }
    const feishuCtx = item.chatId ? state.feishuCtxCache.get(item.chatId) : null;
    const sessKey = item.chatId ? `lark:${item.chatId}` : (item.routeSessionKey || 'chief');
    const detail = state.sessionDetails.get(sessKey);
    const msgs = (detail?.messages || []).slice(-8);

    head.innerHTML = `
      <div style="min-width:0;">
        <h3 class="drawer-title">${esc(item.title)}</h3>
        <div class="drawer-sub">${stageLabel(item.stage)} · ${esc(sourceBadgeLabel(item.sourceKind))} · ${esc(item.waitText)}</div>
      </div>
      <button type="button" class="icon-subtle-btn" data-action="close-drawer">✕</button>
    `;

    body.innerHTML = `
      <div class="drawer-section">
        <div class="drawer-section-label">当前状态与进展</div>
        <div class="card" style="padding:12px 14px;">
          <div style="font-size:13.5px;color:var(--ink-1);">${esc(item.note)}</div>
          ${item.watcher?.condition_desc ? `<div style="font-size:12px;color:var(--ink-3);">追踪目标：${esc(item.watcher.condition_desc)}</div>` : ''}
          <div style="display:flex;gap:6px;flex-wrap:wrap;padding-top:4px;">
            ${
              item.kind === 'watcher' && item.stage !== 'done'
                ? `<button type="button" class="btn btn-primary btn-xs" data-watcher-op="done" data-watcher-id="${esc(item.id)}">✅ 标记闭环</button>
                   <button type="button" class="btn btn-secondary btn-xs" data-watcher-op="${item.status === 'paused' ? 'resume' : 'pause'}" data-watcher-id="${esc(item.id)}">${item.status === 'paused' ? '▶ 恢复' : '⏸ 暂停'}</button>`
                : item.kind === 'watcher'
                  ? `<button type="button" class="btn btn-secondary btn-xs" data-watcher-op="resume" data-watcher-id="${esc(item.id)}">▶ 重新追踪</button>`
                  : ''
            }
            <button type="button" class="btn btn-ghost btn-xs" data-action="open-coding-modal" data-prefill-prompt="围绕「${esc(item.title)}」排查代码并修复">⌨️ 隔离区改代码</button>
          </div>
        </div>
      </div>

      ${
        item.matter
          ? `<div class="drawer-section">
              <div class="drawer-section-label">关联的待拍板方案</div>
              ${renderDecisionCard(item.matter)}
            </div>`
          : ''
      }

      ${
        item.chatId
          ? `<div class="drawer-section">
              <div class="drawer-section-label">关联飞书原现场</div>
              ${
                !feishuCtx
                  ? `<div style="font-size:12.5px;color:var(--ink-3);">正在加载原现场…</div>`
                  : `<div class="bubble-list">
                      ${(feishuCtx.messages || [])
                        .slice(-6)
                        .map(
                          (fm) => `
                            <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                              <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                              <div>${esc(fm.content)}</div>
                            </div>
                          `,
                        )
                        .join('')}
                    </div>`
              }
            </div>`
          : ''
      }

      ${
        msgs.length > 0
          ? `<div class="drawer-section">
              <div class="drawer-section-label">追踪记录与对话</div>
              <div class="bubble-list">
                ${msgs
                  .map(
                    (msg) => `
                      <div class="ctx-bubble ${msg.role.endsWith('_user') || msg.role === 'me' ? 'is-me' : ''}">
                        <div class="ctx-bubble-meta"><span>${esc(msg.sender_name || msg.role)}</span><span>${esc(clockTime(msg.created_at))}</span></div>
                        <div>${renderSimpleMarkdown(msg.content)}</div>
                      </div>
                    `,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }
    `;

    foot.classList.remove('hidden');
    foot.innerHTML = `
      <form id="drawer-chat-form" class="drawer-chat-form" data-session-key="${esc(sessKey)}" data-context-hint="关于正在追踪的「${esc(item.title)}」：">
        <textarea id="drawer-chat-input" class="drawer-chat-input" rows="2" placeholder="围绕这条跟进线继续交代分身…"></textarea>
        <button type="submit" class="btn btn-primary btn-sm">发送</button>
      </form>
    `;
    return;
  }

  if (state.drawerMode === 'knowledge') {
    const sourceId = state.drawerPayload?.sourceId;
    const detail = sourceId ? state.knowledgeDetails.get(sourceId) : null;
    const src = detail?.source || state.knowledgeSources.find((s) => s.id === sourceId);
    if (!src) {
      closeDrawer();
      return;
    }
    const tree = detail?.tree || [];
    const activeNodeId = state.drawerPayload?.nodeId || tree[0]?.node_id || null;
    const excerptData = activeNodeId ? state.knowledgeExcerpts.get(`${sourceId}::${activeNodeId}`) : null;
    const ignorePattern = src.origin_url
      ? (() => { try { return new URL(src.origin_url).origin + new URL(src.origin_url).pathname.split('/').slice(0, 2).join('/'); } catch { return src.origin_url; } })()
      : src.local_path || src.title;

    head.innerHTML = `
      <div style="min-width:0;">
        <h3 class="drawer-title">${esc(src.title)}</h3>
        <div class="drawer-sub">${memoryOriginLabel(src.origin_mode)} · 引用 ${Number(src.citation_count || 0)} 次</div>
      </div>
      <button type="button" class="icon-subtle-btn" data-action="close-drawer">✕</button>
    `;

    const flatNodes = [];
    const walk = (nodes, depth) => {
      for (const n of nodes || []) {
        flatNodes.push({ node: n, depth });
        if (Array.isArray(n.children)) walk(n.children, depth + 1);
      }
    };
    walk(tree, 0);

    const cleanWikiBody = String(detail?.wikiMarkdown || '')
      .replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n*/, '')
      .replace(/<!--\s*timeline\s*-->[\s\S]*$/, '')
      .trim();
    const activeNodeObj =
      excerptData?.node ||
      flatNodes.find((x) => x.node.node_id === activeNodeId)?.node ||
      null;

    body.innerHTML = `
      <div class="drawer-section">
        <div class="drawer-section-label">核心提炼</div>
        <div style="font-size:13.5px;line-height:1.6;">${esc(src.summary)}</div>
        ${src.local_path ? `<div style="font-size:11.5px;color:var(--ink-3);margin-top:4px;font-family:var(--font-mono);word-break:break-all;">📁 ${esc(src.local_path)}</div>` : ''}
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
          ${src.origin_url ? `<button type="button" class="btn btn-secondary btn-xs" data-open-url="${esc(src.origin_url)}">打开原文 ↗</button>` : ''}
          <button type="button" class="btn btn-secondary btn-xs" data-relearn-knowledge="${esc(src.id)}">🔄 重新深度学习</button>
          <button type="button" class="btn btn-ghost btn-xs" data-ignore-knowledge="${esc(ignorePattern)}" data-delete-source="${esc(src.id)}">不再自动学此类</button>
          <button type="button" class="btn btn-danger-ghost btn-xs" data-delete-knowledge="${esc(src.id)}">删除</button>
        </div>
      </div>

      ${
        flatNodes.length > 0
          ? `<div class="drawer-section">
              <div class="drawer-section-label">架构与业务域索引 (${flatNodes.length} 个节点 · 点击查看源码切片)</div>
              <div class="outline-tree">
                ${flatNodes
                  .slice(0, 60)
                  .map(({ node, depth }) => {
                    const fp = node.anchor?.file_path || '';
                    const baseFile = fp ? fp.split('/').pop() : '';
                    const lineRange = node.anchor?.start_line
                      ? `${node.anchor.start_line}${node.anchor.end_line && node.anchor.end_line !== node.anchor.start_line ? `-${node.anchor.end_line}` : ''}`
                      : '';
                    const anchorStr = baseFile && lineRange
                      ? `${baseFile}:${lineRange}`
                      : lineRange
                        ? `L${lineRange}`
                        : baseFile;
                    return `
                      <button type="button" class="outline-node-btn ${node.node_id === activeNodeId ? 'active' : ''}" style="padding-left:${8 + depth * 14}px;" title="${esc(fp || node.title)}" data-drawer-node="${esc(node.node_id)}" data-source-id="${esc(src.id)}">
                        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(node.title)}</span>
                        ${anchorStr ? `<span style="font-family:var(--font-mono);font-size:11px;opacity:0.72;flex-shrink:0;margin-left:8px;">${esc(anchorStr)}</span>` : ''}
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${
        activeNodeObj?.summary
          ? `<div class="drawer-section">
              <div class="drawer-section-label">节点要点 · ${esc(activeNodeObj.title)}</div>
              <div style="font-size:13px;line-height:1.6;color:var(--ink-2);">${esc(activeNodeObj.summary)}</div>
            </div>`
          : ''
      }

      ${
        excerptData?.excerpt
          ? `<div class="drawer-section">
              <div class="excerpt-box">
                <div class="excerpt-head">
                  <span>原文精确片段</span>
                  <span style="font-family:var(--font-mono);font-size:11.5px;">${esc(excerptData.node?.anchor?.file_path || excerptData.node?.title || '')}</span>
                </div>
                <div class="excerpt-lines">
                  ${String(excerptData.excerpt)
                    .split('\n')
                    .map((line) => {
                      const m = line.match(/^(\d+):\s?(.*)$/);
                      const ln = m ? m[1] : '';
                      const code = m ? m[2] : line;
                      return `<div class="excerpt-line"><span class="excerpt-ln">${esc(ln)}</span><span class="excerpt-code">${esc(code)}</span></div>`;
                    })
                    .join('')}
                </div>
              </div>
            </div>`
          : detail
            ? ''
            : `<div style="font-size:12.5px;color:var(--ink-3);">正在加载结构与原文切片…</div>`
      }

      ${
        cleanWikiBody
          ? `<details class="advanced-details" style="padding:10px 12px;">
              <summary style="font-size:12.5px;font-weight:600;cursor:pointer;">📚 查看完整架构与业务 Wiki 笔记</summary>
              <div style="margin-top:10px;font-size:13px;line-height:1.65;color:var(--ink-2);">${renderSimpleMarkdown(cleanWikiBody.slice(0, 8000))}</div>
            </details>`
          : ''
      }
    `;

    foot.classList.remove('hidden');
    foot.innerHTML = `
      <form id="drawer-chat-form" class="drawer-chat-form" data-session-key="chief" data-context-hint="结合记忆「${esc(src.title)}」回答：">
        <textarea id="drawer-chat-input" class="drawer-chat-input" rows="2" placeholder="围绕这份资料向分身提问…"></textarea>
        <button type="submit" class="btn btn-primary btn-sm">提问</button>
      </form>
    `;
    return;
  }

  if (state.drawerMode === 'feishu') {
    const chatId = state.drawerPayload?.chatId;
    const ctx = chatId ? state.feishuCtxCache.get(chatId) : null;
    const title = state.drawerPayload?.title || ctx?.session?.title || '飞书原现场';

    head.innerHTML = `
      <div style="min-width:0;">
        <h3 class="drawer-title">💬 ${esc(title)}</h3>
        <div class="drawer-sub">后台静默缓存的原现场（只读查看，不会触发已读回执）</div>
      </div>
      <button type="button" class="icon-subtle-btn" data-action="close-drawer">✕</button>
    `;

    body.innerHTML = !ctx
      ? `<div style="font-size:13px;color:var(--ink-3);">正在加载对话记录…</div>`
      : `
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-secondary btn-xs" data-radar-feedback="unmute" data-chat-id="${esc(chatId)}" data-chat-name="${esc(title)}">设为重点关注</button>
          <button type="button" class="btn btn-ghost btn-xs" data-radar-feedback="mute" data-chat-id="${esc(chatId)}" data-chat-name="${esc(title)}">静默挡掉此群</button>
        </div>
        <div class="bubble-list">
          ${(ctx.messages || []).length === 0
            ? `<div style="font-size:13px;color:var(--ink-3);">暂无最近消息记录</div>`
            : (ctx.messages || [])
                .map(
                  (fm) => `
                    <div class="ctx-bubble ${fm.is_self ? 'is-me' : ''}">
                      <div class="ctx-bubble-meta"><span>${esc(fm.sender_name || (fm.is_self ? '我' : '对方'))}</span><span>${esc(clockTime(fm.created_at))}</span></div>
                      <div>${esc(fm.content)}</div>
                    </div>
                  `,
                )
                .join('')}
        </div>
      `;

    foot.classList.add('hidden');
  }
}

// ============================================================================
// ACTIONS & MUTATIONS
// ============================================================================

async function switchView(nextView) {
  let resolved = nextView || 'home';
  if (resolved === 'tracking' || resolved === 'radar' || resolved === 'watchers') {
    state.wbTab = 'running';
    resolved = 'home';
  } else if (resolved === 'coding') {
    state.wbTab = 'running';
    if (state.codingSessionKey) {
      state.wbSelected = { kind: 'worktree', id: state.codingSessionKey };
    }
    resolved = 'home';
  } else if (resolved === 'chief' || resolved === 'sessions') {
    resolved = 'home';
  } else if (resolved === 'knowledge') {
    resolved = 'memory';
  } else if (resolved === 'ledger') {
    resolved = 'settings';
  }
  state.view = resolved;
  $('#app')?.setAttribute('data-view', resolved);
  if (resolved !== 'meeting') {
    state.teleprompter = false;
    $('#app')?.setAttribute('data-teleprompter', 'false');
  }
  renderChrome();
  renderStage();
  if (resolved === 'settings') {
    void loadProviders();
    void loadEngineLogs();
  }

  if (resolved === 'memory') {
    await loadKnowledgeList();
    renderStage();
  } else if (resolved === 'settings') {
    await loadSettingsData();
    renderStage();
  } else if (resolved === 'meeting') {
    await loadMinutesRecords();
    const mKey =
      state.meetingSessionKey ||
      (state.activeMeetingId ? `meeting:${state.activeMeetingId}` : getMeetingSessions()[0]?.session_key);
    if (mKey) {
      state.meetingSessionKey = mKey;
      await loadMeetingData(mKey.slice(8));
    }
    renderStage();
  }
}

function selectWorkbenchItem(kind, id, { autoSwitchTab = true } = {}) {
  state.wbSelected = { kind, id };
  if (autoSwitchTab) {
    if (kind === 'worktree' || kind === 'watcher') {
      state.wbTab = 'running';
    } else if (kind === 'signal') {
      state.wbTab = 'feed';
    } else if (kind === 'matter') {
      const m = state.matters.get(id);
      if ((m?.is_task && m.task_stage !== 'resolved' && m.status !== 'dismissed') || m?.status === 'investigating') {
        state.wbTab = 'running';
      } else {
        state.wbTab = 'inbox';
      }
    }
  }
  if (kind === 'matter') {
    const m = state.matters.get(id);
    if (m && Number(m.task_unread_count || 0) > 0) {
      void clearTaskUnread(m.id);
    }
  }
  if (state.view !== 'home') {
    state.view = 'home';
    $('#app')?.setAttribute('data-view', 'home');
    renderChrome();
    renderStage();
    scrollWorkbenchChatToBottom();
    return;
  }
  hydrateWorkbenchSelectionAsync(state.wbSelected);
  const lp = $('#wb-list-pane');
  const dp = $('#wb-detail-pane');
  if (lp && dp) {
    lp.innerHTML = renderWorkbenchListInner();
    dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
    scrollWorkbenchChatToBottom();
  } else {
    renderStage();
    scrollWorkbenchChatToBottom();
  }
}

async function openMatterFocus(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  state.radarOpen = false;
  closeDrawer();
  selectWorkbenchItem('matter', matterId, { autoSwitchTab: true });
}

async function openTrackingFocus(id) {
  const w = state.liveWatchers.find((x) => x.id === id);
  if (w) {
    state.radarOpen = false;
    closeDrawer();
    selectWorkbenchItem('watcher', w.id, { autoSwitchTab: true });
    return;
  }
  const item = getUnifiedTrackingItems().find((x) => x.id === id);
  if (!item) return;
  openDrawer('tracking', { id });
  const sessKey = item.chatId ? `lark:${item.chatId}` : (item.routeSessionKey || 'chief');
  await Promise.all([
    item.chatId ? loadFeishuContext(item.chatId) : Promise.resolve(),
    loadSessionDetail(sessKey),
  ]);
  if (state.drawerOpen && state.drawerMode === 'tracking' && state.drawerPayload?.id === id) {
    renderDrawer();
  }
}

async function startWorkbenchInvestigate(matterId) {
  const m = state.matters.get(matterId);
  if (!m || state.wbDispatching.has(matterId)) return;
  const repos = Array.from(getSelectedReposForMatter(m));
  const goal = getGoalDraftForMatter(m).trim();
  state.wbDispatching.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/investigate`, {
      method: 'POST',
      body: JSON.stringify({ repos, goal }),
    });
    const sessKey = m.origin_session_key || 'chief';
    state.wbTracesBySession.delete(sessKey);
    state.wbInvestigateOpen.delete(matterId);
    if (res?.matter) {
      state.matters.set(res.matter.id, res.matter);
    } else {
      state.matters.set(matterId, { ...m, status: 'investigating', updated_at: Date.now() });
    }
    state.wbTab = 'running';
    state.wbSelected = { kind: 'matter', id: matterId };
    toast('🔍 已派 Agent 只读查原因（绝不发消息、不改文件）', 'success');
    renderAll();
  } catch (err) {
    toast(`派发排查失败：${err.message}`, 'error');
  } finally {
    state.wbDispatching.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function stopWorkbenchInvestigate(sessionKey) {
  if (!sessionKey) return;
  try {
    await apiJson(`/api/sessions/${encodeURIComponent(sessionKey)}/interrupt`, {
      method: 'POST',
      body: '{}',
    });
    toast('⏹ 已向排查 Agent 发送停止指令', 'success');
    await loadBootstrap({ silent: true });
    renderAll();
  } catch (err) {
    toast(`停止失败：${err.message}`, 'error');
  }
}

async function sendWorkbenchReply(matterId) {
  const m = state.matters.get(matterId);
  if (!m || state.approvingMatters.has(matterId)) return;
  const edit = state.draftEdits.get(matterId);
  const finalText = (edit ? edit.text : m.draft_text || '').trim();
  if (!finalText) {
    toast('请先填写要发送的回复内容', 'error');
    return;
  }
  const alsoInvestigate = state.wbAlsoInvestigate.has(matterId);
  const repos = alsoInvestigate ? Array.from(getSelectedReposForMatter(m)) : undefined;
  const goal = alsoInvestigate ? getGoalDraftForMatter(m).trim() : undefined;

  state.approvingMatters.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    let res;
    if (m.status === 'sent' || m.status === 'dismissed' || m.status === 'undone') {
      // Sending a follow-up update inside an active persistent Task!
      res = await apiJson(`/api/sessions/${encodeURIComponent(m.origin_session_key)}/message`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'send_as_me',
          confirm_direct_send: true,
          text: finalText,
          via: 'web',
        }),
      });
    } else {
      res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/act`, {
        method: 'POST',
        body: JSON.stringify({
          action: finalText !== (m.draft_text || '') ? 'edit_and_send' : 'approve',
          payload_sha: m.payload_sha,
          edited_text: finalText,
          via: 'web',
          also_investigate: alsoInvestigate,
          investigation_repos: repos,
          investigation_goal: goal,
        }),
      });
    }
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    state.draftEdits.delete(matterId);
    state.wbReplyOpen.delete(matterId);
    state.wbAlsoInvestigate.delete(matterId);
    if (alsoInvestigate) {
      state.wbTab = 'running';
      state.wbSelected = { kind: 'matter', id: matterId };
      toast('✅ 已发送回复，并同步派出 Agent 后台查原因', 'success');
    } else {
      toast(m.is_task ? '✅ 已无痕发出（任务保持进行中）' : '✅ 已以你本人身份无痕发出', 'success');
    }
    await loadBootstrap({ silent: true });
    renderAll();
  } catch (err) {
    toast(`发送失败：${err.message}`, 'error');
  } finally {
    state.approvingMatters.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function spawnWorkbenchFix(matterId) {
  const m = state.matters.get(matterId);
  if (!m || state.wbSpawningFix.has(matterId)) return;
  state.wbSpawningFix.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    const selectedRepoNames = Array.from(getSelectedReposForMatter(m));
    const repoName = selectedRepoNames[0] || undefined;
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/spawn-fix`, {
      method: 'POST',
      body: JSON.stringify({ repo_path: repoName }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    if (res?.session?.session_key) {
      state.sessions.set(res.session.session_key, res.session);
    }
    toast('⌨️ 已在隔离 Git Worktree 启动修复分身（进度与 Diff 直接呈现在当前对话流中）', 'success');
    await loadSessionDetail(m.origin_session_key || 'chief');
    await loadBootstrap({ silent: true });
    renderAll();
    scrollWorkbenchChatToBottom();
  } catch (err) {
    toast(`启动隔离修复失败：${err.message}`, 'error');
  } finally {
    state.wbSpawningFix.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function promoteMatterToTask(matterId, { autoInvestigate = true } = {}) {
  const m = state.matters.get(matterId);
  if (!m || state.wbDispatching.has(matterId)) return;
  const repos = Array.from(getSelectedReposForMatter(m));
  state.wbDispatching.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/promote-task`, {
      method: 'POST',
      body: JSON.stringify({ repos, auto_investigate: autoInvestigate }),
    });
    const sessKey = m.origin_session_key || 'chief';
    state.wbTracesBySession.delete(sessKey);
    if (res?.matter) {
      state.matters.set(res.matter.id, res.matter);
    }
    state.wbTab = 'running';
    state.wbSelected = { kind: 'matter', id: matterId };
    toast(
      autoInvestigate
        ? '📌 已转为持久解决任务并启动深度排查（不会因你在飞书发言而消失）'
        : '📌 已转为持久解决任务',
      'success',
    );
    renderAll();
    scrollWorkbenchChatToBottom();
  } catch (err) {
    toast(`转为任务失败：${err.message}`, 'error');
  } finally {
    state.wbDispatching.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function clearTaskUnread(matterId) {
  const m = state.matters.get(matterId);
  if (!m || !m.task_unread_count) return;
  m.task_unread_count = 0;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task`, {
      method: 'PATCH',
      body: JSON.stringify({ clear_unread: true }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    const lp = $('#wb-list-pane');
    if (lp && state.view === 'home') lp.innerHTML = renderWorkbenchListInner();
  } catch {
    // ignore background clear errors
  }
}

async function updateTaskStage(matterId, nextStage) {
  const m = state.matters.get(matterId);
  if (!m) return;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task`, {
      method: 'PATCH',
      body: JSON.stringify({ task_stage: nextStage }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    if (nextStage === 'resolved') {
      if (state.wbSelected?.id === matterId) state.wbSelected = null;
      toast('✅ 任务已标记为已解决，已归档至「今日已回复 / 已解决」', 'success');
    } else {
      toast(`已更新任务状态：${taskStageLabel(nextStage)}`, 'success');
    }
    renderAll();
  } catch (err) {
    toast(`更新任务状态失败：${err.message}`, 'error');
  }
}

async function syncTaskReposToServer(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  const repos = Array.from(getSelectedReposForMatter(m));
  m.investigation_repos = repos;
  if (!m.is_task) return;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task`, {
      method: 'PATCH',
      body: JSON.stringify({ investigation_repos: repos }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
  } catch {
    // non-fatal
  }
}

async function addTaskSteps(matterId, steps) {
  const m = state.matters.get(matterId);
  if (!m || !Array.isArray(steps) || steps.length === 0) return;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task/steps`, {
      method: 'POST',
      body: JSON.stringify({ action: 'add', steps }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    state.wbTab = 'running';
    toast(`📌 已加入 ${steps.length} 条解决步骤到任务清单`, 'success');
    renderAll();
  } catch (err) {
    toast(`添加步骤失败：${err.message}`, 'error');
  }
}

async function toggleTaskStep(matterId, stepId) {
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task/steps`, {
      method: 'POST',
      body: JSON.stringify({ action: 'toggle', step_id: stepId }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    renderAll();
  } catch (err) {
    toast(`更新步骤失败：${err.message}`, 'error');
  }
}

async function deleteTaskStep(matterId, stepId) {
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task/steps`, {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', step_id: stepId }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    renderAll();
  } catch (err) {
    toast(`删除步骤失败：${err.message}`, 'error');
  }
}

async function runTaskStep(matterId, stepId) {
  const m = state.matters.get(matterId);
  if (!m || state.wbRunningSteps.has(stepId)) return;
  const st = (m.task_steps || []).find((s) => s.id === stepId);
  state.wbRunningSteps.add(stepId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/task/steps`, {
      method: 'POST',
      body: JSON.stringify({ action: 'run', step_id: stepId }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    if (res?.session?.session_key) state.sessions.set(res.session.session_key, res.session);
    if (st?.kind === 'feishu_reply') {
      state.wbReplyOpen.add(matterId);
      toast('💬 已按最新结论拟好飞书草稿，请确认后发出', 'success');
    } else if (st?.kind === 'worktree_fix') {
      toast('⌨️ 已在隔离 Worktree 启动修复分身', 'success');
    } else if (st?.kind === 'investigate') {
      toast('🔍 已派出排查 Agent 执行该步骤', 'success');
    }
    await loadSessionDetail(m.origin_session_key || 'chief');
    renderAll();
    scrollWorkbenchChatToBottom();
  } catch (err) {
    toast(`执行步骤失败：${err.message}`, 'error');
  } finally {
    state.wbRunningSteps.delete(stepId);
    if (state.view === 'home') renderStage();
  }
}

async function aiDraftReplyForMatter(matterId) {
  const m = state.matters.get(matterId);
  if (!m || state.wbDraftingReply.has(matterId)) return;
  state.wbDraftingReply.add(matterId);
  state.wbReplyOpen.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  toast('✨ 工程搭档正在结合最新结论起草无痕飞书回复…');
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/draft-reply`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (res?.matter) {
      state.matters.set(res.matter.id, res.matter);
      state.draftEdits.delete(matterId);
    }
    await loadSessionDetail(m.origin_session_key || 'chief');
    toast('✅ 已更新飞书回复草稿，确认无误后再点发送', 'success');
    renderAll();
  } catch (err) {
    toast(`起草失败：${err.message}`, 'error');
  } finally {
    state.wbDraftingReply.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function exportTaskToFeishu(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  toast('↗ 正在按需同步到飞书任务…');
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/export-feishu-task`, {
      method: 'POST',
      body: '{}',
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    toast('✅ 已同步到飞书任务', 'success');
    renderAll();
  } catch (err) {
    toast(`同步飞书任务失败：${err.message}`, 'error');
  }
}

async function loadProviders() {
  state.providersState.loading = true;
  state.providersState.error = '';
  if (state.view === 'settings') renderStage();
  try {
    const res = await apiJson('/api/providers');
    state.providersState.activeProviderId = res?.activeProviderId || '';
    state.providersState.activeModel = res?.activeModel || '';
    state.providersState.providers = Array.isArray(res?.providers) ? res.providers : [];
    state.providersState.error = '';
  } catch (err) {
    state.providersState.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.providersState.loading = false;
    renderPulseBar();
    if (state.view === 'settings') renderStage();
  }
}

async function selectActiveProvider(providerId, explicitModel) {
  const model =
    explicitModel ||
    state.providersState.draftModels?.[providerId] ||
    state.providersState.providers.find((p) => p.id === providerId)?.defaultModel ||
    '';
  state.providersState.switching = true;
  if (state.view === 'settings') renderStage();
  try {
    const res = await apiJson('/api/providers/select', {
      method: 'POST',
      body: JSON.stringify({ provider_id: providerId, model }),
    });
    state.providersState.activeProviderId = res?.activeProviderId || providerId;
    state.providersState.activeModel = res?.activeModel || model;
    if (Array.isArray(res?.providers)) state.providersState.providers = res.providers;
    state.providersState.draftModels[providerId] = state.providersState.activeModel;
    toast(`🔌 已切换到 ${state.providersState.activeProviderId} · ${state.providersState.activeModel}（热生效，无需重启）`, 'success');
  } catch (err) {
    toast(`切换 Provider 失败：${err.message}`, 'error');
  } finally {
    state.providersState.switching = false;
    renderPulseBar();
    if (state.view === 'settings') renderStage();
  }
}

async function probeActiveProvider(providerId) {
  const model =
    state.providersState.draftModels?.[providerId] ||
    (providerId === state.providersState.activeProviderId ? state.providersState.activeModel : '') ||
    state.providersState.providers.find((p) => p.id === providerId)?.defaultModel ||
    '';
  state.providersState.probing = true;
  state.providersState.probeResult = null;
  if (state.view === 'settings') renderStage();
  try {
    const res = await apiJson('/api/providers/probe', {
      method: 'POST',
      body: JSON.stringify({ provider_id: providerId, model }),
    });
    state.providersState.probeResult = res;
    if (res?.ok) {
      toast(`✅ ${res.model} 实测联通（${res.latencyMs}ms）`, 'success');
    } else {
      toast(`❌ 探活失败：${res?.error || '未知错误'}`, 'error');
    }
  } catch (err) {
    toast(`探活请求失败：${err.message}`, 'error');
  } finally {
    state.providersState.probing = false;
    if (state.view === 'settings') renderStage();
  }
}

async function saveCustomProviderFromForm() {
  const id = ($('#custom-prov-id')?.value || '').trim();
  const name = ($('#custom-prov-name')?.value || '').trim();
  const baseUrl = ($('#custom-prov-url')?.value || '').trim();
  const envKey = ($('#custom-prov-envkey')?.value || '').trim() || undefined;
  const modelsRaw = ($('#custom-prov-models')?.value || '').trim();
  const models = modelsRaw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((m) => ({ id: m }));
  if (!id || !name || !baseUrl || models.length === 0) {
    toast('请填写 ID、名称、Base URL 和至少一个模型名', 'error');
    return;
  }
  try {
    const res = await apiJson('/api/providers/custom', {
      method: 'POST',
      body: JSON.stringify({
        id,
        kind: 'custom-responses',
        name,
        enabled: true,
        baseUrl,
        ...(envKey ? { envKey } : {}),
        models,
      }),
    });
    state.providersState.showCustomForm = false;
    if (Array.isArray(res?.providers)) state.providersState.providers = res.providers;
    toast(`已注册自定义 Provider「${name}」`, 'success');
    renderStage();
  } catch (err) {
    toast(`保存自定义 Provider 失败：${err.message}`, 'error');
  }
}

async function loadEngineLogs({ level, scope } = {}) {
  if (level !== undefined) state.engineLogs.level = level;
  if (scope !== undefined) state.engineLogs.scope = scope;
  state.engineLogs.loading = true;
  state.engineLogs.error = '';
  if (state.view === 'settings') renderStage();
  try {
    const qs = new URLSearchParams({
      lines: '250',
      level: state.engineLogs.level || 'all',
      ...(state.engineLogs.scope ? { scope: state.engineLogs.scope } : {}),
    });
    const res = await apiJson(`/api/logs?${qs.toString()}`);
    state.engineLogs.entries = Array.isArray(res?.entries) ? res.entries : [];
    state.engineLogs.log_file = res?.log_file || state.engineLogs.log_file;
    state.engineLogs.crash_file = res?.crash_file || state.engineLogs.crash_file;
    state.engineLogs.crash_tail = res?.crash_tail || '';
    state.engineLogs.error = '';
  } catch (err) {
    state.engineLogs.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.engineLogs.loading = false;
    if (state.view === 'settings') renderStage();
  }
}

async function setGlobalAutopilotMode(mode) {
  const normalized = mode === 'auto' ? 'auto' : 'default';
  try {
    const res = await apiJson('/api/autopilot/mode', {
      method: 'POST',
      body: JSON.stringify({ mode: normalized }),
    });
    state.globalAutopilotMode = res.globalAutopilotMode || normalized;
    if (res.autonomy) state.autonomy = { ...state.autonomy, ...res.autonomy };
    const msg =
      state.globalAutopilotMode === 'auto'
        ? '⚡ 已切换「Auto」：AI 自动推进（看图/修代码/发 PPE/要权限接力），敏感与线上红线问你'
        : '🛡️ 已切换「Default」：需要你确认（类似之前，外发与部署前都先问你）';
    toast(msg, 'success');
    renderAll();
  } catch (err) {
    toast(`切换运行模式失败：${err.message}`, 'error');
  }
}

async function setTaskAutopilotMode(matterId, rawMode) {
  const mode = rawMode === 'inherit' ? null : rawMode;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/autopilot`, {
      method: 'PATCH',
      body: JSON.stringify({ mode, run_now: mode === 'auto' }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    if (mode === 'auto') {
      state.wbTab = 'running';
      state.wbSelected = { kind: 'matter', id: matterId };
      toast('⚡ 本任务已切换「Auto」并开始自动推进（敏感与线上红线问你）', 'success');
    } else {
      toast(mode === 'default' ? '🛡️ 本任务已设为「Default（需我确认）」' : '已设为跟随全局模式', 'success');
    }
    renderAll();
  } catch (err) {
    toast(`设置任务模式失败：${err.message}`, 'error');
  }
}

async function runMatterAutopilot(matterId, { resume = false } = {}) {
  const m = state.matters.get(matterId);
  if (!m || state.wbDispatching.has(matterId)) return;
  state.wbDispatching.add(matterId);
  const dp = $('#wb-detail-pane');
  if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
  try {
    const selectedRepos = Array.from(getSelectedReposForMatter(m));
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/autopilot/run`, {
      method: 'POST',
      body: JSON.stringify({
        resume,
        ...(selectedRepos.length > 0 ? { repos: selectedRepos } : {}),
      }),
    });
    const sessKey = m.origin_session_key || 'chief';
    state.wbTracesBySession.delete(sessKey);
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    state.wbTab = 'running';
    state.wbSelected = { kind: 'matter', id: matterId };
    toast(
      resume
        ? '⚡ 已触发 Autopilot 续跑修复与 PPE 部署'
        : '🚀 Autopilot 已接管：自动看图、查提交、隔离区改代码测试并推进 PPE',
      'success',
    );
    renderAll();
    scrollWorkbenchChatToBottom();
  } catch (err) {
    toast(`启动自动推进失败：${err.message}`, 'error');
  } finally {
    state.wbDispatching.delete(matterId);
    if (state.view === 'home') renderStage();
  }
}

async function approveBlockerRelay(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  const edit = state.draftEdits.get(matterId);
  const customMessage = edit?.text?.trim() || m.draft_text || '';
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/autopilot/approve-relay`, {
      method: 'POST',
      body: JSON.stringify({ message: customMessage }),
    });
    if (res?.matter) state.matters.set(res.matter.id, res.matter);
    state.wbTab = 'running';
    state.wbSelected = { kind: 'matter', id: matterId };
    toast('📨 已无痕发出求助并开启自动接力——对方回复后 Agent 将自动醒来续跑！', 'success');
    await loadBootstrap({ silent: true });
    renderAll();
  } catch (err) {
    toast(`发送求助失败：${err.message}`, 'error');
  }
}

async function openKnowledgeFocus(sourceId, nodeId = null) {
  openDrawer('knowledge', { sourceId, nodeId });
  const detail = await loadKnowledgeDetail(sourceId);
  const targetNode = nodeId || detail?.tree?.[0]?.node_id || null;
  if (targetNode) {
    state.drawerPayload = { sourceId, nodeId: targetNode };
    await loadKnowledgeNodeExcerpt(sourceId, targetNode);
  }
  if (state.drawerOpen && state.drawerMode === 'knowledge' && state.drawerPayload?.sourceId === sourceId) {
    renderDrawer();
  }
}

async function openFeishuFocus(chatId, title = '') {
  openDrawer('feishu', { chatId, title });
  await loadFeishuContext(chatId);
  if (state.drawerOpen && state.drawerMode === 'feishu' && state.drawerPayload?.chatId === chatId) {
    renderDrawer();
  }
}

async function approveMatter(matterId, customText = null) {
  const m = state.matters.get(matterId);
  if (!m || state.approvingMatters.has(matterId)) return;
  const edit = state.draftEdits.get(matterId);
  const finalText = customText !== null ? customText : edit ? edit.text : m.draft_text;
  const selectedIds = Array.from(getSelectedPlanStepIds(m));
  state.approvingMatters.add(matterId);
  renderStage();
  if (state.drawerOpen) renderDrawer();
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/act`, {
      method: 'POST',
      body: JSON.stringify({
        action: finalText && finalText !== m.draft_text ? 'edit_and_send' : 'approve',
        payload_sha: m.payload_sha,
        edited_text: finalText,
        selected_plan_step_ids: selectedIds,
        via: 'web',
      }),
    });
    if (res.matter) state.matters.set(res.matter.id, res.matter);
    state.draftEdits.delete(matterId);
    state.rethinkState.delete(matterId);
    state.excludedBanner.delete(matterId);
    const receipt =
      Array.isArray(res.executed_steps) && res.executed_steps.length > 0
        ? `✅ ${res.executed_steps.join(' · ')}`
        : '✅ 已替你发出并执行';
    toast(receipt, 'success');
    await loadBootstrap({ silent: true });
    renderAll();
  } catch (err) {
    toast(`执行失败：${err.message}`, 'error');
  } finally {
    state.approvingMatters.delete(matterId);
    renderStage();
    if (state.drawerOpen) renderDrawer();
  }
}

async function forceProcessSignal(signalId) {
  const numId = Number(signalId);
  if (!numId || state.forcingSignals.has(numId)) return;
  state.forcingSignals.add(numId);
  renderLiveFeishuFeedSlotOnly();
  if (state.radarOpen) renderRadarPanel();
  toast('🤖 已交由分身查证并生成方案…');
  try {
    const res = await apiJson(`/api/radar/${encodeURIComponent(String(numId))}/force-process`, {
      method: 'POST',
      body: '{}',
    });
    if (res.signal) {
      state.radarSignals = [res.signal, ...state.radarSignals.filter((s) => s.id !== res.signal.id)].slice(0, 120);
    }
    if (res.stats) state.radarStats = { ...state.radarStats, ...res.stats };
    if (res.matter?.id) {
      state.matters.set(res.matter.id, res.matter);
      if (state.view === 'home') {
        state.wbTab = 'inbox';
        state.wbSelected = { kind: 'matter', id: res.matter.id };
      }
      toast(`✅ 分身已处理完成，方案已切到「待你处理」`, 'success');
    } else {
      toast('分身已完成处理', 'success');
    }
    renderAll();
  } catch (err) {
    toast(`指派分身失败：${err.message}`, 'error');
  } finally {
    state.forcingSignals.delete(numId);
    renderLiveFeishuFeedSlotOnly();
    if (state.radarOpen) renderRadarPanel();
  }
}

async function openEvidenceMemory(sourceId, title, matterId) {
  let sid = (sourceId || '').trim();
  if (!sid && title) {
    const clean = title.replace(/^记忆·/, '').trim();
    if (state.knowledgeSources.length === 0) {
      await loadKnowledgeList().catch(() => {});
    }
    const found = state.knowledgeSources.find(
      (s) => s.title === clean || s.title.includes(clean) || clean.includes(s.title),
    );
    if (found) sid = found.id;
  }
  if (sid) {
    await openKnowledgeFocus(sid);
    return;
  }
  if (matterId) {
    toast('该历史记忆已从记忆库清理，点 ✕ 可从此卡片剔除引用', 'info');
    await openMatterFocus(matterId);
  }
}

async function excludeMatterEvidence(matterId, opts = {}) {
  const m = state.matters.get(matterId);
  if (!m) return;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/exclude-evidence`, {
      method: 'POST',
      body: JSON.stringify({
        index: typeof opts.index === 'number' ? opts.index : undefined,
        source_id: opts.sourceId || undefined,
        title: opts.title || undefined,
        delete_source: Boolean(opts.deleteSource),
        rethink: Boolean(opts.rethink),
      }),
    });
    if (res.matter) state.matters.set(res.matter.id, res.matter);
    if (opts.deleteSource || opts.rethink) {
      state.excludedBanner.delete(matterId);
      if (opts.deleteSource) await loadKnowledgeList().catch(() => {});
      toast(
        opts.deleteSource
          ? '🗑️ 已永久删除该错误记忆，分身已按干净上下文重算方案'
          : '🔄 已按剔除后的干净上下文重算方案',
        'success',
      );
    } else {
      state.excludedBanner.set(matterId, {
        title: (opts.title || '该记忆').replace(/^记忆·/, ''),
        sourceId: res.excluded_source_id || opts.sourceId || '',
      });
      toast('已从本卡片剔除该错误记忆引用', 'success');
    }
    renderAll();
  } catch (err) {
    toast(`操作失败：${err.message}`, 'error');
  }
}

async function rethinkMatter(matterId, instruction = '') {
  const prev = state.rethinkState.get(matterId) || { open: true, text: instruction, loading: false };
  if (prev.loading) return;
  state.rethinkState.set(matterId, { open: true, text: instruction || prev.text || '', loading: true });
  renderStage();
  if (state.drawerOpen) renderDrawer();
  toast('🤖 分身正在重新查证并重写行动方案…');
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/rethink`, {
      method: 'POST',
      body: JSON.stringify({ instruction: (instruction || prev.text || '').trim() || undefined }),
    });
    if (res.matter) state.matters.set(res.matter.id, res.matter);
    state.draftEdits.delete(matterId);
    state.excludedBanner.delete(matterId);
    state.planStepSelection.delete(matterId);
    state.rethinkState.set(matterId, { open: false, text: '', loading: false });
    toast('✅ 分身已重新查证并更新了卡片方案', 'success');
    renderAll();
  } catch (err) {
    state.rethinkState.set(matterId, { ...prev, loading: false });
    toast(`重新查证失败：${err.message}`, 'error');
    renderStage();
    if (state.drawerOpen) renderDrawer();
  }
}

async function dismissMatter(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  try {
    const res = await apiJson(`/api/matters/${encodeURIComponent(matterId)}/act`, {
      method: 'POST',
      body: JSON.stringify({ action: 'dismiss', payload_sha: m.payload_sha, via: 'web' }),
    });
    if (res.matter) state.matters.set(res.matter.id, res.matter);
    if (state.wbSelected?.kind === 'matter' && state.wbSelected.id === matterId) {
      state.wbSelected = null;
    }
    toast('已关闭该事项');
    if (state.drawerMode === 'matter' && state.drawerPayload?.matterId === matterId) closeDrawer();
    renderAll();
  } catch (err) {
    toast(`操作失败：${err.message}`, 'error');
  }
}

async function undoLedger(ledgerId) {
  try {
    await apiJson(`/api/ledger/${encodeURIComponent(ledgerId)}/undo`, { method: 'POST', body: '{}' });
    toast('已成功撤回', 'success');
    await loadBootstrap({ silent: true });
    if (state.view === 'settings') await loadSettingsData();
    renderAll();
  } catch (err) {
    toast(`撤回失败：${err.message}`, 'error');
  }
}

async function submitGlobalCommand(rawText) {
  const text = rawText.trim();
  if (!text) return;
  state.smartPaste = null;
  renderSmartPaste();

  state.inlineTurn = {
    prompt: text,
    reply: '',
    entities: [],
    loading: true,
    stepText: '正在查证记忆与上下文…',
  };
  renderInlineTurn();

  try {
    const res = await apiJson('/api/sessions/chief/message', {
      method: 'POST',
      body: JSON.stringify({ mode: 'whisper', text, via: 'web' }),
    });
    const msg = res.assistant_message;
    state.inlineTurn = {
      prompt: text,
      reply: msg?.content || '已收到并处理完成。',
      entities: msg?.rich_meta?.entities || msg?.rich_meta?.a2ui?.entities || [],
      loading: false,
    };
    renderInlineTurn();
    await loadBootstrap({ silent: true });
  } catch (err) {
    state.inlineTurn = {
      prompt: text,
      reply: `处理失败：${err.message}`,
      entities: [],
      loading: false,
    };
    renderInlineTurn();
  }
}

async function submitQuickKnowledge(input) {
  const clean = input.trim();
  if (!clean) return;
  const btn = $('#btn-quick-memory');
  if (btn) btn.disabled = true;
  toast('正在消化并沉淀进你的长期记忆…');
  try {
    const res = await apiJson('/api/knowledge/ingest', {
      method: 'POST',
      body: JSON.stringify({ input: clean, post_card: false }),
    });
    await loadKnowledgeList();
    renderAll();
    toast(`已记住「${res.title || '新资料'}」`, 'success');
    if (res.source_id) {
      void openKnowledgeFocus(res.source_id);
    }
  } catch (err) {
    toast(`沉淀失败：${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitQuickTrack(text) {
  const clean = text.trim();
  if (!clean) return;
  try {
    await apiJson('/api/watchers', {
      method: 'POST',
      body: JSON.stringify({
        title: clean.slice(0, 32),
        condition_desc: clean,
        source_kind: 'feishu',
        on_match_action: 'propose_reply',
        post_card: false,
      }),
    });
    toast('已加入实时追踪', 'success');
    await loadBootstrap({ silent: true });
  } catch (err) {
    toast(`创建失败：${err.message}`, 'error');
  }
}

// ============================================================================
// COMMAND PALETTE (⌘K) & MODALS
// ============================================================================

function openCmdPalette() {
  $('#cmd-backdrop')?.classList.remove('hidden');
  $('#cmd-modal')?.classList.remove('hidden');
  const inp = $('#cmd-search-input');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
  renderCmdResults('');
}

function closeCmdPalette() {
  $('#cmd-backdrop')?.classList.add('hidden');
  $('#cmd-modal')?.classList.add('hidden');
}

function renderCmdResults(query) {
  const box = $('#cmd-results');
  if (!box) return;
  const q = query.trim().toLowerCase();
  const rows = [];

  const quick = [
    { icon: '⚡', title: '前往事项工作台', sub: '待你处理、排查中与飞书消息流', action: 'nav:home' },
    { icon: '⚙️', title: '查看进行中（Agent / 追踪中）', sub: '只读排查、隔离区改代码与盯盘线', action: 'nav:tracking' },
    { icon: '🧠', title: '查看知识库', sub: '代码仓深度学习与个人画像', action: 'nav:memory' },
    { icon: '✨', title: '新建 Agent 任务', sub: '查原因 / 隔离区写代码 / 挂起盯盘', action: 'open-coding' },
    { icon: '🎙️', title: '进入会议与纪要', sub: '实时听会参谋与飞书官方纪要', action: 'nav:meeting' },
    { icon: '⚙️', title: '打开设置与清理', sub: '默契度档位、感官与 Codex 隔离清理', action: 'nav:settings' },
  ];
  for (const item of quick) {
    if (!q || `${item.title} ${item.sub}`.toLowerCase().includes(q)) rows.push(item);
  }
  for (const m of getPendingMatters()) {
    if (!q || `${m.title} ${m.origin_title}`.toLowerCase().includes(q)) {
      rows.push({ icon: '⚡', title: m.title, sub: `待拍板 · ${m.origin_title}`, action: `matter:${m.id}` });
    }
  }
  for (const t of getUnifiedTrackingItems().slice(0, 10)) {
    if (!q || `${t.title} ${t.note}`.toLowerCase().includes(q)) {
      rows.push({ icon: '🔭', title: t.title, sub: `${stageLabel(t.stage)}`, action: `tracking:${t.id}` });
    }
  }
  for (const k of state.knowledgeSources.slice(0, 12)) {
    if (!q || `${k.title} ${k.summary}`.toLowerCase().includes(q)) {
      rows.push({ icon: '🧠', title: k.title, sub: '记忆与资料', action: `knowledge:${k.id}` });
    }
  }

  box.innerHTML =
    rows.length === 0
      ? `<div style="padding:18px;text-align:center;color:var(--ink-3);font-size:13px;">没有找到匹配项</div>`
      : rows
          .slice(0, 14)
          .map(
            (r) => `
              <button type="button" class="cmd-row" data-cmd-exec="${esc(r.action)}">
                <span>${r.icon} ${esc(r.title)}</span>
                <span class="cmd-row-sub">${esc(r.sub)}</span>
              </button>
            `,
          )
          .join('');
}

function updateNewTaskModalMode(kind = 'investigate') {
  const resolved = kind === 'worktree_fix' || kind === 'watcher' ? kind : 'investigate';
  state.newTaskKind = resolved;
  $$('[data-new-task-kind]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.newTaskKind === resolved);
  });
  $('#new-task-repo-field')?.classList.toggle('hidden', resolved === 'watcher');
  $('#new-task-target-field')?.classList.toggle('hidden', resolved !== 'watcher');

  const lbl = $('#new-task-prompt-label');
  const inp = $('#coding-prompt-input');
  const hint = $('#new-task-hint');
  const submit = $('#btn-submit-coding');
  if (resolved === 'investigate') {
    if (lbl) lbl.textContent = '你想让 Agent 查什么问题？';
    if (inp) inp.placeholder = '例如：排查 ugflow_lynx 剧本入口从 lr_enter 到 joinInLr 转圈的真实根因';
    if (hint) hint.textContent = '严格只读深查源码/文档/平台，绝不修改本地文件、绝不擅自发飞书消息。';
    if (submit) submit.textContent = '🔍 立即派出排查 Agent';
  } else if (resolved === 'worktree_fix') {
    if (lbl) lbl.textContent = '你想让隔离区研发分身修复什么？';
    if (inp) inp.placeholder = '例如：修复参与码校验失败后的 loading 死锁并补充单测';
    if (hint) hint.textContent = '会自动创建独立 Git Worktree 分支修改并跑测试，绝不污染当前主工作区。';
    if (submit) submit.textContent = '⌨️ 启动隔离区改代码';
  } else {
    if (lbl) lbl.textContent = '要盯什么事件或回复？';
    if (inp) inp.placeholder = '例如：盯着高岩确认 TCC 权限审批结果，他一回复就提醒我';
    if (hint) hint.textContent = '后台持续监听对应会话或人的新动态，命中后第一时间推到「待你处理」。';
    if (submit) submit.textContent = '🔭 开始盯盘追踪';
  }
}

function openCodingModal(prefillPrompt = '', kind = 'investigate') {
  $('#coding-backdrop')?.classList.remove('hidden');
  $('#coding-modal')?.classList.remove('hidden');
  updateNewTaskModalMode(kind);
  const dl = $('#coding-repos-list');
  if (dl) {
    const repoList =
      state.availableRepos.length > 0
        ? state.availableRepos.map((r) => ({ value: r.name, label: `${r.name}${r.learned ? ' (已学)' : ''}` }))
        : (state.pulseSummary?.gitReposActivity || []).map((r) => ({ value: r.name || r.repo_path, label: r.name }));
    dl.innerHTML = repoList.map((r) => `<option value="${esc(r.value)}">${esc(r.label)}</option>`).join('');
  }
  const p = $('#coding-prompt-input');
  if (p) {
    p.value = prefillPrompt || '';
    p.focus();
  }
}

function closeCodingModal() {
  $('#coding-backdrop')?.classList.add('hidden');
  $('#coding-modal')?.classList.add('hidden');
}

function openCorrectionModal(matterId) {
  const m = state.matters.get(matterId);
  if (!m) return;
  $('#correction-matter-id').value = matterId;
  $('#correction-orig').textContent = `原发出内容：${m.draft_text || m.title}`;
  $('#correction-input').value = '';
  $('#correction-backdrop')?.classList.remove('hidden');
  $('#correction-modal')?.classList.remove('hidden');
  $('#correction-input')?.focus();
}

function closeCorrectionModal() {
  $('#correction-backdrop')?.classList.add('hidden');
  $('#correction-modal')?.classList.add('hidden');
}

// ============================================================================
// EVENT DELEGATION & KEYBOARD SHORTCUTS
// ============================================================================

function bindEvents() {
  // Global click delegation
  document.addEventListener('click', async (e) => {
    // NEVER swallow clicks inside form controls, links, or <summary> into outer card handlers!
    if (e.target.closest('input, textarea, select, option, label[data-no-card-open], a, summary')) {
      return;
    }

    const target = e.target.closest('button, [data-open-matter], [data-open-tracking], [data-open-knowledge]');
    if (!target) return;

    if (target.dataset.stopProp === '1') {
      e.stopPropagation();
    }

    // Navigation
    if (target.dataset.nav) {
      await switchView(target.dataset.nav);
      return;
    }

    // v6.0 2-Column Case Workbench interactions
    if (target.dataset.wbTab) {
      state.wbTab = target.dataset.wbTab;
      state.wbSelected = null;
      renderStage();
      return;
    }
    if (target.dataset.wbSelectKind && target.dataset.wbSelectId) {
      selectWorkbenchItem(target.dataset.wbSelectKind, target.dataset.wbSelectId, {
        autoSwitchTab: Boolean(target.closest('.wb-detail-pane')),
      });
      return;
    }
    if (target.dataset.toggleWbRepo && target.dataset.repoName) {
      const mid = target.dataset.toggleWbRepo;
      const rname = target.dataset.repoName;
      const m = state.matters.get(mid);
      if (m) {
        const set = getSelectedReposForMatter(m);
        if (set.has(rname)) set.delete(rname);
        else set.add(rname);
        void syncTaskReposToServer(mid);
        const dp = $('#wb-detail-pane');
        if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      }
      return;
    }
    if (target.dataset.toggleRepoPicker) {
      const mid = target.dataset.toggleRepoPicker;
      if (state.wbRepoPickerOpen.has(mid)) state.wbRepoPickerOpen.delete(mid);
      else state.wbRepoPickerOpen.add(mid);
      const dp = $('#wb-detail-pane');
      if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      return;
    }
    if (target.dataset.toggleTaskStrip) {
      const mid = target.dataset.toggleTaskStrip;
      if (state.wbTaskStripCollapsed.has(mid)) state.wbTaskStripCollapsed.delete(mid);
      else state.wbTaskStripCollapsed.add(mid);
      const dp = $('#wb-detail-pane');
      if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      return;
    }
    if (target.dataset.setGlobalAutopilot) {
      await setGlobalAutopilotMode(target.dataset.setGlobalAutopilot);
      return;
    }
    if (target.dataset.runAutopilot) {
      await runMatterAutopilot(target.dataset.runAutopilot, {
        resume: target.dataset.resumeBlocker === '1',
      });
      return;
    }
    if (target.dataset.approveBlockerRelay) {
      await approveBlockerRelay(target.dataset.approveBlockerRelay);
      return;
    }
    if (target.dataset.promoteTask) {
      await promoteMatterToTask(target.dataset.promoteTask, { autoInvestigate: true });
      return;
    }
    if (target.dataset.exportFeishuTask) {
      await exportTaskToFeishu(target.dataset.exportFeishuTask);
      return;
    }
    if (target.dataset.runTaskStep && target.dataset.stepId) {
      await runTaskStep(target.dataset.runTaskStep, target.dataset.stepId);
      return;
    }
    if (target.dataset.toggleTaskStep && target.dataset.stepId) {
      await toggleTaskStep(target.dataset.toggleTaskStep, target.dataset.stepId);
      return;
    }
    if (target.dataset.deleteTaskStep && target.dataset.stepId) {
      await deleteTaskStep(target.dataset.deleteTaskStep, target.dataset.stepId);
      return;
    }
    if (target.dataset.adoptAllSteps && target.dataset.stepsJson) {
      try {
        const steps = JSON.parse(target.dataset.stepsJson);
        await addTaskSteps(target.dataset.adoptAllSteps, steps);
      } catch {
        toast('步骤解析失败', 'error');
      }
      return;
    }
    if (target.dataset.adoptSingleStep && target.dataset.stepJson) {
      try {
        const st = JSON.parse(target.dataset.stepJson);
        await addTaskSteps(target.dataset.adoptSingleStep, [st]);
      } catch {
        toast('步骤解析失败', 'error');
      }
      return;
    }
    if (target.dataset.openDraftReply) {
      const mid = target.dataset.openDraftReply;
      const preset = target.dataset.draftPreset || '';
      if (preset) state.draftEdits.set(mid, { editing: true, text: preset });
      state.wbReplyOpen.add(mid);
      const dp = $('#wb-detail-pane');
      if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      setTimeout(() => $('#wb-draft-textarea')?.focus(), 20);
      return;
    }
    if (target.dataset.aiDraftReply) {
      await aiDraftReplyForMatter(target.dataset.aiDraftReply);
      return;
    }
    if (target.dataset.startInvestigate) {
      await startWorkbenchInvestigate(target.dataset.startInvestigate);
      return;
    }
    if (target.dataset.stopInvestigate) {
      await stopWorkbenchInvestigate(target.dataset.stopInvestigate);
      return;
    }
    if (target.dataset.toggleWbReply) {
      const mid = target.dataset.toggleWbReply;
      const willOpen = !state.wbReplyOpen.has(mid);
      if (willOpen) state.wbReplyOpen.add(mid);
      else state.wbReplyOpen.delete(mid);
      const dp = $('#wb-detail-pane');
      if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      if (willOpen) {
        setTimeout(() => $('#wb-draft-textarea')?.focus(), 20);
      }
      return;
    }
    if (target.dataset.toggleWbInvestigate) {
      const mid = target.dataset.toggleWbInvestigate;
      if (state.wbInvestigateOpen.has(mid)) state.wbInvestigateOpen.delete(mid);
      else state.wbInvestigateOpen.add(mid);
      const dp = $('#wb-detail-pane');
      if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      return;
    }
    if (target.dataset.wbSendReply) {
      await sendWorkbenchReply(target.dataset.wbSendReply);
      return;
    }
    if (target.dataset.wbSpawnFix) {
      await spawnWorkbenchFix(target.dataset.wbSpawnFix);
      return;
    }
    if (target.dataset.newTaskKind) {
      updateNewTaskModalMode(target.dataset.newTaskKind);
      return;
    }

    // Top bar Provider & Diagnostic Logs shortcuts
    if (target.id === 'btn-open-providers') {
      await switchView('settings');
      $('#providers-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (target.dataset.providerRefresh) {
      await loadProviders();
      return;
    }
    if (target.dataset.providerSelect) {
      await selectActiveProvider(target.dataset.providerSelect, target.dataset.providerForceModel || undefined);
      return;
    }
    if (target.dataset.providerProbe) {
      await probeActiveProvider(target.dataset.providerProbe);
      return;
    }
    if (target.dataset.providerToggleCustom) {
      state.providersState.showCustomForm = !state.providersState.showCustomForm;
      renderStage();
      return;
    }
    if (target.dataset.providerSaveCustom) {
      await saveCustomProviderFromForm();
      return;
    }
    if (target.dataset.providerDeleteCustom) {
      try {
        const res = await apiJson(
          `/api/providers/custom/${encodeURIComponent(target.dataset.providerDeleteCustom)}`,
          { method: 'DELETE' },
        );
        if (Array.isArray(res?.providers)) state.providersState.providers = res.providers;
        state.providersState.activeProviderId = res?.activeProviderId || state.providersState.activeProviderId;
        state.providersState.activeModel = res?.activeModel || state.providersState.activeModel;
        toast('已删除自定义 Provider', 'success');
        renderPulseBar();
        renderStage();
      } catch (err) {
        toast(`删除失败：${err.message}`, 'error');
      }
      return;
    }

    if (target.id === 'btn-open-logs') {
      await switchView('settings');
      $('#diag-logs-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (target.dataset.logsRefresh) {
      await loadEngineLogs();
      return;
    }
    if (target.dataset.logsFilter) {
      await loadEngineLogs({ level: target.dataset.logsFilter, scope: '' });
      return;
    }
    if (target.dataset.logsScope) {
      const nextScope = state.engineLogs.scope === target.dataset.logsScope ? '' : target.dataset.logsScope;
      await loadEngineLogs({ level: 'all', scope: nextScope });
      return;
    }
    if (target.dataset.logsCopy) {
      const text = (state.engineLogs.entries || [])
        .map((e) => `${e.ts} [${String(e.level || 'info').toUpperCase()}] [${e.scope}] ${e.msg}${e.meta ? ' | ' + JSON.stringify(e.meta) : ''}`)
        .join('\n');
      try {
        await navigator.clipboard.writeText(text || state.engineLogs.log_file || '~/.supamec/logs/engine.log');
        toast(`已复制 ${(state.engineLogs.entries || []).length} 条诊断日志`, 'success');
      } catch {
        toast(`日志路径：${state.engineLogs.log_file || '~/.supamec/logs/engine.log'}`);
      }
      return;
    }

    // Pulse / Radar toggle
    if (target.id === 'btn-toggle-radar' || target.id === 'btn-radar-pill') {
      state.radarOpen = !state.radarOpen;
      renderPulseBar();
      if (state.radarOpen) renderRadarPanel();
      return;
    }

    if (target.id === 'btn-enter-live-meeting') {
      await switchView('meeting');
      return;
    }

    if (target.id === 'btn-sync-now' || target.dataset.action === 'sync-all-radar') {
      toast('正在同步全部感官…');
      try {
        await apiJson('/api/radar/sync-all', { method: 'POST', body: '{}' });
        await loadBootstrap({ silent: true });
        renderAll();
        toast('已同步最新动态', 'success');
      } catch (err) {
        toast(`同步失败：${err.message}`, 'error');
      }
      return;
    }

    // Pause / Resume
    if (target.id === 'btn-pause-toggle' || target.id === 'btn-resume-notice') {
      const nextPaused = target.id === 'btn-resume-notice' ? false : !isAutonomyPaused();
      try {
        const res = await apiJson('/api/autonomy/pause', {
          method: 'POST',
          body: JSON.stringify({ paused: nextPaused }),
        });
        if (res?.autonomy) {
          state.autonomy = { ...state.autonomy, ...res.autonomy };
        } else {
          state.autonomy.paused = nextPaused;
          state.autonomy.preset = nextPaused ? 'ask_all' : 'balanced';
        }
        renderAll();
        toast(nextPaused ? '已暂停自动代办，全部改为先问你' : '已恢复自动守护', 'success');
      } catch (err) {
        toast(`切换失败：${err.message}`, 'error');
      }
      return;
    }

    // Live Feishu Message Transparency Stream filters & 1-click Force-Process
    if (target.dataset.liveFeedFilter) {
      state.liveFeedFilter = target.dataset.liveFeedFilter;
      renderLiveFeishuFeedSlotOnly();
      return;
    }
    if (target.dataset.forceProcessSignal) {
      await forceProcessSignal(target.dataset.forceProcessSignal);
      return;
    }

    // Radar tabs & 1-click feedback
    if (target.dataset.radarTab) {
      state.radarTab = target.dataset.radarTab;
      renderRadarPanel();
      return;
    }

    if (target.dataset.radarFeedback) {
      const action = target.dataset.radarFeedback;
      const chatId = target.dataset.chatId;
      const chatName = target.dataset.chatName || '';
      try {
        const res = await apiJson('/api/radar/feedback', {
          method: 'POST',
          body: JSON.stringify({ chat_id: chatId, chat_name: chatName, action }),
        });
        if (Array.isArray(res.traits)) state.profileTraits = res.traits;
        toast(res.summary || (action === 'unmute' ? '以后不再挡掉该群' : '已静默挡掉该群'), 'success');
        if (state.radarOpen) renderRadarPanel();
        if (state.view === 'home') renderLiveFeishuFeedSlotOnly();
      } catch (err) {
        toast(`调教失败：${err.message}`, 'error');
      }
      return;
    }

    // Tracking & Memory filters
    if (target.dataset.trackFilter) {
      state.trackingFilter = target.dataset.trackFilter;
      renderStage();
      return;
    }
    if (target.dataset.memoryTab) {
      state.memoryTab = target.dataset.memoryTab;
      renderStage();
      return;
    }

    // Interactive Memory Chip inspect / exclude / permanent delete + rethink
    if (target.dataset.openEvidenceMemory !== undefined) {
      await openEvidenceMemory(
        target.dataset.openEvidenceMemory,
        target.dataset.evidenceTitle || '',
        target.dataset.evidenceMatter || '',
      );
      return;
    }
    if (target.dataset.excludeEvidence) {
      const idx = Number(target.dataset.evidenceIdx);
      await excludeMatterEvidence(target.dataset.excludeEvidence, {
        index: Number.isInteger(idx) ? idx : undefined,
        sourceId: target.dataset.evidenceSource || '',
        title: target.dataset.evidenceTitle || '',
      });
      return;
    }
    if (target.dataset.purgeExcludedMemory) {
      await excludeMatterEvidence(target.dataset.purgeExcludedMemory, {
        sourceId: target.dataset.sourceId || '',
        deleteSource: true,
        rethink: true,
      });
      return;
    }
    if (target.dataset.dismissExcludedBanner) {
      state.excludedBanner.delete(target.dataset.dismissExcludedBanner);
      renderStage();
      if (state.drawerOpen) renderDrawer();
      return;
    }

    // Inline Agent Rethink actions
    if (target.dataset.toggleRethink) {
      const mid = target.dataset.toggleRethink;
      const cur = state.rethinkState.get(mid) || { open: false, text: '', loading: false };
      state.rethinkState.set(mid, { ...cur, open: !cur.open });
      renderStage();
      if (!cur.open) {
        setTimeout(() => {
          document.querySelector(`[data-rethink-input="${CSS.escape(mid)}"]`)?.focus();
        }, 20);
      }
      return;
    }
    if (target.dataset.fillRethink) {
      const mid = target.dataset.fillRethink;
      const preset = target.dataset.presetText || '';
      state.rethinkState.set(mid, { open: true, text: preset, loading: false });
      renderStage();
      setTimeout(() => {
        document.querySelector(`[data-rethink-input="${CSS.escape(mid)}"]`)?.focus();
      }, 20);
      return;
    }
    if (target.dataset.submitRethink) {
      const mid = target.dataset.submitRethink;
      const cur = state.rethinkState.get(mid);
      await rethinkMatter(mid, cur?.text || '');
      return;
    }
    if (target.dataset.quickRethink) {
      await rethinkMatter(target.dataset.quickRethink, '');
      return;
    }

    // Matter actions
    if (target.dataset.matterApprove) {
      await approveMatter(target.dataset.matterApprove);
      return;
    }
    if (target.dataset.drawerApprove) {
      const txt = $('#drawer-matter-draft')?.value ?? null;
      await approveMatter(target.dataset.drawerApprove, txt);
      return;
    }
    if (target.dataset.matterEdit) {
      const id = target.dataset.matterEdit;
      const m = state.matters.get(id);
      const cur = state.draftEdits.get(id);
      if (cur?.editing) state.draftEdits.set(id, { editing: false, text: cur.text });
      else state.draftEdits.set(id, { editing: true, text: cur?.text ?? m?.draft_text ?? '' });
      renderStage();
      if (state.drawerOpen) renderDrawer();
      if (!cur?.editing) {
        setTimeout(() => {
          document.querySelector(`[data-draft-input="${CSS.escape(id)}"]`)?.focus();
        }, 20);
      }
      return;
    }
    if (target.dataset.matterDismiss) {
      await dismissMatter(target.dataset.matterDismiss);
      return;
    }
    if (target.dataset.askFirstMatter) {
      const m = state.matters.get(target.dataset.askFirstMatter);
      if (m) {
        try {
          await apiJson('/api/autonomy/tune', {
            method: 'POST',
            body: JSON.stringify({
              direction: 'ask_first',
              scope_hint: `${m.sender_name || m.origin_title}的常规消息`,
              target_chat_id: m.origin_session_key?.startsWith('lark:') ? m.origin_session_key.slice(5) : undefined,
              target_sender_name: m.sender_name || undefined,
            }),
          });
          toast('已记住：下次这类先问你', 'success');
        } catch (err) {
          toast(`设置失败：${err.message}`, 'error');
        }
      }
      return;
    }
    if (target.dataset.undoLedger) {
      await undoLedger(target.dataset.undoLedger);
      return;
    }
    if (target.dataset.openCorrection) {
      openCorrectionModal(target.dataset.openCorrection);
      return;
    }

    // Watcher op
    if (target.dataset.watcherOp && target.dataset.watcherId) {
      try {
        const res = await apiJson(`/api/watchers/${encodeURIComponent(target.dataset.watcherId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ op: target.dataset.watcherOp }),
        });
        if (Array.isArray(res?.watchers)) state.liveWatchers = res.watchers;
        else await loadBootstrap({ silent: true });
        renderAll();
        toast(target.dataset.watcherOp === 'done' ? '已标记闭环' : '已更新追踪状态', 'success');
      } catch (err) {
        toast(`操作失败：${err.message}`, 'error');
      }
      return;
    }

    // Knowledge actions
    if (target.dataset.drawerNode && target.dataset.sourceId) {
      const sid = target.dataset.sourceId;
      const nid = target.dataset.drawerNode;
      state.drawerPayload = { sourceId: sid, nodeId: nid };
      await loadKnowledgeNodeExcerpt(sid, nid);
      renderDrawer();
      return;
    }
    if (target.dataset.relearnKnowledge) {
      const sid = target.dataset.relearnKnowledge;
      target.disabled = true;
      target.textContent = '⏳ 正在深度学习…';
      try {
        await apiJson(`/api/knowledge/${encodeURIComponent(sid)}/relearn`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        toast('已启动全仓深度架构学习，可在记忆页查看实时进度', 'success');
      } catch (err) {
        toast(`重新学习失败：${err.message}`, 'error');
        target.disabled = false;
        target.textContent = '🔄 重新深度学习';
      }
      return;
    }
    if (target.dataset.deleteKnowledge) {
      const sid = target.dataset.deleteKnowledge;
      try {
        await apiJson(`/api/knowledge/${encodeURIComponent(sid)}`, { method: 'DELETE' });
        closeDrawer();
        await loadKnowledgeList();
        renderAll();
        toast('已从记忆中删除', 'success');
      } catch (err) {
        toast(`删除失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.ignoreKnowledge) {
      try {
        await apiJson('/api/knowledge/ignore', {
          method: 'POST',
          body: JSON.stringify({
            pattern: target.dataset.ignoreKnowledge,
            delete_source_id: target.dataset.deleteSource || undefined,
          }),
        });
        closeDrawer();
        await loadKnowledgeList();
        renderAll();
        toast('已设为不再自动学此类资料', 'success');
      } catch (err) {
        toast(`设置失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.deleteTrait) {
      try {
        const res = await apiJson(`/api/memory/profile/${encodeURIComponent(target.dataset.deleteTrait)}`, {
          method: 'DELETE',
        });
        state.profileTraits = res.traits || [];
        renderStage();
        toast('已删除该条个人记忆', 'success');
      } catch (err) {
        toast(`删除失败：${err.message}`, 'error');
      }
      return;
    }

    // Settings actions
    if (target.dataset.setPreset) {
      try {
        const res = await apiJson('/api/autonomy/preset', {
          method: 'POST',
          body: JSON.stringify({ preset: target.dataset.setPreset }),
        });
        if (res?.autonomy) {
          state.autonomy = { ...state.autonomy, ...res.autonomy };
        } else {
          state.autonomy.preset = target.dataset.setPreset;
          state.autonomy.paused = target.dataset.setPreset === 'ask_all';
        }
        renderAll();
        toast('已切换默契度模式', 'success');
      } catch (err) {
        toast(`切换失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.flipRule) {
      try {
        const res = await apiJson('/api/autonomy/tune', {
          method: 'POST',
          body: JSON.stringify({
            id: target.dataset.flipRule,
            direction: target.dataset.nextDir,
            scope_hint: target.dataset.scope,
          }),
        });
        if (res?.autonomy) state.autonomy = { ...state.autonomy, ...res.autonomy };
        else await loadSettingsData();
        renderStage();
        toast('已切换该条习惯', 'success');
      } catch (err) {
        toast(`切换失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.deleteRule) {
      try {
        const res = await apiJson(`/api/autonomy/rules/${encodeURIComponent(target.dataset.deleteRule)}`, {
          method: 'DELETE',
        });
        if (res?.autonomy) state.autonomy = { ...state.autonomy, ...res.autonomy };
        else await loadSettingsData();
        renderStage();
        toast('已删除该条习惯', 'success');
      } catch (err) {
        toast(`删除失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.toggleConnector) {
      try {
        const res = await apiJson(`/api/connectors/${encodeURIComponent(target.dataset.toggleConnector)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: target.dataset.nextEnabled === 'true' }),
        });
        if (Array.isArray(res?.connectors)) state.connectors = res.connectors;
        else await loadBootstrap({ silent: true });
        renderAll();
        toast('已更新感官状态', 'success');
      } catch (err) {
        toast(`更新失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.selectMd) {
      const f = state.memoryFiles.find((x) => x.name === target.dataset.selectMd);
      if (f) {
        state.selectedMemoryFile = f.name;
        state.memoryDraft = f.content || '';
        state.memoryDirty = false;
        renderStage();
      }
      return;
    }
    if (target.id === 'btn-save-raw-md') {
      try {
        await apiJson('/api/memory', {
          method: 'POST',
          body: JSON.stringify({ file: state.selectedMemoryFile, content: state.memoryDraft }),
        });
        state.memoryDirty = false;
        await loadSettingsData();
        renderStage();
        toast('已保存明文文件', 'success');
      } catch (err) {
        toast(`保存失败：${err.message}`, 'error');
      }
      return;
    }

    // Coding & Meeting actions
    if (target.dataset.action === 'open-coding-modal') {
      openCodingModal(target.dataset.prefillPrompt || '');
      return;
    }
    if (target.dataset.spawnCodingFromMatter) {
      const m = state.matters.get(target.dataset.spawnCodingFromMatter);
      openCodingModal(m ? `排查并处理「${m.title}」：${m.judgment || m.draft_text || ''}` : '');
      return;
    }
    if (target.dataset.selectCoding) {
      state.codingSessionKey = target.dataset.selectCoding;
      await loadSessionDetail(state.codingSessionKey);
      renderStage();
      return;
    }
    if (target.dataset.openTerminal) {
      openInMacTerminal({ repo: target.dataset.openTerminal, thread: target.dataset.codexThread || '' });
      return;
    }
    if (target.dataset.draftPr) {
      const sk = target.dataset.draftPr;
      toast('正在让研发分身整理并准备 Draft PR…');
      try {
        await apiJson(`/api/sessions/${encodeURIComponent(sk)}/message`, {
          method: 'POST',
          body: JSON.stringify({ mode: 'whisper', text: '请先运行关键测试确认通过，然后整理改动摘要准备发起 Draft PR。' }),
        });
        await loadSessionDetail(sk);
        renderStage();
        toast('已通知研发分身准备 Draft PR', 'success');
      } catch (err) {
        toast(`发起失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'start-manual-meeting') {
      try {
        const res = await apiJson('/api/sessions/open', {
          method: 'POST',
          body: JSON.stringify({ kind: 'meeting', title: '即时会议参谋' }),
        });
        if (res.meeting_id) {
          state.activeMeetingId = res.meeting_id;
          state.meetingSessionKey = `meeting:${res.meeting_id}`;
        }
        await loadBootstrap({ silent: true });
        await switchView('meeting');
      } catch (err) {
        toast(`开启会议失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.meetingCtrl && target.dataset.meetingId) {
      try {
        await apiJson(`/api/meetings/${encodeURIComponent(target.dataset.meetingId)}/control`, {
          method: 'POST',
          body: JSON.stringify({ action: target.dataset.meetingCtrl }),
        });
        await loadBootstrap({ silent: true });
        renderStage();
        toast('已更新会议状态', 'success');
      } catch (err) {
        toast(`会议控制失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'toggle-teleprompter') {
      state.teleprompter = !state.teleprompter;
      $('#app')?.setAttribute('data-teleprompter', String(state.teleprompter));
      renderStage();
      return;
    }

    // v5 Overhaul actions: LarkChatOps, Matter reconcile, Repo Opt-In, Feishu Minutes, Codex Cleanup
    if (target.dataset.copyText) {
      try {
        await navigator.clipboard.writeText(target.dataset.copyText);
        toast('已复制登录命令到剪贴板，请在终端粘贴执行并扫码', 'success');
      } catch {
        toast('复制失败，请手动选中命令复制', 'error');
      }
      return;
    }
    if (target.dataset.action === 'check-lark-login') {
      toast('正在检测个人飞书扫码登录状态…');
      try {
        const res = await apiJson('/api/lark-chat/check-login', { method: 'POST', body: '{}' });
        if (res?.status) state.larkChatOps = res.status;
        renderStage();
        if (res?.status?.hasLogin) {
          toast('🟢 个人飞书实时通道已就绪！', 'success');
        } else {
          toast('暂未检测到登录态，请先在终端完成一次扫码', 'error');
        }
      } catch (err) {
        toast(`检测失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'reconcile-matters') {
      try {
        const res = await apiJson('/api/matters/reconcile', { method: 'POST', body: '{}' });
        await loadBootstrap({ silent: true });
        renderAll();
        toast(
          `校验完成：自动清理 ${res.dismissedReplied || 0} 条已回复卡片，合并 ${res.deduplicated || 0} 条重复卡片`,
          'success',
        );
      } catch (err) {
        toast(`校验失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'refresh-repo-candidates') {
      state.repoCandidatesLoaded = false;
      renderStage();
      await loadRepoCandidates();
      renderStage();
      toast(`已发现 ${state.repoCandidates.length} 个本地 Git 仓库（仅列表，未入库）`, 'success');
      return;
    }
    if (target.dataset.action === 'learn-selected-repos') {
      const repoPaths = Array.from(state.selectedRepoPaths);
      if (repoPaths.length === 0) return;
      try {
        await apiJson('/api/knowledge/repos/learn', {
          method: 'POST',
          body: JSON.stringify({ repoPaths, scope: 'work' }),
        });
        state.selectedRepoPaths.clear();
        toast(`已启动深度学习 ${repoPaths.length} 个已授权仓库，实时进度见上方 loading 条`, 'success');
        await loadRepoCandidates();
        renderStage();
      } catch (err) {
        toast(`启动学习失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.ignoreRepo) {
      try {
        await apiJson('/api/knowledge/repos/ignore', {
          method: 'POST',
          body: JSON.stringify({
            repoPath: target.dataset.ignoreRepo,
            name: target.dataset.ignoreRepoName || '',
          }),
        });
        state.selectedRepoPaths.delete(target.dataset.ignoreRepo);
        await loadRepoCandidates();
        renderStage();
        toast('已隐藏该仓库，不会参与学习', 'success');
      } catch (err) {
        toast(`操作失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'sync-feishu-minutes') {
      state.syncingMinutes = true;
      renderStage();
      try {
        const res = await apiJson('/api/minutes/sync-vc', {
          method: 'POST',
          body: JSON.stringify({ lookbackHours: 48 }),
        });
        if (Array.isArray(res?.records)) state.feishuMinutes = res.records;
        toast(
          res.synced?.length > 0
            ? `✅ 已同步 ${res.synced.length} 场飞书官方会议纪要并沉淀进记忆`
            : '最近 48 小时暂无新的飞书会议纪要',
          'success',
        );
      } catch (err) {
        toast(`同步会议纪要失败：${err.message}`, 'error');
      } finally {
        state.syncingMinutes = false;
        renderChrome();
        renderStage();
      }
      return;
    }
    if (target.dataset.action === 'codex-cleanup-scan' || target.dataset.action === 'codex-cleanup-run') {
      const dryRun = target.dataset.action === 'codex-cleanup-scan';
      try {
        const res = await apiJson('/api/codex/cleanup', {
          method: 'POST',
          body: JSON.stringify({ dryRun }),
        });
        state.codexCleanupReport = res.report || null;
        renderStage();
        if (dryRun) {
          toast(`扫描完成：发现 ${res.report?.matchedFiles ?? 0} 个旧版污染会话文件`, 'success');
        } else {
          toast(`✅ 已安全清理 ${res.report?.deletedFiles ?? 0} 个污染会话文件`, 'success');
        }
      } catch (err) {
        toast(`Codex 清理失败：${err.message}`, 'error');
      }
      return;
    }

    // Briefing, Smart Paste, Inline Turn, External Links
    if (target.dataset.action === 'generate-briefing') {
      toast('正在整理今日简报…');
      try {
        const res = await apiJson('/api/briefing', { method: 'POST', body: '{}' });
        state.inlineTurn = {
          prompt: '整理今日简报',
          reply: res.summary || res.briefing || '今日简报已整理完成。',
          entities: [],
          loading: false,
        };
        renderInlineTurn();
      } catch (err) {
        toast(`简报生成失败：${err.message}`, 'error');
      }
      return;
    }
    if (target.dataset.action === 'close-inline-turn') {
      state.inlineTurn = null;
      renderInlineTurn();
      return;
    }
    if (target.dataset.action === 'smart-paste-ingest' && state.smartPaste) {
      const txt = state.smartPaste.text;
      state.smartPaste = null;
      $('#global-command-input').value = '';
      renderSmartPaste();
      await submitQuickKnowledge(txt);
      return;
    }
    if (target.dataset.action === 'smart-paste-dismiss') {
      state.smartPaste = null;
      renderSmartPaste();
      return;
    }
    if (target.dataset.openUrl) {
      openExternalUrl(target.dataset.openUrl);
      return;
    }
    if (target.dataset.openFeishu) {
      await openFeishuFocus(target.dataset.openFeishu, target.dataset.feishuTitle || '');
      return;
    }
    if (target.dataset.action === 'close-drawer') {
      closeDrawer();
      return;
    }

    // Open Modals & Theme
    if (target.id === 'btn-open-cmd') {
      openCmdPalette();
      return;
    }
    if (target.id === 'btn-close-cmd') {
      closeCmdPalette();
      return;
    }
    if (target.id === 'btn-close-coding' || target.id === 'btn-cancel-coding') {
      closeCodingModal();
      return;
    }
    if (target.id === 'btn-close-correction' || target.id === 'btn-cancel-correction') {
      closeCorrectionModal();
      return;
    }
    if (target.id === 'btn-theme-toggle') {
      const next = state.theme === 'dark' ? 'light' : 'dark';
      state.theme = next;
      document.documentElement.dataset.theme = next;
      localStorage.setItem('supamec_theme', next);
      toast(next === 'dark' ? '已切换深色主题' : '已切换浅色主题');
      return;
    }
    if (target.dataset.cmdExec) {
      const act = target.dataset.cmdExec;
      closeCmdPalette();
      if (act.startsWith('nav:')) await switchView(act.slice(4));
      else if (act === 'open-coding') openCodingModal();
      else if (act.startsWith('matter:')) await openMatterFocus(act.slice(7));
      else if (act.startsWith('tracking:')) await openTrackingFocus(act.slice(9));
      else if (act.startsWith('knowledge:')) await openKnowledgeFocus(act.slice(10));
      return;
    }

    // Card / Row focus opens Unified Drawer
    if (target.dataset.openKnowledge) {
      await openKnowledgeFocus(target.dataset.openKnowledge, target.dataset.nodeId || null);
      return;
    }
    if (target.dataset.openMatter) {
      await openMatterFocus(target.dataset.openMatter);
      return;
    }
    if (target.dataset.openTracking) {
      await openTrackingFocus(target.dataset.openTracking);
      return;
    }
  });

  // Backdrops close modals
  $('#cmd-backdrop')?.addEventListener('click', closeCmdPalette);
  $('#coding-backdrop')?.addEventListener('click', closeCodingModal);
  $('#correction-backdrop')?.addEventListener('click', closeCorrectionModal);

  // Input listeners (preserving input focus on search!)
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'memory-search-input') {
      state.memorySearch = t.value;
      const slot = $('#memory-cards-slot');
      if (slot) slot.innerHTML = state.memoryTab === 'me' ? renderAboutMeSection() : renderKnowledgeCardsSection();
      else renderStage();
    } else if (t.id === 'cmd-search-input') {
      renderCmdResults(t.value);
    } else if (t.dataset?.draftInput) {
      state.draftEdits.set(t.dataset.draftInput, { editing: true, text: t.value });
    } else if (t.dataset?.wbGoalMatter) {
      state.wbGoalDraft.set(t.dataset.wbGoalMatter, t.value);
    } else if (t.id === 'wb-composer-input') {
      t.style.height = 'auto';
      t.style.height = `${Math.min(110, t.scrollHeight)}px`;
    } else if (t.dataset?.rethinkInput) {
      const mid = t.dataset.rethinkInput;
      const prev = state.rethinkState.get(mid) || { open: true, text: '', loading: false };
      state.rethinkState.set(mid, { ...prev, open: true, text: t.value });
    } else if (t.id === 'raw-md-textarea') {
      state.memoryDraft = t.value;
      state.memoryDirty = true;
      const saveBtn = $('#btn-save-raw-md');
      if (saveBtn) saveBtn.disabled = false;
    } else if (t.id === 'global-command-input') {
      t.style.height = 'auto';
      t.style.height = `${Math.min(120, t.scrollHeight)}px`;
      state.smartPaste = detectSmartPaste(t.value);
      renderSmartPaste();
    }
  });

  // Checkbox toggles: Opt-In Repo Learning + Post-Approve Plan Steps
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t?.dataset?.toggleRepo) {
      const rp = t.dataset.toggleRepo;
      if (t.checked) state.selectedRepoPaths.add(rp);
      else state.selectedRepoPaths.delete(rp);
      renderStage();
      return;
    }
    if (t?.dataset?.providerModelSelect) {
      state.providersState.draftModels[t.dataset.providerModelSelect] = t.value;
      return;
    }
    if (t?.dataset?.taskAutopilotSelect) {
      void setTaskAutopilotMode(t.dataset.taskAutopilotSelect, t.value);
      return;
    }
    if (t?.dataset?.taskStageSelect) {
      void updateTaskStage(t.dataset.taskStageSelect, t.value);
      return;
    }
    if (t?.dataset?.checkTaskStep && t?.dataset?.stepId) {
      void toggleTaskStep(t.dataset.checkTaskStep, t.dataset.stepId);
      return;
    }
    if (t?.dataset?.toggleAlsoInvestigate) {
      const mid = t.dataset.toggleAlsoInvestigate;
      if (t.checked) state.wbAlsoInvestigate.add(mid);
      else state.wbAlsoInvestigate.delete(mid);
      return;
    }
    if (t?.dataset?.togglePlanStep && t?.dataset?.stepId) {
      const mid = t.dataset.togglePlanStep;
      const sid = t.dataset.stepId;
      const m = state.matters.get(mid);
      if (m) {
        const set = getSelectedPlanStepIds(m);
        if (t.checked) set.add(sid);
        else set.delete(sid);
        renderStage();
        if (state.drawerOpen) renderDrawer();
      }
    }
  });

  // Submit listeners
  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form) return;
    e.preventDefault();

    if (form.id === 'voice-config-form') {
      const appId = $('#voice-volc-appid')?.value?.trim() || '';
      const token = $('#voice-volc-token')?.value?.trim() || '';
      const autoUpload = Boolean($('#voice-auto-minutes')?.checked);
      try {
        const res = await apiJson('/api/voice/config', {
          method: 'POST',
          body: JSON.stringify({
            ...(appId ? { volcAppId: appId } : {}),
            ...(token ? { volcAccessToken: token } : {}),
            ...(appId && token ? { engine: 'volcengine_seed_asr' } : {}),
            autoUploadToFeishuMinutes: autoUpload,
          }),
        });
        if (res?.voiceStatus) state.voiceStatus = res.voiceStatus;
        renderStage();
        toast('语音与飞书纪要配置已保存', 'success');
      } catch (err) {
        toast(`保存失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.id === 'global-command-form') {
      const inp = $('#global-command-input');
      const val = inp?.value || '';
      if (!val.trim()) return;
      inp.value = '';
      inp.style.height = 'auto';
      await submitGlobalCommand(val);
      return;
    }

    if (form.id === 'quick-track-form') {
      const inp = $('#quick-track-input');
      const val = inp?.value || '';
      if (!val.trim()) return;
      inp.value = '';
      await submitQuickTrack(val);
      return;
    }

    if (form.id === 'quick-memory-form') {
      const inp = $('#quick-memory-input');
      const val = inp?.value || '';
      if (!val.trim()) return;
      inp.value = '';
      await submitQuickKnowledge(val);
      return;
    }

    if (form.id === 'add-trait-form') {
      const sec = $('#add-trait-section')?.value || 'style';
      const inp = $('#add-trait-input');
      const text = inp?.value?.trim() || '';
      if (!text) return;
      inp.value = '';
      try {
        const res = await apiJson('/api/memory/profile', {
          method: 'POST',
          body: JSON.stringify({ section: sec, text }),
        });
        state.profileTraits = res.traits || [];
        renderStage();
        toast('已记住这条个人习惯', 'success');
      } catch (err) {
        toast(`保存失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.id === 'drawer-chat-form') {
      const sk = form.dataset.sessionKey || 'chief';
      const hint = form.dataset.contextHint || '';
      const inp = $('#drawer-chat-input');
      const val = inp?.value?.trim() || '';
      if (!val) return;
      inp.value = '';
      toast('分身正在思考回复…');
      try {
        await apiJson(`/api/sessions/${encodeURIComponent(sk)}/message`, {
          method: 'POST',
          body: JSON.stringify({ mode: 'whisper', text: `${hint}${val}`, via: 'web' }),
        });
        await loadSessionDetail(sk);
        await loadBootstrap({ silent: true });
        renderDrawer();
      } catch (err) {
        toast(`发送失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.dataset?.addStepForm) {
      const mid = form.dataset.addStepForm;
      const inp = form.querySelector('.wb-add-step-input');
      const val = inp?.value?.trim() || '';
      if (!val) return;
      inp.value = '';
      await addTaskSteps(mid, [{ title: val, detail: val }]);
      return;
    }

    if (form.id === 'wb-composer-form') {
      const sk = form.dataset.sessionKey || 'chief';
      const mid = form.dataset.matterId || '';
      const inp = $('#wb-composer-input');
      const val = inp?.value?.trim() || '';
      if (!val) return;
      inp.value = '';
      inp.style.height = 'auto';

      const isRunning =
        form.dataset.isRunning === '1' ||
        state.wbPendingSessions.has(sk) ||
        state.activeLanes.some((l) => l.session_key === sk);
      if (isRunning) {
        try {
          await apiJson(`/api/sessions/${encodeURIComponent(sk)}/steer`, {
            method: 'POST',
            body: JSON.stringify({ text: val }),
          });
          toast('⚡ 已实时注入纠偏指令，运行中的 Agent 将立刻采纳', 'success');
        } catch (err) {
          toast(`插话注入失败：${err.message}`, 'error');
        }
        return;
      }

      // v7.0 Q1 + Q2: Optimistic instant message bubble + Partner Mode deep engineering response!
      const optList = state.wbOptimisticMsgs.get(sk) || [];
      optList.push({ id: `opt_${Date.now()}`, text: val, created_at: Date.now() });
      state.wbOptimisticMsgs.set(sk, optList);
      state.wbPendingSessions.add(sk);
      state.wbTracesBySession.delete(sk);
      const selM = mid ? state.matters.get(mid) : null;
      const chatSlot = $('#wb-chat-stream-slot');
      if (chatSlot && selM) {
        chatSlot.innerHTML = renderWorkbenchChatStreamInner(selM);
        scrollWorkbenchChatToBottom();
      }

      try {
        const res = await apiJson(`/api/sessions/${encodeURIComponent(sk)}/message`, {
          method: 'POST',
          body: JSON.stringify({
            mode: 'whisper',
            text: val,
            partner_mode: true,
            matter_id: mid || undefined,
            via: 'web',
          }),
        });
        if (res?.matter) state.matters.set(res.matter.id, res.matter);
        state.wbOptimisticMsgs.delete(sk);
        state.wbPendingSessions.delete(sk);
        await loadSessionDetail(sk);
        await loadBootstrap({ silent: true });
        const dp = $('#wb-detail-pane');
        if (dp && state.view === 'home') {
          dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
          scrollWorkbenchChatToBottom();
        }
      } catch (err) {
        state.wbOptimisticMsgs.delete(sk);
        state.wbPendingSessions.delete(sk);
        toast(`发送失败：${err.message}`, 'error');
        const dp = $('#wb-detail-pane');
        if (dp && state.view === 'home') dp.innerHTML = renderWorkbenchDetailInner(state.wbSelected);
      }
      return;
    }

    if (form.id === 'coding-task-form') {
      const kind = state.newTaskKind || 'investigate';
      const repoRaw = $('#coding-repo-input')?.value?.trim() || '';
      const targetName = $('#new-task-target-input')?.value?.trim() || undefined;
      const prompt = $('#coding-prompt-input')?.value?.trim() || '';
      if (!prompt) return;
      const repos = repoRaw
        ? repoRaw
            .split(/[,，\s]+/)
            .map((x) => x.trim())
            .filter(Boolean)
        : undefined;
      closeCodingModal();
      const startMsg =
        kind === 'worktree_fix'
          ? '⌨️ 正在创建隔离 Git Worktree 研发分身…'
          : kind === 'watcher'
            ? '🔭 正在挂起追踪盯盘…'
            : '🔍 正在派出只读排查 Agent…';
      toast(startMsg);
      try {
        const res = await apiJson('/api/tasks/create', {
          method: 'POST',
          body: JSON.stringify({ kind, prompt, repos, target_name: targetName }),
        });
        if (res?.matter?.id) {
          state.matters.set(res.matter.id, res.matter);
          state.wbTab = 'running';
          state.wbSelected = { kind: 'matter', id: res.matter.id };
        } else if (res?.session?.session_key) {
          state.sessions.set(res.session.session_key, res.session);
          state.codingSessionKey = res.session.session_key;
          state.wbTab = 'running';
          state.wbSelected = { kind: 'worktree', id: res.session.session_key };
        } else if (res?.watcher?.id) {
          state.wbTab = 'running';
          state.wbSelected = { kind: 'watcher', id: res.watcher.id };
        }
        await loadBootstrap({ silent: true });
        await switchView('home');
        toast(
          kind === 'worktree_fix'
            ? '⌨️ 隔离区写代码分身已启动'
            : kind === 'watcher'
              ? '🔭 已加入追踪盯盘'
              : '🔍 只读排查 Agent 已派出',
          'success',
        );
      } catch (err) {
        toast(`启动失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.id === 'coding-reply-form') {
      const sk = form.dataset.sessionKey;
      const inp = $('#coding-reply-input');
      const val = inp?.value?.trim() || '';
      if (!sk || !val) return;
      inp.value = '';
      toast('正在发送研发指令…');
      try {
        await apiJson(`/api/sessions/${encodeURIComponent(sk)}/message`, {
          method: 'POST',
          body: JSON.stringify({ mode: 'whisper', text: val, via: 'web' }),
        });
        await loadSessionDetail(sk);
        renderStage();
      } catch (err) {
        toast(`发送失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.id === 'meeting-ask-form') {
      const mid = form.dataset.meetingId;
      const inp = $('#meeting-ask-input');
      const val = inp?.value?.trim() || '';
      if (!mid || !val) return;
      inp.value = '';
      toast('分身正在会中查证…');
      try {
        await apiJson(`/api/meetings/${encodeURIComponent(mid)}/ask`, {
          method: 'POST',
          body: JSON.stringify({ question: val }),
        });
        await loadMeetingData(mid);
        renderStage();
      } catch (err) {
        toast(`提问失败：${err.message}`, 'error');
      }
      return;
    }

    if (form.id === 'correction-form') {
      const mid = $('#correction-matter-id')?.value;
      const text = $('#correction-input')?.value?.trim();
      if (!mid || !text) return;
      closeCorrectionModal();
      try {
        await apiJson(`/api/matters/${encodeURIComponent(mid)}/act`, {
          method: 'POST',
          body: JSON.stringify({ action: 'followup_correction', correction_text: text, via: 'web' }),
        });
        toast('已补发更正消息', 'success');
        await loadBootstrap({ silent: true });
        renderAll();
      } catch (err) {
        toast(`补发失败：${err.message}`, 'error');
      }
    }
  });

  // Enter submits global command & drawer chat (Shift+Enter inserts newline)
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('#cmd-modal')?.classList.contains('hidden')) openCmdPalette();
      else closeCmdPalette();
      return;
    }
    if (e.key === 'Escape') {
      if (!$('#cmd-modal')?.classList.contains('hidden')) return closeCmdPalette();
      if (!$('#coding-modal')?.classList.contains('hidden')) return closeCodingModal();
      if (!$('#correction-modal')?.classList.contains('hidden')) return closeCorrectionModal();
      if (state.drawerOpen) return closeDrawer();
      if (state.radarOpen) {
        state.radarOpen = false;
        renderPulseBar();
      }
      return;
    }
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.isComposing &&
      e.target?.dataset?.rethinkInput
    ) {
      e.preventDefault();
      const mid = e.target.dataset.rethinkInput;
      void rethinkMatter(mid, e.target.value || '');
      return;
    }
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.isComposing &&
      (e.target?.id === 'global-command-input' ||
        e.target?.id === 'wb-composer-input' ||
        e.target?.id === 'drawer-chat-input' ||
        e.target?.id === 'coding-reply-input')
    ) {
      e.preventDefault();
      e.target.closest('form')?.requestSubmit();
    }
  });
}

// ============================================================================
// MACOS WKWEBVIEW BRIDGE & INIT
// ============================================================================

function setupDeepLinkHooks() {
  window.__ghostLarkOpenView = (viewName) => {
    void switchView(viewName);
  };
  window.__superAgentOpenView = window.__ghostLarkOpenView;

  window.__ghostLarkOpenSession = (sessionKey) => {
    if (!sessionKey || sessionKey === 'chief') {
      void switchView('home');
    } else if (sessionKey.startsWith('codex:')) {
      state.codingSessionKey = sessionKey;
      void switchView('coding');
    } else if (sessionKey.startsWith('meeting:')) {
      state.meetingSessionKey = sessionKey;
      void switchView('meeting');
    } else if (sessionKey.startsWith('topic:')) {
      void switchView('tracking').then(() => openTrackingFocus(sessionKey));
    } else if (sessionKey.startsWith('lark:')) {
      void openFeishuFocus(sessionKey.slice(5));
    }
  };
  window.__superAgentOpen = window.__ghostLarkOpenSession;
}

async function init() {
  if (window.webkit?.messageHandlers?.spyMac) {
    document.body.classList.add('is-mac-embedded');
  }
  const savedTheme = localStorage.getItem('supamec_theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    state.theme = savedTheme;
    document.documentElement.dataset.theme = savedTheme;
  }

  setupDeepLinkHooks();
  bindEvents();
  await loadBootstrap();
  connectSSE();

  // Apply URL hash deep-links (#view=tracking / #session=...)
  const hash = location.hash || '';
  if (hash.startsWith('#view=')) {
    void switchView(decodeURIComponent(hash.slice(6)));
  } else if (hash.startsWith('#session=')) {
    window.__ghostLarkOpenSession(decodeURIComponent(hash.slice(9)));
  }
}

void init();
