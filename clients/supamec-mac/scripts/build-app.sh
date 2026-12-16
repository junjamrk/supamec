#!/bin/bash
# Self-contained monorepo builder for SupaMec.app (pure SwiftUI/AppKit, zero WebKit, no external upstream path).
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PKG_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
REPO_ROOT=$(cd "$PKG_DIR/../.." && pwd)

CONFIG="debug"
OUT_DIR="$REPO_ROOT/dist"
GALLERY=0
SWIFT_EXTRA_FLAGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      CONFIG="release"
      shift
      ;;
    --debug)
      CONFIG="debug"
      shift
      ;;
    --disable-sandbox)
      SWIFT_EXTRA_FLAGS+=(--disable-sandbox)
      shift
      ;;
    --gallery)
      GALLERY=1
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "Missing value for --out" >&2; exit 64; }
      OUT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: build-app.sh [--debug|--release] [--out <dir>] [--gallery]

Builds the signed native macOS app bundle (`SupaMec.app`) directly from the
in-repo SwiftPM package `clients/supamec-mac` (`SupaMecCore` + `SupaMecClient`).
Default output directory: <repo>/dist
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 64
      ;;
  esac
done

mkdir -p "$OUT_DIR"
OUT_DIR=$(cd "$OUT_DIR" && pwd)
APP_PATH="$OUT_DIR/SupaMec.app"
BUNDLE="$APP_PATH/Contents"

rm -rf "$APP_PATH"
mkdir -p "$BUNDLE/MacOS" "$BUNDLE/Resources"

cd "$PKG_DIR"
if [[ "$GALLERY" -eq 1 ]]; then
  swift build -c "$CONFIG" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --product SupaMecClient
  BIN_PATH=$(swift build -c "$CONFIG" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --show-bin-path)
  STAGE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/supamec-gallery-XXXXXX")
  trap 'rm -rf "$STAGE_DIR"' EXIT
  cp "$PKG_DIR"/Sources/SupaMecCore/*.swift "$STAGE_DIR/"
  rm -f "$STAGE_DIR/Application.swift"
  cp "$PKG_DIR/host/HostGallery.swift" "$STAGE_DIR/"
  SWIFT_OPT_FLAGS=()
  if [[ "$CONFIG" == "release" ]]; then
    SWIFT_OPT_FLAGS=(-O)
  fi
  xcrun swiftc -swift-version 5 -parse-as-library "${SWIFT_OPT_FLAGS[@]}" \
    -target "$(uname -m)-apple-macosx13.0" \
    -module-cache-path "$BIN_PATH/ModuleCache" \
    -I "$BIN_PATH/Modules" \
    "$STAGE_DIR"/*.swift \
    "$BIN_PATH/libSupaMecClient.a" \
    -o "$BUNDLE/MacOS/SupaMecCore"
else
  swift build -c "$CONFIG" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --product SupaMecCore
  BIN_PATH=$(swift build -c "$CONFIG" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --show-bin-path)
  cp "$BIN_PATH/SupaMecCore" "$BUNDLE/MacOS/SupaMecCore"
fi

# Copy bundled native assets + sprites + SwiftPM resource bundle (if present).
cp -R "$PKG_DIR/Resources/." "$BUNDLE/Resources/"
if [[ -d "$PKG_DIR/Sources/SupaMecClient/Resources/sprites" ]]; then
  mkdir -p "$BUNDLE/Resources/sprites"
  cp -R "$PKG_DIR/Sources/SupaMecClient/Resources/sprites/." "$BUNDLE/Resources/sprites/"
fi
if [[ -d "$BIN_PATH/SupaMecMac_SupaMecClient.bundle" ]]; then
  cp -R "$BIN_PATH/SupaMecMac_SupaMecClient.bundle" "$BUNDLE/Resources/"
fi

BUNDLE_ID="local.supamec.core.native"
if [[ "$GALLERY" -eq 1 ]]; then
  BUNDLE_ID="local.supamec.core.gallery"
fi

cat > "$BUNDLE/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>SupaMecCore</string>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>SupaMec</string>
<key>CFBundleShortVersionString</key><string>0.4.0</string>
<key>CFBundleVersion</key><string>2</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>AppIcon.icns</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST

codesign --force --sign - "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

if otool -L "$BUNDLE/MacOS/SupaMecCore" | grep -qi webkit; then
  echo "ERROR: unexpected WebKit linkage in $BUNDLE/MacOS/SupaMecCore" >&2
  exit 1
fi

echo "$APP_PATH"
