# AIU-SPY 2.0 · Ghost Lark Digital Twin — Authoritative Architecture & API Contract

## 1. Product Essence & Non-Negotiable Principles

1. **Ghost Lark × Session-First Paradigm**:
   - Every interaction lives in a **Session** (`sessions` + `session_messages`), never in disconnected ticket tabs.
   - Four unified session kinds share one mixed session list filtered by the left rail:
     - `chief` (`session_key = "chief"`): **📌 🏠 幕僚长**, permanently pinned at `#1`. Narrates cross-session briefings, coordinates global instructions, memory, and delegation policies.
     - `lark` (`session_key = "lark:<chat_id>"` or `"lark:mail:<id>"` / `"lark:cal:<id>"`): Mirrors real Feishu 1v1, group, topic, calendar, and mail threads with automatic inline context unpacking (Docs/Wiki, Sheets/Base, `merge_forward`, Calendar conflict window, quoted messages) plus an overlaid **👻 Ghost Layer**.
     - `meeting` (`session_key = "meeting:<meeting_id>"`): Full-lifecycle **Meeting Room** (`scheduled` -> `live` runtime -> `ended` closeout) with auto-start on active meeting audio, screen-share-invisible HUD (`sharingType = .none`), live dual-track (`them` / `me`) transcript, rolling tactical synthesis, mid-meeting Q&A, and in-session post-meeting summary + action items.
     - `codex` (`session_key = "codex:<thread_id>"`): Mirrors real local `~/.codex` sessions AND Twin-spawned isolated Git Worktree coding sessions, backed by the **Four-Source Personal Engineering Pulse** (`~/.codex` + local Git repos + `bytedcli` Codebase/BITS/logs + domain-whitelisted work browser history).
2. **One Fact, One Home (Live Transclusion)**:
   - Every actionable item, ghost draft, delayed auto-send, executed action, meeting follow-up, or coding task is a single **`Matter`** row in SQLite (`matters`).
   - Origin session Ghost Layer, `🏠 幕僚长` Briefing cards, `SpyMac` Menu Bar glance, and Feishu Bot mobile interactive cards are **live projections** of the same `Matter`. Mutating a `Matter` anywhere updates all surfaces in real time via SSE (`matter.updated`) and collapses `seen_in_origin_at` items inside Chief Briefings.
3. **User-Controlled 4-Tier Delegation + Hard Safety Redlines**:
   - Tiers: `observe` (`👁 只观察`) < `approve` (`✋ 草拟待批`, cold-start default) < `delayed_auto` (`⏱ 延时代发`, default `60s` countdown ring, interceptable before send & undoable after send) < `full_auto` (`⚡ 立即全权代发`).
   - Effective tier = **strictest** across `(target session/person rule, matter category, confidence)` clamped by:
     - **Global Pause (`⏸ 全局静默`)**: Clamps everything to `approve`.
     - **Presence & Schedule (`Q12`)**:
       - Locked / away (`idle >= mac_idle_s`) or off-hours (`<09:00` or `>=21:00` local unless overridden): clamps `delayed_auto` & `full_auto` to `approve` (urgent VIP/deadline pushes to Feishu Bot mobile card; normal batches into return-to-Mac Chief Briefing).
       - `in_meeting === true`: allows `fact` category on explicitly delegated targets; holds non-`fact` matters for post-meeting Chief Briefing.
     - **4 Hard Redlines (NEVER auto-send even under `full_auto`)**:
       1. Concrete schedule/DDL/resource/headcount `commitment`
       2. Approval / production change / incident sign-off (`sensitive`)
       3. `@all` / `@所有人`, external tenant chat, or large group (`member_count >= 100`)
       4. **Cross-Session Privacy Leak**: Any draft using facts/evidence sourced from a *different* 1v1 or restricted group than `target_chat_id` MUST clamp to `approve` with `redline_reasons` naming the source session!
   - **100% Native Personal Identity**: Messages sent as the user via `lark-cli --as user` NEVER append `[AI/分身代回]` watermarks. Local UI marks them with `👻代发` + 1-click `撤回` + `补一句更正`.
4. **Full Live AI Thinking & Steering (Zero Dead Waiting)**:
   - Warm persistent `codex app-server --stdio` runtime (`CodexAppServerRuntime`, with `codex exec --json` fallback) streams L0 (`lane.status`), L1 (`trace.event` inline reasoning deltas + tool capsules + preliminary judgment), and L2 (full raw command, args, stdout/stderr, duration, exit code).
   - Supports mid-turn live steering (`POST /api/sessions/:key/steer` -> `turn/steer`) and instant stop (`POST /api/sessions/:key/interrupt` -> `turn/interrupt`).
5. **Strict Compliance Boundary**:
   - Official paths ONLY (`lark-cli --as user`, `@larksuiteoapi/node-sdk` `WSClient`, `lark-cli event`, `bytedcli`, `codex`, local CoreAudio/SQLite). Strictly zero `larkx` or `astra6.2`.
   - Browser history reader MUST filter strictly in SQL `WHERE` to explicit work/tech domains (`%.bytedance.net`, `%.byted.org`, `%.feishu.cn`, `%.larkoffice.com`, `github.com`, `%.github.com`, `stackoverflow.com`, `localhost`, `127.0.0.1`); private URLs are never read into application memory or persisted.

---

## 2. Shared Data Shapes (REST & SSE Contract)

### 2.1 `SessionSummary` (`GET /api/sessions`)
```ts
export type SessionKind = 'chief' | 'lark' | 'meeting' | 'codex';
export type AttentionState =
  | 'needs_you'        // 🔴 等你拿主意
  | 'auto_scheduled'   // ⏱ 延时代发倒计时中
  | 'investigating'    // 🔵 分身调查/思考中
  | 'ghost_draft'      // 👻 有草稿待看
  | 'auto_handled'     // 🟢 已全权代处理
  | 'watching'         // ⚪ 正常跟进
  | 'muted';           // 🔇 已静默折叠

export type DelegationMode = 'observe' | 'approve' | 'delayed_auto' | 'full_auto';

export interface ActiveLaneStatus {
  session_key: string;
  session_title: string;
  turn_id: string;
  step_label: string;       // L0 e.g. "正在用 bytedcli 查 MR !4521 · 第 3 步"
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  started_at: number;
  updated_at: number;
}

export interface SessionSummary {
  session_key: string;      // 'chief' | 'lark:<chat_id>' | 'meeting:<id>' | 'codex:<thread_id>'
  kind: SessionKind;
  subkind: string;          // 'chief' | 'p2p' | 'group' | 'topic' | 'scheduled' | 'live' | 'ended' | 'local_codex' | 'twin_worktree'
  title: string;
  subtitle?: string;        // e.g. repo branch, meeting time, department/role
  avatar_text?: string;
  pinned_rank: number;      // 'chief' = 1000, pinned lark = 100, normal = 0, muted = -100
  attention_state: AttentionState;
  delegation_mode: DelegationMode;
  unread_count: number;
  open_matter_count: number;
  countdown_ends_at?: number | null;
  active_lane?: ActiveLaneStatus | null;
  last_message_preview: string;
  last_message_sender?: string;
  last_activity_at: number;
  external_url?: string | null; // e.g. applink.feishu.cn / open_url
  metadata: Record<string, unknown>;
}
```

### 2.2 `SessionMessage` & `RichMeta` (`GET /api/sessions/:key`)
```ts
export type SessionMessageRole =
  | 'peer'                // 飞书对方/群友真实消息
  | 'me'                  // 我本人发出的真实消息（若 rich_meta.ghost_sent=true 则显示 👻代发）
  | 'ghost_annotation'    // 👻 锚定在某条消息旁的 1 行预判/拆包批注
  | 'whisper_user'        // 紫底：我在本会话对分身说的私密耳语
  | 'whisper_twin'        // 紫底：分身在本会话回我的私密分析
  | 'chief_briefing'      // 🏠 幕僚长结构化汇报简报（内含 matter_ids 活引用）
  | 'chief_user'          // 我在幕僚长会话里的全局指令
  | 'chief_twin'          // 幕僚长的直接回复
  | 'meeting_turn'        // 会议双轨逐字稿（rich_meta.track = 'them' | 'me'）
  | 'meeting_insight'     // 会议 Runtime 分身阶段小结 / 实时背调卡 / HUD 指导记录
  | 'meeting_summary'     // 会后同会话结构化总结 + 决议 + 待办
  | 'codex_user'          // Codex 会话用户指令
  | 'codex_twin';         // Codex 会话分身输出 / diff 摘要

export interface UnpackedContextCard {
  kind: 'doc' | 'wiki' | 'sheet' | 'base' | 'merge_forward' | 'calendar' | 'quote' | 'codebase_mr' | 'repo_context';
  title: string;
  summary: string;
  url?: string;
  conflict?: string;
  items?: string[];
}

export interface SessionMessage {
  id: string;
  session_key: string;
  ext_id: string;
  role: SessionMessageRole;
  sender_id?: string;
  sender_name?: string;
  reply_to_ext_id?: string | null;
  content: string;
  rich_meta: {
    ghost_sent?: boolean;
    ledger_id?: string;
    can_undo?: boolean;
    matter_id?: string;
    matter_ids?: string[];          // for chief_briefing live transclusion
    briefing_trigger?: string;      // 'return_from_idle' | 'meeting_ended' | 'routine' | 'manual'
    away_minutes?: number;
    unpacked?: UnpackedContextCard[];
    reactions?: string[];
    turn_id?: string;               // links to trace_events for L1/L2 folding
    trace_summary?: string;         // e.g. "查了 3 处（《发布SOP》、MR!4521、git log）· 4.2s"
    memory_ledger_id?: string;
    memory_summary?: string;
    track?: 'them' | 'me';
    advisor_kind?: 'fact_check' | 'stance' | 'mentioned' | 'qa_reply';
    diff_stat?: { files: number; insertions: number; deletions: number };
    diff?: string;
  };
  created_at: number;
}
```

### 2.3 `Matter` (Unified Single-Source-of-Truth Action/Decision Object)
```ts
export type MatterCategory = 'fact' | 'schedule' | 'stance' | 'commitment' | 'sensitive';
export type MatterStatus =
  | 'investigating'
  | 'pending_approval'
  | 'delayed_countdown'
  | 'executing'
  | 'sent'
  | 'intercepted'
  | 'dismissed'
  | 'undone'
  | 'failed';

export interface MatterChainNode {
  session_key: string;
  label: string;          // e.g. "#激励核心群" -> "⌨ fix-be-flow" -> "MR !4530"
  kind: SessionKind | 'external';
  url?: string;
}

export interface MatterEvidence {
  source_type: 'lark_chat' | 'lark_doc' | 'lark_calendar' | 'bytedcli' | 'git' | 'codex' | 'browser';
  source_session_key?: string; // used by Cross-Session Privacy Guard!
  is_restricted_source?: boolean;
  title: string;
  snippet: string;
  url?: string;
}

export interface Matter {
  id: string;
  origin_session_key: string;
  origin_title: string;
  anchor_msg_id?: string | null;
  kind: 'reply' | 'send' | 'calendar' | 'doc_comment' | 'codex_worktree' | 'git_pr' | 'meeting_followup';
  category: MatterCategory;
  priority: 'interrupt' | 'briefing' | 'silent_ledger'; // 🔴 / 🟡 / ⚪
  status: MatterStatus;
  delegation_tier_applied: DelegationMode;
  redline_reasons: string[];      // non-empty when clamped by redline or cross-session guard!
  countdown_ends_at: number | null;
  title: string;                  // concise 1-line matter headline
  judgment: string;               // Twin's preliminary decision & reasoning ("我的判断：...")
  confidence: number;             // 0..1
  draft_text: string;             // editable ghost draft (or PR/worktree brief)
  original_draft_text: string;
  evidence: MatterEvidence[];
  chain: MatterChainNode[];       // cross-session linkage
  scope_Dynamic_chips: Array<{
    id: string;
    label: string;                // e.g. "以后对「张三」的进度类直接延时代发"
    rule: {
      scope_type: 'session' | 'person' | 'category';
      scope_target: string;
      category?: MatterCategory;
      mode: DelegationMode;
    };
  }>;
  ops: ExecutionOp[];
  payload_sha: string;
  ledger_id: string | null;
  can_undo: boolean;
  seen_in_origin_at: number | null;
  seen_in_chief_at: number | null;
  resolved_via: string | null;
  turn_id: string | null;
  updated_at: number;
  created_at: number;
}
```

### 2.4 `TraceEvent` (Live L0 / L1 / L2 Full AI Thinking & Tool Stream)
```ts
export type TraceEventKind =
  | 'turn_start'
  | 'preliminary_judgment'
  | 'reasoning_delta'
  | 'tool_start'
  | 'tool_output'
  | 'tool_end'
  | 'draft_delta'
  | 'steered'
  | 'turn_end'
  | 'error';

export interface TraceEvent {
  id?: number;
  turn_id: string;
  session_key: string;
  matter_id?: string | null;
  seq: number;
  kind: TraceEventKind;
  title?: string;          // human-friendly capsule label e.g. "📄 读取飞书文档《Q4压测计划》"
  content?: string;        // reasoning text delta, preliminary judgment, or stdout snippet
  tool_name?: string;      // 'lark-cli' | 'bytedcli' | 'git' | 'rg' | 'shell'
  command?: string;        // exact command line for L2 inspector
  exit_code?: number | null;
  duration_ms?: number | null;
  confidence?: number | null;
  created_at: number;
}
```

---

## 3. HTTP Endpoints & SSE Events (`engine/src/server.ts`)

### 3.1 Core Ghost Lark Endpoints
- `GET /api/bootstrap-state` — One-shot initial hydration for fast startup:
  `{ identity, capabilities, globalPause, userState, activeLanes, sessions, openMatters, delegationRules, pulseSummary, labels }`
- `GET /api/sessions?filter=all|lark|meeting|codex` — Returns ordered `SessionSummary[]` (`chief` always `#1`) + `activeLanes`.
- `GET /api/sessions/:sessionKey` — Returns `{ session, messages, matters, tracesByTurn, unpackedContext, delegationRule }`; marks `unread_count = 0` locally (NEVER sends Feishu read receipt!) and sets `seen_in_origin_at` on open matters of that session.
- `POST /api/sessions/:sessionKey/message` — Unified dual-mode composer endpoint:
  - Body: `{ mode: 'whisper' | 'send_as_me', text: string, reply_to_msg_id?: string, effort?: string }`
  - When `mode === 'whisper'` (DEFAULT):
    - If `sessionKey` currently has an active running turn, automatically injects via `steerActiveTurn` (`turn/steer`) AND records `steered` trace event!
    - Otherwise appends `whisper_user` (or `chief_user` / `meeting` Q&A / `codex_user`) and starts a live streaming turn in that session's context!
  - When `mode === 'send_as_me'` (ONLY valid on `lark:<chat_id>`, requires explicit `confirm_direct_send: true` set by UI `Tab` mode):
    - Sends immediately via `lark-cli --as user` through `ActionExecutor` (logged in `ledger` + `session_messages` as `role: 'me'`, `ghost_sent: false`), and cancels/collapses any superseded pending draft Matter in that session.
- `POST /api/sessions/:sessionKey/steer` — `{ text: string, action?: 'conclude_now' | 'rethink' }` -> steers active turn (`turn/steer`).
- `POST /api/sessions/:sessionKey/interrupt` — `{}` -> immediately stops active turn (`turn/interrupt`).
- `POST /api/sessions/open` — Search/create session: `{ kind: 'lark' | 'codex' | 'meeting', query?: string, chat_id?: string, repo_path?: string, prompt?: string, create_worktree?: boolean }`.
- `POST /api/matters/:matterId/act` — Act on a `Matter` from ANY surface (`web` | `mac` | `feishu`):
  - Body: `{ action: 'approve' | 'edit_and_send' | 'intercept' | 'dismiss' | 'hand_to_me' | 'followup_correction', edited_text?: string, correction_text?: string, apply_scope_rule?: DelegationRuleInput, via?: 'web' | 'mac' | 'feishu' }`
  - Atomically updates `Matter`, executes ops (or stops countdown on `intercept`, or sends correction reply on `followup_correction`), optionally saves `apply_scope_rule`, updates Feishu Bot card if present, and emits `matter.updated` + `session.updated` + `ledger.update`.
- `GET /api/delegation` & `POST /api/delegation` & `DELETE /api/delegation/:id` — List/upsert/delete `delegation_rules`; `POST /api/delegation/pause` (`{ paused: boolean, duration_minutes?: number }`) toggles `⏸ 全局静默`.
- `GET /api/pulse` & `POST /api/pulse/refresh` — Returns the **Four-Source Personal Engineering Pulse** (`codexThreads`, `gitReposActivity`, `bytedActivity`, `whitelistedBrowserDocs`, `codingSoulSummary`, `todayNarrative`).
- `POST /api/meetings/:meetingId/control` — `{ action: 'pause' | 'resume' | 'start_manual' | 'end_now' | 'ask', question?: string }` — Controls live Meeting Room runtime (`Q13` pause switch + `Q10` live Q&A).
- `POST /api/briefing/generate` — Triggers/refreshes an immediate `🏠 幕僚长` briefing on demand.
- Existing backward-compatible endpoints (`/api/health`, `/api/status`, `/api/memory`, `/api/ledger`, `/api/undo`, `/api/state`, `/api/ear/*`, `/api/meeting/whisper/bookmark`, `/api/events` SSE) remain supported and enriched!

### 3.2 Real-Time SSE Events (`/api/events`)
- `session.updated`: `{ session: SessionSummary }`
- `message.created` / `message.updated`: `{ session_key: string, message: SessionMessage }`
- `matter.updated`: `{ matter: Matter }`
- `matter.countdown`: `{ matter_id: string, session_key: string, countdown_ends_at: number, remaining_ms: number }`
- `lane.status`: `{ activeLanes: ActiveLaneStatus[] }`
- `trace.event`: `{ event: TraceEvent }`
- `delegation.updated`: `{ globalPause: { paused: boolean, until: number | null }, rules: DelegationRule[] }`
- `pulse.updated`: `{ pulse: EngineeringPulseSnapshot }`
- `whisper`: `{ meeting_id: string, whisper: WhisperEntry }` (drives `SpyMac` `HUDController`, now supporting `conflict | gap | owner | mentioned | fact_check | stance | qa_reply`!)
- `badge`: `{ needs_you: number, delayed_count: number, active_lanes: number, in_meeting: boolean, meeting_paused: boolean, global_paused: boolean, ear_alert: boolean }`
