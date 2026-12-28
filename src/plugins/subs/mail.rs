//! 從郵件找訂閱與固定支出: 在背景用 Gmail 搜尋訂閱、續訂、收據、帳單類的信,
//! 每次把幾封信的文字送給 AI, 挑出固定、會重複扣款的(串流、軟體、雲端空間、電信、保險、會員…)。
//!
//! - 找到的放進「建議」(同一個服務只留最新的一封), 使用者決定要不要加入
//! - 讀過的信記下來, 下次不再讀; 讀信不會標成已讀

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Value, json};

use super::{Candidate, Link, Shared, add_cycle, key_of, parse_cycle, parse_date};
use crate::plugins::mail::imap::{Job, Out};

/// 預設的搜尋條件: 近兩年可能是訂閱、續約、帳單的信(不含促銷)
pub const DEFAULT_QUERY: &str = "newer_than:2y -category:promotions (訂閱 OR 續訂 OR 續約 OR 自動扣款 OR 定期扣款 OR 月費 OR 年費 OR 帳單 OR 收據 OR subscription OR renewal OR renew OR receipt OR membership OR invoice)";
const SEEN_FILE: &str = crate::data_path!("subs-mail-seen.json");
const PER_CALL: usize = 5;
const MAX_TEXT: usize = 3000;
const GAP: std::time::Duration = std::time::Duration::from_secs(2);
const MAX_FAILS: usize = 3;

#[derive(Debug, Clone, Default, Serialize)]
pub struct MailScan {
    pub running: bool,
    pub stopping: bool,
    pub searching: bool,
    pub total: usize,
    pub done: usize,
    /// 找到幾個(含更新的)
    pub found: usize,
    pub failed: usize,
    pub error: String,
}

struct Mail {
    /// 郵件帳號、Gmail 信件 id(打開那封信用)
    account: String,
    id: String,
    subject: String,
    from: String,
    date: String,
    text: String,
}

fn parse(account: &str, id: u64, ts: i64, raw: &[u8]) -> Option<Mail> {
    let m = mail_parser::MessageParser::default().parse(raw)?;
    let subject = m.subject().unwrap_or("").trim().to_string();
    let from = m
        .from()
        .and_then(|l| l.first())
        .map(|a| a.name().or(a.address()).unwrap_or("").to_string())
        .unwrap_or_default();
    let text = m
        .body_text(0)
        .map(std::borrow::Cow::into_owned)
        .filter(|t| !t.trim().is_empty())
        .or_else(|| m.body_html(0).map(|h| mail_parser::html_to_text(&h)))
        .unwrap_or_default();
    let text: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_TEXT).collect();
    let date = chrono::DateTime::from_timestamp(ts, 0)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_default();
    Some(Mail { account: account.to_string(), id: id.to_string(), subject, from, date, text })
}

fn prompt(mails: &[&Mail]) -> String {
    let list: Vec<Value> = mails
        .iter()
        .enumerate()
        .map(|(i, m)| json!({ "email": i, "subject": m.subject, "from": m.from, "date": m.date, "text": m.text }))
        .collect();
    format!(
        "你是個人理財助理。下面是幾封郵件(JSON)。找出使用者正在付費的「訂閱或固定支出」: 會定期重複扣款的服務, \
         例如影音串流、音樂、軟體與 App 訂閱、雲端空間、網域與主機、電信與網路、保險、會員費、報紙雜誌、健身房。\n\
         不要列: 一次性的購物或訂單、廣告與促銷、免費試用的邀請、已經取消的訂閱、信用卡帳單本身的總額、\
         水電瓦斯這種每次金額不同的帳單(除非是固定金額)。\n\n\
         回傳 JSON: {{\"subs\": [{{\"email\": 郵件編號, \"name\": 服務名稱(簡短, 例如「Netflix 標準方案」「中華電信 5G 月租」), \
         \"amount\": 每次扣款金額(數字), \"currency\": 幣別(TWD、USD…), \
         \"cycle\": \"weekly\" | \"monthly\" | \"quarterly\" | \"halfyear\" | \"yearly\", \
         \"last_date\": 這次扣款或帳單日期 YYYY-MM-DD(信裡沒寫就用信的日期), \
         \"next_date\": 下次扣款或續約日 YYYY-MM-DD(信裡有寫才填, 否則空字串), \
         \"category\": 類別(例如 影音、軟體、電信、保險、會員)}}]}}; 沒有就回傳 {{\"subs\": []}}。\n\n郵件:\n{}",
        serde_json::to_string(&list).unwrap_or_default()
    )
}

/// AI 回的一項 → 建議(格式不對的略過)
fn candidate(m: &Mail, v: &Value) -> Option<Candidate> {
    let name = v["name"].as_str()?.trim();
    let key = key_of(name);
    if key.chars().count() < 2 {
        return None;
    }
    let amount = v["amount"].as_f64().or_else(|| v["amount"].as_str().and_then(|s| s.replace(',', "").parse().ok()))?;
    if !amount.is_finite() || amount <= 0.0 {
        return None;
    }
    let cycle = parse_cycle(v["cycle"].as_str().unwrap_or("monthly")).unwrap_or("monthly");
    let cur =
        crate::plugins::assets::norm_cur(v["currency"].as_str().unwrap_or("TWD")).unwrap_or_else(|_| "TWD".into());
    let last = v["last_date"].as_str().filter(|d| parse_date(d).is_some()).unwrap_or(&m.date).to_string();
    let next = match v["next_date"].as_str().filter(|d| parse_date(d).is_some()) {
        Some(d) => d.to_string(),
        None => parse_date(&last).map(|d| add_cycle(d, cycle).to_string()).unwrap_or_default(),
    };
    Some(Candidate {
        key,
        source: "mail".into(),
        name: name.chars().take(super::MAX_NAME).collect(),
        amount: (amount * 100.0).round() / 100.0,
        cur,
        cycle: cycle.into(),
        last,
        next,
        account: String::new(),
        category: v["category"].as_str().unwrap_or("").chars().take(30).collect(),
        count: 1,
        evidence: format!("{}({}, {})", m.subject, m.from, m.date).chars().take(200).collect(),
        link: (!m.id.is_empty()).then(|| Link { kind: "mail".into(), account: m.account.clone(), id: m.id.clone() }),
    })
}

impl Shared {
    pub fn mail_scan(&self) -> MailScan {
        self.0.scan.lock().unwrap().clone()
    }

    fn seen(&self) -> HashSet<String> {
        if self.0.file.as_os_str().is_empty() {
            return HashSet::new();
        }
        std::fs::read(SEEN_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save_seen(&self, seen: &HashSet<String>) {
        if !self.0.file.as_os_str().is_empty() {
            let _ = crate::util::save_json(std::path::Path::new(SEEN_FILE), seen);
        }
    }

    fn with_scan(&self, f: impl FnOnce(&mut MailScan)) {
        f(&mut self.0.scan.lock().unwrap());
        self.bump();
    }

    /// 開始從郵件找(全部帳號; query 空的用預設)
    pub fn start_mail_scan(&self, query: &str) -> Result<MailScan, String> {
        let mail = self.0.mail.clone().ok_or("沒有郵件")?;
        let ai = self.0.ai.clone().ok_or("沒有 AI")?;
        if !(ai.configured() || ai.remote().is_some()) {
            return Err("還沒有設定 AI(到 AI app 設定 API key)".into());
        }
        let accounts: Vec<String> = mail.accounts().into_iter().map(|a| a.name).collect();
        if accounts.is_empty() {
            return Err("還沒有設定郵件帳號".into());
        }
        let query = if query.trim().is_empty() { DEFAULT_QUERY.to_string() } else { query.trim().to_string() };
        {
            let mut p = self.0.scan.lock().unwrap();
            if p.running {
                return Err(format!("已經在找了({} / {} 封)", p.done, p.total));
            }
            *p = MailScan { running: true, searching: true, ..MailScan::default() };
        }
        self.bump();
        let me = self.clone();
        std::thread::Builder::new()
            .name("subs-mail".into())
            .spawn(move || {
                let r = me.run_mail_scan(&mail, &ai, &accounts, &query);
                me.finish_mail_scan(r);
            })
            .map_err(|e| e.to_string())?;
        Ok(self.mail_scan())
    }

    pub fn stop_mail_scan(&self) {
        let mut p = self.0.scan.lock().unwrap();
        if p.running {
            p.stopping = true;
        }
        drop(p);
        self.bump();
    }

    fn run_mail_scan(
        &self,
        mail: &crate::plugins::mail::Shared,
        ai: &crate::plugins::ai::Shared,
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
                if self.0.scan.lock().unwrap().stopping {
                    return Ok(());
                }
                let Out::Raws(raws) = rt.block_on(mail.request(&account, Job::Peek { ids: chunk.to_vec() }))? else {
                    return Err("回應格式不對".into());
                };
                let mails: Vec<Mail> = raws.iter().filter_map(|(id, ts, raw)| parse(&account, *id, *ts, raw)).collect();
                match self.scan_chunk(ai, &mails) {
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

    fn scan_chunk(&self, ai: &crate::plugins::ai::Shared, mails: &[Mail]) -> Result<usize, String> {
        let mails: Vec<&Mail> = mails.iter().filter(|m| !m.text.trim().is_empty()).collect();
        if mails.is_empty() {
            return Ok(0);
        }
        let v = ai.ask_json_routed(vec![json!({ "text": prompt(&mails) })])?;
        let found: Vec<Candidate> = v["subs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|x| {
                let m = x["email"].as_u64().and_then(|i| mails.get(i as usize))?;
                candidate(m, x)
            })
            .collect();
        Ok(self.add_mail_candidates(found))
    }

    /// 加進建議: 同一個服務只留最新的
    fn add_mail_candidates(&self, found: Vec<Candidate>) -> usize {
        let n = found.len();
        if n == 0 {
            return 0;
        }
        let _ = self.edit(|st| {
            for c in found {
                match st.mail.iter_mut().find(|x| x.key == c.key) {
                    Some(old) if c.last >= old.last => {
                        let count = old.count + 1;
                        *old = Candidate { count, ..c };
                    }
                    Some(old) => old.count += 1,
                    None => st.mail.push(c),
                }
            }
            Ok(())
        });
        n
    }

    fn finish_mail_scan(&self, r: Result<(), String>) {
        let p = self.mail_scan();
        let mut msg = format!("subs: 從郵件找訂閱結束: 讀了 {} / {} 封, 找到 {} 個", p.done, p.total, p.found);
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
    fn reads_ai_answer_and_keeps_latest() {
        let m = Mail {
            account: "me".into(),
            id: "42".into(),
            subject: "您的收據".into(),
            from: "Apple".into(),
            date: "2026-12-01".into(),
            text: "x".into(),
        };
        let c = candidate(&m, &json!({"name": "iCloud+ 200GB", "amount": "90", "currency": "twd", "cycle": "每月"}))
            .unwrap();
        assert_eq!(
            (c.key.as_str(), c.amount, c.cur.as_str(), c.next.as_str()),
            ("icloudgb", 90.0, "TWD", "2027-01-01")
        );
        assert_eq!(c.link.as_ref().map(|l| (l.kind.as_str(), l.id.as_str())), Some(("mail", "42")));
        assert!(candidate(&m, &json!({"name": "x", "amount": 0})).is_none());
        let s = Shared::build(std::path::PathBuf::new(), None, None, None);
        let mut older = c.clone();
        older.last = "2026-11-01".into();
        older.amount = 75.0;
        assert_eq!(s.add_mail_candidates(vec![c.clone()]), 1);
        s.add_mail_candidates(vec![older]);
        let st = s.0.store.lock().unwrap();
        assert_eq!(st.mail.len(), 1);
        assert_eq!((st.mail[0].amount, st.mail[0].count), (90.0, 2));
        drop(st);
        assert_eq!(s.candidates().len(), 1);
        assert!(prompt(&[&m]).contains("您的收據"));
    }
}
