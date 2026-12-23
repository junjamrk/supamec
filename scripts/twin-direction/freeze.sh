#!/bin/bash
# 每阶段用独立的源码副本复验。耗时检查期间后续改动不进入本轮。
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1-}" in 1|2|3|4) ;; *) exit 64 ;; esac
root=$(pwd -P)
dir=$(mktemp -d /tmp/twin-stage.XXXXXXXX)
dir=$(cd "$dir" && pwd -P)
bundle="$root/.audit/twin-direction/快照/step$1-${dir##*.}"
mkdir -p "$bundle/.audit"
echo "临时副本 $dir"
echo "清单与早期回归输出 $bundle"
python3 - "$dir" "$bundle/源文件.tsv" <<'PY'
from pathlib import Path
import os,hashlib,shutil,subprocess,sys
stage=Path(sys.argv[1])
paths=subprocess.check_output("git ls-files -z --cached --others --exclude-standard -- . :!.audit :!output".split()).split(b'\0')[:-1]
with open(sys.argv[2],"x") as f:
 for path in sorted(set(paths)):
  p=Path(os.fsdecode(path))
  if not p.exists():continue
  assert p.is_file() and not p.is_symlink(), p
  d=stage/p
  d.parent.mkdir(exist_ok=True,parents=True)
  shutil.copy2(p,d)
  checksum=hashlib.sha256(p.read_bytes()).hexdigest()
  assert checksum==hashlib.sha256(d.read_bytes()).hexdigest()
  print(checksum,p,sep="\t",file=f)
PY
cp -cR node_modules "$dir/node_modules"
mkdir -p "$dir/.audit/connect-reading" "$dir/.audit/session-model"
cp -R .audit/connect-reading/replay "$dir/.audit/connect-reading/"
cp -R .audit/session-model/codex2-tools "$dir/.audit/session-model/"
cp .audit/session-model/codex2-{act*,install,journey,slack-live}.mjs "$dir/.audit/session-model/"
ln -s "$root/.audit/twin-direction" "$dir/.audit/twin-direction"
cd "$dir"
code=0
bash scripts/twin-direction/phase.sh "$1" || code=$?
cp -cR .audit/connect-reading .audit/session-model "$bundle/.audit/"
echo "退出码 $code"
cd "$root"
if [ "$code" -eq 0 ]; then rm -rf "$dir"; fi
exit "$code"
