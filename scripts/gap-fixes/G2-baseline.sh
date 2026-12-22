#!/bin/bash
# 导出本轮加上计时、尚未改变请求组织方式的产品。不会切换当前分支或启动服务。
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
patch=$root/.audit/gap-fixes/G2/基线.patch
helper=clients/supamec-mac/.build/debug/supamec-provider-keychain
test -s "$patch"
test -d "$root/node_modules"
test -x "$root/$helper" || { echo "请先按文档 11 第 7 节构建 Mac 端。" >&2; exit 1; }
copy=$(mktemp -d /tmp/supamec-G2.XXXXXXXX)
git archive 41efadb | tar -x -C "$copy"
(
  cd "$copy"
  git apply --no-index --binary "$patch"
  ln -s "$root/node_modules" node_modules
  mkdir -p "$(dirname "$helper")"
  cp "$root/$helper" "$helper"
)
echo "$copy"
