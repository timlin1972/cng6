//! 信用卡: 欠款記成負的餘額(總資產自動扣掉), 刷卡是負的、退款和繳款是正的
//!
//! - 結帳日、繳款截止日: 算出上期帳單(結帳日那天的欠款)、已經繳了多少、還剩多少、離截止日幾天
//! - 本期消費: 上次結帳日之後的刷卡(扣掉退款, 不含繳款)
//! - 繳款: 分類是「信用卡繳款」, 或是轉帳的轉入那邊

use chrono::Datelike;
use serde::{Deserialize, Serialize};

use super::{Account, Store, Txn, Wallet};

pub const PAYMENT: &str = "信用卡繳款";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct CardInfo {
    /// 每月結帳日(1~31; 月份沒有這天就用月底)
    pub statement_day: u32,
    /// 每月繳款截止日
    pub due_day: u32,
    /// 信用額度(0 = 沒填)
    #[serde(default)]
    pub limit: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CardView {
    pub cur: String,
    /// 目前欠款(正數)
    pub owed: f64,
    /// 上次結帳日
    pub statement_date: String,
    /// 這期帳單的繳款截止日
    pub due_date: String,
    /// 上期帳單金額(結帳日那天的欠款)
    pub statement_owed: f64,
    /// 結帳日之後繳了多少
    pub paid: f64,
    /// 上期帳單還沒繳的
    pub remaining: f64,
    /// 離截止日幾天(負數 = 已經過了)
    pub days_left: i64,
    /// 本期(結帳日之後)的消費
    pub cycle_spend: f64,
    /// 可用額度(有填額度時)
    pub available: Option<f64>,
}

pub fn check(c: &CardInfo) -> Result<CardInfo, String> {
    if !(1..=31).contains(&c.statement_day) || !(1..=31).contains(&c.due_day) {
        return Err("結帳日和繳款截止日要是 1~31".into());
    }
    if !c.limit.is_finite() || c.limit < 0.0 {
        return Err("額度不對".into());
    }
    Ok(CardInfo { statement_day: c.statement_day, due_day: c.due_day, limit: (c.limit * 100.0).round() / 100.0 })
}

/// 那個月的第 day 天(沒有就月底)
fn day_in(y: i32, m: u32, day: u32) -> chrono::NaiveDate {
    let mut d = day;
    loop {
        if let Some(x) = chrono::NaiveDate::from_ymd_opt(y, m, d) {
            return x;
        }
        d -= 1;
    }
}

fn add_month(y: i32, m: u32, n: i32) -> (i32, u32) {
    let t = y * 12 + m as i32 - 1 + n;
    (t.div_euclid(12), t.rem_euclid(12) as u32 + 1)
}

/// 最近一次(不晚於今天)的結帳日, 與它對應的繳款截止日
pub fn cycle(info: &CardInfo, today: chrono::NaiveDate) -> (chrono::NaiveDate, chrono::NaiveDate) {
    let this = day_in(today.year(), today.month(), info.statement_day);
    let st = if this <= today {
        this
    } else {
        let (y, m) = add_month(today.year(), today.month(), -1);
        day_in(y, m, info.statement_day)
    };
    // 截止日在結帳日之後: 同一個月(截止日比結帳日大)或下個月
    let (y, m) =
        if info.due_day > info.statement_day { (st.year(), st.month()) } else { add_month(st.year(), st.month(), 1) };
    (st, day_in(y, m, info.due_day))
}

/// 某天結束時的餘額(起始日之前往回推)
pub(super) fn balance_on(st: &Store, acc: &Account, w: &Wallet, d: &str) -> f64 {
    let sum = |upto: &str| {
        st.txns
            .iter()
            .filter(|t| t.account == acc.id && t.cur == w.cur && t.date.as_str() <= upto)
            .map(|t| t.amount)
            .sum::<f64>()
    };
    w.start_balance + sum(d) - sum(&w.start_date)
}

fn is_payment(t: &Txn) -> bool {
    t.amount > 0.0 && (t.category == PAYMENT || t.xfer == "in")
}

pub(super) fn view(st: &Store, acc: &Account, today: &str) -> Option<CardView> {
    let info = acc.card.as_ref()?;
    let w = acc.wallets.iter().find(|w| w.cur == "TWD").or_else(|| acc.wallets.first())?;
    let t = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").ok()?;
    let (sd, due) = cycle(info, t);
    let sds = sd.format("%Y-%m-%d").to_string();
    let r2 = |x: f64| (x * 100.0).round() / 100.0;
    let owed = -balance_on(st, acc, w, today);
    let statement_owed = (-balance_on(st, acc, w, &sds)).max(0.0);
    let after: Vec<&Txn> = st
        .txns
        .iter()
        .filter(|x| x.account == acc.id && x.cur == w.cur && x.date > sds && x.date.as_str() <= today)
        .collect();
    let paid: f64 = after.iter().filter(|x| is_payment(x)).map(|x| x.amount).sum();
    let cycle_spend: f64 = -after.iter().filter(|x| !is_payment(x)).map(|x| x.amount).sum::<f64>();
    Some(CardView {
        cur: w.cur.clone(),
        owed: r2(owed),
        statement_date: sds,
        due_date: due.format("%Y-%m-%d").to_string(),
        statement_owed: r2(statement_owed),
        paid: r2(paid),
        remaining: r2((statement_owed - paid).max(0.0)),
        days_left: (due - t).num_days(),
        cycle_spend: r2(cycle_spend),
        available: (info.limit > 0.0).then(|| r2(info.limit - owed)),
    })
}

#[cfg(test)]
mod tests {
    use super::super::{TxnInput, default_categories, make_txn};
    use super::*;

    fn d(s: &str) -> chrono::NaiveDate {
        chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn cycles() {
        let c = |s, du| CardInfo { statement_day: s, due_day: du, limit: 0.0 };
        // 結帳 5 號、繳款 20 號
        assert_eq!(cycle(&c(5, 20), d("2026-12-03")), (d("2026-11-05"), d("2026-11-20")));
        assert_eq!(cycle(&c(5, 20), d("2026-12-05")), (d("2026-12-05"), d("2026-12-20")));
        // 結帳 25 號、繳款隔月 10 號
        assert_eq!(cycle(&c(25, 10), d("2026-12-03")), (d("2026-11-25"), d("2026-12-10")));
        // 31 號結帳: 2 月用月底
        assert_eq!(cycle(&c(31, 15), d("2026-03-10")), (d("2026-02-28"), d("2026-03-15")));
        assert!(check(&c(0, 10)).is_err());
    }

    #[test]
    fn card_view() {
        let acc = Account {
            id: "c".into(),
            kind: "card".into(),
            name: "卡".into(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: vec![Wallet { cur: "TWD".into(), start_date: "2026-10-31".into(), start_balance: -1000.0 }],
            created: 0,
            icon: 0,
            stock: None,
            card: Some(CardInfo { statement_day: 25, due_day: 10, limit: 50000.0 }),
        };
        let mut st = Store { accounts: vec![acc.clone()], categories: default_categories(), ..Default::default() };
        let t = |date: &str, amount: f64, cat: &str| {
            make_txn(
                "c",
                TxnInput { date: date.into(), cur: "TWD".into(), amount, category: cat.into(), ..Default::default() },
                0,
                "manual",
            )
        };
        st.txns = vec![
            t("2026-11-03", -2000.0, "餐飲"),
            t("2026-11-20", -500.0, "購物"),
            t("2026-11-28", 1000.0, PAYMENT), // 繳掉上上期的 1000
            t("2026-11-29", -300.0, "交通"),
            t("2026-11-30", 100.0, "購物"), // 退款
            t("2026-12-02", 1500.0, PAYMENT),
        ];
        let v = view(&st, &acc, "2026-12-03").unwrap();
        // 11/25 結帳: 1000 + 2000 + 500 = 3500
        assert_eq!(v.statement_date, "2026-11-25");
        assert_eq!(v.due_date, "2026-12-10");
        assert_eq!(v.statement_owed, 3500.0);
        assert_eq!(v.paid, 2500.0);
        assert_eq!(v.remaining, 1000.0);
        assert_eq!(v.days_left, 7);
        assert_eq!(v.cycle_spend, 200.0);
        assert_eq!(v.owed, 1200.0);
        assert_eq!(v.available, Some(48800.0));
    }
}
