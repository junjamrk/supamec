# Vendored `aiu-harness` Standalone Scripts

- **Source repository**: `/Users/bytedance/Documents/aiu-harness`
- **Pinned commit**: `542bc73cc260f7f9784222e299ec68d092330f4d`
- **Policy**: Copied verbatim without modification and invoked strictly as child processes from `spy-engine`. None of `src/core/`, Plan/Replan CLI, or e2e-orchestrator runtime is included.

## Included Script Groups

1. `meego/`:
   - `fetch_meego_context.py`
   - `meego_openapi.py`
   - `gather_facts.py`
   - `read_material.py`
2. `task-ops/`:
   - `skills/aiu-task-operations/scripts/{dispatch.mjs, update.mjs, query.mjs, aiu-cli.mjs, business-inputs.mjs, task-description.mjs, e2e-plan.mjs}`
   - `skills/aiu-task-operations/references/execution-presets.json`
   - `skills/aiu-task-operations/assets/task-description.md`
   - `schemas/{task-definition.schema.json, e2e-plan.schema.json}`
