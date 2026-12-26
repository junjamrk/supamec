# UIStacks to Franco-Dakar Adaptation Recipes

This reference specifies how to translate UIStacks (`React 19 + Tailwind v4 + motion/react`) components into SupaMec's **Vanilla ES Modules + CSS variables** (`clients/supamec-web/`) and **SwiftUI `Theme`** (`clients/supamec-mac/`) while preserving SupaMec's Franco-Dakar *Ligne Claire* brand identity.

---

## 1. Token Bridge: `feat/supamec-ui-i18n` (`--pc-*` / `--sm-*`) × UIStacks (`--us-*`)

Instead of hardcoding standalone hex colors that break SupaMec's 9 VS Code themes, bridge `--us-*` tokens dynamically over `--pc-*` and `--sm-*` using `color-mix(in srgb, ...)`, matching `53cdb7b9` while supporting `[data-color-scheme="dark"]`, `[data-hc="true"]`, and `[data-look="standard | glass | studio"]`:

```css
:root {
  --us-r-kbd: 6.5px;
  --us-r-item: 12px;
  --us-r-control: 14px;
  --us-r-panel: 15px;        /* Inner tray = outer 20px - 5px padding */
  --us-r-card: 20px;         /* Primary card */
  --us-r-frame: 24px;        /* Outer concentric wrapper */
  --us-spring: cubic-bezier(0.22, 1, 0.36, 1);

  --us-edge: color-mix(in srgb, var(--pc-ink) 8.5%, transparent);
  --us-edge-strong: color-mix(in srgb, var(--pc-ink) 14%, transparent);
  --us-subtle: color-mix(in srgb, var(--sm-surface-2) 78%, var(--sm-surface-1));
  --us-track: color-mix(in srgb, var(--pc-ink) 6.5%, transparent);

  --us-shadow-hairline: 0 0 0 1px var(--us-edge);
  --us-shadow-card:
    0 0 0 1px color-mix(in srgb, var(--pc-ink) 8.5%, transparent),
    0 1px 2px rgba(9, 1, 20, 0.035),
    0 4px 12px rgba(9, 1, 20, 0.04),
    0 12px 24px -6px rgba(9, 1, 20, 0.045);
  --us-shadow-card-hover:
    0 0 0 1px color-mix(in srgb, var(--pc-agent) 34%, var(--us-edge)),
    0 2px 4px rgba(9, 1, 20, 0.045),
    0 10px 24px -4px rgba(9, 1, 20, 0.075);
  --us-shadow-overlay:
    0 0 0 1px var(--us-edge),
    0 4px 8px rgba(9, 1, 20, 0.06),
    0 16px 36px -4px rgba(9, 1, 20, 0.14);
  --us-shadow-btn-primary:
    inset 0 1px 1.5px -0.5px rgba(255, 255, 255, 0.26),
    inset 0 0.5px 0.5px rgba(255, 255, 255, 0.38),
    0 6px 10px -3px rgba(9, 1, 20, 0.15),
    0 2px 4px -1px rgba(9, 1, 20, 0.1),
    0 0.5px 1px rgba(9, 1, 20, 0.16);
  --us-shadow-btn-secondary:
    0 0 0 1px color-mix(in srgb, var(--pc-ink) 9%, transparent),
    0 1px 2px rgba(9, 1, 20, 0.04),
    0 3px 6px -2px rgba(9, 1, 20, 0.04);
}

[data-color-scheme="dark"] {
  --us-edge: rgba(255, 255, 255, 0.11);
  --us-edge-strong: rgba(255, 255, 255, 0.18);
  --us-subtle: color-mix(in srgb, var(--sm-surface-2) 66%, #000000);
  --us-track: rgba(255, 255, 255, 0.075);
  --us-shadow-card:
    0 0 0 1px rgba(255, 255, 255, 0.12),
    inset 0 1px 0 rgba(255, 255, 255, 0.045);
  --us-shadow-btn-primary:
    inset 0 1px 0 rgba(255, 255, 255, 0.42),
    inset 0 -1px 1px rgba(0, 0, 0, 0.24),
    0 4px 12px rgba(0, 0, 0, 0.34);
  --us-shadow-btn-secondary:
    0 0 0 1px rgba(255, 255, 255, 0.13),
    inset 0 0.5px 0.5px rgba(255, 255, 255, 0.14);
}
```

### Three Orthogonal Surface Looks (`data-look`)
- `data-look="standard"` (Default): Solid `--us-surface` cards with `--us-shadow-card`.
- `data-look="glass"`: `background: color-mix(in srgb, var(--us-surface) 74%, transparent); backdrop-filter: blur(22px) saturate(1.45)` over subtle warm/cobalt ambient radial wash.
- `data-look="studio"`: Zero drop-shadow (`--us-shadow-card: 0 0 0 1px var(--us-edge)` or flat `--us-subtle` fill blocks), ultra-clean IDE density for 8-hour coding sessions.

---

## 2. Core Component Blueprints (DOM + State + Keyboard)

### A. `agent-inbox` + `attention-queue` -> SupaMec Unified Triage Queue
- **Structure:** Outer `rounded-[20px] bg-[var(--us-surface)] p-2 shadow-[var(--us-shadow-card)]`.
- **Header:** Title + `tabular-nums` count pill + segmented `role="radiogroup"` filter (`全部`, `需拍板`, `工具审批`, `分身建议`) with sliding pill thumb (`transition: transform 220ms var(--us-spring), width 220ms var(--us-spring)`).
- **Row:** `<div role="listitem">` containing `<button aria-expanded>` with 36px `rounded-[11px]` source/agent icon tile, single-line matter title, `来源 · 关联对象 · 等待时长` (`tabular-nums`), SoR verification badge, and quick inline action (`批准` / `发草稿 ⌘↵` / `展开`).
- **Expanded region:** Concentric `rounded-[15px] bg-[var(--us-subtle)] p-3.5` tray holding:
  1. Concise 1-2 line context summary with clickable `[1]` citation chips (opens Right Context Inspector).
  2. Editable reply draft or command preview (`mono` block) + tone chips (`更委婉`, `精简一句`, `让 Codex 核对`).
  3. Red-line banner + checkbox if any red line is triggered.
  4. Footer actions: `稍后提醒 ▾`, `查看原文`, and specular primary `确认发送 ⌘↵`.
- **Resolution micro-interaction:** On resolve, replace the row body with a compact `36px` receipt bar (`✓ 已排入发送 / 已批准 · 0:05 内可撤回` + `撤回` button) inside `aria-live="polite"` and focus the next open item.

### B. `prompt-input` + `connectors-strip` -> SupaMec Docked Composer Tray
- **Structure:** Outer docked tray `rounded-[24px] bg-[var(--us-subtle)] p-1` (`max-width: 760px`).
  - **Top card (`rounded-[20px] bg-[var(--us-surface)] p-3.5 shadow-[var(--us-shadow-card)]`):**
    - Optional mode banner when in **Whisper Mode** (`耳语模式 · 仅你与分身可见，绝不外发`) or **Reply Quote**.
    - Auto-growing `<textarea>` (`15px`, `line-height: 1.5`).
    - Bottom toolbar: `+` attach button (`30px` circle), mid-thread **Harness/Assistant Picker** (`Mec ▾` / `@Codex` / `@Claude` — Cindy/Alma pattern), **Mode Toggle** (`对外草稿` | `耳语`), circular 18px SVG **Context/Reading Ring** (`tabular-nums`), and `32px` circular primary send/stop button (`⌘↵`).
  - **Bottom docked `connectors-strip` (`px-3.5 py-1.5 flex items-center justify-between text-xs`):**
    - Stacked 18px source badges (`飞书`, `Slack`, `GitHub`, `MCP`) + green status dot `4 来源在线 · 阅读正常 (38%)` + `管理来源` / `阅读收据` link.

### C. `subagent-tree` + `approval-request` + `diff-block` -> SupaMec Execution & Worktree Workbench
- **Layout (`Orca` + `T3 Code` Split):**
  - **Left/Center Thread (56%):** User prompt, collapsible `subagent-tree` (vertical `1px` rail, elbow connectors, shimmering active task line, duration `tabular-nums`, click node to filter output), inline `approval-request` card (`High-risk` state uses `--us-danger-soft`, hides `总是允许`, animates SVG `✓`/`✕` stroke draw-in on decision), and synthesized answer.
  - **Right Context & Diff Pane (44%, toggleable via `⌘I`):** Tabbed switcher (`Diff 审阅 (+18 -4)` | `终端 PTY >_` | `检查点 (3)` | `引用依据`). Each file renders as a UIStacks `diff-block` with `+add / -del` `tabular-nums`, hunk `@@` header, line click-to-comment, and inline `拒绝` / `采纳` pill buttons that morph into `✓ 已采纳` status pills.

### D. `undo-window` + `policy-block` -> Visibility-Gated 60s Outbound Card
- **Structure:** Accent-ringed card (`box-shadow: 0 0 0 1.5px var(--us-accent), var(--us-shadow-card)`) with a `3px` progress track along the top edge.
- **Behavior:** Uses `IntersectionObserver` + `document.visibilityState` + `window` focus + `#privacy-veil` check. When hidden or blurred, pill switches to `⏸ 计时已暂停（切回窗口继续）` so an auto-send never slips out unseen.

### E. SwiftUI Translation Rules (`clients/supamec-mac/`)
- Map `--us-surface` -> `Theme.surface`, `--us-subtle` -> `Theme.subtle`, `--us-edge` -> `.overlay(RoundedRectangle(cornerRadius: r, style: .continuous).strokeBorder(Theme.edge, lineWidth: 1))`.
- Use `.RoundedRectangle(cornerRadius: 20, style: .continuous)` wrapping `.RoundedRectangle(cornerRadius: 15, style: .continuous)` with `.padding(5)`.
- Map `--us-spring` -> `.spring( stiffness: 420, damping: 34 )` (or `.spring(response: 0.30, dampingFraction: 0.84)` on macOS 13) gated by `@Environment(\.accessibilityReduceMotion)`.
- Apply `.monospacedDigit()` on every numeric `Text`.
