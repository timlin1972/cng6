//! 台股報價
//!
//! - 現價: 證交所的即時行情(mis.twse.com.tw, 上市上櫃都有); 盤中 1 分鐘、收盤後到下一個交易日開盤都用收盤價
//! - 歷史收盤價(總資產走勢圖用): 證交所(上市)、櫃買中心(上櫃)的個股月資料, 一個月一次請求;
//!   過去的月份抓過就不再抓, 存在 `assets-stock-history.json`
//! - 都在背景抓, 不會卡住畫面; 抓到之後 version 加一, 網頁下次讀取就更新

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{Datelike, Timelike};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Quote {
    pub code: String,
    pub name: String,
    /// 現價(盤中最新成交, 收盤後是收盤價)
    pub price: f64,
    /// 昨收
    pub prev: f64,
    /// "YYYY-MM-DD HH:MM"
    pub time: String,
    /// "tse"(上市)或 "otc"(上櫃)
    pub market: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Cache {
    #[serde(default)]
    fetched: i64,
    #[serde(default)]
    quotes: BTreeMap<String, Quote>,
    #[serde(default)]
    error: String,
}

/// 代號 → (日期 → 收盤價); 月份 → 抓的時間
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Hist {
    #[serde(default)]
    close: BTreeMap<String, BTreeMap<String, f64>>,
    #[serde(default)]
    months: BTreeMap<String, i64>,
}

struct Inner {
    file: Mutex<PathBuf>,
    cache: Mutex<Cache>,
    hist: Mutex<Hist>,
    busy: AtomicBool,
    hist_busy: AtomicBool,
    last_try: Mutex<i64>,
    /// 抓到新資料就呼叫(讓網頁知道要更新)
    on_change: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

#[derive(Clone)]
pub struct Quotes(Arc<Inner>);

impl Default for Quotes {
    fn default() -> Self {
        Self::new()
    }
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .user_agent("Mozilla/5.0 (cng6)")
        .build()
        .new_agent()
}

fn get_json(url: &str) -> Result<serde_json::Value, String> {
    let mut res = agent().get(url).call().map_err(|e| format!("連不到報價服務: {e}"))?;
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| format!("報價服務回應看不懂: {e}"))
}

fn num(s: &str) -> Option<f64> {
    s.trim().replace(',', "").parse::<f64>().ok().filter(|x| x.is_finite() && *x > 0.0)
}

/// mis.twse 的回應 → 報價
pub fn parse_mis(v: &serde_json::Value) -> Vec<Quote> {
    let mut out = Vec::new();
    for m in v["msgArray"].as_array().into_iter().flatten() {
        let s = |k: &str| m[k].as_str().unwrap_or("").to_string();
        let code = s("c");
        if code.is_empty() {
            continue;
        }
        let prev = num(&s("y")).unwrap_or(0.0);
        // 最新成交價; 這一刻沒有成交("-")就用最佳買價, 再沒有就用昨收
        let price = num(&s("z")).or_else(|| s("b").split('_').find_map(num)).unwrap_or(prev);
        let d = s("d");
        let date = if d.len() == 8 { format!("{}-{}-{}", &d[..4], &d[4..6], &d[6..]) } else { String::new() };
        let t = s("t");
        let time = format!("{date} {}", t.get(..5).unwrap_or(""));
        out.push(Quote { code, name: s("n"), price, prev, time: time.trim().to_string(), market: s("ex") });
    }
    out
}

/// 期貨(近月): 代號 → 名稱。報價來自期交所, 跟股票分開抓
pub const FUTURES: &[(&str, &str)] = &[("TXF", "台指近"), ("MXF", "小台近"), ("TMF", "微台近")];

pub fn is_future(code: &str) -> bool {
    FUTURES.iter().any(|(c, _)| *c == code)
}

/// 期貨現在有沒有在交易: 一般 8:45~13:45, 夜盤 15:00~隔天 5:00(週一到週五晚上開始)
pub fn futures_open() -> bool {
    let n = tw_now();
    let mins = n.hour() * 60 + n.minute();
    let wd = n.weekday().num_days_from_monday(); // 0 = 週一
    let day = wd < 5 && (8 * 60 + 45..=13 * 60 + 45).contains(&mins);
    let night_eve = wd < 5 && mins >= 15 * 60;
    // 凌晨是前一天晚上開始的夜盤(週二~週六凌晨)
    let night_morning = (1..=5).contains(&wd) && mins < 5 * 60;
    day || night_eve || night_morning
}

/// 要看哪一盤: 8:45~15:00 看一般交易時段, 其他時間看夜盤(收盤後也是最近那一盤)
fn futures_session() -> &'static str {
    let n = tw_now();
    let mins = n.hour() * 60 + n.minute();
    if (8 * 60 + 45..15 * 60).contains(&mins) { "0" } else { "1" }
}

/// 期交所的回應 → 近月合約的報價(只看月合約, 週選、現貨不算)
pub fn parse_taifex(cid: &str, name: &str, v: &serde_json::Value) -> Option<Quote> {
    let list = v["RtData"]["QuoteList"].as_array()?;
    let q = list.iter().find(|q| {
        let id = q["SymbolID"].as_str().unwrap_or("");
        // 月合約像 TXFA7-F(一般)、TXFA7-M(夜盤): 代號 + 月份字母 + 年
        let (sym, _) = id.split_once('-').unwrap_or((id, ""));
        sym.len() == cid.len() + 2 && sym.starts_with(cid)
    })?;
    let s = |k: &str| q[k].as_str().unwrap_or("").to_string();
    let prev = num(&s("CRefPrice")).unwrap_or(0.0);
    let price = num(&s("CLastPrice")).unwrap_or(prev);
    if price <= 0.0 {
        return None;
    }
    // 夜盤的日期是開盤那天; 過了半夜的成交算到隔天
    let (d, t) = (s("CDate"), s("CTime"));
    let mut date = chrono::NaiveDate::parse_from_str(&d, "%Y%m%d").ok();
    if t.len() >= 4 && t[..2] < *"08" && q["SymbolID"].as_str().unwrap_or("").ends_with("-M") {
        date = date.and_then(|x| x.succ_opt());
    }
    let time = match (date, t.get(..4)) {
        (Some(d), Some(hm)) => format!("{} {}:{}", d.format("%Y-%m-%d"), &hm[..2], &hm[2..]),
        _ => String::new(),
    };
    Some(Quote { code: cid.to_string(), name: name.to_string(), price, prev, time, market: "fut".into() })
}

fn fetch_future(cid: &str, name: &str) -> Result<Quote, String> {
    let body = serde_json::json!({
        "MarketType": futures_session(), "SymbolType": "F", "KindID": "1", "CID": cid,
        "ExpireMonth": "", "RowSize": "全部", "PageNo": "", "SortColumn": "", "AscDesc": "A",
    });
    let mut res = agent()
        .post("https://mis.taifex.com.tw/futures/api/getQuoteList")
        .send_json(&body)
        .map_err(|e| format!("連不到期交所: {e}"))?;
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("期交所回應看不懂: {e}"))?;
    parse_taifex(cid, name, &v).ok_or_else(|| format!("期交所沒有 {name} 的報價"))
}

fn fetch_quotes(codes: &[String]) -> Result<Vec<Quote>, String> {
    let mut out = Vec::new();
    for (cid, name) in FUTURES.iter().filter(|(c, _)| codes.iter().any(|x| x == c)) {
        out.push(fetch_future(cid, name)?);
    }
    let codes: Vec<String> = codes.iter().filter(|c| !is_future(c)).cloned().collect();
    if codes.is_empty() {
        return Ok(out);
    }
    for chunk in codes.chunks(40) {
        // 不知道上市還上櫃: 兩個都問, 只有存在的會回來
        let ex: Vec<String> = chunk.iter().flat_map(|c| [format!("tse_{c}.tw"), format!("otc_{c}.tw")]).collect();
        let url = format!("https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={}&json=1&delay=0", ex.join("%7C"));
        let v = get_json(&url)?;
        out.extend(parse_mis(&v));
    }
    Ok(out)
}

/// 民國日期 "115/11/02" → "2026-11-02"
fn roc_date(s: &str) -> Option<String> {
    let mut it = s.trim().split('/');
    let y: i32 = it.next()?.trim().parse().ok()?;
    let m: u32 = it.next()?.trim().parse().ok()?;
    let d: u32 = it.next()?.trim().parse().ok()?;
    chrono::NaiveDate::from_ymd_opt(y + 1911, m, d).map(|x| x.format("%Y-%m-%d").to_string())
}

/// 個股月資料的每一列: [日期, 成交股數, 成交金額, 開盤, 最高, 最低, 收盤, ...]
pub fn parse_month_rows(rows: &serde_json::Value) -> BTreeMap<String, f64> {
    let mut out = BTreeMap::new();
    for r in rows.as_array().into_iter().flatten() {
        let Some(d) = r[0].as_str().and_then(roc_date) else { continue };
        if let Some(c) = r[6].as_str().and_then(num) {
            out.insert(d, c);
        }
    }
    out
}

fn fetch_month(code: &str, market: &str, ym: &str) -> Result<BTreeMap<String, f64>, String> {
    let (y, m) = ym.split_once('-').ok_or("月份不對")?;
    if market == "otc" {
        let v = get_json(&format!(
            "https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code={code}&date={y}/{m}/01&response=json"
        ))?;
        Ok(parse_month_rows(&v["tables"][0]["data"]))
    } else {
        let v = get_json(&format!(
            "https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&date={y}{m}01&stockNo={code}"
        ))?;
        if v["stat"].as_str().is_some_and(|s| s != "OK") {
            // 這個月沒有資料(還沒上市等)
            return Ok(BTreeMap::new());
        }
        Ok(parse_month_rows(&v["data"]))
    }
}

/// 台北時間
fn tw_now() -> chrono::DateTime<chrono::FixedOffset> {
    chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
}

/// 現在是不是盤中(週一到週五 9:00~13:35, 國定假日不管)
pub fn market_open() -> bool {
    let n = tw_now();
    let mins = n.hour() * 60 + n.minute();
    n.weekday().num_days_from_monday() < 5 && (9 * 60..=13 * 60 + 35).contains(&mins)
}

/// 最近一次收盤(13:35)的時間
fn last_close_ts() -> i64 {
    let mut d = tw_now();
    let close = |x: chrono::DateTime<chrono::FixedOffset>| {
        x.with_hour(13).and_then(|x| x.with_minute(35)).and_then(|x| x.with_second(0)).unwrap_or(x)
    };
    if d < close(d) {
        d -= chrono::Duration::days(1);
    }
    while d.weekday().num_days_from_monday() >= 5 {
        d -= chrono::Duration::days(1);
    }
    close(d).timestamp()
}

const OPEN_STALE: i64 = 60;
const RETRY: i64 = 60;

impl Quotes {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            file: Mutex::new(PathBuf::from(crate::data_path!("assets-stock.json"))),
            cache: Mutex::new(Cache::default()),
            hist: Mutex::new(Hist::default()),
            busy: AtomicBool::new(false),
            hist_busy: AtomicBool::new(false),
            last_try: Mutex::new(0),
            on_change: Mutex::new(None),
        }))
    }

    pub fn set_on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.0.on_change.lock().unwrap() = Some(Box::new(f));
    }

    fn changed(&self) {
        if let Some(f) = self.0.on_change.lock().unwrap().as_ref() {
            f();
        }
    }

    fn hist_path(&self) -> PathBuf {
        self.0.file.lock().unwrap().with_file_name("assets-stock-history.json")
    }

    pub fn set_file(&self, path: PathBuf) {
        let c: Cache = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        *self.0.cache.lock().unwrap() = c;
        *self.0.file.lock().unwrap() = path;
        let h: Hist =
            std::fs::read(self.hist_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        *self.0.hist.lock().unwrap() = h;
    }

    fn save(&self) {
        let path = self.0.file.lock().unwrap().clone();
        let c = self.0.cache.lock().unwrap().clone();
        let _ = std::fs::write(&path, serde_json::to_vec(&c).unwrap_or_default());
    }

    fn save_hist(&self) {
        let h = self.0.hist.lock().unwrap().clone();
        let _ = std::fs::write(self.hist_path(), serde_json::to_vec(&h).unwrap_or_default());
    }

    /// 目前的報價(持有的代號); 太舊或少了就在背景更新。回傳 (報價, 錯誤, 正在抓)
    pub fn get(&self, codes: &[String]) -> (BTreeMap<String, Quote>, String, bool) {
        let c = self.0.cache.lock().unwrap().clone();
        let now = chrono::Utc::now().timestamp();
        let missing = codes.iter().any(|x| !c.quotes.contains_key(x));
        let live = market_open() || futures_open() && codes.iter().any(|x| is_future(x));
        let stale = if live { now - c.fetched > OPEN_STALE } else { c.fetched < last_close_ts() };
        let tried = *self.0.last_try.lock().unwrap();
        let mut pending = false;
        if !codes.is_empty()
            && (missing || stale)
            && now - tried > if missing { 5 } else { RETRY }
            && !self.0.busy.swap(true, Ordering::AcqRel)
        {
            *self.0.last_try.lock().unwrap() = now;
            pending = true;
            let me = self.clone();
            let codes = codes.to_vec();
            std::thread::spawn(move || {
                let r = fetch_quotes(&codes);
                {
                    let mut c = me.0.cache.lock().unwrap();
                    match r {
                        Ok(list) => {
                            c.fetched = chrono::Utc::now().timestamp();
                            c.error.clear();
                            let mut h = me.0.hist.lock().unwrap();
                            for q in list {
                                // 收盤後的價格也記進歷史(期貨不用)
                                if !market_open() && !is_future(&q.code) && q.price > 0.0 && q.time.len() >= 10 {
                                    h.close
                                        .entry(q.code.clone())
                                        .or_default()
                                        .insert(q.time[..10].to_string(), q.price);
                                }
                                c.quotes.insert(q.code.clone(), q);
                            }
                        }
                        Err(e) => c.error = e,
                    }
                }
                me.save();
                me.save_hist();
                me.0.busy.store(false, Ordering::Release);
                me.changed();
            });
        } else if self.0.busy.load(Ordering::Acquire) {
            pending = true;
        }
        let out = codes.iter().filter_map(|x| c.quotes.get(x).map(|q| (x.clone(), q.clone()))).collect();
        (out, c.error, pending)
    }

    /// 查一個代號(新增交易時帶出名稱和現價); 會等網路
    pub fn lookup(&self, code: &str) -> Result<Quote, String> {
        let list = fetch_quotes(&[code.to_string()])?;
        let q = list.into_iter().find(|q| q.code == code).ok_or_else(|| format!("找不到股票代號 {code}"))?;
        self.0.cache.lock().unwrap().quotes.insert(q.code.clone(), q.clone());
        self.save();
        Ok(q)
    }

    /// 快取裡的名稱(不連網路)
    pub fn cached_name(&self, code: &str) -> Option<String> {
        self.0.cache.lock().unwrap().quotes.get(code).map(|q| q.name.clone()).filter(|n| !n.is_empty())
    }

    /// 全部的收盤價(算走勢圖時一次拿, 不要每個點都鎖)
    pub fn closes(&self) -> BTreeMap<String, BTreeMap<String, f64>> {
        self.0.hist.lock().unwrap().close.clone()
    }

    /// 確認歷史股價(從第一次交易的那個月到這個月)都有; 少了就在背景抓。回傳是不是還在抓
    pub fn ensure_history(&self, first: &BTreeMap<String, String>) -> bool {
        let today = tw_now().format("%Y-%m").to_string();
        let now = chrono::Utc::now().timestamp();
        let mut todo: Vec<(String, String)> = Vec::new();
        {
            let h = self.0.hist.lock().unwrap();
            for (code, d) in first {
                let Some(mut m) =
                    chrono::NaiveDate::parse_from_str(&format!("{}-01", &d[..7.min(d.len())]), "%Y-%m-%d").ok()
                else {
                    continue;
                };
                loop {
                    let ym = m.format("%Y-%m").to_string();
                    if ym > today {
                        break;
                    }
                    let key = format!("{code}:{ym}");
                    let got = h.months.get(&key).copied();
                    // 這個月: 收盤後沒抓過就再抓
                    let need = match got {
                        None => true,
                        Some(t) => ym == today && t < last_close_ts(),
                    };
                    if need {
                        todo.push((code.clone(), ym));
                    }
                    m = m.checked_add_months(chrono::Months::new(1)).unwrap_or(m);
                    if todo.len() > 400 {
                        break;
                    }
                }
            }
        }
        if todo.is_empty() {
            return false;
        }
        if self.0.hist_busy.swap(true, Ordering::AcqRel) {
            return true;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let mut market: BTreeMap<String, String> =
                me.0.cache.lock().unwrap().quotes.iter().map(|(k, q)| (k.clone(), q.market.clone())).collect();
            for (code, ym) in todo {
                if !market.contains_key(&code)
                    && let Ok(q) = me.lookup(&code)
                {
                    market.insert(code.clone(), q.market);
                }
                let mk = market.get(&code).cloned().unwrap_or_else(|| "tse".into());
                match fetch_month(&code, &mk, &ym) {
                    Ok(rows) => {
                        let mut h = me.0.hist.lock().unwrap();
                        h.close.entry(code.clone()).or_default().extend(rows);
                        h.months.insert(format!("{code}:{ym}"), now);
                    }
                    Err(_) => break,
                }
                me.save_hist();
                // 證交所限制請求頻率
                std::thread::sleep(Duration::from_millis(1500));
            }
            me.0.hist_busy.store(false, Ordering::Release);
            me.changed();
        });
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_futures() {
        let v = serde_json::json!({"RtData": {"QuoteList": [
            {"SymbolID": "MXF-S", "CLastPrice": "38774.44", "CRefPrice": "37870.34", "CDate": "20261229", "CTime": "133315"},
            {"SymbolID": "MX5L6-F", "CLastPrice": "38831.00", "CRefPrice": "37858.00", "CDate": "20261229", "CTime": "132256"},
            {"SymbolID": "MXFA7-F", "CLastPrice": "39101.00", "CRefPrice": "37983.00", "CDate": "20261229", "CTime": "134135"},
        ]}});
        let q = parse_taifex("MXF", "小台近", &v).unwrap();
        assert_eq!(
            (q.price, q.prev, q.time.as_str(), q.market.as_str()),
            (39101.0, 37983.0, "2026-12-29 13:41", "fut")
        );
        // 夜盤過了半夜: 算到隔天
        let v = serde_json::json!({"RtData": {"QuoteList": [
            {"SymbolID": "TXF-P", "CLastPrice": "", "CRefPrice": "37870.34", "CDate": "20261228", "CTime": ""},
            {"SymbolID": "TXFA7-M", "CLastPrice": "38627.00", "CRefPrice": "37983.00", "CDate": "20261228", "CTime": "045958"},
        ]}});
        assert_eq!(parse_taifex("TXF", "台指近", &v).unwrap().time, "2026-12-29 04:59");
        assert!(parse_taifex("TXF", "台指近", &serde_json::json!({"RtData": null})).is_none());
    }

    #[test]
    fn parse_quotes_and_months() {
        let v = serde_json::json!({"msgArray": [
            {"c": "2330", "n": "台積電", "z": "2315.0000", "y": "2310.0000", "b": "2310.0000_2305.0000_", "d": "20261203", "t": "13:30:00", "ex": "tse"},
            {"c": "6488", "n": "環球晶", "z": "-", "y": "600.0000", "b": "598.0000_597.0000_", "d": "20261203", "t": "10:01:05", "ex": "otc"}
        ]});
        let q = parse_mis(&v);
        assert_eq!(
            q[0],
            Quote {
                code: "2330".into(),
                name: "台積電".into(),
                price: 2315.0,
                prev: 2310.0,
                time: "2026-12-03 13:30".into(),
                market: "tse".into()
            }
        );
        assert_eq!((q[1].price, q[1].market.as_str()), (598.0, "otc"));
        let rows = serde_json::json!([
            [
                "115/11/02",
                "41,165,068",
                "95,950,896,264",
                "2,310.00",
                "2,345.00",
                "2,310.00",
                "2,330.00",
                "-40.00",
                "298,087",
                ""
            ],
            ["115/11/03", "1", "1", "--", "--", "--", "--", "", "", ""]
        ]);
        let m = parse_month_rows(&rows);
        assert_eq!(m.len(), 1);
        assert_eq!(m["2026-11-02"], 2330.0);
    }
}
