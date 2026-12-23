#!/bin/bash
# 按 codex2-repeat.md 用原构建和新标签复跑。保留原表，额外记录每条命令的退出码。
set -euo pipefail
out=$1
lang=$2
shift 2
t=$(awk '/^Scratch /{print $2;exit}' "$out/regression.log")
tmp=$(cd "$t/reg-${t##*/}" && pwd -P)
tag=$(cat ".audit/connect-reading/regression/${t##*/}/tag")
test -x "$tmp/bin-$tag/check"
new="$tag-check-$(date +%s)"
dest=".audit/session-model/codex2-mac-$new"
test ! -e "$dest"
echo "$dest" | tee -a "$out/补跑路径.txt"
export T=$(mktemp -d /tmp/native-gaps.XXXXXXXX)
bash "$t/tools/isolate" env "LANGS=$lang" "$tmp/mac" "$tag" "$new" "$@"
python3 - "$dest" "$lang" "$@" <<'PY'
import csv,sys
from pathlib import Path
log=Path(sys.argv[1])/'result.tsv'
rows=list(csv.DictReader(log.open(),delimiter='\t'))
assert len(rows)==len(sys.argv[3:])
for row,task in zip(rows,sys.argv[3:]):
 assert (row['language'],row['scenario'],row['exit'])==(sys.argv[2],task,'0'),row
PY
