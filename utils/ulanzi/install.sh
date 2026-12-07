#!/bin/bash
# 把 Claude Usage 的 Ulanzi plugin 裝到 Windows 的 Ulanzi Studio(從 WSL 執行)。
# 裝完要重新啟動 Ulanzi Studio, 再把「Claude 5H / 7D」拖到按鍵上。
set -eu
cd "$(dirname "${BASH_SOURCE[0]}")"
NAME=com.ulanzi.claudeusage.ulanziPlugin
WINUSER="$(cmd.exe /c 'echo %USERNAME%' 2>/dev/null | tr -d '\r')"
DEST="/mnt/c/Users/$WINUSER/AppData/Roaming/Ulanzi/UlanziDeck/Plugins/$NAME"
[ -d "$(dirname "$DEST")" ] || { echo "找不到 Ulanzi Studio 的 Plugins 資料夾: $(dirname "$DEST")" >&2; exit 1; }

mkdir -p "$DEST"
cp -r "$NAME"/. "$DEST"/
# ws 是純 JS, 在 WSL 裝的 Windows 的 node 也能用
(cd "$DEST" && npm install --omit=dev --no-audit --no-fund --silent)
echo "已安裝到 $DEST"
echo "請重新啟動 Ulanzi Studio"
