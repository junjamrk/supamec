#!/bin/bash
# 回归补跑沿用本阶段冻结的产品文件和构建目录，只重新加载驱动。
set -euo pipefail
driver=$(pwd -P)/scripts/twin-direction/phase.py
case "$1" in /private/tmp/twin-stage.*) ;; *) exit 64 ;; esac
case "$2" in 1|2|3|4) ;; *) exit 64 ;; esac
case "$3" in mac|web|regression|units) ;; *) exit 64 ;; esac
cd "$1"
export T=$(mktemp -d /tmp/twin-retest.XXXXXXXX)
trap 'rm -rf "$T"' EXIT
bash .audit/connect-reading/replay/isolate python3 -B - "$driver" "$2" "$3" <<'PY'
import runpy,sys,datetime
from pathlib import Path
data=runpy.run_path(sys.argv[1])
old=data['old']
dest=Path('.audit/twin-direction/step'+sys.argv[2])/('补跑-'+sys.argv[3]+'-'+datetime.datetime.now().strftime('%m%d-%H%M%S'))
dest.mkdir()
print('补跑',dest,flush=True)
old.__globals__['out']=dest
sys.exit(old(sys.argv[3]))
PY
