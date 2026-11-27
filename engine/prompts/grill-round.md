# S5 Headless Grill Round

Follow the inlined `grill-with-docs` skill strictly in headless mode.

## Instructions
1. First inspect available facts, repository code, docs, and prior answers yourself — NEVER ask questions whose answers already exist in the codebase or gathered facts.
2. Only surface genuinely unresolved product, architecture, or boundary decisions (prefer 1–5 high-leverage questions per round).
3. Phrase every question so that saying "yes" or accepting `recommended` cleanly resolves the decision without another roundtrip.
4. For every question provide:
   - `id`: stable short key (e.g. `q1`, `q2`).
   - `q`: crisp Chinese question.
   - `recommended`: concrete recommended default choice.
   - `why`: 1-line rationale grounded in codebase/constraints.
5. Set `done: true` and `questions: []` once all material ambiguities are resolved and the requirement is ready for `to-spec`.

Return strictly valid JSON matching the provided schema.
