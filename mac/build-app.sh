#!/usr/bin/env bash
set -euo pipefail

# Packages the SpyMac Swift executable into a proper macOS .app bundle with
# CFBundleIdentifier=com.supamec.mac and LSUIElement=true so UNUserNotificationCenter
# desktop notifications work cleanly.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG="release"
OUT_DIR="${SCRIPT_DIR}/dist"
SWIFT_EXTRA_FLAGS=()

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
    --disable-sandbox)
      SWIFT_EXTRA_FLAGS+=(--disable-sandbox)
      shift
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    *)
      echo "Usage: $0 [--debug|--release] [--disable-sandbox] [--out-dir <dir>]" >&2
      exit 2
      ;;
  esac
done

echo "[build-app] Building SpyMac (${CONFIG})..."
swift build -c "${CONFIG}" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --package-path "${SCRIPT_DIR}"
BIN_DIR="$(swift build -c "${CONFIG}" ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} --show-bin-path --package-path "${SCRIPT_DIR}")"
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
if [[ -f "${SCRIPT_DIR}/../clients/supamec-mac/Resources/AppIcon.icns" ]]; then
  cp "${SCRIPT_DIR}/../clients/supamec-mac/Resources/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
fi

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
    <string>com.supamec.mac</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>SupaMec</string>
    <key>CFBundleDisplayName</key>
    <string>SupaMec</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon.icns</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>5.0.0</string>
    <key>CFBundleVersion</key>
    <string>5</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.2</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key>
        <true/>
    </dict>
    <key>NSAppleEventsUsageDescription</key>
    <string>SupaMec uses Terminal automation to resume Codex threads on demand.</string>
    <key>NSMicrophoneUsageDescription</key>
    <string>SupaMec 捕获你的麦克风人声以生成实时会议字幕与飞书会议纪要。</string>
    <key>NSAudioCaptureUsageDescription</key>
    <string>SupaMec 使用 macOS 原生系统音频录制（Process Tap）抓取会议对方发言，用于会中提词与会后飞书官方会议纪要。</string>
</dict>
</plist>
PLIST

if command -v codesign >/dev/null 2>&1; then
  SIGN_ID="${SUPAMEC_CODESIGN_IDENTITY:-}"
  if [[ -z "${SIGN_ID}" ]] && command -v security >/dev/null 2>&1; then
    SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development|Developer ID Application/{print $2; exit}' || true)"
  fi
  if [[ -n "${SIGN_ID}" ]]; then
    echo "[build-app] Signing ${APP_DIR} with stable identity: ${SIGN_ID}..."
    codesign --force --deep --sign "${SIGN_ID}" "${APP_DIR}" >/dev/null 2>&1 || codesign --force --deep --sign - "${APP_DIR}" >/dev/null 2>&1 || true
  else
    echo "[build-app] Ad-hoc signing ${APP_DIR} (set SUPAMEC_CODESIGN_IDENTITY for persistent macOS TCC permissions)..."
    codesign --force --deep --sign - "${APP_DIR}" >/dev/null 2>&1 || true
  fi
fi

echo "[build-app] Packaged ${APP_DIR}"
echo "[build-app] Launch with: open \"${APP_DIR}\""
