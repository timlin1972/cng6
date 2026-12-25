//! 從郵件匯入附件: 在背景一封一封讀(不會標成已讀), 把 PDF、Office、圖片等附件存進文件歸檔。
//!
//! - 跳過: 信裡內嵌的圖片(簽名檔、Logo)、太小的圖片、不支援的檔案
//! - 不會重複: 每個附件記下 `mail:<Message-ID>:<檔名>`, 已經存過的略過; 看過的信也記下來, 下次不用再讀
//! - 文件日期用信的日期, 來源寫「郵件: <主旨>」

use std::collections::HashSet;

use serde::Serialize;

use super::{Shared, extract};
use crate::plugins::mail::imap::{Job, Out};

/// 看過的信(帳號:信件 id)
const SEEN_FILE: &str = crate::data_path!("docs-mail-seen.json");
/// 一次讀幾封(附件可能很大)
const CHUNK: usize = 5;
/// 比這小的圖片當作 Logo、簽名檔
const MIN_IMAGE: usize = 30 * 1024;
/// 比這小的檔案略過
const MIN_FILE: usize = 1024;

/// 匯入的進度
#[derive(Debug, Clone, Default, Serialize)]
pub struct MailImport {
    pub running: bool,
    pub stopping: bool,
    pub account: String,
    pub query: String,
    /// 符合的信
    pub total: usize,
    /// 讀過的信
    pub done: usize,
    /// 存進來的附件
    pub saved: usize,
    /// 已經存過、略過的附件
    pub dup: usize,
    pub failed: usize,
    pub error: String,
    /// 還在搜尋信件(還不知道總數)
    pub searching: bool,
}

/// 一封信裡要存的附件: (檔名, 內容)
pub fn wanted_attachments(raw: &[u8]) -> (String, String, Vec<(String, Vec<u8>)>) {
    let Some(m) = mail_parser::MessageParser::default().parse(raw) else {
        return (String::new(), String::new(), Vec::new());
    };
    let subject = m.subject().unwrap_or("").trim().to_string();
    let mid = m.message_id().unwrap_or("").to_string();
    let mut out = Vec::new();
    for p in m.attachments() {
        let Some(name) = p.attachment_name() else { continue };
        let name = name.trim().to_string();
        let Some(kind) = extract::kind_of(&name) else { continue };
        let data = p.decoded();
        if data.len() < MIN_FILE {
            continue;
        }
        // 內嵌在信裡的圖片(簽名檔、Logo)和小圖片略過
        if kind == extract::Kind::Image && (p.content_id().is_some() || data.len() < MIN_IMAGE) {
            continue;
        }
        out.push((name, data.to_vec()));
    }
    (subject, mid, out)
}

impl Shared {
    pub fn mail_import(&self) -> MailImport {
        self.0.mail_import.lock().unwrap().clone()
    }

    fn seen(&self) -> HashSet<String> {
        if self.0.index_file.as_os_str().is_empty() {
            return HashSet::new();
        }
        std::fs::read(SEEN_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save_seen(&self, seen: &HashSet<String>) {
        if self.0.index_file.as_os_str().is_empty() {
            return;
        }
        if let Ok(b) = serde_json::to_vec(seen) {
            let tmp = format!("{SEEN_FILE}.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, SEEN_FILE);
            }
        }
    }

    /// 開始匯入: 在每個帳號找符合 query(Gmail 語法)的信, 在背景把附件存進來。
    /// `accounts` 是空的時候用全部帳號
    pub fn start_mail_import(&self, accounts: &[String], query: &str) -> Result<MailImport, String> {
        let mail = self.0.mail.clone().ok_or("沒有郵件")?;
        let all: Vec<String> = mail.accounts().into_iter().map(|a| a.name).collect();
        if all.is_empty() {
            return Err("還沒有設定郵件帳號".into());
        }
        if let Some(a) = accounts.iter().find(|a| !all.contains(a)) {
            return Err(format!("沒有郵件帳號 '{a}'(有: {})", all.join(", ")));
        }
        let accounts = if accounts.is_empty() { all } else { accounts.to_vec() };
        {
            let mut p = self.0.mail_import.lock().unwrap();
            if p.running {
                return Err(format!("已經在匯入了({} / {} 封)", p.done, p.total));
            }
            *p = MailImport {
                running: true,
                account: accounts.join(", "),
                query: query.into(),
                searching: true,
                ..MailImport::default()
            };
        }
        self.bump();
        let (me, query) = (self.clone(), query.to_string());
        std::thread::Builder::new()
            .name("docs-mail".into())
            .spawn(move || {
                let r = me.run_mail_import(&mail, &accounts, &query);
                me.finish_mail_import(r);
            })
            .map_err(|e| e.to_string())?;
        Ok(self.mail_import())
    }

    pub fn stop_mail_import(&self) {
        let mut p = self.0.mail_import.lock().unwrap();
        if p.running {
            p.stopping = true;
        }
        drop(p);
        self.bump();
    }

    fn with_import(&self, f: impl FnOnce(&mut MailImport)) {
        f(&mut self.0.mail_import.lock().unwrap());
        self.bump();
    }

    fn run_mail_import(
        &self,
        mail: &crate::plugins::mail::Shared,
        accounts: &[String],
        query: &str,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
        // 先在每個帳號搜尋, 才知道總共幾封
        let mut jobs = Vec::new();
        for a in accounts {
            match rt.block_on(mail.request(a, Job::Search { q: query.to_string() }))? {
                Out::Ids(v) => jobs.push((a.clone(), v)),
                _ => return Err("回應格式不對".into()),
            }
        }
        let total = jobs.iter().map(|j| j.1.len()).sum();
        self.with_import(|p| {
            p.total = total;
            p.searching = false;
        });
        let mut seen = self.seen();
        for (account, ids) in jobs {
            self.import_account(&rt, mail, &account, &ids, &mut seen)?;
        }
        Ok(())
    }

    fn import_account(
        &self,
        rt: &tokio::runtime::Runtime,
        mail: &crate::plugins::mail::Shared,
        account: &str,
        ids: &[u64],
        seen: &mut HashSet<String>,
    ) -> Result<(), String> {
        let key = |id: &u64| format!("{account}:{id}");
        // 看過的信直接算完成
        let todo: Vec<u64> = ids.iter().copied().filter(|id| !seen.contains(&key(id))).collect();
        let skipped = ids.len() - todo.len();
        self.with_import(|p| p.done += skipped);
        for chunk in todo.chunks(CHUNK) {
            if self.0.mail_import.lock().unwrap().stopping {
                break;
            }
            let Out::Raws(raws) = rt.block_on(mail.request(account, Job::Peek { ids: chunk.to_vec() }))? else {
                return Err("回應格式不對".into());
            };
            for (id, ts, raw) in raws {
                let (subject, mid, files) = wanted_attachments(&raw);
                let date = chrono::DateTime::from_timestamp(ts, 0)
                    .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
                    .unwrap_or_default();
                let msg_key = if mid.is_empty() { format!("{account}:{id}") } else { mid };
                let source: String = format!("郵件: {subject}").chars().take(80).collect();
                let mut ok = true;
                for (name, data) in files {
                    let origin = format!("mail:{msg_key}:{name}");
                    match self.add_bytes(&name, &data, &source, &date, &origin) {
                        Ok(Some(_)) => self.with_import(|p| p.saved += 1),
                        Ok(None) => self.with_import(|p| p.dup += 1),
                        Err(e) => {
                            ok = false;
                            self.with_import(|p| {
                                p.failed += 1;
                                p.error = format!("{name}: {e}");
                            });
                        }
                    }
                }
                if ok {
                    seen.insert(key(&id));
                }
            }
            self.save_seen(seen);
            self.with_import(|p| p.done = (p.done + chunk.len()).min(p.total));
        }
        Ok(())
    }

    fn finish_mail_import(&self, r: Result<(), String>) {
        let p = self.mail_import();
        let mut msg = format!("docs: 郵件附件匯入結束: 讀了 {} / {} 封, 存了 {} 份", p.done, p.total, p.saved);
        if p.dup > 0 {
            msg.push_str(&format!(", 已經有的 {} 份略過", p.dup));
        }
        let err = match r {
            Err(e) => Some(e),
            Ok(()) if p.failed > 0 => Some(format!("失敗 {} 份(最後一個: {})", p.failed, p.error)),
            Ok(()) => None,
        };
        if let Some(e) = &err {
            msg.push_str(&format!(", {e}"));
        }
        self.0.logs.lock().unwrap().push((err.is_some(), msg));
        self.with_import(|p| {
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

    fn b64(b: &[u8]) -> String {
        crate::plugins::ai::b64(b)
    }

    /// 一封信: PDF 附件、內嵌的 Logo、大照片、小圖片、不支援的檔案
    fn sample() -> Vec<u8> {
        let pdf = vec![b'%'; 5000];
        let big = vec![0xFFu8; 40 * 1024];
        let small = vec![0xFFu8; 4 * 1024];
        format!(
            "From: a@example.com\r\nSubject: =?UTF-8?B?{}?=\r\nMessage-ID: <m1@example.com>\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=\"XX\"\r\n\r\n\
             --XX\r\nContent-Type: text/plain\r\n\r\nhello\r\n\
             --XX\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"bill.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\
             --XX\r\nContent-Type: image/png\r\nContent-ID: <logo>\r\nContent-Disposition: inline; filename=\"logo.png\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\
             --XX\r\nContent-Type: image/jpeg\r\nContent-Disposition: attachment; filename=\"photo.jpg\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\
             --XX\r\nContent-Type: image/jpeg\r\nContent-Disposition: attachment; filename=\"tiny.jpg\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\
             --XX\r\nContent-Type: application/zip\r\nContent-Disposition: attachment; filename=\"a.zip\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n\
             --XX--\r\n",
            b64("電費帳單".as_bytes()),
            b64(&pdf),
            b64(&big),
            b64(&big),
            b64(&small),
            b64(&pdf),
        )
        .into_bytes()
    }

    #[test]
    fn picks_real_attachments() {
        let (subject, mid, files) = wanted_attachments(&sample());
        assert_eq!(subject, "電費帳單");
        assert_eq!(mid, "m1@example.com");
        let names: Vec<&str> = files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(names, ["bill.pdf", "photo.jpg"]);
        assert_eq!(files[0].1.len(), 5000);
    }

    #[test]
    fn add_bytes_skips_duplicates() {
        let dir = std::env::temp_dir().join(format!("cng6-docs-mail-{}", std::process::id()));
        let s = Shared::default();
        *s.0.dir.write().unwrap() = dir.clone();
        let d = s.add_bytes("bill.pdf", b"%PDF-1.4", "郵件: 電費", "2025-03-04", "mail:m1:bill.pdf").unwrap().unwrap();
        assert_eq!((d.file.as_str(), d.date.as_str()), ("2025/bill.pdf", "2025-03-04"));
        assert!(s.add_bytes("bill.pdf", b"%PDF-1.4", "", "2025-03-04", "mail:m1:bill.pdf").unwrap().is_none());
        // 不同的信, 同樣檔名: 另存
        let d2 = s.add_bytes("bill.pdf", b"%PDF-1.4", "", "2025-03-04", "mail:m2:bill.pdf").unwrap().unwrap();
        assert_eq!(d2.file, "2025/bill (2).pdf");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
