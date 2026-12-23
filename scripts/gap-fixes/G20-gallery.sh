#!/bin/bash
# 用原客户端和原回执检查，只在临时测试驱动里把鼠标点到输入框内。
set -euo pipefail
: "${1:?请指定一个新目录}"
mkdir "$1"
out=$(cd "$1" && pwd)
cd clients/supamec-mac
bash scripts/build-app.sh --debug --gallery --out "$out"
source scripts/select-sdk.sh
bin=$(cd .build/debug && pwd -P)
stage=$(mktemp -d "${TMPDIR:-/tmp}/g20-gallery.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
for file in Sources/SupaMecApp/*.swift host/HostGallery*.swift; do
  if [ "$(basename "$file")" != SupaMecApp.swift ]; then cp "$file" "$stage/"; fi
done
python3 - "$stage/HostGalleryScenarios.swift" <<'PY'
from pathlib import Path
import sys

driver = Path(sys.argv[1])
source = driver.read_text()
old = '    click(482, 781)'
assert source.index(old, source.index('  func receiptRun(')) < source.index('  func accountChatRun(')
# 1280 × 820，实测输入框从底部 41 至 58，点击中心处。
offset = source.index(old, source.index('  func receiptRun('))
driver.write_text(source[:offset] + source[offset:].replace(old, '    click(482, 770)', 1))
PY
app="$out/SupaMec.app"
xcrun swiftc -swift-version 5 -parse-as-library -target "$(uname -m)-apple-macosx13.0" \
  -module-cache-path "$bin/ModuleCache" -I "$bin" -I "$bin/Modules" \
  "$stage"/*.swift "$bin/libSupaMecClient.a" -o "$app/Contents/MacOS/SupaMecMac"
codesign --force --sign - --entitlements scripts/app.entitlements --identifier com.supamec.mac.gallery "$app"
codesign --verify --deep --strict "$app"
