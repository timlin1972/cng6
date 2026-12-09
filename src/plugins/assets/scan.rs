//! 讀手機網銀的截圖: 送給 AI(Gemini), 整理成交易清單給使用者確認
//!
//! - 截圖不保留, 只記指紋(SHA-256), 同一張再傳會提醒
//! - 畫面通常是新的在上面: 依日期或截圖上的餘額判斷順序, 一律整理成舊的在前
//! - 沒有年份的日期 AI 推斷; 推出來比今天晚的, 改成前一年
//! - 分類: 記住的規則優先, 其次 AI 的建議
//! - 和帳戶裡已經有的交易比對, 可能重複的標出來(預設不匯入)

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use super::{Account, Category, CheckpointInput, TOL, Txn, desc_key, norm_cur, valid_date};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ScanItem {
    pub date: String,
    pub desc: String,
    /// 存入為正、支出為負
    pub amount: f64,
    pub cur: String,
    pub balance: Option<f64>,
    pub category: String,
    /// 帳戶裡已經有一樣的交易
    pub dup: bool,
    /// 重複的那筆(已經有的交易 id)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_id: Option<String>,
    /// 重複的原因(例如 已經用轉帳記過)
    #[serde(skip_serializing_if = "String::is_empty")]
    pub dup_note: String,
    /// 在起始日當天或之前(不算進餘額)
    pub before_start: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScanResult {
    pub hash: String,
    /// 這張截圖匯入過
    pub already: bool,
    pub bank: String,
    /// 舊的在前
    pub items: Vec<ScanItem>,
    /// 頁首的目前餘額(當作今天的對帳點)
    pub balances: Vec<CheckpointInput>,
    /// AI 覺得這不是交易明細時的說明
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
}

/// 用轉帳記過的那筆, 和截圖上的日期最多差幾天
const XFER_DAYS: i64 = 3;

fn day_gap(a: &str, b: &str) -> i64 {
    let p = |d: &str| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok();
    match (p(a), p(b)) {
        (Some(x), Some(y)) => (x - y).num_days().abs(),
        _ => i64::MAX,
    }
}

/// 解開 PDF 的結果
#[derive(Debug, PartialEq)]
pub enum Unlock {
    /// 沒有加密, 原檔就可以用
    Plain,
    /// 解開了, 這是沒有密碼的 PDF
    Opened(Vec<u8>),
    /// 要密碼(沒給或給錯)
    NeedPassword {
        wrong: bool,
    },
    Failed(String),
}

/// PDF 有加密時用密碼解開(只有「開啟權限密碼」是空的也會解開, 讓 AI 讀得到內容)
pub fn unlock_pdf(data: &[u8], password: &str) -> Unlock {
    if !data.windows(8).any(|w| w == b"/Encrypt") {
        return Unlock::Plain;
    }
    let load = |data: &[u8], reconstruct: bool| {
        let mut o = lopdf::LoadOptions::with_password(password);
        o.force_reconstruct = reconstruct;
        lopdf::Document::load_mem_with_options(data, o)
    };
    let mut r = load(data, false);
    // 有些產生器(例如玉山銀行的對帳單)用 AES-256 時 /Perms 寫「metadata 不加密」卻沒寫 /EncryptMetadata,
    // lopdf 會因為對不上就當成密碼錯; 補上 /EncryptMetadata false 再試(插入了位元組, 所以要重建 xref)
    if matches!(r, Err(lopdf::Error::Decryption(lopdf::encryption::DecryptionError::IncorrectPassword)))
        && let Some(fixed) = add_encrypt_metadata_false(data)
        && let Ok(d) = load(&fixed, true)
    {
        r = Ok(d);
    }
    let mut doc = match r {
        Ok(d) => d,
        Err(lopdf::Error::InvalidPassword) => return Unlock::NeedPassword { wrong: !password.is_empty() },
        Err(lopdf::Error::Decryption(lopdf::encryption::DecryptionError::IncorrectPassword)) => {
            return Unlock::NeedPassword { wrong: !password.is_empty() };
        }
        Err(e) => return Unlock::Failed(format!("PDF 讀不了: {e}")),
    };
    if doc.is_encrypted() {
        // 沒給密碼時 lopdf 不會報錯, 只是沒有解開
        return if doc.objects.is_empty() || doc.encryption_state.is_none() {
            Unlock::NeedPassword { wrong: !password.is_empty() }
        } else {
            Unlock::Plain
        };
    }
    doc.encryption_state = None;
    let mut out = Vec::new();
    match doc.save_to(&mut out) {
        Ok(()) => Unlock::Opened(out),
        Err(e) => Unlock::Failed(format!("PDF 解開後存不了: {e}")),
    }
}

/// 在 trailer 指到的加密字典裡加上 `/EncryptMetadata false`; 已經有了或找不到時回傳 None
fn add_encrypt_metadata_false(data: &[u8]) -> Option<Vec<u8>> {
    let find_last = |hay: &[u8], pat: &[u8]| hay.windows(pat.len()).rposition(|w| w == pat);
    // trailer(或 xref stream 字典)裡的 /Encrypt N G R
    let at = find_last(data, b"/Encrypt")? + 8;
    let rest = std::str::from_utf8(&data[at..data.len().min(at + 32)])
        .unwrap_or_else(|e| std::str::from_utf8(&data[at..at + e.valid_up_to()]).unwrap_or(""));
    let mut it = rest.split_whitespace();
    let (n, g) = (it.next()?.parse::<u32>().ok()?, it.next()?.parse::<u16>().ok()?);
    if !it.next()?.starts_with('R') {
        return None;
    }
    // 那個物件: "N G obj" 前面不能是數字
    let head = format!("{n} {g} obj");
    let mut obj = None;
    let mut from = 0;
    while let Some(i) = data[from..].windows(head.len()).position(|w| w == head.as_bytes()) {
        let i = from + i;
        if i == 0 || !data[i - 1].is_ascii_digit() {
            obj = Some(i);
        }
        from = i + 1;
    }
    let obj = obj?;
    let end = obj + data[obj..].windows(6).position(|w| w == b"endobj")?;
    let dict = &data[obj..end];
    if dict.windows(16).any(|w| w == b"/EncryptMetadata") {
        return None;
    }
    let open = obj + dict.windows(2).position(|w| w == b"<<")? + 2;
    let mut out = Vec::with_capacity(data.len() + 24);
    out.extend_from_slice(&data[..open]);
    out.extend_from_slice(b"/EncryptMetadata false ");
    out.extend_from_slice(&data[open..]);
    Some(out)
}

pub fn hash(data: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, data).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn parts(image: &[u8], mime: &str, acc: &Account, cats: &[Category], today: &str) -> Vec<Value> {
    let names = |k: &str| cats.iter().filter(|c| c.kind == k).map(|c| c.name.as_str()).collect::<Vec<_>>().join("、");
    let curs = acc.wallets.iter().map(|w| w.cur.as_str()).collect::<Vec<_>>().join("、");
    let pdf = mime == "application/pdf";
    // PDF 對帳單: 多頁, 要全部讀完
    let pdf_rule = if pdf {
        "\n- 這是 PDF 對帳單, 可能有好幾頁: 每一頁的交易都要列, 照頁序; 每頁重複的表頭、承前頁、小計不要列"
    } else {
        ""
    };
    if acc.kind == "card" {
        let what = if pdf { "信用卡帳單 PDF" } else { "手機信用卡 App 的截圖" };
        return vec![
            json!({ "inlineData": { "mimeType": mime, "data": crate::plugins::ai::b64(image) } }),
            json!({ "text": card_prompt(acc, cats, today, what) + pdf_rule }),
        ];
    }
    let what = if pdf { "銀行對帳單(交易明細)PDF" } else { "手機網銀 App 的截圖" };
    let prompt = format!(
        "這是使用者{what}(帳戶「{}」{}, 幣別 {curs})。今天是 {today}。\
         把畫面上的交易明細整理成 JSON:\n\
         {{\"bank\": 銀行名稱(看不出來就空字串), \"currency\": 畫面上主要的幣別(ISO 代碼, 例如 TWD、USD), \
         \"items\": [ {{\"date\": \"YYYY-MM-DD\", \"desc\": 摘要、對象、備註合在一起(保留原文), \
         \"amount\": 金額(正數, 去掉逗號), \"dir\": \"in\"(存入、轉入) 或 \"out\"(支出、轉出、提款), \
         \"balance\": 這筆之後的帳戶餘額(畫面上有才填, 沒有填 null), \"currency\": 這筆的幣別(ISO 代碼; 和主要幣別一樣可以留空), \
         \"category\": 從下面的分類選一個}} ], \
         \"balances\": [ {{\"currency\": ISO 代碼, \"balance\": 金額, \"label\": 畫面上的文字}} ], \
         \"not_statement\": 這張圖(或檔案)不是交易明細時填 true}}\n\
         規則:\n\
         - items 照畫面由上到下的順序, 只列交易; 不要列廣告、按鈕、合計\n\
         - 日期沒有年份時, 推斷成不晚於今天、最近的那一年; 民國年要換成西元\n\
         - 被截斷看不完整的交易(金額或日期看不到)不要列\n\
         - balances 只放頁首或頁尾的「帳戶餘額、存款餘額、目前餘額」(有「可用餘額」和「帳戶餘額」時用帳戶餘額), 不是每筆後面的餘額\n\
         - 分類: 收入 {}; 支出 {}; 不算收支 {}(自己帳戶之間轉帳、換匯){pdf_rule}",
        acc.name,
        if acc.bank.is_empty() { String::new() } else { format!("({})", acc.bank) },
        names("in"),
        names("out"),
        names("move"),
    );
    vec![
        json!({ "inlineData": { "mimeType": mime, "data": crate::plugins::ai::b64(image) } }),
        json!({ "text": prompt }),
    ]
}

/// 信用卡 App 的截圖(消費明細、帳單)或帳單 PDF
fn card_prompt(acc: &Account, cats: &[Category], today: &str, what: &str) -> String {
    let names = |k: &str| cats.iter().filter(|c| c.kind == k).map(|c| c.name.as_str()).collect::<Vec<_>>().join("、");
    format!(
        "這是使用者{what}(卡片「{}」{})。今天是 {today}。\
         把畫面上的信用卡交易整理成 JSON:\n\
         {{\"bank\": 發卡銀行(看不出來就空字串), \"currency\": \"TWD\", \
         \"items\": [ {{\"date\": \"YYYY-MM-DD\"(消費日; 沒有就用入帳日), \"desc\": 商店名稱(國外消費加上原幣金額, 例如 AMAZON USD 12.99), \
         \"amount\": 台幣金額(正數, 去掉逗號), \"dir\": \"out\"(消費、手續費、年費、利息) 或 \"in\"(退款、繳款、回饋折抵), \
         \"balance\": null, \"currency\": \"\", \"category\": 從下面的分類選一個}} ], \
         \"balances\": [ {{\"currency\": \"TWD\", \"balance\": 金額, \"label\": 畫面上的文字}} ], \
         \"not_statement\": 這張圖(或檔案)不是信用卡交易明細或帳單時填 true}}\n\
         規則:\n\
         - items 照畫面由上到下的順序, 只列交易; 不要列廣告、按鈕、合計、帳單摘要\n\
         - 日期沒有年份時, 推斷成不晚於今天、最近的那一年; 民國年要換成西元\n\
         - 分期付款: 只列這期入帳的金額\n\
         - balances 只放「目前總欠款、已使用額度」這種現在總共欠多少的數字; 「本期應繳金額、最低應繳、未出帳消費」都不要放; 沒有就空陣列\n\
         - 分類: 繳款用「{}」; 退款用原本消費的分類; 支出 {}; 收入 {}",
        acc.name,
        if acc.bank.is_empty() { String::new() } else { format!("({})", acc.bank) },
        super::card::PAYMENT,
        names("out"),
        names("in"),
    )
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.replace([',', ' ', '$'], "").parse().ok(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

/// 比今天晚的日期改成前一年(AI 猜錯年份)
pub(super) fn fix_year(d: &str, today: &str) -> String {
    if d <= today {
        return d.to_string();
    }
    use chrono::Datelike;
    let Ok(mut x) = chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d") else { return d.to_string() };
    let t = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").unwrap_or(x);
    // 只差幾天可能是時區; 差很多才改年份
    for _ in 0..3 {
        if (x - t).num_days() <= 2 {
            break;
        }
        match x.with_year(x.year() - 1).or_else(|| x.pred_opt().and_then(|p| p.with_year(x.year() - 1))) {
            Some(y) => x = y,
            None => break,
        }
    }
    x.format("%Y-%m-%d").to_string()
}

/// 依截圖上的餘額, 這個順序有幾筆接得上
fn chain_score(items: &[ScanItem]) -> usize {
    items.windows(2).filter(|w| matches!((w[0].balance, w[1].balance), (Some(a), Some(b)) if w[0].cur == w[1].cur && (a + w[1].amount - b).abs() <= TOL)).count()
}

#[allow(clippy::too_many_arguments)]
pub fn build(
    v: &Value,
    hash: String,
    already: bool,
    acc: &Account,
    txns: &[Txn],
    rules: &BTreeMap<String, String>,
    cats: &[Category],
    today: &str,
) -> ScanResult {
    let main_cur = v["currency"]
        .as_str()
        .and_then(|c| norm_cur(c).ok())
        .or_else(|| acc.wallets.first().map(|w| w.cur.clone()))
        .unwrap_or_else(|| "TWD".into());
    let mut items: Vec<ScanItem> = Vec::new();
    let mut last_date = String::new();
    for it in v["items"].as_array().into_iter().flatten().take(200) {
        let Some(amt) = num(&it["amount"]) else { continue };
        if amt == 0.0 {
            continue;
        }
        let sign = match it["dir"].as_str() {
            Some("in") => 1.0,
            Some("out") => -1.0,
            _ => amt.signum(),
        };
        let mut date = it["date"].as_str().unwrap_or("").trim().replace('/', "-");
        if !valid_date(&date) {
            if last_date.is_empty() {
                continue;
            }
            date = last_date.clone();
        }
        let date = fix_year(&date, today);
        last_date = date.clone();
        let cur = it["currency"]
            .as_str()
            .filter(|c| !c.trim().is_empty())
            .and_then(|c| norm_cur(c).ok())
            .unwrap_or_else(|| main_cur.clone());
        let desc: String = it["desc"]
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(100)
            .collect();
        let ai_cat = it["category"].as_str().unwrap_or("").trim();
        let category = rules
            .get(&desc_key(&desc))
            .cloned()
            .or_else(|| cats.iter().find(|c| c.name == ai_cat).map(|c| c.name.clone()))
            .unwrap_or_default();
        // 信用卡的明細沒有逐筆餘額
        let balance = if acc.kind == "card" { None } else { num(&it["balance"]) };
        items.push(ScanItem {
            date,
            desc,
            amount: sign * amt.abs(),
            cur,
            balance,
            category,
            dup: false,
            match_id: None,
            dup_note: String::new(),
            before_start: false,
        });
    }
    // 整理成舊的在前: 日期由新到舊, 或餘額倒過來才接得上, 或看不出來(多數 App 新的在上面)
    let desc_dates = items.first().zip(items.last()).is_some_and(|(a, b)| a.date > b.date);
    let asc_dates = items.first().zip(items.last()).is_some_and(|(a, b)| a.date < b.date);
    let fwd = chain_score(&items);
    let mut rev = items.clone();
    rev.reverse();
    let back = chain_score(&rev);
    if desc_dates || (!asc_dates && back >= fwd) {
        items = rev;
    }
    for it in &mut items {
        it.before_start = acc.wallets.iter().find(|w| w.cur == it.cur).is_some_and(|w| it.date <= w.start_date);
        let same = |t: &&Txn| {
            t.account == acc.id
                && t.cur == it.cur
                && t.date == it.date
                && (t.amount - it.amount).abs() <= TOL
                && match (t.balance, it.balance) {
                    (Some(a), Some(b)) => (a - b).abs() <= TOL,
                    _ => desc_key(&t.desc) == desc_key(&it.desc) || t.desc.is_empty() || it.desc.is_empty(),
                }
        };
        // 用「轉帳」記過的: 摘要不同、入帳日期可能差幾天
        let xfer = |t: &&Txn| {
            t.account == acc.id
                && t.cur == it.cur
                && !t.xfer.is_empty()
                && (t.amount - it.amount).abs() <= TOL
                && day_gap(&t.date, &it.date) <= XFER_DAYS
        };
        if let Some(t) = txns.iter().find(same) {
            it.dup = true;
            it.match_id = Some(t.id.clone());
            it.dup_note = "已經有了".into();
        } else if let Some(t) = txns.iter().filter(xfer).min_by_key(|t| day_gap(&t.date, &it.date)) {
            it.dup = true;
            it.match_id = Some(t.id.clone());
            it.dup_note = "已經用轉帳記過".into();
        }
    }
    let balances = v["balances"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| {
            let cur = b["currency"]
                .as_str()
                .filter(|c| !c.trim().is_empty())
                .and_then(|c| norm_cur(c).ok())
                .unwrap_or_else(|| main_cur.clone());
            let x = num(&b["balance"])?;
            // 信用卡: 欠款記成負的餘額
            let balance = if acc.kind == "card" { -x.abs() } else { x };
            Some(CheckpointInput { cur, date: today.to_string(), balance })
        })
        .fold(Vec::<CheckpointInput>::new(), |mut acc, b| {
            if !acc.iter().any(|x| x.cur == b.cur) {
                acc.push(b);
            }
            acc
        });
    let note = if v["not_statement"].as_bool() == Some(true) || (items.is_empty() && balances.is_empty()) {
        "看起來不是交易明細".to_string()
    } else {
        String::new()
    };
    ScanResult {
        hash,
        already,
        bank: v["bank"].as_str().unwrap_or("").chars().take(40).collect(),
        items,
        balances,
        note,
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Wallet, default_categories};
    use super::*;

    fn acc() -> Account {
        Account {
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
        }
    }

    /// 一頁、內容是 "Hello 123" 的 PDF; `ver` 是加密方式(2 = RC4 128, 4 = AES-128, 5 = AES-256 R6,
    /// 55 = AES-256 但 /Perms 說 metadata 不加密、字典裡卻沒有 /EncryptMetadata), 0 不加密
    fn sample_pdf(ver: u8, owner: &str, user: &str) -> Vec<u8> {
        use lopdf::{Document, EncryptionState, EncryptionVersion, Object, Permissions, Stream, dictionary};
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content =
            doc.add_object(Stream::new(dictionary! {}, b"BT /F1 24 Tf 100 600 Td (Hello 123) Tj ET".to_vec()));
        let page = doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages_id, "Contents" => content });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page.into()], "Count" => 1 }),
        );
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        doc.trailer.set(
            "ID",
            vec![
                Object::string_literal(b"0123456789abcdef".to_vec()),
                Object::string_literal(b"0123456789abcdef".to_vec()),
            ],
        );
        if ver != 0 {
            let key = [7u8; 32];
            let v = match ver {
                5 | 55 => {
                    use lopdf::encryption::crypt_filters::{Aes256CryptFilter, CryptFilter};
                    let f: std::sync::Arc<dyn CryptFilter> = std::sync::Arc::new(Aes256CryptFilter);
                    EncryptionVersion::V5 {
                        encrypt_metadata: ver == 5,
                        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), f)]),
                        file_encryption_key: &key,
                        stream_filter: b"StdCF".to_vec(),
                        string_filter: b"StdCF".to_vec(),
                        owner_password: owner,
                        user_password: user,
                        permissions: Permissions::all(),
                    }
                }
                2 => EncryptionVersion::V2 {
                    document: &doc,
                    owner_password: owner,
                    user_password: user,
                    key_length: 128,
                    permissions: Permissions::all(),
                },
                _ => {
                    use lopdf::encryption::crypt_filters::{Aes128CryptFilter, CryptFilter};
                    let f: std::sync::Arc<dyn CryptFilter> = std::sync::Arc::new(Aes128CryptFilter);
                    EncryptionVersion::V4 {
                        document: &doc,
                        encrypt_metadata: true,
                        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), f)]),
                        stream_filter: b"StdCF".to_vec(),
                        string_filter: b"StdCF".to_vec(),
                        owner_password: owner,
                        user_password: user,
                        permissions: Permissions::all(),
                    }
                }
            };
            let state = EncryptionState::try_from(v).unwrap();
            doc.encrypt(&state).unwrap();
            if ver == 55 {
                let id = doc.trailer.get(b"Encrypt").unwrap().as_reference().unwrap();
                doc.get_object_mut(id).unwrap().as_dict_mut().unwrap().remove(b"EncryptMetadata");
            }
        }
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn has_text(pdf: &[u8]) -> bool {
        let doc = lopdf::Document::load_mem(pdf).unwrap();
        !doc.is_encrypted()
            && doc
                .objects
                .values()
                .any(|o| o.as_stream().is_ok_and(|s| s.content.windows(9).any(|w| w == b"Hello 123")))
    }

    #[test]
    fn unlocks_pdf() {
        assert_eq!(unlock_pdf(&sample_pdf(0, "", ""), ""), Unlock::Plain);
        for ver in [2, 4, 5, 55] {
            let pdf = sample_pdf(ver, "owner-pw", "A123456789");
            assert!(!pdf.windows(9).any(|w| w == b"Hello 123"), "加密後看不到原文");
            assert_eq!(unlock_pdf(&pdf, ""), Unlock::NeedPassword { wrong: false });
            assert_eq!(unlock_pdf(&pdf, "a123"), Unlock::NeedPassword { wrong: true });
            let Unlock::Opened(d) = unlock_pdf(&pdf, "A123456789") else { panic!("v{ver} 要解得開") };
            assert!(has_text(&d), "v{ver}");
            // 只有權限密碼(開啟不用密碼)
            let Unlock::Opened(d) = unlock_pdf(&sample_pdf(ver, "owner-pw", ""), "") else {
                panic!("v{ver} 不用密碼")
            };
            assert!(has_text(&d));
        }
    }

    #[test]
    fn builds_items() {
        let v = json!({
            "bank": "某銀行", "currency": "TWD",
            "items": [
                { "date": "2026-11-20", "desc": "全聯 福利中心", "amount": "1,234", "dir": "out", "balance": 8766, "category": "購物" },
                { "date": "2026-11-18", "desc": "薪資", "amount": 10000, "dir": "in", "balance": 10000, "category": "薪水" },
                { "date": "2026-11-01", "desc": "利息", "amount": 1, "dir": "in", "balance": null, "category": "亂寫" },
                { "date": "", "desc": "壞的", "amount": null },
                // 明年的日期: 改成今年
                { "date": "2027-12-25", "desc": "x", "amount": 5, "dir": "out" },
            ],
            "balances": [ { "currency": "", "balance": "8,766", "label": "帳戶餘額" }, { "currency": "TWD", "balance": 1 } ],
        });
        let mut rules = BTreeMap::new();
        rules.insert(desc_key("全聯 福利中心"), "餐飲".to_string());
        let old = Txn {
            id: "t".into(),
            account: "a1".into(),
            cur: "TWD".into(),
            date: "2026-11-18".into(),
            seq: 0,
            amount: 10000.0,
            desc: "薪資".into(),
            category: String::new(),
            balance: None,
            note: String::new(),
            src: String::new(),
            created: 0,
            link: String::new(),
            xfer: String::new(),
        };
        let r = build(&v, "h".into(), false, &acc(), &[old], &rules, &default_categories(), "2026-12-03");
        let d: Vec<&str> = r.items.iter().map(|i| i.date.as_str()).collect();
        // 日期由新到舊 → 倒過來; 2027-12-25 改成 2025-12-25(不晚於今天)
        assert_eq!(d, vec!["2025-12-25", "2026-11-01", "2026-11-18", "2026-11-20"]);
        let food = r.items.iter().find(|i| i.desc.starts_with("全聯")).unwrap();
        assert_eq!((food.amount, food.category.as_str(), food.balance), (-1234.0, "餐飲", Some(8766.0)));
        let interest = r.items.iter().find(|i| i.desc == "利息").unwrap();
        assert_eq!((interest.category.as_str(), interest.before_start), ("", true));
        let sal = r.items.iter().find(|i| i.desc == "薪資").unwrap();
        assert!(sal.dup);
        assert_eq!(sal.match_id.as_deref(), Some("t"));
        assert_eq!(r.balances.len(), 1);
        assert_eq!((r.balances[0].balance, r.balances[0].date.as_str()), (8766.0, "2026-12-03"));
        assert!(r.note.is_empty());
    }

    #[test]
    fn matches_transfer() {
        let mut t = Txn {
            id: "x".into(),
            account: "a1".into(),
            cur: "TWD".into(),
            date: "2026-11-10".into(),
            seq: 0,
            amount: 5000.0,
            desc: "從 外幣 轉入".into(),
            category: "轉帳".into(),
            balance: None,
            note: String::new(),
            src: "transfer".into(),
            created: 0,
            link: "L".into(),
            xfer: "in".into(),
        };
        let v = json!({ "items": [{ "date": "2026-11-12", "desc": "跨行轉入 012", "amount": 5000, "dir": "in", "balance": 9000 }] });
        let r = build(
            &v,
            "h".into(),
            false,
            &acc(),
            std::slice::from_ref(&t),
            &BTreeMap::new(),
            &default_categories(),
            "2026-12-03",
        );
        assert!(r.items[0].dup);
        assert_eq!((r.items[0].match_id.as_deref(), r.items[0].dup_note.as_str()), (Some("x"), "已經用轉帳記過"));
        // 差太多天: 不算
        t.date = "2026-11-01".into();
        let r = build(&v, "h".into(), false, &acc(), &[t], &BTreeMap::new(), &default_categories(), "2026-12-03");
        assert!(!r.items[0].dup);
    }

    #[test]
    fn same_day_order_from_balances() {
        // 同一天, 畫面新的在上: 用餘額判斷要倒過來
        let v = json!({ "items": [
            { "date": "2026-11-20", "desc": "b", "amount": 100, "dir": "out", "balance": 900 },
            { "date": "2026-11-20", "desc": "a", "amount": 500, "dir": "in", "balance": 1000 },
        ]});
        let r = build(&v, "h".into(), false, &acc(), &[], &BTreeMap::new(), &default_categories(), "2026-12-03");
        assert_eq!(r.items[0].desc, "a");
        // 舊的在上: 不動
        let v = json!({ "items": [
            { "date": "2026-11-20", "desc": "a", "amount": 500, "dir": "in", "balance": 1000 },
            { "date": "2026-11-20", "desc": "b", "amount": 100, "dir": "out", "balance": 900 },
        ]});
        let r = build(&v, "h".into(), false, &acc(), &[], &BTreeMap::new(), &default_categories(), "2026-12-03");
        assert_eq!(r.items[0].desc, "a");
        assert_eq!(hash(b"abc").len(), 64);
    }
}
