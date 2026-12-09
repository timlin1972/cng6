//! 匯率: 每天從 open.er-api.com(免費、不用金鑰, 資料來自 ExchangeRate-API)抓一次,
//! 存成「1 單位外幣 = 多少台幣」。台灣銀行的牌告匯率網站會擋程式, 所以用這個(國際中價)。
//!
//! - 讀的時候發現超過 12 小時沒更新, 就在背景抓(不會卡住畫面)
//! - 存在 `assets-fx.json`, 重新啟動或連不上網路時用上次的
//! - 每天的匯率另外留一份(`assets-fx-history.json`), 統計過去的月份時用當時的匯率;
//!   開始記錄之前的日子用最早的那份

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const URL: &str = "https://open.er-api.com/v6/latest/TWD";
const STALE_SECS: i64 = 12 * 3600;
/// 失敗後多久再試
const RETRY_SECS: i64 = 30 * 60;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Rates {
    /// 資料的日期(YYYY-MM-DD)
    #[serde(default)]
    pub date: String,
    /// 抓到的時間(unix 秒)
    #[serde(default)]
    pub fetched: i64,
    /// 幣別 → 1 單位等於多少台幣
    #[serde(default)]
    pub rates: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
}

/// 日期 → (幣別 → 台幣)
pub type History = BTreeMap<String, BTreeMap<String, f64>>;

struct Inner {
    file: Mutex<PathBuf>,
    rates: Mutex<Rates>,
    history: Mutex<History>,
    busy: AtomicBool,
    last_try: Mutex<i64>,
}

#[derive(Clone)]
pub struct Fx(Arc<Inner>);

impl Default for Fx {
    fn default() -> Self {
        Self::new()
    }
}

/// open.er-api.com 的回應(以台幣為基準: 1 台幣 = x 外幣) → 1 外幣 = 1/x 台幣
pub fn parse(v: &serde_json::Value) -> Result<Rates, String> {
    if v["result"].as_str() != Some("success") {
        return Err(format!("匯率服務回應錯誤: {}", v["error-type"].as_str().unwrap_or("?")));
    }
    let mut rates = BTreeMap::new();
    for (k, x) in v["rates"].as_object().into_iter().flatten() {
        if let Some(x) = x.as_f64().filter(|x| *x > 0.0 && k != "TWD") {
            rates.insert(k.clone(), (1.0 / x * 1e6).round() / 1e6);
        }
    }
    if rates.is_empty() {
        return Err("匯率服務沒有資料".into());
    }
    let date = v["time_last_update_unix"]
        .as_i64()
        .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_default();
    Ok(Rates { date, fetched: chrono::Utc::now().timestamp(), rates, error: String::new() })
}

fn fetch() -> Result<Rates, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .user_agent("cng6/1.0")
        .build()
        .new_agent();
    let mut res = agent.get(URL).call().map_err(|e| format!("連不到匯率服務: {e}"))?;
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    parse(&v)
}

fn history_path(p: &std::path::Path) -> PathBuf {
    p.with_file_name("assets-fx-history.json")
}

/// 某天的匯率: 那天或之前最近的一份; 都比那天晚就用最早的; 都沒有就用 `now`
pub fn rate_on(h: &History, now: &BTreeMap<String, f64>, date: &str, cur: &str) -> Option<f64> {
    if cur == "TWD" {
        return Some(1.0);
    }
    h.range(..=date.to_string())
        .rev()
        .find_map(|(_, r)| r.get(cur).copied())
        .or_else(|| h.values().find_map(|r| r.get(cur).copied()))
        .or_else(|| now.get(cur).copied())
}

impl Fx {
    /// 每天的匯率紀錄
    pub fn history(&self) -> History {
        self.0.history.lock().unwrap().clone()
    }

    pub fn new() -> Self {
        Self(Arc::new(Inner {
            file: Mutex::new(PathBuf::from(crate::data_path!("assets-fx.json"))),
            rates: Mutex::new(Rates::default()),
            history: Mutex::new(History::new()),
            busy: AtomicBool::new(false),
            last_try: Mutex::new(0),
        }))
    }

    pub fn set_file(&self, path: PathBuf) {
        let r: Rates = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut h: History =
            std::fs::read(history_path(&path)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        if !r.date.is_empty() && !r.rates.is_empty() {
            h.entry(r.date.clone()).or_insert_with(|| r.rates.clone());
        }
        *self.0.rates.lock().unwrap() = r;
        *self.0.history.lock().unwrap() = h;
        *self.0.file.lock().unwrap() = path;
    }

    /// 目前的匯率; 太舊就在背景更新
    pub fn get(&self) -> Rates {
        let r = self.0.rates.lock().unwrap().clone();
        let now = chrono::Utc::now().timestamp();
        let tried = *self.0.last_try.lock().unwrap();
        if now - r.fetched > STALE_SECS && now - tried > RETRY_SECS && !self.0.busy.swap(true, Ordering::AcqRel) {
            *self.0.last_try.lock().unwrap() = now;
            let me = self.clone();
            std::thread::spawn(move || {
                match fetch() {
                    Ok(new) => {
                        let path = me.0.file.lock().unwrap().clone();
                        let _ = std::fs::write(&path, serde_json::to_vec_pretty(&new).unwrap_or_default());
                        if !new.date.is_empty() {
                            let mut h = me.0.history.lock().unwrap();
                            h.insert(new.date.clone(), new.rates.clone());
                            let _ = std::fs::write(history_path(&path), serde_json::to_vec(&*h).unwrap_or_default());
                        }
                        *me.0.rates.lock().unwrap() = new;
                    }
                    Err(e) => me.0.rates.lock().unwrap().error = e,
                }
                me.0.busy.store(false, Ordering::Release);
            });
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_rates() {
        let r = parse(&json!({ "result": "success", "time_last_update_unix": 1796169752, "rates": { "TWD": 1, "USD": 0.0304, "JPY": 4.86, "BAD": 0 } })).unwrap();
        assert!((r.rates["USD"] - 32.894737).abs() < 1e-5);
        assert!((r.rates["JPY"] - 0.205761).abs() < 1e-5);
        assert!(!r.rates.contains_key("TWD") && !r.rates.contains_key("BAD"));
        assert!(r.date.starts_with("2026-"));
        assert!(parse(&json!({ "result": "error", "error-type": "x" })).is_err());
        let mut h = History::new();
        h.insert("2026-11-10".into(), BTreeMap::from([("USD".to_string(), 32.0)]));
        h.insert("2026-11-20".into(), BTreeMap::from([("USD".to_string(), 33.0)]));
        let now = BTreeMap::from([("USD".to_string(), 34.0), ("JPY".to_string(), 0.2)]);
        assert_eq!(rate_on(&h, &now, "2026-11-15", "USD"), Some(32.0));
        assert_eq!(rate_on(&h, &now, "2026-12-01", "USD"), Some(33.0));
        assert_eq!(rate_on(&h, &now, "2026-01-01", "USD"), Some(32.0));
        assert_eq!(rate_on(&h, &now, "2026-01-01", "JPY"), Some(0.2));
        assert_eq!(rate_on(&h, &now, "2026-01-01", "TWD"), Some(1.0));
        assert_eq!(rate_on(&h, &now, "2026-01-01", "XYZ"), None);
    }
}
