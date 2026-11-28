# AIU-SPY

> **AIU-SPY is your silent proactive engineering digital twin**: it watches messages, investigates context, fixes bugs, and listens to meetings in the background—surfacing a card of at most 5 lines only when your decision is needed.

Clean-room, standalone repository built around a single state store, single HTTP/SSE API (`127.0.0.1:7788`), and three stateless renderers plus a local audio ear. See [docs/lineage.md](docs/lineage.md) for conceptual attribution.

## Architecture

- **`engine/` (`spy-engine`)**: Single-process Node 24 TypeScript runtime using built-in `node:sqlite` (14 tables), L0–L3 zero-token wake funnel, alert-storm fingerprinting (`group_wait`, atomic Single-Flight lock, cooldown), deterministic attention scoring with single-device delivery, Codex runner with Matt Skills inlining, TDD Repair Blueprint (failing test first, locked red-test SHA, max 2 rounds, parallel dual-axis code review), S1–S5 job pipelines, idempotent revision-bound `execute()` with freshness CAS, Earned Standing Grants (min 5 consecutive unedited approvals), and per-effect one-click Undo.
- **`web/` (`spy-web`)**: Zero-build mobile-first PWA served directly by `spy-engine` (accessible on iPhone via `tailscale serve`) with 4 tabs (`Needs you` / `FYI` / `已发出` / `会议`), SSE live sync, inline draft & grill/spec editing, Hand-to-AI streaming chat, Grant management, and Badging API.
- **`mac/` (`spy-mac`)**: Lightweight Swift menu bar popover (`LSUIElement`), actionable `UNUserNotification` banners (packable as `SpyMac.app` via `mac/build-app.sh`), screen-share-hidden meeting HUD (`NSWindow.sharingType = .none`, `⌥⌘J` bookmark), user state probe, and Terminal `codex resume` handoff.
- **`ear/` (`spy-ear`)**: Bot-free macOS dual-track audio pipeline (`audiotee` `Them` + Mic `Me`), 10s zero-RMS permission check, Silero VAD + SenseVoiceSmall / `mlx-whisper` (`condition_on_previous_text=False`) + `smart-turn` EOU, and `NO_OP`-default `codex app-server` Grill with strict throttling (`<=1/min`, `<=8/hr`, 3-min topic cooldown, `Me`-track dedup, `>5s` latency drop).
- **`vendor/aiu/`**: Pinned unmodified copy of standalone Meego & AIU task scripts invoked as child processes.

## Quick Start

```bash
# 1. Install dependencies & build engine
npm install
npm run build

# 2. Initialize ~/.aiu-spy directories & non-destructively seed example configs, then run preflight check
npm run init
npm run doctor

# 3. Edit ~/.aiu-spy/repos.yaml & ~/.aiu-spy/triggers.yaml with your real repo paths, Feishu OpenID, and Meego key,
#    then start spy-engine interactively (listens on 127.0.0.1:7788)
npm start

# 3b. Or render LaunchAgent plist for your current Mac user/checkout & register it
npm run launchd:render
launchctl bootstrap gui/$(id -u) launchd/com.aiu-spy.engine.plist

# 4. Build macOS menu bar & HUD helper (or bundle SpyMac.app for desktop notifications)
npm run build:mac
./mac/build-app.sh

# 5. Run full test suite (TypeScript engine + Python ear + Swift mac build)
npm run test:all
```

## Five Proactive Scenarios

1. **S1 Incoming DM / @Me (`<=90s`)**: Read-only Codex context gathering + reply draft card (`✅`/`❓`), auto-collapse when you reply manually, style-diff capture, and Earned Grant after 5 unedited approvals.
2. **S2 SOC / Risk Alerts (`P0 T+3m / T+20m`)**: Alert-storm fingerprinting, `group_wait`, Single-Flight lock, Phase A RCA + mitigation Interrupt card, Phase B TDD repair upgrading the same card in-place to Ready PR.
3. **S3 Meego Bug (`<=30m`)**: Meego notification -> `fetch_meego_context.py` -> claim check -> TDD Repair Blueprint -> `✅` PR + Meego comment / `🔀` design choice / `❓` reporter follow-up with 4-workhour `waits` timeout & nudge.
4. **S4 Live Meeting Grill (`<=3s`, `>5s` drop)**: T-10 context pack (`<=3k` tokens), local dual-track transcription, `NO_OP`-default private HUD whispers (`⚡`/`❓`/`👤`/`🎯`, Watch tap for `🎯` only), and `<=60s` post-meeting digest reconciled with Feishu Minutes.
5. **S5 Spec-to-Ship Pipeline (3 taps)**: Headless `grill-with-docs` rounds -> `to-spec`/`to-tickets` -> `implement-spec` + `tdd` -> dual-axis `code-review` -> `pr` (plus optional `dispatch.mjs` preview/apply delegation).
