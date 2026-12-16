# SupaMec Product & Interaction Design Research Specification

> **Document Scope**: Deep comparative product & interaction design study across modern Unified IM clients, AI-native Triage Inboxes, Personal Digital Twins, and Bug-to-Coding-Agent workflows—grounded directly in SupaMec's `web-src/` T3 Obsidian design system and `twin-v1` engine architecture.

---

## 1. Executive Summary & Strategic Diagnosis

SupaMec occupies a rare intersection of three high-frequency daily workflows for a software engineer:
1. **Personal Digital Twin (`分身`)**: High-agency chief-of-staff operating with a sharp internal persona and zero-watermark external delegation.
2. **Feishu (`飞书`) Signal-First AI Inbox**: Real-time triage across DMs, project groups, and oncall/SOC channels without storage bloat or notification fatigue.
3. **Resident Coding Partner (`研发搭档`)**: Local repository root-cause investigator and isolated Git Worktree patch author.

### Core UX Gaps Identified in `v1.0` Baseline
Inspecting `web-src/` (`SessionTrackingPage.tsx`, `SidebarRail.tsx`, `ClueTray.tsx`, `InlineDraftApproval.tsx`, `ConversationMessage.tsx`) alongside real Feishu usage revealed four structural UX friction points:
- **Flat, Unstructured Transcripts & Missing Media**: `SessionTrackingPage.tsx` rendered messages as flat stacked `<article>` rows without directional chat bubbles, speaker burst grouping, quoted-reply bars, or inline Feishu image rendering (`[Image: img_v3_...]` leaked as raw text or unclickable placeholders).
- **Split-Transport Identity Duplication**: Dual ingestion paths (`lark-chat-ops` numeric IDs vs `lark-cli` `oc_...` open chat IDs) surfaced duplicate contact rows (e.g., two `陈祺悦` entries) with fragmented unread counts and split message timelines.
- **Chronological Sidebar Pollution**: Sorting sessions by raw `updatedAt` buried `@我` threads beneath noisy broadcast groups and weeks-old inactive rooms, creating low-grade inbox anxiety with no bulk cleanup mechanism.
- **Dropped `oc_...` SOC/Bug Rooms & Manual Agent Context Copying**: Newly created SOC/Meego incident groups whose titles initially arrived as raw `oc_<hex>` IDs were filtered out as noise, and investigating a production bug required manually copying chat text into `/partner`.

### Top 8 Immediate UX Patterns Adopted Across the Stack

| # | Pattern | Primary Inspiration | Target Surface in SupaMec | User-Perceived Impact |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Cross-Transport Contact Canonicalization** | `Beeper`, `Texts.com` | `http-handler.ts`, `SidebarRail.tsx` | Merges `lark:<numeric>` + `lark:oc_...` siblings into one canonical thread with unified timeline & `±180s` message dedup. |
| **2** | **3-Minute Speaker Burst Grouping & Asymmetric Bubbles** | `Telegram Desktop`, `Beeper` | `SessionTrackingPage.tsx`, `ChatBubbleItem.tsx` | Collapses consecutive speaker avatars/headers within `180s`; pairs left `slate-pill` peer bubbles with right `calibrated-mint/14` self/twin bubbles. |
| **3** | **Obsidian Tonal Layering (Zero Visual Bloat)** | `Raycast Chat`, `Linear` | `styles.css`, `ConversationMessage.tsx` | Uses tonal steps (`#09090b` -> `#111215` -> `#16181d` -> `#1e2028`) + `white/8` hairlines instead of heavy shadows or neon IM fills. |
| **4** | **Replies 2.0 Quote Bar & Ticket Unfurl Chips** | `Telegram`, `Linear Comments` | `ChatBubbleItem.tsx`, `ClueTray.tsx` | Renders 2px mint-bordered `replyPreview` blocks inside bubbles (click-to-scroll when mounted) + compact Meego/Feishu ticket pills. |
| **5** | **Bounded Inline Media + Escape-Ready Lightbox** | `Telegram Desktop`, `Raycast` | `ImageLightbox.tsx`, `/api/v1/feishu/image/:key` | Streams & caches real Feishu images in `max-h-64` cards with skeleton shimmer, Feishu deep-link fallback, and `Esc` zoom modal. |
| **6** | **10-Day `@我` Signal Split + `More` Bulk Sweep** | `Shortwave`, `Superhuman`, `Spark` | `SidebarRail.tsx`, `/api/v1/sessions/cleanup` | Ranks `近 10 天与我相关` strictly by `myActivityAt DESC`; quarantines uninvolved/`>10d` chats into `More (N)` with `[一键清理全部]`. |
| **7** | **Zero-Mouse Keyboard Triage Loop** | `Linear Inbox`, `Superhuman` | `ClueTray.tsx`, `InlineDraftApproval.tsx` | Adds input-safe `J`/`K` selection, `Enter` open, `E` ignore/archive, `Cmd+Enter` approve/send, and `[清理旧线索]` bulk sweep. |
| **8** | **SOC/Bug Pill -> 1-Click Coding Partner Handoff** | `Sentry Seer`, `Linear for Agents`, `Cursor` | `ClueTray.tsx`, `SessionTopHeader.tsx`, `PartnerWorkspacePage.tsx` | Recovers raw `oc_...` bug chats, tags `SOC / Bug`, and hands structured context straight into `/partner` RCA or isolated Git Worktree. |

---

## 2. Pillar 1: Unified IM & High-Craft Chat Bubble Design

### 2.1 Benchmark Tear-Down (`Beeper`, `Texts.com`, `Telegram Desktop`, `Raycast Chat`, `Linear Comments`)

| Product | Identity & Thread Architecture | Bubble & Grouping Mechanics | Media, Quotes & Unfurls | Key Lesson for SupaMec |
| :--- | :--- | :--- | :--- | :--- |
| **Beeper** | "Master Contact" merges multi-bridge threads; unifies unread badges and search while keeping subtle transport provenance. | 3-minute burst grouping; collapses repeated avatars into a fixed gutter; `Cmd+E` archives thread until next inbound message. | Inline quote blocks with vertical accent bar; crisp lightbox overlay with zero route change. | Canonicalize `lark:numeric` + `lark:oc_...` at the data layer so the UI sees **one** person (`陈祺悦`) and **one** unified timeline. |
| **Texts.com** | Dense desktop split-view; treats IM like Superhuman email (`Inbox` vs `Archive`, `Cmd+;` toggle). | Minimalist monochrome/desaturated bubbles in dark mode; avoids consumer-IM visual clutter (no cartoon tails). | Instant keyboard media preview; compact link chips instead of tall OpenGraph cards that push messages off-screen. | Keep bubble chrome whisper-quiet so code snippets, technical prose, and ghost annotations remain scannable. |
| **Telegram Desktop** | High-frame-rate virtualized timeline with sticky date dividers and instant jump-to-message anchors. | Dynamic corner radii (`rounded-2xl` outer corners, `4px` inner corner on speaker edge); tight `4px` intra-burst spacing vs `12px` inter-speaker spacing. | "Replies 2.0" compact top-of-bubble quote block; click scrolls & flashes original message; bounded thumbnails with blur/shimmer placeholder. | Adopt asymmetric corner radii + 3-minute burst grouping + click-to-highlight quote bars. |
| **Raycast Chat** | Native macOS vibrancy + dark obsidian tonal hierarchy (`rgba(255,255,255,0.06)` inner specular top border). | Right-aligned compact user prompts (`graphite-hover`), left-aligned structured AI responses with collapsible tool-step pills. | Markdown code fences with 1-click copy, inline image zoom, keyboard-first dismissal (`Esc`). | Unify `SessionTrackingPage` IM bubbles with `ConversationMessage` (`Chief` / `Partner`) so the whole app feels crafted by one hand. |
| **Linear Comments** | Thread-centric context where issues, commits, and PRs cross-reference automatically via compact inline pills. | Tabular alignment of author, role badge, and `tabular-nums` timestamp; zero emoji clutter. | Automatic ticket URL unfurling into `[ISSUE-123 · Status]` inline chips rather than raw multi-line URLs. | Turn Meego / Feishu / SOC URLs (`bugTicketUrl`) into structured monospace chips with `ExternalLink` icons. |

### 2.2 Multi-Transport Contact & Timeline Canonicalization
When two local sensors ingest the same Feishu conversation (`lark-chat-ops` WebSocket yielding `lark:739201...` and `lark-cli` yielding `lark:oc_59cb3c...`), displaying two rows breaks user trust immediately (`为什么会有两个陈祺悦`).

**Canonicalization Rules**:
1. **Entity Clustering**: Group sessions sharing `metadata.numeric_chat_id` OR sharing `(chatType, normalizedTitle)` when `normalizedTitle` is a non-empty human/group name (never merge distinct raw IDs).
2. **Canonical Primary Key**: Prefer `lark:oc_<hex>` as the canonical `sessionKey` (since `lark-cli` deep links and resource downloads natively address `oc_...`), storing all merged keys in `aliasSessionKeys: readonly string[]`.
3. **Cross-Key Read & Write Fan-Out**:
   - **Timeline Merge**: Union `listSessionMessages`, `listChannelRingMessages`, and open `ClueRecord` items across all `aliasSessionKeys`. Deduplicate cross-transport echoes where `(normalizedSender, normalizedText)` match within `±180_000ms`, preferring the record carrying an `om_...` message ID and `image_keys`.
   - **Mutation Fan-Out**: Applying `mute`, `pin`, `autonomyTier`, or `cleanup` updates every key in `aliasSessionKeys` atomically so dismissed duplicates never resurrect on the next sync cycle.

### 2.3 Speaker Burst Grouping State Machine
To eliminate repetitive headers while preserving clear attribution in fast-moving Feishu threads, consecutive messages in `timelineMessages` follow a deterministic grouping predicate:

```
isContinuation(prev, curr) =
  prev !== undefined &&
  prev.senderRole === curr.senderRole &&
  (prev.senderId && curr.senderId
    ? prev.senderId === curr.senderId
    : prev.senderName === curr.senderName) &&
  Math.abs(curr.occurredAt - prev.occurredAt) <= 180_000 &&
  !curr.isSocBug
```

- **Group Head (`!isContinuation`)**:
  - Top margin: `mt-3` (`12px`).
  - **Left Peer / Bot Row**: Renders deterministic 28px monogram circle (`firstGrapheme(senderName)`) + header strip (`PersonHoverPopover`, `SOC` or `Bot` semantic pill, `HH:mm` in `font-mono tabular-nums`, hover-revealed quick-reply button).
  - **Right Self / Twin Row**: Renders compact right-aligned metadata strip (`你` or `分身代发` mint pill + `HH:mm`).
- **Burst Continuation (`isContinuation`)**:
  - Top margin: `mt-1` (`4px`).
  - **Avatar Column**: Replaces the 28px monogram with an empty `<div className="w-7 shrink-0" />` spacer so bubble left edges align to a single crisp vertical axis; reveals `HH:mm` subtly on hover.
  - **Corner Radius Adaptation**:
    - Peer head bubble: `rounded-2xl rounded-tl-xs` (`4px` top-left anchor pointing to monogram); continuation bubbles: `rounded-2xl rounded-l-md`.
    - Self/Twin head bubble: `rounded-2xl rounded-tr-xs`; continuation bubbles: `rounded-2xl rounded-r-md`.

### 2.4 Dark Mode Surface Calibration on `#09090b` Obsidian
Consumer chat apps often use bright saturated green/blue bubbles that cause halation and eye fatigue against dark backgrounds during 8-hour engineering days. SupaMec strictly enforces **tonal elevation** using semantic tokens from `web-src/styles.css`:

| UI Layer | Light Token (`paper-*`) | Dark Token (`obsidian-*`) | Contrast & Border Treatment |
| :--- | :--- | :--- | :--- |
| **App Canvas** | `bg-paper-canvas` (`#f6f7f9`) | `bg-obsidian-canvas` (`#09090b`) | Avoids pure `#000000` OLED smearing while grounding content. |
| **Navigation Rail** | `bg-paper-rail/95` (`#eef0f4`) | `bg-frosted-carbon/95` (`#111215`) | `border-r border-hairline-light dark:border-white/7` |
| **Peer Chat Bubble** | `bg-paper-pill` (`#ffffff`) | `bg-slate-pill` (`#16181d`) | `border border-hairline-light dark:border-white/8 shadow-2xs`, body in `text-ink-body dark:text-on-surface` (`#e2e2e3`, >12:1 contrast). |
| **Self / Twin Bubble** | `bg-mint-ink/12` (`#0f766e` @ 12%) | `bg-calibrated-mint/14` (`#2dd4bf` @ 14%) | `border border-mint-ink/25 dark:border-calibrated-mint/25`, text in `text-ink-strong dark:text-chalk-ink` (`#f4f4f5`). |
| **Quoted Reply Well** | `bg-paper-hover/70` (`#e6e9ef`) | `bg-graphite-hover/80` (`#1e2028`) | `border-l-2 border-mint-ink/60 dark:border-calibrated-mint/60` |
| **SOC / Redline Alert** | `bg-vermilion-ink/10` / `amber-ink/12` | `bg-muted-vermilion/15` / `safety-amber/15` | High-signal semantic alert reserved strictly for SOC bugs and autonomy redlines. |

### 2.5 Inline Media Cards, On-Demand Resolution & Lightbox UX
Feishu messages frequently carry screenshots of stack traces, architecture diagrams, or UI bugs (`img_v3_...`). Showing `[图片附件]` forces a jarring context switch to the Feishu desktop client.

```mermaid
sequenceDiagram
    participant UI as ChatBubbleItem / Lightbox
    participant API as GET /api/v1/feishu/image/:imageKey
    participant Disk as ~/.supamec/media/ Cache
    participant CLI as lark-cli resources-download

    UI->>API: <img src="/api/v1/feishu/image/img_v3_xxx?msgId=om_yyy" />
    API->>Disk: Check <safeKey>.{png,jpg,webp,gif}
    alt Cache Hit
        Disk-->>API: Magic-byte MIME + stream bytes
    else Cache Miss
        API->>CLI: Lookup om_id (param or spyDb scan) & download --type image --as user
        CLI->>Disk: Persist media file
        Disk-->>API: Detect PNG/JPEG/GIF/WebP magic bytes
    end
    API-->>UI: 200 OK (Cache-Control: public, max-age=86400)
    Note over UI: Click thumbnail -> Open backdrop-blur Lightbox (Esc to close)
```

**Media Interaction Rules**:
1. **Bounded Thumbnail Frame**: `max-h-64 max-w-sm rounded-xl border border-hairline-light dark:border-white/10 object-cover cursor-zoom-in transition-transform hover:scale-[1.01]` prevents tall mobile screenshots from blowing out vertical scroll rhythm.
2. **Skeleton & Graceful Error Recovery**: Render a calm `bg-paper-hover dark:bg-graphite-hover animate-pulse` box until `onLoad`; if download fails (e.g., expired external tenant permission), replace broken `<img>` icon with an actionable pill: `图片加载失败 · 在飞书查看 ↗` linking directly to `feishuDeepLink`.
3. **Zero-Jank Lightbox**: Full-viewport `fixed inset-0 z-50 bg-obsidian-canvas/85 backdrop-blur-md`, supporting `Esc` keydown, backdrop click dismissal, `max-h-[88vh] max-w-[90vw] object-contain`, and an `在新标签页打开原图` action.

---

## 3. Pillar 2: Signal-First AI Triage & 10-Day Active Inbox

### 3.1 Benchmark Tear-Down (`Linear`, `Superhuman`, `Shortwave`, `Spark Mail`)

| Product | Core Triage Mechanism | Anti-Overload / Backlog Sweep Pattern | Keyboard Ergonomics |
| :--- | :--- | :--- | :--- |
| **Linear Inbox & Triage** | Separates personal notifications (`Inbox`) from team/external bug intake (`Triage`). Processed items vanish immediately. | `Shift+Backspace` clears all read notifications; `H` snoozes until needed; multi-select `X` exposes bulk toolbar. | `J`/`K` or `↓`/`↑` navigate, `Enter` opens, `E` archives, `1`/`2`/`3` accept/decline/merge in Triage. |
| **Superhuman** | **Split Inbox** (`Important` / `VIP` vs `Other` / `Newsletters`) keeps human obligations isolated from automated streams. | "Inbox Zero" milestone mindset; `Cmd+Enter` **Send & Archive** resolves a thread in the same keystroke as replying. | Single-key muscle memory (`E` Done, `Cmd+K` universal command bar, `/` search) with inline `<kbd>` hints. |
| **Shortwave** | **AI Bundles** group low-priority threads into collapsible drawers below active personal conversations. | **1-Click Sweep** button right on bundle headers wipes out entire categories or stale backlogs non-destructively. | Keyboard-driven bundle expansion + AI-staged inline draft replies anchored to thread summaries. |
| **Spark Mail** | **Priority** vs **Notifications/Newsletters** split + **Gatekeeper** screening unknown senders before they pollute the rail. | **Done (`E`)** + **Sweep** clears historical clutter while auto-resurfacing threads if a human explicitly replies/@mentions you later. | Fast `E` archive and `Pin` (`重点盯防`) separation so pinned watchlists never mix with ephemeral chatter. |

### 3.2 Personal-Signal Activity Ranking (`myActivityAt`) & 10-Day Decay Window
Traditional IM clients sort by `lastMessageAt`, allowing a 500-person announcement group to constantly push down a colleague's `@我` question from two hours ago. SupaMec replaces chronological group sorting with **Personal-Signal Activity (`myActivityAt`)**:

```
myActivityAt(session) = max(
  latest timestamp where role === 'me' or 'twin_delegated',   // I participated
  latest timestamp where is_at_me === true or mentions(me),   // Explicitly @me
  latest timestamp if chatType === 'p2p',                     // Direct 1:1 human DM
  latest timestamp if isSocBugSession === true                // Oncall / SOC bug involving me
)
// Uninvolved group chatter where I never spoke and was never @mentioned -> myActivityAt = 0
```

**Three-Zone Sidebar Hierarchy (`SidebarRail.tsx`)**:
1. **`重点盯防` (`pinnedSessions`)**: Explicitly user-pinned rooms (`📌追踪`), immune to 10-day decay; after 14 days of zero clues, the Twin gently suggests unpinning (`suggestUnpin`).
2. **`近 10 天与我相关` (`recentFeishuSessions`)**: Strictly sessions where `myActivityAt >= now - 10 * 86_400_000`, sorted by `myActivityAt DESC`. Each row surfaces high-density provenance:
   - Semantic badge: `@我` (`mint`), `SOC` (`amber`/`vermilion`), or unread count.
   - Compact tabular relative age (`刚刚`, `12m`, `3h`, `4d`).
   - Hover-revealed `×` button (`cleanupSessions({ mode: 'selected', sessionKeys: [key] })`) for instant single-row dismissal.
3. **`More · 更早或未@我 (N)` (`moreFeishuSessions`)**: Collapsed by default (`expanded = false`). Holds `myActivityAt === 0` broadcast groups and `>10d` inactive threads (capped to 40). Exposes a 1-click **`[一键清理全部]`** sweep (`mode: 'more_all'`) that mutes all stale/uninvolved sessions and settles any lingering stale clues—reducing 40+ noisy chats to zero in under 1 second. Because muting is state-driven, a future explicit `@我` can still surface a new Clue without losing history.

### 3.3 Zero-Mouse Triage Loop & Anti-Rubber-Stamp Approval Gate
Drawing from **Linear Inbox** (`J`/`K`/`E`), **Superhuman** (`Cmd+Enter`), and **Lindy / Granola** (context-anchored draft gates):

1. **Input-Safe Global Hotkeys on `ChiefHomePage` (`ClueTray.tsx`)**:
   - Listener ignores events whenever `event.target` is an `<input>`, `<textarea>`, `<select>`, or `isContentEditable`, or when modifier keys (`Meta`/`Ctrl`/`Alt`) are held (except `Cmd+Enter` inside draft editor).
   - `j` / `ArrowDown` and `k` / `ArrowUp`: Cycle active focus ring across pending `ClueTray` items (`ring-1 ring-mint-ink/40 dark:ring-calibrated-mint/40 bg-paper-hover/50 dark:bg-graphite-hover/50`).
   - `Enter`: Navigate directly to `/session/:sessionKey` for full context review.
   - `e`: Settle/ignore (`actOnClue(clue.id, 'ignore')`) and advance selection smoothly to the next clue—matching Linear's momentum-preserving archive feel.
   - Bulk Stale Sweep: When `pendingClues.length >= 5`, surface a subtle **`[清理旧线索]`** button in the `ClueTray` header (`cleanupSessions({ mode: 'stale_clues' })`) to clear >10-day backlog debt immediately.
2. **Context-Anchored Draft Gate (`InlineDraftApproval.tsx`)**:
   - **Always Above the Fold**: Draft cards sit above timeline history in `SessionTrackingPage` so the user never scrolls hunting for pending decisions.
   - **Provenance & Redline Friction**: High-stakes triggers (`commitment`, `sensitive`, `@all`/external/100+ group, cross-session leak) render a prominent vermilion `ShieldAlert` redline banner and hide `[以后自动回此类]` so users cannot accidentally automate risky replies ("rubber-stamp fatigue" prevention).
   - **Fast Edit & Send**: Inside the inline draft `<textarea>`, `Cmd+Enter` (`Ctrl+Enter`) immediately saves & dispatches the edited reply (`send_draft`).

---

## 4. Pillar 3: SOC / Bug Alert -> Resident Coding Partner (`研发搭档`) Handoff

### 4.1 Benchmark Tear-Down (`Sentry Seer`, `Linear for Agents`, `Cursor` / `Devin`, `Granola` / `Lindy`)

| System | Detection & Triage Representation | Agent Handoff & Ownership Model | Verification & Loop Closure |
| :--- | :--- | :--- | :--- |
| **Sentry Seer** | Captures stack traces + telemetry and renders an **RCA Summary Card** with severity, owner, and suspect files before human debugging starts. | 1-click handoff passes structured RCA payload (error summary, suspect path, ticket link) directly to Cursor or Claude Code. | Agent opens a linked Draft PR; engineer verifies diff rather than copy-pasting logs. |
| **Linear for Agents (`Cursor` / `Devin`)** | Incoming Slack/Sentry bugs enter `Triage` with structured severity/type pills and deduplicated ticket links. | **Dual-Ownership**: Human remains accountable owner while `@Cursor` / `Devin` attaches as delegated agent worker with live status steps. | Syncs plan steps & unified diff / PR link back onto the originating issue thread. |
| **Granola + Lindy** | Synthesizes raw multi-party chatter into structured action cards with source citations ("Why this surfaced"). | Stages downstream tool execution behind a 1-click contextual CTA rather than an open-ended blank prompt box. | Closes the loop by staging the follow-up reply in the original communication channel once work finishes. |

### 4.2 End-to-End SOC / Bug Workflow in SupaMec

In ByteDance R&D workflows, security/oncall/Meego bots frequently spin up ad-hoc incident chats (`oc_59cb3ca05295ad28820479f40fd8136c`) whose session metadata initially lacks a human-edited group name, or post bug cards inside `triggers.soc.chats`.

```mermaid
flowchart LR
    A["Inbound Feishu Chat (oc_59cb3c... / SOC Bot)"] --> B["L0/L1 SOC & Meego Detector"]
    B -->|"Synthesize readable title: SOC Bug · <summary>"| C["ClueRecord (isSocBug: true, bugTicketUrl)"]
    C --> D["ClueTray / SessionTrackingPage (SOC / Bug Pill)"]
    D -->|"1-Click [交研发搭档排查]"| E["/partner?investigate=<structured payload>"]
    E --> F{"Execution Mode"}
    F -->|"Default: Read-Only RCA (ask)"| G["rg + git log Root Cause & Line Citations"]
    F -->|"1-Click Escalate: Isolated Worktree"| H["Git Worktree Patch + Unified Diff Review"]
    G --> I["Stage Concise Reply Back to Feishu SOC Chat"]
    H --> I
```

**Four Concrete Design Rules for Bug-to-Code Handoff**:
1. **Never Drop Raw `oc_...` Sessions**: Instead of regex-discarding `/^oc_[a-z0-9]+$/i` titles, inspect recent `spyDb` messages for SOC/Meego/Oncall signals (`soc`, `安全漏洞`, `漏洞工单`, `meego.feishu.cn`, `bug单`, `线上报错`, `oncall`, `P0/P1/P2告警`) and synthesize a crisp semantic title (`SOC Bug · <extracted summary>` or `<sender> 群 · ..<last4>`).
2. **High-Signal Structured Pills**: Across `SidebarRail`, `ClueTray`, `InlineDraftApproval`, and `SessionTopHeader`, render a compact `SOC / Bug` pill (`Bug` icon from `lucide-react`, `bg-amber-ink/12 dark:bg-safety-amber/15 text-amber-ink dark:text-safety-amber` or vermilion when redlined) alongside an inline `bugTicketUrl` chip (`打开工单 ↗`) when a Meego/BITS URL is extracted.
3. **Zero-Copy 1-Click Handoff (`[交研发搭档排查]`)**:
   - Present directly on SOC/Bug rows in `ClueTray`, inside `InlineDraftApproval`, and in `SessionTrackingPage` / `SessionTopHeader`.
   - Clicking navigates to `/partner?investigate=...` carrying a structured investigation prompt pre-populated with:
     - Originating session title & chat ID (`oc_...`)
     - Trigger sender & symptom summary (`clue.summary` / latest bug message excerpt)
     - Extracted `bugTicketUrl` (if any)
     - Instruction to perform **read-only codebase RCA first** (locate suspect file, symbol, recent `git log` blame, and propose fix plan before touching files).
4. **Safe Read-First -> Worktree Escalation**:
   - Landing in `PartnerWorkspacePage` (`mode="dev"`) defaults to `ask` (Read-Only Code RCA) or lets the user toggle `worktree` (`开隔离分支改代码`) in one click so investigation never mutates the working tree without explicit consent.

---

## 5. Next-Horizon UX Roadmap (P1 / P2 Recommendations)

Beyond the four foundational overhauls shipping in this iteration, our comparative research highlights four high-leverage P1/P2 upgrades that compound SupaMec's speed without adding UI clutter:

1. **`Cmd+K` Universal Command & Konnect Palette (`Superhuman` × `Raycast` × `Beeper`)**:
   - A lightweight modal palette (`Cmd+K`) to jump instantly to any canonicalized Feishu contact/group (including muted `More` sessions), switch global autonomy tiers, trigger `Sync Feishu Now`, or dispatch the current session into `/partner` without touching the sidebar search input.
2. **Master-Detail Peek Drawer on `ChiefHomePage` (`Linear Inbox` × `Ghost Lark` Transclusion)**:
   - Pressing `Space` on a highlighted row in `ClueTray` slides out a lightweight right-hand Peek pane showing the 5-message bubble slice + `InlineDraftApproval` in-place, allowing rapid `J` -> `Space` -> `Cmd+Enter` -> `J` batch processing without full route transitions.
3. **Bidirectional Worktree Status Capsule on Originating Clue (`Linear for Agents`)**:
   - When `[交研发搭档排查]` spawns a `WorktreeTaskItem` (`linkedPartnerTaskId`), project a live status micro-pill (`排查中...` -> `Diff 待审阅 ↗` -> `已合入`) directly inside the originating Feishu `SessionTrackingPage` header so the engineer can paste/send the verified root-cause conclusion back to the SOC thread in one click.
4. **Spark-Style First-Contact Gatekeeper for Unseen Bot/Group Channels**:
   - When a brand-new automated bot channel or 200+ member group mentions a watched module keyword for the first time, surface a one-time inline triage choice (`[加入重点盯防]` / `[仅 @我 时提醒]` / `[永久静默此类通知]`) so L0 sieve rules sharpen organically from single-click user feedback.

---

## 6. Design Guardrails Checklist (Verification Standard for `web-src/`)

Every UI component implementing this specification adheres to SupaMec's strict craft invariants:
- **Semantic Tokens Only**: Zero raw `#hex` colors in JSX `className`; exclusively use `styles.css` tokens (`obsidian-canvas`, `frosted-carbon`, `slate-pill`, `graphite-hover`, `calibrated-mint`, `safety-amber`, `muted-vermilion` paired with light `paper-*` / `*-ink` tokens).
- **Zero Emoji Strings in UI Chrome**: All directional, status, and action affordances use `1.5px`-stroke `lucide-react` icons (`Bug`, `Terminal`, `CornerUpLeft`, `ExternalLink`, `ZoomIn`, `X`, `Trash2`, `Check`).
- **Tabular Metrics & Clean Links**: All timestamps, countdowns, and badge counters apply `font-mono tabular-nums`; zero placeholder `href="#"` anchors; all React component props marked `readonly`.
- **Input-Guarded Keyboard Shortcuts**: Single-letter hotkeys (`j`, `k`, `e`) strictly no-op when focus resides inside any text input, textarea, or composer pill.
