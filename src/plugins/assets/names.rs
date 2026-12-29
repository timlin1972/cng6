//! 台股代號與名稱的清單(自選股用名稱找代號: 輸入「台積電」找到 2330)
//!
//! - 證交所(上市)與櫃買中心(上櫃)的 OpenAPI, 一天抓一次, 存在 `assets-stock-names.json`
//! - 只留股票和 ETF(4 碼, 或 00 開頭的 ETF / ETN), 權證那些不要
//! - 在背景抓, 第一次還沒抓到時搜尋會是空的(稍等就有)

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const TWSE: &str = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL";
const TPEX: &str = "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes";
const STALE: i64 = 24 * 3600;
const RETRY: i64 = 30 * 60;
const MAX_RESULTS: usize = 12;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Name {
    pub code: String,
    pub name: String,
    /// "tse"(上市)、"otc"(上櫃)、"idx"(指數)
    pub market: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Cache {
    #[serde(default)]
    fetched: i64,
    #[serde(default)]
    list: Vec<Name>,
}

struct Inner {
    file: Mutex<PathBuf>,
    cache: Mutex<Cache>,
    busy: AtomicBool,
    last_try: Mutex<i64>,
}

#[derive(Clone)]
pub struct Names(Arc<Inner>);

impl Default for Names {
    fn default() -> Self {
        Self::new()
    }
}

/// 股票和 ETF 才要: 4 碼(一般股票), 或 00 開頭(ETF、ETN, 可能有英文字尾)
fn wanted(code: &str) -> bool {
    code.chars().all(|c| c.is_ascii_alphanumeric())
        && (code.len() == 4 && code.chars().all(|c| c.is_ascii_digit()) || code.starts_with("00") && code.len() <= 6)
}

/// 兩個 OpenAPI 的回應 → 清單(去掉重複)
pub fn parse(twse: &serde_json::Value, tpex: &serde_json::Value) -> Vec<Name> {
    let mut out: Vec<Name> = Vec::new();
    let mut add = |code: &str, name: &str, market: &str| {
        let (code, name) = (code.trim(), name.trim());
        if wanted(code) && !name.is_empty() && !out.iter().any(|n| n.code == code) {
            out.push(Name { code: code.into(), name: name.into(), market: market.into() });
        }
    };
    for r in twse.as_array().into_iter().flatten() {
        add(r["Code"].as_str().unwrap_or(""), r["Name"].as_str().unwrap_or(""), "tse");
    }
    for r in tpex.as_array().into_iter().flatten() {
        add(r["SecuritiesCompanyCode"].as_str().unwrap_or(""), r["CompanyName"].as_str().unwrap_or(""), "otc");
    }
    out
}

fn fetch() -> Result<Vec<Name>, String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(60)))
        .user_agent("Mozilla/5.0 (cng6)")
        .build()
        .new_agent();
    let get = |url: &str| -> Result<serde_json::Value, String> {
        let mut res = agent.get(url).call().map_err(|e| format!("連不到 {url}: {e}"))?;
        let text = res.body_mut().with_config().limit(64 * 1024 * 1024).read_to_string().map_err(|e| e.to_string())?;
        serde_json::from_str(&text).map_err(|e| format!("回應看不懂: {e}"))
    };
    let list = parse(&get(TWSE)?, &get(TPEX)?);
    if list.len() < 500 {
        return Err(format!("股票清單太少({} 檔), 可能抓錯了", list.len()));
    }
    Ok(list)
}

/// 比對分數(越小越前面; None 是不符合)
fn rank(n: &Name, q: &str) -> Option<u8> {
    let name = n.name.to_lowercase();
    let code = n.code.to_lowercase();
    if code == q || name == q {
        Some(0)
    } else if code.starts_with(q) {
        Some(1)
    } else if name.starts_with(q) {
        Some(2)
    } else if name.contains(q) {
        Some(3)
    } else {
        None
    }
}

impl Names {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            file: Mutex::new(PathBuf::from(crate::data_path!("assets-stock-names.json"))),
            cache: Mutex::new(Cache::default()),
            busy: AtomicBool::new(false),
            last_try: Mutex::new(0),
        }))
    }

    pub fn set_file(&self, path: PathBuf) {
        let c: Cache = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        *self.0.cache.lock().unwrap() = c;
        *self.0.file.lock().unwrap() = path;
    }

    /// 太舊就在背景更新
    fn refresh(&self) {
        let now = crate::util::now();
        let fetched = self.0.cache.lock().unwrap().fetched;
        let mut tried = self.0.last_try.lock().unwrap();
        if now - fetched < STALE || now - *tried < RETRY || self.0.busy.swap(true, Ordering::AcqRel) {
            return;
        }
        *tried = now;
        drop(tried);
        let me = self.clone();
        std::thread::spawn(move || {
            if let Ok(list) = fetch() {
                let c = Cache { fetched: crate::util::now(), list };
                let path = me.0.file.lock().unwrap().clone();
                let _ = std::fs::write(&path, serde_json::to_vec(&c).unwrap_or_default());
                *me.0.cache.lock().unwrap() = c;
            }
            me.0.busy.store(false, Ordering::Release);
        });
    }

    /// 還在抓第一份清單
    pub fn loading(&self) -> bool {
        self.0.cache.lock().unwrap().list.is_empty() && self.0.busy.load(Ordering::Acquire)
    }

    /// 用代號或名稱找(指數放最前面)
    pub fn search(&self, q: &str, extra: &[Name]) -> Vec<Name> {
        self.refresh();
        let q = q.trim().to_lowercase();
        if q.is_empty() {
            return Vec::new();
        }
        let c = self.0.cache.lock().unwrap();
        let mut hits: Vec<(u8, &Name)> =
            extra.iter().chain(c.list.iter()).filter_map(|n| rank(n, &q).map(|r| (r, n))).collect();
        // 同分: 代號短的(一般股票)在前, 再照代號
        hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.code.len().cmp(&b.1.code.len())).then(a.1.code.cmp(&b.1.code)));
        hits.into_iter().take(MAX_RESULTS).map(|(_, n)| n.clone()).collect()
    }

    /// 名稱 → 代號: 名稱完全一樣, 或只有一檔名稱含這幾個字
    pub fn resolve(&self, q: &str) -> Option<String> {
        let hits = self.search(q, &[]);
        let ql = q.trim().to_lowercase();
        if let Some(n) = hits.iter().find(|n| n.name.to_lowercase() == ql) {
            return Some(n.code.clone());
        }
        (hits.len() == 1).then(|| hits[0].code.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_and_search() {
        let twse = json!([
            {"Code": "2330", "Name": "台積電"},
            {"Code": "2303", "Name": "聯電"},
            {"Code": "0050", "Name": "元大台灣50"},
            {"Code": "00878", "Name": "國泰永續高股息"},
            {"Code": "00400A", "Name": "主動國泰動能高息"},
        ]);
        let tpex = json!([
            {"SecuritiesCompanyCode": "6488", "CompanyName": "環球晶"},
            {"SecuritiesCompanyCode": "702512", "CompanyName": "台積電凱基5A購01"},
            {"SecuritiesCompanyCode": "2330", "CompanyName": "重複"},
        ]);
        let list = parse(&twse, &tpex);
        assert_eq!(
            list.iter().map(|n| n.code.as_str()).collect::<Vec<_>>(),
            ["2330", "2303", "0050", "00878", "00400A", "6488"]
        );
        let n = Names::new();
        // 測試不要連網路: 直接放進快取, 也不要過期
        *n.0.cache.lock().unwrap() = Cache { fetched: crate::util::now(), list };
        assert_eq!(n.resolve("台積電").as_deref(), Some("2330"));
        assert_eq!(n.resolve("環球").as_deref(), Some("6488"));
        // 「國泰」有兩檔: 不能直接決定
        assert_eq!(n.resolve("國泰"), None);
        let s: Vec<String> = n.search("國泰", &[]).into_iter().map(|x| x.code).collect();
        assert_eq!(s, ["00878", "00400A"]);
        assert_eq!(n.search("23", &[]).len(), 2);
    }
}
