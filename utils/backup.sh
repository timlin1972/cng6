#!/bin/bash
# 用 restic 把 cng6 的資料加密備份到另一台機器(增量、去重、保留多個版本)。
#
#   utils/backup.sh            馬上備份
#   utils/backup.sh auto       給 crontab 每小時執行: 上次成功不到 20 小時、或連不到備份機器時安靜跳過
#   utils/backup.sh status     最後一次成功的時間與備份列表
#   utils/backup.sh restic …   直接執行 restic(已帶好設定), 例如還原:
#                                utils/backup.sh restic restore latest --target /tmp/restore
#
# crontab:
#   7 * * * * /home/timlin/cng6/utils/backup.sh auto >> $HOME/.cache/cng6/backup.log 2>&1
#
# 設定放在 ~/.config/cng6-backup/(不在 git 裡):
#   env       RESTIC_REPOSITORY=sftp:user@host:backup/cng6-<機器名稱>
#             RESTIC_PASSWORD_FILE=$HOME/.config/cng6-backup/password
#   password  備份庫的密碼。一定要另外存一份(密碼管理器): 這台壞掉時沒有它就解不開備份
#
# 備份內容: data/、settings.conf、library/, 再加上這台的系統設定(crontab、sudoers、Claude Code 設定),
# 以後換機器可以對照。可以重新產生的快取不備份。
# library 的位置可以用 *.dir 設定改到別處: 改了以後要把新的位置加進 PATHS。

set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF="$HOME/.config/cng6-backup"
STATE="$HOME/.cache/cng6"
STAMP="$STATE/backup-last"
# 系統設定先複製到這裡再備份(固定位置, restic 才能和上一次比對)
EXTRA="$STATE/backup-system"
MIN_AGE_H=20
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"

log() { echo "$(date '+%F %T') $*"; }

if [ ! -f "$CONF/env" ]; then
    echo "找不到 $CONF/env (見 utils/backup.sh 開頭的說明)" >&2
    exit 1
fi
set -a
# shellcheck source=/dev/null
. "$CONF/env"
set +a
# 在背景執行, 不能停下來問密碼或確認主機; 對方沒開機時不要卡太久
SFTP_OPT=(-o "sftp.args=-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30")

restic_() { restic "${SFTP_OPT[@]}" "$@"; }

# sftp:user@host:path 裡的 user@host
remote_host() {
    local r="${RESTIC_REPOSITORY#sftp:}"
    echo "${r%%:*}"
}

reachable() {
    case "$RESTIC_REPOSITORY" in
        sftp:*) timeout 20 ssh -o BatchMode=yes -o ConnectTimeout=10 "$(remote_host)" true 2>/dev/null ;;
        *) return 0 ;;
    esac
}

collect_system() {
    rm -rf "$EXTRA"
    mkdir -p "$EXTRA"
    chmod 700 "$EXTRA"
    crontab -l > "$EXTRA/crontab" 2>/dev/null
    # sudoers.d 只有 root 能讀; 沒有免密碼 sudo 時就略過
    if sudo -n true 2>/dev/null; then
        mkdir -p "$EXTRA/sudoers.d"
        for f in /etc/sudoers.d/*; do
            [ -f "$f" ] && sudo -n cat "$f" > "$EXTRA/sudoers.d/$(basename "$f")"
        done
    fi
    cp -p "$HOME/.claude/settings.json" "$EXTRA/claude-settings.json" 2>/dev/null
    cp -p /boot/firmware/cmdline.txt "$EXTRA/cmdline.txt" 2>/dev/null
    {
        echo "# $(date '+%F %T') $(hostname)"
        echo "cng6 $(git -C "$ROOT" log -1 --format='%h %s' 2>/dev/null)"
        uname -a
        grep PRETTY_NAME /etc/os-release
    } > "$EXTRA/info.txt"
}

backup() {
    # 手動和 crontab 不要同時跑(第一次備份比較久)
    exec 9> "$STATE/backup.lock"
    if ! flock -n 9; then
        log "另一個備份正在執行"
        return 0
    fi
    collect_system
    # 用完整路徑, 還原出來的位置才一目了然(restore --target X 會得到 X/home/…/cng6/data)
    local paths=("$ROOT/data" "$ROOT/settings.conf" "$ROOT/library" "$EXTRA")
    log "備份到 $RESTIC_REPOSITORY"
    restic_ backup --one-file-system \
        --exclude "$ROOT/data/photo-thumbs" \
        --exclude "$ROOT/data/calendar-cache" \
        --exclude '.tls-renew.*' \
        "${paths[@]}" || return 1
    log "清除舊版本(保留 7 天、4 週、6 個月)"
    restic_ forget --prune --keep-daily 7 --keep-weekly 4 --keep-monthly 6 || return 1
    date +%s > "$STAMP"
    log "備份完成"
}

main() {
    mkdir -p "$STATE"
    case "${1:-}" in
        "")
            if ! reachable; then
                log "連不到 $(remote_host)"
                exit 1
            fi
            backup
            ;;
        auto)
            if [ -f "$STAMP" ] && [ $(( $(date +%s) - $(cat "$STAMP") )) -lt $(( MIN_AGE_H * 3600 )) ]; then
                exit 0
            fi
            # 對方沒開機是常態, 不記錄; 下個小時再試
            reachable || exit 0
            backup
            ;;
        status)
            if [ -f "$STAMP" ]; then
                log "最後一次成功: $(date -d "@$(cat "$STAMP")" '+%F %T')"
            else
                log "還沒有成功的備份"
            fi
            reachable && restic_ snapshots --compact
            ;;
        restic)
            shift
            restic_ "$@"
            ;;
        *)
            sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
            exit 1
            ;;
    esac
}

main "$@"; exit
