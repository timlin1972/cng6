//! 轉帳: 自己的帳戶之間轉錢, 或同一個帳戶的不同幣別(換匯)
//!
//! - 一筆轉帳 = 轉出那邊一筆(負的)+ 轉入那邊一筆(正的)+ 手續費(選填, 轉出那邊), 有相同的 link
//! - 幣別不同時兩邊金額可以不同(換匯), 分類是「換匯」; 相同時是「轉帳」; 都不算收支
//! - 修改、刪除整筆一起; 也可以把兩邊分別從截圖匯入的交易配對成一筆轉帳, 或取消配對
//! - 一邊被刪掉只剩一邊時, 自動解除連結
//! - 新增轉帳(含繳卡費)時, 兩邊如果已經有日期相近、金額一樣的交易(例如先匯入了銀行的截圖),
//!   可以直接拿來用(`use_out`、`use_in`), 不再另外新增, 避免重複(`matches` 找出這些交易)
//! - 交易選了「另一邊帳戶」(`link_to`): 那邊有對應的交易就配對, 沒有就先幫那邊建一筆(src = "auto", 等對方入帳);
//!   之後那邊的截圖匯入時會認出來合成一筆(見 scan 的重複判斷)

use serde::{Deserialize, Serialize};

use super::{Shared, Store, TOL, Txn, TxnInput, finite, make_txn, new_id, next_seq, valid_date};

/// 配對時, 兩邊日期最多差幾天(跨行轉帳常常隔天才入帳)
const PAIR_DAYS: i64 = 5;

/// 轉帳的另一邊(顯示用)
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Peer {
    pub id: String,
    pub account: String,
    pub name: String,
    pub cur: String,
    pub amount: f64,
    pub date: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct Side {
    pub account: String,
    pub cur: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TransferInput {
    pub from: Side,
    pub to: Side,
    pub date: String,
    /// 轉出金額(正數)
    pub out_amount: f64,
    /// 轉入金額(正數; 同幣別時通常和轉出一樣)
    pub in_amount: f64,
    /// 手續費(正數, 從轉出帳戶扣; 0 表示沒有)
    #[serde(default)]
    pub fee: f64,
    #[serde(default)]
    pub note: String,
    /// 轉出那邊用這筆已經有的交易(不另外新增)
    #[serde(default)]
    pub use_out: Option<String>,
    /// 轉入那邊用這筆已經有的交易
    #[serde(default)]
    pub use_in: Option<String>,
}

/// 新增轉帳前, 兩邊已經有的、可以直接用的交易
#[derive(Debug, Clone, Serialize, Default)]
pub struct Matches {
    #[serde(rename = "out", skip_serializing_if = "Option::is_none")]
    pub out_side: Option<Peer>,
    #[serde(rename = "in", skip_serializing_if = "Option::is_none")]
    pub in_side: Option<Peer>,
}

/// 這個帳戶 + 幣別裡, 還沒配對、金額一樣、日期前後 PAIR_DAYS 天內的交易(日期最近的)
fn find_existing(st: &Store, side: &Side, amount: f64, date: &str) -> Option<Peer> {
    st.txns
        .iter()
        .filter(|t| {
            t.account == side.account && t.cur == side.cur && t.link.is_empty() && (t.amount - amount).abs() <= TOL
        })
        .filter(|t| days(&t.date, date) <= PAIR_DAYS)
        .min_by_key(|t| days(&t.date, date))
        .map(|t| Peer {
            id: t.id.clone(),
            account: t.account.clone(),
            name: account_name(st, &t.account),
            cur: t.cur.clone(),
            amount: t.amount,
            date: t.date.clone(),
        })
}

fn matches(st: &Store, input: &TransferInput) -> Result<Matches, String> {
    let (from, to, out, inn, _) = check(st, input)?;
    Ok(Matches {
        out_side: find_existing(st, &from, -out, &input.date),
        in_side: find_existing(st, &to, inn, &input.date),
    })
}

/// 一筆要拿來用的交易: 還在、沒配對、在那個帳戶 + 幣別、金額一樣
fn usable(st: &Store, id: &str, side: &Side, amount: f64) -> Result<(), String> {
    let t = st.txns.iter().find(|t| t.id == id).ok_or("要合併的那筆交易不見了")?;
    if !t.link.is_empty() || t.account != side.account || t.cur != side.cur || (t.amount - amount).abs() > TOL {
        return Err("要合併的那筆交易和這次轉帳對不起來(帳戶、幣別或金額不同)".into());
    }
    Ok(())
}
#[derive(Debug, Clone, Serialize)]
pub struct Transfer {
    pub link: String,
    pub from: Side,
    pub to: Side,
    pub date: String,
    /// 轉入那邊的日期(銀行入帳日期可能晚一兩天)
    pub in_date: String,
    pub out_amount: f64,
    pub in_amount: f64,
    pub fee: f64,
    pub note: String,
}

fn days(a: &str, b: &str) -> i64 {
    let p = |d: &str| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok();
    match (p(a), p(b)) {
        (Some(x), Some(y)) => (x - y).num_days().abs(),
        _ => i64::MAX,
    }
}

fn is_card(st: &Store, id: &str) -> bool {
    st.accounts.iter().any(|a| a.id == id && a.kind == "card")
}

fn account_name(st: &Store, id: &str) -> String {
    st.accounts.iter().find(|a| a.id == id).map(|a| a.name.clone()).unwrap_or_default()
}

/// 分類還在就用, 被使用者刪掉就留空
fn cat(st: &Store, name: &str) -> String {
    if st.categories.iter().any(|c| c.name == name) { name.to_string() } else { String::new() }
}

/// 轉帳的另一邊: 轉出 ↔ 轉入; 手續費 → 轉入
pub(super) fn peer_of(st: &Store, t: &Txn) -> Option<Peer> {
    if t.link.is_empty() {
        return None;
    }
    let want = if t.xfer == "in" { "out" } else { "in" };
    let p = st.txns.iter().find(|x| x.link == t.link && x.id != t.id && x.xfer == want)?;
    Some(Peer {
        id: p.id.clone(),
        account: p.account.clone(),
        name: account_name(st, &p.account),
        cur: p.cur.clone(),
        amount: p.amount,
        date: p.date.clone(),
    })
}

/// 少了轉出或轉入的轉帳, 剩下的變回一般交易
pub(super) fn tidy_links(st: &mut Store) {
    let broken: Vec<String> = st
        .txns
        .iter()
        // 股票交割(xfer = "stock")另外管(stock::sync)
        .filter(|t| !t.link.is_empty() && t.xfer != "stock")
        .map(|t| t.link.clone())
        .filter(|l| {
            let has = |r: &str| st.txns.iter().any(|t| &t.link == l && t.xfer == r);
            !(has("out") && has("in"))
        })
        .collect();
    for t in st.txns.iter_mut().filter(|t| broken.contains(&t.link)) {
        t.link.clear();
        t.xfer.clear();
    }
}

fn check(st: &Store, input: &TransferInput) -> Result<(Side, Side, f64, f64, f64), String> {
    let side = |s: &Side| -> Result<Side, String> {
        let cur = super::norm_cur(&s.cur)?;
        let acc = st.accounts.iter().find(|a| a.id == s.account).ok_or("找不到帳戶")?;
        if !acc.wallets.iter().any(|w| w.cur == cur) {
            return Err(format!("「{}」沒有 {cur} 幣別", acc.name));
        }
        Ok(Side { account: s.account.clone(), cur })
    };
    let (from, to) = (side(&input.from)?, side(&input.to)?);
    if from == to {
        return Err("轉出和轉入是同一個帳戶的同一個幣別".into());
    }
    if !valid_date(&input.date) {
        return Err("日期不對".into());
    }
    let out = finite(input.out_amount, "轉出金額")?;
    let inn = finite(input.in_amount, "轉入金額")?;
    let fee = finite(input.fee, "手續費")?;
    if out <= 0.0 || inn <= 0.0 {
        return Err("金額要大於 0".into());
    }
    if fee < 0.0 {
        return Err("手續費不能是負的".into());
    }
    if from.cur == to.cur && (out - inn).abs() > TOL {
        return Err("同一種幣別, 轉出和轉入的金額要一樣(手續費另外填)".into());
    }
    Ok((from, to, out, inn, fee))
}

/// 新增(或換掉 `link` 那筆)轉帳。換掉時保留轉入那邊原本的日期差(銀行入帳日期)
fn put(st: &mut Store, link: Option<&str>, input: &TransferInput) -> Result<String, String> {
    let (from, to, out, inn, fee) = check(st, input)?;
    let mut in_date = input.date.clone();
    // 原本兩邊從截圖補上的餘額: 帳戶、幣別、金額沒變就留著(對帳用)
    let mut kept: Vec<(String, String, String, f64, f64)> = Vec::new();
    let link = match link {
        Some(l) => {
            let old: Vec<Txn> = st.txns.iter().filter(|t| t.link == l).cloned().collect();
            if old.is_empty() {
                return Err("找不到這筆轉帳".into());
            }
            // 原本轉入比轉出晚幾天: 新日期也晚一樣的天數
            if let (Some(o), Some(i)) = (old.iter().find(|t| t.xfer == "out"), old.iter().find(|t| t.xfer == "in")) {
                let gap = days(&o.date, &i.date);
                let later = |d: chrono::NaiveDate| d.checked_add_days(chrono::Days::new(gap as u64));
                if let Some(d) = chrono::NaiveDate::parse_from_str(&input.date, "%Y-%m-%d")
                    .ok()
                    .and_then(later)
                    .filter(|_| gap > 0 && gap <= PAIR_DAYS && i.date > o.date)
                {
                    in_date = d.format("%Y-%m-%d").to_string();
                }
            }
            kept = old
                .iter()
                .filter_map(|t| t.balance.map(|b| (t.xfer.clone(), t.account.clone(), t.cur.clone(), t.amount, b)))
                .collect();
            st.txns.retain(|t| t.link != l);
            l.to_string()
        }
        None => new_id(),
    };
    let note: String = input.note.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
    let exchange = from.cur != to.cur;
    let to_card = is_card(st, &to.account);
    let category = cat(
        st,
        if to_card {
            super::card::PAYMENT
        } else if exchange {
            "換匯"
        } else {
            "轉帳"
        },
    );
    let (fname, tname) = (account_name(st, &from.account), account_name(st, &to.account));
    let (out_desc, in_desc) = if to_card && from.account != to.account {
        (format!("繳卡費 {tname}"), format!("繳款(從 {fname})"))
    } else if from.account == to.account {
        (format!("換匯 {} → {}", from.cur, to.cur), format!("換匯 {} → {}", from.cur, to.cur))
    } else {
        (format!("轉帳到 {tname}"), format!("從 {fname} 轉入"))
    };
    let add = |st: &mut Store, side: &Side, date: &str, amount: f64, desc: String, category: String, role: &str| {
        let seq = next_seq(st, &side.account, &side.cur, date);
        let mut t = make_txn(
            &side.account,
            TxnInput {
                date: date.to_string(),
                cur: side.cur.clone(),
                amount,
                desc,
                category,
                balance: None,
                note: note.clone(),
                ..Default::default()
            },
            seq,
            "transfer",
        );
        t.link = link.clone();
        t.xfer = role.into();
        t.balance = kept
            .iter()
            .find(|k| k.0 == role && k.1 == t.account && k.2 == t.cur && (k.3 - t.amount).abs() <= TOL)
            .map(|k| k.4);
        st.txns.push(t);
    };
    // 已經有的交易: 接上連結(摘要、日期、截圖餘額照舊; 原本是收入或支出的分類改成這次的)
    let reuse = |st: &mut Store, id: &str, role: &str, category: &str| {
        let move_kind: Vec<String> =
            st.categories.iter().filter(|c| c.kind == "move").map(|c| c.name.clone()).collect();
        if let Some(t) = st.txns.iter_mut().find(|t| t.id == id) {
            t.link = link.clone();
            t.xfer = role.into();
            if !move_kind.contains(&t.category) {
                t.category = category.to_string();
            }
            if t.note.is_empty() {
                t.note = note.clone();
            }
        }
    };
    let creating = st.txns.iter().all(|t| t.link != link);
    match input.use_out.as_deref().filter(|_| creating) {
        Some(id) => {
            usable(st, id, &from, -out)?;
            reuse(st, id, "out", &category);
        }
        None => add(st, &from, &input.date, -out, out_desc, category.clone(), "out"),
    }
    match input.use_in.as_deref().filter(|_| creating) {
        Some(id) => {
            usable(st, id, &to, inn)?;
            reuse(st, id, "in", &category);
        }
        None => add(st, &to, &in_date, inn, in_desc, category, "in"),
    }
    if fee > 0.0 {
        let c = cat(st, "手續費");
        add(st, &from, &input.date, -fee, format!("轉帳手續費({tname})"), c, "fee");
    }
    Ok(link)
}

fn get(st: &Store, link: &str) -> Result<Transfer, String> {
    let g: Vec<&Txn> = st.txns.iter().filter(|t| t.link == link).collect();
    let o = g.iter().find(|t| t.xfer == "out").ok_or("找不到這筆轉帳")?;
    let i = g.iter().find(|t| t.xfer == "in").ok_or("找不到這筆轉帳")?;
    let fee = g.iter().filter(|t| t.xfer == "fee").map(|t| -t.amount).sum::<f64>();
    Ok(Transfer {
        link: link.to_string(),
        from: Side { account: o.account.clone(), cur: o.cur.clone() },
        to: Side { account: i.account.clone(), cur: i.cur.clone() },
        date: o.date.clone(),
        in_date: i.date.clone(),
        out_amount: -o.amount,
        in_amount: i.amount,
        fee,
        note: o.note.clone(),
    })
}

/// 可以和 `t` 配對成轉帳的交易: 別的帳戶(或同帳戶別的幣別)、正負相反、沒配對過、日期相近;
/// 同幣別要金額一樣。依日期差、金額差排序
fn candidates(st: &Store, t: &Txn) -> Vec<Peer> {
    let mut v: Vec<(i64, f64, Peer)> = st
        .txns
        .iter()
        .filter(|x| x.id != t.id && x.link.is_empty() && !(x.account == t.account && x.cur == t.cur))
        .filter(|x| x.amount.signum() == -t.amount.signum())
        .filter(|x| x.cur != t.cur || (x.amount + t.amount).abs() <= TOL)
        .filter_map(|x| {
            let d = days(&x.date, &t.date);
            (d <= PAIR_DAYS).then(|| {
                let p = Peer {
                    id: x.id.clone(),
                    account: x.account.clone(),
                    name: account_name(st, &x.account),
                    cur: x.cur.clone(),
                    amount: x.amount,
                    date: x.date.clone(),
                };
                (d, (x.amount + t.amount).abs(), p)
            })
        })
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)));
    v.into_iter().take(20).map(|x| x.2).collect()
}

fn pair(st: &mut Store, a: &str, b: &str) -> Result<String, String> {
    let ta = st.txns.iter().find(|t| t.id == a).ok_or("找不到交易")?.clone();
    if !candidates(st, &ta).iter().any(|p| p.id == b) {
        return Err("這兩筆不能配對(要是不同帳戶或幣別、一進一出、日期相近; 同幣別金額要一樣)".into());
    }
    let link = new_id();
    let tb_cur = st.txns.iter().find(|t| t.id == b).map(|t| t.cur.clone()).unwrap_or_default();
    let card_pay = st.txns.iter().filter(|t| t.id == a || t.id == b).any(|t| is_card(st, &t.account));
    let category = cat(
        st,
        if card_pay {
            super::card::PAYMENT
        } else if ta.cur != tb_cur {
            "換匯"
        } else {
            "轉帳"
        },
    );
    // 原本是收入或支出的分類 → 改成轉帳/換匯; 已經是不算收支的就不動
    let move_kind = |name: &str| st.categories.iter().any(|c| c.name == name && c.kind == "move");
    let fix: Vec<(String, bool)> = [a, b]
        .iter()
        .map(|id| {
            let t = st.txns.iter().find(|t| t.id == *id).unwrap();
            (id.to_string(), !move_kind(&t.category))
        })
        .collect();
    for t in &mut st.txns {
        if let Some((_, change)) = fix.iter().find(|(id, _)| *id == t.id) {
            t.link = link.clone();
            t.xfer = if t.amount < 0.0 { "out".into() } else { "in".into() };
            if *change {
                t.category = category.clone();
            }
        }
    }
    Ok(link)
}

/// 把一筆交易接到另一邊: 那邊(帳戶 + 幣別)有可以配對的交易就配對, 沒有就幫那邊建一筆
/// (幣別不同時要給那邊的金額)。回傳 link
pub(super) fn link_to(st: &mut Store, id: &str, other: &Side, other_amount: Option<f64>) -> Result<String, String> {
    let t = st.txns.iter().find(|t| t.id == id).ok_or("找不到交易")?.clone();
    if !t.link.is_empty() {
        return Ok(t.link);
    }
    let cur = super::norm_cur(&other.cur)?;
    let other = Side { account: other.account.clone(), cur };
    let acc = st.accounts.iter().find(|a| a.id == other.account).ok_or("找不到另一邊的帳戶")?;
    if !acc.wallets.iter().any(|w| w.cur == other.cur) {
        return Err(format!("「{}」沒有 {} 幣別", acc.name, other.cur));
    }
    if other.account == t.account && other.cur == t.cur {
        return Err("另一邊不能是同一個帳戶的同一個幣別".into());
    }
    // 那邊已經有了: 配對(同幣別金額要一樣; 不同幣別有給金額時挑最接近的)
    let mut found: Vec<Peer> =
        candidates(st, &t).into_iter().filter(|p| p.account == other.account && p.cur == other.cur).collect();
    if let Some(a) = other_amount.filter(|_| other.cur != t.cur) {
        found.retain(|p| (p.amount.abs() - a.abs()).abs() <= a.abs() * 0.02 + TOL);
    }
    if let Some(p) = found.first() {
        return pair(st, id, &p.id.clone());
    }
    // 還沒有: 幫那邊建一筆
    let amount = if other.cur == t.cur {
        -t.amount
    } else {
        let a = other_amount.filter(|a| *a > 0.0).ok_or_else(|| format!("幣別不同, 要填 {} 那邊的金額", other.cur))?;
        -t.amount.signum() * a.abs()
    };
    let link = new_id();
    let exchange = other.cur != t.cur;
    let move_kind = st.categories.iter().any(|c| c.name == t.category && c.kind == "move");
    let card_pay = is_card(st, &other.account) || is_card(st, &t.account);
    let category = if move_kind {
        t.category.clone()
    } else {
        cat(
            st,
            if card_pay {
                super::card::PAYMENT
            } else if exchange {
                "換匯"
            } else {
                "轉帳"
            },
        )
    };
    let mine = account_name(st, &t.account);
    let desc = if card_pay && is_card(st, &other.account) && t.amount < 0.0 {
        format!("繳款(從 {mine})")
    } else if other.account == t.account {
        if t.amount < 0.0 {
            format!("換匯 {} → {}", t.cur, other.cur)
        } else {
            format!("換匯 {} → {}", other.cur, t.cur)
        }
    } else if t.amount < 0.0 {
        format!("從 {mine} 轉入")
    } else {
        format!("轉帳到 {mine}")
    };
    let seq = next_seq(st, &other.account, &other.cur, &t.date);
    let mut x = make_txn(
        &other.account,
        TxnInput {
            date: t.date.clone(),
            cur: other.cur.clone(),
            amount,
            desc,
            category: category.clone(),
            note: t.note.clone(),
            ..Default::default()
        },
        seq,
        "auto",
    );
    x.link = link.clone();
    x.xfer = if amount < 0.0 { "out".into() } else { "in".into() };
    st.txns.push(x);
    let me = st.txns.iter_mut().find(|x| x.id == id).unwrap();
    me.link = link.clone();
    me.xfer = if me.amount < 0.0 { "out".into() } else { "in".into() };
    me.category = category;
    Ok(link)
}

impl Shared {
    pub fn add_transfer(&self, input: &TransferInput) -> Result<String, String> {
        self.edit(|st| put(st, None, input))
    }

    pub fn update_transfer(&self, link: &str, input: &TransferInput) -> Result<String, String> {
        self.edit(|st| put(st, Some(link), input))
    }

    /// 新增轉帳前: 兩邊已經有的、可以直接用的交易
    pub fn transfer_matches(&self, input: &TransferInput) -> Result<Matches, String> {
        matches(&self.0.store.lock().unwrap(), input)
    }

    pub fn get_transfer(&self, link: &str) -> Result<Transfer, String> {
        get(&self.0.store.lock().unwrap(), link)
    }

    /// 刪除整筆轉帳(兩邊與手續費)
    pub fn delete_transfer(&self, link: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.txns.len();
            st.txns.retain(|t| t.link != link);
            if st.txns.len() == n { Err("找不到這筆轉帳".into()) } else { Ok(()) }
        })
    }

    /// 取消配對: 兩邊都留著, 變回一般交易
    pub fn unlink_transfer(&self, link: &str) -> Result<(), String> {
        self.edit(|st| {
            let mut n = 0;
            for t in st.txns.iter_mut().filter(|t| t.link == link) {
                t.link.clear();
                t.xfer.clear();
                n += 1;
            }
            if n == 0 { Err("找不到這筆轉帳".into()) } else { Ok(()) }
        })
    }

    pub fn pair_candidates(&self, id: &str) -> Result<Vec<Peer>, String> {
        let st = self.0.store.lock().unwrap();
        let t = st.txns.iter().find(|t| t.id == id).ok_or("找不到交易")?;
        Ok(candidates(&st, t))
    }

    pub fn pair(&self, a: &str, b: &str) -> Result<String, String> {
        self.edit(|st| pair(st, a, b))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Account, Wallet, compute, default_categories};
    use super::*;
    use std::collections::BTreeMap;

    fn st() -> Store {
        let acc = |id: &str, name: &str, ws: &[&str]| Account {
            id: id.into(),
            kind: "bank".into(),
            name: name.into(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: ws
                .iter()
                .map(|c| Wallet { cur: c.to_string(), start_date: "2026-11-01".into(), start_balance: 1000.0 })
                .collect(),
            created: 0,
            icon: 0,
            stock: None,
            card: None,
        };
        Store {
            accounts: vec![acc("a", "薪轉", &["TWD"]), acc("b", "外幣", &["TWD", "USD"])],
            categories: default_categories(),
            ..Default::default()
        }
    }

    fn input(from: (&str, &str), to: (&str, &str), out: f64, inn: f64, fee: f64) -> TransferInput {
        TransferInput {
            from: Side { account: from.0.into(), cur: from.1.into() },
            to: Side { account: to.0.into(), cur: to.1.into() },
            date: "2026-11-10".into(),
            out_amount: out,
            in_amount: inn,
            fee,
            note: String::new(),
            use_out: None,
            use_in: None,
        }
    }

    fn bal(st: &Store, acc: &str, cur: &str) -> f64 {
        let a = st.accounts.iter().find(|a| a.id == acc).unwrap();
        let w = a.wallets.iter().find(|w| w.cur == cur).unwrap();
        compute(st, a, w, &BTreeMap::new()).0.balance
    }

    #[test]
    fn transfer_both_sides() {
        let mut s = st();
        let link = put(&mut s, None, &input(("a", "TWD"), ("b", "TWD"), 300.0, 300.0, 15.0)).unwrap();
        assert_eq!((bal(&s, "a", "TWD"), bal(&s, "b", "TWD")), (685.0, 1300.0));
        let out = s.txns.iter().find(|t| t.xfer == "out").unwrap();
        assert_eq!((out.category.as_str(), out.desc.as_str()), ("轉帳", "轉帳到 外幣"));
        assert_eq!(peer_of(&s, out).unwrap().name, "外幣");
        let t = get(&s, &link).unwrap();
        assert_eq!((t.out_amount, t.in_amount, t.fee), (300.0, 300.0, 15.0));
        // 修改: 改成換匯(同帳戶 TWD → USD), 沒有手續費
        put(&mut s, Some(&link), &input(("b", "TWD"), ("b", "USD"), 330.0, 10.0, 0.0)).unwrap();
        assert_eq!((bal(&s, "a", "TWD"), bal(&s, "b", "TWD"), bal(&s, "b", "USD")), (1000.0, 670.0, 1010.0));
        assert_eq!(s.txns.iter().filter(|t| t.link == link).count(), 2);
        assert!(s.txns.iter().all(|t| t.category == "換匯"));
        // 檢查
        assert!(check(&s, &input(("a", "TWD"), ("a", "TWD"), 1.0, 1.0, 0.0)).is_err());
        assert!(check(&s, &input(("a", "TWD"), ("b", "TWD"), 100.0, 90.0, 0.0)).is_err());
        assert!(check(&s, &input(("a", "USD"), ("b", "TWD"), 1.0, 1.0, 0.0)).is_err());
        // 刪掉一邊: 另一邊解除連結
        let id = s.txns.iter().find(|t| t.xfer == "in").unwrap().id.clone();
        s.txns.retain(|t| t.id != id);
        tidy_links(&mut s);
        assert!(s.txns.iter().all(|t| t.link.is_empty() && t.xfer.is_empty()));
    }

    #[test]
    fn links_or_creates_other_side() {
        let mut s = st();
        let mut t = make_txn(
            "a",
            TxnInput {
                date: "2026-11-10".into(),
                cur: "TWD".into(),
                amount: -700.0,
                desc: "網銀轉帳".into(),
                category: "轉帳".into(),
                ..Default::default()
            },
            0,
            "scan",
        );
        t.id = "t1".into();
        s.txns.push(t);
        // 另一邊還沒有: 幫外幣帳戶建一筆 +700(等對方入帳)
        link_to(&mut s, "t1", &Side { account: "b".into(), cur: "TWD".into() }, None).unwrap();
        let other = s.txns.iter().find(|x| x.account == "b").unwrap();
        assert_eq!(
            (other.amount, other.src.as_str(), other.xfer.as_str(), other.desc.as_str()),
            (700.0, "auto", "in", "從 薪轉 轉入")
        );
        assert_eq!(bal(&s, "b", "TWD"), 1700.0);
        // 另一邊已經有了: 直接配對, 不另外建
        let mut u = make_txn(
            "a",
            TxnInput {
                date: "2026-11-12".into(),
                cur: "TWD".into(),
                amount: -300.0,
                category: "其他支出".into(),
                ..Default::default()
            },
            0,
            "scan",
        );
        u.id = "t2".into();
        let mut v = make_txn(
            "b",
            TxnInput { date: "2026-11-13".into(), cur: "TWD".into(), amount: 300.0, ..Default::default() },
            0,
            "scan",
        );
        v.id = "t3".into();
        s.txns.push(u);
        s.txns.push(v);
        let n = s.txns.len();
        link_to(&mut s, "t2", &Side { account: "b".into(), cur: "TWD".into() }, None).unwrap();
        assert_eq!(s.txns.len(), n);
        let a = s.txns.iter().find(|x| x.id == "t2").unwrap();
        let b = s.txns.iter().find(|x| x.id == "t3").unwrap();
        assert!(!a.link.is_empty() && a.link == b.link);
        assert_eq!(a.category, "轉帳");
        // 換匯: 要給另一邊的金額
        let mut w = make_txn(
            "b",
            TxnInput { date: "2026-11-14".into(), cur: "TWD".into(), amount: -3300.0, ..Default::default() },
            0,
            "scan",
        );
        w.id = "t4".into();
        s.txns.push(w);
        assert!(link_to(&mut s, "t4", &Side { account: "b".into(), cur: "USD".into() }, None).is_err());
        link_to(&mut s, "t4", &Side { account: "b".into(), cur: "USD".into() }, Some(100.0)).unwrap();
        assert_eq!(bal(&s, "b", "USD"), 1100.0);
        assert_eq!(s.txns.iter().find(|x| x.id == "t4").unwrap().category, "換匯");
    }

    #[test]
    fn reuses_existing() {
        // 銀行那邊已經匯入了繳款: 繳卡費時直接用它, 不再新增
        let mut s = st();
        let mut bank = make_txn(
            "a",
            TxnInput {
                date: "2026-12-02".into(),
                cur: "TWD".into(),
                amount: -2090.0,
                desc: "信用卡款".into(),
                category: "其他支出".into(),
                balance: Some(500.0),
                ..Default::default()
            },
            0,
            "scan",
        );
        bank.id = "bk".into();
        s.txns.push(bank);
        let mut inp = input(("a", "TWD"), ("b", "TWD"), 2090.0, 2090.0, 0.0);
        inp.date = "2026-12-03".into();
        let m = matches(&s, &inp).unwrap();
        assert_eq!(m.out_side.as_ref().map(|p| p.id.as_str()), Some("bk"));
        assert!(m.in_side.is_none());
        inp.use_out = Some("bk".into());
        let link = put(&mut s, None, &inp).unwrap();
        assert_eq!(s.txns.iter().filter(|t| t.account == "a").count(), 1);
        let b = s.txns.iter().find(|t| t.id == "bk").unwrap();
        assert_eq!(
            (b.link.as_str(), b.xfer.as_str(), b.category.as_str(), b.date.as_str(), b.balance),
            (link.as_str(), "out", "轉帳", "2026-12-02", Some(500.0))
        );
        assert_eq!(bal(&s, "b", "TWD"), 3090.0);
        // 已經配對過的不會再被找到; 金額對不上的不能用
        assert!(matches(&s, &inp).unwrap().out_side.is_none());
        let mut other = make_txn(
            "a",
            TxnInput { date: "2026-12-03".into(), cur: "TWD".into(), amount: -100.0, ..Default::default() },
            0,
            "scan",
        );
        other.id = "x".into();
        s.txns.push(other);
        inp.use_out = Some("x".into());
        assert!(put(&mut s, None, &inp).is_err());
    }

    #[test]
    fn pairs_imported() {
        let mut s = st();
        let mk = |acc: &str, cur: &str, date: &str, amount: f64, cat: &str| {
            let mut t = make_txn(
                acc,
                TxnInput {
                    date: date.into(),
                    cur: cur.into(),
                    amount,
                    desc: "x".into(),
                    category: cat.into(),
                    balance: None,
                    note: String::new(),
                    ..Default::default()
                },
                0,
                "scan",
            );
            t.id = format!("{acc}{date}{amount}");
            t
        };
        s.txns.push(mk("a", "TWD", "2026-11-10", -500.0, "其他支出"));
        s.txns.push(mk("b", "TWD", "2026-11-11", 500.0, "其他收入"));
        s.txns.push(mk("b", "TWD", "2026-11-11", 400.0, ""));
        s.txns.push(mk("b", "TWD", "2026-11-30", 500.0, ""));
        let a = "a2026-11-10-500".to_string();
        let c = candidates(&s, s.txns.iter().find(|t| t.id == a).unwrap());
        assert_eq!(c.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["b2026-11-11500"]);
        pair(&mut s, &a, "b2026-11-11500").unwrap();
        let x = s.txns.iter().find(|t| t.id == a).unwrap();
        assert_eq!((x.xfer.as_str(), x.category.as_str()), ("out", "轉帳"));
        let link = x.link.clone();
        assert!(pair(&mut s, &a, "b2026-11-30500").is_err());
        // 修改時保留入帳日期差(轉入晚一天)
        put(
            &mut s,
            Some(&link),
            &TransferInput { date: "2026-11-20".into(), ..input(("a", "TWD"), ("b", "TWD"), 500.0, 500.0, 0.0) },
        )
        .unwrap();
        let t = get(&s, &link).unwrap();
        assert_eq!((t.date.as_str(), t.in_date.as_str()), ("2026-11-20", "2026-11-21"));
    }
}
