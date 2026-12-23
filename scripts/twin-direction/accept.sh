#!/bin/bash
# 方向文档第 8 节。只用 3.3-check.sh 已核对过的本轮临时安装介质，绝不沿用本人程序或登录。
set -euo pipefail
cd "$(dirname "$0")/../.."
media=${1:?请传入 3.3-check.sh 的临时安装介质目录}
case "$(cd "$media" && pwd -P)" in /private/tmp/twin-install-packages.????????) ;; *) echo '不是本轮的临时安装介质目录' >&2; exit 64;; esac
pi="$media/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
acp="$media/pi/node_modules/pi-acp/dist/index.js"
claude=$(find "$media/claude-code/node_modules/@anthropic-ai" -path '*/claude-code-darwin-*/claude' -type f)
codex=$(find "$media/codex/node_modules/@openai" -path '*/bin/codex' -type f)
for file in "$pi" "$acp" "$claude" "$codex" "$media/agy.tgz"; do test -s "$file";done
for program in pi claude-code codex; do
  cmp "core/runtime/programs/packages/$program/package-lock.json" "$media/$program/package-lock.json"
done
top=.audit/twin-direction
mkdir -p "$top"
dest=$(mktemp -d "$top/专项.XXXXXXXX")
tag=${dest##*/}
table="$dest/结果.tsv"
printf '单元\t检查\t退出码\t证据\n' >"$table"
echo "本轮 $dest"
status=0
# 独立检出没有上次编译的钥匙串助手。先构建并确认可执行，再验密钥路径。
bash scripts/twin-direction/run.sh "$tag" 原生构建 bash -c 'cd clients/supamec-mac && source scripts/select-sdk.sh && swift build -c debug --sdk "${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}"' || status=1
if ! test -x clients/supamec-mac/.build/debug/supamec-provider-keychain; then
  echo "未找到可执行的钥匙串助手，详见 $dest/原生构建.log" >&2
  status=1
fi
bash scripts/twin-direction/run.sh "$tag" 浏览器 node scripts/twin-direction/browser-check.mjs || status=1
one(){
  local unit=$1 title=$2 script=$3
  shift 3
  local dir="$unit/$tag"
  local result=0
  bash scripts/twin-direction/run.sh "$dir" "$title" node "scripts/twin-direction/$script.mjs" "$@" || result=$?
  printf '%s\t%s\t%s\t%s\n' "$unit" "$title" "$result" "$top/$dir/$title.log" >>"$table"
  if [ "$result" != 0 ];then status=1;fi
}
picture(){
  local dir="$top/$1/$tag/$2"
  mkdir -p "$dir"
  one "$1" "$2" "$3" "$dir"
}
one 1.1 四份资料 1.1
one 1.1 外部线索 1.1-artifact
one 1.1 到期不发 1.1-expiry expire
one 1.2 五级 1.2
one 1.2 口语红线 1.2-consent --live
one 1.2 本人确认 1.2-protected
one 1.2 逐次授权 1.4-permissions regrant
one 1.3 锁定中重启 1.3-locked restart
one 1.3 撤回 1.3 cancel
one 1.3 并发 1.3 race
for level in auto_undo silent_auto; do
  for kind in wait time; do one 1.4 "$level-$kind" 1.4 "$level" "$kind";done
done
one 1.4 回答取消 1.4-race
one 1.5 标记 1.5
picture 1.5 原型 1.5-ui
one 2.1 成对计量 2.1
one 2.1 入口与缺报 2.1-guard
one 2.2 千条普通群 2.2
one 2.2 唤醒 2.2-wake
one 2.2 同框 2.2-clue
one 2.2 点查 2.2-ask
one 2.3 发你了 2.3
one 2.3 有歧义 2.3-ambiguity
one 2.3 尚未完成 2.3-progress-language --live
one 2.4 临期 2.4-live
one 2.4 已办 2.4-quiet
one 2.4 少说点 2.4-preference
one 3.1 真实程序 3.1 "$pi" "$acp"
one 3.1 四种订阅 3.1-subscriptions
one 3.2 从密钥到回执 3.2-to-reply "$pi"
one 3.2 消息格式 3.2-programs anthropic "$claude" "$pi"
one 3.2 回答格式 3.2-programs responses "$codex" "$pi"
one 3.2 计量 3.2-invalid-usage "$pi"
one 3.3 安装与重启 3.3 "$media" "$media/agy.tgz"
mkdir -p "$top/3.3/$tag/原型"
one 3.3 原型 3.3-ui "$media" "$media/agy.tgz" "$top/3.3/$tag/原型"
one 4.1 线与框 4.1
one 4.1 时间重叠 4.1-calendar
one 4.1 关闭事项 4.1-github
one 4.2 等待及付款 4.2
one 4.2 后件五级 4.2-levels
one 4.2 改期 4.2-dates --calendar
one 4.2 依序派工 4.2-dispatch
picture 4.3 画布 4.3
picture 4.3 拖放连线 4.3-actions
picture 4.3 账本与回执 4.3-live
cat "$table"
exit "$status"
