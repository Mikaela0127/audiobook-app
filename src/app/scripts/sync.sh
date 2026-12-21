#!/usr/bin/env bash
# Copy the app's source into a build folder outside the source tree, where node_modules,
# android/ and the Gradle output live (so a synced source folder never holds them), and
# regenerate the shared UI strings from src/web/i18n.js.
#
# Usage: src/app/scripts/sync.sh        Build folder: $APP_BUILD_DIR, default below.
# First time: run it, then `npm install` in the build folder.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="${APP_BUILD_DIR:-$HOME/.cache/audiobook-app/app-build}"
case "$BUILD" in
  "$HOME"/.cache/*) ;;
  *) echo "APP_BUILD_DIR must be under ~/.cache (got $BUILD)" >&2; exit 1 ;;
esac
mkdir -p "$BUILD"
# No --delete: the build folder also holds node_modules, android/ and local files.
# A file removed from the repo is removed here by hand.
# android/ and .expo/ are excluded at the top only ("/android"): a local module's own
# android/ folder (modules/volume-keys/android) is source and must be copied.
rsync -a --exclude node_modules --exclude /android --exclude /.expo \
  --exclude /scripts/local.env "$HERE/" "$BUILD/"
node "$HERE/scripts/gen-strings.mjs" "$HERE/../web/i18n.js" "$BUILD/src/strings.web.json"
echo "synced to $BUILD"
