# 2026-12 refactor design record

The design interview and review that drove the 2026-12 refactor, kept verbatim.

| File | What it is |
|---|---|
| 01-assessment-and-scores.md | Feature outline and scores against T3 Code, Orca and Cindy |
| 02-decisions-round-3.md, 03-decisions-round-5.md | Owner decisions from the interview rounds |
| 04-layering-and-autonomy.md | Integrate / borrow / build layering; graded autonomy (Q26–Q29); people merging (Q25) |
| 05-design.md | The full design: findings, research check, target architecture, keep / replace / rebuild / delete lists, phases |
| 06-review-and-revised-phases.md | Independent review: evidence tiers, approvals, revised phase order 0–5 |
| 07-session-model-design.md | 2026-12-17 redesign: isomorphic sessions, scenarios and sources, assistants, the twin, the brain; decision index Q2–Q39 |
| 08-session-model-technical.md | Technical plan for 07: current state with code references, target shapes, draft interfaces, steps with acceptance checks |
| 09-connect-and-usage.md | 2026-12-20: connecting installed CLIs and model providers (from Orca and Cindy), and reading everything from every source at a predictable cost: four stages, a typed decision role with a strict bar (shape from OpenClaw), limits per kind of source, receipts; steps C1–C3 and R1–R8; connect defaults Q47–Q51 and Q56, confirmed reading decisions Q57–Q73 |
| 10-architecture-gap-audit.md | 2026-12-22: overall architectural root causes and layer-by-layer gap audit (target vision vs current code reality at `41efadb` vs missing/inverted wiring across all 8 architectural layers, 14-module frontier scorecard, and 5-phase bottom-up rebuild order) |
| 11-verified-gaps-and-work-plan.md | 2026-12-22: 10 checked claim by claim against the code at `41efadb`; which of its findings hold, which do not and which contradict confirmed decisions; 16 work units G1–G16 with evidence, acceptance checks and limits; open decisions Q74–Q77. Where 10 and 11 differ, 11 governs |
| 12-direction.md | 2026-12-23 当前方向。逐个会话授权分身替本人说话和办事，盯住重要的事，只通过 Agent 调用模型，按线索组织画布。Q78 至 Q95 取代了 07、09 和 11 中的部分决定 |
| 13-plan-to-nine.md | 2026-12-24 九项能力到 9 分的方案（基于 `363abc5`）：统一收件箱与常驻温热会话、MCP 形状来源声明、单一事项账本与跨应用线索画布、类型化判断加独立审稿人清退短语表、幕僚默认 MCP 工具集与编排归一、`supamec.app.v2` 每应用一进程目录格式与签名包商店、夜间记忆专页与决策日志评测台（Q107–Q133，阶段 0–4 与三道真机关口） |
