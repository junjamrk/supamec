#!/bin/bash
# 从根目录运行。原验收各自创建隔离环境，保留原驱动的退出码和逐项明细。
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:?请指定新的阶段证据目录}
shift
if [[ $# == 0 ]]; then set -- units web mac regression; fi
mkdir -p "$out"
failed=0
for mode in "$@"; do
  case "$mode" in units|web|mac|regression) ;; *) exit 64 ;; esac
  log="$out/$mode.log"
  test ! -e "$log"
  echo "$(date -u +%FT%TZ) 开始 $mode"
  code=0
  bash .audit/connect-reading/replay/repeat.sh "$mode" > "$log" 2>&1 || code=$?
  echo "$(date -u +%FT%TZ) $mode 退出码 $code" | tee -a "$log"
  tmp=$(awk '/^Scratch /{print $2;exit}' "$log")
  if [[ "$mode" == units && -f "$tmp/units/results.tsv" ]]; then
    cp -R "$tmp/units" "$out/units"
  elif [[ "$mode" == regression && "$tmp" == /tmp/reading.* ]]; then
    evidence=.audit/connect-reading/regression/${tmp##*/}
    if [[ -f "$evidence/tag" ]]; then
      tag=$(cat "$evidence/tag")
      echo "$evidence" > "$out/回归路径.txt"
      for table in ".audit/session-model/codex2-$tag.tsv" ".audit/session-model/codex2-$tag-verify/result.tsv" ".audit/session-model/codex2-mac-$tag/result.tsv"; do
        echo "$table" >> "$out/回归路径.txt"
        name=${table#.audit/session-model/}
        name=${name%/result.tsv}
        if [[ -f "$table" ]]; then cp "$table" "$out/${name%.tsv}.tsv"; fi
      done
    fi
  fi
  if [[ "$code" != 0 ]]; then tail -12 "$log"; failed=1; fi
done
exit "$failed"
