# Design System: AIU-SPY Digital Twin (T3 Code Aesthetic)
**Project ID:** 15529628667261936067

## 1. Visual Theme & Atmosphere
An obsidian-matte, keyboard-first developer instrument inspired by T3 Code (`t3.codes`). The interface feels quiet, surgical, and tactile—replacing multi-panel dashboard clutter with a translucent frosted-carbon sidebar, hairline `1px` structural seams, a calm centered reading column, and a detached floating composer pill.
- **Density:** 6/10 (Balanced Developer Instrument — airy conversational stream paired with compact monospace metadata)
- **Variance:** 6/10 (Asymmetric two-pane split with left rail and floating bottom composer pill)
- **Motion:** 6/10 (Spring physics `stiffness: 100, damping: 20`, subtle micro-pulses on live indicators, hardware-accelerated `transform` and `opacity` only)

## 2. Color Palette & Roles
- **Obsidian Canvas** (#09090B) — Primary workspace background (`Zinc-950` depth; pure `#000000` is strictly banned)
- **Frosted Carbon Rail** (#111215) — Left sidebar surface (`rgba(17,18,21,0.84)` with `16px` backdrop blur; Light mode `#F4F4F5`)
- **Slate Pill Surface** (#16181D) — Floating composer pill, collapsible top Clue Tray, and Session Delta strip (Light mode `#FFFFFF`)
- **Graphite Hover Well** (#1E2028) — Subtle interactive row hover, inline memory citation chips, and keycap pills (Light mode `#EFEFF1`)
- **Chalk Ink** (#F4F4F5) — Primary foreground text and crisp vector icons (Light mode `#18181B`)
- **Muted Pewter** (#8A8F9E) — Secondary metadata, timestamps, and channel breadcrumbs (Light mode `#71717A`)
- **Hairline Seam** (rgba(255,255,255,0.07)) — `1px` structural borders and row dividers (Light mode `rgba(24,24,27,0.08)`)
- **Calibrated Mint-Teal** (#2DD4BF) — Single desaturated accent (`< 75%` saturation; Light mode `#0D9488`) for primary actions, active status dots, and focus rings. Semantic safety states are strictly isolated to **Safety Amber** (#D97706) for `Send as Self` mode borders and **Muted Vermilion** (#DC2626) for Hard Redline blocks.

## 3. Typography Rules
- **Display & UI Sans:** `Geist` (`DM Sans` fallback) — Track-tight (`-0.015em`) section headers, medium-weight (`500`) sidebar labels, and relaxed (`1.6` line-height, `65ch` max-width) conversational prose.
- **Code & Metadata Mono:** `JetBrains Mono` (`tabular-nums`) — Used exclusively for timestamps (`14:02`), MR identifiers (`MR!452`), autonomy tier tags (`strict`, `default`, `auto`, `bypass`), `60s` recall timers, and keycaps (`Tab`, `Cmd+Shift+L`).
- **Banned Fonts:** `Inter` is strictly banned. All serif fonts (`Georgia`, `Times New Roman`, etc.) are banned.

## 4. Component Stylings
* **Buttons:** Flat, compact (`28px`–`32px` height), subtly rounded (`6px` radius), zero outer glow. Tactile `-1px` vertical translate on active press. Primary uses Calibrated Mint-Teal (#2DD4BF) with dark ink (`#09090B`); secondary uses Graphite Hover Well (#1E2028) with `1px` Hairline Seam.
* **Sidebar V2 Flat Rows:** `236px` fixed rail containing flat `36px` rows with `8px` corner roundness, `1.5px`-stroke monochrome geometric SVG icons, a negative-film (`invert(1)`) circular avatar for the Primary Twin, and compact monospace count pills.
* **Floating Composer Pill:** Detached bottom container (`max-width: 780px`, `16px` corner roundness) floating above `16px` bottom margin on Slate Pill Surface (#16181D) with `1px` top inner highlight (`rgba(255,255,255,0.06)`). Switches border to Safety Amber (#D97706) when `Tab` toggles from private Twin Whisper to public Feishu Self-Send.
* **Clue Tray & Session Timeline:** Replace heavy nested cards with `1px` hairline border-top dividers and clean vertical rhythm. Inline Draft blocks use a `2px` Mint-Teal left accent bar rather than drop shadows.
* **Loaders & Empty States:** Skeletal shimmer bars matching exact row dimensions (no circular spinners); quiet typographic empty states.

## 5. Layout Principles
- **Two-Zone Asymmetric Split:** Fixed `236px` translucent left rail + fluid main stage containing a centered reading column (`max-width: 780px`) so eyes never scan full-screen width.
- **Zero Overlapping:** Clean spatial separation everywhere; `32px` top safe drag strip reserved for macOS window controls.
- **Responsive Collapse:** Below `768px`, the left rail collapses into a slide-over drawer and all multi-part rows stack cleanly in a single column (`min-h-[100dvh]`, zero horizontal scroll).

## 6. Motion & Interaction
- Spring physics (`stiffness: 100, damping: 20`) on tray expansion, composer mode toggle, and hover popovers.
- Subtle breathing opacity loop (`2.4s`) on active processing dots and `60s` delayed-send indicators.
- Animate strictly via `transform` and `opacity`.

## 7. Anti-Patterns (Banned)
- **No emojis anywhere** — replace all emojis with crisp `1.5px` monochrome geometric vector icons.
- **No AI Purple/Blue Neon** — purple/indigo buttons, neon outer glows, and gradient headlines are strictly banned.
- **No `Inter` font** and **no pure black (`#000000`)**.
- **No 3-column equal card grids** and **no multi-tab dashboard toolbars**.
- **No fabricated statistics or `LABEL // YEAR` filler**.
