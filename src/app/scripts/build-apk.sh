#!/usr/bin/env bash
# Build a sideloadable release APK locally (no EAS, nothing uploaded).
#
# Needs JDK 17 and an Android SDK. Machine-specific locations go in the gitignored
# scripts/local.env (copy scripts/local.env.example), for example an Android SDK kept on
# an external disk image that this script mounts when needed.
#
# Runs in the build folder outside iCloud (scripts/sync.sh copies the source there first).
# Usage: src/app/scripts/build-apk.sh [add-on]   (see sync.sh)
# Output: <build folder>/android/app/build/outputs/apk/release/app-release.apk
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$HERE/local.env" ]; then
  # shellcheck disable=SC1091
  . "$HERE/local.env"
fi

: "${ANDROID_HOME:?Set ANDROID_HOME (in the environment or scripts/local.env)}"
# Read by Metro when it bundles the JavaScript (EXPO_PUBLIC_* only; never a secret).
export EXPO_PUBLIC_DEFAULT_SERVER="${EXPO_PUBLIC_DEFAULT_SERVER:-}"

# The SDK may live on a disk image (DEVTOOLS_IMAGE) that is not mounted yet.
if [ ! -d "$ANDROID_HOME" ] && [ -n "${DEVTOOLS_IMAGE:-}" ]; then
  if [ ! -e "$DEVTOOLS_IMAGE" ]; then
    echo "Disk image not found at $DEVTOOLS_IMAGE. Is the disk plugged in?" >&2
    exit 1
  fi
  echo "Mounting $DEVTOOLS_IMAGE"
  hdiutil attach "$DEVTOOLS_IMAGE" -nobrowse -owners on >/dev/null
fi
if [ ! -d "$ANDROID_HOME" ]; then
  echo "ANDROID_HOME not found: $ANDROID_HOME" >&2
  exit 1
fi
export ANDROID_HOME

export JAVA_HOME="${JAVA_HOME_17:-${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}}"
if [ ! -x "$JAVA_HOME/bin/java" ]; then
  echo "JDK 17 not found at $JAVA_HOME. Set JAVA_HOME_17 (or JAVA_HOME)." >&2
  exit 1
fi
if ! "$JAVA_HOME/bin/java" -version 2>&1 | grep -q 'version "17'; then
  echo "$JAVA_HOME is not JDK 17 (the Android build needs 17). Set JAVA_HOME_17." >&2
  exit 1
fi
if [ -n "${GRADLE_USER_HOME:-}" ]; then
  export GRADLE_USER_HOME
fi

"$HERE/sync.sh" "$@"
cd "${APP_BUILD_DIR:-$HOME/.cache/audiobook-app/app-build}${1:+-$1}"

if [ ! -d node_modules ]; then
  echo "node_modules is missing. Run npm install in $PWD first." >&2
  exit 1
fi

# Always re-apply config plugins (cheap), so app.json changes reach android/. Since SDK
# 58 prebuild wipes and recreates android/ unless told --no-clean, which would also throw
# away the Gradle build output.
npx expo prebuild --platform android --no-install --no-clean

# Release key (optional): keystore path, alias and pinned certificate from
# scripts/local.env, password from the macOS Keychain. Gradle never sees the password: it
# signs with this machine's debug keystore (plugins/withSigning.js), and after the build
# apksigner re-signs the APK with the release key, reading the password on stdin through
# a pipe (not argv, not the environment, no file). The password is read now, before the
# long build, so a missing Keychain item fails fast; it sits in an unexported variable,
# which child processes do not inherit.
unset release_password # never inherit an exported one from the caller
release_store="" release_alias="" release_password=""
if [ -z "${RELEASE_KEYSTORE:-}" ]; then
  if [ -n "${RELEASE_KEY_ALIAS:-}" ] || [ -n "${RELEASE_KEYCHAIN_SERVICE:-}" ]; then
    echo "RELEASE_KEY_ALIAS or RELEASE_KEYCHAIN_SERVICE is set but RELEASE_KEYSTORE is not." >&2
    exit 1
  fi
else
  if [ ! -f "$RELEASE_KEYSTORE" ]; then
    echo "RELEASE_KEYSTORE not found: $RELEASE_KEYSTORE" >&2
    exit 1
  fi
  : "${RELEASE_CERT_SHA256:?Set RELEASE_CERT_SHA256 (the release certificate) in scripts/local.env}"
  release_store="$(CDPATH='' cd -- "$(dirname -- "$RELEASE_KEYSTORE")" >/dev/null && pwd)/$(basename -- "$RELEASE_KEYSTORE")"
  release_alias="${RELEASE_KEY_ALIAS:?Set RELEASE_KEY_ALIAS in scripts/local.env}"
  KEYCHAIN_SERVICE="${RELEASE_KEYCHAIN_SERVICE:-android-release-keystore}"
  { set +x; } 2>/dev/null # never trace the password
  if ! release_password=$(security find-generic-password -a "${USER:-$(id -un)}" -s "$KEYCHAIN_SERVICE" -w) ||
    [ -z "$release_password" ]; then
    echo "Could not read a password from the Keychain item '$KEYCHAIN_SERVICE'" >&2
    echo "(missing, empty, Keychain locked, or access denied). To add it:" >&2
    printf '  security add-generic-password -a "$USER" -s %q -w\n' "$KEYCHAIN_SERVICE" >&2
    exit 1
  fi
fi

# Use the last build-tools (in glob order) with an executable apksigner, for re-signing
# and for checking the result; any version reads and writes v1-v3 signatures.
APKSIGNER=""
for candidate in "$ANDROID_HOME"/build-tools/*/apksigner; do
  if [ -f "$candidate" ] && [ -x "$candidate" ]; then APKSIGNER="$candidate"; fi
done
if [ -z "$APKSIGNER" ]; then
  echo "apksigner not found under $ANDROID_HOME/build-tools; cannot sign or check the APK." >&2
  exit 1
fi

# Memory limits: one Gradle JVM capped at 3 GB, two workers, and only arm64-v8a (every
# recent Android phone) instead of four ABIs.
# --no-daemon and in-process Kotlin compilation: the build's JVM exits when the build ends
# (or fails) and leaves no Kotlin daemon behind. Never `gradlew --stop` here: it stops
# every daemon of this Gradle version in GRADLE_USER_HOME, other projects' running
# builds included when that cache is shared.
cd android
./gradlew assembleRelease \
  --no-daemon \
  --max-workers=2 \
  -Dorg.gradle.jvmargs="-Xmx3g -XX:MaxMetaspaceSize=768m" \
  -Pkotlin.compiler.execution.strategy=in-process \
  -PreactNativeArchitectures=arm64-v8a \
  -PreactNativeDevServerIp=localhost

APK=app/build/outputs/apk/release/app-release.apk
# Any failed signing step removes the APK, so the release path never holds a debug-signed
# or wrong-key build.
fail_apk() {
  echo "$1" >&2
  rm -f "$APK" "$APK.signed"
  exit 1
}
if [ -n "$release_password" ]; then
  echo "Re-signing with the release key in $release_store (alias $release_alias)."
  # printf is a shell builtin, so the password is not in any process's argv.
  # No v4 signature: it is a separate .idsig file that adb would use for incremental
  # installs and that goes stale on the next build. Drop one left by an earlier run.
  rm -f "$APK.idsig" "$APK.signed"
  if ! printf '%s\n' "$release_password" |
    "$APKSIGNER" sign --ks "$release_store" --ks-key-alias "$release_alias" --ks-pass stdin \
      --v4-signing-enabled false --out "$APK.signed" "$APK"; then
    unset release_password
    fail_apk "Re-signing with the release key failed (password, alias or keystore)."
  fi
  unset release_password
  mv -f "$APK.signed" "$APK"
fi
ls -lh "$APK"

# React Native writes the address of the building machine into the APK (for development
# builds) unless it is given one, as above. A build that carries another one is not kept.
RESOURCES=$("${APKSIGNER%/*}/aapt2" dump resources "$APK") || fail_apk "aapt2 could not read $APK."
DEV_SERVER=$(awk '/react_native_dev_server_ip$/ { getline; print $2 }' <<<"$RESOURCES")
if [ "$DEV_SERVER" != '"localhost"' ]; then
  fail_apk "The APK names $DEV_SERVER as its development server, not localhost."
fi

# Check which key signed the APK: never the React Native template's public debug key,
# exactly one signer, and the pinned certificate when RELEASE_CERT_SHA256 is set.
TEMPLATE_CERT=fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c
CERTS=$("$APKSIGNER" verify --print-certs "$APK") || fail_apk "apksigner could not verify $APK."
# Signer lines look like "V2 Signer: certificate SHA-256 digest: <hex>" (or "V3.0 Signer:",
# depending on the schemes present) or, with several signers, "Signer #1 certificate
# SHA-256 digest: <hex>"; source-stamp lines are skipped.
# awk reads all input (no early pipe close under pipefail); digests are de-duplicated
# because one key can appear once per signature scheme.
CERT_LIST=$(awk '/^(V[0-9]+(\.[0-9]+)? )?Signer( #[0-9]+)?:? certificate SHA-256 digest: / { print $NF }' <<<"$CERTS" | sort -u)
CERT_COUNT=$(grep -c . <<<"$CERT_LIST" || true)
if [ "$CERT_COUNT" -ne 1 ]; then
  fail_apk "Expected exactly one signing certificate in $APK, found $CERT_COUNT."
fi
CERT=$CERT_LIST
echo "Signing certificate SHA-256: $CERT"
if [ "$CERT" = "$TEMPLATE_CERT" ]; then
  fail_apk "Signed with the React Native template's public debug key; see plugins/withSigning.js."
fi
# Optional pin (scripts/local.env): the certificate published releases are signed with.
# A regenerated or different keystore would produce an APK that cannot update installs.
if [ -n "${RELEASE_CERT_SHA256:-}" ] && [ "$CERT" != "$RELEASE_CERT_SHA256" ]; then
  fail_apk "Signed with $CERT, not RELEASE_CERT_SHA256 from scripts/local.env."
fi
