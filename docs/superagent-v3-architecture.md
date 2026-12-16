# SupaMec 3.0 · Personal SuperAgent — Authoritative Architecture & API Contract

## 1. Paradigm Shift (From "Feishu Mirror Client" to "Personal SuperAgent")

1. **No Raw Feishu Chat List in Sidebar**:
   - Feishu, Meego, Codebase, BITS, Oncall, and Mail operate strictly in the background as sensory nerves and execution hands.
   - Left sidebar displays **ONLY true Agent Sessions** (`kind IN ('chief', 'topic', 'meeting', 'codex')` where `hidden != 1`):
     - `chief` (`🏠 主分身`, pinned `#1`): Global SuperAgent stream — receives compact **Auto-Handled Receipt Cards** (`✅ 已替你回掉…`), proactive **1-Click Decision Cards**, **Live Watcher Notifications**, and general conversation/commands.
     - `topic:<slug>`: Multi-turn project/issue Agent Sessions automatically created or matched by topic/repo/stakeholder when Ghost encounters complex ongoing matters across Feishu, Meego, or Codebase.
     - `meeting:<id>`: Live runtime advisor & post-meeting synthesis sessions.
     - `codex:<id>`: Local `~/.codex` & isolated Git Worktree coding sessions.
   - Raw `lark:<chat_id>` channels live in the background (`channel_ring_buffer` + on-demand `GET /api/channels/lark/:chatId/context`), opened ONLY in the right-hand slide-over **原现场快照抽屉** when the user clicks a `[💬 看飞书原现场]` chip!

2. **Anti-Explosion 4-Tier Perception Funnel + Pluggable Platform Connectors (`engine/src/funnel.ts`)**:
   - **Ring-Buffer Storage (`channel_ring_buffer` table)**:
     - Every chat/channel keeps at most **`MAX_RING_PER_CHANNEL = 80`** rolling messages (older noisy rows are automatically pruned in SQL on insert!). 95% of noisy large-group chatter & bot notifications NEVER enter `session_messages` or LLM context, preventing both SQLite bloat and context explosion while remaining available for instant lookback when `@me` happens!
   - **Tier 0 Deterministic Sieve (0 LLM tokens)** -> passes ONLY if:
     1. Direct `p2p` message to user;
     2. `@me` or mentions user's name/alias;
     3. Matches an active **`LiveWatcher`** (`sender_id`, `chat_id`, `keywords`, `entity_id`);
     4. Matches an active `topic:*` / `codex:*` session's bound `chat_ids` / `service_ids` / VIP contact.
   - **Tier 1 Sliding-Window Burst Coalescer**:
     - Groups rapid message bursts per channel/fingerprint (e.g., `2500ms` window or bot alert bursts) into a single coalesced event before invoking Tier 2/3 cognition.
   - **Conversational Platform Connectors (`platform_connectors` table)**:
     - Declarative incremental watchers with watermark cursor (`cursor_value`) + adaptive polling interval (`base_interval_s` -> backs off up to `4x` on consecutive empty polls, resets immediately on hit):
       - `feishu_im` (active by default: `lark-cli im +chat-list --types p2p,group --sort-type ByActiveTimeDesc`)
       - `meego_mine` (`bytedcli --no-auto-upgrade meego todo list -j`)
       - `codebase_mrs` (`bytedcli --no-auto-upgrade codebase mr list --attention @me --state open -j` + local `code.byted.org` repo MRs)
       - `bits_mrs` (`bytedcli --no-auto-upgrade bits mr mine --author <user> -j`)
       - `lark_oncall` (`bytedcli --no-auto-upgrade lark-oncall ticket list -j` or read-only probe)
       - `custom_cli` (read-only CLI watcher created conversationally when user says e.g. `"帮我观察 Meego / Codebase 关于我的消息"`).

3. **AB-Fused Natural Autonomy + 100% White-Box `🔭 Live Watchers` (`engine/src/autonomy.ts`)**:
   - **Replaces the rigid 4-tier × 5-category CRUD table!**
   - **Layer 1 — Natural Executive Autonomy (`~/.supamec/memory/AUTONOMY.md` + `autonomy_rules`)**:
     - Day-1 smart default:
       - **Auto-Execute & Report (`auto_handled`)**: When `fact_certainty >= 0.85` (grounded in cited doc/code/calendar/history evidence), `reversible === true`, target is NOT in `ask_first_contacts` (Boss / external tenant / >=100-member broadcast), and zero hard redlines (no schedule/resource commitment, no approval/prod sign-off, no cross-chat private leak) -> Executes directly as user (zero watermark!) and posts a **SuperAgent Receipt Bubble** to `chief` (or matched `topic:*` session) with `[👀 看原现场]` `[↩ 撤回]` `[✋ 下次这类先问我]`.
       - **Proactive Ask with 1-Click Options (`needs_approval`)**: Otherwise surfaces a concise SuperAgent Decision Card with 1–3 concrete 1-click option buttons + `[⚡ 以后这类你自己定]`.
     - Clicking `[✋ 下次这类先问我]` or `[⚡ 以后这类你自己定]` or telling Twin in natural language appends/updates a human-readable rule in `AUTONOMY.md` + `autonomy_rules` and shows a transparent confirmation chip.
     - Single global emergency switch: `⏸ 暂停自动代办` (`POST /api/autonomy/pause`).
   - **Layer 2 — Stateful `🔭 Live Watchers` (`live_watchers` table + `~/.supamec/memory/WATCHERS.md`)**:
     - Created **explicitly** via chat (*"盯着刚跟张三说的接口改动，他回消息就通知我"*) OR **implicitly via Outbound Message Sniffing** (when user sends an outbound Feishu message containing follow-up/expectation intent such as `"发我" / "好了叫我" / "确认下" / "等你" / "几点"`, silently creates a read-only `auto_sniffed` watcher, updates top-bar `🔭 盯盘雷达 (N)`, and posts a quiet 1-line whisper pill with `[取消盯盘]`, zero popup interruption!).
     - Schema:
       ```ts
       export interface LiveWatcher {
         id: string;
         title: string;                 // 人话标题 e.g. "盯李四回复压测结论"
         origin: 'user_explicit' | 'auto_sniffed' | 'agent_followup';
         source_kind: 'feishu' | 'meego' | 'codebase' | 'bits' | 'any';
         target_chat_id?: string | null;
         target_sender_id?: string | null;
         target_sender_name?: string | null;
         match_keywords: string[];
         condition_desc: string;        // e.g. "李四发出压测报告或 P99 数据"
         on_match_action: 'notify' | 'propose_reply' | 'auto_reply' | 'run_prompt';
         action_prompt?: string | null;
         route_session_key: string;     // 'chief' or 'topic:...' or 'codex:...'
         status: 'active' | 'paused' | 'triggered' | 'expired' | 'cancelled';
         deadline_at?: number | null;
         triggered_at?: number | null;
         trigger_summary?: string | null;
         created_at: number;
         updated_at: number;
       }
       ```

4. **Codex Memory Skill: `PageIndex` × Karpathy `LLM Wiki` (`engine/skills/memory-ingest/SKILL.md` + `engine/src/knowledge.ts`)**:
   - Triggered via `POST /api/knowledge/ingest` (`{ input: string, note?: string, session_key?: string }`) OR automatically when user drops a URL / repo path / code block to remember in chat!
   - **Pipeline**:
     1. Detects source type (`feishu_doc` / `feishu_wiki` / `feishu_base` / `codebase_repo_or_mr` / `github` / `local_code` / `web_url` / `raw_snippet`) and fetches clean content into `~/.supamec/memory/sources/<id>.md`.
     2. Invokes Codex with `engine/skills/memory-ingest/SKILL.md` (with deterministic AST/heading fallback parser so offline/hermetic environments also build clean trees!) to produce:
        - **`PageIndex` Hierarchical Reasoning Tree** (`~/.supamec/memory/index/<id>.tree.json` + SQLite `knowledge_sources` & `knowledge_nodes`): nested `{ node_id, title, summary, anchor: { url?, file_path?, start_line?, end_line?, section? }, children[] }`.
        - **Karpathy `LLM Wiki` Synthesis** (`~/.supamec/memory/wiki/<slug>.md` + master `~/.supamec/memory/KNOWLEDGE_INDEX.md` with `[[wiki-links]]` and project tags).
     3. Streams live indexing steps (`trace.event`) and posts an interactive **`🧠 记忆树入库卡`** into the session with clickable tree nodes & 1-click follow-ups!

5. **Persona-Inspired Bubbles + SuperAgent `A2UI` Protocol + Real Feishu Avatars (`web/` & `mac/`)**:
   - **Real Feishu Avatars**:
     - `MemoryManager` probes `lark-cli api GET /open-apis/authen/v1/user_info --as user` (plus `lark-cli contact +get-user`) to capture `avatarUrl` for self, and caches peer avatars on demand.
     - `GET /api/avatar/:openIdOrMe` serves cached image bytes (or redirects/renders clean SVG avatar fallback) so `<img src="/api/avatar/me">` works reliably everywhere.
   - **SuperAgent `A2UI` Message Payload (`rich_meta.a2ui`)**:
     ```ts
     export interface A2UIEntityChip {
       kind: 'person' | 'feishu_context' | 'doc' | 'meego' | 'mr' | 'code' | 'url' | 'watcher' | 'knowledge_node';
       label: string;
       avatar_url?: string;
       chat_id?: string;
       message_id?: string;
       url?: string;
       file_path?: string;
       line?: number;
       node_id?: string;
       watcher_id?: string;
     }

     export interface A2UIActionButton {
       id: string;
       label: string;
       variant: 'primary' | 'secondary' | 'ghost' | 'danger';
       icon?: string;
       state?: 'idle' | 'loading' | 'done' | 'disabled';
       command: {
         kind:
           | 'approve_matter'
           | 'execute_option'
           | 'undo_ledger'
           | 'open_feishu_context'
           | 'open_url'
           | 'open_session'
           | 'spawn_topic_session'
           | 'spawn_codex_worktree'
           | 'tune_autonomy'        // { direction: 'ask_first' | 'auto_handle', scope_hint: string }
           | 'manage_watcher'       // { watcher_id, op: 'cancel' | 'pause' | 'resume' }
           | 'open_knowledge_node'
           | 'send_prompt';
         payload: Record<string, unknown>;
       };
     }

     export interface A2UICardBlock {
       card_kind: 'receipt' | 'decision' | 'watcher_created' | 'watcher_triggered' | 'knowledge_ingested' | 'connector_added' | 'insight';
       badge_label?: string;
       headline: string;
       bullets?: string[];
       entities?: A2UIEntityChip[];
       actions?: A2UIActionButton[];
       source_preview?: {
         channel_title: string;
         chat_id?: string;
         sender_name?: string;
         sender_avatar?: string;
         snippet: string;
       };
       tree_preview?: Array<{ node_id: string; title: string; summary: string; anchor_label?: string }>;
     }
     ```

---

## 2. REST & SSE Endpoints Added / Enriched in 3.0 (`engine/src/server.ts`)

- `GET /api/bootstrap-state` — Now includes:
  - `identity` (with `avatarUrl`, `userName`, `openId`),
  - `sessions` (**filtered to Agent Sessions ONLY**: `chief`, `topic:*`, `meeting:*`, `codex:*`!),
  - `liveWatchers` (`LiveWatcher[]`),
  - `connectors` (`PlatformConnector[]`),
  - `autonomy` (`{ paused, rules, markdown }`),
  - `knowledgeSummary` (`{ sourceCount, nodeCount, recentSources }`),
  - `openMatters`, `recentHandledMatters`, `activeLanes`, `pulseSummary`.
- `GET /api/avatar/:target` — Returns cached Feishu avatar image (`me` or `ou_xxx`) or crisp SVG fallback.
- `GET /api/channels/lark/:chatId/context` — Returns the raw Feishu conversation context from `channel_ring_buffer` + `session_messages` for the slide-over **原现场快照抽屉**!
- `POST /api/a2ui/action` — Unified 1-click handler for `A2UIActionButton.command`! Updates the originating message's button `state = 'done'`, executes the bound action (`approve_matter`, `execute_option`, `undo_ledger`, `tune_autonomy`, `manage_watcher`, `spawn_topic_session`, `spawn_codex_worktree`, `send_prompt`), and broadcasts `message.updated` + `watcher.updated` + `autonomy.updated`.
- `GET /api/watchers` / `POST /api/watchers` / `PATCH /api/watchers/:id` / `DELETE /api/watchers/:id` — Full CRUD & pause/resume/cancel for white-box `🔭 Live Watchers`.
- `GET /api/connectors` / `POST /api/connectors` / `PATCH /api/connectors/:id` / `POST /api/connectors/:id/poll` — Manage & trigger conversational platform watchers (`meego_mine`, `codebase_mrs`, `bits_mrs`, `lark_oncall`, `custom_cli`).
- `GET /api/autonomy` / `POST /api/autonomy/tune` / `POST /api/autonomy/pause` — Read/edit `AUTONOMY.md` & natural rules, toggle `⏸ 暂停自动代办`.
- `GET /api/knowledge` / `GET /api/knowledge/:sourceId` / `POST /api/knowledge/ingest` / `DELETE /api/knowledge/:sourceId` — Manage `PageIndex` trees + `LLM Wiki` pages and trigger live streaming `memory-ingest` Codex Skill!
- SSE Events on `/api/events` (and `/api/stream`):
  - Existing events preserved + `watcher.updated`, `connector.updated`, `autonomy.updated`, `knowledge.updated`!
