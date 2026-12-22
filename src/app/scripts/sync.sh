#!/usr/bin/env bash
# Copy the app's source into a build folder outside the source tree, where node_modules,
# android/ and the Gradle output live (so a synced source folder never holds them), and
# regenerate the shared UI strings from src/web/i18n.js and models-i18n.js.
#
# Usage: src/app/scripts/sync.sh [add-on]   Build folder: $APP_BUILD_DIR (environment or
# scripts/local.env), default below. With an add-on, a folder src/app-<name> beside this
# app: its src/ goes over the app's, addon.json adds its npm packages and Expo plugins, and
# the build folder is $APP_BUILD_DIR-<name>, so the two builds never mix.
# First time: run it, then `npm install` in the build folder.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${APP_BUILD_DIR:-}" ] && [ -f "$HERE/scripts/local.env" ]; then
  # shellcheck disable=SC1091
  . "$HERE/scripts/local.env"
fi
ADDON="${1:-}"
if [ -n "$ADDON" ]; then
  if ! [[ "$ADDON" =~ ^[a-z0-9]+$ ]] || [ ! -f "$HERE/../app-$ADDON/addon.json" ]; then
    echo "No add-on named '$ADDON' (expected src/app-$ADDON/addon.json)." >&2
    exit 1
  fi
fi
BUILD="${APP_BUILD_DIR:-$HOME/.cache/audiobook-app/app-build}${ADDON:+-$ADDON}"
# Never inside a synced folder: ~/.cache, or a folder on an external volume.
case "/$BUILD/" in
  */../*|*/./*) echo "APP_BUILD_DIR must not contain . or .. (got $BUILD)" >&2; exit 1 ;;
esac
case "$BUILD" in
  "$HOME"/.cache/*) ;;
  /Volumes/?*/?*)
    # An unplugged disk leaves /Volumes/<name> missing, or an empty folder on the boot disk;
    # the boot disk's own name there is a link to /.
    volume="/Volumes/$(cut -d/ -f3 <<<"$BUILD")"
    if [ ! -d "$volume" ] || [ -L "$volume" ] ||
       [ "$(stat -f %d "$volume")" = "$(stat -f %d /Volumes)" ]; then
      echo "$volume is not mounted. Is the disk plugged in?" >&2
      exit 1
    fi
    ;;
  *) echo "APP_BUILD_DIR must be under ~/.cache or on a volume in /Volumes (got $BUILD)" >&2; exit 1 ;;
esac
mkdir -p "$BUILD"
# No --delete here: the build folder also holds node_modules, android/ and local files.
# android/ and .expo/ are excluded at the top only ("/android"): a local module's own
# android/ folder (modules/volume-keys/android) is source and must be copied.
rsync -a --exclude node_modules --exclude /android --exclude /.expo \
  --exclude /scripts/local.env "$HERE/" "$BUILD/"
# src/ holds only what this script puts there: a file gone from the repo goes here too.
if [ -L "$BUILD/src" ]; then
  echo "$BUILD/src is a link; refusing to clean it." >&2
  exit 1
fi
rsync -a --delete --exclude /strings.web.json "$HERE/src/" "$BUILD/src/"
if [ -n "$ADDON" ]; then
  rsync -a "$HERE/../app-$ADDON/src/" "$BUILD/src/"
  node "$HERE/scripts/apply-addon.mjs" "$HERE/../app-$ADDON/addon.json" "$BUILD"
fi
node "$HERE/scripts/gen-strings.mjs" "$HERE/../web/i18n.js" "$HERE/../web/models-i18n.js" "$BUILD/src/strings.web.json"
echo "synced to $BUILD"
