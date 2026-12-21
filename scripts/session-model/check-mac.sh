#!/usr/bin/env bash
# Build the product and exercise one isolated AppKit scenario against a disposable Core.
set -euo pipefail

cd "$(dirname "$0")/../.."
scenario=${1:-surface}
language=${2:-zh}
if [[ ! "$scenario" =~ ^[a-z-]+$ || ! "$language" =~ ^(zh|en)$ ]]; then
  echo "Usage: bash scripts/session-model/check-mac.sh [scenario] [zh|en]" >&2
  exit 2
fi
root=$PWD
mac="$root/clients/supamec-mac"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/session-mac.XXXXXXXX")

cd "$mac"
source scripts/select-sdk.sh
sdk=${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path)}
swift build -c debug --sdk "$sdk"
bin=$(swift build -c debug --sdk "$sdk" --show-bin-path)
sources=()
driver=scripts/session-model/verify-native.mjs
if [[ "$scenario" == connect-* ]]; then
  driver=scripts/connect-reading/check-native.mjs
  sources+=(-D CONNECT_READING)
  for f in "$root"/scripts/connect-reading/Native*.swift; do sources+=("$f"); done
fi
for f in Sources/SupaMecApp/*.swift; do
  [[ "$f" == */SupaMecApp.swift ]] || sources+=("$f")
done
xcrun swiftc -swift-version 5 -sdk "$sdk" -parse-as-library -target "$(uname -m)-apple-macosx13.0" \
  -I "$bin" -I "$bin/Modules" "$root/scripts/session-model/NativeSessionCheck.swift" \
  "${sources[@]}" "$bin/libSupaMecClient.a" -o "$scratch/check"
# A bare executable reads its resources beside itself: link the app's pictures (avatars, wordmark) there.
ln -s "$mac/Resources/assets" "$scratch/assets"

cd "$root"
echo "Screenshots: $scratch/output"
result=0
node "$driver" "$scratch/check" "$scratch/output" "$scenario" "$language" || result=$?
npm run typecheck
exit "$result"
