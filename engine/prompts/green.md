# Step 3: Green Phase — Minimal Production Fix

Follow the inlined `tdd` skill strictly.

## Hard Constraints (Enforced Deterministically by Engine)
1. **NEVER modify, weaken, delete, or skip any red test file created in Step 2.** The engine verifies SHA-256 hashes of every red test file after this step; any hash change rejects the round immediately.
2. Make the smallest clean production code change needed to satisfy the failing test and fix the root cause (plus any review blockers passed in this round).
3. Ensure focused tests, full test suite, and linter will pass cleanly without introducing unrelated refactors.
4. Keep changes idiomatic, minimal, and free of debug artifacts.

Return strictly valid JSON matching the provided schema.
