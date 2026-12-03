//! 證券帳戶(台股): 記每一筆買賣, 算持股(平均成本法)、未實現與已實現損益、股利
//!
//! - 交易種類: buy(買進)、sell(賣出)、init(開始記錄前就有的持股, 只記股數和成本)、
//!   stock_div(配股: 股數增加、成本不變)、cash_div(現金股利: 錢進交割戶)、
//!   rebate(手續費退款: 月退的券商下單時收原價, 之後每月把折扣退到交割戶; 算進已實現損益, 不用代號)
//! - 零股: 股數不必是 1000 的倍數
//! - 交割戶(一個台幣銀行帳戶): 同一天的買賣淨額 T+2 在交割戶自動記一筆(分類「證券交割」, 不算收支);
//!   交割戶已經有同樣金額的交易(之前匯入的銀行截圖)就直接連上, 不重複
//! - 現金股利: 交割戶記一筆收入(分類「股利」)

use std::collections::BTreeMap;

use chrono::Datelike;
use serde::{Deserialize, Serialize};

use super::{Store, Txn, TxnInput, clean, finite, make_txn, new_id, next_seq, now, valid_date};
use super::quotes::Quote;

pub const SETTLE: &str = "證券交割";
pub const DIVIDEND: &str = "股利";
pub const REBATE: &str = "手續費退款";
const SIDES: [&str; 6] = ["buy", "sell", "init", "stock_div", "cash_div", "rebate"];

fn one() -> f64 {
    1.0
}
fn twenty() -> f64 {
    20.0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StockInfo {
    /// 交割戶(銀行帳戶的 id, 空的 = 沒設定)
    #[serde(default)]
    pub settle: String,
    /// 手續費折扣(1 = 不打折, 0.28 = 2.8 折)
    #[serde(default = "one")]
    pub discount: f64,
    /// 整股最低手續費
    #[serde(default = "twenty")]
    pub min_fee: f64,
    /// 零股最低手續費
    #[serde(default = "one")]
    pub min_fee_odd: f64,
}

impl Default for StockInfo {
    fn default() -> Self {
        StockInfo { settle: String::new(), discount: 1.0, min_fee: 20.0, min_fee_odd: 1.0 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Trade {
    pub id: String,
    pub account: String,
    /// 成交日(現金股利: 發放日)
    pub date: String,
    /// 股票代號(例如 2330、0050、00878)
    pub code: String,
    #[serde(default)]
    pub name: String,
    pub side: String,
    /// 股數(不是張)
    #[serde(default)]
    pub shares: f64,
    /// 成交價(init: 成本均價)
    #[serde(default)]
    pub price: f64,
    #[serde(default)]
    pub fee: f64,
    /// 證券交易稅
    #[serde(default)]
    pub tax: f64,
    /// 交割金額: 正的 = 錢進來(賣出、現金股利), 負的 = 付出去(買進)
    #[serde(default)]
    pub amount: f64,
    /// init: 總成本
    #[serde(default)]
    pub cost: f64,
    #[serde(default)]
    pub note: String,
    /// "manual"、"scan"
    #[serde(default)]
    pub src: String,
    pub created: i64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct TradeInput {
    pub date: String,
    pub code: String,
    #[serde(default)]
    pub name: String,
    pub side: String,
    #[serde(default)]
    pub shares: f64,
    #[serde(default)]
    pub price: f64,
    #[serde(default)]
    pub fee: f64,
    #[serde(default)]
    pub tax: f64,
    /// 交割金額(截圖上的應收付); 沒給就用 股數 × 價格 ± 手續費、稅 算
    #[serde(default)]
    pub amount: Option<f64>,
    /// init: 總成本(沒給就用 股數 × 均價)
    #[serde(default)]
    pub cost: Option<f64>,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Holding {
    pub code: String,
    pub name: String,
    pub shares: f64,
    /// 持股成本(含買進手續費)
    pub cost: f64,
    /// 成本均價
    pub avg: f64,
    /// 現價(沒有報價就是 None, 市值用成本算)
    pub price: Option<f64>,
    /// 昨收
    pub prev: Option<f64>,
    pub value: f64,
    pub pnl: f64,
    pub pnl_pct: f64,
    /// 今天的漲跌(市值)
    pub day: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct StockView {
    pub value: f64,
    pub cost: f64,
    pub pnl: f64,
    pub pnl_pct: f64,
    pub day: f64,
    /// 已實現損益(全部, 含手續費退款)
    pub realized: f64,
    /// 手續費退款(全部)
    pub rebates: f64,
    /// 現金股利(全部)
    pub dividends: f64,
    pub holdings: Vec<Holding>,
    /// 報價時間(最新一筆)
    pub quote_time: String,
    /// 還沒有報價的代號
    pub missing: Vec<String>,
    /// 交割戶名稱(空的 = 沒設定)
    pub settle_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TradeView {
    #[serde(flatten)]
    pub trade: Trade,
    /// 賣出: 這筆的已實現損益
    #[serde(skip_serializing_if = "Option::is_none")]
    pub realized: Option<f64>,
    /// 交割戶那邊的交易
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settle: Option<SettleRef>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SettleRef {
    pub id: String,
    pub date: String,
    pub amount: f64,
    /// 銀行截圖上的金額和這天的交易加起來對不上
    pub mismatch: bool,
    /// "trade"(自動記的, 等銀行截圖)或 "scan"(銀行截圖有了)
    pub src: String,
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

pub(super) fn check_info(i: &StockInfo, st: &Store, me: &str) -> Result<StockInfo, String> {
    if !i.discount.is_finite() || i.discount <= 0.0 || i.discount > 1.0 {
        return Err("手續費折扣要在 0~1 之間(例如 2.8 折填 0.28)".into());
    }
    if !i.min_fee.is_finite() || i.min_fee < 0.0 || !i.min_fee_odd.is_finite() || i.min_fee_odd < 0.0 {
        return Err("最低手續費不對".into());
    }
    if !i.settle.is_empty() {
        let a = st.accounts.iter().find(|a| a.id == i.settle && a.id != me).ok_or("找不到交割戶")?;
        if a.kind != "bank" || !a.wallets.iter().any(|w| w.cur == "TWD") {
            return Err("交割戶要是有台幣的銀行帳戶".into());
        }
    }
    Ok(i.clone())
}

pub fn norm_code(c: &str) -> Result<String, String> {
    let c = c.trim().to_ascii_uppercase();
    if c.is_empty() || c.len() > 8 || !c.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err(format!("股票代號 '{c}' 不對"));
    }
    Ok(c)
}

/// 檢查並算出交割金額
pub(super) fn make_trade(account: &str, t: &TradeInput, name: String, src: &str) -> Result<Trade, String> {
    if !valid_date(&t.date) {
        return Err(format!("日期 '{}' 不對", t.date));
    }
    let side = t.side.trim();
    if !SIDES.contains(&side) {
        return Err(format!("不認得的交易種類 '{side}'"));
    }
    // 手續費退款: 不是哪一檔股票的
    let code = if side == "rebate" { String::new() } else { norm_code(&t.code)? };
    let shares = finite(t.shares, "股數")?;
    let price = finite(t.price, "價格")?;
    let fee = finite(t.fee, "手續費")?;
    let tax = finite(t.tax, "交易稅")?;
    if fee < 0.0 || tax < 0.0 || price < 0.0 {
        return Err("價格、手續費、稅不能是負的".into());
    }
    if shares.fract() != 0.0 || shares < 0.0 {
        return Err("股數要是整數".into());
    }
    let value = (shares * price).round();
    let (amount, cost) = match side {
        "buy" | "sell" => {
            if shares <= 0.0 || price <= 0.0 {
                return Err("股數和價格要大於 0".into());
            }
            let calc = if side == "buy" { -(value + fee) } else { value - fee - tax };
            // 截圖上的應收付金額: 正負號照買賣
            let amount = t.amount.map(|a| finite(a, "金額")).transpose()?.map(|a| if side == "buy" { -a.abs() } else { a.abs() }).unwrap_or(calc);
            (r2(amount), 0.0)
        }
        "init" => {
            if shares <= 0.0 {
                return Err("股數要大於 0".into());
            }
            let cost = t.cost.map(|c| finite(c, "成本")).transpose()?.unwrap_or(shares * price);
            if cost < 0.0 {
                return Err("成本不能是負的".into());
            }
            (0.0, r2(cost))
        }
        "stock_div" => {
            if shares <= 0.0 {
                return Err("配股股數要大於 0".into());
            }
            (0.0, 0.0)
        }
        _ => {
            let a = finite(t.amount.unwrap_or(0.0), "金額")?.abs();
            if a <= 0.0 {
                return Err(if side == "rebate" { "退款金額要大於 0" } else { "現金股利金額要大於 0" }.into());
            }
            (r2(a), 0.0)
        }
    };
    let (fee, tax) = if matches!(side, "buy" | "sell") { (r2(fee), if side == "sell" { r2(tax) } else { 0.0 }) } else { (0.0, 0.0) };
    let price = if side == "init" && shares > 0.0 && t.cost.is_some() { r2(cost / shares * 100.0) / 100.0 } else { price };
    Ok(Trade {
        id: new_id(),
        account: account.to_string(),
        date: t.date.clone(),
        code,
        name: clean(&name, 30),
        side: side.to_string(),
        shares: if matches!(side, "cash_div" | "rebate") { 0.0 } else { shares },
        price: if matches!(side, "stock_div" | "cash_div" | "rebate") { 0.0 } else { price },
        fee,
        tax,
        amount,
        cost,
        note: clean(&t.note, 200),
        src: src.to_string(),
        created: now(),
    })
}

/// 一檔股票的持股
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Pos {
    pub name: String,
    pub shares: f64,
    pub cost: f64,
}

pub(super) struct Replay {
    pub pos: BTreeMap<String, Pos>,
    pub realized: f64,
    pub dividends: f64,
    /// 手續費退款(已經算在 realized 裡)
    pub rebates: f64,
    /// 賣出那筆的已實現損益
    pub per_trade: BTreeMap<String, f64>,
}

/// 依時間先後算一遍(到 upto 那天為止, 含); 賣超過持有的股數就是錯
pub(super) fn replay(st: &Store, account: &str, upto: Option<&str>) -> Result<Replay, String> {
    let mut list: Vec<&Trade> = st.trades.iter().filter(|t| t.account == account && upto.is_none_or(|u| t.date.as_str() <= u)).collect();
    // 同一天: 先買後賣(當沖), 再照輸入順序
    let rank = |s: &str| match s {
        "init" => 0,
        "buy" | "stock_div" => 1,
        "sell" => 2,
        _ => 3,
    };
    list.sort_by(|a, b| (a.date.as_str(), rank(&a.side), a.created).cmp(&(b.date.as_str(), rank(&b.side), b.created)));
    let mut r = Replay { pos: BTreeMap::new(), realized: 0.0, dividends: 0.0, rebates: 0.0, per_trade: BTreeMap::new() };
    for t in list {
        if t.side == "rebate" {
            r.realized += t.amount;
            r.rebates += t.amount;
            continue;
        }
        let p = r.pos.entry(t.code.clone()).or_default();
        if !t.name.is_empty() {
            p.name = t.name.clone();
        }
        match t.side.as_str() {
            "buy" => {
                p.shares += t.shares;
                p.cost += -t.amount;
            }
            "init" => {
                p.shares += t.shares;
                p.cost += t.cost;
            }
            "stock_div" => p.shares += t.shares,
            "sell" => {
                if t.shares > p.shares + 1e-9 {
                    return Err(format!("{} {} 賣出 {} 股, 但那時只有 {} 股", t.date, t.code, t.shares, p.shares));
                }
                let out = if p.shares > 0.0 { p.cost * t.shares / p.shares } else { 0.0 };
                let gain = r2(t.amount - out);
                r.realized += gain;
                r.per_trade.insert(t.id.clone(), gain);
                p.shares -= t.shares;
                p.cost -= out;
                if p.shares <= 1e-9 {
                    p.shares = 0.0;
                    p.cost = 0.0;
                }
            }
            _ => r.dividends += t.amount,
        }
    }
    Ok(r)
}

/// 持有中的代號(報價用)
pub(super) fn held_codes(st: &Store) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for a in st.accounts.iter().filter(|a| a.kind == "stock") {
        if let Ok(r) = replay(st, &a.id, None) {
            for (c, p) in r.pos {
                if p.shares > 0.0 && !out.contains(&c) {
                    out.push(c);
                }
            }
        }
    }
    out
}

/// 交易過的代號與第一次交易的日期(歷史股價用)
pub(super) fn traded_codes(st: &Store, account: &str) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    for t in st.trades.iter().filter(|t| (account.is_empty() || t.account == account) && !t.code.is_empty()) {
        let e = out.entry(t.code.clone()).or_insert_with(|| t.date.clone());
        if t.date < *e {
            *e = t.date.clone();
        }
    }
    out
}

pub(super) fn view(st: &Store, account: &str, quotes: &BTreeMap<String, Quote>) -> StockView {
    let Ok(r) = replay(st, account, None) else { return StockView::default() };
    let mut v = StockView { realized: r2(r.realized), dividends: r2(r.dividends), rebates: r2(r.rebates), ..Default::default() };
    for (code, p) in r.pos.into_iter().filter(|(_, p)| p.shares > 0.0) {
        let q = quotes.get(&code);
        let price = q.map(|q| q.price).filter(|x| *x > 0.0);
        let prev = q.map(|q| q.prev).filter(|x| *x > 0.0);
        if price.is_none() {
            v.missing.push(code.clone());
        }
        if let Some(q) = q
            && q.time > v.quote_time
        {
            v.quote_time = q.time.clone();
        }
        let value = price.map(|x| p.shares * x).unwrap_or(p.cost);
        let pnl = value - p.cost;
        let day = match (price, prev) {
            (Some(x), Some(y)) => p.shares * (x - y),
            _ => 0.0,
        };
        let name = if p.name.is_empty() { q.map(|q| q.name.clone()).unwrap_or_default() } else { p.name.clone() };
        v.holdings.push(Holding {
            code,
            name,
            shares: p.shares,
            cost: r2(p.cost),
            avg: if p.shares > 0.0 { r2(p.cost / p.shares) } else { 0.0 },
            price,
            prev,
            // 市值、損益到元就好(零股 × 小數價格會有角)
            value: value.round(),
            pnl: pnl.round(),
            pnl_pct: if p.cost > 0.0 { r2(pnl / p.cost * 100.0) } else { 0.0 },
            day: r2(day),
        });
        v.value += value;
        v.cost += p.cost;
        v.day += day;
    }
    // 市值大的在前
    v.holdings.sort_by(|a, b| b.value.total_cmp(&a.value));
    v.value = v.value.round();
    v.cost = v.cost.round();
    v.pnl = v.value - v.cost;
    v.pnl_pct = if v.cost > 0.0 { r2(v.pnl / v.cost * 100.0) } else { 0.0 };
    v.day = v.day.round();
    if let Some(a) = st.accounts.iter().find(|a| a.id == account)
        && let Some(i) = &a.stock
    {
        v.settle_name = st.accounts.iter().find(|x| x.id == i.settle).map(|x| x.name.clone()).unwrap_or_default();
    }
    v
}

/// 某天的市值(走勢圖): 那天的收盤價, 沒有就用成本
pub(super) fn value_on(st: &Store, account: &str, date: &str, price: &dyn Fn(&str, &str) -> Option<f64>) -> f64 {
    let Ok(r) = replay(st, account, Some(date)) else { return 0.0 };
    r.pos.iter().filter(|(_, p)| p.shares > 0.0).map(|(c, p)| price(c, date).map(|x| x * p.shares).unwrap_or(p.cost)).sum::<f64>().round()
}

pub(super) fn trade_views(st: &Store, account: &str) -> Vec<TradeView> {
    let r = replay(st, account, None).ok();
    let mut list: Vec<TradeView> = st
        .trades
        .iter()
        .filter(|t| t.account == account)
        .map(|t| {
            let link = link_of(t);
            let settle = st.txns.iter().find(|x| x.xfer == "stock" && x.link == link).map(|x| SettleRef {
                id: x.id.clone(),
                date: x.date.clone(),
                amount: x.amount,
                mismatch: x.src != "trade" && want_amount(st, t).is_some_and(|w| (w - x.amount).abs() > 0.5),
                src: x.src.clone(),
            });
            TradeView { realized: r.as_ref().and_then(|r| r.per_trade.get(&t.id).copied()), settle, trade: t.clone() }
        })
        .collect();
    list.sort_by(|a, b| (b.trade.date.as_str(), b.trade.created).cmp(&(a.trade.date.as_str(), a.trade.created)));
    list
}

// ---- 交割戶 ----

fn link_of(t: &Trade) -> String {
    match t.side.as_str() {
        "buy" | "sell" => format!("stk-{}-{}", t.account, t.date),
        "cash_div" | "rebate" => format!("div-{}-{}", t.account, t.id),
        _ => String::new(),
    }
}

/// 這筆交易所在那組(同一天的買賣)應該交割的金額
fn want_amount(st: &Store, t: &Trade) -> Option<f64> {
    match t.side.as_str() {
        "buy" | "sell" => Some(r2(st.trades.iter().filter(|x| x.account == t.account && x.date == t.date && matches!(x.side.as_str(), "buy" | "sell")).map(|x| x.amount).sum())),
        "cash_div" | "rebate" => Some(t.amount),
        _ => None,
    }
}

/// 加 n 個工作天(不算週末; 國定假日沒算, 銀行截圖匯入時會對到正確的日期)
pub fn plus_workdays(d: &str, n: u32) -> String {
    let Ok(mut x) = chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d") else { return d.to_string() };
    let mut left = n;
    while left > 0 {
        x = x.succ_opt().unwrap_or(x);
        if x.weekday().num_days_from_monday() < 5 {
            left -= 1;
        }
    }
    x.format("%Y-%m-%d").to_string()
}

fn day_gap(a: &str, b: &str) -> i64 {
    let p = |s: &str| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok();
    match (p(a), p(b)) {
        (Some(x), Some(y)) => (y - x).num_days(),
        _ => i64::MAX / 2,
    }
}

struct Want {
    link: String,
    /// 成交日(找銀行那筆用)
    trade_date: String,
    date: String,
    amount: f64,
    desc: String,
    cat: &'static str,
}

fn names(list: &[&Trade]) -> String {
    let mut n: Vec<String> = Vec::new();
    for t in list {
        let s = if t.name.is_empty() { t.code.clone() } else { t.name.clone() };
        if !n.contains(&s) {
            n.push(s);
        }
    }
    let more = n.len() > 3;
    n.truncate(3);
    format!("{}{}", n.join("、"), if more { " 等" } else { "" })
}

/// 讓交割戶的交易和這個證券帳戶的交易一致(新增、修改、刪除交易, 或改交割戶之後都呼叫)
pub(super) fn sync(st: &mut Store, account: &str) {
    let settle = st
        .accounts
        .iter()
        .find(|a| a.id == account)
        .and_then(|a| a.stock.as_ref())
        .map(|i| i.settle.clone())
        .filter(|s| st.accounts.iter().any(|a| &a.id == s && a.wallets.iter().any(|w| w.cur == "TWD")))
        .unwrap_or_default();
    let mut wants: Vec<Want> = Vec::new();
    if !settle.is_empty() {
        let mut by_day: BTreeMap<&str, Vec<&Trade>> = BTreeMap::new();
        for t in st.trades.iter().filter(|t| t.account == account) {
            match t.side.as_str() {
                "buy" | "sell" => by_day.entry(t.date.as_str()).or_default().push(t),
                "cash_div" => wants.push(Want {
                    link: link_of(t),
                    trade_date: t.date.clone(),
                    date: t.date.clone(),
                    amount: t.amount,
                    desc: format!("股利 {}", if t.name.is_empty() { &t.code } else { &t.name }),
                    cat: DIVIDEND,
                }),
                "rebate" => wants.push(Want {
                    link: link_of(t),
                    trade_date: t.date.clone(),
                    date: t.date.clone(),
                    amount: t.amount,
                    desc: if t.note.is_empty() { REBATE.to_string() } else { format!("{REBATE} {}", t.note) },
                    cat: REBATE,
                }),
                _ => {}
            }
        }
        for (d, list) in by_day {
            let amount = r2(list.iter().map(|t| t.amount).sum());
            if amount.abs() < 0.005 {
                continue;
            }
            wants.push(Want { link: link_of(list[0]), trade_date: d.to_string(), date: plus_workdays(d, 2), amount, desc: format!("交割 {}", names(&list)), cat: SETTLE });
        }
    }
    // 不要了的: 自動記的刪掉, 銀行截圖來的留著(只拿掉連結)
    let prefixes = [format!("stk-{account}-"), format!("div-{account}-")];
    let mine = |t: &Txn| t.xfer == "stock" && prefixes.iter().any(|p| t.link.starts_with(p.as_str()));
    let keep = |t: &Txn| t.account == settle && wants.iter().any(|w| w.link == t.link);
    st.txns.retain(|t| !(mine(t) && !keep(t) && t.src == "trade"));
    for t in st.txns.iter_mut().filter(|t| mine(t) && !keep(t)) {
        t.link.clear();
        t.xfer.clear();
    }
    let has_cat = |st: &Store, c: &str| st.categories.iter().any(|x| x.name == c);
    for w in wants {
        let cat = if has_cat(st, w.cat) { w.cat.to_string() } else { String::new() };
        if let Some(t) = st.txns.iter_mut().find(|t| t.xfer == "stock" && t.link == w.link) {
            // 銀行截圖來的: 以銀行為準, 不改
            if t.src == "trade" {
                t.amount = w.amount;
                t.desc = w.desc;
                t.date = w.date;
            }
            continue;
        }
        // 交割戶已經有這筆(之前匯入的銀行截圖): 連上
        // 交割: 成交後幾天; 股利: 發放日前後; 退款: 使用者記的日期可能不準, 放寬
        let (lo, hi) = match w.cat {
            SETTLE => (0, 7),
            REBATE => (-10, 10),
            _ => (-5, 5),
        };
        let found = st
            .txns
            .iter()
            .filter(|t| t.account == settle && t.cur == "TWD" && t.link.is_empty() && (t.amount - w.amount).abs() <= 0.5)
            .filter(|t| (lo..=hi).contains(&day_gap(&w.trade_date, &t.date)))
            .min_by_key(|t| day_gap(&w.date, &t.date).abs())
            .map(|t| t.id.clone());
        if let Some(id) = found {
            let t = st.txns.iter_mut().find(|t| t.id == id).unwrap();
            t.link = w.link;
            t.xfer = "stock".into();
            if t.category.is_empty() {
                t.category = cat;
            }
            continue;
        }
        let seq = next_seq(st, &settle, "TWD", &w.date);
        let mut t = make_txn(&settle, TxnInput { date: w.date, cur: "TWD".into(), amount: w.amount, desc: w.desc, category: cat, ..Default::default() }, seq, "trade");
        t.link = w.link;
        t.xfer = "stock".into();
        st.txns.push(t);
    }
}

/// 交割戶那筆的另一邊(交易清單顯示「← 證券戶」)
pub(super) fn peer_account(t: &Txn) -> Option<String> {
    if t.xfer != "stock" {
        return None;
    }
    // stk-{account}-{date} / div-{account}-{id}; account id 是 16 個 hex
    let rest = t.link.strip_prefix("stk-").or_else(|| t.link.strip_prefix("div-"))?;
    rest.split('-').next().map(str::to_string)
}

/// 手續費估算(手動輸入時預填; 截圖上有就用截圖的)
pub fn estimate_fee(info: &StockInfo, shares: f64, price: f64) -> f64 {
    let value = shares * price;
    let odd = shares < 1000.0 || shares % 1000.0 != 0.0;
    let min = if odd { info.min_fee_odd } else { info.min_fee };
    (value * 0.001425 * info.discount).floor().max(min)
}

/// 證券交易稅: ETF(00 開頭)0.1%, 股票 0.3%
pub fn estimate_tax(code: &str, shares: f64, price: f64) -> f64 {
    let rate = if code.starts_with("00") { 0.001 } else { 0.003 };
    (shares * price * rate).floor()
}

#[cfg(test)]
mod tests {
    use super::super::{Account, Wallet, default_categories};
    use super::*;

    fn store() -> Store {
        let bank = Account {
            id: "bank".into(),
            kind: "bank".into(),
            name: "交割戶".into(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: vec![Wallet { cur: "TWD".into(), start_date: "2026-10-31".into(), start_balance: 1_000_000.0 }],
            created: 0,
            card: None,
            icon: 0,
            stock: None,
        };
        let stk = Account { id: "stk".into(), kind: "stock".into(), name: "統一".into(), wallets: vec![], stock: Some(StockInfo { settle: "bank".into(), ..Default::default() }), ..bank.clone() };
        Store { accounts: vec![bank, stk], categories: default_categories(), ..Default::default() }
    }

    #[allow(clippy::too_many_arguments)]
    fn add(st: &mut Store, date: &str, code: &str, side: &str, shares: f64, price: f64, fee: f64, tax: f64) -> String {
        let t = make_trade("stk", &TradeInput { date: date.into(), code: code.into(), side: side.into(), shares, price, fee, tax, ..Default::default() }, String::new(), "manual").unwrap();
        let id = t.id.clone();
        st.trades.push(t);
        sync(st, "stk");
        id
    }

    #[test]
    fn average_cost_and_realized() {
        let mut st = store();
        add(&mut st, "2026-11-02", "2330", "buy", 1000.0, 1000.0, 1425.0, 0.0);
        add(&mut st, "2026-11-03", "2330", "buy", 50.0, 1100.0, 78.0, 0.0); // 零股
        let sell = add(&mut st, "2026-11-10", "2330", "sell", 525.0, 1200.0, 897.0, 1890.0);
        let r = replay(&st, "stk", None).unwrap();
        let p = &r.pos["2330"];
        assert_eq!(p.shares, 525.0);
        // 成本 1,001,425 + 55,078 = 1,056,503; 賣掉一半
        assert!((p.cost - 528_251.5).abs() < 0.01);
        // 賣出 630,000 - 897 - 1,890 = 627,213; 損益 627,213 - 528,251.5
        assert!((r.per_trade[&sell] - 98_961.5).abs() < 0.01);
        // 賣超過持有
        st.trades.push(make_trade("stk", &TradeInput { date: "2026-11-11".into(), code: "2330".into(), side: "sell".into(), shares: 600.0, price: 1.0, ..Default::default() }, String::new(), "manual").unwrap());
        assert!(replay(&st, "stk", None).is_err());
    }

    #[test]
    fn settlement_nets_by_day_and_links_bank_rows() {
        let mut st = store();
        // 交割戶已經匯入過 11/04 的交割扣款
        let seq = next_seq(&st, "bank", "TWD", "2026-11-04");
        st.txns.push(make_txn("bank", TxnInput { date: "2026-11-04".into(), cur: "TWD".into(), amount: -50_071.0, desc: "證券款".into(), ..Default::default() }, seq, "scan"));
        add(&mut st, "2026-11-02", "0050", "buy", 1000.0, 50.0, 71.0, 0.0);
        let linked: Vec<&Txn> = st.txns.iter().filter(|t| t.xfer == "stock").collect();
        assert_eq!(linked.len(), 1);
        assert_eq!(linked[0].src, "scan", "連上銀行截圖那筆, 不重複");
        assert_eq!(linked[0].category, SETTLE);
        // 再買一筆 → 金額不同了; 銀行那筆不改(顯示不符)
        add(&mut st, "2026-11-02", "00878", "buy", 100.0, 20.0, 1.0, 0.0);
        let v = trade_views(&st, "stk");
        assert!(v.iter().all(|t| t.settle.as_ref().is_some_and(|s| s.mismatch)));
        // 另一天的買進: 自動記在 T+2(11/06 是週五 → 11/10 週二)
        add(&mut st, "2026-11-06", "0050", "buy", 10.0, 50.0, 1.0, 0.0);
        let auto: Vec<&Txn> = st.txns.iter().filter(|t| t.src == "trade").collect();
        assert_eq!(auto.len(), 1);
        assert_eq!((auto[0].date.as_str(), auto[0].amount, auto[0].account.as_str()), ("2026-11-10", -501.0, "bank"));
        // 刪掉那天的交易: 自動記的刪掉
        st.trades.retain(|t| t.date != "2026-11-06");
        sync(&mut st, "stk");
        assert!(st.txns.iter().all(|t| t.src != "trade"));
        // 拿掉交割戶: 銀行截圖那筆留著, 只拿掉連結
        st.accounts[1].stock.as_mut().unwrap().settle.clear();
        sync(&mut st, "stk");
        assert_eq!(st.txns.len(), 1);
        assert!(st.txns[0].link.is_empty());
    }

    #[test]
    fn dividends_and_init() {
        let mut st = store();
        let t = make_trade("stk", &TradeInput { date: "2026-10-01".into(), code: "2330".into(), side: "init".into(), shares: 2000.0, price: 0.0, cost: Some(1_200_000.0), ..Default::default() }, String::new(), "manual").unwrap();
        assert_eq!(t.price, 600.0);
        st.trades.push(t);
        st.trades.push(make_trade("stk", &TradeInput { date: "2026-10-15".into(), code: "2330".into(), side: "stock_div".into(), shares: 20.0, ..Default::default() }, String::new(), "manual").unwrap());
        st.trades.push(make_trade("stk", &TradeInput { date: "2026-11-12".into(), code: "2330".into(), side: "cash_div".into(), amount: Some(9000.0), ..Default::default() }, String::new(), "manual").unwrap());
        sync(&mut st, "stk");
        let r = replay(&st, "stk", None).unwrap();
        assert_eq!(r.pos["2330"].shares, 2020.0);
        assert_eq!(r.dividends, 9000.0);
        let d = st.txns.iter().find(|t| t.xfer == "stock").unwrap();
        assert_eq!((d.amount, d.category.as_str(), d.date.as_str()), (9000.0, DIVIDEND, "2026-11-12"));
        assert_eq!(peer_account(d).as_deref(), Some("stk"));
        let mut q = BTreeMap::new();
        q.insert("2330".to_string(), Quote { code: "2330".into(), name: "台積電".into(), price: 1000.0, prev: 990.0, time: "2026-12-03 13:30".into(), market: "tse".into() });
        let v = view(&st, "stk", &q);
        assert_eq!(v.value, 2_020_000.0);
        assert_eq!(v.pnl, 820_000.0);
        assert_eq!(v.day, 20_200.0);
        assert_eq!(v.holdings[0].name, "台積電");
        assert_eq!(value_on(&st, "stk", "2026-10-10", &|_, _| Some(700.0)), 1_400_000.0);
        assert_eq!(value_on(&st, "stk", "2026-10-10", &|_, _| None), 1_200_000.0);
        // 手續費退款: 算進已實現損益; 交割戶已經有那筆入帳(日期差幾天)就連上
        let seq = next_seq(&st, "bank", "TWD", "2026-12-10");
        st.txns.push(make_txn("bank", TxnInput { date: "2026-12-10".into(), cur: "TWD".into(), amount: 512.0, desc: "統一證券退佣".into(), ..Default::default() }, seq, "scan"));
        st.trades.push(make_trade("stk", &TradeInput { date: "2026-12-05".into(), side: "rebate".into(), amount: Some(512.0), note: "11 月".into(), ..Default::default() }, String::new(), "manual").unwrap());
        sync(&mut st, "stk");
        let v = view(&st, "stk", &q);
        assert_eq!((v.realized, v.rebates), (512.0, 512.0));
        let rb: Vec<&Txn> = st.txns.iter().filter(|t| t.amount == 512.0).collect();
        assert_eq!(rb.len(), 1);
        assert_eq!((rb[0].xfer.as_str(), rb[0].category.as_str()), ("stock", REBATE));
        assert!(traded_codes(&st, "").keys().all(|c| !c.is_empty()));
    }

    #[test]
    fn fees() {
        let i = StockInfo { discount: 0.28, ..Default::default() };
        assert_eq!(estimate_fee(&i, 1000.0, 100.0), 39.0);
        assert_eq!(estimate_fee(&i, 1000.0, 10.0), 20.0);
        assert_eq!(estimate_fee(&i, 5.0, 100.0), 1.0);
        assert_eq!(estimate_tax("2330", 1000.0, 100.0), 300.0);
        assert_eq!(estimate_tax("0050", 1000.0, 100.0), 100.0);
        assert_eq!(plus_workdays("2026-11-06", 2), "2026-11-10");
    }
}
