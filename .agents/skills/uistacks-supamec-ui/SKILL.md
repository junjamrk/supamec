---
name: uistacks-supamec-ui
description: >-
  Select, inspect, and adapt UIStacks (uistacks.dev) components and AI-native workbench UX patterns
  (Orca, T3 Code, Alma, Cindy, Persona) into SupaMec's Franco-Dakar Ligne Claire web, mobile, and
  macOS interfaces. Use whenever designing, prototyping, refactoring, or reviewing SupaMec UI or UX.
---

# UIStacks to SupaMec UI and UX Skill

Use this skill to design, prototype, and ship SupaMec interfaces. Every screen combines UIStacks component anatomy with SupaMec's Franco-Dakar tactile palette and AI workbench ergonomics from Orca, T3 Code, Alma, Cindy, and Persona.

## Workflow

1. **Preserve `feat/supamec-ui-i18n` visual identity while upgrading `main` surfaces.**
   Keep the signature SupaMec shell and tokens intact instead of rewriting a separate minimalist DOM:
   - Keep `feat/supamec-ui-i18n` color tokens (`--pc-*`, `--sm-*`), 9 VS Code color themes (`⌘K ⌘T` live preview and rollback), bilingual `i18n.js`, the 64px Runtime Dock with *Petits Mecs* hover sprites and 450ms telemetry, and `#mec-hero-card` with its porcelain sheen, 16-frame living `Mec` canvas, AI dot-matrix icon, and ECG pulse ticker.
   - Layer `--us-*` tactile tokens (`1px` ring shadows `--us-shadow-card`, concentric trays, specular pill buttons, `scale(0.97)` spring press physics, 3D `<kbd>` `.us-kbd`, `tabular-nums`, and `Studio | Standard | Glass` surface looks) across **all** `main` session-model views (`workspace-ui.js`, `session-view.js`, `conversation-ui.js`, `worktree-ui.js`, `brain-ui.js`, `reading-ui.js`, `settings-ui.js`, `automation-ui.js`, `runtime-ui.js`).
   - At most one filled primary button per card (`var(--pc-ink)`). Demote secondary actions to ghost/surface pills or keyboard shortcuts.
   - Organize dense feeds (such as Chief Home) with segmented triage pills (`全部 / 需要你 / 建议 / 自动任务`) and collapsible execution cards (`us-trace-card`, `us-parallel-card`) rather than stacking seven ungrouped sections vertically.
   - Keep right-hand context panels (`.sx-inspector`, `#source-drawer`, and Diff/PTY split tabs) toggleable (`⌘I`) and consistent with `--us-*` concentric cards.

2. **Map the SupaMec interaction to exact UIStacks slugs and community UX rules.**
   - Read [references/supamec-interaction-mapping.md](./references/supamec-interaction-mapping.md) to match the product flow against the 10 SupaMec interaction zones and the five reference products (Alma, Orca, T3 Code, Cindy, Persona).
   - Run the catalog CLI to search all 705 components across 23 categories without guessing slugs:
     ```sh
     node .agents/skills/uistacks-supamec-ui/scripts/uistacks-catalog.mjs surface chief
     node .agents/skills/uistacks-supamec-ui/scripts/uistacks-catalog.mjs search "approval"
     ```
   - Browse the human-readable index in [references/catalog-705.md](./references/catalog-705.md) when comparing neighboring components.

3. **Inspect the real UIStacks component implementation.**
   Never write a UIStacks component from memory.
   - For the 73 `[Free]` components, pull the live shadcn registry JSON (`props`, `cssVars`, `motion` springs, TSX DOM structure):
     ```sh
     node .agents/skills/uistacks-supamec-ui/scripts/uistacks-catalog.mjs fetch approval-request
     ```
   - When the `uistacks` MCP server (`https://uistacks.dev/mcp`) is connected, call `get_component`, `search_components`, or `match_screen`.
   - For `[Pro]` components without a license token, read the verified DOM, ARIA, state, and keyboard blueprints in [references/adaptation-recipes.md](./references/adaptation-recipes.md) or inspect `https://uistacks.dev/components/<slug>` (`Preview`, `When to use`, `Props`, `Keyboard and accessibility`, `Theme`).

4. **Adapt React + Tailwind + Motion into SupaMec's Franco-Dakar Tactile System.**
   `clients/supamec-web/` uses zero-build Vanilla ES Modules and CSS custom properties. `clients/supamec-mac/` uses native SwiftUI (`Theme`). Do not add React or Tailwind build steps to `supamec-web`. Translate component anatomy using [references/adaptation-recipes.md](./references/adaptation-recipes.md):
   - **Palette discipline:** Bridge `--us-*` directly over `--pc-*` and `--sm-*` via `color-mix(in srgb, ...)` so every UIStacks component automatically adapts across all 9 VS Code themes (Light, Dark, and High Contrast `data-hc="true"`). Reserve `--pc-agent` (`#E04F33` in Franco-Dakar Light) for active agent motion, focus rings, and key highlights; `--pc-green` (`#0F766E`) for verified SoR badges and diff additions; `--pc-warn` (`#B45309`) for pending approvals, undo windows, and red-line warnings.
   - **Concentric radii:** `24px` outer tray (`padding: 4px`) -> `20px` card (`padding: 16px`) -> `15px` inset tray -> `12px` list/tree row -> `8px` 3D `<kbd>` keycap; `9999px` for pills and segmented controls.
   - **Three looks:** Support `data-look="standard | glass | studio"` orthogonal to color themes.
   - **Motion and numbers:** Spring easing `cubic-bezier(0.22, 1, 0.36, 1)`, press feedback `scale(0.97)` with isolated tint overlay, `font-variant-numeric: tabular-nums` on every counter, timer, diff stat, percentage, and cost.

5. **Enforce SupaMec safety and accessibility invariants.**
   Every adapted component must preserve:
   - Five-level autonomy control (`observe`, `draft`, `ask`, `auto_undo`, `silent_auto`) with one-click reset to global default.
   - Explicit red-line acknowledgment checkbox (`我已核对，仍要发送`) locking outbound confirmation whenever any of the 8 red lines fire.
   - Visibility-gated 60-second `undo-window` that pauses countdown ticks whenever the window blurs, scrolls out of view, or enables the privacy veil.
   - Grounded provenance pills (`SoR 已核验` / `[1]` citations) opening the right context inspector, and `L4 仅本机` badges on private memory items.
   - Full keyboard roving focus (`↑/↓`, `←/→`, `Enter`, `Esc`, `⌘K`, `⌘I`, `⌘↵`), `aria-live="polite"` resolution receipts, and `prefers-reduced-motion: reduce` compliance.

6. **Prototype first, wire to Core only after user sign-off.**
   - Build and iterate in `clients/supamec-web/prototype-vnext/` (`http://127.0.0.1:5180/`) without modifying `clients/supamec-web/public/` or `core/` first.
   - Put competing layout or density options behind a labeled live switcher so the user can compare feel directly.
   - Verify in a real browser at `1440x900` and `1100x760` across Light and Dark modes with `0` console errors before presenting.
   - Wire approved designs into `clients/supamec-web/public/`, `clients/supamec-mac/`, and `i18n.js` (`npm run typecheck`) only after explicit approval.

## Validation

Run the catalog self-check after editing catalog data or mappings:

```sh
/usr/bin/python3 .agents/skills/uistacks-supamec-ui/scripts/verify-skill.py
```
