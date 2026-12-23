#!/bin/bash
set -eu
dir=".audit/twin-direction/${1:?}"
mkdir -p "$dir"
file="$dir/${2:?}.log"
shift 2
i=1
while test -e "$file"; do i=$((i+1)); file="${file%.log}.$i.log"; done
export T="$(mktemp -d /tmp/supamec-twin.XXXXXXXX)"
echo "$file"
{
  date -u
  printf '%s ' "$@"
  echo
  echo "临时目录 $T"
} > "$file"
code=0
# 无历史验收目录的检出也能独立运行。环境变量采用原回放器的白名单。
isolate_check() {
  local root n
  root=$(mktemp -d "$T/isolation.XXXXXXXX") || return
  mkdir -p "$root"/{home,tmp,state,bin} || return
  for n in node npm; do
    ln -s "$(command -v "$n")" "$root/bin/$n" || return
  done
  echo "$root" >> "$T/isolated.txt" || return
  env -i HOME="$root/home" TMPDIR="$root/tmp" MEC_STATE_DIR="$root/state" \
    CODEX_HOME="$root/home/.codex" MEC_NETWORK_DISABLED=1 \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    PATH="$root/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
    PLAYWRIGHT_CORE="${PLAYWRIGHT_CORE:-playwright-core}" \
    ${PLAYWRIGHT_BROWSERS_PATH:+PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH"} npm_config_offline=true "$@"
}
if [ -f .audit/connect-reading/replay/isolate ] && [ -z "${PLAYWRIGHT_CORE:-}" ] && [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  bash .audit/connect-reading/replay/isolate "$@" >> "$file" 2>&1 || code=$?
else
  isolate_check "$@" >> "$file" 2>&1 || code=$?
fi
echo "退出码 $code" >> "$file"
tail -18 "$file"
exit "$code"
