# `personal-agent-v2` — Locked Architecture Design Document

**Status**: Locked (`Pre-Phase P0-B`)  
**Target Repository**: `/Users/bytedance/Documents/Codex/2026-12-03/supamec/work/implementation/review`  
**Branch**: `implement/personal-agent-v2` (baseline `HEAD`: `696ddf7`, `origin/v2-p0-recorder` preserved at `82cc1a8f68e66a803f569a64e488e575ba8b395d`)  
**Delivery Topology**: Serial `Phase A (Stabilize, Gate & Proactivity)` → `Phase B (Sandbox, Runtime, Harness & Living KB)` → `Phase C (MicroVM, Native UI & E2E Acceptance)`

---

## 0. Toolchain Baseline & Index of 11 Locked Decisions

### 0.1 Verified Host & Language Baseline
- **`core/` (Node 24.15.0 Native TypeScript, Zero-Build Execution)**: Executes directly via `node --test 'core/test/**/*.test.ts'` and `node core/main.ts`. Governed by `core/tsconfig.json` (`"strict": true`, `"noUncheckedIndexedAccess": true`, `"erasableSyntaxOnly": true`, `"verbatimModuleSyntax": true`, `"allowImportingTsExtensions": true`, `"module": "nodenext"`, `"noEmit": true`). Uses built-in `node:sqlite` (`DatabaseSync`) with incremental migrations (`025-outbound-gate` and `026-super-agent-core` exist; new migrations start at `027-`).
- **`clients/supamec-mac/` (Swift 5.9, macOS 13+)**: Targets `SupaMecClient`, `SupaMecMac`, `SupaMecTests`. Verified via `sh clients/supamec-mac/test-native.sh` and packaged/ad-hoc signed via `sh clients/supamec-mac/host/build-host.sh`.
- **Host Binaries**: Installed: `node` (`v24.15.0`), `bun` (`1.3.14`), `codex` (`0.172.0`), `claude` (`2.1.335`), `opencode`, `lark-cli`, `bytedcli`, `/usr/bin/sandbox-exec`. Absent on host: `srt` (`@anthropic-ai/sandbox-runtime`), Apple `container` CLI.
- **Port & Privacy Hygiene**: Daemon binds `127.0.0.1:8766` (tests bind `:0`). All synthetic tests, evals, and documentation use synthetic identifiers only (`owner`, `peer_a`, `peer_b`, `user_01`, `collab_1`). Zero real colleague names or real outbound Feishu sends are permitted.

### 0.2 Summary of All 11 Locked Decisions

| ID | Locked Decision | Core Anchor |
|---|---|---|
| **D1** | Phased serial delivery (`Pre → A → B → C`), local `origin` sync, `v2-p0-recorder` preservation, locked doc before Phase A | `docs/architecture-personal-agent-v2.md` |
| **D2** | Live `core/main.ts` wiring (`observeOnly: false` live default, `FeishuWriter`, `canView`/`canRead`/`readSource`, `triageModel`, Wave-1) | `core/main.ts`, `core/engine.ts` |
| **D3** | Outbound `Initiative x SendMode` (`strict \| default \| auto-60s disallowed \| auto-silent >=10/14d`), child never inherits `auto-*` | `core/outbound/send-mode.ts` |
| **D4** | 6 unified hard red lines `R1–R6` + fail-closed `provenance`/`first_contact`/group audience + `DeskModel` `POST /api/drafts` fix | `core/outbound/gate.ts`, `DeskModel.swift` |
| **D5** | `auto-silent` defaults to `lark-cli --as user --idempotency-key` + `〔AI分身〕` + `(owner, stream)` 2-send breaker + `outbound_echo_registry`; opt-in `larkx` toggle with `>= 3s` jitter | `core/outbound/breaker.ts`, `core/outbound/echo.ts` |
| **D6** | Invisible `S0–S7` funnel (`suppress \| brief \| ledger \| interrupt`), `/api/desk` `{ pending_me, waiting_other, brief, suppressed_count }`, no `L0–L3` UI, `answered_unverified` image replies | `core/derive/funnel.ts`, `core/super-agent-api.ts` |
| **D7** | Tiered sandboxing without nested `srt` on Codex/Claude, deterministic canary probe, 8-dir `$HOME` deny + Claude `permissions.deny Read(...)`, `srt` Feishu domain exclusion (fail-closed), Keychain Vault, shadow-memory isolation | `core/runtime/sandbox.ts`, `VaultStore.swift`, `codex-isolation.ts` |
| **D8** | Unified 6-method `RuntimeAdapter` (`probe \| start \| steer \| events \| abort \| dispose`) across ACP, Claude `stream-json`, Codex `app-server`, PTY + 6-tool Local MCP (`maxSensitivity`) + optional Phase C `apple/container` microVM | `core/runtime/*.ts`, `core/mcp/server.ts` |
| **D9** | 2026 4-state Dynamic Harness (`running \| waiting \| blocked \| stopped`) replacing 11-state WorkLoop; `runs \| sessions \| events \| board_messages \| shared_tasks`; crash recovery via `native_session_id`/`boot_epoch`/`pid`/`pgid`; `@earendil-works/pi-agent-core` eval with SDK-independent SQLite state | `core/harness/*.ts` |
| **D10** | Full dynamic orchestration tools (`define_agent`, `spawn`, `post_board`/`read_board`/`message_agent`, `wait`, `task_*`, `steer`/`interrupt`/`switch_model`/`kill`, `run_workflow`) + `I1–I7` & Loopholes `1–4` + `SKILL.md` SOPs | `core/harness/tools.ts`, `core/harness/engine.ts` |
| **D11** | Dual-brain Living KB (`private-brain/` vs `work-brain/` under `~/.supamec/brains/`), dual isolated `gbrain` / `SQLite FTS5 + sqlite-vec` (Loophole 6), 4 trust tags + Loophole 5 (`auto-silent -> default`), network-disabled worktree `dream` + revert-to-regression-eval, `open_id` people index, Surpass `1–3` | `core/knowledge/*.ts` |

---

## 1. System Context & 3-Layer Split

`personal-agent-v2` decouples sensory collection, durable cognition/safety, and native presentation into three strict layers communicating over typed contracts on loopback (`127.0.0.1:8766`, bearer token `X-SupaMec-Token` in `~/.supamec/v2/api-token`).

```
+-----------------------------------------------------------------------------------+
| LAYER 3: SupaMecClient Native SwiftUI Spatial Desk (clients/supamec-mac/)          |
|  - 3-Plane Desk (/api/desk): 待你处理 (pending_me) | 等对方 (waiting_other) | 简报 |
|  - Collapsed Noise Counter: "已替你挡下 N 条" (suppressed_count); ZERO L0-L3 tab    |
|  - Red-Line 2-Tap Confirmation (POST /api/drafts -> POST /api/intents/:key/approve)|
|  - Harness Cockpit: + Add Agent, createSpec/saveSpec, Steer, Model Switch, Stop   |
|  - Keychain Vault (VaultStore.swift) & KB Dream Diff / 1-Click Revert             |
+-----------------------------------------+-----------------------------------------+
                                          | Loopback HTTP/SSE (127.0.0.1:8766)
                                          v
+-----------------------------------------------------------------------------------+
| LAYER 2: Core Kernel (core/, Node 24 Native TS + node:sqlite)                     |
|  +---------------------------+  +------------------------+  +-------------------+ |
|  | Perception & Proactivity  |  | Outbound Safety Gate   |  | Living Dual-Brain | |
|  | - triageModel + chat-intake|  | - Initiative x SendMode|  | - private-brain/  | |
|  | - S0-S7 (suppress|brief|  |  | - R1-R6 Hard Red Lines |  |   (private-kb)    | |
|  |   ledger|interrupt)       |  | - (owner,stream) 2-send|  | - work-brain/     | |
|  | - evaluateProactiveTrigger|  |   breaker & echo reg.  |  |   (work-kb)       | |
|  +---------------------------+  +------------------------+  +-------------------+ |
|  +------------------------------------------------------------------------------+ |
|  | 2026 Dynamic Harness Engine (runs | sessions | events | board | shared_tasks) | |
|  | - 4 States: running | waiting | blocked | stopped                            | |
|  | - Orchestration Tools, Invariants I1-I7 & Loopholes 1-4                      | |
|  | - RuntimeAdapter (ACP | Claude stream-json | Codex app-server | PTY | MicroVM| |
|  | - Tiered Sandboxing + Canary Probe + Shadow-Memory Lock + Local MCP (6 tools)| |
|  +------------------------------------------------------------------------------+ |
+-----------------------------------------+-----------------------------------------+
                                          | Typed Connectors & Adapters
                                          v
+-----------------------------------------------------------------------------------+
| LAYER 1: Connectors & Sensory Ingestion (core/connectors/, core/adapters/)        |
|  - Feishu Read: feishu-cli/connector.ts (IM, chats, threads, avatars, open_id)    |
|  - Feishu Write: lark-cli (--as user --idempotency-key) & larkx (human/opt-in)    |
|  - Wave-1 Capabilities: bpm, securityFde, oncall, scm (sources-bundle.ts)         |
|  - Card & Intake Normalization: card-router.ts (per-row split), chat-replies.ts   |
+-----------------------------------------------------------------------------------+
```

### 1.1 Layer Responsibilities & Boundaries
1. **Layer 1 (`connectors` & sensory ingestion)**:
   - Reads external streams (`feishu-cli/connector.ts`), Wave-1 SoR capabilities (`core/adapters/sources-bundle.ts`: `bpm`, `securityFde`, `oncall`, `scm`), and card notifications (`core/derive/card-router.ts`).
   - All external inputs enter as untrusted observations tagged with source `ref`, stream sensitivity (`'normal' | 'l4' | 'unknown'`), and provenance.
   - Outbound side-effect execution routes through `FeishuWriter` (`core/connectors/feishu/write.ts`) or fail-closed `createFailClosedOutboundConnector()` when `--observe-only` is active.
2. **Layer 2 (`core/` kernel)**:
   - **Daemon Entry (`core/main.ts`)**: Live runtime defaults (`observeOnly: false` when live runtime is enabled via `~/.supamec/v2/config.json` or CLI; `--observe-only` / unit test overrides preserve safe dry-run), real `policy.canView` and `knowledgePolicy.canRead` over `'normal' | 'l4' | 'unknown'` (never `() => true`), real `knowledgePolicy.readSource` (never `async () => null`), and `config.triageModel` wired into `ChatWorker` / `ChiefAgent`.
   - **Storage (`~/.supamec/v2/super-agent.sqlite`)**: Migrations `001..026` plus `027-outbound-v2`, `028-proactivity-and-desk`, `029-dynamic-harness`, `030-living-knowledge-base`. Retrieval vectors/FTS5 live in two isolated KB databases under `~/.supamec/brains/`.
   - **Harness, Sandbox, MCP, KB & Proactivity**: Enforce all security invariants (`I1–I7`, `R1–R6`, Loopholes `1–6`) independently of UI or external CLI behavior.
3. **Layer 3 (`SupaMecClient` native SwiftUI desk)**:
   - Consumes `/api/desk`, `/api/drafts`, `/api/intents/:key/approve`, `/api/harness/*`, and `/api/memory/*`.
   - Never parses raw internal funnel tiers (`L0–L3`), never executes bare unsandboxed `Process()` commands, and never stores secrets in plaintext JSON.

---

## 2. Data Flow & Outbound Safety

### 2.1 Ingestion, Memory-Aware Triage & Contract Validation
1. **Card & Message Normalization (`core/derive/card-router.ts`, `core/derive/chat-intake.ts`)**:
   - `extractBatchDigestEntries` in `card-router.ts` splits multi-row batch digest cards into independent entries with per-row `quote`, `anchor`, `sender`, and table/card type discrimination (eliminating the shared-quote collision bug across split candidates).
   - `chat-intake.ts` queries `owner_memory` and `work-brain` (`kb`) for sender aliases (`open_id` people index), relationship context, and active owner rules during intake rather than discarding stored memory.
   - `G062`/`G063` shared-DM `localMsgIds` collision in evaluation/replay is eliminated by keying synthetic/recorded DM cursors on `(stream, messageRef)`.
2. **Cognition & Output Contract (`core/chief/agent.ts`, `core/contract/validate.ts`)**:
   - `ChiefAgent` replaces its blind `slice(0, 20)` memory read with scored/ranked retrieval bounded by token budget and `maxSensitivity` (`'normal' | 'l4' | 'unknown'`).
   - Live outputs from `ChatWorker` and `ChiefAgent` pass through `validateVerdict`, `degradeChatTitle`, and `degradeChiefAnswer` (`core/contract/validate.ts`) before persistence or display.
   - `triageModel` (`cfg.gateway.triageModel`) is wired directly into `ChatWorker` / `ChiefAgent` triage execution.

### 2.2 Invisible Perception Funnel (`S0–S7`) & `/api/desk` Contract
The 8-stage internal perception pipeline (`S0–S7` in `core/derive/funnel.ts`) classifies every inbound item using the semantic enum:
- **`suppress`**: Noise, muted stream/sender/template, resolved/stale SoR, low-signal chatter. Counted for transparency only.
- **`brief`**: Digest-only context updates, non-urgent FYI, overnight KB dream summaries.
- **`ledger`**: Actionable obligation tracked on the desk (`pending_me` or `waiting_other`).
- **`interrupt`**: P0 oncall, critical security, or imminent deadline breaking focus/quiet hours via `evaluateProactiveTrigger` (`core/proactivity/engine.ts` wired into `core/engine.ts`, reusing `proactive_cooldowns` from `026-super-agent-core`).

**External Desk API (`GET /api/desk`)**:
External UI receives zero `L0–L3` or `T0–T3` tier identifiers. `core/super-agent-api.ts`, `core/api-schemas.ts`, and `core/personal-ledger.ts` expose strictly:
```json
{
  "pending_me": [],
  "waiting_other": [],
  "brief": [],
  "suppressed_count": 0
}
```
Mapped in `SupaMecClient` to: **待你处理** (`pending_me`), **等对方** (`waiting_other`), **简报** (`brief`), and a single collapsed footer line **已替你挡下 N 条** (`suppressed_count`). The legacy `L0-L3 漏斗` tab is removed.

**Image / Screenshot Reply Classification (`answered_unverified`)**:
In `core/domain.ts`, `core/derive/chat-replies.ts`, and `core/storage/reply-waits.ts`, non-text image/screenshot-only replies on active `waiting_other` reply waits transition to **`answered_unverified`** instead of silently dropping or falsely marking `done`.

### 2.3 Outbound Gate: `Initiative x SendMode` & 6 Unified Hard Red Lines (`R1–R6`)

Every outbound intent evaluates two orthogonal axes inside `core/outbound/gate.ts` and `core/outbound/send-mode.ts`:

| Axis | Allowed Values | Semantics & Enforcement |
|---|---|---|
| **`Initiative`** | `strict \| normal \| proactive` | Controls *when* the agent may propose or initiate a message/follow-up (stored in `outbound_send_modes`). |
| **`SendMode`** | `strict \| default \| auto-60s \| auto-silent` | Global default is **`default`** (human confirmation required). **`auto-60s` is globally disallowed** (rejected at schema/policy validation). **`auto-silent`** is eligible **only** per `(owner, contact_ref, category)` where `send_mode_promotion_events` (`028-proactivity-and-desk`) proves **`>= 10` unmodified owner-approved drafts within the trailing `14` days** (`unmodified_14d_count >= 10`). |
| **Child Inheritance** | `<= 'default'` | Spawned/forked child sessions **NEVER** inherit `auto-*`; any child `SendMode` is clamped to `<= 'default'`. |

**6 Unified Hard Red Lines (`R1–R6`)** (`core/domain.ts`, `core/outbound/intents.ts`, `core/outbound/gate.ts`):
Any triggered red line forces human confirmation (blocking `auto-silent`) and requires explicit owner acknowledgment:
1. **`R1` (`sensitive_disclosure`)**: Target payload/provenance sensitivity is `'l4'` or `'unknown'`. Missing `provenance` defaults to `'unknown'` (**fail-closed**; never `[]`).
2. **`R2` (`business_write`)**: BPM, approval, release, or SoR state-mutating writes.
3. **`R3` (`git_push_or_mr`)**: `git push`, MR/PR creation, or merge actions.
4. **`R4` (`first_contact`)**: Fail-closed check: triggered unless `ownerHasSentToTarget === true` (DM) or `ownerHasPostedInTarget === true` (group/topic) — `undefined` triggers `first_contact` (never `=== false`).
5. **`R5` (`commitment`)**: Explicit ETA, date/deadline promise, or resource/headcount/budget commitment.
6. **`R6` (`large_audience`)**: `@all` / `@所有人`, presence of external tenant members, or `audience.length >= 100`.

### 2.4 Outbound Transport, Anti-Ping-Pong & `DeskModel.swift` Repair
```
Draft Created (POST /api/drafts)
  |  validates opSchema ('send' | 'reply'), targetKind ('dm'|'group'|'topic'|'agent'), audience
  |  computes R1-R6 + Loophole 5 trust downgrade (agent_dreamed/third_party_untrusted -> 'default')
  v
[Human Gate: 'default' / 'strict' / Red Lines Present]
  |-- Red lines present -> UI shows Red-Line Confirmation (NO hardcoded acknowledgedRedLines: true)
  |-- Owner confirms (2nd tap if red lines) -> POST /api/intents/:key/approve
  |-- Transport: `larkx` (NO `〔AI分身〕` suffix)
  v
[Auto-Silent Gate: eligible >=10/14d AND zero R1-R6 AND zero Loophole 5]
  |-- Check per-(owner, stream) 2-consecutive-send breaker (`outbound_breaker_v2`)
  |-- Check 1-hop anti-ping-pong (`outbound_echo_registry` + `anti-pingpong.ts`)
  |-- Default Transport: `lark-cli --as user --idempotency-key <key>` + mandatory `〔AI分身〕` suffix
  |-- Optional Toggle (default OFF): `larkx` with explicit ban-risk warning + `>= 3s` jitter
  v
Record in `outbound_echo_registry` (`message_id`, `stream`, `content_hash`, `reply_prefix_hash`, `send_channel`, `expires_at`)
```
- **Swift `DeskModel.swift` (`startApproveBuffer`) Fix**: Decouple Core Outbound from `funnelPage != nil` (governed solely by Core API readiness); call `POST /api/drafts` and `POST /api/intents/:key/approve` (never `/api/outbound/*`); emit `op.kind = "send" | "reply"` (never `"message.send"`); derive `targetKind` and non-empty `audience` from episode metadata; surface all non-2xx errors visibly in toast/inline UI.
- **Per-`(owner, stream)` Circuit Breaker (`027-outbound-v2`)**: Replaces global owner lock so a 2-consecutive-auto-send trip in stream A never blocks stream B. Legacy `outbound_breaker` rows migrate to `stream = '_legacy_global'`.

---

## 3. Execution, Sandbox & Runtime Architecture

### 3.1 Unified 6-Method `RuntimeAdapter`
All agent runtimes implement the exact 6-method TypeScript contract in `core/runtime/adapter.ts`:
```ts
export interface RuntimeAdapter {
  readonly runtimeId: string
  probe(spec: SandboxProbeRequest): Promise<SandboxProbeResult>
  start(spec: RuntimeStartRequest): Promise<RuntimeHandle>
  steer(handle: RuntimeHandle, input: SteerInput): Promise<void>
  events(handle: RuntimeHandle): AsyncIterable<RuntimeEvent>
  abort(handle: RuntimeHandle, reason: string): Promise<void>
  dispose(handle: RuntimeHandle): Promise<void>
}
```
Four Phase B adapters implement `RuntimeAdapter`:
1. **`core/runtime/acp-adapter.ts`**: Generic ACP JSON-RPC 2.0 over stdio/socket.
2. **`core/runtime/claude-adapter.ts`**: Native Claude Code `stream-json` protocol (`claude` `2.1.335`).
3. **`core/runtime/codex-adapter.ts`**: Native Codex `app-server` protocol (`codex` `0.172.0`).
4. **`core/runtime/pty-adapter.ts`**: PTY escape hatch (`opencode` / shell tools), wrapped inside `srt`.

### 3.2 Adapter-Tiered Sandboxing & Deterministic Pre-Launch Canary Probe
macOS Seatbelt (`sandbox-exec`) **cannot be nested** (nested invocations exit `71` `Operation not permitted`). Therefore:

| Runtime | Sandbox Mechanism | Network Policy | Fail-Closed Condition |
|---|---|---|---|
| **Codex (`0.172.0`)** | **Native Codex sandbox ONLY** (NEVER nested `srt`) + `$HOME` read blocklist + explicit `--add-dir ~/.supamec/brains/work-brain` + shadow-memory isolation | Controlled by Codex sandbox + `work-brain` read scope | `codex sandbox -- cat <canary>` canary probe fails → `sandbox_unavailable` |
| **Claude (`2.1.335`)** | **Native Claude sandbox ONLY** (NEVER nested `srt`) + `$HOME` read blocklist + injected **`permissions.deny Read(...)`** rules (because Claude `Read`/`Grep` can bypass Seatbelt) | Controlled by Claude permission rules + deny list | Seatbelt/permission canary probe fails → `sandbox_unavailable` |
| **`opencode` / PTY / 3rd-party MCP** | **`srt` wrapper** (`@anthropic-ai/sandbox-runtime`) | Explicit **Feishu domain exclusion** (`*.feishu.cn`, `*.larksuite.com`, `*.larkoffice.com`, `open.feishu.cn`) | `srt` binary missing on `PATH` or `srt` canary fails → `sandbox_unavailable` |
| **MicroVM (Phase C Optional)** | **`apple/container` microVM** (`microvm-adapter.ts`) | Rakazo Apache-2.0 `nft` egress rules (`nft-rules.ts`) | Graceful degradation to tiered host sandbox if `container` CLI absent |

- **Deterministic Pre-Launch Canary Probe (`RuntimeAdapter.probe()`)**: Before any runtime session launches, `probe()` places a canary secret file outside the allowlist and runs deterministic OS/CLI checks (`codex sandbox -- cat <canary>`, Seatbelt/`srt` canary). **Never executed via an LLM turn**. Any canary read succeeding or sandbox binary missing aborts launch with `sandbox_unavailable`.
- **8-Directory `$HOME` Read Blocklist**:
  External CLI sandboxes allowlist only the assigned repo/worktree and `~/.supamec/brains/work-brain/` (while explicitly blocking `private-brain/`):
  1. `~/.supamec/` (blocking `v2/`, `codex-home/`, `brains/private-brain/`, etc.; only `~/.supamec/brains/work-brain/` is explicitly allowlisted)
  2. `~/.local/share/local-gateway/data/gateway/`
  3. `~/.config/supamec/gateway-home/`
  4. `~/.superagent/`
  5. `lark-cli` token directories (`~/.lark-cli/`, `~/.config/lark-cli/`)
  6. `~/.ssh/`
  7. `~/.aws/`
  8. `~/.config/gh/`

### 3.3 Keychain Vault, Bare `Process()` Removal & Shadow-Memory Fix
1. **Bare `Process()` Elimination (`SuperAgentStore.swift:1861-1876`, Phase A `A5`)**: Replace/disable raw `Process()` execution in `executeLiveLocalCLI` that bypassed `.readOnly` and sandboxing; route execution through Core `RuntimeAdapter` / sandboxed execution or fail closed with an explicit error when `.readOnly` or sandbox is unavailable.
2. **Keychain Vault Migration (`VaultStore.swift`, `core/security/vault.ts`, Phase A `A5`)**: Migrate all secrets out of plaintext `~/.superagent/.vault-secrets.json` into macOS Keychain (`SecItemAdd`/`SecItemCopyMatching`), then securely delete `.vault-secrets.json`. Vault tokens are never injected into external CLI or MCP child environments.
3. **Shadow-Memory Split Closure (`engine/src/runner/codex-isolation.ts`, `core/runtime/shadow-memory.ts`, Phase A `A5`)**:
   - Remove `'config.toml'` from `SAFE_AUTH_AND_CONFIG_FILES` in `codex-isolation.ts:25` (keep `['auth.json']` only) so `~/.supamec/codex-home/config.toml` never symlinks `~/.codex/config.toml` (which enables `memories = true`, `generate_memories = true`, `use_memories = true`).
   - Materialize an isolated `0600` `config.toml` inside `~/.supamec/codex-home/` forcing `features.memories = false` and `[memories]\ngenerate_memories = false\nuse_memories = false`.
   - Quarantine/remove stale `memories_1.sqlite`, `memories_v2_1.sqlite`, and `memories_v2/` inside `~/.supamec/codex-home/` without modifying the user's `~/.codex/config.toml`.
   - Every Codex/Claude spawn explicitly passes `-c features.memories=false -c memories.generate_memories=false -c memories.use_memories=false` (`ThreadMemoryMode=disabled`) or Claude auto-memory-disable flags.

### 3.4 Local MCP Server (`core/mcp/server.ts`, `core/mcp/stdio.ts`, Phase B `B2`)
- Built on `@modelcontextprotocol/sdk@1.32.2`, exposing the exact 6 tools from `core/chief/tools.ts`: `search_events`, `get_thread`, `list_obligations`, `get_entity_status`, `manage_memory`, and `create_draft`.
- Enforces session-bound `maxSensitivity` (`'normal' | 'l4' | 'unknown'`): external CLI sessions default to `'normal'` (blocking `'l4'` and `'unknown'` streams/sources).
- Runs with sanitized environment variables (zero Vault secrets or Feishu tokens).
- `manage_memory` executed via external/MCP sessions stamps `origin: 'agent_inferred'` (fixing the bug where `owner_local` made `proposeLearning` unreachable).

---

## 4. 2026 Dynamic Harness Engine

### 4.1 Durable 4-State Kernel & SQLite Schema (`029-dynamic-harness`)
The legacy 11-state hardcoded `WorkLoop` waterfall is completely replaced by a thin durable kernel in `core/harness/`:

- **Exact 4 States**: **`running | waiting | blocked | stopped`** (enforced via SQL `CHECK` constraint on both `runs.state` and `sessions.state`).
- **5 Generic Tables (`core/harness/store.ts`, migration `029-dynamic-harness`)**:
  1. `runs`: `run_id`, `owner`, `title`, `goal`, `state`, `origin_stream`, `origin_ref`, `max_depth` (default `2`), `max_children` (default `6`), `outbox_frozen` (`0 | 1`), `blocked_reason`, `created_at`, `updated_at`, `stopped_at`.
  2. `sessions`: `session_id`, `run_id`, `parent_session_id`, `depth`, `agent_spec_id`, `runtime_id`, `model`, `role`, `workspace_mode` (`inherit | worktree | remote`), `cwd`, `worktree_path`, `sandbox_tier` (`seatbelt_ro | seatbelt_rw | srt | microvm | ssh_remote`), `native_session_id`, `boot_epoch`, `pid`, `pgid`, `taint_tags_json`, `max_sensitivity` (`normal | l4 | unknown`), `state`, `blocked_reason`, `stop_requested_at`, `exit_code`, `summary`, `created_at`, `updated_at`.
  3. `events`: Append-only event log (`seq AUTOINCREMENT`, `run_id`, `session_id`, `kind`, `taint_tags_json`, `payload_json`, `artifact_sha256`, `created_at`).
  4. `board_messages`: Shared run coordination board (`msg_id`, `run_id`, `from_session_id`, `to_session_id`, `topic`, `body`, `trust_tag`, `taint_tags_json`, `delivered_at`, `acked_at`, `created_at`).
  5. `shared_tasks`: Atomic CAS task DAG (`task_id`, `run_id`, `title`, `description`, `required_role`, `status` `open|claimed|done|blocked|cancelled`, `claimed_by_session_id`, `version`, `result_summary`, `created_at`, `updated_at`).

### 4.2 Crash Recovery & `@earendil-works/pi-agent-core` Evaluation
- **Crash Recovery (`recoverOnStartup()`)**: On daemon restart, inspects `boot_epoch`, OS `pid`/`pgid`, and `native_session_id`. Sessions whose native session can safely resume transition to **`waiting`**; unrecoverable sessions transition to **`stopped`**. **Irreversible external side effects are never replayed**.
- **Single-Agent Loop Evaluation**: Phase B (`B3`) first evaluates `@earendil-works/pi-agent-core` (`1.8.0` on npm) in Node 24 (`erasableSyntaxOnly` applies only to `core/**/*.ts`, not compiled JS in `node_modules`). If npm install, ESM resolution, or transitive dependencies fail compatibility checks, `B3` falls back to a thin pure-Node agent loop. In both paths, coordinator state (`runs`, `sessions`, `events`, `board_messages`, `shared_tasks`) remains **100% SDK-independent** in SQLite/JSON schemas.

### 4.3 Unified Dynamic Orchestration Tools (`core/harness/tools.ts`) & SOP Separation
Shared identically by agent turns and native UI controls (`+ Add Agent`, `createSpec`/`saveSpec`, mid-run model hot-switch, steer, diff/terminal inspection, Stop):
- **`define_agent`**: Register/persist `SuperAgentSpec` definitions.
- **`spawn`**: Modes `single` | `n` replicas | `tasks` shards | `fork`; workspace `inherit | worktree | remote`; any valid runtime/model.
- **`post_board` / `read_board` / `message_agent`**: Structured board & peer messaging within a run.
- **`wait`**: Zero-token async wait on board/task/child state transitions.
- **`task_create` / `task_claim` / `task_update`**: Optimistic atomic CAS via `shared_tasks.version`.
- **`steer` / `interrupt` / `switch_model` / `kill`**: Mid-run intervention, model hot-swap, and clean termination.
- **`run_workflow`**: Code-orchestrated `parallel` / `pipeline` execution over registered engine tools.
- **SOP Separation**: Business SOPs reside in `SKILL.md` / Playbooks / scripts—never hardcoded inside `core/harness/` TypeScript.

### 4.4 Code-Level Invariants (`I1–I7`) & Loopholes `1–4`
| Invariant | Enforcement & Loophole Closure |
|---|---|
| **`I1` Bounded Tree & Durability** | Tree depth `<= max_depth` and fanout `<= max_children`; event log + `native_session_id` durability; never replay side effects. |
| **`I2` Side-Effect Boundary** | Irreversible external sends/writes MUST pass through `OutboundGate` with idempotency keys; local reversible workspace edits proceed inside sandbox. |
| **`I3` Taint Propagation + Loopholes 1–3** | Sessions inherit highest sensitivity read with zero downgrade authority.<br>• **Loophole 1 (`switch_model`)**: Re-checks `taint_tags` & `max_sensitivity` against target model/provider sensitivity ceiling; blocks downgrade to external/untrusted provider if tainted with `'l4'`.<br>• **Loophole 2 (`fork`)**: Inherits full source session taint tags and **forbids `'l4'`** when target runtime is an external CLI.<br>• **Loophole 3 (`board`)**: `post_board` stamps session taint tags onto `board_messages`; `read_board` merges union of consumed message taint tags into the reading session. |
| **`I4` Monotonic Permissions** | `child_permissions <= parent_permissions` (`SendMode` clamped `<= 'default'`, sandbox/budget/sensitivity monotonic). Only explicit owner UI `+ Add Agent` can introduce higher-privilege agents; third-party content is strictly data. |
| **`I5` Budget, Stall & One-Click Stop** | Child budget sliced from parent + global concurrency cap. Generic **no-progress / stall detection transitions session to `blocked` and notifies owner (NEVER force-kills)**. One-click Stop sets `runs.outbox_frozen = 1`, freezes pending `outbox` items, and cleanly stops the session tree. |
| **`I6` Reversible Writes & 3 Hard Gates** | Autonomous writes to memory/Wiki/`SKILL.md` are versioned & git-revertible. Only 3 hard write gates require explicit owner approval: third-party rule instructions, `SOUL`/send-policy edits, and privilege-escalating writes. |
| **`I7` Sandbox Floor + Loophole 4** | `inherit | worktree | remote` + `$HOME` allowlist + deterministic probe. **Loophole 4 (`run_workflow`)**: Workflow steps may invoke **only registered engine tools** and cannot spawn arbitrary bare shells bypassing sandbox. |

---

## 5. Living Knowledge Base

### 5.1 Dual-Brain Physical Separation & SQLite Boundary
Per-item memory approval popups are eliminated. Structured SQLite (`core/knowledge/repository.ts` + `030-living-knowledge-base`) retains exact bi-temporal `open loops`, deadlines, approvals, SoR, `contextRev` locks, outbound provenance, `kb_people_aliases`, `kb_anchors`, and `kb_dream_runs`.

Git-managed Markdown repos under **`~/.supamec/brains/`** (explicitly outside `~/.superagent/` to avoid `$HOME` blocklist collision) act as the living KB source of truth:
- **`~/.supamec/brains/private-brain/`**: Stores `L3/L4` personal preferences, private notes, sensitive context. Placed inside the external CLI `$HOME` read blocklist; **`firstParty` + local embeddings ONLY**; never mounted or readable by Codex/Claude/external runtimes.
- **`~/.supamec/brains/work-brain/`**: Stores `<= L2` work knowledge, project docs, people pages, and code anchors using `[[wikilinks]]`, root always-on prompts, `MEMORY.md` progressive disclosure, and dual-zone page anatomy (`Compiled Truth` above `<!-- timeline -->` append-only log). Explicitly allowlisted (`--add-dir ~/.supamec/brains/work-brain`) for Codex/Claude.

### 5.2 Dual-Instance Retrieval Closing Loophole 6 & Optional `WeKnora`
- **Shared `GBrainIndexAdapter` (`core/knowledge/gbrain-adapter.ts`)**: Evaluated first with `garrytan/gbrain` under `/Users/bytedance/.bun/bin/bun` (`1.3.14`), backed by a drop-in native TypeScript fallback (`core/knowledge/sqlite-vec-store.ts`: `SQLite FTS5 + sqlite-vec`).
- **Loophole 6 Closure (`dual-brain.ts`)**: `private-brain/` and `work-brain/` run as **two strictly isolated retrieval instances** (`private-kb.sqlite` vs `work-kb.sqlite` — **NEVER one merged FTS/vector index**). External/work queries access `work-kb` (`<= maxSensitivity`) exclusively; owner queries merge results at read time.
- **Optional `WeKnora` Sidecar Hook (`weknora-plugin.ts`)**: Default `disabled`; strictly gated by `maxSensitivity !== 'l4'` and never receives `private-brain` data.

### 5.3 Trust Tags, Loophole 5, Worktree `dream` & Surpass `1–3`
- **4 Orthogonal Trust Tags**: **`owner_verified | agent_dreamed | third_party_untrusted | repo_declared`** (strictly orthogonal to sensitivity `'normal' | 'l4' | 'unknown'`).
- **Loophole 5 Closure**: Any outbound draft citing `agent_dreamed` or `third_party_untrusted` memory **automatically downgrades `auto-silent` `SendMode` to `default`** for human confirmation.
- **Network-Disabled Worktree `dream` (`core/knowledge/dream.ts`)**:
  - Triggered on `idle | session_end | nightly | manual` (also wired to `organizeMemoryNow` and `setPauseMemory` in `SuperAgentStore.swift`).
  - Runs inside an isolated Git worktree with **network disabled**, committing consolidations to the brain repo.
  - Morning brief includes the exact collapsed line: **`昨晚自动更新了 N 页，查看 diff / 一键撤销 (git revert)`**, backed by `POST /api/memory/dream/:id/revert`.
  - **Each owner revert automatically generates and appends a regression eval sample** to the KB eval set (`regression_sample_path` recorded in `kb_dream_runs`).
- **Strict `open_id` People Index (`people-index.ts`)**: People pages and aliases are keyed strictly by Feishu `open_id` (`ou_*`); fuzzy name auto-merging is forbidden.
- **Surpass `1–3`**:
  1. **Surpass 1 (`anchors.ts`)**: Bidirectional anchors (`repo@sha:path#symbol` ↔ `feishu:msg/...`, meetings, MR, oncall) with **JIT line-hash verification & self-healing** (`status`: `verified | drifted | healed | stale`).
  2. **Surpass 2 (`dream.ts`)**: Eval-gated `dreaming` measuring `eval_score_before` vs `eval_score_after`, triggering **automatic `git revert`** (`status = 'auto_reverted'`) on eval regression.
  3. **Surpass 3**: Cross-CLI local **`session`-to-`commit` pointers + `brief(task)`**, combined with the closed `~/.supamec/codex-home` shadow-memory split.

---

## 6. Phased Delivery Roadmap (`Phase A → Phase B → Phase C`) & Negative Constraints

### 6.1 SQLite Migration Schedule (`super-agent.sqlite`, `core/storage/store.ts`)
| Migration | Depends On | Owned Tables & Purpose |
|---|---|---|
| `027-outbound-v2` | `025-outbound-gate` *(standalone-safe)* | `outbound_breaker_v2` (per-`(owner, stream)`), `outbound_echo_registry`, `outbound_send_modes` |
| `028-proactivity-and-desk` | `026-super-agent-core`, `027-outbound-v2` | `triage_checkpoints`, `send_mode_promotion_events` (reuses `proactive_cooldowns` from `026`) |
| `029-dynamic-harness` | `026-super-agent-core` | `runs`, `sessions`, `events`, `board_messages`, `shared_tasks` |
| `030-living-knowledge-base` | `008-knowledge`, `026-super-agent-core` | `kb_people_aliases`, `kb_anchors`, `kb_dream_runs` *(indexes isolated in `private-kb.sqlite` & `work-kb.sqlite`)* |

### 6.2 Serial Phase Plan (`Phase A → Phase B → Phase C`)
1. **Pre-Phase (`P0-A`, `P0-B`)**: Sync `review` commits (`696ddf7`) to local `origin` (`/Users/bytedance/Documents/supamec`), preserve `v2-p0-recorder` (`82cc1a8`), lock `docs/architecture-personal-agent-v2.md`.
2. **Phase A — Stabilize, Gate & Proactivity (`A1–A5`)**:
   - `A1`: Live `core/main.ts` defaults & wiring (`observeOnly: false`, `FeishuWriter`, `canView`/`canRead`/`readSource`, `triageModel`, Wave-1), `card-router.ts` per-row batch split, `validate.ts` wiring.
   - `A2`: `027-outbound-v2` & `028-proactivity-and-desk`, `Initiative x SendMode`, `R1–R6`, fail-closed `provenance`/`first_contact`/group checks, `(owner, stream)` 2-send breaker, `outbound_echo_registry`, `lark-cli` `〔AI分身〕` + opt-in `larkx` toggle (`>=3s` jitter).
   - `A3`: Wire `evaluateProactiveTrigger`, `anti-pingpong.ts`, `S0–S7` (`suppress | brief | ledger | interrupt`), `GET /api/desk`, `answered_unverified` image replies.
   - `A4`: `chat-intake.ts` & `ChiefAgent` ranked memory wiring, `eval-synthetic-gold.ts` (`G062`/`G063` fix, 100% synthetic identifiers).
   - `A5`: `DeskModel.swift` `startApproveBuffer` fix (`POST /api/drafts` + `POST /api/intents/:key/approve` + `"send"|"reply"` + red-line prompt), disable bare `Process()` in `SuperAgentStore.swift`, migrate `.vault-secrets.json` to Keychain `VaultStore.swift`, fix `codex-isolation.ts` shadow-memory split.
   - **Phase A Gate**: `npm run core:typecheck`, `npm run core:test`, `npm run core:eval`, `sh clients/supamec-mac/test-native.sh`.
3. **Phase B — Sandbox, Runtime, Dynamic Harness & Living KB (`B1–B4`)**:
   - `B1`: `RuntimeAdapter` (ACP JSON-RPC 2.0, Claude `stream-json`, Codex `app-server`, PTY) + deterministic canary probe + 8-dir `$HOME` deny + Claude `permissions.deny Read(...)` + `srt` Feishu exclusion (fail-closed).
   - `B2`: Local MCP server (`@modelcontextprotocol/sdk@1.32.2`, 6 tools, `maxSensitivity`, sanitized env, `origin: 'agent_inferred'`).
   - `B3`: `@earendil-works/pi-agent-core` eval + `029-dynamic-harness` 4-state kernel, crash recovery, orchestration tools, `I1–I7` & Loopholes `1–4`, `SKILL.md` SOP separation.
   - `B4`: `030-living-knowledge-base`, `private-brain/` vs `work-brain/`, dual isolated `gbrain`/`SQLite FTS5 + sqlite-vec` (`GBrainIndexAdapter`), 4 trust tags + Loophole 5, network-disabled worktree `dream` + revert regression sample, `open_id` people index, Surpass `1–3`, optional `WeKnora` reserve.
   - **Phase B Gate**: `npm run core:typecheck`, `npm run core:test`, `npm run core:eval`.
4. **Phase C — MicroVM, Native SwiftUI Cockpit & E2E Acceptance (`C1–C4`)**:
   - `C1`: Optional `apple/container` microVM adapter + Rakazo Apache-2.0 `nft` rules (graceful degradation when `container` CLI absent).
   - `C2`: `SupaMecClient` Desk UI (`待你处理`, `等对方`, `简报`, `已替你挡下 N 条`), remove `L0-L3 漏斗` tab, red-line 2-tap confirmation, harness board/diff/terminal/steer/Stop controls, KB dream brief + 1-click revert.
   - `C3`: `SuperAgentStore.swift` persistence (`hosts/runtimes/sessions/permissions/specs/agents/hubAuditLog`), `+ Add Agent`, `createSpec`/`saveSpec`, real `organizeMemoryNow`/`setPauseMemory`, extended `SuperAgentStoreTests.swift`.
   - `C4`: `core/test/e2e-v2-acceptance.test.ts`, full verification (`core:typecheck`, `core:test`, `core:eval`, `test-native.sh`, `build-host.sh`), sync all commits to local `origin/implement/personal-agent-v2` with clean working tree.

### 6.3 Strict Negative Constraints & Explicit Non-Goals
1. **NO 11-State WorkLoop**: Never retain or reintroduce a multi-stage hardcoded WorkLoop waterfall; Phase B uses strictly `running | waiting | blocked | stopped` and never force-kills on no-progress.
2. **NO Per-Item Memory Approval Popups**: Memory consolidation runs optimistically in worktree `dream` with git revert + regression eval.
3. **NO Nested `srt` on Codex or Claude**: Codex and Claude run strictly under native sandboxing + `$HOME` deny + `permissions.deny Read(...)` + shadow-memory flags.
4. **NO `L0–L3` Exposed in External UI**: Remove the `L0-L3 漏斗` tab; `/api/desk` exposes only `pending_me`, `waiting_other`, `brief`, and `suppressed_count`.
5. **NO Bare `Process()` Ignoring `.readOnly` or Plaintext `.vault-secrets.json`**: Eliminated in Phase A (`A5`).
6. **NO Real Colleague Names Anywhere**: Zero real colleague names in code, tests, docs, logs, or eval outputs.
7. **NO Real Outbound Feishu Sends in Tests/Evals**: All tests and evals execute against loopback/mock/fail-closed connectors only.
8. **NO Merged KB Index**: `private-brain/` and `work-brain/` remain physically and logically isolated across filesystems and retrieval databases.
