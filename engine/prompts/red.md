# Step 2: Red Phase — Write Failing Reproduction Test ONLY

Follow the inlined `tdd` skill strictly.

## Hard Constraints (Enforced Deterministically by Engine)
1. **ONLY create or edit test files** (e.g., `*_test.go`, `*.test.ts`, `*.spec.ts`, `test_*.py`, `__tests__/*`).
2. **DO NOT edit any production/implementation source files.** Any non-test file modification will cause this step to fail immediately.
3. Write a focused, deterministic test at the diagnosed seam that fails on the current codebase for the EXACT root cause (not a syntax/compile error unless the bug itself is a type bug).
4. Provide exact `focused_test_vars` (`pkg`, `file`, `test_name`) so the engine can deterministically execute `focused_test_cmd` and verify exit code != 0.

Return strictly valid JSON matching the provided schema.
