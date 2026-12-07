#!/bin/bash
# 把 CNG6 的 Ulanzi plugin 裝到 Windows 的 Ulanzi Studio(從 WSL 執行)。
# 裝完要從系統匣完全結束 Ulanzi Studio 再重開, 再把 CNG6 底下的 action 拖到按鍵上。
set -eu
cd "$(dirname "${BASH_SOURCE[0]}")"
NAME=com.ulanzi.cng6.ulanziPlugin
WINUSER="$(cmd.exe /c 'echo %USERNAME%' 2>/dev/null | tr -d '\r')"
PLUGINS="/mnt/c/Users/$WINUSER/AppData/Roaming/Ulanzi/UlanziDeck/Plugins"
DEST="$PLUGINS/$NAME"
[ -d "$PLUGINS" ] || { echo "找不到 Ulanzi Studio 的 Plugins 資料夾: $PLUGINS" >&2; exit 1; }

# 舊版(只有 Claude 用量)已經併進來
OLD="$PLUGINS/com.ulanzi.claudeusage.ulanziPlugin"
if [ -d "$OLD" ]; then
    rm -rf "$OLD" 2>/dev/null && echo "已移除舊的 Claude Usage plugin" ||
        echo "舊的 Claude Usage plugin 移除失敗(Ulanzi Studio 正在使用?), 結束 Studio 後再執行一次" >&2
fi

mkdir -p "$DEST"
cp -r "$NAME"/. "$DEST"/
# ws、resvg-wasm 都是純 JS/wasm, 在 WSL 裝的 Windows 的 node 也能用
(cd "$DEST" && npm install --omit=dev --no-audit --no-fund --silent)
echo "已安裝到 $DEST"
echo "請從系統匣完全結束 Ulanzi Studio 再重開"
