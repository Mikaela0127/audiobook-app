#!/usr/bin/env bash
# Build the app for the iOS Simulator (no certificate, no Apple account, nothing uploaded).
#
# Needs Xcode and CocoaPods. Everything heavy (node_modules, ios/, Pods, DerivedData) goes
# to IOS_BUILD_DIR, a folder of its own beside the Android ones: set it in the environment
# or in the gitignored scripts/local.env, under the same rules as APP_BUILD_DIR (sync.sh).
#
# Usage: src/app/scripts/build-ios.sh [Release|Debug]
#   Release (the default) carries its JavaScript; Debug loads it from Metro
#   (npx expo start in the build folder).
# Output: <build folder>/DerivedData/Build/Products/<configuration>-iphonesimulator/Audiobooks.app
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CONFIGURATION="${1:-Release}"
case "$CONFIGURATION" in
  Release|Debug) ;;
  *) echo "Usage: build-ios.sh [Release|Debug]" >&2; exit 1 ;;
esac
if [ -f "$HERE/local.env" ]; then
  # shellcheck disable=SC1091
  . "$HERE/local.env"
fi
android="${APP_BUILD_DIR:-$HOME/.cache/audiobook-app/app-build}"
ios="${IOS_BUILD_DIR:-$HOME/.cache/audiobook-app/app-build-ios}"
case "${ios%/}" in
  "${android%/}"|"${android%/}-drive")
    echo "IOS_BUILD_DIR must not be an Android build folder: $ios" >&2; exit 1 ;;
esac
export APP_BUILD_DIR="$ios"
# Read by Metro when it bundles the JavaScript (EXPO_PUBLIC_* only; never a secret).
export EXPO_PUBLIC_DEFAULT_SERVER="${EXPO_PUBLIC_DEFAULT_SERVER:-}"
# CocoaPods refuses to run without a UTF-8 locale.
export LANG="${LANG:-en_US.UTF-8}"
export LC_ALL="${LC_ALL:-$LANG}"

"$HERE/sync.sh"
cd "$APP_BUILD_DIR"
# CocoaPods' downloads, kept beside the build instead of in ~/Library/Caches.
export CP_CACHE_DIR="$PWD/pods-cache"

if [ ! -d node_modules ]; then
  echo "node_modules is missing. Run npm ci in $PWD first, then this again." >&2
  exit 1
fi

# Always re-apply config plugins (cheap), so app.json changes reach ios/. --no-clean keeps
# the generated project and its Pods (see build-apk.sh).
npx expo prebuild --platform ios --no-install --no-clean

(cd ios && pod install)

# "-" is an ad-hoc signature, made without any certificate: an app without one cannot use the
# simulator's Keychain, where expo-secure-store keeps the pairing.
xcodebuild \
  -workspace ios/Audiobooks.xcworkspace \
  -scheme Audiobooks \
  -configuration "$CONFIGURATION" \
  -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "$PWD/DerivedData" \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGN_IDENTITY=- \
  -quiet \
  build

APP="$PWD/DerivedData/Build/Products/$CONFIGURATION-iphonesimulator/Audiobooks.app"
if [ ! -d "$APP" ]; then
  echo "No app at $APP" >&2
  exit 1
fi
# The jump to a place in a chapter is exact only with this option (plugins/withPreciseSeeking.js).
# A prebuilt expo-audio would leave the plugin's change out without a word: checked in the app itself.
if ! nm -u "$APP/Audiobooks" | grep AVURLAssetPreferPreciseDurationAndTimingKey > /dev/null; then
  echo "The app was built without exact seeking (plugins/withPreciseSeeking.js)." >&2
  exit 1
fi
echo "Built $APP"
