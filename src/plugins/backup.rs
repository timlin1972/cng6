//! 備份狀態: utils/backup.sh(restic)每次執行把結果寫到 `data/backup-status.json`,
//! 這裡讀出來給網站的「系統」視窗顯示, 太久沒有成功備份時推播提醒(一天最多一次)。
//!
//! 狀態檔(備份腳本寫的, 欄位都可能沒有):
//! `{result: running|ok|error|unreachable, message, tried_at, ok_at, repo, added, snapshots, total}`
//! 時間是 Unix 秒; total 是備份庫全部佔用的 bytes(所有版本合起來)。這裡不會自己執行 restic(不碰備份密碼, 備份機器沒開也不會卡住)。

use serde_json::{Value, json};

const STATUS_FILE: &str = crate::data_path!("backup-status.json");
/// 今天提醒過了沒(重開也不會再送)
const ALERT_FILE: &str = crate::data_path!("backup-alerted.txt");
/// 超過這麼久沒有成功的備份就提醒
pub const STALE_SECS: i64 = 48 * 3600;
/// 「備份中」超過這麼久: 大概是中途被停掉了
const RUNNING_MAX_SECS: i64 = 6 * 3600;
/// 幾點以後才提醒(半夜不吵)
const ALERT_HOUR: u32 = 9;

/// 有沒有設定備份(~/.config/cng6-backup/env)
fn configured() -> bool {
    std::env::var_os("HOME").is_some_and(|h| std::path::Path::new(&h).join(".config/cng6-backup/env").is_file())
}

fn read_status() -> Option<Value> {
    let s = std::fs::read_to_string(STATUS_FILE).ok()?;
    serde_json::from_str::<Value>(&s).ok().filter(Value::is_object)
}

/// 給網頁: 狀態檔的內容, 加上 configured、now、stale(太久沒成功)、state(good|warning|critical)
pub fn status(now: i64) -> Value {
    annotate(read_status().unwrap_or_else(|| json!({})), configured(), now)
}

fn annotate(mut v: Value, configured: bool, now: i64) -> Value {
    let ok_at = v.get("ok_at").and_then(Value::as_i64);
    let tried_at = v.get("tried_at").and_then(Value::as_i64);
    // 被中途停掉的「備份中」
    if v.get("result").and_then(Value::as_str) == Some("running")
        && tried_at.is_some_and(|t| now - t > RUNNING_MAX_SECS)
    {
        v["result"] = json!("error");
        v["message"] = json!("上次備份沒有跑完(可能被中途停掉)");
    }
    let stale = configured && ok_at.is_none_or(|t| now - t > STALE_SECS);
    let state = match v.get("result").and_then(Value::as_str) {
        _ if !configured => "warning",
        _ if stale => "critical",
        Some("error") => "warning",
        _ => "good",
    };
    v["configured"] = json!(configured);
    v["now"] = json!(now);
    v["stale_secs"] = json!(STALE_SECS);
    v["stale"] = json!(stale);
    v["state"] = json!(state);
    v
}

/// 該提醒了嗎: 有設定備份、上次成功超過 48 小時(或從來沒成功過但已經試過)、
/// 過了早上 9 點、今天還沒提醒過 → (標題, 內容), 並記下今天提醒過了
pub fn take_alert(now: chrono::DateTime<chrono::Local>) -> Option<(String, String)> {
    use chrono::Timelike;
    if now.hour() < ALERT_HOUR || !configured() {
        return None;
    }
    let st = read_status()?;
    let title = alert_title(&st, now.timestamp())?;
    let today = now.date_naive().to_string();
    if std::fs::read_to_string(ALERT_FILE).is_ok_and(|s| s.trim() == today) {
        return None;
    }
    let _ = std::fs::write(ALERT_FILE, &today);
    let msg = st.get("message").and_then(Value::as_str).unwrap_or("").trim();
    let body = if msg.is_empty() {
        "到「系統」看備份狀態".to_string()
    } else {
        format!("{msg}; 到「系統」看備份狀態")
    };
    Some((title, body))
}

/// 提醒的標題; 不用提醒時 None
fn alert_title(st: &Value, now: i64) -> Option<String> {
    match st.get("ok_at").and_then(Value::as_i64) {
        Some(t) if now - t > STALE_SECS => Some(format!("備份已經 {} 天沒有成功", (now - t) / 86400)),
        Some(_) => None,
        // 從來沒成功過: 試了超過 48 小時才提醒
        None => st
            .get("tried_at")
            .and_then(Value::as_i64)
            .filter(|t| now - t > STALE_SECS)
            .map(|_| "還沒有成功的備份".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;

    #[test]
    fn state() {
        let ok = json!({"result": "ok", "ok_at": NOW - 3600, "tried_at": NOW - 3600});
        assert_eq!(annotate(ok.clone(), true, NOW)["state"], "good");
        assert_eq!(annotate(ok, false, NOW)["state"], "warning");
        // 連不到是常態: 上次成功還不久就沒事
        let un = json!({"result": "unreachable", "ok_at": NOW - 20 * 3600, "tried_at": NOW});
        assert_eq!(annotate(un, true, NOW)["state"], "good");
        let old = json!({"result": "unreachable", "ok_at": NOW - 49 * 3600, "tried_at": NOW});
        let v = annotate(old, true, NOW);
        assert_eq!((v["state"].as_str(), v["stale"].as_bool()), (Some("critical"), Some(true)));
        let err = json!({"result": "error", "message": "x", "ok_at": NOW - 3600, "tried_at": NOW});
        assert_eq!(annotate(err, true, NOW)["state"], "warning");
        // 從來沒成功過、也沒有狀態檔
        assert_eq!(annotate(json!({}), true, NOW)["state"], "critical");
    }

    #[test]
    fn stuck_running() {
        let v = annotate(json!({"result": "running", "ok_at": NOW - 3600, "tried_at": NOW - 7 * 3600}), true, NOW);
        assert_eq!(v["result"], "error");
        let v = annotate(json!({"result": "running", "ok_at": NOW - 3600, "tried_at": NOW - 60}), true, NOW);
        assert_eq!(v["result"], "running");
    }

    #[test]
    fn alert() {
        assert_eq!(alert_title(&json!({"ok_at": NOW - 3600}), NOW), None);
        assert_eq!(alert_title(&json!({"ok_at": NOW - 3 * 86400 - 5}), NOW).as_deref(), Some("備份已經 3 天沒有成功"));
        assert_eq!(alert_title(&json!({"tried_at": NOW - 3600}), NOW), None);
        assert_eq!(alert_title(&json!({"tried_at": NOW - 49 * 3600}), NOW).as_deref(), Some("還沒有成功的備份"));
        assert_eq!(alert_title(&json!({}), NOW), None);
    }
}
