#!/usr/bin/env bash
set -euo pipefail

# 编译 macOS 语音识别辅助程序 VoiceHelper.app（Universal Binary: arm64 + x86_64）
# 可通过环境变量 VOICE_HELPER_SIGN_IDENTITY 传入正式 Apple Developer ID，默认使用 ad-hoc 签名（-）。

HELPER_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$HELPER_DIR/VoiceHelper.swift"
APP_DIR="$HELPER_DIR/VoiceHelper.app"
PLIST="$APP_DIR/Contents/Info.plist"
OUT_BIN="$APP_DIR/Contents/MacOS/VoiceHelper"
SIGN_ID="${VOICE_HELPER_SIGN_IDENTITY:--}"
ENTITLEMENTS="$HELPER_DIR/VoiceHelper.entitlements"

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "Error: VoiceHelper can only be built on macOS." >&2
    exit 1
fi

TMP_DIR="$(mktemp -d /tmp/voice-helper-build.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT
MODULE_CACHE="$TMP_DIR/module-cache"
mkdir -p "$MODULE_CACHE" "$(dirname "$OUT_BIN")"

echo "Building arm64 slice..."
/usr/bin/swiftc -O -target arm64-apple-macos12.0 \
    -module-cache-path "$MODULE_CACHE" \
    -framework AppKit -framework Speech -framework AVFoundation \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$PLIST" \
    -o "$TMP_DIR/VoiceHelper-arm64" "$SRC"

echo "Building x86_64 slice..."
/usr/bin/swiftc -O -target x86_64-apple-macos12.0 \
    -module-cache-path "$MODULE_CACHE" \
    -framework AppKit -framework Speech -framework AVFoundation \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$PLIST" \
    -o "$TMP_DIR/VoiceHelper-x86_64" "$SRC"

echo "Creating universal binary..."
/usr/bin/lipo -create "$TMP_DIR/VoiceHelper-arm64" "$TMP_DIR/VoiceHelper-x86_64" -output "$OUT_BIN"
chmod 755 "$OUT_BIN"

echo "Signing $APP_DIR (identity: $SIGN_ID)..."
if [[ "$SIGN_ID" == "-" ]]; then
    # 本地开发用 ad-hoc 签名（无法使用 --timestamp）
    /usr/bin/codesign --force --sign "-" "$APP_DIR"
else
    # 正式发版：Hardened Runtime + 安全时间戳 + 音频输入 entitlement（公证必需）
    /usr/bin/codesign --force --options runtime --timestamp \
        --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$APP_DIR"
fi

echo "Done:"
file "$OUT_BIN"
codesign -dv "$APP_DIR" 2>&1 | head -n 6
