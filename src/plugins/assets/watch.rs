//! 自選股與到價提醒(資料存在資產的 assets.json, 報價用資產的台股報價)
//!
//! - 自選股: 自己加的代號 + 證券帳戶持有中的(自動列出, 標「持有」)
//! - 到價提醒: 漲到(≥)、跌到(≤)某個價格, 或單日漲、跌超過幾 %;
//!   預設響一次就關掉, 「每天」的每個交易日最多響一次
//! - 背景每分鐘檢查一次(盤中), 響了就推播

use chrono::Timelike;
use serde::{Deserialize, Serialize};

use super::quotes::{FUTURES, Quote, futures_open, is_future, market_open};
use super::{Shared, Store, stock};

pub const KINDS: &[&str] = &["above", "below", "up", "down"];
const MAX_WATCH: usize = 100;
const MAX_ALERTS: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Watch {
    pub code: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub added: i64,
    #[serde(default)]
    pub alerts: Vec<Alert>,
    /// 屬於哪些群組(群組 id; 一檔可以在好幾個群組)
    #[serde(default)]
    pub groups: Vec<String>,
}

/// 自選股的群組(分頁)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Group {
    pub id: String,
    pub name: String,
    /// 群組裡的順序(代號); 沒排過的照自選股的順序接在後面
    #[serde(default)]
    pub order: Vec<String>,
}

/// 照新的順序排: 列出的在前(照列的順序), 沒列到的照原本的順序接在後面
fn reorder(current: &[String], wanted: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in wanted {
        if current.contains(c) && !out.contains(c) {
            out.push(c.clone());
        }
    }
    for c in current {
        if !out.contains(c) {
            out.push(c.clone());
        }
    }
    out
}

const MAX_GROUPS: usize = 30;
const MAX_GROUP_NAME: usize = 20;

fn group_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > MAX_GROUP_NAME {
        return Err(format!("群組名稱不能是空的, 最多 {MAX_GROUP_NAME} 個字"));
    }
    Ok(n.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Alert {
    pub id: String,
    /// "above"(漲到 ≥ 價格)、"below"(跌到 ≤ 價格)、"up"(單日漲 ≥ %)、"down"(單日跌 ≥ %)
    pub kind: String,
    pub value: f64,
    /// 每天都提醒(每個交易日最多一次); 否則響一次就關掉
    #[serde(default)]
    pub repeat: bool,
    #[serde(default = "yes")]
    pub active: bool,
    /// 上次響的日期與當時的價格
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub fired: String,
    #[serde(default)]
    pub fired_price: f64,
}

fn yes() -> bool {
    true
}

impl Alert {
    /// 條件的說明(「漲到 2,100」「單日跌 3%」)
    pub fn label(&self) -> String {
        match self.kind.as_str() {
            "above" => format!("漲到 {}", fmt_price(self.value)),
            "below" => format!("跌到 {}", fmt_price(self.value)),
            "up" => format!("單日漲 {}%", fmt_price(self.value)),
            _ => format!("單日跌 {}%", fmt_price(self.value)),
        }
    }

    /// 這個報價符合條件嗎
    pub fn hit(&self, q: &Quote) -> bool {
        if q.price <= 0.0 {
            return false;
        }
        let pct = pct(q);
        match self.kind.as_str() {
            "above" => q.price >= self.value,
            "below" => q.price <= self.value,
            "up" => pct.is_some_and(|p| p >= self.value),
            "down" => pct.is_some_and(|p| p <= -self.value),
            _ => false,
        }
    }
}

fn pct(q: &Quote) -> Option<f64> {
    (q.prev > 0.0 && q.price > 0.0).then(|| (q.price - q.prev) / q.prev * 100.0)
}

pub fn fmt_price(v: f64) -> String {
    let s = format!("{v:.2}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    // 千分位
    let (int, frac) = s.split_once('.').map_or((s, ""), |(a, b)| (a, b));
    let neg = int.starts_with('-');
    let digits: Vec<char> = int.trim_start_matches('-').chars().collect();
    let mut out = String::new();
    for (i, c) in digits.iter().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(*c);
    }
    let out = if frac.is_empty() { out } else { format!("{out}.{frac}") };
    if neg { format!("-{out}") } else { out }
}

/// 網頁用的一列
#[derive(Debug, Clone, Serialize)]
pub struct WatchRow {
    pub code: String,
    pub name: String,
    pub note: String,
    /// 自己加的(可以刪); 只有持有的是 false
    pub watched: bool,
    pub held: bool,
    pub price: Option<f64>,
    pub prev: Option<f64>,
    pub change: Option<f64>,
    pub pct: Option<f64>,
    pub time: String,
    pub alerts: Vec<Alert>,
    pub groups: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchView {
    pub rows: Vec<WatchRow>,
    pub groups: Vec<Group>,
    pub market_open: bool,
    pub pending: bool,
    pub error: String,
    pub ver: u64,
}

/// 要報價的代號: 持有的 + 自選的(一起抓, 才不會一邊新、一邊舊)
pub(super) fn quote_codes(st: &Store) -> Vec<String> {
    let mut out = stock::held_codes(st);
    for w in &st.watch {
        if !out.contains(&w.code) {
            out.push(w.code.clone());
        }
    }
    out
}

/// 台北的今天(YYYY-MM-DD)
fn tw_today() -> String {
    chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap()).format("%Y-%m-%d").to_string()
}

/// 響了的提醒(推播用)
#[derive(Debug, Clone)]
pub struct Fired {
    pub code: String,
    pub name: String,
    pub alert: Alert,
    pub quote: Quote,
}

impl Fired {
    pub fn title(&self) -> String {
        format!("到價: {} {}", self.name, self.code)
    }

    pub fn body(&self) -> String {
        let mut s = format!("{} · 現價 {}", self.alert.label(), fmt_price(self.quote.price));
        if let Some(p) = pct(&self.quote) {
            s.push_str(&format!("({}{:.2}%)", if p >= 0.0 { "+" } else { "" }, p));
        }
        if !self.alert.repeat {
            s.push_str(" · 這個提醒已關閉");
        }
        s
    }
}

/// 檢查提醒(純計算, 測試用): 回傳響了的, 並更新提醒的狀態
pub(super) fn check(st: &mut Store, quotes: &std::collections::BTreeMap<String, Quote>, today: &str) -> Vec<Fired> {
    let mut out = Vec::new();
    for w in &mut st.watch {
        let Some(q) = quotes.get(&w.code) else { continue };
        // 只看今天的報價(收盤後到隔天開盤前的舊價格不要響)
        if !q.time.starts_with(today) {
            continue;
        }
        for a in w.alerts.iter_mut().filter(|a| a.active) {
            if a.repeat && a.fired == today {
                continue;
            }
            if !a.hit(q) {
                continue;
            }
            a.fired = today.to_string();
            a.fired_price = q.price;
            if !a.repeat {
                a.active = false;
            }
            let name = index_name(&w.code)
                .map(str::to_string)
                .unwrap_or_else(|| if q.name.is_empty() { w.name.clone() } else { q.name.clone() });
            out.push(Fired { code: w.code.clone(), name, alert: a.clone(), quote: q.clone() });
        }
    }
    out
}

/// 指數: 輸入中文或英文都可以; 證交所的代號是小寫的 t00(加權)、o00(櫃買)
const INDICES: &[(&str, &str, &[&str])] = &[
    ("t00", "加權指數", &["加權", "加權指數", "大盤", "台股", "taiex", "twii", "^twii", "t00", "tse"]),
    ("o00", "櫃買指數", &["櫃買", "櫃買指數", "櫃檯", "otc", "tpex", "^two", "o00"]),
];

/// 指數的簡短名稱(證交所給的是「發行量加權股價指數」)
pub fn index_name(code: &str) -> Option<&'static str> {
    INDICES
        .iter()
        .find(|(c, _, _)| *c == code)
        .map(|(_, n, _)| *n)
        .or_else(|| FUTURES.iter().find(|(c, _)| *c == code).map(|(_, n)| *n))
}

/// 期貨的別名(近月)
const FUTURE_ALIAS: &[(&str, &[&str])] = &[
    ("TXF", &["txf", "txff", "tx", "台指近", "台指期", "台指", "大台", "臺指近", "臺指期", "臺指"]),
    ("MXF", &["mxf", "mxff", "mtx", "小台近", "小台", "小台指", "小臺"]),
    ("TMF", &["tmf", "tmff", "微台近", "微台", "微台指", "微臺"]),
];

fn future_of(input: &str) -> Option<&'static str> {
    let k = input.trim().to_lowercase();
    FUTURE_ALIAS.iter().find(|(_, a)| a.contains(&k.as_str())).map(|(c, _)| *c)
}

fn norm_code(code: &str) -> Result<String, String> {
    if let Some(c) = future_of(code) {
        return Ok(c.to_string());
    }
    let k = code.trim().to_lowercase();
    if let Some((c, _, _)) = INDICES.iter().find(|(_, _, alias)| alias.contains(&k.as_str())) {
        return Ok((*c).to_string());
    }
    stock::norm_code(code)
}

impl Shared {
    /// 輸入的東西 → 代號: 指數的別名、代號, 或股票名稱(「台積電」)
    fn resolve_code(&self, input: &str) -> Result<String, String> {
        if let Ok(c) = norm_code(input) {
            return Ok(c);
        }
        if let Some(c) = self.0.names.resolve(input) {
            return Ok(c);
        }
        if self.0.names.loading() {
            return Err("股票清單還在下載, 等幾秒再試(或直接輸入代號)".into());
        }
        Err(format!("找不到「{}」; 輸入代號, 或從下面的建議選一個", input.trim()))
    }

    /// 用代號或名稱找股票(輸入框的建議); 指數也找得到
    pub fn search_stocks(&self, q: &str) -> serde_json::Value {
        let extra: Vec<super::names::Name> = INDICES
            .iter()
            .filter(|(_, _, alias)| {
                let k = q.trim().to_lowercase();
                !k.is_empty() && alias.iter().any(|a| a.starts_with(&k))
            })
            .map(|(c, n, _)| super::names::Name { code: (*c).into(), name: (*n).into(), market: "idx".into() })
            .collect();
        let k = q.trim().to_lowercase();
        let futs = FUTURE_ALIAS
            .iter()
            .filter(|(_, alias)| !k.is_empty() && alias.iter().any(|a| a.starts_with(&k)))
            .filter_map(|(c, _)| FUTURES.iter().find(|(x, _)| x == c))
            .map(|(c, n)| super::names::Name { code: (*c).into(), name: format!("{n}(期貨)"), market: "fut".into() });
        let mut results: Vec<super::names::Name> = futs.collect();
        results.extend(extra.iter().cloned());
        for n in self.0.names.search(q, &extra) {
            if !results.iter().any(|x| x.code == n.code) {
                results.push(n);
            }
        }
        serde_json::json!({ "results": results, "loading": self.0.names.loading() })
    }

    pub fn watchlist(&self) -> WatchView {
        let st = self.0.store.lock().unwrap();
        let codes = quote_codes(&st);
        let held = stock::held_codes(&st);
        let (q, error, pending) = self.0.quotes.get(&codes);
        let mut rows = Vec::new();
        let row = |code: &str, w: Option<&Watch>| {
            let qq = q.get(code);
            let price = qq.map(|x| x.price).filter(|x| *x > 0.0);
            let prev = qq.map(|x| x.prev).filter(|x| *x > 0.0);
            let name = qq.map(|x| x.name.clone()).filter(|n| !n.is_empty()).or_else(|| w.map(|w| w.name.clone()));
            WatchRow {
                code: code.to_string(),
                name: index_name(code)
                    .map(str::to_string)
                    .or(name)
                    .or_else(|| self.0.quotes.cached_name(code))
                    .unwrap_or_default(),
                note: w.map(|w| w.note.clone()).unwrap_or_default(),
                watched: w.is_some(),
                held: held.iter().any(|c| c == code),
                price,
                prev,
                change: price.zip(prev).map(|(p, y)| ((p - y) * 100.0).round() / 100.0),
                pct: qq.and_then(pct).map(|p| (p * 100.0).round() / 100.0),
                time: qq.map(|x| x.time.clone()).unwrap_or_default(),
                alerts: w.map(|w| w.alerts.clone()).unwrap_or_default(),
                groups: w.map(|w| w.groups.clone()).unwrap_or_default(),
            }
        };
        for w in &st.watch {
            rows.push(row(&w.code, Some(w)));
        }
        for c in &held {
            if !st.watch.iter().any(|w| &w.code == c) {
                rows.push(row(c, None));
            }
        }
        drop(st);
        let groups = self.0.store.lock().unwrap().watch_groups.clone();
        WatchView { rows, groups, market_open: market_open(), pending, error, ver: self.version() }
    }

    /// 加入自選股(查得到才加; 會等網路); 在某個群組的分頁加的, 也放進那個群組。
    /// 已經在自選股裡的: 有指定群組就只是加進群組
    pub fn add_watch(&self, code: &str, group: Option<&str>) -> Result<Watch, String> {
        let code = self.resolve_code(code)?;
        let group = group.filter(|g| !g.is_empty()).map(str::to_string);
        if let Some(g) = &group
            && !self.0.store.lock().unwrap().watch_groups.iter().any(|x| &x.id == g)
        {
            return Err("找不到這個群組(可能已經刪除)".into());
        }
        let existing = self.0.store.lock().unwrap().watch.iter().find(|w| w.code == code).cloned();
        if let Some(w) = existing {
            let Some(g) = group else { return Err(format!("{code} 已經在自選股裡")) };
            if w.groups.contains(&g) {
                return Err(format!("{code} 已經在這個群組裡"));
            }
            return self.edit(|st| {
                let w = st.watch.iter_mut().find(|w| w.code == code).ok_or("不在自選股裡")?;
                w.groups.push(g);
                Ok(w.clone())
            });
        }
        // 持有中的不用查(名稱快取裡有), 其他的要查得到
        let name = match self.0.quotes.cached_name(&code) {
            Some(n) if stock::held_codes(&self.0.store.lock().unwrap()).contains(&code) => n,
            _ => {
                let q = self.0.quotes.lookup(&code)?;
                index_name(&code).map_or(q.name, str::to_string)
            }
        };
        let w = Watch {
            code: code.clone(),
            name,
            note: String::new(),
            added: crate::util::now(),
            alerts: Vec::new(),
            groups: group.into_iter().collect(),
        };
        self.edit(|st| {
            if st.watch.len() >= MAX_WATCH {
                return Err(format!("自選股最多 {MAX_WATCH} 檔"));
            }
            if !st.watch.iter().any(|x| x.code == code) {
                st.watch.push(w.clone());
            }
            Ok(w)
        })
    }

    pub fn remove_watch(&self, code: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.watch.len();
            st.watch.retain(|w| w.code != code);
            if st.watch.len() == n { Err("不在自選股裡".into()) } else { Ok(()) }
        })
    }

    /// 改備註、排序(把這檔移到 index)、群組(整個換掉)。
    /// 持有但還沒加自選的: 改群組或備註時先加進自選股
    pub fn update_watch(
        &self,
        code: &str,
        note: Option<String>,
        index: Option<usize>,
        groups: Option<Vec<String>>,
    ) -> Result<(), String> {
        let name = self.0.quotes.cached_name(code).unwrap_or_default();
        self.edit(|st| {
            if !st.watch.iter().any(|w| w.code == code) {
                if !(stock::held_codes(st).iter().any(|c| c == code) && (groups.is_some() || note.is_some())) {
                    return Err("不在自選股裡".into());
                }
                st.watch.push(Watch {
                    code: code.to_string(),
                    name,
                    note: String::new(),
                    added: crate::util::now(),
                    alerts: Vec::new(),
                    groups: Vec::new(),
                });
            }
            let i = st.watch.iter().position(|w| w.code == code).ok_or("不在自選股裡")?;
            if let Some(n) = note {
                st.watch[i].note = n.trim().chars().take(200).collect();
            }
            if let Some(gs) = groups {
                let mut out: Vec<String> = Vec::new();
                for g in gs {
                    if !st.watch_groups.iter().any(|x| x.id == g) {
                        return Err("找不到這個群組(可能已經刪除)".into());
                    }
                    if !out.contains(&g) {
                        out.push(g);
                    }
                }
                st.watch[i].groups = out;
            }
            if let Some(to) = index {
                let w = st.watch.remove(i);
                st.watch.insert(to.min(st.watch.len()), w);
            }
            Ok(())
        })
    }

    pub fn add_group(&self, name: &str) -> Result<Group, String> {
        let name = group_name(name)?;
        self.edit(|st| {
            if st.watch_groups.len() >= MAX_GROUPS {
                return Err(format!("群組最多 {MAX_GROUPS} 個"));
            }
            if st.watch_groups.iter().any(|g| g.name == name) {
                return Err(format!("已經有「{name}」這個群組"));
            }
            let g = Group { id: crate::util::random_hex(6), name, order: Vec::new() };
            st.watch_groups.push(g.clone());
            Ok(g)
        })
    }

    /// 改名、排序
    pub fn update_group(
        &self,
        id: &str,
        name: Option<&str>,
        index: Option<usize>,
        order: Option<Vec<String>>,
    ) -> Result<(), String> {
        let name = name.map(group_name).transpose()?;
        self.edit(|st| {
            let i = st.watch_groups.iter().position(|g| g.id == id).ok_or("找不到這個群組")?;
            if let Some(n) = name {
                if st.watch_groups.iter().any(|g| g.name == n && g.id != id) {
                    return Err(format!("已經有「{n}」這個群組"));
                }
                st.watch_groups[i].name = n;
            }
            // 群組裡的順序(拖拉): 只留在這個群組裡的代號
            if let Some(o) = order {
                let members: Vec<String> =
                    st.watch.iter().filter(|w| w.groups.iter().any(|g| g == id)).map(|w| w.code.clone()).collect();
                st.watch_groups[i].order = reorder(&members, &o);
            }
            if let Some(to) = index {
                let g = st.watch_groups.remove(i);
                st.watch_groups.insert(to.min(st.watch_groups.len()), g);
            }
            Ok(())
        })
    }

    /// 自選股的順序(「全部」分頁拖拉): 列出的照這個順序, 沒列到的接在後面
    pub fn set_watch_order(&self, codes: &[String]) -> Result<(), String> {
        self.edit(|st| {
            let cur: Vec<String> = st.watch.iter().map(|w| w.code.clone()).collect();
            let order = reorder(&cur, codes);
            st.watch.sort_by_key(|w| order.iter().position(|c| *c == w.code).unwrap_or(usize::MAX));
            Ok(())
        })
    }

    /// 刪除群組(股票留在自選股, 只是不在這個群組)
    pub fn remove_group(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.watch_groups.len();
            st.watch_groups.retain(|g| g.id != id);
            if st.watch_groups.len() == n {
                return Err("找不到這個群組".into());
            }
            for w in &mut st.watch {
                w.groups.retain(|g| g != id);
            }
            Ok(())
        })
    }

    /// 新增提醒(持有但還沒加自選的, 先加進自選股)
    pub fn add_alert(&self, code: &str, kind: &str, value: f64, repeat: bool) -> Result<Alert, String> {
        let code = self.resolve_code(code)?;
        if !KINDS.contains(&kind) {
            return Err("提醒的種類不對".into());
        }
        if !value.is_finite() || value <= 0.0 {
            return Err("請輸入大於 0 的數字".into());
        }
        if (kind == "up" || kind == "down") && value > 10.0 {
            return Err("台股單日漲跌最多 10%".into());
        }
        let name = self.0.quotes.cached_name(&code).unwrap_or_default();
        let a = Alert {
            id: crate::util::random_hex(6),
            kind: kind.into(),
            value: (value * 100.0).round() / 100.0,
            repeat,
            active: true,
            fired: String::new(),
            fired_price: 0.0,
        };
        self.edit(|st| {
            if !st.watch.iter().any(|w| w.code == code) {
                if !stock::held_codes(st).contains(&code) {
                    return Err("先把這檔加進自選股".into());
                }
                st.watch.push(Watch {
                    code: code.clone(),
                    name,
                    note: String::new(),
                    added: crate::util::now(),
                    alerts: Vec::new(),
                    groups: Vec::new(),
                });
            }
            let w = st.watch.iter_mut().find(|w| w.code == code).ok_or("不在自選股裡")?;
            if w.alerts.len() >= MAX_ALERTS {
                return Err(format!("一檔最多 {MAX_ALERTS} 個提醒"));
            }
            w.alerts.push(a.clone());
            Ok(a)
        })
    }

    /// 開關或刪除提醒
    pub fn update_alert(&self, code: &str, id: &str, active: Option<bool>, delete: bool) -> Result<(), String> {
        self.edit(|st| {
            let w = st.watch.iter_mut().find(|w| w.code == code).ok_or("不在自選股裡")?;
            let i = w.alerts.iter().position(|a| a.id == id).ok_or("找不到這個提醒")?;
            if delete {
                w.alerts.remove(i);
            } else if let Some(on) = active {
                w.alerts[i].active = on;
                if on {
                    // 重新打開: 今天已經響過的也可以再響
                    w.alerts[i].fired.clear();
                }
            }
            Ok(())
        })
    }

    /// 背景檢查(盤中; 收盤後幾分鐘也看一次收盤價): 響了的提醒
    pub fn check_price_alerts(&self) -> Vec<Fired> {
        let tw = chrono::Utc::now().with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap());
        let after_close = (13 * 60 + 30..=13 * 60 + 50).contains(&(tw.hour() * 60 + tw.minute()));
        // 股票只在盤中(和剛收盤)看; 期貨在期貨交易時間看(含夜盤)
        let stocks = market_open() || after_close;
        if !stocks && !futures_open() {
            return Vec::new();
        }
        let codes = {
            let st = self.0.store.lock().unwrap();
            if !st.watch.iter().any(|w| w.alerts.iter().any(|a| a.active)) {
                return Vec::new();
            }
            quote_codes(&st)
        };
        // 太舊會在背景更新, 這次先用手上的(下一分鐘就是新的)
        let (mut q, _, _) = self.0.quotes.get(&codes);
        if !stocks {
            q.retain(|c, _| is_future(c));
        }
        let today = tw_today();
        let mut fired = Vec::new();
        let _ = self.edit(|st| {
            fired = check(st, &q, &today);
            if fired.is_empty() { Err(String::new()) } else { Ok(()) }
        });
        fired
    }
}

// ---------------------------------------------------------------- plugin(自己一個 App)

pub struct Stocks {
    shared: Shared,
}

impl Stocks {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

fn sign(v: f64) -> String {
    if v > 0.0 { format!("+{v:.2}") } else { format!("{v:.2}") }
}

impl crate::plugin::Plugin for Stocks {
    fn name(&self) -> &str {
        "stocks"
    }

    fn description(&self) -> &str {
        "自選股與到價提醒: 台股現價、漲跌(持有的自動列出), 漲到、跌到某個價格或單日漲跌超過幾 % 時推播"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list", "自選股的現價與漲跌"),
            ("add <代號>", "加入自選股"),
            ("remove <代號>", "從自選股移除"),
            ("alert <代號> <above|below|up|down> <數字> [daily]", "新增提醒: 漲到 / 跌到價格, 或單日漲 / 跌 %"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["remove" | "alert"] => self.shared.watchlist().rows.into_iter().map(|r| (r.code, r.name)).collect(),
            ["alert", _] => KINDS.iter().map(|k| ((*k).to_string(), String::new())).collect(),
            _ => crate::plugin::complete_from_help(&self.help(), args),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut crate::plugin::Ctx) {
        match args {
            [] | ["list"] => {
                let v = self.shared.watchlist();
                if v.rows.is_empty() {
                    ctx.info("  還沒有自選股('stocks add 2330')");
                }
                for r in v.rows {
                    let price = r.price.map(fmt_price).unwrap_or_else(|| "-".into());
                    let chg = r.pct.map(|p| format!("{}%", sign(p))).unwrap_or_default();
                    let mut line = format!("  {} {}  {price}  {chg}", r.code, r.name);
                    if r.held {
                        line.push_str("  [持有]");
                    }
                    for a in r.alerts.iter().filter(|a| a.active) {
                        line.push_str(&format!("  ⏰{}", a.label()));
                    }
                    ctx.info(line);
                }
                if !v.error.is_empty() {
                    ctx.warn(format!("  報價: {}", v.error));
                }
            }
            ["add", code] => match self.shared.add_watch(code, None) {
                Ok(w) => ctx.info(format!("stocks: 加入 {} {}", w.code, w.name)),
                Err(e) => ctx.error(e),
            },
            ["remove", code] => match self.shared.remove_watch(code) {
                Ok(()) => ctx.info(format!("stocks: 移除 {code}")),
                Err(e) => ctx.error(e),
            },
            ["alert", code, kind, value, rest @ ..] => {
                let Ok(v) = value.parse::<f64>() else {
                    ctx.error("數字不對");
                    return;
                };
                let repeat = rest.first().is_some_and(|x| *x == "daily" || *x == "每天");
                match self.shared.add_alert(code, kind, v, repeat) {
                    Ok(a) => ctx.info(format!("stocks: {code} {}{}", a.label(), if repeat { "(每天)" } else { "" })),
                    Err(e) => ctx.error(e),
                }
            }
            _ => ctx.error("用法: 輸入 'help stocks' 查看"),
        }
    }

    fn web_meta(&self) -> Option<crate::webui::WebMeta> {
        Some(crate::webui::WebMeta::new("自選股", "chart", "red"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("stocks")
    }

    fn web_card(&self) -> Option<crate::webui::Card> {
        let v = self.shared.watchlist();
        if v.rows.is_empty() {
            return Some(crate::webui::Card::new().summary("還沒有自選股"));
        }
        let alerts: usize = v.rows.iter().map(|r| r.alerts.iter().filter(|a| a.active).count()).sum();
        let mut rows: Vec<(String, String)> = v
            .rows
            .iter()
            .take(6)
            .map(|r| {
                let p = r.price.map(fmt_price).unwrap_or_else(|| "-".into());
                let c = r.pct.map(|x| format!(" ({}%)", sign(x))).unwrap_or_default();
                (format!("{} {}", r.code, r.name), format!("{p}{c}"))
            })
            .collect();
        if alerts > 0 {
            rows.push(("到價提醒".into(), format!("{alerts} 個")));
        }
        let summary = format!("{} 檔{}", v.rows.len(), if v.market_open { " · 盤中" } else { "" });
        Some(crate::webui::Card::new().summary(summary).table(rows))
    }

    fn render(&mut self, _frame: &mut ratatui::Frame, _area: ratatui::layout::Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(code: &str, price: f64, prev: f64, time: &str) -> Quote {
        Quote { code: code.into(), name: "台積電".into(), price, prev, time: time.into(), market: "tse".into() }
    }

    fn alert(kind: &str, value: f64, repeat: bool) -> Alert {
        Alert {
            id: kind.into(),
            kind: kind.into(),
            value,
            repeat,
            active: true,
            fired: String::new(),
            fired_price: 0.0,
        }
    }

    #[test]
    fn alerts_fire_once_or_daily() {
        let mut st = Store::default();
        st.watch.push(Watch {
            code: "2330".into(),
            name: "台積電".into(),
            note: String::new(),
            added: 0,
            groups: Vec::new(),
            alerts: vec![
                alert("above", 2100.0, false),
                alert("below", 2000.0, false),
                alert("up", 2.0, true),
                alert("down", 3.0, false),
            ],
        });
        let mut quotes = std::collections::BTreeMap::new();
        // 昨天的報價: 不響
        quotes.insert("2330".into(), q("2330", 2200.0, 2100.0, "2026-12-28 13:30"));
        assert!(check(&mut st, &quotes, "2026-12-29").is_empty());
        // 今天漲到 2,150(+2.38%): 漲到 2,100 與單日漲 2% 都響
        quotes.insert("2330".into(), q("2330", 2150.0, 2100.0, "2026-12-29 10:00"));
        let f = check(&mut st, &quotes, "2026-12-29");
        let ids: Vec<&str> = f.iter().map(|x| x.alert.id.as_str()).collect();
        assert_eq!(ids, ["above", "up"]);
        assert!(f[0].body().contains("已關閉"));
        assert!(f[1].body().contains("+2.38%"));
        let a = &st.watch[0].alerts;
        assert!(!a[0].active && a[2].active);
        // 同一天再檢查: 都不再響(一次的關了, 每天的今天響過了)
        assert!(check(&mut st, &quotes, "2026-12-29").is_empty());
        // 隔天又漲 2%: 每天的再響
        quotes.insert("2330".into(), q("2330", 2200.0, 2150.0, "2026-12-30 09:05"));
        assert_eq!(check(&mut st, &quotes, "2026-12-30").len(), 1);
        // 跌到 2,000 以下(-5%): 跌到、單日跌 3% 都響
        quotes.insert("2330".into(), q("2330", 1990.0, 2095.0, "2026-12-31 09:30"));
        let ids: Vec<String> = check(&mut st, &quotes, "2026-12-31").into_iter().map(|x| x.alert.id).collect();
        assert_eq!(ids, ["below", "down"]);
    }

    #[test]
    fn reorders() {
        let s = |v: &[&str]| v.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();
        assert_eq!(reorder(&s(&["a", "b", "c", "d"]), &s(&["c", "a"])), s(&["c", "a", "b", "d"]));
        // 不在裡面的、重複的不算
        assert_eq!(reorder(&s(&["a", "b"]), &s(&["x", "b", "b"])), s(&["b", "a"]));
    }

    #[test]
    fn index_aliases() {
        assert_eq!(norm_code("加權").unwrap(), "t00");
        assert_eq!(norm_code(" TAIEX ").unwrap(), "t00");
        assert_eq!(norm_code("櫃買指數").unwrap(), "o00");
        assert_eq!(norm_code("2330").unwrap(), "2330");
        assert_eq!(norm_code("00878").unwrap(), "00878");
        assert_eq!(index_name("t00"), Some("加權指數"));
        assert_eq!(norm_code("台指近").unwrap(), "TXF");
        assert_eq!(norm_code("TXFF").unwrap(), "TXF");
        assert_eq!(norm_code("小台").unwrap(), "MXF");
        assert_eq!(index_name("TXF"), Some("台指近"));
    }

    #[test]
    fn prices() {
        assert_eq!(fmt_price(2120.0), "2,120");
        assert_eq!(fmt_price(1234567.5), "1,234,567.5");
        assert_eq!(fmt_price(12.35), "12.35");
        assert_eq!(alert("down", 3.0, false).label(), "單日跌 3%");
    }
}
