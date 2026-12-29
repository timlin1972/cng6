//! Assets plugin: 資產。銀行帳戶、信用卡(`card`), 以後加股票。
//!
//! - 帳戶可以有一個或多個幣別(外幣綜合帳戶), 每個幣別有自己的起始日與起始餘額
//!   (起始日「當天結束時」的餘額; 起始日當天與之前的交易不算進餘額)
//! - 交易: 手機網銀的截圖給 AI 讀(`scan`), 確認後匯入; 也可以手動新增、修改
//! - 對帳: 截圖上每筆的餘額、頁首的目前餘額(對帳點)拿來和算出來的餘額比, 對不上就警告
//! - 分類: AI 先建議; 匯入時記住「摘要 → 分類」, 下次同樣的摘要直接套用
//! - 轉帳(`transfer`): 自己的帳戶之間(或同一帳戶的不同幣別: 換匯), 兩邊各一筆交易, 用 link 連在一起
//! - 匯率(`fx`): 每天抓一次, 外幣換成台幣算總資產
//! - 統計(`report`): 每月收支(依分類)、總資產走勢
//! - 證券帳戶(`stock`): 台股每筆買賣、持股與損益(和銀行帳戶各記各的); 報價(`quotes`)
//! - 全部存在 `assets.json`, 只存一台(和 AI 同一台, 網頁的請求會轉過去)

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

pub mod card;
pub mod fx;
pub mod names;
pub mod quotes;
pub mod report;
pub mod scan;
pub mod stock;
pub mod stock_scan;
pub mod transfer;
pub mod watch;

const FILE: &str = crate::data_path!("assets.json");
/// 金額差多少以內算相同
const TOL: f64 = 0.005;
const MAX_SCAN_HASHES: usize = 5000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Wallet {
    /// 幣別(ISO 代碼, 例如 TWD、USD)
    pub cur: String,
    /// 起始日 YYYY-MM-DD
    pub start_date: String,
    /// 起始日當天結束時的餘額
    pub start_balance: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Account {
    pub id: String,
    /// "bank" 或 "card"(信用卡; 以後: "stock")
    pub kind: String,
    pub name: String,
    #[serde(default)]
    pub bank: String,
    /// 帳號末幾碼(辨認用)
    #[serde(default)]
    pub last4: String,
    #[serde(default)]
    pub note: String,
    pub wallets: Vec<Wallet>,
    pub created: i64,
    /// 信用卡: 結帳日、繳款截止日、額度
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<card::CardInfo>,
    /// 自己設定的圖示(assets-icons/<id>.png)的版本; 0 = 沒有
    #[serde(default, skip_serializing_if = "is_zero")]
    pub icon: i64,
    /// 證券帳戶: 對應的銀行帳戶、手續費
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stock: Option<stock::StockInfo>,
}

fn is_zero(x: &i64) -> bool {
    *x == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Txn {
    pub id: String,
    pub account: String,
    pub cur: String,
    /// YYYY-MM-DD
    pub date: String,
    /// 同一天的先後(大的在後)
    #[serde(default)]
    pub seq: i64,
    /// 存入為正、支出為負
    pub amount: f64,
    #[serde(default)]
    pub desc: String,
    #[serde(default)]
    pub category: String,
    /// 截圖上這筆之後的餘額(對帳用)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<f64>,
    #[serde(default)]
    pub note: String,
    /// "scan"、"manual" 或 "transfer"
    #[serde(default)]
    pub src: String,
    pub created: i64,
    /// 轉帳: 同一筆轉帳的交易有相同的 link
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub link: String,
    /// 轉帳裡的角色: "out"(轉出)、"in"(轉入)、"fee"(手續費)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub xfer: String,
}

/// 對帳點: 某天結束時的餘額(截圖頁首的目前餘額, 或手動輸入)
/// 一筆支出(給訂閱用; 金額是正的)
#[derive(Debug, Clone, Serialize)]
pub struct Spend {
    pub id: String,
    /// 帳戶 id(打開資產 App 用)
    pub account_id: String,
    /// 帳戶名稱
    pub account: String,
    pub cur: String,
    pub date: String,
    pub amount: f64,
    pub desc: String,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Checkpoint {
    pub id: String,
    pub account: String,
    pub cur: String,
    pub date: String,
    pub balance: f64,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Category {
    pub name: String,
    /// "in"(收入)、"out"(支出)、"move"(轉帳、換匯, 不算收支)
    pub kind: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    accounts: Vec<Account>,
    #[serde(default)]
    txns: Vec<Txn>,
    #[serde(default)]
    checkpoints: Vec<Checkpoint>,
    #[serde(default)]
    categories: Vec<Category>,
    /// 摘要(正規化) → 分類
    #[serde(default)]
    rules: BTreeMap<String, String>,
    /// 匯入過的截圖指紋(截圖本身不保留)
    #[serde(default)]
    scans: Vec<String>,
    /// 證券帳戶的買賣
    #[serde(default)]
    trades: Vec<stock::Trade>,
    /// 自選股與到價提醒
    #[serde(default)]
    watch: Vec<watch::Watch>,
    /// 自選股的群組(分頁)
    #[serde(default)]
    watch_groups: Vec<watch::Group>,
}

pub fn default_categories() -> Vec<Category> {
    let c = |name: &str, kind: &str| Category { name: name.into(), kind: kind.into() };
    vec![
        c("薪水", "in"),
        c("獎金", "in"),
        c("利息", "in"),
        c("投資收入", "in"),
        c("股利", "in"),
        c("手續費退款", "in"),
        c("其他收入", "in"),
        c("餐飲", "out"),
        c("交通", "out"),
        c("購物", "out"),
        c("居住", "out"),
        c("水電通訊", "out"),
        c("保險", "out"),
        c("醫療", "out"),
        c("娛樂", "out"),
        c("教育", "out"),
        c("稅費", "out"),
        c("手續費", "out"),
        c("信用卡繳款", "move"),
        c("其他支出", "out"),
        c("轉帳", "move"),
        c("換匯", "move"),
        c("證券交割", "move"),
        c("調整", "move"),
    ]
}

// ---- 檢查與正規化 ----

use crate::util::now;

pub fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn new_id() -> String {
    crate::util::random_hex(8)
}

fn clean(s: &str, max: usize) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

pub fn valid_date(d: &str) -> bool {
    chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok()
}

/// 幣別: 3 個英文字母(轉大寫)
pub fn norm_cur(c: &str) -> Result<String, String> {
    let c = c.trim().to_ascii_uppercase();
    match c.as_str() {
        "NTD" | "NT$" | "NT" => return Ok("TWD".into()),
        "RMB" => return Ok("CNY".into()),
        _ => {}
    }
    if c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()) {
        Ok(c)
    } else {
        Err(format!("幣別 '{c}' 不對, 例如 TWD、USD"))
    }
}

fn finite(x: f64, what: &str) -> Result<f64, String> {
    if x.is_finite() && x.abs() < 1e13 { Ok((x * 10000.0).round() / 10000.0) } else { Err(format!("{what}不對")) }
}

/// 摘要正規化(拿掉數字、空白、標點), 用來記分類
pub fn desc_key(desc: &str) -> String {
    crate::zhfold::fold(desc).chars().filter(|c| c.is_alphabetic()).take(30).collect()
}

fn day_before(d: &str) -> String {
    chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d")
        .ok()
        .and_then(|x| x.pred_opt())
        .map(|x| x.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| d.to_string())
}

// ---- 計算餘額與對帳 ----

/// 對帳不符
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Issue {
    /// 不符的交易(對帳點不符時是 None)
    pub txn: Option<String>,
    pub date: String,
    /// 截圖或對帳點上的餘額
    pub shown: f64,
    /// 算出來的餘額
    pub expected: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WalletView {
    pub cur: String,
    pub start_date: String,
    pub start_balance: f64,
    pub balance: f64,
    /// 換成台幣(沒有匯率時 None)
    pub twd: Option<f64>,
    /// 最後一筆交易的日期
    pub last_date: String,
    pub count: usize,
    /// 對帳: 最早的一個不符
    pub issue: Option<Issue>,
    /// 對過幾個餘額(都符合)
    pub checked: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TxnView {
    #[serde(flatten)]
    pub txn: Txn,
    /// 這筆之後的餘額(起始日之前的交易是 None)
    pub running: Option<f64>,
    /// 截圖上的餘額和算出來的不同
    pub bad: bool,
    /// 轉帳的另一邊
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer: Option<transfer::Peer>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountView {
    #[serde(flatten)]
    pub account: Account,
    pub views: Vec<WalletView>,
    /// 全部換成台幣(有幣別沒匯率時只算有的)
    pub twd: f64,
    pub missing_rate: bool,
    /// 信用卡: 帳單、繳款狀況
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_view: Option<card::CardView>,
    /// 證券帳戶: 持股、市值、損益
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stock_view: Option<stock::StockView>,
}

/// 算一個幣別: 依日期排序(同一天: 能用截圖餘額接起來的照順序, 不然照 seq), 一路加上去並對帳
fn compute(store: &Store, acc: &Account, w: &Wallet, rates: &BTreeMap<String, f64>) -> (WalletView, Vec<TxnView>) {
    let mut mine: Vec<&Txn> = store.txns.iter().filter(|t| t.account == acc.id && t.cur == w.cur).collect();
    mine.sort_by(|a, b| a.date.cmp(&b.date).then(a.seq.cmp(&b.seq)).then(a.created.cmp(&b.created)));
    let mut out: Vec<TxnView> = Vec::with_capacity(mine.len());
    let mut issue: Option<Issue> = None;
    let mut checked = 0;
    let mut running = w.start_balance;
    // 起始日當天與之前: 不算
    let (before, after): (Vec<&Txn>, Vec<&Txn>) = mine.into_iter().partition(|t| t.date <= w.start_date);
    for t in before {
        out.push(TxnView { txn: t.clone(), running: None, bad: false, peer: None });
    }
    let mut i = 0;
    while i < after.len() {
        let day = after[i].date.clone();
        let mut group: Vec<&Txn> = after[i..].iter().take_while(|t| t.date == day).copied().collect();
        i += group.len();
        // 同一天: 先挑餘額接得上的
        while !group.is_empty() {
            let k = group
                .iter()
                .position(|t| t.balance.is_some_and(|b| (running + t.amount - b).abs() <= TOL))
                .unwrap_or(0);
            let t = group.remove(k);
            running = ((running + t.amount) * 10000.0).round() / 10000.0;
            let bad = t.balance.is_some_and(|b| (b - running).abs() > TOL);
            if let Some(b) = t.balance {
                if bad {
                    if issue.is_none() {
                        issue =
                            Some(Issue { txn: Some(t.id.clone()), date: t.date.clone(), shown: b, expected: running });
                    }
                } else {
                    checked += 1;
                }
            }
            out.push(TxnView { txn: t.clone(), running: Some(running), bad, peer: None });
        }
    }
    // 對帳點: 那天以前的交易, 加上同一天、在對帳點之前(或同時)記下的交易
    // (例如截圖記下目前欠款之後, 才記今天的繳款: 繳款不算進這次對帳)
    let mut cps: Vec<&Checkpoint> =
        store.checkpoints.iter().filter(|c| c.account == acc.id && c.cur == w.cur && c.date >= w.start_date).collect();
    cps.sort_by(|a, b| a.date.cmp(&b.date));
    for c in cps {
        let expected = w.start_balance
            + after
                .iter()
                .filter(|t| t.date < c.date || (t.date == c.date && t.created <= c.created))
                .map(|t| t.amount)
                .sum::<f64>();
        let expected = (expected * 10000.0).round() / 10000.0;
        if (c.balance - expected).abs() > TOL {
            if issue.as_ref().is_none_or(|i| c.date < i.date) {
                issue = Some(Issue { txn: None, date: c.date.clone(), shown: c.balance, expected });
            }
        } else {
            checked += 1;
        }
    }
    let rate = if w.cur == "TWD" { Some(1.0) } else { rates.get(&w.cur).copied() };
    let view = WalletView {
        cur: w.cur.clone(),
        start_date: w.start_date.clone(),
        start_balance: w.start_balance,
        balance: running,
        twd: rate.map(|r| (running * r * 100.0).round() / 100.0),
        last_date: after.last().map(|t| t.date.clone()).unwrap_or_default(),
        count: after.len(),
        issue,
        checked,
    };
    (view, out)
}

fn account_view(
    store: &Store,
    acc: &Account,
    rates: &BTreeMap<String, f64>,
    quotes: &BTreeMap<String, quotes::Quote>,
) -> AccountView {
    let views: Vec<WalletView> = acc.wallets.iter().map(|w| compute(store, acc, w, rates).0).collect();
    let stock_view = (acc.kind == "stock").then(|| stock::view(store, &acc.id, quotes));
    let twd = views.iter().filter_map(|v| v.twd).sum::<f64>() + stock_view.as_ref().map(|v| v.value).unwrap_or(0.0);
    let missing_rate = views.iter().any(|v| v.twd.is_none());
    AccountView {
        account: acc.clone(),
        views,
        twd: (twd * 100.0).round() / 100.0,
        missing_rate,
        card_view: card::view(store, acc, &today()),
        stock_view,
    }
}

// ---- 請求 ----

#[derive(Debug, Clone, Deserialize)]
pub struct AccountInput {
    /// "bank"(預設)或 "card"
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub card: Option<card::CardInfo>,
    #[serde(default)]
    pub stock: Option<stock::StockInfo>,
    pub name: String,
    #[serde(default)]
    pub bank: String,
    #[serde(default)]
    pub last4: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub wallets: Vec<Wallet>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct TxnInput {
    pub date: String,
    pub cur: String,
    pub amount: f64,
    #[serde(default)]
    pub desc: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub balance: Option<f64>,
    #[serde(default)]
    pub note: String,
    /// 分類是轉帳/換匯時, 另一邊的帳戶與幣別: 那邊有對應的交易就配對, 沒有就先幫那邊建一筆
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer: Option<transfer::Side>,
    /// 另一邊的金額(幣別不同時; 正數)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_amount: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CheckpointInput {
    pub cur: String,
    pub date: String,
    pub balance: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportReq {
    pub account: String,
    /// 這批截圖的指紋
    #[serde(default)]
    pub hashes: Vec<String>,
    /// 依時間先後(舊的在前)
    pub txns: Vec<TxnInput>,
    #[serde(default)]
    pub checkpoints: Vec<CheckpointInput>,
    /// 帳戶還沒有的幣別: 新增(起始日是這個幣別最早一筆的前一天)
    #[serde(default)]
    pub new_wallets: Vec<Wallet>,
    /// 重複的(不匯入)但截圖上有餘額: 補到原本那筆; 轉帳的那筆也改成銀行的入帳日期
    #[serde(default)]
    pub updates: Vec<TxnUpdate>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TxnUpdate {
    pub id: String,
    #[serde(default)]
    pub balance: Option<f64>,
    #[serde(default)]
    pub date: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Overview {
    pub accounts: Vec<AccountView>,
    pub total_twd: f64,
    /// 負債(欠款為負的帳戶加起來, 正數)
    pub debt_twd: f64,
    pub missing_rate: bool,
    pub fx: fx::Rates,
    pub categories: Vec<Category>,
    pub ver: u64,
    /// 股票報價: 還在抓、錯誤、現在是不是盤中
    pub quotes_pending: bool,
    pub quote_error: String,
    pub market_open: bool,
}

fn check_kind(input: &AccountInput) -> Result<(String, Option<card::CardInfo>), String> {
    match input.kind.as_str() {
        "" | "bank" => Ok(("bank".into(), None)),
        "card" => Ok(("card".into(), Some(card::check(input.card.as_ref().ok_or("信用卡要填結帳日和繳款截止日")?)?))),
        "stock" => Ok(("stock".into(), None)),
        k => Err(format!("不支援的帳戶種類 '{k}'")),
    }
}

/// 證券帳戶沒有幣別(持股另外記); 其他帳戶至少要一個
fn wallets_for(kind: &str, ws: &[Wallet]) -> Result<Vec<Wallet>, String> {
    if kind == "stock" { Ok(Vec::new()) } else { check_wallets(ws) }
}

fn check_wallets(ws: &[Wallet]) -> Result<Vec<Wallet>, String> {
    if ws.is_empty() {
        return Err("至少要有一個幣別".into());
    }
    let mut out: Vec<Wallet> = Vec::new();
    for w in ws {
        let cur = norm_cur(&w.cur)?;
        if out.iter().any(|x| x.cur == cur) {
            return Err(format!("幣別 {cur} 重複了"));
        }
        if !valid_date(&w.start_date) {
            return Err(format!("{cur} 的起始日不對"));
        }
        out.push(Wallet {
            cur, start_date: w.start_date.clone(), start_balance: finite(w.start_balance, "起始餘額")?
        });
    }
    Ok(out)
}

fn check_txn(t: &TxnInput, cats: &[Category]) -> Result<TxnInput, String> {
    if !valid_date(&t.date) {
        return Err(format!("日期 '{}' 不對", t.date));
    }
    let category = clean(&t.category, 20);
    if !category.is_empty() && !cats.iter().any(|c| c.name == category) {
        return Err(format!("沒有「{category}」這個分類"));
    }
    Ok(TxnInput {
        date: t.date.clone(),
        cur: norm_cur(&t.cur)?,
        amount: finite(t.amount, "金額")?,
        desc: clean(&t.desc, 100),
        category,
        balance: t.balance.map(|b| finite(b, "餘額")).transpose()?,
        note: clean(&t.note, 200),
        peer: t.peer.clone(),
        peer_amount: t.peer_amount.map(|a| finite(a, "另一邊的金額")).transpose()?,
    })
}

// ---- Shared ----

struct Inner {
    file: Mutex<PathBuf>,
    store: Mutex<Store>,
    version: AtomicU64,
    fx: fx::Fx,
    quotes: quotes::Quotes,
    /// 股票代號與名稱(自選股用名稱找)
    names: names::Names,
    ai: crate::plugins::ai::Shared,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

/// 帳戶圖示放在資料檔旁邊的這個資料夾
const ICON_DIR: &str = "assets-icons";
const MAX_ICON: usize = 512 * 1024;

impl Shared {
    pub fn new(ai: crate::plugins::ai::Shared) -> Self {
        let s = Self(Arc::new(Inner {
            file: Mutex::new(PathBuf::from(FILE)),
            store: Mutex::new(Store::default()),
            version: AtomicU64::new(1),
            fx: fx::Fx::new(),
            quotes: quotes::Quotes::new(),
            names: names::Names::new(),
            ai,
        }));
        // 背景抓到新報價: 版本加一, 網頁就會重新讀
        let weak = Arc::downgrade(&s.0);
        s.0.quotes.set_on_change(move || {
            if let Some(i) = weak.upgrade() {
                i.version.fetch_add(1, Ordering::Relaxed);
            }
        });
        s.reload();
        s
    }

    fn reload(&self) {
        let path = self.0.file.lock().unwrap().clone();
        let mut st: Store = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        if st.categories.is_empty() {
            st.categories = default_categories();
        }
        // 舊的預設把「信用卡繳款」當支出; 有信用卡後, 消費已經在卡上算過, 繳款只是把錢移過去
        for c in st.categories.iter_mut().filter(|c| c.name == card::PAYMENT && c.kind == "out") {
            c.kind = "move".into();
        }
        // 有證券帳戶之後要用的分類
        if st.accounts.iter().any(|a| a.kind == "stock") {
            for (name, kind) in [(stock::SETTLE, "move"), (stock::DIVIDEND, "in"), (stock::REBATE, "in")] {
                if !st.categories.iter().any(|c| c.name == name) {
                    st.categories.push(Category { name: name.into(), kind: kind.into() });
                }
            }
        }
        // 證券帳戶和銀行帳戶不再連動: 舊版自動記到銀行帳戶的交割、股利刪掉(只做一次, 之後就沒有了)
        let before = (st.txns.len(), st.txns.iter().filter(|t| t.xfer == "stock").count());
        let stocks: Vec<String> = st.accounts.iter().filter(|a| a.kind == "stock").map(|a| a.id.clone()).collect();
        for id in &stocks {
            stock::sync(&mut st, id);
        }
        if before != (st.txns.len(), st.txns.iter().filter(|t| t.xfer == "stock").count()) {
            // 存不了也沒關係: 記憶體裡已經改好, 下次修改資料時會一起存
            let _ = self.save(&st);
        }
        *self.0.store.lock().unwrap() = st;
        let fx_path = path.with_file_name("assets-fx.json");
        self.0.fx.set_file(fx_path);
        self.0.quotes.set_file(path.with_file_name("assets-stock.json"));
        self.0.names.set_file(path.with_file_name("assets-stock-names.json"));
        self.bump();
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn save(&self, st: &Store) -> Result<(), String> {
        let path = self.0.file.lock().unwrap().clone();
        // 個人財務: 只有自己能讀
        crate::util::save_json_private(&path, st)
    }

    /// 改資料: 在鎖裡改, 成功才存
    fn edit<T>(&self, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
        let mut st = self.0.store.lock().unwrap();
        let mut copy = st.clone();
        let out = f(&mut copy)?;
        self.save(&copy)?;
        *st = copy;
        drop(st);
        self.bump();
        Ok(out)
    }

    pub fn overview(&self) -> Overview {
        let fx = self.0.fx.get();
        let st = self.0.store.lock().unwrap();
        // 持有的和自選的一起抓(快取的新舊是一起算的)
        let (q, quote_error, quotes_pending) = self.0.quotes.get(&watch::quote_codes(&st));
        let accounts: Vec<AccountView> = st.accounts.iter().map(|a| account_view(&st, a, &fx.rates, &q)).collect();
        let total = accounts.iter().map(|a| a.twd).sum::<f64>();
        let missing = accounts.iter().any(|a| a.missing_rate);
        let debt = -accounts.iter().map(|a| a.twd.min(0.0)).sum::<f64>();
        Overview {
            accounts,
            total_twd: (total * 100.0).round() / 100.0,
            debt_twd: (debt * 100.0).round() / 100.0,
            missing_rate: missing,
            fx,
            categories: st.categories.clone(),
            ver: self.version(),
            quotes_pending,
            quote_error,
            market_open: quotes::market_open(),
        }
    }

    /// 銀行帳戶和信用卡的支出(給訂閱找固定扣款用): 不含轉帳、換匯、信用卡繳款這類搬錢的
    pub fn spends(&self) -> Vec<Spend> {
        let st = self.0.store.lock().unwrap();
        let moving: Vec<&str> = st.categories.iter().filter(|c| c.kind != "out").map(|c| c.name.as_str()).collect();
        st.txns
            .iter()
            .filter(|t| {
                t.amount < 0.0 && t.link.is_empty() && t.xfer.is_empty() && !moving.contains(&t.category.as_str())
            })
            .filter_map(|t| {
                let a = st.accounts.iter().find(|a| a.id == t.account && (a.kind == "bank" || a.kind == "card"))?;
                Some(Spend {
                    id: t.id.clone(),
                    account_id: a.id.clone(),
                    account: a.name.clone(),
                    cur: t.cur.clone(),
                    date: t.date.clone(),
                    amount: -t.amount,
                    desc: if t.desc.trim().is_empty() { t.note.clone() } else { t.desc.clone() },
                    category: t.category.clone(),
                })
            })
            .collect()
    }

    /// 1 單位外幣是多少台幣(台幣是 1; 沒有匯率時 None)
    pub fn twd_rate(&self, cur: &str) -> Option<f64> {
        if cur.eq_ignore_ascii_case("TWD") || cur.is_empty() {
            return Some(1.0);
        }
        self.0.fx.get().rates.get(&cur.to_uppercase()).copied()
    }

    /// 一個帳戶的交易(依時間先後, 每個幣別分開算)與對帳點
    pub fn txns(&self, account: &str) -> Result<(Vec<TxnView>, Vec<Checkpoint>), String> {
        let fx = self.0.fx.get();
        let st = self.0.store.lock().unwrap();
        let acc = st.accounts.iter().find(|a| a.id == account).ok_or("找不到這個帳戶")?;
        let mut all = Vec::new();
        for w in &acc.wallets {
            all.extend(compute(&st, acc, w, &fx.rates).1);
        }
        for v in &mut all {
            v.peer = transfer::peer_of(&st, &v.txn);
        }
        let cps = st.checkpoints.iter().filter(|c| c.account == account).cloned().collect();
        Ok((all, cps))
    }

    pub fn add_account(&self, input: &AccountInput) -> Result<Account, String> {
        let name = clean(&input.name, 40);
        if name.is_empty() {
            return Err("請輸入帳戶名稱".into());
        }
        let (kind, card) = check_kind(input)?;
        let acc = Account {
            id: new_id(),
            name,
            bank: clean(&input.bank, 40),
            last4: clean(&input.last4, 8),
            note: clean(&input.note, 200),
            wallets: wallets_for(&kind, &input.wallets)?,
            created: now(),
            card,
            icon: 0,
            stock: None,
            kind,
        };
        self.edit(|st| {
            let mut acc = acc;
            if acc.kind == "stock" {
                acc.stock = Some(stock::check_info(&input.stock.clone().unwrap_or_default(), st, &acc.id)?);
                for (name, kind) in [(stock::SETTLE, "move"), (stock::DIVIDEND, "in"), (stock::REBATE, "in")] {
                    if !st.categories.iter().any(|c| c.name == name) {
                        st.categories.push(Category { name: name.into(), kind: kind.into() });
                    }
                }
            }
            st.accounts.push(acc.clone());
            Ok(acc)
        })
    }

    pub fn update_account(&self, id: &str, input: &AccountInput) -> Result<Account, String> {
        let name = clean(&input.name, 40);
        if name.is_empty() {
            return Err("請輸入帳戶名稱".into());
        }
        let (kind, card) = check_kind(input)?;
        let wallets = wallets_for(&kind, &input.wallets)?;
        self.edit(|st| {
            // 拿掉的幣別如果還有交易, 不能拿掉
            let acc = st.accounts.iter().find(|a| a.id == id).ok_or("找不到這個帳戶")?;
            if (acc.kind == "stock") != (kind == "stock") {
                return Err("證券帳戶和銀行帳戶、信用卡不能互換".into());
            }
            // 是證券帳戶對應的銀行帳戶時要有台幣
            if (kind != "bank" || !wallets.iter().any(|w| w.cur == "TWD"))
                && let Some(o) = st.accounts.iter().find(|o| o.stock.as_ref().is_some_and(|i| i.settle == id))
            {
                return Err(format!("這個帳戶是「{}」對應的銀行帳戶, 要是有台幣的銀行帳戶", o.name));
            }
            let info = if kind == "stock" {
                Some(stock::check_info(&input.stock.clone().unwrap_or_default(), st, id)?)
            } else {
                None
            };
            for w in &acc.wallets {
                if !wallets.iter().any(|x| x.cur == w.cur) && st.txns.iter().any(|t| t.account == id && t.cur == w.cur)
                {
                    return Err(format!("{} 還有交易, 要先刪除那些交易才能拿掉這個幣別", w.cur));
                }
            }
            let acc = st.accounts.iter_mut().find(|a| a.id == id).ok_or("找不到這個帳戶")?;
            acc.name = name;
            acc.bank = clean(&input.bank, 40);
            acc.last4 = clean(&input.last4, 8);
            acc.note = clean(&input.note, 200);
            acc.wallets = wallets;
            acc.kind = kind;
            acc.card = card;
            acc.stock = info;
            let out = acc.clone();
            if out.kind == "stock" {
                stock::sync(st, id);
            }
            Ok(out)
        })
    }

    /// 帳戶清單的順序: 照 ids 排, 沒列到的照原本順序放在後面
    pub fn reorder(&self, ids: &[String]) -> Result<(), String> {
        self.edit(|st| {
            reorder(&mut st.accounts, ids);
            Ok(())
        })
    }

    pub fn delete_account(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.accounts.len();
            st.accounts.retain(|a| a.id != id);
            if st.accounts.len() == n {
                return Err("找不到這個帳戶".into());
            }
            st.txns.retain(|t| t.account != id);
            st.checkpoints.retain(|c| c.account != id);
            st.trades.retain(|t| t.account != id);
            // 舊版自動記到銀行帳戶的交割刪掉
            stock::sync(st, id);
            transfer::tidy_links(st);
            Ok(())
        })?;
        let _ = std::fs::remove_file(self.icon_path(id));
        Ok(())
    }

    fn icon_path(&self, id: &str) -> PathBuf {
        self.0.file.lock().unwrap().with_file_name(ICON_DIR).join(format!("{id}.png"))
    }

    /// 帳戶圖示(瀏覽器已經裁好、縮好的 PNG)
    pub fn set_icon(&self, id: &str, png: &[u8]) -> Result<i64, String> {
        if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("圖示要是 PNG".into());
        }
        if png.len() > MAX_ICON {
            return Err("圖示太大".into());
        }
        self.edit(|st| {
            let acc = st.accounts.iter_mut().find(|a| a.id == id).ok_or("找不到這個帳戶")?;
            let path = self.icon_path(&acc.id);
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("無法建立 {}: {e}", dir.display()))?;
            }
            crate::util::write_atomic(&path, png)?;
            // 版本號拿來讓瀏覽器重新抓(同一秒內換兩次也要不同)
            acc.icon = chrono::Utc::now().timestamp_millis().max(acc.icon + 1);
            Ok(acc.icon)
        })
    }

    pub fn clear_icon(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let acc = st.accounts.iter_mut().find(|a| a.id == id).ok_or("找不到這個帳戶")?;
            acc.icon = 0;
            Ok(())
        })?;
        let _ = std::fs::remove_file(self.icon_path(id));
        Ok(())
    }

    pub fn icon(&self, id: &str) -> Option<Vec<u8>> {
        if !self.0.store.lock().unwrap().accounts.iter().any(|a| a.id == id && a.icon != 0) {
            return None;
        }
        std::fs::read(self.icon_path(id)).ok()
    }

    pub fn add_txn(&self, account: &str, input: &TxnInput) -> Result<Txn, String> {
        self.edit(|st| {
            let t = check_txn(input, &st.categories)?;
            let acc = st.accounts.iter().find(|a| a.id == account).ok_or("找不到這個帳戶")?;
            if !acc.wallets.iter().any(|w| w.cur == t.cur) {
                return Err(format!("這個帳戶沒有 {} 幣別(先在帳戶設定加上)", t.cur));
            }
            let seq = next_seq(st, account, &t.cur, &t.date);
            let peer = t.peer.clone();
            let peer_amount = t.peer_amount;
            let txn = make_txn(account, t, seq, "manual");
            learn(st, &txn);
            st.txns.push(txn.clone());
            if let Some(p) = peer {
                transfer::link_to(st, &txn.id, &p, peer_amount)?;
            }
            Ok(txn)
        })
    }

    pub fn update_txn(&self, id: &str, input: &TxnInput) -> Result<Txn, String> {
        self.edit(|st| {
            let t = check_txn(input, &st.categories)?;
            let old = st.txns.iter().find(|x| x.id == id).ok_or("找不到這筆交易")?.clone();
            let acc = st.accounts.iter().find(|a| a.id == old.account).ok_or("找不到這個帳戶")?;
            if !acc.wallets.iter().any(|w| w.cur == t.cur) {
                return Err(format!("這個帳戶沒有 {} 幣別", t.cur));
            }
            let seq = if old.date == t.date && old.cur == t.cur {
                old.seq
            } else {
                next_seq(st, &old.account, &t.cur, &t.date)
            };
            let x = st.txns.iter_mut().find(|x| x.id == id).unwrap();
            x.date = t.date;
            x.cur = t.cur;
            x.seq = seq;
            x.amount = t.amount;
            x.desc = t.desc;
            x.category = t.category;
            x.balance = t.balance;
            x.note = t.note;
            let txn = x.clone();
            learn(st, &txn);
            if let (Some(p), true) = (input.peer.as_ref(), txn.link.is_empty()) {
                transfer::link_to(st, &txn.id, p, t.peer_amount)?;
            }
            Ok(txn)
        })
    }

    pub fn delete_txn(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            if st.txns.iter().any(|t| t.id == id && t.xfer == "stock" && t.src == "trade") {
                return Err("這筆是股票交割(自動記的), 要改請到證券帳戶改那天的交易".into());
            }
            let n = st.txns.len();
            st.txns.retain(|t| t.id != id);
            if st.txns.len() == n {
                return Err("找不到這筆交易".into());
            }
            transfer::tidy_links(st);
            Ok(())
        })
    }

    pub fn add_checkpoint(&self, account: &str, input: &CheckpointInput) -> Result<Checkpoint, String> {
        self.edit(|st| {
            let c = check_cp(st, account, input)?;
            st.checkpoints.push(c.clone());
            Ok(c)
        })
    }

    pub fn delete_checkpoint(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.checkpoints.len();
            st.checkpoints.retain(|c| c.id != id);
            if st.checkpoints.len() == n { Err("找不到這個對帳點".into()) } else { Ok(()) }
        })
    }

    pub fn set_categories(&self, list: &[Category]) -> Result<Vec<Category>, String> {
        let mut out: Vec<Category> = Vec::new();
        for c in list {
            let name = clean(&c.name, 20);
            if name.is_empty() {
                continue;
            }
            if !matches!(c.kind.as_str(), "in" | "out" | "move") {
                return Err(format!("分類「{name}」的種類不對"));
            }
            if out.iter().any(|x| x.name == name) {
                return Err(format!("分類「{name}」重複了"));
            }
            out.push(Category { name, kind: c.kind.clone() });
        }
        if out.is_empty() {
            return Err("至少要有一個分類".into());
        }
        self.edit(|st| {
            // 刪掉的分類: 交易改成沒有分類, 記住的規則也拿掉
            for t in &mut st.txns {
                if !t.category.is_empty() && !out.iter().any(|c| c.name == t.category) {
                    t.category.clear();
                }
            }
            st.rules.retain(|_, v| out.iter().any(|c| &c.name == v));
            st.categories = out.clone();
            Ok(out)
        })
    }

    /// 讀一張截圖或 PDF(會花幾秒到幾十秒, 不要在 async 裡直接呼叫)。
    /// `orig` 是使用者上傳的原檔, 用來判斷匯入過沒有; 有密碼的 PDF 解開後的內容放 `image`
    pub fn scan(&self, account: &str, orig: &[u8], image: &[u8], mime: &str) -> Result<scan::ScanResult, String> {
        let hash = scan::hash(orig);
        let (acc, cats) = {
            let st = self.0.store.lock().unwrap();
            let acc = st.accounts.iter().find(|a| a.id == account).ok_or("找不到這個帳戶")?.clone();
            (acc, st.categories.clone())
        };
        let v = self.0.ai.ask_json_parts(scan::parts(image, mime, &acc, &cats, &today()))?;
        let st = self.0.store.lock().unwrap();
        let already = st.scans.contains(&hash);
        Ok(scan::build(&v, hash, already, &acc, &st.txns, &st.rules, &st.categories, &today()))
    }

    /// 匯入後的樣子(不存): 各幣別的餘額與對帳結果
    pub fn preview(&self, req: &ImportReq) -> Result<Vec<WalletView>, String> {
        let fx = self.0.fx.get();
        let st = self.0.store.lock().unwrap();
        let mut copy = st.clone();
        drop(st);
        apply_import(&mut copy, req)?;
        let acc = copy.accounts.iter().find(|a| a.id == req.account).unwrap();
        Ok(account_view(&copy, acc, &fx.rates, &BTreeMap::new()).views)
    }

    /// 統計: 每月收支與總資產走勢(scope: ""/"life"/"stock"; account 空字串 = 範圍內全部帳戶; months 0 = 全部)
    pub fn report(&self, scope: &str, account: &str, months: u32) -> report::Report {
        let now = self.0.fx.get().rates;
        let hist = self.0.fx.history();
        let st = self.0.store.lock().unwrap();
        // 股票: 每天的收盤價(還沒抓到的在背景抓, 先用成本算)
        let pending = self.0.quotes.ensure_history(&stock::traded_codes(&st, ""));
        let closes = self.0.quotes.closes();
        let price =
            |code: &str, d: &str| closes.get(code).and_then(|m| m.range(..=d.to_string()).next_back().map(|(_, v)| *v));
        let mut r = report::build(&st, &hist, &now, scope, account, months, &today(), &|acc: &str, d: &str| {
            stock::value_on(&st, acc, d, &price)
        });
        r.stock_pending = pending;
        r
    }

    // ---- 證券帳戶 ----

    pub fn trades(&self, account: &str) -> Result<Vec<stock::TradeView>, String> {
        let st = self.0.store.lock().unwrap();
        if !st.accounts.iter().any(|a| a.id == account && a.kind == "stock") {
            return Err("找不到這個證券帳戶".into());
        }
        Ok(stock::trade_views(&st, account))
    }

    /// 名稱: 有給就用, 不然用報價的(快取沒有就上網查)
    fn stock_name(&self, t: &stock::TradeInput) -> String {
        if !t.name.trim().is_empty() {
            return t.name.trim().to_string();
        }
        let Ok(code) = stock::norm_code(&t.code) else { return String::new() };
        self.0
            .quotes
            .cached_name(&code)
            .or_else(|| self.0.quotes.lookup(&code).ok().map(|q| q.name))
            .unwrap_or_default()
    }

    /// 改完交易: 算一遍(不能賣超過持有)
    fn after_trades(st: &mut Store, account: &str) -> Result<(), String> {
        stock::replay(st, account, None)?;
        stock::sync(st, account);
        Ok(())
    }

    pub fn add_trades(
        &self,
        account: &str,
        inputs: &[stock::TradeInput],
        src: &str,
        hashes: &[String],
    ) -> Result<Vec<stock::Trade>, String> {
        let names: Vec<String> = inputs.iter().map(|t| self.stock_name(t)).collect();
        self.edit(|st| {
            if !st.accounts.iter().any(|a| a.id == account && a.kind == "stock") {
                return Err("找不到這個證券帳戶".into());
            }
            let mut out = Vec::new();
            for (i, (t, name)) in inputs.iter().zip(names).enumerate() {
                let mut tr = stock::make_trade(account, t, name, src)?;
                tr.created += i as i64;
                out.push(tr.clone());
                st.trades.push(tr);
            }
            for h in hashes {
                if h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()) && !st.scans.contains(h) {
                    st.scans.push(h.clone());
                }
            }
            Self::after_trades(st, account)?;
            Ok(out)
        })
    }

    pub fn update_trade(&self, id: &str, input: &stock::TradeInput) -> Result<stock::Trade, String> {
        let name = self.stock_name(input);
        self.edit(|st| {
            let i = st.trades.iter().position(|t| t.id == id).ok_or("找不到這筆交易")?;
            let old = st.trades[i].clone();
            let mut t = stock::make_trade(&old.account, input, name, &old.src)?;
            t.id = old.id;
            t.created = old.created;
            st.trades[i] = t.clone();
            // 改了現金股利的日期等: link 是用 id 的, 不受影響
            Self::after_trades(st, &old.account)?;
            Ok(t)
        })
    }

    pub fn delete_trade(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let acc = st.trades.iter().find(|t| t.id == id).map(|t| t.account.clone()).ok_or("找不到這筆交易")?;
            st.trades.retain(|t| t.id != id);
            Self::after_trades(st, &acc)
        })
    }

    /// 券商截圖: AI 讀出成交、股利、庫存(不存)
    pub fn stock_scan(&self, account: &str, image: &[u8], mime: &str) -> Result<stock_scan::StockScan, String> {
        let hash = scan::hash(image);
        let acc = {
            let st = self.0.store.lock().unwrap();
            st.accounts.iter().find(|a| a.id == account && a.kind == "stock").ok_or("找不到這個證券帳戶")?.clone()
        };
        let v = self.0.ai.ask_json_parts(stock_scan::parts(image, mime, &acc, &today()))?;
        let st = self.0.store.lock().unwrap();
        let already = st.scans.contains(&hash);
        Ok(stock_scan::build(&v, hash, already, &acc, &st, &today()))
    }

    /// 查股票代號: 名稱、現價、手續費和稅的估算(依這個帳戶的折扣)
    pub fn lookup(&self, account: &str, code: &str, shares: f64, price: f64) -> Result<serde_json::Value, String> {
        let code = stock::norm_code(code)?;
        let q = self.0.quotes.lookup(&code)?;
        let info = self
            .0
            .store
            .lock()
            .unwrap()
            .accounts
            .iter()
            .find(|a| a.id == account)
            .and_then(|a| a.stock.clone())
            .unwrap_or_default();
        let p = if price > 0.0 { price } else { q.price };
        Ok(serde_json::json!({
            "quote": q,
            "fee": if shares > 0.0 { stock::estimate_fee(&info, shares, p) } else { 0.0 },
            "tax": if shares > 0.0 { stock::estimate_tax(&code, shares, p) } else { 0.0 },
        }))
    }

    /// 統計裡某個分類的交易(month 空字串 = 從 from 到今天)
    pub fn report_rows(
        &self,
        scope: &str,
        account: &str,
        month: &str,
        from: &str,
        cat: &str,
        income: bool,
    ) -> Vec<report::Row> {
        let now = self.0.fx.get().rates;
        let hist = self.0.fx.history();
        let st = self.0.store.lock().unwrap();
        report::rows(&st, &hist, &now, scope, account, month, from, cat, income)
    }

    pub fn import(&self, req: &ImportReq) -> Result<usize, String> {
        self.edit(|st| apply_import(st, req))
    }
}

fn reorder(list: &mut [Account], ids: &[String]) {
    let pos = |a: &Account| ids.iter().position(|x| *x == a.id).unwrap_or(usize::MAX);
    // 穩定排序: 沒列到的(MAX)保持原本先後
    list.sort_by_key(pos);
}

fn next_seq(st: &Store, account: &str, cur: &str, date: &str) -> i64 {
    st.txns
        .iter()
        .filter(|t| t.account == account && t.cur == cur && t.date == date)
        .map(|t| t.seq)
        .max()
        .map_or(0, |m| m + 1)
}

fn make_txn(account: &str, t: TxnInput, seq: i64, src: &str) -> Txn {
    let TxnInput { date, cur, amount, desc, category, balance, note, .. } = t;
    let t = TxnInput { date, cur, amount, desc, category, balance, note, ..Default::default() };
    Txn {
        id: new_id(),
        account: account.to_string(),
        cur: t.cur,
        date: t.date,
        seq,
        amount: t.amount,
        desc: t.desc,
        category: t.category,
        balance: t.balance,
        note: t.note,
        src: src.into(),
        created: now(),
        link: String::new(),
        xfer: String::new(),
    }
}

/// 記住「摘要 → 分類」
fn learn(st: &mut Store, t: &Txn) {
    let k = desc_key(&t.desc);
    if k.chars().count() >= 2 && !t.category.is_empty() {
        st.rules.insert(k, t.category.clone());
    }
}

fn check_cp(st: &Store, account: &str, input: &CheckpointInput) -> Result<Checkpoint, String> {
    let cur = norm_cur(&input.cur)?;
    if !valid_date(&input.date) {
        return Err("對帳點的日期不對".into());
    }
    let acc = st.accounts.iter().find(|a| a.id == account).ok_or("找不到這個帳戶")?;
    if !acc.wallets.iter().any(|w| w.cur == cur) {
        return Err(format!("這個帳戶沒有 {cur} 幣別"));
    }
    Ok(Checkpoint {
        id: new_id(),
        account: account.into(),
        cur,
        date: input.date.clone(),
        balance: finite(input.balance, "餘額")?,
        created: now(),
    })
}

fn apply_import(st: &mut Store, req: &ImportReq) -> Result<usize, String> {
    let ai = st.accounts.iter().position(|a| a.id == req.account).ok_or("找不到這個帳戶")?;
    let txns: Vec<TxnInput> = req.txns.iter().map(|t| check_txn(t, &st.categories)).collect::<Result<_, _>>()?;
    // 新的幣別
    for w in &req.new_wallets {
        let cur = norm_cur(&w.cur)?;
        if st.accounts[ai].wallets.iter().any(|x| x.cur == cur) {
            continue;
        }
        let first = txns.iter().filter(|t| t.cur == cur).map(|t| t.date.clone()).min();
        let start_date = if valid_date(&w.start_date) {
            w.start_date.clone()
        } else {
            first.map(|d| day_before(&d)).unwrap_or_else(today)
        };
        st.accounts[ai]
            .wallets
            .push(Wallet { cur, start_date, start_balance: finite(w.start_balance, "起始餘額")? });
    }
    for t in &txns {
        if !st.accounts[ai].wallets.iter().any(|w| w.cur == t.cur) {
            return Err(format!("帳戶沒有 {} 幣別", t.cur));
        }
    }
    let n = txns.len();
    let mut links = Vec::new();
    for t in txns {
        let seq = next_seq(st, &req.account, &t.cur, &t.date);
        let peer = t.peer.clone().map(|p| (p, t.peer_amount));
        let txn = make_txn(&req.account, t, seq, "scan");
        learn(st, &txn);
        if let Some(p) = peer {
            links.push((txn.id.clone(), p));
        }
        st.txns.push(txn);
    }
    for (id, (p, amount)) in links {
        transfer::link_to(st, &id, &p, amount)?;
    }
    for u in &req.updates {
        let Some(t) = st.txns.iter_mut().find(|t| t.id == u.id && t.account == req.account) else { continue };
        if let Some(b) = u.balance.filter(|_| t.balance.is_none()) {
            t.balance = Some(finite(b, "餘額")?);
        }
        // 先幫這邊建的那筆(等對方入帳), 現在銀行有紀錄了
        if t.src == "auto" || t.src == "trade" {
            t.src = "scan".into();
        }
        if let Some(d) = u.date.as_ref().filter(|d| valid_date(d) && !t.xfer.is_empty() && **d != t.date) {
            t.date = d.clone();
        }
    }
    for c in &req.checkpoints {
        let cp = check_cp(st, &req.account, c)?;
        // 同一天同幣別的對帳點只留新的
        st.checkpoints.retain(|x| !(x.account == cp.account && x.cur == cp.cur && x.date == cp.date));
        st.checkpoints.push(cp);
    }
    for h in &req.hashes {
        if h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()) && !st.scans.contains(h) {
            st.scans.push(h.clone());
        }
    }
    if st.scans.len() > MAX_SCAN_HASHES {
        let extra = st.scans.len() - MAX_SCAN_HASHES;
        st.scans.drain(..extra);
    }
    Ok(n)
}

// ---- Plugin ----

pub struct Assets {
    shared: Shared,
}

impl Assets {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

pub fn money(x: f64, cur: &str) -> String {
    let neg = x < 0.0;
    let s = format!("{:.2}", x.abs());
    let (int, frac) = s.split_once('.').unwrap_or((&s, "00"));
    let mut g = String::new();
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i).is_multiple_of(3) {
            g.push(',');
        }
        g.push(c);
    }
    let frac = if frac == "00" { String::new() } else { format!(".{frac}") };
    format!("{}{cur} {g}{frac}", if neg { "-" } else { "" })
}

impl Plugin for Assets {
    fn name(&self) -> &str {
        "assets"
    }

    fn description(&self) -> &str {
        "資產: 銀行帳戶的餘額與交易(截圖給 AI 讀), 外幣換算台幣"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("list", "列出帳戶與餘額"), ("fx", "目前的匯率")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("file", "資料檔", FILE.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "file" if !value.trim().is_empty() => {
                *self.shared.0.file.lock().unwrap() = PathBuf::from(value.trim());
                self.shared.reload();
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] => {
                let o = self.shared.overview();
                if o.accounts.is_empty() {
                    ctx.info("  還沒有帳戶(到網頁的「資產」新增)");
                }
                for a in &o.accounts {
                    let bal: Vec<String> = a.views.iter().map(|v| money(v.balance, &v.cur)).collect();
                    ctx.info(format!(
                        "  {}  {}{}",
                        a.account.name,
                        bal.join(", "),
                        if a.views.iter().any(|v| v.issue.is_some()) { "  (對帳不符)" } else { "" }
                    ));
                }
                ctx.info(format!(
                    "  總資產 {}{}",
                    money(o.total_twd, "TWD"),
                    if o.missing_rate { "(有幣別沒有匯率)" } else { "" }
                ));
            }
            ["fx"] => {
                let r = self.shared.0.fx.get();
                if r.rates.is_empty() {
                    ctx.info("  還沒有匯率(打開網頁的「資產」會自動抓)");
                }
                for c in ["USD", "JPY", "EUR", "CNY", "HKD", "AUD", "GBP"] {
                    if let Some(x) = r.rates.get(c) {
                        ctx.info(format!("  {c} {x:.4}"));
                    }
                }
                if !r.date.is_empty() {
                    ctx.info(format!("  ({} 更新)", r.date));
                }
            }
            _ => ctx.error("用法: 輸入 'help assets' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("資產", "assets", "green"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("assets")
    }

    fn web_card(&self) -> Option<Card> {
        let o = self.shared.overview();
        Some(Card::new().summary(if o.accounts.is_empty() {
            "還沒有帳戶".to_string()
        } else {
            format!("總資產 {}", money(o.total_twd, "NT"))
        }))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (Store, Account) {
        let acc = Account {
            id: "a1".into(),
            kind: "bank".into(),
            name: "薪轉".into(),
            bank: String::new(),
            last4: String::new(),
            note: String::new(),
            wallets: vec![Wallet { cur: "TWD".into(), start_date: "2026-11-01".into(), start_balance: 1000.0 }],
            created: 0,
            icon: 0,
            stock: None,
            card: None,
        };
        let st = Store { accounts: vec![acc.clone()], categories: default_categories(), ..Default::default() };
        (st, acc)
    }

    fn t(date: &str, amount: f64, balance: Option<f64>) -> TxnInput {
        TxnInput {
            date: date.into(),
            cur: "TWD".into(),
            amount,
            desc: "x".into(),
            category: String::new(),
            balance,
            note: String::new(),
            ..Default::default()
        }
    }

    #[test]
    fn reorder_accounts() {
        let (_, acc) = store();
        let mk = |id: &str| Account { id: id.into(), ..acc.clone() };
        let mut list = vec![mk("a"), mk("b"), mk("c"), mk("d")];
        reorder(&mut list, &["c".into(), "a".into(), "zz".into()]);
        let ids: Vec<&str> = list.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["c", "a", "b", "d"]);
    }

    #[test]
    fn balances_and_reconcile() {
        let (mut st, acc) = store();
        let req = |txns| ImportReq {
            account: "a1".into(),
            hashes: vec![],
            txns,
            checkpoints: vec![],
            new_wallets: vec![],
            updates: vec![],
        };
        // 起始日當天的不算; 同一天匯入順序顛倒也能用餘額接起來
        apply_import(
            &mut st,
            &req(vec![
                t("2026-11-01", 999.0, None),
                t("2026-11-02", -300.0, Some(1200.0)),
                t("2026-11-02", 500.0, Some(1500.0)),
            ]),
        )
        .unwrap();
        let rates = BTreeMap::new();
        let (v, list) = compute(&st, &acc, &acc.wallets[0], &rates);
        assert_eq!(v.balance, 1200.0);
        assert_eq!(v.count, 2);
        assert!(v.issue.is_none());
        assert_eq!(v.checked, 2);
        assert_eq!(list[0].running, None);
        assert_eq!(list[1].running, Some(1500.0));
        assert_eq!(v.twd, Some(1200.0));
        // 讀錯一筆: 從那筆開始不符
        apply_import(&mut st, &req(vec![t("2026-11-03", -100.0, Some(1050.0))])).unwrap();
        let (v, _) = compute(&st, &acc, &acc.wallets[0], &rates);
        let i = v.issue.unwrap();
        assert_eq!((i.date.as_str(), i.shown, i.expected), ("2026-11-03", 1050.0, 1100.0));
        // 對帳點
        let mut st2 = store().0;
        apply_import(
            &mut st2,
            &ImportReq {
                checkpoints: vec![CheckpointInput { cur: "twd".into(), date: "2026-11-05".into(), balance: 900.0 }],
                ..req(vec![t("2026-11-03", -100.0, None)])
            },
        )
        .unwrap();
        let (v, _) = compute(&st2, &acc, &acc.wallets[0], &rates);
        assert!(v.issue.is_none());
        assert_eq!(v.checked, 1);
        // 對帳點不符
        apply_import(
            &mut st2,
            &ImportReq {
                checkpoints: vec![CheckpointInput { cur: "TWD".into(), date: "2026-11-06".into(), balance: 800.0 }],
                ..req(vec![])
            },
        )
        .unwrap();
        let (v, _) = compute(&st2, &acc, &acc.wallets[0], &rates);
        let i = v.issue.unwrap();
        assert_eq!((i.txn, i.shown, i.expected), (None, 800.0, 900.0));
    }

    #[test]
    fn checkpoint_then_same_day_txn() {
        // 截圖記下今天的餘額之後, 才記一筆今天的交易: 不算進那次對帳
        let (mut st, acc) = store();
        let req = ImportReq {
            account: "a1".into(),
            hashes: vec![],
            txns: vec![t("2026-11-05", -100.0, None)],
            checkpoints: vec![CheckpointInput { cur: "TWD".into(), date: "2026-11-05".into(), balance: 900.0 }],
            new_wallets: vec![],
            updates: vec![],
        };
        apply_import(&mut st, &req).unwrap();
        let mut later = make_txn("a1", t("2026-11-05", -50.0, None), 9, "manual");
        later.created += 10;
        st.txns.push(later);
        let (v, _) = compute(&st, &acc, &acc.wallets[0], &BTreeMap::new());
        assert_eq!(v.balance, 850.0);
        assert!(v.issue.is_none());
        assert_eq!(v.checked, 1);
    }

    #[test]
    fn new_wallet_and_rules() {
        let (mut st, _) = store();
        let mut usd = t("2026-11-10", 100.0, Some(600.0));
        usd.cur = "usd".into();
        usd.desc = "利息 202611".into();
        usd.category = "利息".into();
        let req = ImportReq {
            account: "a1".into(),
            hashes: vec!["ab".repeat(32)],
            txns: vec![usd],
            checkpoints: vec![],
            new_wallets: vec![Wallet { cur: "USD".into(), start_date: String::new(), start_balance: 500.0 }],
            updates: vec![],
        };
        assert_eq!(apply_import(&mut st, &req).unwrap(), 1);
        let w = &st.accounts[0].wallets[1];
        assert_eq!((w.cur.as_str(), w.start_date.as_str(), w.start_balance), ("USD", "2026-11-09", 500.0));
        assert_eq!(st.rules.get(&desc_key("利息 202612")).map(String::as_str), Some("利息"));
        assert_eq!(st.scans.len(), 1);
        let mut rates = BTreeMap::new();
        rates.insert("USD".to_string(), 32.0);
        let v = account_view(&st, &st.accounts[0], &rates, &BTreeMap::new());
        assert_eq!(v.twd, 1000.0 + 600.0 * 32.0);
        // 不存在的分類、壞日期
        let mut bad = t("2026-13-01", 1.0, None);
        assert!(check_txn(&bad, &st.categories).is_err());
        bad.date = "2026-11-11".into();
        bad.category = "沒有這個".into();
        assert!(check_txn(&bad, &st.categories).is_err());
    }

    #[test]
    fn formats_money() {
        assert_eq!(money(1234567.5, "TWD"), "TWD 1,234,567.50");
        assert_eq!(money(-100.0, "USD"), "-USD 100");
        assert_eq!(norm_cur("ntd").unwrap(), "TWD");
        assert!(norm_cur("US").is_err());
    }
}
