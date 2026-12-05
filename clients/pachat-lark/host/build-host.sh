#!/bin/bash
# Build a separate, Core-backed native shell from the caller's Pachat 0.4.0 source.
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo 'Usage: build-host.sh PACHAT_0_4_0_ROOT NEW_BUILD_DIRECTORY [--gallery|--upstream-gallery]' >&2
  exit 64
fi
upstream=$(cd "$1" && pwd)
dest=$2
gallery=${3:-}
[[ -z "$gallery" || "$gallery" == --gallery || "$gallery" == --upstream-gallery ]]
here=$(cd "$(dirname "$0")" && pwd)
test "$(plutil -extract version raw -o - "$upstream/package.json")" = 0.4.0
(cd "$upstream/native/Sources" && shasum -a 256 -c "$here/upstream.sha256")
mkdir "$dest"
dest=$(cd "$dest" && pwd)
sources="$dest/native/Sources"
mkdir -p "$sources"
cp "$upstream"/native/Sources/*.swift "$sources/"
if [[ "$gallery" == --upstream-gallery ]]; then
  mv "$sources/Application.swift" "$dest/Application.swift"
  cp "$here/OriginalChatGallery.swift" "$sources/"
  swift_options=(-module-cache-path "$dest/modules")
  libraries=()
else
  (cd "$sources" && patch -p1 --fuzz=0 < "$here/Pachat-0.4.0.patch")
  cp "$here/CoreHostWorkspace.swift" "$sources/"
  cp "$here/AccountChatWorkspace.swift" "$sources/"
  cd "$here/.."
  swift build --product PachatClient
  compiled=$(swift build --show-bin-path)
  swift_options=(-module-cache-path "$compiled/ModuleCache" -I "$compiled/Modules")
  libraries=("$compiled/libPachatClient.a")
fi
bundle="$dest/Pachat Core.app/Contents"
mkdir -p "$bundle/MacOS" "$bundle/Resources"
cp -R "$upstream/native/Resources/." "$bundle/Resources/"
if [[ -d "$here/../Sources/PachatClient/Resources/sprites" ]]; then
  mkdir -p "$bundle/Resources/sprites"
  cp -R "$here/../Sources/PachatClient/Resources/sprites/." "$bundle/Resources/sprites/"
fi
if [[ "$gallery" == --gallery ]]; then
  mv "$sources/Application.swift" "$dest/Application.swift"
  cp "$here/HostGallery.swift" "$sources/"
fi
xcrun swiftc -swift-version 5 -parse-as-library -target "$(uname -m)-apple-macosx13.0" \
  "${swift_options[@]}" "$sources"/*.swift ${libraries[@]+"${libraries[@]}"} -o "$bundle/MacOS/PachatCore"
cat > "$bundle/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>PachatCore</string>
<key>CFBundleIdentifier</key><string>local.pachat.core.native</string>
<key>CFBundleName</key><string>Pachat Core</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>AppIcon.icns</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST
if [[ -n "$gallery" ]]; then
  plutil -replace CFBundleIdentifier -string local.pachat.core.gallery "$bundle/Info.plist"
fi
codesign --force --sign - "$dest/Pachat Core.app"
echo "$dest/Pachat Core.app"
