# Source this file before running `swift build` or `swift test`.
#
# macOS SDKs from 27 on expand SwiftUI's @State through a compiler plugin
# that ships only with full Xcode. With the standalone Command Line Tools,
# pick the newest installed SDK that can still type-check @State.
# An explicit SDKROOT always wins.

supamec_select_sdk() {
  [ -n "${SDKROOT:-}" ] && return 0
  probe_dir=$(mktemp -d)
  printf 'import SwiftUI\nstruct Probe: View { @State var n = 0; var body: some View { EmptyView() } }\n' \
    > "$probe_dir/probe.swift"
  if xcrun swiftc -typecheck "$probe_dir/probe.swift" >/dev/null 2>&1; then
    rm -rf "$probe_dir"
    return 0
  fi
  sdk_dir="$(xcode-select -p)/SDKs"
  for sdk in $(ls -d "$sdk_dir"/MacOSX[0-9]*.sdk 2>/dev/null | sort -r -V); do
    [ -L "$sdk" ] && continue
    if xcrun swiftc -sdk "$sdk" -typecheck "$probe_dir/probe.swift" >/dev/null 2>&1; then
      export SDKROOT="$sdk"
      echo "[supamec] Default SDK cannot expand SwiftUI macros; using $sdk" >&2
      rm -rf "$probe_dir"
      return 0
    fi
  done
  rm -rf "$probe_dir"
  echo "[supamec] No installed SDK can expand SwiftUI macros. Install Xcode or set SDKROOT." >&2
  return 1
}

supamec_select_sdk
