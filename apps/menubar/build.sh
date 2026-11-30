#!/bin/sh
# Builds build/PAI.app (menu bar only, no Dock icon).
set -e
cd "$(dirname "$0")"
VERSION=$(node -p "require('../../package.json').version")
# Keep SwiftPM's scratch/build dir outside the source tree: a synced checkout
# (file-sync client watching it) stalls swift-build on .build/ file churn.
SCRATCH=${PAI_SWIFT_SCRATCH:-$HOME/.cache/pai/swift/menubar}
mkdir -p "$SCRATCH"
# SwiftPM compiles Package.swift inside its own sandbox-exec jail; under a CI
# worker's Seatbelt sandbox that nested jail is denied outright, so opt out of
# the manifest sandbox here (builds already run through the machine-wide queue).
SWIFT_BUILD_ARGS="-c release --scratch-path $SCRATCH"
if swift build --disable-sandbox -c release --scratch-path "$SCRATCH" >/dev/null 2>&1; then
  SWIFT_BUILD_ARGS="$SWIFT_BUILD_ARGS --disable-sandbox"
fi
swift build $SWIFT_BUILD_ARGS
BIN=$(swift build $SWIFT_BUILD_ARGS --show-bin-path)/PAIMenuBar
APP=build/PAI.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/PAIMenuBar"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>PAI</string>
<key>CFBundleIdentifier</key><string>org.mnsoft.pai.menubar</string>
<key>CFBundleExecutable</key><string>PAIMenuBar</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<!-- LSUIElement keeps the Dock icon hidden; the main window (Open PAI window in the popover) flips the activation policy to regular while open and back on close. -->
<key>LSUIElement</key><true/>
<key>NSMicrophoneUsageDescription</key><string>PAI records your voice for hotkey dictation and sends it to your local whisper-server.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>
</dict></plist>
PLIST
if [ -n "$PAI_SIGN_IDENTITY" ]; then
  codesign --force --deep --options runtime --timestamp --entitlements PAI.entitlements -s "$PAI_SIGN_IDENTITY" "$APP"
  echo "signed with Developer ID identity from PAI_SIGN_IDENTITY"
else
  codesign --force --deep -s - "$APP"
  echo "PAI_SIGN_IDENTITY not set: ad-hoc signed (not notarizable)"
fi
echo "built $APP ($VERSION)"
