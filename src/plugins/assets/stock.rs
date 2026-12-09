//! 證券帳戶(台股): 記每一筆買賣, 算持股(平均成本法)、未實現與已實現損益、股利
//!
//! - 交易種類: buy(買進)、sell(賣出)、init(開始記錄前就有的持股, 只記股數和成本)、
//!   stock_div(配股: 股數增加、成本不變)、cash_div(現金股利)、
//!   rebate(手續費退款: 月退的券商下單時收原價, 之後每月退; 算進已實現損益, 不用代號)
//! - 零股: 股數不必是 1000 的倍數
//! - 證券帳戶只管股票(持股、成本、損益、股利), 和銀行帳戶各記各的: 買賣、股利不會記到銀行帳戶,
//!   銀行那邊的進出由銀行帳戶自己匯入明細。「對應的銀行帳戶」(settle)只用來在收支統計
//!   把它算進「證券資產」

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::quotes::Quote;
use super::{Store, Txn, clean, finite, new_id, now, valid_date};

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
    /// 對應的銀行帳戶(id, 空的 = 沒設定): 收支統計把它算進「證券資產」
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
    /// 對應的銀行帳戶名稱(空的 = 沒設定)
    pub settle_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TradeView {
    #[serde(flatten)]
    pub trade: Trade,
    /// 賣出: 這筆的已實現損益
    #[serde(skip_serializing_if = "Option::is_none")]
    pub realized: Option<f64>,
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
        let a = st.accounts.iter().find(|a| a.id == i.settle && a.id != me).ok_or("找不到對應的銀行帳戶")?;
        if a.kind != "bank" || !a.wallets.iter().any(|w| w.cur == "TWD") {
            return Err("對應的銀行帳戶要是有台幣的銀行帳戶".into());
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
            let amount = t
                .amount
                .map(|a| finite(a, "金額"))
                .transpose()?
                .map(|a| if side == "buy" { -a.abs() } else { a.abs() })
                .unwrap_or(calc);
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
    let (fee, tax) =
        if matches!(side, "buy" | "sell") { (r2(fee), if side == "sell" { r2(tax) } else { 0.0 }) } else { (0.0, 0.0) };
    let price =
        if side == "init" && shares > 0.0 && t.cost.is_some() { r2(cost / shares * 100.0) / 100.0 } else { price };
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
    let mut list: Vec<&Trade> =
        st.trades.iter().filter(|t| t.account == account && upto.is_none_or(|u| t.date.as_str() <= u)).collect();
    // 同一天: 先買後賣(當沖), 再照輸入順序
    let rank = |s: &str| match s {
        "init" => 0,
        "buy" | "stock_div" => 1,
        "sell" => 2,
        _ => 3,
    };
    list.sort_by(|a, b| (a.date.as_str(), rank(&a.side), a.created).cmp(&(b.date.as_str(), rank(&b.side), b.created)));
    let mut r =
        Replay { pos: BTreeMap::new(), realized: 0.0, dividends: 0.0, rebates: 0.0, per_trade: BTreeMap::new() };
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
    let mut v = StockView {
        realized: r2(r.realized),
        dividends: r2(r.dividends),
        rebates: r2(r.rebates),
        ..Default::default()
    };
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
    r.pos
        .iter()
        .filter(|(_, p)| p.shares > 0.0)
        .map(|(c, p)| price(c, date).map(|x| x * p.shares).unwrap_or(p.cost))
        .sum::<f64>()
        .round()
}

pub(super) fn trade_views(st: &Store, account: &str) -> Vec<TradeView> {
    let r = replay(st, account, None).ok();
    let mut list: Vec<TradeView> = st
        .trades
        .iter()
        .filter(|t| t.account == account)
        .map(|t| TradeView { realized: r.as_ref().and_then(|r| r.per_trade.get(&t.id).copied()), trade: t.clone() })
        .collect();
    list.sort_by(|a, b| (b.trade.date.as_str(), b.trade.created).cmp(&(a.trade.date.as_str(), a.trade.created)));
    list
}

// ---- 銀行帳戶 ----

/// 證券帳戶和銀行帳戶各記各的: 舊版自動記到交割戶的交易刪掉, 連到銀行截圖的只拿掉連結
/// (改交易、刪帳戶、讀檔時呼叫)
pub(super) fn sync(st: &mut Store, account: &str) {
    let prefixes = [format!("stk-{account}-"), format!("div-{account}-")];
    let mine = |t: &Txn| t.xfer == "stock" && prefixes.iter().any(|p| t.link.starts_with(p.as_str()));
    st.txns.retain(|t| !(mine(t) && t.src == "trade"));
    for t in st.txns.iter_mut().filter(|t| mine(t)) {
        t.link.clear();
        t.xfer.clear();
    }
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
    use super::super::{Account, TxnInput, Wallet, default_categories, make_txn, next_seq};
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
        let stk = Account {
            id: "stk".into(),
            kind: "stock".into(),
            name: "統一".into(),
            wallets: vec![],
            stock: Some(StockInfo { settle: "bank".into(), ..Default::default() }),
            ..bank.clone()
        };
        Store { accounts: vec![bank, stk], categories: default_categories(), ..Default::default() }
    }

    #[allow(clippy::too_many_arguments)]
    fn add(st: &mut Store, date: &str, code: &str, side: &str, shares: f64, price: f64, fee: f64, tax: f64) -> String {
        let t = make_trade(
            "stk",
            &TradeInput {
                date: date.into(),
                code: code.into(),
                side: side.into(),
                shares,
                price,
                fee,
                tax,
                ..Default::default()
            },
            String::new(),
            "manual",
        )
        .unwrap();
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
        st.trades.push(
            make_trade(
                "stk",
                &TradeInput {
                    date: "2026-11-11".into(),
                    code: "2330".into(),
                    side: "sell".into(),
                    shares: 600.0,
                    price: 1.0,
                    ..Default::default()
                },
                String::new(),
                "manual",
            )
            .unwrap(),
        );
        assert!(replay(&st, "stk", None).is_err());
    }

    #[test]
    fn bank_account_is_independent() {
        let mut st = store();
        // 舊版留下的: 自動記的交割(刪掉)與連上的銀行截圖(留著, 拿掉連結)
        let seq = next_seq(&st, "bank", "TWD", "2026-11-04");
        let mut auto = make_txn(
            "bank",
            TxnInput {
                date: "2026-11-04".into(),
                cur: "TWD".into(),
                amount: -501.0,
                category: SETTLE.into(),
                ..Default::default()
            },
            seq,
            "trade",
        );
        auto.link = "stk-stk-2026-11-02".into();
        auto.xfer = "stock".into();
        let mut scanned = make_txn(
            "bank",
            TxnInput {
                date: "2026-11-05".into(),
                cur: "TWD".into(),
                amount: -50_071.0,
                desc: "證券款".into(),
                category: SETTLE.into(),
                ..Default::default()
            },
            seq + 1,
            "scan",
        );
        scanned.link = "stk-stk-2026-11-03".into();
        scanned.xfer = "stock".into();
        // 別的帳戶的連結不動
        let mut other = make_txn(
            "bank",
            TxnInput { date: "2026-11-06".into(), cur: "TWD".into(), amount: 9.0, ..Default::default() },
            seq + 2,
            "trade",
        );
        other.link = "stk-zzz-2026-11-06".into();
        other.xfer = "stock".into();
        st.txns = vec![auto, scanned, other];
        sync(&mut st, "stk");
        assert_eq!(st.txns.len(), 2);
        assert_eq!((st.txns[0].src.as_str(), st.txns[0].link.as_str(), st.txns[0].xfer.as_str()), ("scan", "", ""));
        assert_eq!(st.txns[0].category, SETTLE, "分類留著");
        assert_eq!(st.txns[1].link, "stk-zzz-2026-11-06");
        // 買賣、股利、退款都不會記到銀行帳戶
        add(&mut st, "2026-11-10", "0050", "buy", 1000.0, 50.0, 71.0, 0.0);
        st.trades.push(
            make_trade(
                "stk",
                &TradeInput {
                    date: "2026-11-12".into(),
                    code: "0050".into(),
                    side: "cash_div".into(),
                    amount: Some(900.0),
                    ..Default::default()
                },
                String::new(),
                "manual",
            )
            .unwrap(),
        );
        sync(&mut st, "stk");
        assert_eq!(st.txns.len(), 2);
    }

    #[test]
    fn dividends_and_init() {
        let mut st = store();
        let t = make_trade(
            "stk",
            &TradeInput {
                date: "2026-10-01".into(),
                code: "2330".into(),
                side: "init".into(),
                shares: 2000.0,
                price: 0.0,
                cost: Some(1_200_000.0),
                ..Default::default()
            },
            String::new(),
            "manual",
        )
        .unwrap();
        assert_eq!(t.price, 600.0);
        st.trades.push(t);
        st.trades.push(
            make_trade(
                "stk",
                &TradeInput {
                    date: "2026-10-15".into(),
                    code: "2330".into(),
                    side: "stock_div".into(),
                    shares: 20.0,
                    ..Default::default()
                },
                String::new(),
                "manual",
            )
            .unwrap(),
        );
        st.trades.push(
            make_trade(
                "stk",
                &TradeInput {
                    date: "2026-11-12".into(),
                    code: "2330".into(),
                    side: "cash_div".into(),
                    amount: Some(9000.0),
                    ..Default::default()
                },
                String::new(),
                "manual",
            )
            .unwrap(),
        );
        sync(&mut st, "stk");
        let r = replay(&st, "stk", None).unwrap();
        assert_eq!(r.pos["2330"].shares, 2020.0);
        assert_eq!(r.dividends, 9000.0);
        assert!(st.txns.is_empty(), "股利不記到銀行帳戶");
        let mut q = BTreeMap::new();
        q.insert(
            "2330".to_string(),
            Quote {
                code: "2330".into(),
                name: "台積電".into(),
                price: 1000.0,
                prev: 990.0,
                time: "2026-12-03 13:30".into(),
                market: "tse".into(),
            },
        );
        let v = view(&st, "stk", &q);
        assert_eq!(v.value, 2_020_000.0);
        assert_eq!(v.pnl, 820_000.0);
        assert_eq!(v.day, 20_200.0);
        assert_eq!(v.holdings[0].name, "台積電");
        assert_eq!(value_on(&st, "stk", "2026-10-10", &|_, _| Some(700.0)), 1_400_000.0);
        assert_eq!(value_on(&st, "stk", "2026-10-10", &|_, _| None), 1_200_000.0);
        // 手續費退款: 算進已實現損益
        st.trades.push(
            make_trade(
                "stk",
                &TradeInput {
                    date: "2026-12-05".into(),
                    side: "rebate".into(),
                    amount: Some(512.0),
                    note: "11 月".into(),
                    ..Default::default()
                },
                String::new(),
                "manual",
            )
            .unwrap(),
        );
        sync(&mut st, "stk");
        let v = view(&st, "stk", &q);
        assert_eq!((v.realized, v.rebates), (512.0, 512.0));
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
    }
}
