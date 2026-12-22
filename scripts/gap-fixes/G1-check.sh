#!/bin/bash
# 在独立的临时 HOME 内运行原测试。各文件独立退出，任何一项失败都返回失败。
set -eu
cd "$(dirname "$0")/../.."
export T=$(mktemp -d /tmp/supamec-G1.XXXXXXXX)
run_check() {
  bash .audit/connect-reading/replay/isolate node --test --test-reporter=spec "$@"
}
if [ "${1:-}" = path ]; then
  run_check --test-name-pattern='enforces P0-5' core/test/vectorless5-memory.test.ts
  exit
fi
failed=0
for suite in vectorless5-memory acp-adapter person-identity arch-invariants; do
  rc=0
  run_check "core/test/$suite.test.ts" || rc=$?
  printf '%s 退出码 %s\n' "$suite" "$rc"
  if [ "$rc" != 0 ]; then failed=1; fi
done
exit "$failed"
