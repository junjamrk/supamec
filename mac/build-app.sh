#!/usr/bin/env bash
set -euo pipefail

# Packages the SpyMac Swift executable into a proper macOS .app bundle with
# CFBundleIdentifier=com.aiu-spy.mac and LSUIElement=true so UNUserNotificationCenter
# desktop notifications work cleanly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="release"
OUT_DIR="${SCRIPT_DIR}/dist"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --debug)
      CONFIG="debug"
      shift
      ;;
    --release)
      CONFIG="release"
      shift
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    *)
      echo "Usage: $0 [--debug|--release] [--out-dir <dir>]" >&2
      exit 2
      ;;
  esac
done

echo "[build-app] Building SpyMac (${CONFIG})..."
swift build -c "${CONFIG}" --package-path "${SCRIPT_DIR}"
BIN_DIR="$(swift build -c "${CONFIG}" --show-bin-path --package-path "${SCRIPT_DIR}")"
BIN_PATH="${BIN_DIR}/SpyMac"

if [[ ! -x "${BIN_PATH}" ]]; then
  echo "[build-app] ERROR: Compiled binary not found at ${BIN_PATH}" >&2
  exit 1
fi

APP_DIR="${OUT_DIR}/SpyMac.app"
CONTENTS_DIR="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

rm -rf "${APP_DIR}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"
cp "${BIN_PATH}" "${MACOS_DIR}/SpyMac"
chmod +x "${MACOS_DIR}/SpyMac"

cat > "${CONTENTS_DIR}/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>zh_CN</string>
    <key>CFBundleExecutable</key>
    <string>SpyMac</string>
    <key>CFBundleIdentifier</key>
    <string>com.aiu-spy.mac</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>SpyMac</string>
    <key>CFBundleDisplayName</key>
    <string>AIU-SPY</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>0.1.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSAppleEventsUsageDescription</key>
    <string>AIU-SPY uses Terminal automation to resume Codex threads on demand.</string>
    <key>NSMicrophoneUsageDescription</key>
    <string>AIU-SPY detects microphone activity to avoid interrupting you during meetings.</string>
</dict>
</plist>
PLIST

if command -v codesign >/dev/null 2>&1; then
  echo "[build-app] Ad-hoc signing ${APP_DIR}..."
  codesign --force --deep --sign - "${APP_DIR}" >/dev/null 2>&1 || true
fi

echo "[build-app] Packaged ${APP_DIR}"
echo "[build-app] Launch with: open \"${APP_DIR}\""
