#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -z "${CLANG_MODULE_CACHE_PATH:-}" ]; then
  default_cache="${HOME:-/tmp}/Library/Developer/Xcode/DerivedData/ModuleCache.noindex"
  if [ ! -w "$default_cache" ] 2>/dev/null; then
    CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/supamec-clang-module-cache"
    mkdir -p "$CLANG_MODULE_CACHE_PATH"
    export CLANG_MODULE_CACHE_PATH
  fi
fi
if [ -z "${SWIFTPM_MODULECACHE_OVERRIDE:-}" ] && [ -n "${CLANG_MODULE_CACHE_PATH:-}" ]; then
  export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
fi

has_disable_sandbox=0
for arg in "$@"; do
  if [ "$arg" = "--disable-sandbox" ]; then
    has_disable_sandbox=1
    break
  fi
done
sandbox_flag=""
if [ -n "${SWIFT_SANDBOX_FLAGS:-}" ]; then
  sandbox_flag="$SWIFT_SANDBOX_FLAGS"
elif [ "$has_disable_sandbox" -eq 0 ]; then
  if ! sandbox-exec -p '(version 1)(allow default)' /usr/bin/true >/dev/null 2>&1; then
    sandbox_flag="--disable-sandbox"
  fi
fi

. ./scripts/select-sdk.sh

developer_dir=$(xcode-select -p)
frameworks="$developer_dir/Library/Developer/Frameworks"
if [ -d "$frameworks/Testing.framework" ]; then
  # The standalone Command Line Tools ship Swift Testing outside the SDK search path.
  exec swift test ${sandbox_flag:+"$sandbox_flag"} --disable-xctest -Xswiftc -F -Xswiftc "$frameworks" \
    -Xswiftc -plugin-path -Xswiftc "$developer_dir/usr/lib/swift/host/plugins/testing" \
    -Xlinker -F -Xlinker "$frameworks" -Xlinker -rpath -Xlinker "$frameworks" "$@"
fi
exec swift test ${sandbox_flag:+"$sandbox_flag"} "$@"
