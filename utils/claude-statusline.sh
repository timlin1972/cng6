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

# 登入的帳號: 不同機器可能登入不同帳號, 用量各算各的; 只送 accountUuid 雜湊的前 16 碼
CONF="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"
ACC=$(jq -r '.oauthAccount.accountUuid // empty' "$CONF" 2>/dev/null | sha256sum 2>/dev/null | cut -c1-16)
[ "$ACC" = "$(printf '' | sha256sum | cut -c1-16)" ] && ACC=""

# 背景送出, 不讓狀態列等網路; cng6 沒開也沒關係
printf '%s' "$I" | curl -skf --connect-timeout 0.3 --max-time 1 -X POST "$URL" \
    -H 'Content-Type: application/json' -H "X-Claude-Account: $ACC" --data-binary @- >/dev/null 2>&1 &

# 狀態列: 5h 23% · 7d 41% · ctx 29% 116k(還沒有資料的項目不印)
# ctx: 這個對話的 context 用量; 百分比用 Claude Code 給的 used_percentage, 後面是目前的 token 數
printf '%s' "$I" | jq -r '
  def k: if . >= 1000 then "\(. / 1000 | round)k" else "\(.)" end;
  (.rate_limits // {}) as $r | (.context_window // {}) as $c |
  [ ($r.five_hour.used_percentage // empty | "5h \(round)%"),
    ($r.seven_day.used_percentage // empty | "7d \(round)%"),
    ($c.used_percentage // empty | "ctx \(round)%" +
      ($c.current_usage | if . then
        (.input_tokens + .cache_creation_input_tokens + .cache_read_input_tokens) | " \(k)"
      else "" end)) ]
  | join(" · ")
' 2>/dev/null
