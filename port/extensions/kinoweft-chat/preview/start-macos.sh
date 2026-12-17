#!/bin/bash
# Keep one local preview running, without terminating other installations.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $(uname -s) != Darwin ]]; then echo 'This launcher requires macOS.' >&2; exit 1; fi
TARGET=$(cd "${CARGO_TARGET_DIR:-../../../native/target}" && pwd -P)
exec 9>>"$TARGET/.kinoweft-preview.lock"
if ! /usr/bin/lockf -t 0 9; then
  echo '另一个预览启动任务正在进行，本次未启动。' >&2
  exit 1
fi
TEMPLATE="$TARGET/KinoWeft.app"
# Run the bundled host outside the Desktop checkout, where opening its JS can stall on macOS.
checkout=$(printf '%s' "$TARGET" | shasum -a 256 | cut -c1-16)
RUNTIME="$HOME/.kinoweft-preview/runtime/$checkout"
mkdir -p "$RUNTIME"
APP="$RUNTIME/KinoWeft.app"
EXT=Contents/Resources/app/extensions/kinoweft-chat
LOCAL="$PWD/.cache/local"
CLI="bin/darwin-$(node -p 'process.arch')/kinoweft-cli"
if [[ ! -x "$TEMPLATE/Contents/MacOS/rscode" || ! -d "$TEMPLATE/$EXT" ]]; then
  echo "Missing desktop build at $TEMPLATE" >&2
  exit 1
fi
node --check "$LOCAL/dist/bridge.js"
node --check "$LOCAL/dist/index.js"
grep -q 'data-entry=' "$LOCAL/dist/extension.cjs"
"$LOCAL/$CLI" --version | grep 'stdio/1'

# Stage the whole package so a failed build or signature never replaces a good app.
STAGE=$(mktemp -d "$RUNTIME/.kinoweft-preview.XXXXXX")
cleanup() {
  if [[ -d "$STAGE/previous" && ! -d "$APP" ]]; then mv "$STAGE/previous" "$APP" || return; fi
  rm -rf "$STAGE"
}
trap cleanup EXIT
NEXT="$STAGE/KinoWeft.app"
cp -cR "$TEMPLATE" "$NEXT"
rm -rf "$NEXT/$EXT/dist" "$NEXT/$EXT/bin" "$NEXT/$EXT/media"
cp -R "$LOCAL/dist" "$LOCAL/bin" media package.json "$NEXT/$EXT/"
codesign --force --sign - --timestamp=none "$NEXT"
codesign --verify "$NEXT"
diff -qr "$LOCAL/dist" "$NEXT/$EXT/dist"
cmp "$LOCAL/$CLI" "$NEXT/$EXT/$CLI"
build_id() {
  local base="$1/$EXT"
  cat "$base/dist/"{extension.cjs,index.js,index.css,bridge.js} "$base/$CLI" "$base/package.json" | shasum -a 256 | cut -c1-16
}
version=$(build_id "$NEXT")
# Pin this checkout to its existing data directory. Never copy a live SQLite database.
# Keep the short ID for the macOS Unix socket path limit.
profile_id=$checkout
if [[ -f "$RUNTIME/profile-id" ]]; then
  profile_id=$(cat "$RUNTIME/profile-id")
  [[ "$profile_id" =~ ^[a-f0-9]{16}$ ]] || { echo '预览配置标识无效。' >&2; exit 1; }
elif [[ -f "$APP/$EXT/dist/bridge.js" && -f "$APP/$EXT/$CLI" ]]; then
  prior=$(build_id "$APP")
  if [[ -d "$HOME/.kinoweft-preview/$prior/User" ]]; then profile_id=$prior; fi
fi
printf '%s\n' "$profile_id" > "$STAGE/profile-id"
mv "$STAGE/profile-id" "$RUNTIME/profile-id"
profile="$HOME/.kinoweft-preview/$profile_id"
chat_ready() {
  local database="$profile/User/globalStorage/kinoweft.kinoweft-chat/chat.sqlite3"
  [[ -f "$database" ]] && lsof -t "$database" >/dev/null 2>&1
}
if [[ ${PREVIEW_INSTALL_ONLY:-0} != 1 ]]; then
  node preview/service.mjs
  mkdir -p "$profile"
  reuse=''
  if [[ $# == 0 && -d "$APP/$EXT" ]] && chat_ready && cmp -s "$APP/Contents/MacOS/rscode" "$NEXT/Contents/MacOS/rscode" && diff -qr "$NEXT/$EXT" "$APP/$EXT" >/dev/null; then
    reuse=$profile_id
  fi
  /usr/bin/osascript -l JavaScript preview/instances.js \
    "$TEMPLATE/Contents/MacOS/rscode" "$HOME/.kinoweft-preview" "$PWD/.cache/kiro/local-profile" '' >/dev/null
  action=$(/usr/bin/osascript -l JavaScript preview/instances.js \
    "$APP/Contents/MacOS/rscode" "$HOME/.kinoweft-preview" "$PWD/.cache/kiro/local-profile" "$reuse")
  if [[ $action == reuse ]]; then
    echo "已复用 KinoWeft local $version · $APP"
    exit 0
  fi
  [[ $action == start ]] || exit 1
fi
if [[ -d "$APP" ]]; then mv "$APP" "$STAGE/previous"; fi
mv "$NEXT" "$APP"
if [[ ${PREVIEW_INSTALL_ONLY:-0} != 1 ]]; then
  open -n "$APP" --args --force-disable-user-env --user-data-dir "$profile" "$@"
  # The window socket opens before Bun connects and the session tree is registered.
  for attempt in {1..150}; do
    if chat_ready; then
      echo "KinoWeft local $version · $APP"
      exit 0
    fi
    sleep 0.2
  done
  echo "聊天扩展未能在 30 秒内打开会话数据库，请检查扩展宿主。" >&2
  exit 1
fi
echo "KinoWeft local $version · $APP"
