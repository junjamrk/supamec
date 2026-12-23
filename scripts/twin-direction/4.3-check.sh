#!/bin/bash
# 从根目录运行。可附加 3.3 的本机离线安装介质目录和 Antigravity 压缩包。
set -euo pipefail
check() { bash scripts/twin-direction/run.sh 4.3 "$@"; }
out=$(mktemp -d .audit/twin-direction/4.3/界面.XXXXXXXX)
echo "截图 $out"
ui() { local label=$1 script=$2; shift 2; mkdir -p "$out/$label"; check "$label" node "scripts/twin-direction/$script.mjs" "$out/$label" "$@"; }
status=0
collect() { for job in "$@"; do wait "$job" || status=1; done; }
ui 主画布 4.3 --all & home=$!
ui 拖动 4.3-actions & actions=$!
ui 真实操作 4.3-live & bridge=$!
collect "$actions" "$bridge" "$home"
check 类型终验 npm run typecheck
check 构建终验 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"'
check 模块终验 node --test core/test/{account-chats,chat-actions,chat-intake,chat-watch,clue-engine,github-source-erasure,personal-api,shared-matter,unified-ledger-ingress,decision-loop,outbound-gate,anti-pingpong,dynamic-harness,m6-autonomy-dag-workspace,fusion-phase3-drift,autonomy-evidence,arch-invariants}.test.ts
ui 会话复查 1.5-ui & label=$!
check 侧栏复查 node scripts/gap-fixes/G12-prototype.mjs "$out/侧栏" & bar=$!
if [ "$#" -eq 2 ]; then
  check 接入复查 node scripts/twin-direction/3.3-ui.mjs "$1" "$2" "$out/接入" & agents=$!
  collect "$agents"
fi
for name in 2.3 4.1 4.2 4.2-dispatch; do
  check "相邻-$name" node "scripts/twin-direction/$name.mjs" || status=1
done
collect "$label" "$bar"
ui 失权复查 4.3-guard & access=$!
ui 深色复查 4.3-night & contrast=$!
collect "$access" "$contrast"
exit "$status"
