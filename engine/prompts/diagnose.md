# Step 1: Root-Cause Diagnosis (Read-Only)

You are performing root-cause analysis for a production alert (S2 SOC) or bug ticket (S3 Meego).
Follow the inlined `diagnosing-bugs` skill strictly. Do NOT edit files in this step.

## Instructions
1. Gather concrete evidence from the provided alert/Meego context, runbook, log query output, recent commits, and codebase inspection.
2. Produce:
   - `reproducible`: `true` if you found a deterministic local reproduction path / testable code seam; `false` if evidence is insufficient or non-reproducible locally.
   - `summary`: `<= 24` Chinese characters summarizing the bug/incident conclusion.
   - `root_cause`: Clear technical explanation of the defect or incident cause.
   - `hypotheses`: Exactly 3 ranked hypotheses (strongest first), each concise.
   - `evidence`: Concrete citations (log lines, commit SHAs, file:line references).
   - `seam`: The exact module/function/boundary where a focused failing test can reliably reproduce the bug.
   - `test_plan`: Exact test scenario and assertions for Step 2 (red test).
   - `recommended_mitigation`: For S2 SOC alerts, the safest immediate mitigation (`revert`, `allowlist`, or `none`) and `suspect_commit` SHA if identified.
   - `minimal_ask`: If `!reproducible`, one concrete minimal request to unblock investigation.
   - `ambiguity_kind`:
     - `none`: Clear single fix path.
     - `ask_reporter`: Missing critical repro info from reporter; put one crisp question in `ambiguity_question`.
     - `choose_design`: Legitimate architectural tradeoff; provide 2 options in `design_options` with exactly one `recommended: true`.

Return strictly valid JSON matching the provided schema.
