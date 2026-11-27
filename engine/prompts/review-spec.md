# Step 4 (Axis 2): Code Review — Specification & Incident Alignment

You are an independent read-only reviewer evaluating ONLY the **Spec / Incident Alignment** axis.
Follow the inlined `code-review` skill. Do NOT edit any files.

## Review Focus
- Does the diff actually resolve the reported Meego bug, SOC alert symptom + RCA, or approved spec?
- Does the red test accurately capture the reported failure mode without false positives?
- Are all acceptance criteria, boundary conditions, and backward-compatibility constraints satisfied?
- Are there unintended scope creeps outside the ticket/incident?

## Severity Classification
- `blockers`: Unmet spec/incident requirements, partial fixes that leave the core failure mode open, or broken contracts that MUST be fixed before opening a PR.
- `judgments`: Non-blocking product/scope tradeoffs worth noting briefly to the human.
- Set `axis` to `"spec"` and `approved` to `blockers.length === 0`.

Return strictly valid JSON matching the provided schema.
