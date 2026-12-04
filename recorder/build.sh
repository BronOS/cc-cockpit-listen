#!/bin/bash
# Builds the recorder and wraps it in "Listen Recorder.app" (a background app, no Dock icon), so macOS
# asks for microphone and "System Audio Recording" access for this app, not for the cockpit. Then zips
# it for the GitHub release the plugin installs from (lib/pins.js pins the zip's size and SHA-256).
#
#   recorder/build.sh            -> recorder/dist/listen-recorder-<version>-arm64.zip
#
# Needs the Command Line Tools (Swift 6) on Apple silicon. The person's Mac never builds: it downloads
# the zip (docs/design.md, D1).
set -euo pipefail
cd "$(dirname "$0")"

VERSION=$(sed -n 's/^let recorderVersion = "\(.*\)"$/\1/p' Sources/listen-recorder/Main.swift)
[ -n "$VERSION" ] || { echo "recorderVersion not found in Main.swift" >&2; exit 1; }
[ "$(uname -m)" = arm64 ] || { echo "build on Apple silicon" >&2; exit 1; }

# This Mac's Command Line Tools have a stray usr/include/c++/v1 (11 files) that hides the SDK's
# libc++ headers ('cmath' file not found in FluidAudio's C++ target); point clang at the SDK's copy.
# Harmless where the headers are fine.
SDK=$(xcrun --show-sdk-path)
swift build -c release -Xcxx -isystem -Xcxx "$SDK/usr/include/c++/v1"

APP="build/Listen Recorder.app"
rm -rf build dist
mkdir -p "$APP/Contents/MacOS" dist
cp .build/release/listen-recorder "$APP/Contents/MacOS/listen-recorder"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.bronos.listen-recorder</string>
  <key>CFBundleName</key><string>Listen Recorder</string>
  <key>CFBundleDisplayName</key><string>Listen Recorder</string>
  <key>CFBundleExecutable</key><string>listen-recorder</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>14.4</string>
  <key>LSUIElement</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Listen records your side of a meeting when you press Record in cc-cockpit.</string>
  <key>NSAudioCaptureUsageDescription</key><string>Listen records the other people in a meeting when you press Record in cc-cockpit.</string>
</dict>
</plist>
PLIST
# Ad-hoc signature: macOS ties the permissions to this exact build, so a new recorder version asks
# again (a plugin release that keeps the pin does not).
codesign --force --sign - "$APP"
codesign --verify --strict "$APP"

ZIP="dist/listen-recorder-$VERSION-arm64.zip"
# ditto keeps the bundle's signature and attributes; --norsrc keeps resource forks out of the zip.
ditto -c -k --norsrc --keepParent "$APP" "$ZIP"
echo "built $ZIP"
echo "size:   $(stat -f %z "$ZIP")"
echo "sha256: $(shasum -a 256 "$ZIP" | cut -d' ' -f1)"
