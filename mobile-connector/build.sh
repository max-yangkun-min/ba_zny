#!/usr/bin/env bash
# Builds the Android APK: Go mobile AAR first, then the Gradle app.
#
# The Go side is not vendored into Gradle - gomobile compiles it into a real
# .so per ABI, so the AAR must be regenerated whenever mobile/mobile.go changes.
set -euo pipefail

cd "$(dirname "$0")"

# Channel selects the pre-filled relay address and secret baked into the APK.
# Usage: ./build.sh [channel]
CHANNEL="${1:-internal}"

export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}"
export PATH="$JAVA_HOME/bin:$(go env GOPATH)/bin:$PATH"

echo "==> gomobile bind"
mkdir -p app/libs
gomobile bind -target=android/arm64 -androidapi 26 -o app/libs/tunnel.aar ./mobile

echo "==> gradle assembleDebug"
# No wrapper jar is checked in; use the cached distribution directly.
GRADLE_BIN="${GRADLE_BIN:-$(find "$HOME/.gradle/wrapper/dists" -path '*gradle-8.11.1/bin/gradle' -type f | head -1)}"
if [[ -z "$GRADLE_BIN" ]]; then
  echo "gradle 8.11.1 not found; set GRADLE_BIN to a gradle executable" >&2
  exit 1
fi
"$GRADLE_BIN" assembleDebug --console=plain "-Pchannel=$CHANNEL"

echo
echo "channel: $CHANNEL"
echo "APK: app/build/outputs/apk/debug/app-debug.apk"
