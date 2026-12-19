//! 統計: 每月收支(依分類)與總資產走勢
//!
//! - 收支: 分類是「收入」的算收入(退款等負數會扣掉), 「支出」的算支出, 「不算收支」(轉帳、換匯)不算;
//!   沒有分類的依正負算進收入或支出的「(未分類)」
//! - 外幣用交易當天的匯率換成台幣(見 fx::rate_on)
//! - 總資產: 每個幣別某天的餘額 = 起始餘額 + (那天以前的交易合計 − 起始日以前的交易合計);
//!   起始日之前也用同一個式子往回推(沒有更早的交易時就是起始餘額)

use std::collections::BTreeMap;

use serde::Serialize;

use super::fx::{History, rate_on};
use super::{Account, Store, Txn, Wallet};

pub const UNCATEGORIZED: &str = "(未分類)";
/// 走勢圖最多幾個點(超過就每幾天取一點)
const MAX_POINTS: usize = 400;

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct MonthStat {
    /// YYYY-MM
    pub month: String,
    pub income: f64,
    pub expense: f64,
    /// 收入依分類(台幣)
    pub inc: BTreeMap<String, f64>,
    /// 支出依分類(台幣, 正數)
    pub exp: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Point {
    pub d: String,
    /// 總資產(台幣)
    pub v: f64,
    /// 各帳戶(依 accounts 的順序)
    pub acc: Vec<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Report {
    pub from: String,
    pub to: String,
    pub accounts: Vec<AccountRef>,
    pub months: Vec<MonthStat>,
    pub trend: Vec<Point>,
    /// 分類 → 種類(in/out/move)
    pub kinds: BTreeMap<String, String>,
    /// 沒有匯率、沒算進去的幣別
    pub missing: Vec<String>,
    /// 歷史股價還在抓(走勢圖先用成本算)
    pub stock_pending: bool,
}

/// 一筆交易(分類明細用)
#[derive(Debug, Clone, Serialize)]
pub struct Row {
    pub id: String,
    pub account: String,
    pub name: String,
    pub date: String,
    pub desc: String,
    pub category: String,
    pub amount: f64,
    pub cur: String,
    pub twd: f64,
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn parse(d: &str) -> Option<chrono::NaiveDate> {
    chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()
}

fn fmt(d: chrono::NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

/// 往前 n-1 個月的第一天(n = 12: 包含這個月共 12 個月)
fn months_back(today: chrono::NaiveDate, n: u32) -> chrono::NaiveDate {
    use chrono::Datelike;
    let total = today.year() * 12 + today.month0() as i32 - (n.max(1) as i32 - 1);
    chrono::NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap_or(today)
}

/// 交易算收入還是支出: Some((是收入, 分類名稱, 台幣正負已處理的金額))
fn classify(t: &Txn, kinds: &BTreeMap<String, String>) -> Option<(bool, String)> {
    match kinds.get(&t.category).map(String::as_str) {
        Some("in") => Some((true, t.category.clone())),
        Some("out") => Some((false, t.category.clone())),
        Some(_) => None,
        None => Some((t.amount > 0.0, UNCATEGORIZED.to_string())),
    }
}

/// 一個幣別的餘額走勢: 依日期排序的累計
struct Series<'a> {
    w: &'a Wallet,
    dates: Vec<&'a str>,
    prefix: Vec<f64>,
    at_start: f64,
}

impl<'a> Series<'a> {
    fn new(acc: &Account, w: &'a Wallet, txns: &'a [Txn]) -> Self {
        let mut mine: Vec<&Txn> = txns.iter().filter(|t| t.account == acc.id && t.cur == w.cur).collect();
        mine.sort_by(|a, b| a.date.cmp(&b.date));
        let mut sum = 0.0;
        let prefix: Vec<f64> = mine
            .iter()
            .map(|t| {
                sum += t.amount;
                sum
            })
            .collect();
        let dates: Vec<&str> = mine.iter().map(|t| t.date.as_str()).collect();
        let mut s = Series { w, dates, prefix, at_start: 0.0 };
        s.at_start = s.sum_upto(&w.start_date);
        s
    }

    /// 那天(含)以前的交易合計
    fn sum_upto(&self, d: &str) -> f64 {
        let n = self.dates.partition_point(|x| *x <= d);
        if n == 0 { 0.0 } else { self.prefix[n - 1] }
    }

    fn balance(&self, d: &str) -> f64 {
        self.w.start_balance + self.sum_upto(d) - self.at_start
    }
}

/// 證券資產: 證券帳戶與它們對應的銀行帳戶
fn stock_side(st: &Store) -> Vec<&str> {
    st.accounts
        .iter()
        .filter(|a| a.kind == "stock")
        .flat_map(|a| {
            std::iter::once(a.id.as_str()).chain(a.stock.as_ref().map(|s| s.settle.as_str()).filter(|s| !s.is_empty()))
        })
        .collect()
}

/// 帳戶在不在統計範圍: scope 是 ""(全部)、"life"(生活資產)、"stock"(證券資產); account 有給就只看那一個
pub(super) fn in_scope(st: &Store, scope: &str, account: &str) -> impl Fn(&str) -> bool {
    let stock: Vec<String> = stock_side(st).into_iter().map(String::from).collect();
    let scope = scope.to_string();
    let account = account.to_string();
    move |id: &str| {
        let side = match scope.as_str() {
            "life" => !stock.iter().any(|s| s == id),
            "stock" => stock.iter().any(|s| s == id),
            _ => true,
        };
        side && (account.is_empty() || account == id)
    }
}

/// stock_value: 證券帳戶某天的市值(台幣)
#[allow(clippy::too_many_arguments)]
pub(super) fn build(
    st: &Store,
    hist: &History,
    now: &BTreeMap<String, f64>,
    scope: &str,
    account: &str,
    months: u32,
    today: &str,
    stock_value: &dyn Fn(&str, &str) -> f64,
) -> Report {
    let kinds: BTreeMap<String, String> = st.categories.iter().map(|c| (c.name.clone(), c.kind.clone())).collect();
    let pick = in_scope(st, scope, account);
    let accs: Vec<&Account> = st.accounts.iter().filter(|a| pick(&a.id)).collect();
    let txns: Vec<&Txn> = st.txns.iter().filter(|t| accs.iter().any(|a| a.id == t.account)).collect();
    let today_d = parse(today).unwrap_or_else(|| chrono::Local::now().date_naive());
    // 範圍: 最近 n 個月(0 = 全部), 不早於最早的資料
    let earliest = accs
        .iter()
        .flat_map(|a| a.wallets.iter().map(|w| w.start_date.as_str()))
        .chain(txns.iter().map(|t| t.date.as_str()))
        .chain(st.trades.iter().filter(|t| accs.iter().any(|a| a.id == t.account)).map(|t| t.date.as_str()))
        .filter_map(parse)
        .min()
        .unwrap_or(today_d)
        .min(today_d);
    let from = if months == 0 { earliest } else { months_back(today_d, months).max(earliest.with_day_first()) };
    let mut missing: Vec<String> = Vec::new();
    let mut rate = |d: &str, cur: &str| -> Option<f64> {
        let r = rate_on(hist, now, d, cur);
        if r.is_none() && !missing.iter().any(|m| m == cur) {
            missing.push(cur.to_string());
        }
        r
    };

    // ---- 每月收支 ----
    let mut by_month: BTreeMap<String, MonthStat> = BTreeMap::new();
    let mut m = from.with_day_first();
    while m <= today_d {
        let key = m.format("%Y-%m").to_string();
        by_month.insert(key.clone(), MonthStat { month: key, ..Default::default() });
        m = m.checked_add_months(chrono::Months::new(1)).unwrap_or(today_d + chrono::Days::new(1));
    }
    for t in &txns {
        let Some(ms) = by_month.get_mut(t.date.get(..7).unwrap_or("")) else { continue };
        let Some((income, cat)) = classify(t, &kinds) else { continue };
        let Some(r) = rate(&t.date, &t.cur) else { continue };
        let twd = t.amount * r;
        if income {
            ms.income += twd;
            *ms.inc.entry(cat).or_default() += twd;
        } else {
            ms.expense -= twd;
            *ms.exp.entry(cat).or_default() -= twd;
        }
    }
    let months_out: Vec<MonthStat> = by_month
        .into_values()
        .map(|mut s| {
            s.income = r2(s.income);
            s.expense = r2(s.expense);
            s.inc.values_mut().for_each(|v| *v = r2(*v));
            s.exp.values_mut().for_each(|v| *v = r2(*v));
            s
        })
        .collect();

    // ---- 總資產走勢 ----
    let series: Vec<(usize, Series)> = accs
        .iter()
        .enumerate()
        .flat_map(|(i, a)| a.wallets.iter().map(move |w| (i, a, w)))
        .map(|(i, a, w)| (i, Series::new(a, w, &st.txns)))
        .collect();
    // 取樣的日子(太長時跳著取), 加上每個月的最後一天(網頁按月、按年畫時用月底的值), 最後是今天
    let days = (today_d - from).num_days().max(0) as usize + 1;
    let step = days.div_ceil(MAX_POINTS).max(1);
    let mut dates: Vec<chrono::NaiveDate> =
        (0..days).step_by(step).map(|i| from + chrono::Days::new(i as u64)).collect();
    let mut m = from.with_day_first();
    while let Some(next) = m.checked_add_months(chrono::Months::new(1)) {
        let end = next.pred_opt().unwrap_or(next);
        if end >= today_d {
            break;
        }
        if end >= from {
            dates.push(end);
        }
        m = next;
    }
    dates.push(today_d);
    dates.sort();
    dates.dedup();
    let mut trend = Vec::new();
    for d in dates {
        let ds = fmt(d);
        let mut acc = vec![0.0; accs.len()];
        for (ai, s) in &series {
            if let Some(r) = rate(&ds, &s.w.cur) {
                acc[*ai] += s.balance(&ds) * r;
            }
        }
        for (ai, a) in accs.iter().enumerate().filter(|(_, a)| a.kind == "stock") {
            acc[ai] += stock_value(&a.id, &ds);
        }
        let v = r2(acc.iter().sum());
        trend.push(Point { d: ds, v, acc: acc.into_iter().map(r2).collect() });
    }

    Report {
        from: fmt(from),
        to: today.to_string(),
        accounts: accs.iter().map(|a| AccountRef { id: a.id.clone(), name: a.name.clone() }).collect(),
        months: months_out,
        trend,
        kinds,
        missing,
        stock_pending: false,
    }
}

/// 某個月(或整段範圍)某個分類的交易, 金額大的在前
#[allow(clippy::too_many_arguments)]
pub(super) fn rows(
    st: &Store,
    hist: &History,
    now: &BTreeMap<String, f64>,
    scope: &str,
    account: &str,
    month: &str,
    from: &str,
    cat: &str,
    income: bool,
) -> Vec<Row> {
    let pick = in_scope(st, scope, account);
    let kinds: BTreeMap<String, String> = st.categories.iter().map(|c| (c.name.clone(), c.kind.clone())).collect();
    let name = |id: &str| st.accounts.iter().find(|a| a.id == id).map(|a| a.name.clone()).unwrap_or_default();
    let mut out: Vec<Row> = st
        .txns
        .iter()
        .filter(|t| pick(&t.account))
        // month 可以是 YYYY-MM 或 YYYY(每年的圖表); 都還要在期間內(年的頭尾可能只算到一部分的月份)
        .filter(|t| t.date.as_str() >= from && t.date.starts_with(month))
        .filter(|t| classify(t, &kinds).is_some_and(|(inc, c)| inc == income && c == cat))
        .filter_map(|t| {
            let r = rate_on(hist, now, &t.date, &t.cur)?;
            Some(Row {
                id: t.id.clone(),
                account: t.account.clone(),
                name: name(&t.account),
                date: t.date.clone(),
                desc: t.desc.clone(),
                category: t.category.clone(),
                amount: t.amount,
                cur: t.cur.clone(),
                twd: r2(t.amount * r),
            })
        })
        .collect();
    out.sort_by(|a, b| b.twd.abs().total_cmp(&a.twd.abs()).then(b.date.cmp(&a.date)));
    out.truncate(300);
    out
}

trait FirstDay {
    fn with_day_first(self) -> Self;
}

impl FirstDay for chrono::NaiveDate {
    fn with_day_first(self) -> Self {
        use chrono::Datelike;
        self.with_day(1).unwrap_or(self)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{TxnInput, default_categories, make_txn};
    use super::*;

    fn store() -> Store {
        let acc = |id: &str, ws: Vec<Wallet>| Account {
            id: id.into(),
            kind: "bank".into(),
            name: id.to_uppercase(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: ws,
            created: 0,
            card: None,
            icon: 0,
            stock: None,
        };
        let w = |cur: &str, d: &str, b: f64| Wallet { cur: cur.into(), start_date: d.into(), start_balance: b };
        let mut st = Store {
            accounts: vec![
                acc("a", vec![w("TWD", "2026-10-15", 1000.0)]),
                acc("b", vec![w("USD", "2026-11-01", 100.0)]),
            ],
            categories: default_categories(),
            ..Default::default()
        };
        let t = |acc: &str, cur: &str, d: &str, amount: f64, cat: &str| {
            make_txn(
                acc,
                TxnInput { date: d.into(), cur: cur.into(), amount, category: cat.into(), ..Default::default() },
                0,
                "manual",
            )
        };
        st.txns = vec![
            t("a", "TWD", "2026-10-20", 5000.0, "薪水"),
            t("a", "TWD", "2026-10-25", -300.0, "餐飲"),
            t("a", "TWD", "2026-11-03", -200.0, "餐飲"),
            t("a", "TWD", "2026-11-04", 50.0, "餐飲"), // 退款
            t("a", "TWD", "2026-11-05", -1000.0, "轉帳"),
            t("a", "TWD", "2026-11-06", -99.0, ""),
            t("b", "USD", "2026-11-10", 2.0, "利息"),
            t("a", "TWD", "2026-10-10", -10.0, "餐飲"), // 起始日之前
        ];
        st
    }

    #[test]
    fn monthly_and_trend() {
        let st = store();
        let mut hist = History::new();
        hist.insert("2026-11-01".into(), BTreeMap::from([("USD".to_string(), 30.0)]));
        let now = BTreeMap::from([("USD".to_string(), 32.0)]);
        let r = build(&st, &hist, &now, "", "", 3, "2026-11-30", &|_, _| 0.0);
        assert_eq!(r.months.iter().map(|m| m.month.as_str()).collect::<Vec<_>>(), vec!["2026-10", "2026-11"]);
        let oct = &r.months[0];
        assert_eq!((oct.income, oct.expense), (5000.0, 310.0));
        let nov = &r.months[1];
        // 餐飲 200 − 退款 50; 轉帳不算; 未分類 99; 利息 2 USD × 30
        assert_eq!(nov.exp.get("餐飲"), Some(&150.0));
        assert_eq!(nov.exp.get(UNCATEGORIZED), Some(&99.0));
        assert_eq!((nov.income, nov.expense), (60.0, 249.0));
        // 走勢: 從 10/10(最早的資料)開始
        assert_eq!(r.from, "2026-10-01");
        let at = |d: &str| r.trend.iter().find(|p| p.d == d).unwrap();
        // 起始日 10/15 之前往回推: 10/12 已經過了 10/10 那筆 → 1000; 10/09 還沒 → 1010
        assert_eq!(at("2026-10-12").acc[0], 1000.0);
        assert_eq!(at("2026-10-09").acc[0], 1010.0);
        assert_eq!(at("2026-10-31").acc[0], 5700.0);
        // USD 100 + 2, 匯率 30
        assert_eq!(at("2026-11-30").acc[1], 3060.0);
        assert_eq!(r.trend.last().unwrap().v, 5700.0 - 200.0 + 50.0 - 1000.0 - 99.0 + 3060.0);
        // 分類明細
        let rows = rows(&st, &hist, &now, "", "", "2026-11", "", "餐飲", false);
        assert_eq!(rows.iter().map(|x| x.amount).collect::<Vec<_>>(), vec![-200.0, 50.0]);
        let rows2 = super::rows(&st, &hist, &now, "", "b", "", "2026-01-01", "利息", true);
        assert_eq!((rows2.len(), rows2[0].twd), (1, 60.0));
        // 每年的圖表: month 是年份; 期間開始(11/1)之前的不算
        let year = super::rows(&st, &hist, &now, "", "", "2026", "2026-11-01", "餐飲", false);
        assert_eq!(year.len(), 2);
        assert!(super::rows(&st, &hist, &now, "", "", "2026", "2026-12-01", "餐飲", false).is_empty());
    }

    #[test]
    fn long_range_is_sampled() {
        let st = store();
        let r = build(&st, &History::new(), &BTreeMap::new(), "", "a", 0, "2029-12-31", &|_, _| 0.0);
        // 取樣的點 + 每個月底(2026-10 ~ 2029-11 共 38 個) + 今天
        assert!(r.trend.len() <= MAX_POINTS + 38 + 1);
        assert_eq!(r.trend.last().unwrap().d, "2029-12-31");
        // 每個月底都有, 而且照日期排
        for m in ["2026-10-31", "2027-02-28", "2028-02-29", "2029-11-30"] {
            assert!(r.trend.iter().any(|p| p.d == m), "{m}");
        }
        assert!(r.trend.windows(2).all(|w| w[0].d < w[1].d));
        assert_eq!(months_back(parse("2026-03-15").unwrap(), 6), parse("2025-10-01").unwrap());
    }

    #[test]
    fn life_and_stock_scopes() {
        let mut st = store();
        // b 是對應的銀行帳戶, s 是證券帳戶
        let mut s = st.accounts[0].clone();
        s.id = "s".into();
        s.kind = "stock".into();
        s.wallets.clear();
        s.stock = Some(super::super::stock::StockInfo { settle: "b".into(), ..Default::default() });
        st.accounts.push(s);
        let ids = |scope: &str, acc: &str| {
            let r = build(
                &st,
                &History::new(),
                &BTreeMap::from([("USD".to_string(), 30.0)]),
                scope,
                acc,
                0,
                "2026-11-30",
                &|_, _| 0.0,
            );
            r.accounts.into_iter().map(|a| a.id).collect::<Vec<_>>()
        };
        assert_eq!(ids("", ""), vec!["a", "b", "s"]);
        assert_eq!(ids("life", ""), vec!["a"]);
        assert_eq!(ids("stock", ""), vec!["b", "s"]);
        assert_eq!(ids("stock", "b"), vec!["b"]);
        assert!(ids("life", "b").is_empty());
        let now = BTreeMap::from([("USD".to_string(), 30.0)]);
        assert_eq!(rows(&st, &History::new(), &now, "life", "", "", "2026-01-01", "利息", true).len(), 0);
        assert_eq!(rows(&st, &History::new(), &now, "stock", "", "", "2026-01-01", "利息", true).len(), 1);
    }
}
