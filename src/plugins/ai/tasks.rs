//! AI 定時任務: 每天(或每週幾)固定時間, 讓 AI 執行一段指示(例如「整理今天的待辦、天氣和未讀郵件」),
//! 結果存在一個對話裡, 並推播通知。
//!
//! 存在 ai-tasks.json(權限 600, 和對話一樣只在放 API key 的那台)。

use chrono::{Datelike, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};

pub const FILE: &str = "ai-tasks.json";
/// 錯過多久以內還要補做(例如那時剛好在重新啟動)
const GRACE_MINUTES: i64 = 120;
const WEEK: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Task {
    pub id: String,
    pub name: String,
    /// 給 AI 的指示
    pub prompt: String,
    /// 幾點執行 HH:MM
    pub time: String,
    /// 星期幾(1 = 週一 … 7 = 週日); 空的是每天
    #[serde(default)]
    pub days: Vec<u32>,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// 完成後推播
    #[serde(default = "yes")]
    pub push: bool,
    /// 結果放在哪個對話(刪掉了就開新的)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub created: i64,
}

fn yes() -> bool {
    true
}

/// 新增或修改(沒給的不變)
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Input {
    pub name: Option<String>,
    pub prompt: Option<String>,
    pub time: Option<String>,
    /// 「每天」「平日」「週末」「一三五」或 [1, 3, 5]
    pub days: Option<serde_json::Value>,
    pub enabled: Option<bool>,
    pub push: Option<bool>,
}

pub fn parse_time(s: &str) -> Result<String, String> {
    let t = NaiveTime::parse_from_str(s.trim(), "%H:%M").map_err(|_| "時間的格式是 HH:MM, 例如 08:00".to_string())?;
    Ok(t.format("%H:%M").to_string())
}

/// 星期幾: 「每天」「平日」「週末」「週一三五」「一,三」或數字陣列
pub fn parse_days(v: &serde_json::Value) -> Result<Vec<u32>, String> {
    let mut days: Vec<u32> = match v {
        serde_json::Value::Array(a) => a.iter().filter_map(serde_json::Value::as_u64).map(|x| x as u32).collect(),
        serde_json::Value::String(s) => {
            let s = s.trim().replace(['週', '周', '星', '期', '禮', '拜', '每', ',', '，', '、', ' '], "");
            match s.as_str() {
                "" | "天" | "日天" => Vec::new(),
                "平日" | "工作日" | "一到五" => vec![1, 2, 3, 4, 5],
                "末" => vec![6, 7],
                _ => s
                    .chars()
                    .map(|c| match WEEK.iter().position(|w| w.starts_with(c)) {
                        Some(i) => Ok(i as u32 + 1),
                        None if c == '天' => Ok(7),
                        None => Err(format!("看不懂「{s}」, 例如: 每天、平日、週末、週一三五")),
                    })
                    .collect::<Result<_, _>>()?,
            }
        }
        serde_json::Value::Null => Vec::new(),
        _ => return Err("days 要是文字或數字陣列".into()),
    };
    if days.iter().any(|d| !(1..=7).contains(d)) {
        return Err("星期幾要是 1~7".into());
    }
    days.sort_unstable();
    days.dedup();
    if days.len() == 7 {
        days.clear();
    }
    Ok(days)
}

/// 給人看的: 「每天 08:00」「週一三五 07:30」
pub fn schedule_text(t: &Task) -> String {
    let d = match t.days.as_slice() {
        [] => "每天".to_string(),
        [1, 2, 3, 4, 5] => "平日".to_string(),
        [6, 7] => "週末".to_string(),
        ds => format!("每週{}", ds.iter().filter_map(|d| WEEK.get(*d as usize - 1)).copied().collect::<String>()),
    };
    format!("{d} {}", t.time)
}

/// 這個時間該不該執行: 今天要做、時間到了(錯過不超過 GRACE_MINUTES)、今天這次還沒做過
pub fn due(t: &Task, now: NaiveDateTime) -> bool {
    if !t.enabled {
        return false;
    }
    let Ok(time) = NaiveTime::parse_from_str(&t.time, "%H:%M") else { return false };
    let wd = now.weekday().number_from_monday();
    if !t.days.is_empty() && !t.days.contains(&wd) {
        return false;
    }
    let at = now.date().and_time(time);
    let late = (now - at).num_minutes();
    if !(0..=GRACE_MINUTES).contains(&late) {
        return false;
    }
    let at_ts = at.and_local_timezone(chrono::Local).earliest().map_or(0, |x| x.timestamp());
    t.last_run.is_none_or(|r| r < at_ts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    #[test]
    fn days_and_due() {
        assert_eq!(parse_days(&json!("每天")).unwrap(), Vec::<u32>::new());
        assert_eq!(parse_days(&json!("平日")).unwrap(), vec![1, 2, 3, 4, 5]);
        assert_eq!(parse_days(&json!("週末")).unwrap(), vec![6, 7]);
        assert_eq!(parse_days(&json!("週一三五")).unwrap(), vec![1, 3, 5]);
        assert_eq!(parse_days(&json!([5, 1])).unwrap(), vec![1, 5]);
        assert!(parse_days(&json!("隨便")).is_err());
        assert_eq!(parse_time("8:05").unwrap(), "08:05");
        assert!(parse_time("25:00").is_err());
        let mut t = Task {
            id: "a".into(),
            name: "早安".into(),
            prompt: "x".into(),
            time: "08:00".into(),
            days: vec![1, 2, 3, 4, 5],
            enabled: true,
            push: true,
            chat: None,
            last_run: None,
            last_error: None,
            created: 0,
        };
        assert_eq!(schedule_text(&t), "平日 08:00");
        // 2026-12-07 是週一
        assert!(!due(&t, at("2026-12-07 07:59")));
        assert!(due(&t, at("2026-12-07 08:00")));
        assert!(due(&t, at("2026-12-07 09:30")));
        assert!(!due(&t, at("2026-12-07 10:01")), "錯過太久不補");
        assert!(!due(&t, at("2026-12-06 08:30")), "週日不做");
        t.last_run = at("2026-12-07 08:00").and_local_timezone(chrono::Local).earliest().map(|x| x.timestamp());
        assert!(!due(&t, at("2026-12-07 08:01")), "今天做過了");
        assert!(due(&t, at("2026-12-08 08:01")));
        t.enabled = false;
        assert!(!due(&t, at("2026-12-08 08:01")));
    }
}
