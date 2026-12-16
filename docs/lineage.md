# SupaMec Clean-Room Conceptual Lineage

SupaMec is an independent, clean-room implementation. No source code, assets, UI layouts, API schemas, or extension bundles from `nwverse/persona` are copied, forked, or vendored in this repository.

## Conceptual Inspirations & Independent Re-Designs

| Concept | Public Inspiration | What SupaMec Dropped | SupaMec Original Implementation |
| --- | --- | --- | --- |
| Multi-state Inbox | `nwverse/persona` public README concept of unified AI Inbox (`Needs you` / `FYI` / `Collapsed`) | Knowledge-base subsystem, hierarchical inbox rule DSL | Four deterministic channels (`interrupt` / `decide` / `digest` / `silent`), zero-LLM deterministic scoring, workday interrupt cap (`<=3`, excluding P0), single-device delivery, freshness auto-collapse, 3-day calibration, and 18:00 attention ledger |
| Decision Cards | Human confirmation before external writes | Per-tool granular approval prompts | Strict `<=5` lines / `<=3` buttons Card schema (`ready` / `choose` / `ask` / `report`), one-click batched writes with freshness CAS and SHA idempotency key across all renderers |
| Sent Ledger | `nwverse/persona` Sent Ledger concept | — | Unified SQLite `ledger` table with one-click Undo (Feishu recall, comment delete, draft PR close, todo delete) and strict `unknown`-never-retry safety |
| Standing Authorizations | `nwverse/persona` Standing Authorizations concept | Complex multi-scope permission trees | Earned Grants proposed only after 5 consecutive unedited approvals on the same `(kind, target)`, 30-day TTL, daily cap, strictly blocking mitigations/prod writes/non-draft PRs |
| Hand to AI | Escalating a card back to an AI session | Multi-vendor agent orchestrator (`Claude`/`DSH`/`herdr`/panes) | Codex-only handoff: `codex resume <thread>` in macOS Terminal from `spy-mac`, and streaming `codex exec resume` over SSE inside `spy-web` PWA |
| Private Meeting Stream | `nwverse/persona` `meeting.room` "Just Me" private stream | Cloud meeting bots and remote transcription | Bot-free local dual-track capture (`audiotee` Them + Mic Me), local Silero VAD + SenseVoiceSmall/mlx-whisper (`condition_on_previous_text=False`) + `smart-turn`, `NO_OP`-default `codex app-server` Grill, screen-share-hidden macOS HUD (`NSWindow.sharingType = .none`), and mobile PWA teleprompter |
| Topology & Clients | Always-on personal hub | Go multi-node SSH cluster, OCI extension marketplace, native iOS/Watch/VisionOS/Android/HarmonyOS/CarPlay apps, HA/stocks/Telegram/WeChat/`larkx` connectors | Single-process Node 24 `spy-engine` + built-in `node:sqlite`, zero-build PWA (`spy-web`), lightweight Swift menu bar + HUD (`spy-mac`), official Feishu bot Interrupt cards (free iPhone + Watch notifications), and Python `spy-ear` |
| Proactivity & Repair | Always-on assistant routines | Polling LLM heartbeats | L0–L3 zero-token wake funnel, SOC alert-storm fingerprinting + `group_wait` + SQLite Single-Flight lock + cooldown, `repos.yaml` service router, and TDD Repair Blueprint (diagnose -> red test -> locked-red-SHA green <=2 rounds -> dual-axis parallel code review -> PR package) |

## Official & Local Dependencies

- **Feishu Official**: `lark-cli` (`--as user` official OAuth) and `@larksuiteoapi/node-sdk` single `WSClient` (`card.action.trigger`, `vc.meeting.participant_meeting_ended_v1`, `minutes.minute.generated_v1`).
- **Codex CLI**: `codex-cli 0.172.0` (`codex exec`, `codex exec resume`, `codex resume`, `codex app-server`).
- **Matt Skills**: `mattpocock-skills` (`diagnosing-bugs`, `tdd`, `code-review`, `pr`, `grill-with-docs`, `to-spec`, `to-tickets`, `implement-spec`, `handoff`) loaded unmodified by inlining `SKILL.md` in headless runs.
- **Local macOS Audio**: `audiotee` (Core Audio Process Taps), `sherpa-onnx` (Silero VAD + SenseVoiceSmall), `smart-turn`, optional `mlx-whisper`.
- **Vendored Standalone Scripts (`vendor/integrations/`)**: Unmodified pinned copy of 3 standalone script groups from `/Users/bytedance/Documents/supamec-harness` (see `vendor/integrations/SOURCE.md`).
