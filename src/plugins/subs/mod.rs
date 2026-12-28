//! Subs plugin: 訂閱與固定支出。Netflix、電信、保險這類固定扣款: 每月、每年花多少, 下次什麼時候扣。
//!
//! - 來源一: 資產的交易(`detect`)。同一個摘要、間隔固定(每週、每月、每季、半年、每年)、金額差不多的支出,
//!   不用 AI, 每次打開都重新算
//! - 來源二: 郵件(`mail`)。在背景搜尋訂閱、續訂、收據、帳單類的信, AI 挑出固定支出
//! - 找到的先列在「建議」, 使用者按加入或忽略(忽略的記下來, 不再出現)
//! - 加入的訂閱: 每月、每年總額(外幣用資產的匯率換成台幣), 下次扣款日;
//!   從資產加入的會跟著新的交易更新上次扣款日, 金額變了記下來(漲價)
//! - 續約前提醒(推播): 預設只提醒每季以上的(每月的太多), 見設定
//! - 存在 subs.json, 只存一台(和資產、AI 同一台, 網頁的請求會轉過去)

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{Months, NaiveDate};
use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::assets::Spend;
use crate::webui::{Card, Status, WebMeta};

pub mod mail;

const FILE: &str = crate::data_path!("subs.json");
const MAX_NAME: usize = 80;
/// 預設: 扣款前幾天提醒
const REMIND_DAYS: i64 = 3;

pub fn cycle_label(c: &str) -> &'static str {
    match c {
        "weekly" => "每週",
        "quarterly" => "每季",
        "halfyear" => "每半年",
        "yearly" => "每年",
        _ => "每月",
    }
}

/// 中文或英文的週期 → 代碼
pub fn parse_cycle(s: &str) -> Option<&'static str> {
    Some(match s.trim().to_lowercase().as_str() {
        "weekly" | "week" | "每週" | "每周" | "週" => "weekly",
        "monthly" | "month" | "每月" | "月" => "monthly",
        "quarterly" | "quarter" | "每季" | "季" | "每三個月" => "quarterly",
        "halfyear" | "half-yearly" | "semiannual" | "每半年" | "半年" => "halfyear",
        "yearly" | "annual" | "annually" | "year" | "每年" | "年" => "yearly",
        _ => return None,
    })
}

/// 大約幾天一次
fn cycle_days(c: &str) -> i64 {
    match c {
        "weekly" => 7,
        "quarterly" => 91,
        "halfyear" => 182,
        "yearly" => 365,
        _ => 30,
    }
}

/// 換算成每月(每年 ÷ 12)
pub fn monthly_factor(c: &str) -> f64 {
    match c {
        "weekly" => 52.0 / 12.0,
        "quarterly" => 1.0 / 3.0,
        "halfyear" => 1.0 / 6.0,
        "yearly" => 1.0 / 12.0,
        _ => 1.0,
    }
}

/// 下一次: 加一個週期(月底的日子會落在下個月的最後一天)
pub fn add_cycle(d: NaiveDate, c: &str) -> NaiveDate {
    let months = match c {
        "weekly" => return d + chrono::Duration::days(7),
        "quarterly" => 3,
        "halfyear" => 6,
        "yearly" => 12,
        _ => 1,
    };
    d.checked_add_months(Months::new(months)).unwrap_or(d)
}

fn parse_date(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s.get(..10)?, "%Y-%m-%d").ok()
}

pub fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

/// 比對用的名稱: 小寫, 去掉數字、空白、符號(日期、卡號末碼、訂單編號每次不一樣)
pub fn key_of(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphabetic()).collect()
}

/// 來源: 資產的一筆交易(account = 帳戶 id, id = 交易 id), 或一封信(account = 郵件帳號, id = Gmail 信件 id)
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Link {
    /// "txn" 或 "mail"
    pub kind: String,
    pub account: String,
    pub id: String,
}

impl Link {
    fn txn(s: &Spend) -> Self {
        Self { kind: "txn".into(), account: s.account_id.clone(), id: s.id.clone() }
    }
}

/// 一筆扣款紀錄
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Payment {
    pub date: String,
    pub amount: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Sub {
    pub id: String,
    pub name: String,
    pub amount: f64,
    /// 幣別(TWD、USD…)
    pub cur: String,
    pub cycle: String,
    /// 下次扣款日 YYYY-MM-DD(可以空白)
    #[serde(default)]
    pub next: String,
    #[serde(default)]
    pub category: String,
    /// 從哪個帳戶或卡扣
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub note: String,
    /// "manual"、"assets"、"mail"
    #[serde(default)]
    pub source: String,
    /// 資產交易的比對名稱(`key_of` 摘要); 有的話跟著新的交易更新
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub matcher: String,
    /// 已經取消(保留紀錄, 不算進總額)
    #[serde(default)]
    pub cancelled: bool,
    /// 看到的扣款(新的在後)
    #[serde(default)]
    pub history: Vec<Payment>,
    /// 最近一次的來源(打開來看)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<Link>,
    /// 價格變動的說明(例如「390 → 420」), 使用者看過後清掉
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub changed: String,
    pub created: i64,
    pub updated: i64,
}

/// 找到的、可能是訂閱的
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Candidate {
    /// 比對名稱(忽略、去重複用)
    pub key: String,
    /// "assets" 或 "mail"
    pub source: String,
    pub name: String,
    pub amount: f64,
    pub cur: String,
    pub cycle: String,
    /// 上次扣款(或信件的日期)
    pub last: String,
    pub next: String,
    #[serde(default)]
    pub account: String,
    #[serde(default)]
    pub category: String,
    /// 看到幾次
    #[serde(default)]
    pub count: usize,
    /// 依據: 每次的日期、金額; 或是哪封信
    #[serde(default)]
    pub evidence: String,
    /// 最近一次的來源(打開來看)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<Link>,
}

/// 新增或修改(沒給的欄位不變)
#[derive(Debug, Default, Deserialize)]
pub struct Edit {
    pub name: Option<String>,
    pub amount: Option<f64>,
    pub cur: Option<String>,
    pub cycle: Option<String>,
    pub next: Option<String>,
    pub category: Option<String>,
    pub account: Option<String>,
    pub note: Option<String>,
    pub cancelled: Option<bool>,
    /// 新增時: 從建議加入的來源與比對名稱
    pub source: Option<String>,
    pub matcher: Option<String>,
    /// 清掉價格變動的提示
    pub seen_change: Option<bool>,
    /// 新增時: 建議的來源(打開來看)
    pub link: Option<Link>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    subs: Vec<Sub>,
    /// 忽略的建議(比對名稱)
    #[serde(default)]
    dismissed: Vec<String>,
    /// 郵件找到的建議
    #[serde(default)]
    mail: Vec<Candidate>,
    /// 已經提醒過的(id:扣款日)
    #[serde(default)]
    notified: Vec<String>,
}

// ---------------------------------------------------------------- 從資產找

/// 週期與那個週期允許的間隔(天)
const RANGES: &[(&str, i64, i64, usize)] = &[
    // (週期, 最短, 最長, 至少幾次)
    ("weekly", 5, 9, 4),
    ("monthly", 25, 35, 3),
    ("quarterly", 80, 100, 2),
    ("halfyear", 170, 195, 2),
    ("yearly", 350, 380, 2),
];

fn median(v: &mut [f64]) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    if v.is_empty() { 0.0 } else { v[v.len() / 2] }
}

/// 從支出找固定扣款: 同一個摘要、同一個幣別, 間隔固定、金額差不多; 太久沒扣的(可能取消了)不列
pub fn detect(spends: &[Spend], today: NaiveDate) -> Vec<Candidate> {
    let mut groups: BTreeMap<(String, String), Vec<&Spend>> = BTreeMap::new();
    for s in spends {
        let k = key_of(&s.desc);
        // 太短的(例如只剩一個字)容易混在一起
        if k.chars().count() < 2 {
            continue;
        }
        groups.entry((k, s.cur.clone())).or_default().push(s);
    }
    let mut out = Vec::new();
    for ((key, cur), mut v) in groups {
        v.retain(|s| parse_date(&s.date).is_some());
        v.sort_by(|a, b| a.date.cmp(&b.date));
        // 同一天好幾筆: 只算一次(例如分開刷)
        v.dedup_by(|a, b| a.date == b.date);
        if v.len() < 2 {
            continue;
        }
        let dates: Vec<NaiveDate> = v.iter().filter_map(|s| parse_date(&s.date)).collect();
        let gaps: Vec<i64> = dates.windows(2).map(|w| (w[1] - w[0]).num_days()).collect();
        let mut sorted: Vec<f64> = gaps.iter().map(|g| *g as f64).collect();
        let mid = median(&mut sorted) as i64;
        let Some(&(cycle, lo, hi, min)) = RANGES.iter().find(|(_, lo, hi, _)| mid >= *lo && mid <= *hi) else {
            continue;
        };
        let mut amounts: Vec<f64> = v.iter().map(|s| s.amount).collect();
        let amt_mid = median(&mut amounts.clone());
        let same_amount = amounts.iter().all(|a| (a - amt_mid).abs() <= amt_mid * 0.01);
        // 每月的只有兩次: 金額要一模一樣才算
        let need = if cycle == "monthly" && same_amount { 2 } else { min };
        if v.len() < need {
            continue;
        }
        let ok_gaps = gaps.iter().filter(|g| **g >= lo && **g <= hi).count();
        let ok_amounts = amounts.iter().filter(|a| (*a - amt_mid).abs() <= amt_mid * 0.15).count();
        if (ok_gaps as f64) < (gaps.len() as f64 * 0.7).ceil() || (ok_amounts as f64) < (amounts.len() as f64 * 0.7) {
            continue;
        }
        let last = *dates.last().unwrap_or(&today);
        // 超過一個半週期沒有扣: 可能取消了
        if (today - last).num_days() > cycle_days(cycle) * 3 / 2 + 7 {
            continue;
        }
        let latest = v.last().copied().unwrap_or(v[0]);
        amounts.reverse();
        let evidence = v
            .iter()
            .rev()
            .take(6)
            .map(|s| format!("{} {}", &s.date[5..], fmt_money(s.amount)))
            .collect::<Vec<_>>()
            .join(" · ");
        out.push(Candidate {
            key,
            source: "assets".into(),
            name: clean_name(&latest.desc),
            amount: latest.amount,
            cur,
            cycle: cycle.into(),
            last: latest.date.clone(),
            next: add_cycle(last, cycle).to_string(),
            account: latest.account.clone(),
            category: latest.category.clone(),
            count: v.len(),
            evidence,
            link: Some(Link::txn(latest)),
        });
    }
    out
}

/// 摘要當名稱: 去掉有數字的片段(日期、末碼、訂單編號)
fn clean_name(desc: &str) -> String {
    let words: Vec<&str> = desc.split_whitespace().filter(|w| !w.chars().any(|c| c.is_ascii_digit())).collect();
    if words.is_empty() { desc.trim().to_string() } else { words.join(" ") }
}

pub fn fmt_money(v: f64) -> String {
    let neg = v < 0.0;
    let v = v.abs();
    let whole = v.trunc() as i64;
    let frac = ((v - v.trunc()) * 100.0).round() as i64;
    let mut s = whole.to_string();
    let mut i = s.len() as i64 - 3;
    while i > 0 {
        s.insert(i as usize, ',');
        i -= 3;
    }
    if frac > 0 {
        s.push_str(&format!(".{frac:02}"));
    }
    if neg { format!("-{s}") } else { s }
}

// ---------------------------------------------------------------- 狀態

/// 網頁用: 一個訂閱加上換算的金額
#[derive(Debug, Clone, Serialize)]
pub struct SubView {
    #[serde(flatten)]
    pub sub: Sub,
    /// 換算成每月的台幣(沒有匯率時 None)
    pub monthly_twd: Option<f64>,
    /// 離下次扣款幾天
    pub days: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Overview {
    pub subs: Vec<SubView>,
    pub candidates: Vec<Candidate>,
    pub monthly_twd: f64,
    pub yearly_twd: f64,
    /// 有外幣沒有匯率(總額少算)
    pub missing_rate: bool,
    pub scan: mail::MailScan,
    pub has_assets: bool,
    pub has_mail: bool,
    pub ver: u64,
}

struct Inner {
    file: PathBuf,
    store: Mutex<Store>,
    assets: Option<crate::plugins::assets::Shared>,
    ai: Option<crate::plugins::ai::Shared>,
    mail: Option<crate::plugins::mail::Shared>,
    scan: Mutex<mail::MailScan>,
    logs: Mutex<Vec<(bool, String)>>,
    version: AtomicU64,
    remind_days: AtomicI64,
    remind_monthly: AtomicBool,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Shared {
    pub fn new(
        assets: crate::plugins::assets::Shared,
        ai: crate::plugins::ai::Shared,
        mail: crate::plugins::mail::Shared,
    ) -> Self {
        Self::build(PathBuf::from(FILE), Some(assets), Some(ai), Some(mail))
    }

    fn build(
        file: PathBuf,
        assets: Option<crate::plugins::assets::Shared>,
        ai: Option<crate::plugins::ai::Shared>,
        mail: Option<crate::plugins::mail::Shared>,
    ) -> Self {
        let store = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self(Arc::new(Inner {
            file,
            store: Mutex::new(store),
            assets,
            ai,
            mail,
            scan: Mutex::new(mail::MailScan::default()),
            logs: Mutex::new(Vec::new()),
            version: AtomicU64::new(1),
            remind_days: AtomicI64::new(REMIND_DAYS),
            remind_monthly: AtomicBool::new(false),
        }))
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    fn save(&self, st: &Store) -> Result<(), String> {
        if self.0.file.as_os_str().is_empty() {
            return Ok(());
        }
        // 個人財務: 只有自己能讀
        crate::util::save_json_private(&self.0.file, st)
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

    fn spends(&self) -> Vec<Spend> {
        self.0.assets.as_ref().map(crate::plugins::assets::Shared::spends).unwrap_or_default()
    }

    fn rate(&self, cur: &str) -> Option<f64> {
        match &self.0.assets {
            Some(a) => a.twd_rate(cur),
            None => cur.eq_ignore_ascii_case("TWD").then_some(1.0),
        }
    }

    pub fn list(&self) -> Vec<Sub> {
        let mut v = self.0.store.lock().unwrap().subs.clone();
        v.sort_by(|a, b| a.cancelled.cmp(&b.cancelled).then_with(|| a.next.cmp(&b.next)).then(a.name.cmp(&b.name)));
        v
    }

    /// 跟著資產的新交易更新(上次扣款、下次扣款、漲價), 手動的過了扣款日就往後推一期
    pub fn refresh(&self) {
        self.refresh_with(&self.spends(), today());
    }

    fn refresh_with(&self, spends: &[Spend], today: NaiveDate) {
        let mut changes: Vec<String> = Vec::new();
        let r = self.edit(|st| {
            let mut any = false;
            for s in st.subs.iter_mut().filter(|s| !s.cancelled) {
                if !s.matcher.is_empty() {
                    let mut mine: Vec<&Spend> =
                        spends.iter().filter(|x| x.cur == s.cur && key_of(&x.desc) == s.matcher).collect();
                    mine.sort_by(|a, b| a.date.cmp(&b.date));
                    // 舊版加入的沒有來源: 補上最近一筆
                    if s.link.is_none()
                        && let Some(p) = mine.last()
                    {
                        s.link = Some(Link::txn(p));
                        any = true;
                    }
                    for p in mine {
                        if s.history.iter().any(|h| h.date == p.date) {
                            continue;
                        }
                        // 比上次記錄的還舊: 補進紀錄就好
                        let newest = s.history.last().is_none_or(|h| p.date > h.date);
                        s.history.push(Payment { date: p.date.clone(), amount: p.amount });
                        s.history.sort_by(|a, b| a.date.cmp(&b.date));
                        any = true;
                        if newest {
                            s.link = Some(Link::txn(p));
                            if (p.amount - s.amount).abs() > s.amount.max(1.0) * 0.01 {
                                s.changed = format!("{} → {}", fmt_money(s.amount), fmt_money(p.amount));
                                changes.push(format!("subs: {} 金額變了: {}", s.name, s.changed));
                                s.amount = p.amount;
                            }
                            if let Some(d) = parse_date(&p.date) {
                                s.next = add_cycle(d, &s.cycle).to_string();
                            }
                        }
                    }
                }
                // 過了扣款日(資產還沒有這筆、或是手動的): 往後推到今天之後
                if let Some(mut d) = parse_date(&s.next) {
                    // 有比對資產的: 多等幾天(交易可能還沒匯入)
                    let grace = if s.matcher.is_empty() { 0 } else { 10 };
                    let before = d;
                    while d + chrono::Duration::days(grace) < today {
                        d = add_cycle(d, &s.cycle);
                    }
                    if d != before {
                        s.next = d.to_string();
                        any = true;
                    }
                }
            }
            if any { Ok(()) } else { Err(String::new()) }
        });
        if r.is_ok() && !changes.is_empty() {
            self.0.logs.lock().unwrap().extend(changes.into_iter().map(|c| (true, c)));
        }
    }

    /// 建議: 資產找到的(每次重新算) + 郵件找到的; 已經加入的、忽略的不列
    pub fn candidates(&self) -> Vec<Candidate> {
        let found = detect(&self.spends(), today());
        let st = self.0.store.lock().unwrap();
        let taken = |c: &Candidate| {
            st.dismissed.contains(&c.key)
                || st.subs.iter().any(|s| {
                    let k = key_of(&s.name);
                    s.matcher == c.key || k == c.key || (!k.is_empty() && (c.key.contains(&k) || k.contains(&c.key)))
                })
        };
        let mut out: Vec<Candidate> = found.into_iter().filter(|c| !taken(c)).collect();
        for c in st.mail.iter().filter(|c| !taken(c)) {
            // 資產也找到同一個: 用資產的(有實際的扣款)
            if !out.iter().any(|x| x.key.contains(&c.key) || c.key.contains(&x.key)) {
                out.push(c.clone());
            }
        }
        out.sort_by(|a, b| b.count.cmp(&a.count).then(a.name.cmp(&b.name)));
        out
    }

    pub fn overview(&self) -> Overview {
        self.refresh();
        let t = today();
        let mut missing = false;
        let subs: Vec<SubView> = self
            .list()
            .into_iter()
            .map(|s| {
                let monthly_twd = self.rate(&s.cur).map(|r| s.amount * r * monthly_factor(&s.cycle));
                if monthly_twd.is_none() && !s.cancelled {
                    missing = true;
                }
                let days = parse_date(&s.next).map(|d| (d - t).num_days());
                SubView { sub: s, monthly_twd, days }
            })
            .collect();
        let monthly: f64 = subs.iter().filter(|s| !s.sub.cancelled).filter_map(|s| s.monthly_twd).sum();
        Overview {
            candidates: self.candidates(),
            monthly_twd: monthly.round(),
            yearly_twd: (monthly * 12.0).round(),
            missing_rate: missing,
            subs,
            scan: self.mail_scan(),
            has_assets: self.0.assets.is_some(),
            has_mail: self.0.mail.as_ref().is_some_and(|m| !m.accounts().is_empty()),
            ver: self.0.version.load(Ordering::Relaxed),
        }
    }

    fn check(e: &Edit, s: &mut Sub) -> Result<(), String> {
        if let Some(n) = &e.name {
            let n = n.trim();
            if n.is_empty() || n.chars().count() > MAX_NAME {
                return Err("名稱不能是空的(也不能太長)".into());
            }
            s.name = n.to_string();
        }
        if let Some(a) = e.amount {
            if !a.is_finite() || a < 0.0 {
                return Err("金額不對".into());
            }
            s.amount = (a * 100.0).round() / 100.0;
        }
        if let Some(c) = &e.cur {
            s.cur = crate::plugins::assets::norm_cur(c)?;
        }
        if let Some(c) = &e.cycle {
            s.cycle = parse_cycle(c).ok_or("週期請用 每週 / 每月 / 每季 / 每半年 / 每年")?.into();
        }
        if let Some(n) = &e.next {
            let n = n.trim();
            if !n.is_empty() && parse_date(n).is_none() {
                return Err("下次扣款日的格式是 YYYY-MM-DD".into());
            }
            s.next = n.to_string();
        }
        if let Some(v) = &e.category {
            s.category = v.trim().chars().take(30).collect();
        }
        if let Some(v) = &e.account {
            s.account = v.trim().chars().take(40).collect();
        }
        if let Some(v) = &e.note {
            s.note = v.trim().chars().take(2000).collect();
        }
        if let Some(v) = e.cancelled {
            s.cancelled = v;
        }
        if e.seen_change == Some(true) {
            s.changed.clear();
        }
        Ok(())
    }

    pub fn create(&self, e: Edit) -> Result<Sub, String> {
        let t = crate::util::now();
        let mut s = Sub {
            id: crate::util::random_hex(8),
            name: String::new(),
            amount: 0.0,
            cur: "TWD".into(),
            cycle: "monthly".into(),
            next: String::new(),
            category: String::new(),
            account: String::new(),
            note: String::new(),
            source: match e.source.as_deref() {
                Some(x @ ("assets" | "mail")) => x.into(),
                _ => "manual".into(),
            },
            matcher: e.matcher.clone().map(|m| key_of(&m)).unwrap_or_default(),
            cancelled: false,
            history: Vec::new(),
            link: e.link.clone().filter(|l| l.kind == "txn" || l.kind == "mail"),
            changed: String::new(),
            created: t,
            updated: t,
        };
        if e.name.is_none() {
            return Err("名稱不能是空的".into());
        }
        Self::check(&e, &mut s)?;
        let s2 = s.clone();
        self.edit(|st| {
            st.subs.push(s2);
            Ok(())
        })?;
        // 從資產加入的: 馬上帶入過去的扣款紀錄
        if !s.matcher.is_empty() {
            self.refresh();
        }
        Ok(self.get(&s.id).unwrap_or(s))
    }

    pub fn get(&self, id: &str) -> Option<Sub> {
        self.0.store.lock().unwrap().subs.iter().find(|s| s.id == id).cloned()
    }

    pub fn update(&self, id: &str, e: Edit) -> Result<Sub, String> {
        self.edit(|st| {
            let s = st.subs.iter_mut().find(|s| s.id == id).ok_or("找不到這個訂閱(可能已經刪除)")?;
            Self::check(&e, s)?;
            s.updated = crate::util::now();
            Ok(s.clone())
        })
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        self.edit(|st| {
            let n = st.subs.len();
            st.subs.retain(|s| s.id != id);
            if st.subs.len() == n { Err("找不到這個訂閱(可能已經刪除)".into()) } else { Ok(()) }
        })
    }

    /// 忽略一個建議(不再出現)
    pub fn dismiss(&self, key: &str) -> Result<(), String> {
        let key = key.to_string();
        self.edit(|st| {
            if !st.dismissed.contains(&key) {
                st.dismissed.push(key);
            }
            Ok(())
        })
    }

    /// 要送的扣款提醒(每次扣款只送一次): (訂閱, 剩幾天)
    pub fn take_reminders(&self, today: NaiveDate) -> Vec<(Sub, i64)> {
        let days = self.0.remind_days.load(Ordering::Relaxed);
        if days <= 0 {
            return Vec::new();
        }
        let monthly = self.0.remind_monthly.load(Ordering::Relaxed);
        let mut out = Vec::new();
        let _ = self.edit(|st| {
            for s in st.subs.iter().filter(|s| !s.cancelled) {
                if !monthly && (s.cycle == "monthly" || s.cycle == "weekly") {
                    continue;
                }
                let Some(d) = parse_date(&s.next) else { continue };
                let left = (d - today).num_days();
                let key = format!("{}:{}", s.id, s.next);
                if (0..=days).contains(&left) && !st.notified.contains(&key) {
                    st.notified.push(key);
                    out.push((s.clone(), left));
                }
            }
            // 只留最近的紀錄
            let n = st.notified.len();
            if n > 500 {
                st.notified.drain(..n - 500);
            }
            if out.is_empty() { Err(String::new()) } else { Ok(()) }
        });
        out
    }

    /// 卡片、CLI 用: (訂閱數, 每月台幣, 7 天內扣款的)
    pub fn stats(&self) -> (usize, f64, Vec<(String, i64)>) {
        let t = today();
        let subs: Vec<Sub> = self.list().into_iter().filter(|s| !s.cancelled).collect();
        let monthly: f64 =
            subs.iter().filter_map(|s| self.rate(&s.cur).map(|r| s.amount * r * monthly_factor(&s.cycle))).sum();
        let soon: Vec<(String, i64)> = subs
            .iter()
            .filter_map(|s| parse_date(&s.next).map(|d| (s.name.clone(), (d - t).num_days())))
            .filter(|(_, d)| (0..=7).contains(d))
            .collect();
        (subs.len(), monthly.round(), soon)
    }
}

// ---------------------------------------------------------------- plugin

pub struct Subs {
    shared: Shared,
}

impl Subs {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for Subs {
    fn name(&self) -> &str {
        "subs"
    }

    fn description(&self) -> &str {
        "訂閱與固定支出: 從資產的交易和郵件找出固定扣款, 每月、每年花多少, 扣款前提醒"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list", "列出訂閱(下次扣款、每月換算)"),
            ("suggest", "從資產和郵件找到、還沒加入的"),
            ("mail-scan [query]", "從郵件找訂閱(AI 讀信, 在背景; 不填 query 用預設的)"),
            ("mail-stop", "停止從郵件找"),
            ("status", "訂閱數、每月與每年總額"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("remind_days", "扣款前幾天推播提醒(0 不提醒)", REMIND_DAYS.to_string()),
            ("remind_monthly", "每月、每週的也提醒(預設只提醒每季以上的)", "false".into()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "remind_days" => {
                let n: i64 = value.trim().parse().map_err(|_| "請輸入天數".to_string())?;
                if !(0..=60).contains(&n) {
                    return Err("天數是 0 到 60".into());
                }
                self.shared.0.remind_days.store(n, Ordering::Relaxed);
                Ok(())
            }
            "remind_monthly" => {
                let v = match value.trim() {
                    "true" => true,
                    "false" => false,
                    _ => return Err("請用 true 或 false".into()),
                };
                self.shared.0.remind_monthly.store(v, Ordering::Relaxed);
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] => {
                self.shared.refresh();
                let subs = self.shared.list();
                if subs.is_empty() {
                    ctx.info("  還沒有訂閱(打 'subs suggest' 看找到的)");
                }
                for s in subs {
                    let mut line = format!("  {}  {} {} {}", s.name, cycle_label(&s.cycle), s.cur, fmt_money(s.amount));
                    if !s.next.is_empty() {
                        line.push_str(&format!("  下次 {}", s.next));
                    }
                    if s.cancelled {
                        line.push_str("  (已取消)");
                    }
                    ctx.info(line);
                }
            }
            ["suggest"] => {
                let c = self.shared.candidates();
                if c.is_empty() {
                    ctx.info("  沒有新的建議");
                }
                for c in c {
                    ctx.info(format!(
                        "  [{}] {}  {} {} {}  上次 {}",
                        if c.source == "mail" { "郵件" } else { "資產" },
                        c.name,
                        cycle_label(&c.cycle),
                        c.cur,
                        fmt_money(c.amount),
                        c.last
                    ));
                }
            }
            ["mail-scan", q @ ..] => match self.shared.start_mail_scan(&q.join(" ")) {
                Ok(_) => ctx.info("subs: 開始從郵件找訂閱(在背景, 'subs status' 看進度)"),
                Err(e) => ctx.error(e),
            },
            ["mail-stop"] => {
                self.shared.stop_mail_scan();
                ctx.info("subs: 停止中");
            }
            ["status"] => {
                let (n, monthly, soon) = self.shared.stats();
                ctx.info(format!(
                    "  {n} 個訂閱 · 每月約 NT${} · 每年約 NT${}",
                    fmt_money(monthly),
                    fmt_money(monthly * 12.0)
                ));
                for (name, d) in soon {
                    ctx.info(format!("  {} 天後扣款: {name}", d));
                }
                let p = self.shared.mail_scan();
                if p.running {
                    ctx.info(format!("  從郵件找: {} / {} 封, 找到 {} 個", p.done, p.total, p.found));
                }
            }
            _ => ctx.error("用法: 輸入 'help subs' 查看"),
        }
    }

    fn on_tick(&mut self, ctx: &mut Ctx) {
        for (warn, text) in std::mem::take(&mut *self.shared.0.logs.lock().unwrap()) {
            if warn {
                ctx.warn(text);
            } else {
                ctx.info(text);
            }
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("訂閱", "subs", "purple"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("subs")
    }

    fn web_card(&self) -> Option<Card> {
        let (n, monthly, soon) = self.shared.stats();
        if n == 0 {
            return Some(Card::new().summary("還沒有訂閱"));
        }
        let mut summary = format!("{n} 個 · 每月約 NT${}", fmt_money(monthly));
        if let Some((name, d)) = soon.iter().min_by_key(|x| x.1) {
            summary.push_str(&format!(" · {} {name}", if *d == 0 { "今天".to_string() } else { format!("{d} 天後") }));
        }
        let mut card = Card::new().summary(summary).table([
            ("訂閱", format!("{n} 個")),
            ("每月", format!("NT${}", fmt_money(monthly))),
            ("每年", format!("NT${}", fmt_money(monthly * 12.0))),
        ]);
        if !soon.is_empty() {
            card = card.status(Status::Warning);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sp(date: &str, amount: f64, desc: &str) -> Spend {
        Spend {
            id: date.into(),
            account_id: "c1".into(),
            account: "玉山卡".into(),
            cur: "TWD".into(),
            date: date.into(),
            amount,
            desc: desc.into(),
            category: "娛樂".into(),
        }
    }

    fn d(s: &str) -> NaiveDate {
        parse_date(s).unwrap()
    }

    #[test]
    fn detects_regular_charges() {
        let spends = vec![
            // 每月, 摘要裡有日期
            sp("2026-09-05", 390.0, "NETFLIX.COM 09/05"),
            sp("2026-10-05", 390.0, "NETFLIX.COM 10/05"),
            sp("2026-11-05", 390.0, "NETFLIX.COM 11/05"),
            sp("2026-12-05", 420.0, "NETFLIX.COM 12/05"),
            // 每年
            sp("2025-03-01", 1490.0, "Apple iCloud"),
            sp("2026-03-02", 1490.0, "Apple iCloud"),
            // 不規則的不算
            sp("2026-10-01", 120.0, "全家便利商店"),
            sp("2026-10-03", 85.0, "全家便利商店"),
            sp("2026-11-20", 230.0, "全家便利商店"),
            // 每月只有兩次但金額一樣: 算
            sp("2026-11-10", 599.0, "中華電信"),
            sp("2026-12-10", 599.0, "中華電信"),
            // 很久沒扣了(取消了): 不算
            sp("2025-01-15", 150.0, "Spotify"),
            sp("2025-02-15", 150.0, "Spotify"),
            sp("2025-03-15", 150.0, "Spotify"),
        ];
        let c = detect(&spends, d("2026-12-28"));
        let names: Vec<&str> = c.iter().map(|c| c.key.as_str()).collect();
        assert_eq!(names, ["appleicloud", "netflixcom", "中華電信"]);
        let nf = &c[1];
        assert_eq!((nf.cycle.as_str(), nf.amount, nf.next.as_str()), ("monthly", 420.0, "2027-01-05"));
        assert_eq!(c[0].cycle, "yearly");
        assert_eq!(c[2].count, 2);
        assert_eq!(nf.name, "NETFLIX.COM");
    }

    #[test]
    fn subs_follow_new_charges() {
        let s = Shared::build(PathBuf::new(), None, None, None);
        let a = s
            .create(Edit {
                name: Some("Netflix".into()),
                amount: Some(390.0),
                cycle: Some("每月".into()),
                source: Some("assets".into()),
                matcher: Some("NETFLIX.COM".into()),
                ..Edit::default()
            })
            .unwrap();
        assert_eq!(a.matcher, "netflixcom");
        let spends = vec![sp("2026-11-05", 390.0, "NETFLIX.COM 11/05"), sp("2026-12-05", 420.0, "NETFLIX.COM 12/05")];
        s.refresh_with(&spends, d("2026-12-28"));
        let a = s.get(&a.id).unwrap();
        assert_eq!(a.history.len(), 2);
        assert_eq!((a.amount, a.next.as_str()), (420.0, "2027-01-05"));
        assert_eq!(a.changed, "390 → 420");
        assert_eq!(a.link.as_ref().map(|l| l.id.as_str()), Some("2026-12-05"));
        // 手動的: 過了扣款日往後推
        let m = s
            .create(Edit {
                name: Some("健身房".into()),
                amount: Some(1200.0),
                cycle: Some("monthly".into()),
                next: Some("2026-11-20".into()),
                ..Edit::default()
            })
            .unwrap();
        s.refresh_with(&[], d("2026-12-28"));
        assert_eq!(s.get(&m.id).unwrap().next, "2027-01-20");
        assert!(s.create(Edit { amount: Some(1.0), ..Edit::default() }).is_err());
        assert!(s.update(&m.id, Edit { cycle: Some("每天".into()), ..Edit::default() }).is_err());
        // 提醒: 每年的提醒, 每月的預設不提醒
        let y = s
            .create(Edit {
                name: Some("網域".into()),
                amount: Some(12.0),
                cur: Some("usd".into()),
                cycle: Some("每年".into()),
                next: Some("2027-01-02".into()),
                ..Edit::default()
            })
            .unwrap();
        assert_eq!(y.cur, "USD");
        let r = s.take_reminders(d("2026-12-30"));
        assert_eq!(r.iter().map(|x| x.0.name.as_str()).collect::<Vec<_>>(), ["網域"]);
        assert!(s.take_reminders(d("2026-12-31")).is_empty());
        // 加入後同樣的建議不再出現; 忽略
        s.dismiss("中華電信").unwrap();
        assert!(s.0.store.lock().unwrap().dismissed.contains(&"中華電信".to_string()));
    }

    #[test]
    fn cycles() {
        assert_eq!(add_cycle(d("2026-01-31"), "monthly"), d("2026-02-28"));
        assert_eq!(add_cycle(d("2026-12-30"), "weekly"), d("2027-01-06"));
        assert_eq!(parse_cycle("每年"), Some("yearly"));
        assert_eq!(fmt_money(1234567.5), "1,234,567.50");
        assert_eq!(key_of("NETFLIX.COM 12/05 *1234"), "netflixcom");
    }
}
