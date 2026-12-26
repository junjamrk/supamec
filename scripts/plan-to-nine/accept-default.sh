#!/bin/bash
# Default-install acceptance for the plan in docs/design-2026-12/13-plan-to-nine.md.
#
# Run from the repository root after `npm ci`:
#   bash scripts/plan-to-nine/accept-default.sh
#
# Unit tests use temporary state directories, which hid several bugs that only show on a real
# install, where state lives in ~/.mec. This script starts Core in a fresh temporary HOME with no
# --state-dir, network off, and drives it over the loopback API. Nothing touches the real ~/.mec.
# It prints PASS or FAIL per check and exits non-zero if any check failed.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
fail=0
ok(){ echo "PASS  $1"; }
no(){ echo "FAIL  $1 :: $2"; fail=1; }

# 1. One message naming several identifiers must not merge their clues.
out=$(node "$here/probe-linker.mjs" "$PWD" 2>&1 | grep -v -E "ExperimentalWarning|trace-warnings" | tail -1)
case "$out" in "clues: 4 "*) ok "clues stay separate ($out)";; *) no "clues stay separate" "$out";; esac

# 2. Stored messages are never deleted by retention.
if grep -q "DELETE FROM events" core/proactivity/scheduler/retention-bridge.ts 2>/dev/null; then
  no "message history is not pruned" "retention-bridge.ts deletes events"
else ok "message history is not pruned"; fi

# 3. No embedding similarity in Core.
if git grep -q -i -E "NLEmbedding|nl-embedding" -- core packs; then no "no embedding code" "references remain"; else ok "no embedding code"; fi

boot(){ # $1 = temporary root, rest = extra arguments for core/main.ts
  local T="$1"; shift
  ( env -i HOME="$T/home" TMPDIR="$T/tmp" MEC_NETWORK_DISABLED=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
      PATH="$T/bin:/usr/bin:/bin:/usr/sbin:/sbin" LANG=en_US.UTF-8 \
      node core/main.ts --port 0 "$@" > "$T/core.out" 2> "$T/core.err" & echo $! > "$T/core.pid" )
  for _ in $(seq 1 80); do grep -q '"listening"' "$T/core.out" 2>/dev/null && break; sleep 0.5; done
  U=$(grep -o 'http://127.0.0.1:[0-9]*' "$T/core.out" | head -1)
  TK=$(cat "$T/home/.mec/api-token" 2>/dev/null)
}
halt(){ kill "$(cat "$1/core.pid")" 2>/dev/null; sleep 1.5; : > "$1/core.out"; }
get(){ curl -s -m 40 -H "Authorization: Bearer $TK" "$U$1"; }
post(){ curl -s -m 60 -w " [%{http_code}]" -X POST -H "Authorization: Bearer $TK" -H "content-type: application/json" -d "$2" "$U$1"; }
field(){ node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(($1)(JSON.parse(s)))}catch{console.log('')}})"; }

T=$(mktemp -d /tmp/supamec-accept.XXXXXX)
mkdir -p "$T"/{home,tmp,bin}
ln -s "$(command -v node)" "$T/bin/node"
trap 'kill "$(cat "$T/core.pid" 2>/dev/null)" 2>/dev/null; rm -rf "$T"' EXIT

# 4. Core starts on the default layout.
boot "$T"
if [ -n "${U:-}" ] && [ -d "$T/home/.mec" ]; then ok "Core starts with state in ~/.mec"; else no "Core starts with state in ~/.mec" "$(head -c 300 "$T/core.err")"; fi

# 5. A bundled app installs, its worker runs, data flows, and it appears in the session list.
D=$(get "/api/apps/registry?kind=app" | field "j=>j.items.find(i=>i.entry.id==='stock-desk').entry.snapshotSha256")
r=$(post /api/apps/registry/install "{\"registryId\":\"supamec-official\",\"entryId\":\"stock-desk\",\"approvedDigest\":\"$D\"}")
case "$r" in *"[201]") ok "stock app installs from the bundled registry";; *) no "stock app installs" "$(echo "$r" | cut -c1-200)";; esac
r=$(post /api/apps/v2/stock-desk/lifecycle '{"action":"wake"}')
case "$r" in *'"state":"running"'*) ok "app worker starts under ~/.mec";; *) no "app worker starts under ~/.mec" "$(echo "$r" | cut -c1-240)";; esac
sleep 5
r=$(get /api/apps/v2/stock-desk/data)
case "$r" in *'"quotes"'*) ok "app data flows";; *) no "app data flows" "$(echo "$r" | cut -c1-200)";; esac
r=$(get /api/sessions | field "j=>j.sessions.filter(x=>x.kind==='app').map(x=>x.title).join(',')")
if [ -n "$r" ]; then ok "installed app has an entry in the session list ($r)"; else no "installed app has an entry in the session list" "no app session"; fi
r=$(get /api/apps/v2 | field "j=>{const a=j.items[0]||{};const c=(j.notifications||[]).filter(n=>/crash|breaker/.test(n.kind||'')).length;return (a.enabled===false||c>0?'BAD':'GOOD')+' enabled='+a.enabled+' crashNotices='+c}")
case "$r" in GOOD*) ok "app stays enabled with no crash notices";; *) no "app stays enabled with no crash notices" "$r";; esac

# 6. The owner can turn sending on, and an explicit --observe-only start can never send.
r=$(post /api/outbound/mode '{"liveWrites":true}')
case "$r" in *'"mode":"live"'*"[200]") ok "owner can turn sending on";; *) no "owner can turn sending on" "$(echo "$r" | cut -c1-200)";; esac
halt "$T"; boot "$T" --observe-only
r=$(get /api/outbound/mode)
case "$r" in *'"mode":"observe"'*) ok "--observe-only wins over a saved live setting";; *) no "--observe-only wins over a saved live setting" "$(echo "$r" | cut -c1-200)";; esac
r=$(post /api/outbound/mode '{"liveWrites":true}')
case "$r" in *"[409]") ok "sending cannot be turned on under --observe-only";; *) no "sending cannot be turned on under --observe-only" "$(echo "$r" | cut -c1-200)";; esac
halt "$T"; boot "$T" --observe-default
r=$(get /api/outbound/mode)
case "$r" in *'"mode":"live"'*) ok "the app's default start keeps the owner's choice across a restart";; *) no "default start keeps the owner's choice" "$(echo "$r" | cut -c1-200)";; esac
halt "$T"

echo
if [ $fail -eq 0 ]; then echo "ALL DEFAULT-INSTALL CHECKS PASSED"; else echo "SOME CHECKS FAILED"; fi
exit $fail
