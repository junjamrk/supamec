#!/bin/bash
# Self-contained monorepo builder for SupaMec.app (SwiftUI/AppKit with a sandboxed package surface).
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PKG_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
REPO_ROOT=$(cd "$PKG_DIR/../.." && pwd)

CONFIG="debug"
OUT_DIR="$REPO_ROOT/dist"
GALLERY=0
BUNDLE_CORE=0
NOTARIZE=0
SWIFT_SANDBOX_FLAGS=()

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
    --gallery)
      GALLERY=1
      shift
      ;;
    --bundle-core)
      BUNDLE_CORE=1
      shift
      ;;
    --notarize)
      BUNDLE_CORE=1
      NOTARIZE=1
      shift
      ;;
    --disable-sandbox)
      SWIFT_SANDBOX_FLAGS=(--disable-sandbox)
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || { echo "Missing value for --out" >&2; exit 64; }
      OUT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: build-app.sh [--debug|--release] [--out <dir>] [--gallery] [--bundle-core] [--notarize]

Builds the signed native macOS app bundle (`SupaMec.app`) directly from the
in-repo SwiftPM package `clients/supamec-mac` (`SupaMecMac`, `SupaMecClient`,
`supamec-computer-use` and `supamec-provider-keychain`).
Default output directory: <repo>/dist

  --bundle-core  Ship Node and Core inside the app; it starts Core itself when
                 launched without --core / MEC_CORE_URL. MEC_NODE_BINARY picks
                 the Node binary (official nodejs.org build, 24+).
  --notarize     Implies --bundle-core. Signs with hardened runtime using
                 MEC_CODESIGN_IDENTITY (Developer ID Application), submits with
                 notarytool using keychain profile MEC_NOTARY_PROFILE, staples.
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 64
      ;;
  esac
done

if [[ ${#SWIFT_SANDBOX_FLAGS[@]} -eq 0 ]]; then
  if ! sandbox-exec -p '(version 1)(allow default)' /usr/bin/true >/dev/null 2>&1; then
    SWIFT_SANDBOX_FLAGS=(--disable-sandbox)
  fi
fi

mkdir -p "$OUT_DIR"
OUT_DIR=$(cd "$OUT_DIR" && pwd)
APP_PATH="$OUT_DIR/SupaMec.app"
BUNDLE="$APP_PATH/Contents"

if [[ -z "${CLANG_MODULE_CACHE_PATH:-}" ]]; then
  DEFAULT_CACHE="${HOME:-/tmp}/Library/Developer/Xcode/DerivedData/ModuleCache.noindex"
  if [[ ! -w "$DEFAULT_CACHE" ]] 2>/dev/null; then
    CLANG_MODULE_CACHE_PATH="${TMPDIR:-/tmp}/supamec-clang-module-cache"
    mkdir -p "$CLANG_MODULE_CACHE_PATH"
    export CLANG_MODULE_CACHE_PATH
  fi
fi
if [[ -z "${SWIFTPM_MODULECACHE_OVERRIDE:-}" && -n "${CLANG_MODULE_CACHE_PATH:-}" ]]; then
  export SWIFTPM_MODULECACHE_OVERRIDE="$CLANG_MODULE_CACHE_PATH"
fi

. "$SCRIPT_DIR/select-sdk.sh"

rm -rf "$APP_PATH"
mkdir -p "$BUNDLE/MacOS" "$BUNDLE/Resources"

cd "$PKG_DIR"
if [[ "$GALLERY" -eq 1 ]]; then
  swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --product SupaMecClient
  BIN_PATH=$(swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --show-bin-path)
  STAGE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/supamec-gallery-XXXXXX")
  trap 'rm -rf "$STAGE_DIR"' EXIT
  cp "$PKG_DIR"/Sources/SupaMecApp/*.swift "$STAGE_DIR/"
  rm -f "$STAGE_DIR/SupaMecApp.swift"
  cp "$PKG_DIR"/host/HostGallery*.swift "$STAGE_DIR/"
  SWIFT_OPT_FLAGS=()
  if [[ "$CONFIG" == "release" ]]; then
    SWIFT_OPT_FLAGS=(-O)
  fi
  xcrun swiftc -swift-version 5 -parse-as-library ${SWIFT_OPT_FLAGS[@]+"${SWIFT_OPT_FLAGS[@]}"} \
    -target "$(uname -m)-apple-macosx13.0" \
    -module-cache-path "$BIN_PATH/ModuleCache" \
    -I "$BIN_PATH" -I "$BIN_PATH/Modules" \
    "$STAGE_DIR"/*.swift \
    "$BIN_PATH/libSupaMecClient.a" \
    -o "$BUNDLE/MacOS/SupaMecMac"
else
  swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --product SupaMecMac
  BIN_PATH=$(swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --show-bin-path)
  cp "$BIN_PATH/SupaMecMac" "$BUNDLE/MacOS/SupaMecMac"
fi

swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --product supamec-computer-use
cp "$BIN_PATH/supamec-computer-use" "$BUNDLE/MacOS/supamec-computer-use"
swift build ${SWIFT_SANDBOX_FLAGS[@]+"${SWIFT_SANDBOX_FLAGS[@]}"} -c "$CONFIG" --product supamec-provider-keychain
cp "$BIN_PATH/supamec-provider-keychain" "$BUNDLE/MacOS/supamec-provider-keychain"
cp "$REPO_ROOT/third_party/orca/LICENSE" "$BUNDLE/Resources/supamec-computer-use-LICENSE.txt"

# Copy bundled native assets + sprites + SwiftPM resource bundle (if present).
cp -R "$PKG_DIR/Resources/." "$BUNDLE/Resources/"
if [[ -d "$PKG_DIR/Sources/SupaMecClient/Resources/sprites" ]]; then
  mkdir -p "$BUNDLE/Resources/sprites"
  cp -R "$PKG_DIR/Sources/SupaMecClient/Resources/sprites/." "$BUNDLE/Resources/sprites/"
fi
if [[ -d "$BIN_PATH/SupaMecMac_SupaMecClient.bundle" ]]; then
  cp -R "$BIN_PATH/SupaMecMac_SupaMecClient.bundle" "$BUNDLE/Resources/"
fi

BUNDLE_ID="com.supamec.mac"
if [[ "$GALLERY" -eq 1 ]]; then
  BUNDLE_ID="com.supamec.mac.gallery"
fi

cat > "$BUNDLE/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>SupaMecMac</string>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>SupaMec</string>
<key>CFBundleShortVersionString</key><string>0.4.0</string>
<key>CFBundleVersion</key><string>2</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>AppIcon.icns</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
<key>NSMicrophoneUsageDescription</key><string>SupaMec 仅在您主动开启语音听写或双轨听会时使用本机麦克风，用于端侧实时转写与待办承诺提取。</string>
<key>NSSpeechRecognitionUsageDescription</key><string>SupaMec 使用 macOS 原生端侧语音识别引擎进行实时流式听会与语音输入转写。</string>
<key>NSAppleEventsUsageDescription</key><string>SupaMec 读取前台应用与会议状态，用于判断何时适合提醒您。</string>
<key>NSAudioCaptureUsageDescription</key><string>SupaMec 仅在您主动开启双轨听会时捕获会议系统音频轨，用于区分远端参会人与本人发言。</string>
</dict></plist>
PLIST

for tcc_key in NSMicrophoneUsageDescription NSSpeechRecognitionUsageDescription NSAudioCaptureUsageDescription; do
  if ! /usr/libexec/PlistBuddy -c "Print :${tcc_key}" "$BUNDLE/Info.plist" >/dev/null 2>&1; then
    echo "ERROR: missing required macOS TCC key ${tcc_key} in $BUNDLE/Info.plist" >&2
    exit 1
  fi
done

if [[ "$BUNDLE_CORE" -eq 1 ]]; then
  "$SCRIPT_DIR/bundle-core.sh" "$BUNDLE/Resources/core-runtime" >/dev/null
fi

SIGN_IDENTITY="${MEC_CODESIGN_IDENTITY:--}"
if [[ "$NOTARIZE" -eq 1 && "$SIGN_IDENTITY" == "-" ]]; then
  echo "ERROR: --notarize needs MEC_CODESIGN_IDENTITY set to a Developer ID Application identity" >&2
  exit 64
fi
SIGN_FLAGS=(--force --sign "$SIGN_IDENTITY")
if [[ "$SIGN_IDENTITY" != "-" ]]; then
  SIGN_FLAGS+=(--options runtime --timestamp)
fi
# Sign bundled executables before sealing the app.
codesign "${SIGN_FLAGS[@]}" --identifier "$BUNDLE_ID.computer-use" "$BUNDLE/MacOS/supamec-computer-use"
codesign "${SIGN_FLAGS[@]}" --identifier "$BUNDLE_ID.provider-keychain" "$BUNDLE/MacOS/supamec-provider-keychain"
if [[ -d "$BUNDLE/Resources/core-runtime" ]]; then
  while IFS= read -r -d '' native; do
    codesign "${SIGN_FLAGS[@]}" "$native"
  done < <(find "$BUNDLE/Resources/core-runtime/app/node_modules" -type f \( -name '*.node' -o -name '*.dylib' \) -print0)
  codesign "${SIGN_FLAGS[@]}" --entitlements "$SCRIPT_DIR/node.entitlements" "$BUNDLE/Resources/core-runtime/bin/node"
fi
codesign "${SIGN_FLAGS[@]}" --entitlements "$SCRIPT_DIR/app.entitlements" --identifier "$BUNDLE_ID" "$APP_PATH"
codesign --verify --deep --strict "$APP_PATH"

# Only third-party package surfaces may use WebKit. The rest of the shell is native.
if grep -Ern --include='*.swift' 'import[[:space:]]+WebKit' Sources | grep -v '^Sources/SupaMecClient/NativeSandbox.swift:'; then
  echo "ERROR: WebKit must be confined to NativeSandbox.swift" >&2
  exit 1
fi
if ! otool -L "$BUNDLE/MacOS/SupaMecMac" | grep -i 'WebKit.framework/' >/dev/null; then
  echo "ERROR: missing package surface support in $BUNDLE/MacOS/SupaMecMac" >&2
  exit 1
fi

if [[ "$NOTARIZE" -eq 1 ]]; then
  : "${MEC_NOTARY_PROFILE:?Set MEC_NOTARY_PROFILE to a profile saved with: xcrun notarytool store-credentials}"
  ZIP_PATH="$OUT_DIR/SupaMec-notarize.zip"
  rm -f "$ZIP_PATH"
  ditto -c -k --keepParent "$APP_PATH" "$ZIP_PATH"
  xcrun notarytool submit "$ZIP_PATH" --keychain-profile "$MEC_NOTARY_PROFILE" --wait
  xcrun stapler staple "$APP_PATH"
  spctl --assess --type execute --verbose=2 "$APP_PATH"
  rm -f "$ZIP_PATH"
fi

echo "$APP_PATH"
