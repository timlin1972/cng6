#!/bin/sh
# Claude Code 的 statusLine 指令: 把 Claude Code 傳來的 JSON 轉給 cng6(只留下 5 小時 / 每週用量),
# 再印出狀態列(CLI 底部那一行)。
#
# ~/.claude/settings.json:
#   "statusLine": { "type": "command", "command": "/home/moxa/cng6/utils/claude-statusline.sh", "refreshInterval": 60 }
#
# CNG6_URL 可以改 cng6 的位址(預設 https://localhost:9760, 自簽憑證所以用 -k)。

I=$(cat)
URL="${CNG6_URL:-https://localhost:9760}/api/claude/statusline"

# 背景送出, 不讓狀態列等網路; cng6 沒開也沒關係
printf '%s' "$I" | curl -skf --connect-timeout 0.3 --max-time 1 -X POST "$URL" \
    -H 'Content-Type: application/json' --data-binary @- >/dev/null 2>&1 &

# 狀態列: 5h 23% · 7d 41%(還沒有資料時不印)
printf '%s' "$I" | jq -r '
  .rate_limits // {} |
  [ (.five_hour.used_percentage // empty | "5h \(round)%"),
    (.seven_day.used_percentage // empty | "7d \(round)%") ] | join(" · ")
' 2>/dev/null
