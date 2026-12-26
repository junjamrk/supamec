#!/bin/bash
# Runs the Core tests in a temporary home and state folder, with the network off, so that a test which starts Core
# cannot write into the real home folder.
#   npm run core:test                                 every Core test
#   npm run core:test -- core/test/vault.test.ts      only the files named
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || set -- 'core/test/**/*.test.ts'

# A short path: some tests open Unix sockets below it, and those allow about 100 characters.
root=$(mktemp -d /tmp/supamec-test.XXXXXX)
trap 'rm -rf "$root"' EXIT
mkdir "$root"/{home,tmp,state,bin}
for program in node npm; do ln -s "$(command -v "$program")" "$root/bin/$program"; done

env -i HOME="$root/home" TMPDIR="$root/tmp" MEC_STATE_DIR="$root/state" CODEX_HOME="$root/home/.codex" \
  MEC_NETWORK_DISABLED=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null npm_config_offline=true \
  PATH="$root/bin:/usr/bin:/bin:/usr/sbin:/sbin" TERM="${TERM:-dumb}" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
  node --test "$@"
