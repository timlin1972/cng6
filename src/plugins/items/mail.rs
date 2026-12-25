//! 從郵件找購物紀錄, 加到物品: 在背景用 Gmail 搜尋挑出可能是購物的信(訂單、出貨、收據…),
//! 每次把幾封信的文字送給 AI, 挑出值得記錄的東西(家電、3C、家具、工具等耐用品)。
//!
//! - 加進來的物品有 `#郵件匯入` 標籤, 備註寫是哪封信, 方便檢查、刪掉不對的
//! - 信裡的收據、發票附件存進文件歸檔並連結(和文件歸檔的郵件匯入共用識別, 不會存兩份)
//! - 不會重複: 讀過的信記下來, 下次不再讀; 每件物品也記下來源
//! - 讀信不會標成已讀

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Value, json};

use super::{Edit, Item, Shared, fill_empty};
use crate::plugins::mail::imap::{Job, Out};

/// 預設的搜尋條件: 近三年可能是購物的信(不含促銷)
pub const DEFAULT_QUERY: &str = "newer_than:3y -category:promotions (訂單 OR 購買 OR 出貨 OR 收據 OR 付款 OR 訂購 OR order OR receipt OR purchase OR shipped)";
/// 讀過的信(帳號:信件 id)
const SEEN_FILE: &str = crate::data_path!("items-mail-seen.json");
/// 一次送幾封給 AI
const PER_CALL: usize = 4;
/// 每封信最多送多少字
const MAX_TEXT: usize = 4000;
/// 每次問 AI 之間等一下(免費額度每分鐘有次數限制)
const GAP: std::time::Duration = std::time::Duration::from_secs(2);
/// 連續失敗幾次就停
const MAX_FAILS: usize = 3;
pub const TAG: &str = "郵件匯入";

/// 進度
#[derive(Debug, Clone, Default, Serialize)]
pub struct MailScan {
    pub running: bool,
    pub stopping: bool,
    /// 還在搜尋信件(還不知道總數)
    pub searching: bool,
    pub query: String,
    pub total: usize,
    pub done: usize,
    /// 加進來的物品
    pub found: usize,
    pub failed: usize,
    pub error: String,
}

/// 一封信給 AI 看的內容
struct Mail {
    msg_key: String,
    subject: String,
    from: String,
    date: String,
    text: String,
    raw: Vec<u8>,
}

fn parse(id: u64, ts: i64, raw: Vec<u8>, account: &str) -> Option<Mail> {
    let m = mail_parser::MessageParser::default().parse(&raw)?;
    let subject = m.subject().unwrap_or("").trim().to_string();
    let from = m
        .from()
        .and_then(|l| l.first())
        .map(|a| a.name().or(a.address()).unwrap_or("").to_string())
        .unwrap_or_default();
    let mut text = m
        .body_text(0)
        .map(std::borrow::Cow::into_owned)
        .filter(|t| !t.trim().is_empty())
        .or_else(|| m.body_html(0).map(|h| mail_parser::html_to_text(&h)))
        .unwrap_or_default();
    // 空白很多(HTML 轉的), 壓縮一下
    text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    text = text.chars().take(MAX_TEXT).collect();
    let date = chrono::DateTime::from_timestamp(ts, 0)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_default();
    let mid = m.message_id().unwrap_or("").to_string();
    let msg_key = if mid.is_empty() { format!("{account}:{id}") } else { mid };
    Some(Mail { msg_key, subject, from, date, text, raw })
}

fn prompt(mails: &[&Mail], cats: &str) -> String {
    let list: Vec<Value> = mails
        .iter()
        .enumerate()
        .map(|(i, m)| json!({ "email": i, "subject": m.subject, "from": m.from, "date": m.date, "text": m.text }))
        .collect();
    format!(
        "你是家中物品管理助理。下面是幾封郵件(JSON)。找出使用者「買了」而且值得記錄在家中物品清單的東西: \
         家電、3C、電腦周邊、家具、廚具、工具、運動器材、樂器、相機、手錶等耐用品。\n\
         不要列: 食物飲料、日用品與消耗品(衛生紙、清潔劑、保養品等)、衣服鞋子、書、票券、旅館機票、服務、訂閱、數位內容與 App、\
         點數儲值、繳費帳單; 也不要列廣告、促銷、購物車提醒、還沒付款或已取消、退貨的訂單。\n\
         同一封信買了好幾樣就分開列。現有類別: [{cats}], 適合的話用現有的。\n\n\
         回傳 JSON: {{\"purchases\": [{{\"email\": 郵件編號, \"name\": 簡短的物品名稱(繁體中文, 含品牌型號, 例如「Dyson V12 吸塵器」), \
         \"brand\": 品牌, \"model\": 型號, \"category\": 類別, \"quantity\": 數量, \"price\": 單價(數字, 新台幣, 不知道給 0), \
         \"store\": 店家或平台, \"purchase_date\": 購買日期 YYYY-MM-DD(信裡沒寫就用信的日期), \
         \"warranty_months\": 保固月數(信裡有寫才填, 否則 0), \"serial\": 序號(有才填)}}]}}; 沒有就回傳 {{\"purchases\": []}}。\n\n\
         郵件:\n{}",
        serde_json::to_string(&list).unwrap_or_default()
    )
}

impl Shared {
    pub fn mail_scan(&self) -> MailScan {
        self.0.mail_scan.lock().unwrap().clone()
    }

    fn seen(&self) -> HashSet<String> {
        if self.0.file.as_os_str().is_empty() {
            return HashSet::new();
        }
        std::fs::read(SEEN_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save_seen(&self, seen: &HashSet<String>) {
        if self.0.file.as_os_str().is_empty() {
            return;
        }
        if let Ok(b) = serde_json::to_vec(seen) {
            let tmp = format!("{SEEN_FILE}.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, SEEN_FILE);
            }
        }
    }

    /// 開始從郵件找購物紀錄(`query` 空的用預設; `accounts` 空的是全部帳號)
    pub fn start_mail_scan(&self, accounts: &[String], query: &str) -> Result<MailScan, String> {
        let mail = self.0.mail.clone().ok_or("沒有郵件")?;
        if !self.ai_ready() {
            return Err("還沒有設定 AI(到 AI app 設定 API key)".into());
        }
        let all: Vec<String> = mail.accounts().into_iter().map(|a| a.name).collect();
        if all.is_empty() {
            return Err("還沒有設定郵件帳號".into());
        }
        if let Some(a) = accounts.iter().find(|a| !all.contains(a)) {
            return Err(format!("沒有郵件帳號 '{a}'(有: {})", all.join(", ")));
        }
        let accounts = if accounts.is_empty() { all } else { accounts.to_vec() };
        let query = if query.trim().is_empty() { DEFAULT_QUERY.to_string() } else { query.trim().to_string() };
        {
            let mut p = self.0.mail_scan.lock().unwrap();
            if p.running {
                return Err(format!("已經在找了({} / {} 封)", p.done, p.total));
            }
            *p = MailScan { running: true, searching: true, query: query.clone(), ..MailScan::default() };
        }
        self.bump();
        let me = self.clone();
        std::thread::Builder::new()
            .name("items-mail".into())
            .spawn(move || {
                let r = me.run_mail_scan(&mail, &accounts, &query);
                me.finish_mail_scan(r);
            })
            .map_err(|e| e.to_string())?;
        Ok(self.mail_scan())
    }

    pub fn stop_mail_scan(&self) {
        let mut p = self.0.mail_scan.lock().unwrap();
        if p.running {
            p.stopping = true;
        }
        drop(p);
        self.bump();
    }

    fn with_scan(&self, f: impl FnOnce(&mut MailScan)) {
        f(&mut self.0.mail_scan.lock().unwrap());
        self.bump();
    }

    fn run_mail_scan(
        &self,
        mail: &crate::plugins::mail::Shared,
        accounts: &[String],
        query: &str,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
        let mut jobs = Vec::new();
        for a in accounts {
            let Out::Ids(v) = rt.block_on(mail.request(a, Job::Search { q: query.to_string() }))? else {
                return Err("回應格式不對".into());
            };
            jobs.push((a.clone(), v));
        }
        let mut seen = self.seen();
        let total = jobs.iter().map(|j| j.1.len()).sum();
        let already: usize =
            jobs.iter().map(|(a, ids)| ids.iter().filter(|id| seen.contains(&format!("{a}:{id}"))).count()).sum();
        self.with_scan(|p| {
            p.total = total;
            p.done = already;
            p.searching = false;
        });
        let mut fails = 0;
        for (account, ids) in jobs {
            let todo: Vec<u64> = ids.into_iter().filter(|id| !seen.contains(&format!("{account}:{id}"))).collect();
            for chunk in todo.chunks(PER_CALL) {
                if self.0.mail_scan.lock().unwrap().stopping {
                    return Ok(());
                }
                let Out::Raws(raws) = rt.block_on(mail.request(&account, Job::Peek { ids: chunk.to_vec() }))? else {
                    return Err("回應格式不對".into());
                };
                let mails: Vec<Mail> =
                    raws.into_iter().filter_map(|(id, ts, raw)| parse(id, ts, raw.to_vec(), &account)).collect();
                match self.scan_chunk(&mails) {
                    Ok(n) => {
                        fails = 0;
                        for id in chunk {
                            seen.insert(format!("{account}:{id}"));
                        }
                        self.save_seen(&seen);
                        self.with_scan(|p| {
                            p.found += n;
                            p.done += chunk.len();
                        });
                    }
                    Err(e) => {
                        fails += 1;
                        let fatal = e.contains("API key") || e.contains("還沒有設定 AI") || fails >= MAX_FAILS;
                        self.with_scan(|p| {
                            p.failed += chunk.len();
                            p.done += chunk.len();
                            p.error = e.clone();
                        });
                        if fatal {
                            return Err(e);
                        }
                    }
                }
                std::thread::sleep(GAP);
            }
        }
        Ok(())
    }

    /// 送一批信給 AI, 把找到的東西加進來, 回傳加了幾件
    fn scan_chunk(&self, mails: &[Mail]) -> Result<usize, String> {
        let mails: Vec<&Mail> = mails.iter().filter(|m| !m.text.trim().is_empty()).collect();
        if mails.is_empty() {
            return Ok(0);
        }
        let ai = self.0.ai.clone().ok_or("沒有 AI")?;
        let (_, cats, _) = self.facets();
        let cats: Vec<String> = cats.into_iter().take(30).map(|c| c.0).collect();
        let v = ai.ask_json_routed(vec![json!({ "text": prompt(&mails, &cats.join("、")) })])?;
        let mut added = 0;
        for p in v["purchases"].as_array().into_iter().flatten() {
            let Some(m) = p["email"].as_u64().and_then(|i| mails.get(i as usize)) else { continue };
            if self.add_purchase(m, p).is_some() {
                added += 1;
            }
        }
        Ok(added)
    }

    /// 加一件從信裡找到的東西(已經加過的略過)
    fn add_purchase(&self, m: &Mail, p: &Value) -> Option<Item> {
        let name = p["name"].as_str().unwrap_or("").trim();
        if name.is_empty() {
            return None;
        }
        let origin = format!("mail:{}:{name}", m.msg_key);
        if self.0.items.lock().unwrap().iter().any(|i| i.origin == origin) {
            return None;
        }
        let mut v = p.clone();
        if !p["purchase_date"].as_str().is_some_and(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_ok()) {
            v["purchase_date"] = json!(m.date);
        }
        let docs = self.save_attachments(m);
        let qty = p["quantity"].as_u64().unwrap_or(1).clamp(1, 1000) as u32;
        let it = self
            .create(Edit {
                name: Some("新物品".into()),
                quantity: Some(qty),
                tags: Some(vec![TAG.into()]),
                docs: Some(docs),
                notes: Some(format!("從郵件匯入: {}({}, {})", m.subject, m.from, m.date)),
                ..Edit::default()
            })
            .ok()?;
        self.edit_item(&it.id, |it| {
            fill_empty(it, &v);
            it.origin = origin.clone();
            Ok(it.clone())
        })
        .ok()
    }

    /// 信裡的收據、發票附件存進文件歸檔, 回傳文件 id
    fn save_attachments(&self, m: &Mail) -> Vec<String> {
        let Some(docs) = &self.0.docs else { return Vec::new() };
        let (subject, _, files) = crate::plugins::docs::mail::wanted_attachments(&m.raw);
        let source: String = format!("郵件: {subject}").chars().take(80).collect();
        let mut ids = Vec::new();
        for (name, data) in files {
            // 和文件歸檔的郵件匯入用同樣的識別
            let origin = format!("mail:{}:{name}", m.msg_key);
            let d = match docs.add_bytes(&name, &data, &source, &m.date, &origin) {
                Ok(Some(d)) => Some(d),
                Ok(None) => docs.find_origin(&origin),
                Err(_) => None,
            };
            if let Some(d) = d {
                ids.push(d.id);
            }
        }
        ids
    }

    fn finish_mail_scan(&self, r: Result<(), String>) {
        let p = self.mail_scan();
        let mut msg = format!(
            "items: 從郵件找購物紀錄結束: 讀了 {} / {} 封, 加了 {} 件物品(標籤 #{TAG})",
            p.done, p.total, p.found
        );
        let err = match r {
            Err(e) => Some(e),
            Ok(()) if p.failed > 0 => Some(format!("{} 封沒讀成功(最後一個錯誤: {})", p.failed, p.error)),
            Ok(()) => None,
        };
        if let Some(e) = &err {
            msg.push_str(&format!(", {e}"));
        }
        self.0.logs.lock().unwrap().push((err.is_some(), msg));
        self.with_scan(|p| {
            p.running = false;
            p.stopping = false;
            if let Some(e) = err {
                p.error = e;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_purchase_once_with_mail_date() {
        let s = Shared::default();
        let m = Mail {
            msg_key: "m1@x".into(),
            subject: "訂單成立".into(),
            from: "PChome".into(),
            date: "2025-06-01".into(),
            text: "x".into(),
            raw: Vec::new(),
        };
        let p = json!({ "email": 0, "name": "Sony WH-1000XM5 耳機", "brand": "Sony", "price": 9990, "quantity": 2, "warranty_months": 12, "store": "PChome" });
        let it = s.add_purchase(&m, &p).unwrap();
        assert_eq!((it.name.as_str(), it.brand.as_str(), it.quantity), ("Sony WH-1000XM5 耳機", "Sony", 2));
        assert_eq!((it.purchase_date.as_str(), it.warranty_until.as_str()), ("2025-06-01", "2026-06-01"));
        assert_eq!(it.tags, [TAG]);
        assert!(it.notes.contains("訂單成立"));
        // 同一封信同一件: 不重複
        assert!(s.add_purchase(&m, &p).is_none());
        assert!(s.add_purchase(&m, &json!({ "name": "" })).is_none());
        assert_eq!(s.list("").len(), 1);
    }

    #[test]
    fn prompt_lists_mails() {
        let m = Mail {
            msg_key: String::new(),
            subject: "出貨通知".into(),
            from: "momo".into(),
            date: "2025-01-02".into(),
            text: "您訂購的 氣炸鍋 已出貨".into(),
            raw: Vec::new(),
        };
        let p = prompt(&[&m], "家電");
        assert!(p.contains("\"email\":0") && p.contains("氣炸鍋") && p.contains("[家電]"));
    }
}
