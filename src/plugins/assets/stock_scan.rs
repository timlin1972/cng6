//! 讀券商 App(統一證券)的截圖: 成交回報 / 交易明細(買賣), 庫存(持股), 股利
//!
//! - 成交: 整理成交易清單, 和帳戶裡已經有的比對(同一天、同代號、同買賣、同股數和價格 = 重複)
//! - 手續費、交易稅截圖上沒有(例如當天的成交回報)就依帳戶的折扣估算
//! - 庫存: 和記錄算出來的持股比對; 還沒有任何記錄時可以拿來當起點(初始持股)

use serde::Serialize;
use serde_json::{Value, json};

use super::stock::{self, Trade, TradeInput};
use super::{Account, Store, valid_date};

#[derive(Debug, Clone, Serialize)]
pub struct ScanTrade {
    #[serde(flatten)]
    pub input: TradeInput,
    /// 手續費或稅是估的(截圖上沒有)
    pub estimated: bool,
    pub dup: bool,
    /// 比初始持股的日期早: 已經算在初始持股裡, 預設不匯入(匯入的話賣出會比持有多)
    pub before_start: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScanHolding {
    pub code: String,
    pub name: String,
    pub shares: f64,
    /// 總成本(截圖上有就用, 沒有用 股數 × 均價)
    pub cost: f64,
    pub avg: f64,
    /// 記錄算出來現在有幾股
    pub have: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockScan {
    pub hash: String,
    pub already: bool,
    pub trades: Vec<ScanTrade>,
    pub holdings: Vec<ScanHolding>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
}

pub fn parts(image: &[u8], mime: &str, acc: &Account, today: &str) -> Vec<Value> {
    let prompt = format!(
        "這是使用者券商 App 的截圖(證券帳戶「{}」{}, 台股)。今天是 {today}。\
         畫面可能是: 成交回報、交易明細/對帳單、已實現損益明細(有買賣的成交紀錄), 庫存/持股, 股利發放紀錄, 或手續費退款(月退、退佣)紀錄。整理成 JSON:\n\
         {{\"trades\": [ {{\"date\": \"YYYY-MM-DD\"(成交日), \"code\": 股票代號(例如 2330、0050、00878), \"name\": 股票名稱, \
         \"side\": \"buy\"(買進、現買、零買) 或 \"sell\"(賣出、現賣、零賣), \"shares\": 成交股數(單位是「股」; 畫面寫「張」要乘 1000), \
         \"price\": 成交價(單價), \"fee\": 手續費(沒有填 null), \"tax\": 交易稅(沒有填 null), \
         \"amount\": 應收付/淨收付金額(正數, 沒有填 null)}} ], \
         \"dividends\": [ {{\"date\": \"YYYY-MM-DD\"(發放日), \"code\": 代號, \"name\": 名稱, \"cash\": 實發現金股利(沒有填 null), \"shares\": 配發股數(沒有填 null)}} ], \
         \"rebates\": [ {{\"date\": \"YYYY-MM-DD\"(退款入帳日), \"amount\": 手續費退款/退佣/折讓金額(正數), \"period\": 退的是哪個月的手續費(例如 2026-11, 看不出來就空字串)}} ], \
         \"holdings\": [ {{\"code\": 代號, \"name\": 名稱, \"shares\": 庫存股數(單位是「股」), \"avg\": 成本均價(沒有填 null), \"cost\": 總成本/付出成本(沒有填 null)}} ], \
         \"not_stock\": 這張圖不是上面這些時填 true}}\n\
         規則:\n\
         - 只列「已成交」的; 委託中、已取消、未成交的不要列; 部分成交只算成交的股數\n\
         - 同一筆委託分好幾次成交、畫面分開列的, 照畫面分開列\n\
         - 日期沒有年份時, 推斷成不晚於今天、最近的那一年; 民國年要換成西元\n\
         - 被截斷看不完整的列不要列\n\
         - 金額都去掉逗號; 沒有的類別給空陣列",
        acc.name,
        if acc.bank.is_empty() { String::new() } else { format!("({})", acc.bank) },
    );
    vec![
        json!({ "inlineData": { "mimeType": mime, "data": crate::plugins::ai::b64(image) } }),
        json!({ "text": prompt }),
    ]
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.replace([',', ' ', '$'], "").parse().ok(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

fn s(v: &Value) -> String {
    v.as_str().unwrap_or("").trim().to_string()
}

fn same(t: &Trade, x: &TradeInput) -> bool {
    t.date == x.date
        && t.code == x.code
        && t.side == x.side
        && (t.shares - x.shares).abs() < 1e-9
        && (t.price - x.price).abs() < 1e-6
        && (!matches!(t.side.as_str(), "cash_div" | "rebate") || x.amount.is_some_and(|a| (a - t.amount).abs() < 0.5))
}

pub(super) fn build(v: &Value, hash: String, already: bool, acc: &Account, st: &Store, today: &str) -> StockScan {
    let info = acc.stock.clone().unwrap_or_default();
    let mut trades = Vec::new();
    let fix_date = |d: &str| -> Option<String> {
        let d = super::scan::fix_year(d, today);
        valid_date(&d).then_some(d)
    };
    for x in v["trades"].as_array().into_iter().flatten() {
        let Some(date) = fix_date(&s(&x["date"])) else { continue };
        let Ok(code) = stock::norm_code(&s(&x["code"])) else { continue };
        let side = s(&x["side"]);
        if side != "buy" && side != "sell" {
            continue;
        }
        let (Some(shares), Some(price)) = (num(&x["shares"]).map(f64::abs), num(&x["price"]).map(f64::abs)) else {
            continue;
        };
        if shares <= 0.0 || shares.fract() != 0.0 || price <= 0.0 {
            continue;
        }
        let fee = num(&x["fee"]).map(f64::abs);
        let tax = num(&x["tax"]).map(f64::abs);
        let estimated = fee.is_none() || (side == "sell" && tax.is_none());
        let input = TradeInput {
            date,
            name: s(&x["name"]),
            fee: fee.unwrap_or_else(|| stock::estimate_fee(&info, shares, price)),
            tax: if side == "sell" { tax.unwrap_or_else(|| stock::estimate_tax(&code, shares, price)) } else { 0.0 },
            // 估算的手續費時, 截圖上的應收付也不一定有; 有就用
            amount: num(&x["amount"]).map(f64::abs).filter(|a| *a > 0.0),
            code,
            side,
            shares,
            price,
            ..Default::default()
        };
        trades.push(input_item(input, estimated, acc, st));
    }
    for x in v["dividends"].as_array().into_iter().flatten() {
        let Some(date) = fix_date(&s(&x["date"])) else { continue };
        let Ok(code) = stock::norm_code(&s(&x["code"])) else { continue };
        if let Some(cash) = num(&x["cash"]).map(f64::abs).filter(|c| *c > 0.0) {
            let input = TradeInput {
                date: date.clone(),
                code: code.clone(),
                name: s(&x["name"]),
                side: "cash_div".into(),
                amount: Some(cash),
                ..Default::default()
            };
            trades.push(input_item(input, false, acc, st));
        }
        if let Some(sh) = num(&x["shares"]).map(f64::abs).filter(|c| *c > 0.0 && c.fract() == 0.0) {
            let input = TradeInput {
                date,
                code,
                name: s(&x["name"]),
                side: "stock_div".into(),
                shares: sh,
                ..Default::default()
            };
            trades.push(input_item(input, false, acc, st));
        }
    }
    // 手續費退款(月退)
    for x in v["rebates"].as_array().into_iter().flatten() {
        let Some(date) = fix_date(&s(&x["date"])) else { continue };
        let Some(amount) = num(&x["amount"]).map(f64::abs).filter(|a| *a > 0.0) else { continue };
        let period = s(&x["period"]);
        let input = TradeInput {
            date,
            side: "rebate".into(),
            amount: Some(amount),
            note: if period.is_empty() { String::new() } else { format!("{period} 手續費") },
            ..Default::default()
        };
        trades.push(input_item(input, false, acc, st));
    }
    // 舊的在前
    trades.sort_by(|a, b| a.input.date.cmp(&b.input.date));
    let have = stock::replay(st, &acc.id, None).map(|r| r.pos).unwrap_or_default();
    let mut holdings = Vec::new();
    for x in v["holdings"].as_array().into_iter().flatten() {
        let Ok(code) = stock::norm_code(&s(&x["code"])) else { continue };
        let Some(shares) = num(&x["shares"]).map(f64::abs).filter(|x| *x > 0.0 && x.fract() == 0.0) else { continue };
        let avg = num(&x["avg"]).map(f64::abs);
        let cost = num(&x["cost"]).map(f64::abs).or(avg.map(|a| a * shares)).unwrap_or(0.0);
        holdings.push(ScanHolding {
            avg: avg.unwrap_or(if shares > 0.0 { cost / shares } else { 0.0 }),
            cost: (cost * 100.0).round() / 100.0,
            have: have.get(&code).map(|p| p.shares).unwrap_or(0.0),
            name: s(&x["name"]),
            code,
            shares,
        });
    }
    let note = if trades.is_empty() && holdings.is_empty() {
        if v["not_stock"].as_bool() == Some(true) {
            "這張看起來不是成交、庫存或股利的畫面".into()
        } else {
            "截圖上沒有讀到成交、庫存或股利".into()
        }
    } else {
        String::new()
    };
    StockScan { hash, already, trades, holdings, note }
}

fn input_item(input: TradeInput, estimated: bool, acc: &Account, st: &Store) -> ScanTrade {
    let dup = st.trades.iter().any(|t| t.account == acc.id && same(t, &input));
    let start = st.trades.iter().filter(|t| t.account == acc.id && t.side == "init").map(|t| t.date.as_str()).min();
    let before_start = start.is_some_and(|s| input.date.as_str() < s);
    ScanTrade { input, estimated, dup, before_start }
}

#[cfg(test)]
mod tests {
    use super::super::stock::StockInfo;
    use super::super::{Wallet, default_categories};
    use super::*;

    #[test]
    fn reads_trades_and_holdings() {
        let acc = Account {
            id: "s".into(),
            kind: "stock".into(),
            name: "統一".into(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: Vec::<Wallet>::new(),
            created: 0,
            card: None,
            icon: 0,
            stock: Some(StockInfo { discount: 0.28, ..Default::default() }),
        };
        let mut st = Store { accounts: vec![acc.clone()], categories: default_categories(), ..Default::default() };
        st.trades.push(
            stock::make_trade(
                "s",
                &TradeInput {
                    date: "2026-11-02".into(),
                    code: "2330".into(),
                    side: "buy".into(),
                    shares: 1000.0,
                    price: 1000.0,
                    fee: 399.0,
                    ..Default::default()
                },
                "台積電".into(),
                "scan",
            )
            .unwrap(),
        );
        let v = json!({
            "trades": [
                {"date": "2026-11-02", "code": "2330", "name": "台積電", "side": "buy", "shares": "1,000", "price": "1,000", "fee": 399, "tax": null, "amount": "1,000,399"},
                {"date": "2027-12-02", "code": "0050", "name": "元大台灣50", "side": "sell", "shares": 15, "price": 97.3, "fee": null, "tax": null, "amount": null},
                {"date": "2026-11-05", "code": "", "side": "buy", "shares": 1, "price": 1}
            ],
            "dividends": [{"date": "2026-11-20", "code": "00878", "name": "國泰永續高股息", "cash": "1,234", "shares": null}],
            "rebates": [{"date": "2026-11-10", "amount": "512", "period": "2026-11"}],
            "holdings": [{"code": "2330", "name": "台積電", "shares": "1,000", "avg": 1000.4, "cost": null}]
        });
        let r = build(&v, "h".into(), false, &acc, &st, "2026-12-03");
        assert_eq!(r.trades.len(), 4);
        let rb = r.trades.iter().find(|t| t.input.side == "rebate").unwrap();
        assert_eq!((rb.input.amount, rb.input.note.as_str()), (Some(512.0), "2026-11 手續費"));
        assert!(r.trades[0].dup);
        assert_eq!(r.trades[0].input.amount, Some(1_000_399.0));
        let d = r.trades.iter().find(|t| t.input.side == "cash_div").unwrap();
        assert_eq!(d.input.amount, Some(1234.0));
        // 沒有年份 → 今年; 手續費、稅是估的(零股最低 1 元)
        let s = r.trades.iter().find(|t| t.input.code == "0050").unwrap();
        assert_eq!(s.input.date, "2026-12-02");
        assert!(s.estimated);
        assert_eq!((s.input.fee, s.input.tax), (1.0, 1.0));
        assert_eq!(r.holdings[0].have, 1000.0);
        assert!((r.holdings[0].cost - 1_000_400.0).abs() < 0.01);
        assert!(r.trades.iter().all(|t| !t.before_start)); // 沒有初始持股: 都不算「開始記錄前」

        // 有初始持股: 比它早的成交已經算在裡面, 預設不匯入
        st.trades.push(
            stock::make_trade(
                "s",
                &TradeInput {
                    date: "2026-11-15".into(),
                    code: "0050".into(),
                    side: "init".into(),
                    shares: 15.0,
                    price: 90.0,
                    ..Default::default()
                },
                String::new(),
                "scan",
            )
            .unwrap(),
        );
        let r = build(&v, "h".into(), false, &acc, &st, "2026-12-03");
        let early: Vec<&str> = r.trades.iter().filter(|t| t.before_start).map(|t| t.input.date.as_str()).collect();
        assert_eq!(early, ["2026-11-02", "2026-11-10"]);
    }
}
