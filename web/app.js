// AIU-SPY zero-build stateless PWA renderer.
// All state is hydrated live from /api/* and synchronized via SSE /api/stream.

const TYPE_META = {
  ready: { icon: '✅', label: 'Ready', cls: 'type-ready' },
  choose: { icon: '🔀', label: 'Choose', cls: 'type-choose' },
  ask: { icon: '❓', label: 'Ask', cls: 'type-ask' },
  report: { icon: '🧾', label: 'Report', cls: 'type-report' },
};

const CHANNEL_LABELS = {
  interrupt: 'Interrupt',
  decide: 'Decide',
  digest: 'Digest',
  silent: 'Silent',
};

const OUTCOME_LABELS = {
  ok: '已执行',
  failed: '失败',
  unknown: '结果不确定',
  undone: '已撤销',
  partial_undone: '部分撤销',
};

const DEFAULT_EAR_ALERT = '系统音频无输入，请检查屏幕与系统音频录制权限';

const state = {
  tab: 'needs_you',
  showClosed: false,
  cards: new Map(),
  ledger: [],
  grants: [],
  attention: null,

  // P1-18: Per-meeting state isolation keyed by meeting_id
  activeMeetingId: null,
  meetingPinnedByUser: false,
  whispersByMeeting: new Map(),
  transcriptsByMeeting: new Map(),
  earStatusByMeeting: new Map(),
  globalEarAlert: null,
  teleprompter: false,

  badge: { needs_you: 0, fyi: 0, interrupt: 0, ear_alert: false },

  // P1-17: Drawer pinned revision + unsent form state keyed by `${thread_key}::${payload_sha}`
  openDrawerKey: null,
  drawerDisplayedSha: null,
  drawerSnapshot: null,
  drawerStalePending: false,
  unsentForms: new Map(),

  handoffLogs: new Map(),
  handoffBusy: new Set(),
  busyButtons: new Set(),
  sse: null,
  sseRetryMs: 1000,
  sseTimer: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(ts) {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatDate(ts) {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function toast(message, variant = 'info') {
  const container = $('#toast-container');
  const el = document.createElement('div');
  el.className = `toast ${variant === 'error' ? 'toast-error' : variant === 'success' ? 'toast-success' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 3400);
}

async function apiRequest(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, body };
}

async function apiJson(path, options = {}) {
  const { status, ok, body } = await apiRequest(path, options);
  if (!ok) {
    const msg = body?.error || body?.message || `HTTP ${status}`;
    const err = new Error(msg);
    err.status = status;
    err.body = body;
    throw err;
  }
  return body;
}

// MARK: - Per-meeting helpers (P1-18)

function whisperStableId(w) {
  if (w && w.id != null) return `id:${w.id}`;
  return `k:${w?.created_at || 0}|${w?.topic || ''}|${w?.text || ''}`;
}

function transcriptStableId(t) {
  if (t && t.id != null) return `id:${t.id}`;
  return `k:${t?.track || 'them'}|${t?.started_at || 0}|${t?.ended_at || 0}|${t?.text || ''}`;
}

function ensureMeetingEntry(meetingId) {
  if (!meetingId) return;
  if (!state.whispersByMeeting.has(meetingId)) state.whispersByMeeting.set(meetingId, []);
  if (!state.transcriptsByMeeting.has(meetingId)) state.transcriptsByMeeting.set(meetingId, []);
}

function mergeWhispers(meetingId, incomingList) {
  if (!meetingId || !Array.isArray(incomingList)) return;
  ensureMeetingEntry(meetingId);
  const existing = state.whispersByMeeting.get(meetingId);
  const byId = new Map();
  for (const w of existing) {
    byId.set(whisperStableId(w), w);
  }
  for (const w of incomingList) {
    if (!w) continue;
    const normalized = { ...w, meeting_id: w.meeting_id || meetingId };
    const key = whisperStableId(normalized);
    const prev = byId.get(key);
    byId.set(key, prev ? { ...prev, ...normalized } : normalized);
  }
  const merged = Array.from(byId.values()).sort((a, b) => {
    const diff = (b.created_at || 0) - (a.created_at || 0);
    if (diff !== 0) return diff;
    return (b.id || 0) - (a.id || 0);
  });
  if (merged.length > 200) merged.length = 200;
  state.whispersByMeeting.set(meetingId, merged);
}

function mergeTranscripts(meetingId, incomingList) {
  if (!meetingId || !Array.isArray(incomingList)) return;
  ensureMeetingEntry(meetingId);
  const existing = state.transcriptsByMeeting.get(meetingId);
  const byId = new Map();
  for (const t of existing) {
    byId.set(transcriptStableId(t), t);
  }
  for (const t of incomingList) {
    if (!t) continue;
    const normalized = { ...t, meeting_id: t.meeting_id || meetingId };
    const key = transcriptStableId(normalized);
    const prev = byId.get(key);
    byId.set(key, prev ? { ...prev, ...normalized } : normalized);
  }
  const merged = Array.from(byId.values()).sort((a, b) => {
    const diff = (a.started_at || 0) - (b.started_at || 0);
    if (diff !== 0) return diff;
    const endDiff = (a.ended_at || 0) - (b.ended_at || 0);
    if (endDiff !== 0) return endDiff;
    return (a.id || 0) - (b.id || 0);
  });
  if (merged.length > 500) merged.splice(0, merged.length - 500);
  state.transcriptsByMeeting.set(meetingId, merged);
}

function getKnownMeetingIds() {
  const ids = new Set();
  if (state.activeMeetingId) ids.add(state.activeMeetingId);
  for (const id of state.whispersByMeeting.keys()) ids.add(id);
  for (const id of state.transcriptsByMeeting.keys()) ids.add(id);
  for (const id of state.earStatusByMeeting.keys()) ids.add(id);
  return Array.from(ids);
}

function getActiveWhispers() {
  if (!state.activeMeetingId) return [];
  return state.whispersByMeeting.get(state.activeMeetingId) || [];
}

function getActiveTranscripts() {
  if (!state.activeMeetingId) return [];
  return state.transcriptsByMeeting.get(state.activeMeetingId) || [];
}

function getActiveEarAlertText() {
  if (state.activeMeetingId) {
    const cur = state.earStatusByMeeting.get(state.activeMeetingId);
    if (cur && !cur.ok) return cur.alert || DEFAULT_EAR_ALERT;
  }
  for (const status of state.earStatusByMeeting.values()) {
    if (status && !status.ok) return status.alert || DEFAULT_EAR_ALERT;
  }
  if (state.globalEarAlert) return state.globalEarAlert;
  if (state.badge?.ear_alert) return DEFAULT_EAR_ALERT;
  return null;
}

function noteIncomingMeetingId(meetingId) {
  if (!meetingId) return;
  ensureMeetingEntry(meetingId);
  if (!state.activeMeetingId || !state.meetingPinnedByUser) {
    state.activeMeetingId = meetingId;
  }
}

// MARK: - Unsent drawer form helpers (P1-17)

function getFormKey(threadKey, payloadSha) {
  return `${threadKey}::${payloadSha || ''}`;
}

function getSavedForm(threadKey, payloadSha) {
  return state.unsentForms.get(getFormKey(threadKey, payloadSha)) || null;
}

function ensureSavedForm(threadKey, payloadSha) {
  const key = getFormKey(threadKey, payloadSha);
  let form = state.unsentForms.get(key);
  if (!form) {
    form = {};
    state.unsentForms.set(key, form);
  }
  return form;
}

function hasUnsentEdits(card, payloadSha) {
  if (!card) return false;
  const form = getSavedForm(card.thread_key, payloadSha);
  if (!form) return false;
  const detail = card.detail || {};
  if (typeof form.draft === 'string' && form.draft !== (detail.draft ?? '')) return true;
  if (typeof form.spec_markdown === 'string' && form.spec_markdown !== (detail.spec_markdown ?? '')) return true;
  if (form.answers && Array.isArray(detail.questions)) {
    for (const q of detail.questions) {
      const baseline = q.answer ?? q.recommended ?? '';
      if (typeof form.answers[q.id] === 'string' && form.answers[q.id] !== baseline) {
        return true;
      }
    }
  }
  return false;
}

function clearSavedForm(threadKey, payloadSha) {
  state.unsentForms.delete(getFormKey(threadKey, payloadSha));
}

// MARK: - Undo helpers (P1-12)

function hasRemainingReversibleUndo(item) {
  if (!item) return false;
  if (!['ok', 'partial_undone', 'failed', 'unknown'].includes(item.outcome)) return false;
  return Array.isArray(item.undo) && item.undo.some((u) => u && !u.undone && !u.irreversible);
}

// MARK: - Badges & Rendering

function updateAppBadge(count) {
  const n = Math.max(0, Number(count) || 0);
  try {
    if (typeof navigator.setAppBadge === 'function') {
      if (n > 0) navigator.setAppBadge(n).catch(() => {});
      else if (typeof navigator.clearAppBadge === 'function') navigator.clearAppBadge().catch(() => {});
    }
  } catch {
    // Badging API unavailable
  }
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'SET_BADGE', count: n });
  }
}

function computeLocalBadgeCounts() {
  let needsYou = 0;
  let fyi = 0;
  let interrupt = 0;
  for (const card of state.cards.values()) {
    if (card.state !== 'open') continue;
    if (card.channel === 'interrupt') {
      needsYou += 1;
      interrupt += 1;
    } else if (card.channel === 'decide') {
      needsYou += 1;
    } else if (card.channel === 'digest') {
      fyi += 1;
    }
  }
  return { needs_you: needsYou, fyi, interrupt, ear_alert: Boolean(getActiveEarAlertText()) };
}

function renderBadges() {
  const local = computeLocalBadgeCounts();
  const needs = state.badge?.needs_you ?? local.needs_you;
  const fyi = state.badge?.fyi ?? local.fyi;
  const interrupt = state.badge?.interrupt ?? local.interrupt;

  const bNeeds = $('#badge-needs-you');
  bNeeds.textContent = String(needs);
  bNeeds.classList.toggle('hidden', needs <= 0);
  bNeeds.classList.toggle('interrupt', interrupt > 0);

  const bFyi = $('#badge-fyi');
  bFyi.textContent = String(fyi);
  bFyi.classList.toggle('hidden', fyi <= 0);

  const bSent = $('#badge-sent');
  bSent.textContent = String(state.ledger.length);
  bSent.classList.toggle('hidden', state.ledger.length <= 0);

  const activeWhispers = getActiveWhispers();
  const bMeeting = $('#badge-meeting');
  bMeeting.textContent = String(activeWhispers.length);
  bMeeting.classList.toggle('hidden', activeWhispers.length <= 0);

  updateAppBadge(needs);
}

function renderEarAlert() {
  const banner = $('#ear-alert-banner');
  const txt = $('#ear-alert-text');
  const alertText = getActiveEarAlertText();
  if (alertText) {
    txt.textContent = alertText;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function sortCards(cards) {
  const chanRank = { interrupt: 0, decide: 1, digest: 2, silent: 3 };
  const stateRank = { open: 0, done: 1, collapsed: 2 };
  return [...cards].sort((a, b) => {
    const sr = (stateRank[a.state] ?? 9) - (stateRank[b.state] ?? 9);
    if (sr !== 0) return sr;
    const cr = (chanRank[a.channel] ?? 9) - (chanRank[b.channel] ?? 9);
    if (cr !== 0) return cr;
    return (b.updated_at || 0) - (a.updated_at || 0);
  });
}

function renderCardHtml(card) {
  const meta = TYPE_META[card.type] || TYPE_META.ready;
  const lines = Array.isArray(card.lines) ? card.lines.slice(0, 5) : [];
  const buttons = Array.isArray(card.buttons) ? card.buttons.slice(0, 3) : [];
  const detail = card.detail || {};

  const badges = [];
  badges.push(`<span class="type-badge ${meta.cls}">${meta.icon} ${meta.label}</span>`);
  if (card.channel === 'interrupt') {
    badges.push(`<span class="pill pill-interrupt">⚡ Interrupt</span>`);
  } else if (detail.would_interrupt) {
    badges.push(`<span class="pill pill-interrupt">本应打断</span>`);
  }
  if (detail.merged_hits && detail.merged_hits > 1) {
    badges.push(`<span class="pill">+${detail.merged_hits} 已合并</span>`);
  }
  if (card.state === 'done') {
    const doneLabel =
      detail.last_outcome === 'failed'
        ? '执行失败 ✗'
        : detail.last_outcome === 'unknown'
          ? '结果不确定'
          : detail.last_outcome === 'partial_undone'
            ? '部分撤销'
            : detail.last_outcome === 'undone'
              ? '已撤销'
              : '已完成 ✓';
    const doneCls =
      detail.last_outcome === 'failed' || detail.last_outcome === 'unknown'
        ? 'pill-unknown'
        : detail.last_outcome === 'partial_undone'
          ? 'pill-interrupt'
          : 'pill-done';
    badges.push(`<span class="pill ${doneCls}">${doneLabel}</span>`);
  } else if (card.state === 'collapsed') {
    const reason = detail.collapse_reason ? ` · ${escapeHtml(detail.collapse_reason)}` : '';
    badges.push(`<span class="pill">已折叠${reason}</span>`);
  }
  if (detail.last_outcome === 'unknown' && card.state !== 'done') {
    badges.push(`<span class="pill pill-unknown">结果不确定</span>`);
  }

  const linesHtml = lines
    .map((line, idx) => {
      const isReason = idx === lines.length - 1 && String(line).startsWith('因为');
      return `<li class="card-line ${isReason ? 'line-reason' : ''}">${escapeHtml(line)}</li>`;
    })
    .join('');

  const buttonsHtml =
    card.state === 'open' && buttons.length > 0
      ? `<div class="card-actions">${buttons
          .map((btn) => {
            const isPrimary = Boolean(btn.primary || btn.style === 'primary');
            const isDanger = btn.style === 'danger';
            const cls = isPrimary ? 'btn btn-primary' : isDanger ? 'btn btn-danger' : 'btn';
            const busyKey = `${card.thread_key}::${btn.id}`;
            const disabled = state.busyButtons.has(busyKey) ? 'disabled' : '';
            return `<button type="button" class="${cls}" data-card-action="${escapeHtml(btn.action || 'execute')}" data-key="${escapeHtml(card.thread_key)}" data-sha="${escapeHtml(card.payload_sha || '')}" data-choice="${escapeHtml(btn.id)}" ${disabled}>${escapeHtml(btn.label)}</button>`;
          })
          .join('')}</div>`
      : '';

  const unknownHtml =
    detail.last_outcome === 'unknown'
      ? `<div class="unknown-banner">⚠ 上次执行超时或无回执，结果不确定，请人工核对（不会自动重发）。</div>`
      : '';

  const metaActions = [];
  metaActions.push(
    `<button type="button" class="btn btn-ghost btn-xs" data-open-drawer="${escapeHtml(card.thread_key)}">看详情</button>`,
  );
  if (card.state === 'open') {
    metaActions.push(
      `<button type="button" class="btn btn-ghost btn-xs" data-less-like-this="${escapeHtml(card.thread_key)}" data-sha="${escapeHtml(card.payload_sha || '')}">少来这种</button>`,
    );
  }
  if (detail.calibration_pending && card.state === 'open') {
    metaActions.push(
      `<button type="button" class="btn btn-ghost btn-xs" data-calibrate="${escapeHtml(card.thread_key)}" data-sha="${escapeHtml(card.payload_sha || '')}" data-vote="up" title="值得打断">👍 值得打断</button>`,
      `<button type="button" class="btn btn-ghost btn-xs" data-calibrate="${escapeHtml(card.thread_key)}" data-sha="${escapeHtml(card.payload_sha || '')}" data-vote="down" title="不必打断">👎 不必</button>`,
    );
  }
  if (card.grant_offer) {
    metaActions.push(
      `<button type="button" class="btn btn-primary btn-xs" data-grant-offer="${escapeHtml(card.thread_key)}" data-sha="${escapeHtml(card.payload_sha || '')}">以后这类自动做</button>`,
    );
  }
  if (detail.last_ledger_id) {
    const ledgerHit = state.ledger.find((l) => l.id === detail.last_ledger_id);
    const showCardUndo = ledgerHit
      ? hasRemainingReversibleUndo(ledgerHit)
      : card.state === 'collapsed' && (detail.last_outcome === 'ok' || detail.last_outcome === 'partial_undone');
    if (showCardUndo) {
      metaActions.push(
        `<button type="button" class="btn btn-danger btn-xs" data-undo-ledger="${escapeHtml(detail.last_ledger_id)}">${detail.last_outcome === 'partial_undone' ? '继续撤销' : '撤销'}</button>`,
      );
    }
  }

  return `
    <article class="card channel-${escapeHtml(card.channel)} state-${escapeHtml(card.state)}" data-card-key="${escapeHtml(card.thread_key)}">
      <div class="card-head">
        <div class="card-head-left">${badges.join('')}</div>
        <span class="card-time">${escapeHtml(formatTime(card.updated_at))}</span>
      </div>
      <ul class="card-lines">${linesHtml}</ul>
      ${unknownHtml}
      ${buttonsHtml}
      <div class="card-meta-bar">
        <span class="panel-hint">${escapeHtml(card.thread_key)}</span>
        <div class="card-meta-actions">${metaActions.join('')}</div>
      </div>
    </article>
  `;
}

function renderNeedsYou() {
  const listEl = $('#list-needs-you');
  const all = sortCards(Array.from(state.cards.values())).filter((c) => {
    if (c.channel !== 'interrupt' && c.channel !== 'decide') return false;
    if (!state.showClosed && c.state !== 'open') return false;
    return true;
  });

  if (all.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">当前没有需要你拍板的事项</div>
        <div class="empty-sub">AIU-SPY 正在后台静默巡检消息、告警与工单。</div>
      </div>
    `;
    return;
  }
  listEl.innerHTML = all.map(renderCardHtml).join('');
}

function renderFyi() {
  const ledgerBox = $('#attention-ledger-box');
  if (state.attention) {
    const text =
      typeof state.attention === 'string'
        ? state.attention
        : state.attention.ledger_text ||
          state.attention.evening_ledger ||
          (typeof state.attention.summary === 'string' ? state.attention.summary : '') ||
          state.attention.text ||
          formatAttentionFallback(state.attention.stats || state.attention.summary || state.attention);
    if (text) {
      ledgerBox.innerHTML = `<div class="ledger-banner-title">晚间注意力账本</div><div>${escapeHtml(text)}</div>`;
      ledgerBox.classList.remove('hidden');
    } else {
      ledgerBox.classList.add('hidden');
    }
  } else {
    ledgerBox.classList.add('hidden');
  }

  const listEl = $('#list-fyi');
  const digests = sortCards(Array.from(state.cards.values())).filter((c) => c.channel === 'digest');
  if (digests.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">暂无 FYI 摘要</div>
        <div class="empty-sub">每日 09:30 / 13:30 / 18:00 汇总静默处理结果与今日日程。</div>
      </div>
    `;
    return;
  }
  listEl.innerHTML = digests.map(renderCardHtml).join('');
}

function formatAttentionFallback(att) {
  if (!att || typeof att !== 'object') return '';
  const counts = att.counts || att;
  const parts = [];
  if (counts.interrupt != null) parts.push(`打断 ${counts.interrupt}`);
  if (counts.decide != null) parts.push(`待决 ${counts.decide}`);
  if (counts.silent != null) parts.push(`静默搞定 ${counts.silent}`);
  if (counts.auto_collapsed != null) parts.push(`自动撤销 ${counts.auto_collapsed}`);
  if (counts.auto_executed != null) parts.push(`自动执行 ${counts.auto_executed}`);
  if (counts.acceptance_rate != null) parts.push(`采纳率 ${Math.round(counts.acceptance_rate * 100)}%`);
  return parts.join('｜');
}

function renderSentAndGrants() {
  const ledgerEl = $('#list-ledger');
  if (!state.ledger.length) {
    ledgerEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">还没有对外发出记录</div>
        <div class="empty-sub">每一次确认执行或长期授权自动执行都会记录在这里。</div>
      </div>
    `;
  } else {
    ledgerEl.innerHTML = state.ledger
      .map((item) => {
        const outcomeLabel = OUTCOME_LABELS[item.outcome] || item.outcome;
        const outcomeCls =
          item.outcome === 'ok'
            ? 'pill-done'
            : item.outcome === 'partial_undone'
              ? 'pill-interrupt'
              : item.outcome === 'unknown' || item.outcome === 'failed'
                ? 'pill-unknown'
                : '';
        const canUndo = hasRemainingReversibleUndo(item);
        const remainingUndoCount = Array.isArray(item.undo)
          ? item.undo.filter((u) => u && !u.undone && !u.irreversible).length
          : 0;
        const opsText = Array.isArray(item.ops) ? item.ops.map((o) => o.op).join(', ') : '';
        const undoLabel =
          item.outcome === 'partial_undone'
            ? `继续撤销 (${remainingUndoCount})`
            : item.outcome === 'unknown'
              ? `撤销已确认项 (${remainingUndoCount})`
              : item.outcome === 'failed'
                ? `撤销已执行项 (${remainingUndoCount})`
                : '1 键撤销';
        return `
          <div class="ledger-item">
            <div class="ledger-main">
              <div class="ledger-title">
                <span>${escapeHtml(item.thread_key)}</span>
                <span class="pill">${escapeHtml(item.choice)}</span>
                <span class="pill">${escapeHtml(item.via)}</span>
                <span class="pill ${outcomeCls}">${escapeHtml(outcomeLabel)}</span>
              </div>
              <div class="ledger-sub">
                ${opsText ? `${escapeHtml(opsText)} · ` : ''}${escapeHtml(formatDate(item.executed_at || item.decided_at))}
              </div>
            </div>
            <div>
              ${
                canUndo
                  ? `<button type="button" class="btn btn-danger btn-sm" data-undo-ledger="${escapeHtml(item.id)}">${escapeHtml(undoLabel)}</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');
  }

  const grantsEl = $('#list-grants');
  if (!state.grants.length) {
    grantsEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">暂无生效中的长期授权</div>
        <div class="empty-sub">同类动作连续 5 次未改直接批准后，系统会提议授权（止血与正式 PR 永不自动授权）。</div>
      </div>
    `;
  } else {
    grantsEl.innerHTML = state.grants
      .map((g) => {
        return `
          <div class="grant-item">
            <div class="grant-main">
              <div class="grant-title">
                <span>${escapeHtml(g.kind)}</span>
                <span class="pill">${escapeHtml(g.target)}</span>
              </div>
              <div class="grant-sub">
                今日额度：${escapeHtml(g.used_today ?? 0)} / ${escapeHtml(g.daily_cap ?? '∞')} · 到期：${escapeHtml(formatDate(g.expires_at))}
              </div>
            </div>
            <button type="button" class="btn btn-danger btn-sm" data-revoke-grant-kind="${escapeHtml(g.kind)}" data-revoke-grant-target="${escapeHtml(g.target)}">撤销授权</button>
          </div>
        `;
      })
      .join('');
  }
}

function renderMeeting() {
  const idLabel = $('#meeting-id-label');
  const knownIds = getKnownMeetingIds();
  if (knownIds.length > 1) {
    const options = knownIds
      .map(
        (id) =>
          `<option value="${escapeHtml(id)}" ${id === state.activeMeetingId ? 'selected' : ''}>${escapeHtml(id)}</option>`,
      )
      .join('');
    idLabel.innerHTML = `<select id="meeting-selector" class="meeting-select" aria-label="切换会议">${options}</select>`;
  } else {
    idLabel.textContent = state.activeMeetingId ? `会议 ID：${state.activeMeetingId}` : '等待会议启动';
  }

  const whispers = getActiveWhispers();
  const transcripts = getActiveTranscripts();

  const stage = $('#whisper-stage');
  const latest = whispers[0];
  if (!latest) {
    stage.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">静默听会中（默认 NO_OP）</div>
        <div class="empty-sub">仅在出现冲突 ⚡ / 缺口 ❓ / 缺 Owner 👤 / 点名 🎯 时浮现可直说的追问。按 ⌥⌘J 或点击卡片可记下。</div>
      </div>
    `;
  } else {
    const exitBtn = state.teleprompter
      ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-exit-teleprompter">退出提词器</button>`
      : '';
    stage.innerHTML = `
      <div class="whisper-hero">
        <div class="whisper-hero-top">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="pill pill-live">${escapeHtml(latest.icon || '')} ${escapeHtml(latest.kind)}</span>
            <span class="pill">${escapeHtml(latest.topic || '')}</span>
            <span class="card-time">${escapeHtml(formatTime(latest.created_at))} · ${Math.round(latest.latency_ms || 0)}ms</span>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-sm ${latest.bookmarked ? 'btn-primary' : 'btn-ghost'}" data-bookmark-whisper-idx="0">
              ${latest.bookmarked ? '★ 已记下' : '☆ 记下 ⌥⌘J'}
            </button>
            ${exitBtn}
          </div>
        </div>
        <div class="whisper-hero-text">${escapeHtml(latest.icon ? `${latest.icon} ` : '')}${escapeHtml(latest.text)}</div>
        ${latest.source_quote ? `<div class="whisper-quote">出处：「${escapeHtml(latest.source_quote)}」</div>` : ''}
      </div>
    `;
  }

  $('#whisper-count-label').textContent = `${whispers.length} 条`;
  const histEl = $('#whisper-history');
  if (whispers.length <= 1) {
    histEl.innerHTML = `<div class="panel-hint">暂无更早提示</div>`;
  } else {
    histEl.innerHTML = whispers
      .slice(1)
      .map((w, i) => {
        const idx = i + 1;
        return `
          <div class="whisper-row ${w.bookmarked ? 'bookmarked' : ''}">
            <div style="min-width:0;flex:1;">
              <div><strong>${escapeHtml(w.icon || '')} ${escapeHtml(w.text)}</strong></div>
              ${w.source_quote ? `<div class="panel-hint">「${escapeHtml(w.source_quote)}」</div>` : ''}
              <div class="card-time">${escapeHtml(formatTime(w.created_at))} · ${escapeHtml(w.topic || '')}</div>
            </div>
            <button type="button" class="btn btn-ghost btn-xs" data-bookmark-whisper-idx="${idx}">
              ${w.bookmarked ? '★ 已记下' : '☆ 记下'}
            </button>
          </div>
        `;
      })
      .join('');
  }

  $('#transcript-count-label').textContent = `${transcripts.length} 段`;
  const txEl = $('#transcript-list');
  if (!transcripts.length) {
    txEl.innerHTML = `<div class="panel-hint">等待双轨转写流…</div>`;
  } else {
    txEl.innerHTML = transcripts
      .slice(-100)
      .map((t) => {
        const isMe = t.track === 'me';
        const speaker = t.speaker || (isMe ? 'Me' : 'Them');
        return `
          <div class="tx-item ${isMe ? 'tx-me' : 'tx-them'}">
            <div class="tx-meta">${escapeHtml(speaker)} · ${escapeHtml(formatTime(t.ended_at || t.started_at))}</div>
            <div>${escapeHtml(t.text)}</div>
          </div>
        `;
      })
      .join('');
    txEl.scrollTop = txEl.scrollHeight;
  }
}

function renderDiffHtml(diffText) {
  const lines = String(diffText || '').split('\n');
  return lines
    .map((line) => {
      let cls = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
        cls += ' diff-meta';
      } else if (line.startsWith('@@')) {
        cls += ' diff-hunk';
      } else if (line.startsWith('+')) {
        cls += ' diff-add';
      } else if (line.startsWith('-')) {
        cls += ' diff-del';
      }
      return `<span class="${cls}">${escapeHtml(line)}</span>`;
    })
    .join('');
}

function setDrawerStaleBanner(show) {
  state.drawerStalePending = show;
  const drawer = $('#card-drawer');
  let banner = $('#drawer-stale-banner');
  if (!show) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'drawer-stale-banner';
    banner.className = 'drawer-stale-banner';
    banner.innerHTML = `
      <span>卡片已更新（当前显示为旧版本）</span>
      <button type="button" class="btn btn-primary btn-xs" id="btn-drawer-load-latest">查看最新版</button>
    `;
    const body = $('#drawer-body');
    drawer.insertBefore(banner, body);
  }
}

function renderDrawer() {
  const drawer = $('#card-drawer');
  const backdrop = $('#drawer-backdrop');
  if (!state.openDrawerKey) {
    drawer.classList.add('hidden');
    backdrop.classList.add('hidden');
    setDrawerStaleBanner(false);
    return;
  }
  const card = state.drawerSnapshot || state.cards.get(state.openDrawerKey);
  if (!card) {
    closeDrawer();
    return;
  }
  state.drawerSnapshot = card;
  state.drawerDisplayedSha = card.payload_sha || '';

  drawer.classList.remove('hidden');
  backdrop.classList.remove('hidden');

  const meta = TYPE_META[card.type] || TYPE_META.ready;
  const detail = card.detail || {};
  const savedForm = getSavedForm(card.thread_key, state.drawerDisplayedSha);

  const typeBadge = $('#drawer-type-badge');
  typeBadge.className = `type-badge ${meta.cls}`;
  typeBadge.textContent = `${meta.icon} ${meta.label}`;

  const chanPill = $('#drawer-channel-pill');
  chanPill.className = `pill ${card.channel === 'interrupt' ? 'pill-interrupt' : ''}`;
  chanPill.textContent = CHANNEL_LABELS[card.channel] || card.channel;

  const statePill = $('#drawer-state-pill');
  statePill.className = `pill ${card.state === 'done' ? 'pill-done' : ''}`;
  statePill.textContent = card.state;

  const sections = [];

  // Summary lines
  sections.push(`
    <div class="drawer-section">
      <h3>摘要（${escapeHtml(card.thread_key)}）</h3>
      <ul class="card-lines">
        ${(card.lines || []).slice(0, 5).map((l, i) => `<li class="card-line ${i === (card.lines || []).length - 1 && String(l).startsWith('因为') ? 'line-reason' : ''}">${escapeHtml(l)}</li>`).join('')}
      </ul>
      ${detail.meego_url ? `<a href="${escapeHtml(detail.meego_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-size:12.5px;">打开 Meego 工单 ↗</a>` : ''}
      ${detail.branch ? `<div class="panel-hint">分支：<code>${escapeHtml(detail.branch)}</code>${detail.seam ? ` · Seam: ${escapeHtml(detail.seam)}` : ''}</div>` : ''}
    </div>
  `);

  // Evidence
  if (Array.isArray(detail.evidence) && detail.evidence.length > 0) {
    sections.push(`
      <div class="drawer-section">
        <h3>证据（${detail.evidence.length}）</h3>
        <ul class="evidence-list">
          ${detail.evidence.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}
        </ul>
      </div>
    `);
  }

  // Hypotheses / Minimal Ask / Review Judgments
  if (Array.isArray(detail.hypotheses) && detail.hypotheses.length > 0) {
    sections.push(`
      <div class="drawer-section">
        <h3>假设与最小诉求</h3>
        <ul class="evidence-list">
          ${detail.hypotheses.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}
        </ul>
        ${detail.minimal_ask ? `<div class="pill pill-interrupt">最小诉求：${escapeHtml(detail.minimal_ask)}</div>` : ''}
      </div>
    `);
  }

  if (Array.isArray(detail.review_judgments) && detail.review_judgments.length > 0) {
    sections.push(`
      <div class="drawer-section">
        <h3>Review 判断项（非硬伤）</h3>
        <ul class="evidence-list">
          ${detail.review_judgments.map((j) => `<li>${escapeHtml(j)}</li>`).join('')}
        </ul>
      </div>
    `);
  }

  // Spec Markdown editor (P1-17: editable textarea bound to edits.spec_markdown when card is open)
  if (typeof detail.spec_markdown === 'string') {
    const specValue = savedForm?.spec_markdown ?? detail.spec_markdown;
    if (card.state === 'open') {
      sections.push(`
        <div class="drawer-section">
          <h3>规格文档编辑（提交时作为 edits.spec_markdown 发送）</h3>
          <textarea id="drawer-spec-input" class="textarea spec-editor" rows="10">${escapeHtml(specValue)}</textarea>
        </div>
      `);
    } else {
      sections.push(`
        <div class="drawer-section">
          <h3>规格文档（Spec）</h3>
          <pre class="spec-preview">${escapeHtml(detail.spec_markdown)}</pre>
        </div>
      `);
    }
  }

  // Multi-repo deliverables (S5 P0-12) or single diff viewer
  if (Array.isArray(detail.deliverables) && detail.deliverables.length > 0) {
    const delivHtml = detail.deliverables
      .map((d) => {
        const stat = d.diff_stat
          ? `（${d.diff_stat.files} 文件 +${d.diff_stat.insertions}/-${d.diff_stat.deletions}）`
          : '';
        return `
          <div class="drawer-section">
            <h3>仓库交付物：${escapeHtml(d.service_id)} · <code>${escapeHtml(d.branch)}</code> ${escapeHtml(stat)}</h3>
            ${d.diff ? `<pre class="diff-viewer">${renderDiffHtml(d.diff)}</pre>` : ''}
          </div>
        `;
      })
      .join('');
    sections.push(delivHtml);
  } else if (detail.diff) {
    const stat = detail.diff_stat
      ? `（${detail.diff_stat.files} 文件 +${detail.diff_stat.insertions}/-${detail.diff_stat.deletions}）`
      : '';
    sections.push(`
      <div class="drawer-section">
        <h3>代码 Diff ${escapeHtml(stat)}</h3>
        <pre class="diff-viewer">${renderDiffHtml(detail.diff)}</pre>
      </div>
    `);
  }

  // Editable draft
  if (typeof detail.draft === 'string') {
    const draftValue = savedForm?.draft ?? detail.draft;
    sections.push(`
      <div class="drawer-section">
        <h3>草稿编辑（提交时作为 edits.draft 发送）</h3>
        <textarea id="drawer-draft-input" class="textarea" rows="5">${escapeHtml(draftValue)}</textarea>
      </div>
    `);
  }

  // S5 Grill per-question editor (pre-filled with saved or recommended answers)
  if (Array.isArray(detail.questions) && detail.questions.length > 0) {
    const roundLabel = detail.grill_round ? `第 ${detail.grill_round} 轮 · ` : '';
    const qHtml = detail.questions
      .map((q, idx) => {
        const val = savedForm?.answers?.[q.id] ?? q.answer ?? q.recommended ?? '';
        return `
          <div class="grill-q-card">
            <div class="grill-q-title">${idx + 1}. ${escapeHtml(q.q)}</div>
            ${q.why ? `<div class="grill-q-why">原因：${escapeHtml(q.why)}</div>` : ''}
            <div class="panel-hint">推荐：<strong>${escapeHtml(q.recommended)}</strong></div>
            <input type="text" class="input grill-answer-input" data-qid="${escapeHtml(q.id)}" value="${escapeHtml(val)}" />
          </div>
        `;
      })
      .join('');
    sections.push(`
      <div class="drawer-section">
        <h3>Grill 逐题确认（${escapeHtml(roundLabel)}${detail.questions.length} 题，已预填推荐答案）</h3>
        ${qHtml}
        <div class="card-actions">
          <button type="button" class="btn btn-primary" id="btn-grill-accept-all">全部接受推荐</button>
          <button type="button" class="btn" id="btn-grill-submit-edited">提交当前回答</button>
        </div>
      </div>
    `);
  }

  // Card action buttons inside drawer
  if (card.state === 'open' && Array.isArray(card.buttons) && card.buttons.length > 0) {
    const btns = card.buttons
      .slice(0, 3)
      .filter((b) => b.action !== 'open_detail')
      .map((btn) => {
        const isPrimary = Boolean(btn.primary || btn.style === 'primary');
        const cls = isPrimary ? 'btn btn-primary' : btn.style === 'danger' ? 'btn btn-danger' : 'btn';
        return `<button type="button" class="${cls}" data-drawer-exec="${escapeHtml(btn.id)}" data-card-action="${escapeHtml(btn.action || 'execute')}">${escapeHtml(btn.label)}</button>`;
      })
      .join('');
    if (btns) {
      sections.push(`
        <div class="drawer-section">
          <h3>执行操作</h3>
          <div class="card-actions">${btns}</div>
        </div>
      `);
    }
  }

  // Hand to AI: Continue conversation via POST /api/handoff + SSE handoff.chunk
  const streamText = state.handoffLogs.get(card.thread_key) || '';
  const isStreaming = state.handoffBusy.has(card.thread_key);
  sections.push(`
    <div class="drawer-section">
      <h3>继续对话（Hand to AI · Codex Resume）</h3>
      <div class="handoff-box">
        <div id="handoff-stream-output" class="handoff-stream ${streamText ? '' : 'hidden'}">${escapeHtml(streamText)}</div>
        <div id="handoff-stream-hint" class="panel-hint ${streamText ? 'hidden' : ''}">输入补充指令，后台将调用 <code>codex exec resume</code> 并实时流式回显结果；如有新产物，卡片会原地更新。</div>
        <form id="handoff-form" class="handoff-form">
          <input type="text" id="handoff-input" class="input" placeholder="补充要求、追问原因或指定修改方向…" ${isStreaming ? 'disabled' : ''} />
          <button type="submit" id="handoff-submit" class="btn btn-primary" ${isStreaming ? 'disabled' : ''}>${isStreaming ? '执行中…' : '发送'}</button>
        </form>
      </div>
    </div>
  `);

  $('#drawer-body').innerHTML = sections.join('');
  setDrawerStaleBanner(state.drawerStalePending);
  const streamEl = $('#handoff-stream-output');
  if (streamEl && !streamEl.classList.contains('hidden')) {
    streamEl.scrollTop = streamEl.scrollHeight;
  }
}

function updateDrawerHandoffInPlace(threadKey) {
  if (state.openDrawerKey !== threadKey) return;
  const streamEl = $('#handoff-stream-output');
  const hintEl = $('#handoff-stream-hint');
  const inputEl = $('#handoff-input');
  const submitEl = $('#handoff-submit');
  const streamText = state.handoffLogs.get(threadKey) || '';
  const isStreaming = state.handoffBusy.has(threadKey);

  if (streamEl) {
    streamEl.textContent = streamText;
    streamEl.classList.toggle('hidden', !streamText);
    streamEl.scrollTop = streamEl.scrollHeight;
  }
  if (hintEl) {
    hintEl.classList.toggle('hidden', Boolean(streamText));
  }
  if (inputEl) inputEl.disabled = isStreaming;
  if (submitEl) {
    submitEl.disabled = isStreaming;
    submitEl.textContent = isStreaming ? '执行中…' : '发送';
  }
}

function syncOpenDrawerOnCardUpdate(updatedCard) {
  if (!state.openDrawerKey || !updatedCard || updatedCard.thread_key !== state.openDrawerKey) {
    return;
  }
  const incomingSha = updatedCard.payload_sha || '';
  if (incomingSha === state.drawerDisplayedSha) {
    // Same revision: update header pills without touching live form inputs
    state.drawerSnapshot = updatedCard;
    const statePill = $('#drawer-state-pill');
    if (statePill) {
      statePill.className = `pill ${updatedCard.state === 'done' ? 'pill-done' : ''}`;
      statePill.textContent = updatedCard.state;
    }
    const chanPill = $('#drawer-channel-pill');
    if (chanPill) {
      chanPill.className = `pill ${updatedCard.channel === 'interrupt' ? 'pill-interrupt' : ''}`;
      chanPill.textContent = CHANNEL_LABELS[updatedCard.channel] || updatedCard.channel;
    }
    return;
  }

  // Different revision arrived for the open card!
  if (hasUnsentEdits(state.drawerSnapshot, state.drawerDisplayedSha)) {
    // Preserve user's unsent form edits and surface an inline notice
    setDrawerStaleBanner(true);
  } else {
    state.drawerSnapshot = updatedCard;
    state.drawerDisplayedSha = incomingSha;
    state.drawerStalePending = false;
    renderDrawer();
  }
}

function renderAll() {
  renderEarAlert();
  renderBadges();
  renderNeedsYou();
  renderFyi();
  renderSentAndGrants();
  renderMeeting();
  // P1-17: NEVER rebuild the open detail drawer during general list/SSE re-renders!
}

function switchTab(tab) {
  state.tab = tab;
  $$('.tab').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $$('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.panel === tab);
  });
}

async function openDrawer(threadKey) {
  const existing = state.cards.get(threadKey) || null;
  state.openDrawerKey = threadKey;
  state.drawerSnapshot = existing;
  state.drawerDisplayedSha = existing?.payload_sha || '';
  state.drawerStalePending = false;
  if (existing) renderDrawer();

  try {
    const fresh = await apiJson(`/api/cards/${encodeURIComponent(threadKey)}`);
    const card = fresh?.card || fresh;
    if (card?.thread_key) {
      state.cards.set(card.thread_key, card);
      if (state.openDrawerKey === threadKey) {
        if (!existing || !hasUnsentEdits(state.drawerSnapshot, state.drawerDisplayedSha)) {
          state.drawerSnapshot = card;
          state.drawerDisplayedSha = card.payload_sha || '';
          state.drawerStalePending = false;
          renderDrawer();
        } else if ((card.payload_sha || '') !== state.drawerDisplayedSha) {
          setDrawerStaleBanner(true);
        }
      }
    }
  } catch {
    // Keep already-loaded snapshot if detail fetch fails
  }
}

function closeDrawer() {
  state.openDrawerKey = null;
  state.drawerDisplayedSha = null;
  state.drawerSnapshot = null;
  state.drawerStalePending = false;
  setDrawerStaleBanner(false);
  $('#card-drawer').classList.add('hidden');
  $('#drawer-backdrop').classList.add('hidden');
}

function collectDrawerEdits(card) {
  const edits = {};
  const draftInput = $('#drawer-draft-input');
  if (draftInput && typeof card.detail?.draft === 'string') {
    edits.draft = draftInput.value;
  }
  const specInput = $('#drawer-spec-input');
  if (specInput && typeof card.detail?.spec_markdown === 'string') {
    edits.spec_markdown = specInput.value;
  }
  const qInputs = $$('.grill-answer-input');
  if (qInputs.length > 0) {
    const answers = {};
    for (const inp of qInputs) {
      answers[inp.dataset.qid] = inp.value;
    }
    edits.answers = answers;
  }
  return Object.keys(edits).length > 0 ? edits : undefined;
}

async function executeCardChoice(threadKey, choice, edits, explicitPayloadSha) {
  const busyKey = `${threadKey}::${choice}`;
  if (state.busyButtons.has(busyKey)) return;
  state.busyButtons.add(busyKey);
  renderAll();

  const displayedSha =
    explicitPayloadSha ||
    (state.openDrawerKey === threadKey ? state.drawerDisplayedSha : null) ||
    state.cards.get(threadKey)?.payload_sha ||
    undefined;

  try {
    const payload = { thread_key: threadKey, choice, via: 'web' };
    if (displayedSha) payload.payload_sha = displayedSha;
    if (edits) payload.edits = edits;

    const { status, ok, body: res } = await apiRequest('/api/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (res?.card?.thread_key) {
      state.cards.set(res.card.thread_key, res.card);
    }

    // P0-01: Explicitly handle HTTP 409 / superseded revision rejection
    if (status === 409 || res?.superseded) {
      toast('卡片已更新，请查看最新版后再操作', 'info');
      await refreshCards();
      const latest = state.cards.get(threadKey);
      if (latest && state.openDrawerKey === threadKey) {
        syncOpenDrawerOnCardUpdate(latest);
      }
      return;
    }

    if (!ok && !res) {
      throw new Error(`HTTP ${status}`);
    }

    // R2-06: Inspect stored outcome BEFORE branching on res.deduped so replayed
    // failed/unknown receipts preserve unsent edits and render their true outcome.
    const dedupNote = res?.deduped ? '（重复请求已回放）' : '';
    if (res?.collapsed) {
      clearSavedForm(threadKey, displayedSha);
      toast(`已自动折叠：${res.collapse_reason || '上下文已变化'}${dedupNote}`, 'info');
    } else if (res?.outcome === 'unknown') {
      toast(`执行超时或无回执，结果不确定，请人工核对${dedupNote}`, 'error');
    } else if (res?.outcome === 'failed' || !ok || !res?.ok) {
      toast(`${res?.error || `执行失败 (HTTP ${status})`}${dedupNote}`, 'error');
    } else {
      clearSavedForm(threadKey, displayedSha);
      toast(res?.deduped ? '该操作已成功执行（重复请求已回放）' : '已完成 ✓', 'success');
      if (res.card && state.openDrawerKey === threadKey) {
        state.drawerSnapshot = res.card;
        state.drawerDisplayedSha = res.card.payload_sha || '';
        state.drawerStalePending = false;
        renderDrawer();
      }
    }
    await refreshLedgerAndGrants();
  } catch (err) {
    toast(`执行失败：${err.message}`, 'error');
  } finally {
    state.busyButtons.delete(busyKey);
    renderAll();
  }
}

async function submitGrillAnswers(acceptRecommendedOnly) {
  const card = state.drawerSnapshot || state.cards.get(state.openDrawerKey);
  if (!card || !Array.isArray(card.detail?.questions)) return;
  const answers = {};
  if (acceptRecommendedOnly) {
    for (const q of card.detail.questions) {
      answers[q.id] = q.recommended;
    }
  } else {
    for (const inp of $$('.grill-answer-input')) {
      answers[inp.dataset.qid] = inp.value;
    }
  }
  const acceptBtn = (card.buttons || []).find((b) => b.primary || b.id === 'accept_all' || b.id === 'accept');
  const choice = acceptRecommendedOnly ? acceptBtn?.id || 'accept_all' : 'submit_answers';
  await executeCardChoice(card.thread_key, choice, { answers }, state.drawerDisplayedSha);
}

async function grantOfferForCard(threadKey, explicitSha) {
  const card = state.cards.get(threadKey);
  const cand = card?.detail?.grant_candidate;
  const displayedSha =
    explicitSha ||
    (state.openDrawerKey === threadKey ? state.drawerDisplayedSha : null) ||
    card?.payload_sha ||
    undefined;
  try {
    if (cand?.kind && cand?.target) {
      const payload = { kind: cand.kind, target: cand.target, thread_key: threadKey };
      if (displayedSha) payload.payload_sha = displayedSha;
      const { status, ok, body } = await apiRequest('/api/grant', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (status === 409 || body?.superseded) {
        toast('卡片已更新，请查看最新版后再授权', 'info');
        await refreshCards();
        return;
      }
      if (!ok || body?.ok === false) {
        throw new Error(body?.error || `HTTP ${status}`);
      }
      toast(`已授予 30 天长期授权：${cand.kind} (${cand.target})`, 'success');
      if (card) {
        card.grant_offer = false;
        state.cards.set(threadKey, card);
      }
      await refreshLedgerAndGrants();
      renderAll();
    } else {
      await executeCardChoice(threadKey, 'grant_offer', undefined, displayedSha);
    }
  } catch (err) {
    toast(`授权失败：${err.message}`, 'error');
  }
}

// P1-12: Inspect exact server-confirmed undo outcome (`undone` vs `partial_undone` vs error)
async function undoLedger(ledgerId) {
  try {
    const { status, ok, body: res } = await apiRequest(`/api/undo/${encodeURIComponent(ledgerId)}`, {
      method: 'POST',
      body: '{}',
    });

    if (res?.ledger) {
      const idx = state.ledger.findIndex((l) => l.id === res.ledger.id);
      if (idx >= 0) state.ledger[idx] = res.ledger;
      else state.ledger.unshift(res.ledger);
      renderSentAndGrants();
    }

    const outcome = res?.ledger?.outcome;
    if (outcome === 'partial_undone') {
      toast(`部分撤销成功，仍有未撤销项可继续撤销${res?.error ? `（${res.error}）` : ''}`, 'error');
    } else if (ok && res?.ok === true) {
      toast('已撤销 ✓', 'success');
    } else {
      toast(`撤销失败：${res?.error || `HTTP ${status}`}`, 'error');
    }

    await Promise.all([refreshCards(), refreshLedgerAndGrants()]);
  } catch (err) {
    toast(`撤销失败：${err.message}`, 'error');
  }
}

async function revokeGrant(kind, target) {
  try {
    const qs = new URLSearchParams({ kind, target }).toString();
    await apiJson(`/api/grant?${qs}`, {
      method: 'DELETE',
      body: JSON.stringify({ kind, target }),
    });
    toast(`已撤销授权：${kind} (${target})`, 'success');
    await refreshLedgerAndGrants();
  } catch (err) {
    toast(`撤销授权失败：${err.message}`, 'error');
  }
}

async function sendHandoff(threadKey, text) {
  const trimmed = text.trim();
  if (!trimmed) return;
  state.handoffBusy.add(threadKey);
  const prev = state.handoffLogs.get(threadKey) || '';
  const baseLog = `${prev}${prev ? '\n\n' : ''}> ${trimmed}\n`;
  state.handoffLogs.set(threadKey, baseLog);
  updateDrawerHandoffInPlace(threadKey);
  try {
    const res = await apiJson('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({ thread_key: threadKey, text: trimmed }),
    });
    if (res?.output && state.handoffLogs.get(threadKey) === baseLog) {
      state.handoffLogs.set(threadKey, baseLog + res.output);
    }
  } catch (err) {
    toast(`继续对话失败：${err.message}`, 'error');
  } finally {
    state.handoffBusy.delete(threadKey);
    updateDrawerHandoffInPlace(threadKey);
  }
}

async function bookmarkWhisper(index) {
  const whispers = getActiveWhispers();
  const whisper = whispers[index];
  if (!whisper) {
    toast('当前没有可记下的会议提示', 'info');
    return;
  }
  const meetingId = whisper.meeting_id || state.activeMeetingId;
  if (!meetingId) return;
  try {
    const res = await apiJson(`/api/meeting/${encodeURIComponent(meetingId)}/bookmark`, {
      method: 'POST',
      body: JSON.stringify({
        whisper_id: whisper.id,
        text: whisper.text,
        topic: whisper.topic,
        kind: whisper.kind,
        source_quote: whisper.source_quote,
      }),
    });
    if (res?.ok === false) {
      throw new Error(res.error || 'bookmark rejected');
    }
    const updated = res?.whisper ? { ...whisper, ...res.whisper, bookmarked: true } : { ...whisper, bookmarked: true };
    mergeWhispers(meetingId, [updated]);
    renderMeeting();
    toast('已记下，会后将加入待追问列表 ✓', 'success');
  } catch (err) {
    toast(`记下失败：${err.message}`, 'error');
  }
}

async function refreshHealth() {
  try {
    const data = await apiJson('/api/health');
    if (data?.badge) {
      state.badge = { ...state.badge, ...data.badge };
    }
    const earAlertFlag = Boolean(data?.ear_alert ?? data?.badge?.ear_alert);

    // P1-18: Hydrate the full `ear_status_by_meeting` map from GET /api/health
    const byMeeting = data?.ear_status_by_meeting || data?.ear_statuses || data?.meetings_ear_status;
    if (byMeeting && typeof byMeeting === 'object' && !Array.isArray(byMeeting)) {
      state.earStatusByMeeting.clear();
      for (const [mid, st] of Object.entries(byMeeting)) {
        if (st && typeof st === 'object') {
          const okVal = Boolean(st.ok);
          state.earStatusByMeeting.set(mid, {
            ok: okVal,
            alert: okVal ? undefined : st.alert || DEFAULT_EAR_ALERT,
          });
        }
      }
    }

    // Fallback for single ear_status when not already present in the map
    const singleEar = data?.ear_status;
    if (singleEar && typeof singleEar === 'object' && typeof singleEar.ok === 'boolean') {
      const mid = singleEar.meeting_id;
      if (mid && !state.earStatusByMeeting.has(mid)) {
        state.earStatusByMeeting.set(mid, {
          ok: singleEar.ok,
          alert: singleEar.ok ? undefined : singleEar.alert || DEFAULT_EAR_ALERT,
        });
      }
      if (!mid) {
        state.globalEarAlert = singleEar.ok ? null : singleEar.alert || DEFAULT_EAR_ALERT;
      }
    }

    const hasPerMeetingAlert = Array.from(state.earStatusByMeeting.values()).some((st) => st && !st.ok);
    if (hasPerMeetingAlert) {
      state.globalEarAlert = null;
    } else if (earAlertFlag) {
      const explicitMsg = data?.ear_alert_message || data?.alert || singleEar?.alert;
      state.globalEarAlert = explicitMsg || state.globalEarAlert || DEFAULT_EAR_ALERT;
    } else if (data?.ear_alert === false || data?.badge?.ear_alert === false) {
      state.globalEarAlert = null;
    }
    renderEarAlert();
    renderBadges();
  } catch {
    // Health endpoint optional
  }
}

async function refreshCards() {
  const data = await apiJson('/api/cards?limit=500');
  const list = Array.isArray(data) ? data : data?.cards || [];
  if (data?.badge) {
    state.badge = { ...state.badge, ...data.badge };
    if (data.badge.ear_alert && !getActiveEarAlertText()) {
      state.globalEarAlert = DEFAULT_EAR_ALERT;
    }
  }
  state.cards.clear();
  for (const c of list) {
    state.cards.set(c.thread_key, c);
    if (!state.activeMeetingId && c.detail?.meeting_id && c.state === 'open') {
      noteIncomingMeetingId(c.detail.meeting_id);
    }
  }
  if (state.openDrawerKey) {
    const latest = state.cards.get(state.openDrawerKey);
    if (latest) syncOpenDrawerOnCardUpdate(latest);
  }
  renderAll();
}

async function refreshLedgerAndGrants() {
  const [ledgerRes, grantsRes, attRes] = await Promise.allSettled([
    apiJson('/api/ledger'),
    apiJson('/api/grants'),
    apiJson('/api/attention'),
  ]);
  if (ledgerRes.status === 'fulfilled') {
    const d = ledgerRes.value;
    state.ledger = Array.isArray(d) ? d : d?.ledger || d?.entries || [];
  }
  if (grantsRes.status === 'fulfilled') {
    const d = grantsRes.value;
    state.grants = Array.isArray(d) ? d : d?.grants || [];
  }
  if (attRes.status === 'fulfilled') {
    state.attention = attRes.value;
  }
  renderAll();
}

async function refreshMeeting(meetingId) {
  if (!meetingId) return;
  try {
    const data = await apiJson(`/api/meeting/${encodeURIComponent(meetingId)}`);
    ensureMeetingEntry(meetingId);
    if (Array.isArray(data?.whispers)) {
      mergeWhispers(meetingId, data.whispers);
    }
    if (Array.isArray(data?.transcripts)) {
      mergeTranscripts(meetingId, data.transcripts);
    }
    if (data?.ear_status && typeof data.ear_status === 'object') {
      state.earStatusByMeeting.set(meetingId, {
        ok: Boolean(data.ear_status.ok),
        alert: data.ear_status.alert,
      });
    } else if (typeof data?.ear_alert === 'boolean') {
      state.earStatusByMeeting.set(meetingId, {
        ok: !data.ear_alert,
        alert: data.ear_alert_message || data.alert || (data.ear_alert ? DEFAULT_EAR_ALERT : undefined),
      });
    }
    renderEarAlert();
    renderMeeting();
    renderBadges();
  } catch {
    // Meeting may not exist yet
  }
}

async function hydrateAll() {
  await Promise.allSettled([refreshHealth(), refreshCards(), refreshLedgerAndGrants()]);
  if (state.activeMeetingId) {
    await refreshMeeting(state.activeMeetingId);
  }
  openCardFromHashIfPresent();
}

function handleBusEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'card.upsert':
      if (ev.card?.thread_key) {
        state.cards.set(ev.card.thread_key, ev.card);
        if (ev.card.detail?.meeting_id) noteIncomingMeetingId(ev.card.detail.meeting_id);
        renderAll();
        syncOpenDrawerOnCardUpdate(ev.card);
      }
      break;
    case 'card.state': {
      const card = state.cards.get(ev.thread_key);
      if (card) {
        const updated = {
          ...card,
          state: ev.state,
          detail: {
            ...(card.detail || {}),
            ...(ev.reason ? { collapse_reason: ev.reason } : {}),
            ...(ev.outcome ? { last_outcome: ev.outcome } : {}),
          },
        };
        state.cards.set(ev.thread_key, updated);
        renderAll();
        syncOpenDrawerOnCardUpdate(updated);
      } else {
        refreshCards().catch(() => {});
      }
      break;
    }
    case 'whisper': {
      const meetingId = ev.meeting_id || ev.whisper?.meeting_id;
      if (meetingId && ev.whisper) {
        noteIncomingMeetingId(meetingId);
        mergeWhispers(meetingId, [ev.whisper]);
        renderMeeting();
        renderBadges();
      }
      break;
    }
    case 'transcript': {
      const meetingId = ev.meeting_id || ev.entry?.meeting_id;
      if (meetingId && ev.entry) {
        noteIncomingMeetingId(meetingId);
        mergeTranscripts(meetingId, [ev.entry]);
        renderMeeting();
      }
      break;
    }
    case 'badge':
      if (ev.counts) {
        state.badge = ev.counts;
        if (ev.counts.ear_alert) {
          if (!getActiveEarAlertText()) {
            state.globalEarAlert = DEFAULT_EAR_ALERT;
          }
          // Hydrate full per-meeting ear status map from server health
          refreshHealth().catch(() => {});
        } else {
          state.globalEarAlert = null;
          // Reconcile per-meeting map against authoritative /api/health instead of blindly wiping
          refreshHealth().catch(() => {});
        }
        renderEarAlert();
        renderBadges();
      }
      break;
    case 'handoff.chunk':
      if (ev.thread_key) {
        const cur = state.handoffLogs.get(ev.thread_key) || '';
        state.handoffLogs.set(ev.thread_key, cur + (ev.chunk || ''));
        if (ev.done) state.handoffBusy.delete(ev.thread_key);
        updateDrawerHandoffInPlace(ev.thread_key);
      }
      break;
    case 'ledger.update':
      if (ev.ledger) {
        const idx = state.ledger.findIndex((l) => l.id === ev.ledger.id);
        if (idx >= 0) state.ledger[idx] = ev.ledger;
        else state.ledger.unshift(ev.ledger);
        renderSentAndGrants();
        renderBadges();
      }
      break;
    case 'ear.status': {
      const okFlag = Boolean(ev.ok);
      const alertMsg = okFlag ? undefined : ev.alert || DEFAULT_EAR_ALERT;
      if (ev.meeting_id) {
        noteIncomingMeetingId(ev.meeting_id);
        // P1-18: Update ONLY this meeting's warning; keep other meetings' active warnings intact!
        state.earStatusByMeeting.set(ev.meeting_id, { ok: okFlag, alert: alertMsg });
        const anyOtherAlert = Array.from(state.earStatusByMeeting.values()).some((s) => s && !s.ok);
        if (okFlag && !anyOtherAlert) {
          state.globalEarAlert = null;
        }
      } else {
        state.globalEarAlert = okFlag ? null : alertMsg;
      }
      renderEarAlert();
      break;
    }
    default:
      break;
  }
}

function setConnStatus(status, label) {
  const dot = $('#sse-dot');
  const txt = $('#sse-label');
  dot.classList.remove('live', 'error');
  if (status === 'live') dot.classList.add('live');
  else if (status === 'error') dot.classList.add('error');
  txt.textContent = label;
}

function connectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  clearTimeout(state.sseTimer);
  setConnStatus('connecting', '连接中…');

  const es = new EventSource('/api/stream');
  state.sse = es;

  es.onopen = () => {
    state.sseRetryMs = 1000;
    setConnStatus('live', '实时同步');
    hydrateAll().catch(() => {});
  };

  const parseAndDispatch = (e, fallbackType) => {
    try {
      const payload = JSON.parse(e.data);
      if (fallbackType && !payload.type) payload.type = fallbackType;
      handleBusEvent(payload);
    } catch {
      // Ignore heartbeat / malformed lines
    }
  };

  es.onmessage = (e) => parseAndDispatch(e, null);
  for (const evType of [
    'card.upsert',
    'card.state',
    'whisper',
    'transcript',
    'badge',
    'handoff.chunk',
    'ledger.update',
    'ear.status',
  ]) {
    es.addEventListener(evType, (e) => parseAndDispatch(e, evType));
  }

  es.onerror = () => {
    setConnStatus('error', `重连中 (${Math.round(state.sseRetryMs / 1000)}s)…`);
    es.close();
    state.sse = null;
    const delay = state.sseRetryMs;
    state.sseRetryMs = Math.min(15000, Math.round(state.sseRetryMs * 1.8));
    state.sseTimer = setTimeout(connectSse, delay);
  };
}

function openCardFromHashIfPresent() {
  const hash = window.location.hash || '';
  const match = hash.match(/^#card=(.+)$/);
  if (!match?.[1]) return;
  const key = decodeURIComponent(match[1]);
  if (key && state.openDrawerKey !== key) {
    openDrawer(key);
  }
}

function openSpecModal() {
  $('#spec-modal').classList.remove('hidden');
  $('#spec-modal-backdrop').classList.remove('hidden');
  $('#spec-title').focus();
}

function closeSpecModal() {
  $('#spec-modal').classList.add('hidden');
  $('#spec-modal-backdrop').classList.add('hidden');
}

function toggleTeleprompter(force) {
  state.teleprompter = typeof force === 'boolean' ? force : !state.teleprompter;
  document.body.classList.toggle('teleprompter-fullscreen', state.teleprompter);
  renderMeeting();
}

function bindEvents() {
  $$('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('#toggle-show-closed').addEventListener('change', (e) => {
    state.showClosed = e.target.checked;
    renderNeedsYou();
  });

  $('#btn-refresh').addEventListener('click', () => {
    hydrateAll().then(() => toast('已刷新', 'info')).catch((err) => toast(err.message, 'error'));
  });

  $('#btn-new-spec').addEventListener('click', openSpecModal);
  $('#btn-close-spec-modal').addEventListener('click', closeSpecModal);
  $('#btn-cancel-spec').addEventListener('click', closeSpecModal);
  $('#spec-modal-backdrop').addEventListener('click', closeSpecModal);

  $('#spec-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('#spec-title').value.trim();
    if (!title) return;
    const submitBtn = $('#btn-submit-spec');
    submitBtn.disabled = true;
    try {
      const payload = {
        title,
        source_url: $('#spec-url').value.trim() || undefined,
        service_id: $('#spec-service').value.trim() || undefined,
        description: $('#spec-desc').value.trim() || undefined,
      };
      const res = await apiJson('/api/spec/start', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const card = res?.card || res;
      if (card?.thread_key) {
        state.cards.set(card.thread_key, card);
      }
      $('#spec-form').reset();
      closeSpecModal();
      switchTab('needs_you');
      renderAll();
      toast('S5 Grill 已启动 ✓', 'success');
    } catch (err) {
      toast(`发起失败：${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('#btn-close-drawer').addEventListener('click', closeDrawer);
  $('#drawer-backdrop').addEventListener('click', closeDrawer);

  $('#btn-teleprompter-mode').addEventListener('click', () => toggleTeleprompter());
  $('#btn-bookmark-latest').addEventListener('click', () => bookmarkWhisper(0));

  // P1-17: Track unsent form edits in memory keyed by thread_key + payload_sha
  $('#drawer-body').addEventListener('input', (e) => {
    if (!state.openDrawerKey) return;
    const target = e.target;
    const form = ensureSavedForm(state.openDrawerKey, state.drawerDisplayedSha);
    if (target.id === 'drawer-draft-input') {
      form.draft = target.value;
    } else if (target.id === 'drawer-spec-input') {
      form.spec_markdown = target.value;
    } else if (target.classList?.contains('grill-answer-input') && target.dataset.qid) {
      form.answers = form.answers || {};
      form.answers[target.dataset.qid] = target.value;
    }
  });

  // P1-18: Meeting selector change handler
  document.addEventListener('change', (e) => {
    if (e.target.id === 'meeting-selector') {
      state.activeMeetingId = e.target.value;
      state.meetingPinnedByUser = true;
      renderEarAlert();
      renderMeeting();
      renderBadges();
      refreshMeeting(state.activeMeetingId).catch(() => {});
    }
  });

  // Delegated click handlers across lists & drawer
  document.addEventListener('click', (e) => {
    const target = e.target.closest('button');
    if (!target) return;

    if (target.id === 'btn-drawer-load-latest') {
      if (state.openDrawerKey) {
        const latest = state.cards.get(state.openDrawerKey);
        if (latest) {
          state.drawerSnapshot = latest;
          state.drawerDisplayedSha = latest.payload_sha || '';
          state.drawerStalePending = false;
          renderDrawer();
        }
      }
      return;
    }
    if (target.id === 'btn-exit-teleprompter') {
      toggleTeleprompter(false);
      return;
    }
    if (target.id === 'btn-grill-accept-all') {
      submitGrillAnswers(true);
      return;
    }
    if (target.id === 'btn-grill-submit-edited') {
      submitGrillAnswers(false);
      return;
    }
    if (target.dataset.openDrawer) {
      openDrawer(target.dataset.openDrawer);
      return;
    }
    if (target.dataset.lessLikeThis) {
      executeCardChoice(target.dataset.lessLikeThis, 'less_like_this', undefined, target.dataset.sha);
      return;
    }
    if (target.dataset.calibrate) {
      const choice = target.dataset.vote === 'up' ? 'calibration_up' : 'calibration_down';
      executeCardChoice(target.dataset.calibrate, choice, { vote: target.dataset.vote }, target.dataset.sha);
      return;
    }
    if (target.dataset.grantOffer) {
      grantOfferForCard(target.dataset.grantOffer, target.dataset.sha);
      return;
    }
    if (target.dataset.undoLedger) {
      undoLedger(target.dataset.undoLedger);
      return;
    }
    if (target.dataset.revokeGrantKind) {
      revokeGrant(target.dataset.revokeGrantKind, target.dataset.revokeGrantTarget);
      return;
    }
    if (target.dataset.bookmarkWhisperIdx != null) {
      bookmarkWhisper(Number(target.dataset.bookmarkWhisperIdx));
      return;
    }
    if (target.dataset.drawerExec) {
      const card = state.drawerSnapshot || state.cards.get(state.openDrawerKey);
      if (!card) return;
      const action = target.dataset.cardAction;
      if (action === 'handoff_terminal') {
        $('#handoff-input')?.focus();
        return;
      }
      const edits = collectDrawerEdits(card);
      executeCardChoice(card.thread_key, target.dataset.drawerExec, edits, state.drawerDisplayedSha);
      return;
    }
    if (target.dataset.cardAction && target.dataset.key) {
      const key = target.dataset.key;
      const choice = target.dataset.choice;
      const action = target.dataset.cardAction;
      const sha = target.dataset.sha;
      if (action === 'open_detail' || action === 'handoff_terminal') {
        openDrawer(key);
        return;
      }
      if (action === 'grant_offer') {
        grantOfferForCard(key, sha);
        return;
      }
      executeCardChoice(key, choice, undefined, sha);
    }
  });

  // Delegated form submit for Hand-to-AI inside drawer
  document.addEventListener('submit', (e) => {
    if (e.target.id === 'handoff-form') {
      e.preventDefault();
      const input = $('#handoff-input');
      if (state.openDrawerKey && input?.value) {
        const text = input.value;
        input.value = '';
        sendHandoff(state.openDrawerKey, text);
      }
    }
  });

  // Global keyboard shortcuts: ⌥⌘J bookmark in meeting, Escape closes overlays
  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.metaKey && (e.code === 'KeyJ' || e.key.toLowerCase() === 'j')) {
      e.preventDefault();
      bookmarkWhisper(0);
      return;
    }
    if (e.key === 'Escape') {
      if (state.teleprompter) toggleTeleprompter(false);
      else if (state.openDrawerKey) closeDrawer();
      else closeSpecModal();
    }
  });

  window.addEventListener('hashchange', openCardFromHashIfPresent);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

bindEvents();
registerServiceWorker();
hydrateAll().catch(() => {});
connectSse();
