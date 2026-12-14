#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="StudioMonitor"
OUT_APP="${1:-$DIR/$APP_NAME.app}"

rm -rf "$OUT_APP"
mkdir -p "$OUT_APP/Contents/MacOS" "$OUT_APP/Contents/Resources"

cat > "$OUT_APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Studio Monitor</string>
  <key>CFBundleDisplayName</key>
  <string>Studio Monitor</string>
  <key>CFBundleIdentifier</key>
  <string>com.wil.studio-monitor-menubar</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleExecutable</key>
  <string>StudioMonitor</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

swiftc \
  -O \
  -parse-as-library \
  -target arm64-apple-macos14.0 \
  -framework AppKit \
  -framework SwiftUI \
  "$DIR/StudioMonitor.swift" \
  -o "$OUT_APP/Contents/MacOS/$APP_NAME"

codesign --force --deep --sign - "$OUT_APP" >/dev/null 2>&1 || true
echo "Built $OUT_APP ($(du -sh "$OUT_APP" | awk '{print $1}'))"
