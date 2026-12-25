import { t } from './i18n.js'

/**
 * Warm Streaming Chief client & live stream card renderer (A2, A4, H5, Q113):
 * - Strictly complies with `askChief.spec.body` (`.strict()` — never sends unrecognized keys;
 *   sends the app the owner is changing as `chiefFocus`, never inside their own words).
 * - Streams live text deltas, tool-call cards (`tool_call` `argumentsJson` + `tool_result` `callId`/`isError`),
 *   progress heartbeats, self-check retries, and inline live App Preview cards (`H5`).
 * - Distinguishes `application/json` vs `text/event-stream` responses, rejects truncated streams lacking
 *   terminal `done`, validates `requestId` & `blockedReason`, and cancels in-flight turns on scope change.
 */

const inlinePreviewHtmlByApp = new Map()
let previewBridgeInstalled = false

function ensureChiefPreviewBridgeInstalled() {
  if (previewBridgeInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  previewBridgeInstalled = true
  window.addEventListener('message', ev => {
    const msg = ev.data
    if (!msg || msg.jsonrpc !== '2.0' || !ev.source) return
    const frames = typeof document !== 'undefined' && document.querySelectorAll
      ? [...document.querySelectorAll('iframe[data-chief-inline-preview-frame]')]
      : []
    const matched = frames.find(f => f.contentWindow === ev.source)
    if (!matched) return
    // The frame is sandboxed, so its origin is opaque and only '*' reaches it. The check above already picked the frame.
    const appId = matched.dataset.previewAppId
    const html = inlinePreviewHtmlByApp.get(appId)
    if (msg.method === 'ui/notifications/sandbox-proxy-ready' && typeof html === 'string' && html) {
      ev.source.postMessage({
        jsonrpc: '2.0',
        method: 'ui/notifications/sandbox-resource-ready',
        params: { html, reload: true },
      }, '*')
    } else if (msg.method === 'ui/initialize' && msg.id !== undefined) {
      ev.source.postMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2026-01-26',
          hostInfo: { name: 'SupaMec', version: '2.0' },
          hostCapabilities: {},
          hostContext: { displayMode: 'inline', locale: document.documentElement?.lang === 'en' ? 'en' : 'zh-CN', theme: 'light' },
        },
      }, '*')
    }
  })
}

const toolKinds = {
  ToolSearch: 'find', find_tool: 'find', list_obligations: 'tasks', get_entity_status: 'tasks', list_matters: 'tasks', list_clue_frames: 'tasks',
  search_events: 'messages', get_thread: 'messages', query_kb: 'brain', query_knowledge_base: 'brain',
  manage_memory: 'remember', write_knowledge_page: 'remember', create_draft: 'draft',
  invoke_subagent: 'assistant', harness_spawn: 'assistant', send_message: 'assistant', handoff_to_agent: 'assistant',
  run_workflow: 'assistant', wait: 'assistant', harness_board: 'assistant', harness_control: 'assistant',
  harness_status: 'assistant', list_agent_specs: 'assistant', define_agent: 'assistant',
  create_app: 'app', modify_app: 'app', preview_app: 'app', source_register_mcp: 'source', propose_source_declaration: 'source',
  owner_rules: 'rules', adjust_alerts: 'rules', watch_name: 'rules', Read: 'files', Grep: 'files', Glob: 'files', LS: 'files',
  Bash: 'command', execute: 'command', WebSearch: 'web', WebFetch: 'web',
}

/** What a tool does, in the owner's words. Tool names are the agent's own and mean nothing on screen. */
function chiefToolLabel(t, name) {
  const kind = String(name ?? '').split('__').pop()
  return t('tool_' + (Object.hasOwn(toolKinds, kind) ? toolKinds[kind] : 'other'))
}

export function createChiefStreamState() {
  return {
    active: false,
    requestId: null,
    scope: null,
    abortController: null,
    question: '',
    answerText: '',
    startedAtMs: 0,
    heartbeatElapsedMs: 0,
    selfCheckAttempt: 0,
    toolCalls: [], // { callId, name, inputPreview, status: 'running'|'done'|'failed', durationMs, startedAtMs }
    verificationBadge: null,
    slowSourceLabel: null,
    verifiedEvidenceRefs: [],
    appPreviews: [], // { appId, sessionId, title, tabs, summary, updatedAt }
    focus: null, // ChiefSurfaceFocus: { kind, targetId, title, activeTabId, stateSummary, editAppRequested }
  }
}

export function cancelChiefStream(state) {
  if (!state) return
  state.abortController?.abort()
  state.abortController = null
  state.active = false
  state.requestId = null
}

export function resetChiefStreamOnScopeChange(state) {
  if (!state) return
  cancelChiefStream(state)
  state.scope = null
  state.focus = null
  state.appPreviews = []
  inlinePreviewHtmlByApp.clear()
  state.toolCalls = []
  state.question = ''
  state.answerText = ''
  state.verificationBadge = null
  state.slowSourceLabel = null
  state.verifiedEvidenceRefs = []
}

export async function streamChiefAsk(core, state, { question, chiefFocus, scope = null, onUpdate }) {
  const trimmed = String(question ?? '').trim()
  if (!trimmed) throw new Error(t('conv_empty_text'))
  if (trimmed.length > 4000) throw new Error(t('mac_room_replyLimit'))

  cancelChiefStream(state)
  const ctrl = new AbortController()
  const requestId = crypto.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(16).slice(2)}`

  state.active = true
  state.requestId = requestId
  state.scope = scope
  state.abortController = ctrl
  state.question = trimmed
  state.answerText = ''
  state.startedAtMs = Date.now()
  state.heartbeatElapsedMs = 0
  state.selfCheckAttempt = 0
  state.toolCalls = []
  state.verificationBadge = null
  state.slowSourceLabel = null
  state.verifiedEvidenceRefs = []
  onUpdate?.()

  const body = {
    question: trimmed,
    ...(chiefFocus ? { chiefFocus } : {}),
    requestId,
    mainConversation: true,
    stream: true,
  }

  const timer = setInterval(() => {
    if (!state.active || state.requestId !== requestId) return
    state.heartbeatElapsedMs = Date.now() - state.startedAtMs
    onUpdate?.()
  }, 1000)

  let finalResult = null
  try {
    const directJson = await core.stream('POST', '/api/chief/ask', {
      body,
      signal: ctrl.signal,
      accept: 'text/event-stream, application/json',
      onEvent({ type, data }) {
        if (state.requestId !== requestId || ctrl.signal.aborted) return
        const payload = data && typeof data === 'object' ? data : {}
        if (payload.requestId && payload.requestId !== requestId) return
        const kind = payload.type ?? type
        if (kind === 'text_delta' || kind === 'chief.text_delta' || type === 'text_delta') {
          const delta = payload.delta ?? payload.text ?? ''
          if (typeof delta === 'string') state.answerText += delta
        } else if (kind === 'heartbeat' || type === 'heartbeat') {
          state.heartbeatElapsedMs = Number(payload.elapsedMs) || (Date.now() - state.startedAtMs)
        } else if (kind === 'tool_call' || kind === 'tool_start' || type === 'tool_call' || type === 'tool.start') {
          const call = payload.call ?? payload
          const callId = String(call.callId ?? call.id ?? `tc-${state.toolCalls.length + 1}`)
          const name = String(call.name ?? call.toolName ?? 'tool')
          const preview = typeof call.argumentsJson === 'string'
            ? call.argumentsJson.slice(0, 160)
            : typeof call.inputPreview === 'string'
              ? call.inputPreview.slice(0, 160)
              : call.args ? JSON.stringify(call.args).slice(0, 160) : ''
          const existing = state.toolCalls.find(item => item.callId === callId)
          if (existing) {
            existing.name = name
            if (preview) existing.inputPreview = preview
          } else {
            state.toolCalls.push({
              callId,
              name,
              inputPreview: preview,
              status: 'running',
              durationMs: null,
              startedAtMs: Date.now(),
            })
          }
          maybeCaptureAppPreview(state, name, call)
        } else if (kind === 'tool_result' || kind === 'tool_end' || type === 'tool_result' || type === 'tool.end') {
          const resObj = payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
            ? payload.result : payload
          const callId = String(payload.callId ?? resObj.callId ?? payload.id ?? '')
          const name = String(payload.name ?? payload.toolName ?? resObj.name ?? '')
          const target = (callId ? state.toolCalls.find(item => item.callId === callId) : null)
            ?? [...state.toolCalls].reverse().find(item => item.status === 'running' && (!name || item.name === name))
            ?? state.toolCalls.find(item => name && item.name === name)
          const failed = payload.isError === true || resObj.isError === true || payload.ok === false
          if (target) {
            target.status = failed ? 'failed' : 'done'
            target.durationMs = Number.isFinite(payload.durationMs) ? Math.round(payload.durationMs)
              : Number.isFinite(payload.elapsedMs) ? Math.round(payload.elapsedMs)
              : target.startedAtMs ? Math.max(1, Date.now() - target.startedAtMs) : null
          } else if (name) {
            state.toolCalls.push({
              callId: callId || `tr-${state.toolCalls.length + 1}`,
              name,
              inputPreview: typeof payload.output === 'string' ? payload.output.slice(0, 140) : '',
              status: failed ? 'failed' : 'done',
              durationMs: null,
              startedAtMs: Date.now(),
            })
          }
          maybeCaptureAppPreview(state, name, payload.output ?? payload.result ?? payload)
        } else if (kind === 'self_check_retry') {
          state.selfCheckAttempt = Number(payload.attempt) || (state.selfCheckAttempt + 1)
        } else if (kind === 'app_preview' || type === 'app.preview') {
          recordAppPreview(state, payload)
        } else if (kind === 'done' || type === 'done') {
          finalResult = payload.result ?? payload
        } else if (kind === 'error' || type === 'error') {
          throw new Error(payload.error ?? payload.message ?? t('mac_room_askUnavailable'))
        }
        onUpdate?.()
      },
    })

    if (directJson && typeof directJson === 'object' && !finalResult) {
      finalResult = directJson
    }
    if (ctrl.signal.aborted || state.requestId !== requestId) {
      throw new Error(t('mac_room_askUnavailable'))
    }
    // Never accept a truncated SSE stream that hit EOF without a terminal `done` or JSON body (#10).
    if (!finalResult) {
      throw new Error(t('mac_room_askUnavailable'))
    }
    if (finalResult.requestId && finalResult.requestId !== requestId) {
      throw new Error(t('mac_room_askUnavailable'))
    }
    if (finalResult.blockedReason) {
      throw new Error(String(finalResult.blockedReason))
    }
    if (finalResult.stoppedReason && finalResult.stoppedReason !== 'completed') {
      throw new Error(t('mac_room_askUnavailable'))
    }
    if (typeof finalResult.answer === 'string' && finalResult.answer.trim()) {
      state.answerText = finalResult.answer
    }
    state.verificationBadge = finalResult.verificationBadge ?? null
    state.slowSourceLabel = finalResult.slowSourceLabel ?? null
    if (Array.isArray(finalResult.verifiedEvidenceRefs)) {
      state.verifiedEvidenceRefs = finalResult.verifiedEvidenceRefs
    }
    if (Array.isArray(finalResult.toolCalls)) {
      for (const tc of finalResult.toolCalls) {
        if (!state.toolCalls.some(x => x.callId === tc.callId || x.name === tc.name)) {
          state.toolCalls.push({
            callId: tc.callId ?? `done-${tc.turn ?? 0}-${tc.name}`,
            name: tc.name,
            inputPreview: tc.argumentsJson ? String(tc.argumentsJson).slice(0, 140) : (tc.summary || (tc.args ? JSON.stringify(tc.args).slice(0, 120) : '')),
            status: (tc.isError === true || tc.ok === false) ? 'failed' : 'done',
            durationMs: Number.isFinite(tc.elapsedMs) ? Math.round(tc.elapsedMs) : null,
            startedAtMs: 0,
          })
        }
        maybeCaptureAppPreview(state, tc.name, tc)
      }
    }
    if (finalResult.appPreview) recordAppPreview(state, finalResult.appPreview)
    if (!state.answerText.trim()) throw new Error(t('mac_room_askUnavailable'))
    return { ok: true, reply: state.answerText }
  } finally {
    clearInterval(timer)
    if (state.requestId === requestId) {
      state.active = false
      state.abortController = null
      onUpdate?.()
    }
  }
}

function maybeCaptureAppPreview(state, toolName, payload) {
  let obj = payload
  if (typeof payload === 'string' && payload.trim().startsWith('{')) {
    try { obj = JSON.parse(payload) } catch { return }
  }
  if (!obj || typeof obj !== 'object') return
  if (obj.appPreview && typeof obj.appPreview === 'object') {
    recordAppPreview(state, obj.appPreview)
    return
  }
  if (/^(?:create_app|modify_app|preview_app|app_create|app_update)$/u.test(toolName) &&
      (obj.appId || obj.html || obj.previewHtml || obj.preview?.previewHtml || obj.preview?.html)) {
    recordAppPreview(state, obj)
  }
}

function recordAppPreview(state, raw) {
  const p = raw.preview && typeof raw.preview === 'object' ? raw.preview : raw
  const appId = String(raw.appId ?? p.appId ?? raw.id ?? raw.install?.appId ?? 'preview-app')
  const rawHtml = raw.previewHtml ?? p.previewHtml ?? p.html ?? raw.html ?? ''
  const previewHtml = typeof rawHtml === 'string' && rawHtml.length <= 4 * 1024 * 1024 ? rawHtml : ''
  const entry = {
    appId,
    sessionId: raw.sessionId ?? null,
    title: String(raw.title ?? raw.name ?? p.name ?? raw.manifest?.name ?? appId),
    tabs: Array.isArray(raw.tabs) ? raw.tabs : (Array.isArray(p.tabs) ? p.tabs : (Array.isArray(raw.manifest?.tabs) ? raw.manifest.tabs : [])),
    summary: String(raw.summary ?? raw.description ?? p.description ?? raw.manifest?.description ?? ''),
    previewHtml,
    updatedAt: Date.now(),
  }
  const idx = state.appPreviews.findIndex(x => x.appId === appId)
  if (idx >= 0) {
    if (!entry.previewHtml && state.appPreviews[idx].previewHtml) entry.previewHtml = state.appPreviews[idx].previewHtml
    state.appPreviews[idx] = entry
  } else {
    state.appPreviews.push(entry)
  }
  if (entry.previewHtml) inlinePreviewHtmlByApp.set(appId, entry.previewHtml)
}

export function renderHostFactsBadgesHtml(msg, esc) {
  const badges = []
  if (msg.verificationBadge === 'verifier_independent') {
    badges.push(`<span class="badge badge-green" data-host-facts="verified">✓ ${esc(t('chief_stream_host_verified'))}</span>`)
  } else if (msg.verificationBadge === 'slow_tail_converged') {
    badges.push(`<span class="badge badge-neutral" data-host-facts="converged">${esc(t('chief_stream_slow_converged'))}</span>`)
  } else if (msg.verificationBadge) {
    badges.push(`<span class="badge badge-warn">${esc(msg.verificationBadge)}</span>`)
  }
  if (Array.isArray(msg.verifiedEvidenceRefs) && msg.verifiedEvidenceRefs.length > 0) {
    badges.push(`<span class="badge badge-green mono" title="${esc(msg.verifiedEvidenceRefs.join(', '))}">${esc(t('chief_stream_evidence_count', { n: msg.verifiedEvidenceRefs.length }))}</span>`)
  }
  if (msg.slowSourceLabel) {
    badges.push(`<span class="text-xs muted">${esc(msg.slowSourceLabel)}</span>`)
  }
  return badges.length ? `<div class="row-wrap" style="gap:6px;margin-top:6px">${badges.join('')}</div>` : ''
}

export function renderChiefFocusBarHtml(state, esc) {
  const f = state?.focus
  if (!f) return ''
  const tabPart = f.activeTabId ? ` · ${esc(t('chief_focus_tab', { tab: f.activeTabId }))}` : ''
  return `<div class="between" data-chief-focus-bar style="padding:7px 12px;margin-bottom:8px;border-radius:11px;background:rgba(224,79,51,0.1);border:1.5px solid #E04F33;font-size:12px">
    <div class="row" style="gap:6px;min-width:0">
      <span class="led-dot purple"></span>
      <strong class="truncate">${esc(t(f.kind === 'session' ? 'chief_focus_session' : 'chief_focus_editing_app', { title: f.title }))}${tabPart}</strong>
    </div>
    <button type="button" class="btn-link" data-clear-chief-focus>${esc(t('chief_focus_clear'))}</button>
  </div>`
}

/** One app in the chief conversation: its page, and whatever the caller puts in the corner and below. */
export function renderAppPreviewCardHtml({ appId, title, summary, tabs, previewHtml }, esc, { corner = '', below = '' } = {}) {
  ensureChiefPreviewBridgeInstalled()
  if (previewHtml) inlinePreviewHtmlByApp.set(appId, previewHtml)
  const tabsHtml = tabs.map(tab => `<span class="badge badge-neutral">${esc(tab.title ?? tab.id)}</span>`).join('')
  const inlineFrame = previewHtml
    ? `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" data-chief-inline-preview-frame data-preview-app-id="${esc(appId)}" title="${esc(title)}" src="/app-sandbox.html" style="width:100%;height:260px;border:1px solid var(--pc-line,#E9E2D8);border-radius:10px;background:#FFFDF9;margin-top:8px"></iframe>`
    : ''
  return `<article class="mec-focus-card" data-chief-app-preview="${esc(appId)}" style="border:1.5px solid var(--pc-ink,#18181B);background:var(--sm-surface,#FFF8F0)">
    <div class="between">
      <div class="row" style="gap:8px">
        <span class="badge badge-green">${esc(t('chief_app_preview_title'))}</span>
        <strong>${esc(title)}</strong>
      </div>
      ${corner}
    </div>
    ${summary ? `<div class="text-xs muted">${esc(summary)}</div>` : ''}
    ${tabsHtml ? `<div class="row-wrap" style="gap:5px">${tabsHtml}</div>` : ''}
    ${inlineFrame}
    ${below}
  </article>`
}

export function renderChiefLiveStreamHtml(state, esc, { ownerAv, assistantAv, ownerName, agentName, sessions = [] }) {
  if (!state) return ''
  const blocks = []

  for (const prev of state.appPreviews) {
    const appSess = sessions.find(s => s.id === prev.sessionId || (s.kind === 'app' && s.packId === prev.appId))
    blocks.push(renderAppPreviewCardHtml(prev, esc, {
      corner: appSess
        ? `<button type="button" class="btn-ink-sm" data-sx-session="${esc(appSess.id)}">${esc(t('chief_app_preview_open'))} →</button>`
        : `<button type="button" class="btn-ink-sm" data-open-v2-app="${esc(prev.appId)}">${esc(t('chief_app_preview_open'))} →</button>`,
    }))
  }

  if (!state.active) return blocks.join('')

  const sec = Math.max(1, Math.round(state.heartbeatElapsedMs / 1000))
  const toolsHtml = state.toolCalls.map(tc => {
    const label = tc.status === 'running'
      ? t('chief_stream_tool_running', { name: chiefToolLabel(t, tc.name) })
      : tc.status === 'failed'
        ? t('chief_stream_tool_failed', { name: chiefToolLabel(t, tc.name) })
        : t('chief_stream_tool_done', { name: chiefToolLabel(t, tc.name), sec: ((tc.durationMs ?? 0) / 1000).toFixed(1) })
    const tone = tc.status === 'running' ? 'badge-purple' : tc.status === 'failed' ? 'badge-warn' : 'badge-green'
    return `<div class="row-wrap text-xs" data-chief-tool-card="${esc(tc.name)}" style="padding:6px 10px;border-radius:10px;background:var(--sm-surface-2,#F6EDE2);border:1px solid var(--pc-line,#E9E2D8);gap:8px">
      <span class="badge ${tone}">${esc(label)}</span>
    </div>`
  }).join('')

  blocks.push(`
    <div class="chat-row own">
      ${ownerAv(34)}
      <div class="stack-sm" style="gap:4px;align-items:flex-end">
        <div class="row text-xs"><span class="bold">${esc(ownerName)}</span></div>
        <div class="bubble-human"><div class="sx-auto-text">${esc(state.question)}</div></div>
      </div>
    </div>
    <div class="chat-row" data-chief-streaming-turn>
      ${assistantAv(34)}
      <div class="stack-sm" style="gap:6px;align-items:flex-start;max-width:640px">
        <div class="row text-xs" style="gap:8px">
          <span class="bold">${esc(agentName)}</span>
          <span class="badge badge-purple mono" data-chief-heartbeat>${esc(t('chief_stream_heartbeat', { sec }))}</span>
          ${state.selfCheckAttempt > 0 ? `<span class="badge badge-warn">${esc(t('chief_stream_self_check', { n: state.selfCheckAttempt }))}</span>` : ''}
        </div>
        ${toolsHtml ? `<div class="stack-sm" aria-label="${esc(t('chief_live_tools_a11y'))}" style="gap:5px;width:100%">${toolsHtml}</div>` : ''}
        <div class="bubble-neutral">
          <div class="sx-auto-text">${state.answerText ? esc(state.answerText) : `<span class="muted">${esc(t('chief_stream_thinking'))}</span>`}</div>
          ${renderHostFactsBadgesHtml(state, esc)}
        </div>
      </div>
    </div>`)

  return blocks.join('')
}
