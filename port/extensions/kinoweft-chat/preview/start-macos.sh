#!/bin/bash
# Run the installed local view with an isolated process so an old IDE cannot take over.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $(uname -s) != Darwin ]]; then echo 'This launcher requires macOS.' >&2; exit 1; fi
TARGET=$(cd "${CARGO_TARGET_DIR:-../../../native/target}" && pwd)
APP="$TARGET/KinoWeft.app"
EXT=Contents/Resources/app/extensions/kinoweft-chat
LOCAL="$PWD/.cache/local"
CLI="bin/darwin-$(node -p 'process.arch')/kinoweft-cli"
if [[ ! -x "$APP/Contents/MacOS/rscode" || ! -d "$APP/$EXT" ]]; then
  echo "Missing desktop build at $APP" >&2
  exit 1
fi
node --check "$LOCAL/dist/bridge.js"
node --check "$LOCAL/dist/index.js"
grep -q 'data-entry=' "$LOCAL/dist/extension.cjs"
"$LOCAL/$CLI" --version | grep 'stdio/1'

# Stage the whole package so a failed build or signature never replaces a good app.
STAGE=$(mktemp -d "$TARGET/.kinoweft-preview.XXXXXX")
cleanup() {
  if [[ -d "$STAGE/previous" && ! -d "$APP" ]]; then mv "$STAGE/previous" "$APP" || return; fi
  rm -rf "$STAGE"
}
trap cleanup EXIT
NEXT="$STAGE/KinoWeft.app"
cp -cR "$APP" "$NEXT"
rm -rf "$NEXT/$EXT/dist" "$NEXT/$EXT/bin" "$NEXT/$EXT/media"
cp -R "$LOCAL/dist" "$LOCAL/bin" media package.json "$NEXT/$EXT/"
codesign --force --sign - --timestamp=none "$NEXT"
codesign --verify "$NEXT"
diff -qr "$LOCAL/dist" "$NEXT/$EXT/dist"
cmp "$LOCAL/$CLI" "$NEXT/$EXT/$CLI"
mv "$APP" "$STAGE/previous"
mv "$NEXT" "$APP"
# Each build goes to its own process. Repeated starts of the same build reuse its profile.
version=$(cat "$LOCAL/dist/"{extension.cjs,index.js,index.css,bridge.js} "$LOCAL/$CLI" package.json | shasum -a 256 | cut -c1-16)
# macOS limits Unix domain socket paths to 103 bytes plus the terminating NUL.
profile="$HOME/.kinoweft-preview/$version"
mkdir -p "$profile"
if [[ ${PREVIEW_INSTALL_ONLY:-0} != 1 ]]; then
  open -n "$APP" --args --force-disable-user-env --user-data-dir "$profile" "$@"
  for attempt in {1..100}; do
    if lsof -a -U -u "$USER" -Fn 2>/dev/null | grep -F "$profile/" | grep -- '-main.sock' > /dev/null; then
      echo "KinoWeft local $version · $APP"
      exit 0
    fi
    sleep 0.15
  done
  echo "KinoWeft did not open a local IPC socket in $profile" >&2
  exit 1
fi
echo "KinoWeft local $version · $APP"
