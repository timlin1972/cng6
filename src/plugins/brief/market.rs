//! 早報的市場資料: 台指近(期交所, 日盤與夜盤)、加權指數(證交所)、美股(Yahoo Finance)
//!
//! 都是公開、不用帳號的資料; 每一項各自抓, 一項失敗不影響別項

use std::time::Duration;

use serde::{Deserialize, Serialize};

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .user_agent("Mozilla/5.0 (cng6)")
        .build()
        .new_agent()
}

fn num(s: &str) -> Option<f64> {
    s.trim().replace(',', "").parse::<f64>().ok().filter(|x| x.is_finite())
}

fn pos(s: &str) -> Option<f64> {
    num(s).filter(|x| *x > 0.0)
}

/// 台指期一盤(日盤或夜盤)的結果
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Session {
    /// "day" 或 "night"
    pub kind: String,
    /// 合約(例如 "2027/01")
    pub contract: String,
    /// 交易日 YYYY-MM-DD(夜盤是開盤那天)
    pub date: String,
    /// 最後成交時間 HH:MM
    pub time: String,
    pub price: f64,
    /// 參考價(前一盤的結算)
    pub prev: f64,
    pub change: f64,
    pub pct: f64,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub volume: Option<u64>,
}

/// 月份代碼: A~L 是 1~12 月, 後面一碼是年份的個位數
fn contract_of(symbol: &str, date: &str) -> String {
    let b = symbol.as_bytes();
    if b.len() < 5 {
        return String::new();
    }
    let (m, y) = (b[3], b[4]);
    if !(b'A'..=b'L').contains(&m) || !y.is_ascii_digit() {
        return String::new();
    }
    let month = u32::from(m - b'A') + 1;
    let digit = i32::from(y - b'0');
    // 交易日的年份附近, 個位數一樣的那一年(跨年時是明年)
    let base: i32 = date.get(..4).and_then(|s| s.parse().ok()).unwrap_or(2026);
    let year = (base - 1..=base + 9).find(|x| x.rem_euclid(10) == digit).unwrap_or(base);
    format!("{year}/{month:02}")
}

/// 期交所的回應 → 近月月合約(週選、現貨不算)
pub fn parse_session(cid: &str, kind: &str, v: &serde_json::Value) -> Option<Session> {
    let list = v["RtData"]["QuoteList"].as_array()?;
    let q = list.iter().find(|q| {
        let id = q["SymbolID"].as_str().unwrap_or("");
        let (sym, _) = id.split_once('-').unwrap_or((id, ""));
        sym.len() == cid.len() + 2 && sym.starts_with(cid)
    })?;
    let s = |k: &str| q[k].as_str().unwrap_or("").to_string();
    let prev = pos(&s("CRefPrice"))?;
    let price = pos(&s("CLastPrice"))?;
    let d = s("CDate");
    let date = if d.len() == 8 { format!("{}-{}-{}", &d[..4], &d[4..6], &d[6..]) } else { String::new() };
    let t = s("CTime");
    let time = if t.len() >= 4 { format!("{}:{}", &t[..2], &t[2..4]) } else { String::new() };
    let change = price - prev;
    Some(Session {
        kind: kind.into(),
        contract: contract_of(&s("SymbolID"), &date),
        date,
        time,
        price,
        prev,
        change,
        pct: change / prev * 100.0,
        open: pos(&s("COpenPrice")),
        high: pos(&s("CHighPrice")),
        low: pos(&s("CLowPrice")),
        volume: s("CTotalVolume").trim().parse().ok().filter(|v| *v > 0),
    })
}

fn fetch_session(cid: &str, night: bool) -> Result<Option<Session>, String> {
    let body = serde_json::json!({
        "MarketType": if night { "1" } else { "0" }, "SymbolType": "F", "KindID": "1", "CID": cid,
        "ExpireMonth": "", "RowSize": "全部", "PageNo": "", "SortColumn": "", "AscDesc": "A",
    });
    let mut res = agent()
        .post("https://mis.taifex.com.tw/futures/api/getQuoteList")
        .send_json(&body)
        .map_err(|e| format!("連不到期交所: {e}"))?;
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("期交所回應看不懂: {e}"))?;
    Ok(parse_session(cid, if night { "night" } else { "day" }, &v))
}

/// 台指近: 最近的日盤和夜盤
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Txf {
    pub day: Option<Session>,
    pub night: Option<Session>,
    /// 加權指數最近的收盤
    pub taiex: Option<Index>,
    /// 最新的台指近(夜盤比日盤新就用夜盤)減加權收盤: 正價差 > 0
    pub basis: Option<f64>,
    pub error: String,
}

impl Txf {
    /// 最新的一盤(夜盤的日期 >= 日盤的日期就是夜盤比較新)
    pub fn latest(&self) -> Option<&Session> {
        match (&self.day, &self.night) {
            (Some(d), Some(n)) => Some(if n.date >= d.date { n } else { d }),
            (d, n) => d.as_ref().or(n.as_ref()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Index {
    pub name: String,
    /// 美股: "index"(指數)、"stock"(重要個股)、"macro"(恐慌指數、殖利率、匯率)
    #[serde(default)]
    pub group: String,
    pub date: String,
    pub price: f64,
    pub change: f64,
    pub pct: f64,
}

/// 加權指數(證交所即時行情 API 的 t00; 收盤後是收盤價)
fn fetch_taiex() -> Result<Index, String> {
    let url = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=tse_t00.tw&json=1&delay=0";
    let mut res = agent().get(url).call().map_err(|e| format!("連不到證交所: {e}"))?;
    let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("證交所回應看不懂: {e}"))?;
    parse_taiex(&v).ok_or_else(|| "證交所沒有加權指數".into())
}

pub fn parse_taiex(v: &serde_json::Value) -> Option<Index> {
    let m = v["msgArray"].as_array()?.first()?;
    let s = |k: &str| m[k].as_str().unwrap_or("").to_string();
    let prev = pos(&s("y"))?;
    let price = pos(&s("z"))?;
    let d = s("d");
    let date = if d.len() == 8 { format!("{}-{}-{}", &d[..4], &d[4..6], &d[6..]) } else { String::new() };
    Some(Index {
        name: "加權指數".into(),
        group: String::new(),
        date,
        price,
        change: price - prev,
        pct: (price - prev) / prev * 100.0,
    })
}

pub fn fetch_txf() -> Txf {
    let mut t = Txf::default();
    let mut errs = Vec::new();
    match fetch_session("TXF", false) {
        Ok(s) => t.day = s,
        Err(e) => errs.push(e),
    }
    match fetch_session("TXF", true) {
        Ok(s) => t.night = s,
        Err(e) => errs.push(e),
    }
    match fetch_taiex() {
        Ok(i) => t.taiex = Some(i),
        Err(e) => errs.push(e),
    }
    if let (Some(s), Some(i)) = (t.latest(), &t.taiex) {
        t.basis = Some(s.price - i.price);
    }
    if t.day.is_none() && t.night.is_none() && errs.is_empty() {
        errs.push("期交所沒有台指近的報價".into());
    }
    t.error = errs.join("; ");
    t
}

/// 美股(前一個交易日收盤): 代號、名稱、分類
pub const US: &[(&str, &str, &str)] = &[
    ("^DJI", "道瓊", "index"),
    ("^GSPC", "S&P 500", "index"),
    ("^IXIC", "那斯達克", "index"),
    ("^SOX", "費城半導體", "index"),
    ("TSM", "台積電 ADR", "stock"),
    ("NVDA", "輝達", "stock"),
    ("AAPL", "蘋果", "stock"),
    ("MSFT", "微軟", "stock"),
    ("GOOGL", "Google", "stock"),
    ("AMZN", "亞馬遜", "stock"),
    ("META", "Meta", "stock"),
    ("TSLA", "特斯拉", "stock"),
    ("AVGO", "博通", "stock"),
    ("AMD", "AMD", "stock"),
    ("^VIX", "VIX 恐慌指數", "macro"),
    ("^TNX", "美國10年期公債殖利率", "macro"),
    ("TWD=X", "美元/台幣", "macro"),
];

/// Yahoo 的日線 → 最後一天收盤和前一天比
pub fn parse_yahoo(name: &str, group: &str, v: &serde_json::Value) -> Option<Index> {
    let r = v["chart"]["result"].as_array()?.first()?;
    let ts = r["timestamp"].as_array()?;
    let close = r["indicators"]["quote"].as_array()?.first()?["close"].as_array()?;
    let pts: Vec<(i64, f64)> =
        ts.iter().zip(close).filter_map(|(t, c)| Some((t.as_i64()?, c.as_f64().filter(|x| *x > 0.0)?))).collect();
    let [.., (_, p0), (t1, p1)] = pts[..] else { return None };
    // 美東時間的日期(收盤在台灣是隔天清晨)
    let off = r["meta"]["gmtoffset"].as_i64().unwrap_or(-5 * 3600);
    let date =
        chrono::DateTime::from_timestamp(t1 + off, 0).map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default();
    Some(Index {
        name: name.into(),
        group: group.into(),
        date,
        price: p1,
        change: p1 - p0,
        pct: (p1 - p0) / p0 * 100.0,
    })
}

/// 同時抓(17 個, 一個一個抓太慢)
pub fn fetch_us() -> (Vec<Index>, String) {
    let a = agent();
    let results: Vec<Option<Index>> = std::thread::scope(|sc| {
        let hs: Vec<_> = US
            .iter()
            .map(|(sym, name, group)| {
                let a = a.clone();
                sc.spawn(move || {
                    let url = format!(
                        "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=5d&interval=1d",
                        sym.replace('^', "%5E").replace('=', "%3D")
                    );
                    let v = a
                        .get(&url)
                        .call()
                        .ok()
                        .and_then(|mut res| res.body_mut().read_to_string().ok())
                        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())?;
                    parse_yahoo(name, group, &v)
                })
            })
            .collect();
        hs.into_iter().map(|h| h.join().ok().flatten()).collect()
    });
    let missing: Vec<&str> = US.iter().zip(&results).filter(|(_, r)| r.is_none()).map(|((_, n, _), _)| *n).collect();
    let err =
        if missing.is_empty() { String::new() } else { format!("Yahoo Finance 沒有回應: {}", missing.join("、")) };
    (results.into_iter().flatten().collect(), err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sessions() {
        let v = json!({"RtData": {"QuoteList": [
            {"SymbolID": "TXF-P", "CLastPrice": "", "CRefPrice": "37870.34"},
            {"SymbolID": "TXFA7-M", "CLastPrice": "39250.00", "CRefPrice": "39101.00", "CHighPrice": "39300.00",
             "CLowPrice": "38950.00", "COpenPrice": "39080.00", "CTotalVolume": "61234", "CDate": "20261229", "CTime": "045958"},
            {"SymbolID": "TXFB7-M", "CLastPrice": "39300.00", "CRefPrice": "39155.00", "CDate": "20261229", "CTime": "045958"},
        ]}});
        let s = parse_session("TXF", "night", &v).unwrap();
        assert_eq!((s.contract.as_str(), s.date.as_str(), s.time.as_str()), ("2027/01", "2026-12-29", "04:59"));
        assert_eq!((s.change, s.high, s.volume), (149.0, Some(39300.0), Some(61234)));
        assert!((s.pct - 0.381).abs() < 0.001);
        assert_eq!(contract_of("TXFL6-F", "2026-12-01"), "2026/12");
        assert!(parse_session("TXF", "day", &json!({"RtData": null})).is_none());

        let day = Session { date: "2026-12-29".into(), price: 39101.0, ..Session::default() };
        let t = Txf { day: Some(day.clone()), night: Some(s.clone()), ..Txf::default() };
        assert_eq!(t.latest().unwrap().kind, "night");
        // 日盤開了以後(日期比夜盤新): 用日盤
        let t = Txf { day: Some(Session { date: "2026-12-30".into(), ..day }), night: Some(s), ..Txf::default() };
        assert_eq!(t.latest().unwrap().date, "2026-12-30");
    }

    #[test]
    fn yahoo() {
        let v = json!({"chart": {"result": [{
            "meta": {"gmtoffset": -18000},
            "timestamp": [1798381800, 1798468200, 1798554600],
            "indicators": {"quote": [{"close": [100.0, 110.0, null]}]}
        }]}});
        let i = parse_yahoo("費城半導體", "index", &v).unwrap();
        assert_eq!((i.price, i.change, i.date.as_str()), (110.0, 10.0, "2026-12-28"));
        assert!(parse_yahoo("x", "index", &json!({"chart": {"result": []}})).is_none());
    }
}
