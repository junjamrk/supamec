# Dynamic Harness Playbooks & SOP Separation

Business and operational Standard Operating Procedures (SOPs) live here as Markdown playbooks and `SKILL.md` instructions—**never** hardcoded inside `core/harness/*.ts`.

## Kernel vs. Playbook Boundary

- **Kernel (`core/harness/`)** owns only:
  - 4 generic states (`running | waiting | blocked | stopped`)
  - 6 durable SQLite tables (`runs`, `sessions`, `harness_events`, `board_messages`, `shared_tasks`, `agent_specs`)
  - Unified dynamic orchestration tools (`define_agent`, `spawn`, `post_board`, `read_board`, `message_agent`, `wait`, `task_*`, `steer`, `interrupt`, `switch_model`, `kill`, `run_workflow`)
  - Security & resource invariants `I1–I7` and Loophole `1–4` closures
- **Playbooks (`core/harness/playbooks/`)** describe:
  - When to fan out replicas (`spawn` mode `'n'`), shard DAGs (`spawn` mode `'tasks'`), or fork context (`spawn` mode `'fork'`)
  - How workers coordinate via `post_board` / `read_board` and atomic `task_claim` / `task_update`
  - How code-orchestrated `run_workflow` (`parallel` / `pipeline`) composes registered engine tools

## Adding a Playbook

1. Create a Markdown SOP or skill file under `core/harness/playbooks/`.
2. Reference only registered engine tools (`core/harness/tools.ts` or explicitly registered domain tools).
3. Never rely on bare shell execution inside `run_workflow` (blocked by Loophole 4 / `I7`).
4. Never embed unapproved `SOUL`, send-policy, or third-party rule escalation writes (blocked by `I6` hard write gates).
