//! 從郵件匯入照片: 在背景一封一封讀(不會標成已讀), 把信裡的照片、影片存到相簿的 `郵件/YYYY-MM/`。
//!
//! - 只要照片: 簽名檔、Logo 這類小圖片略過; 內嵌在信裡的圖片(電子報的橫幅)要有相機的拍攝時間(EXIF)
//!   或是 HEIC 才算照片; PNG 多半是截圖, 要是附件而且夠大才存; GIF 不存
//! - 不會重複: 相簿裡已經有同名同大小的檔案就略過; 看過的信記下來, 下次不用再讀
//! - 檔案的修改時間設成信的時間, 沒有 EXIF 的照片就排在收到信的那天

use std::collections::HashSet;

use super::{Shared, ext_lower, is_photo, is_video};
use crate::plugins::docs::mail::MailImport;
use crate::plugins::mail::imap::{Job, Out};

/// 存在相簿資料夾下的這裡(再依信的月份分)
pub const MAIL_DIR: &str = "郵件";
/// 看過的信(帳號:信件 id)
const SEEN_FILE: &str = crate::data_path!("photos-mail-seen.json");
/// 沒給搜尋條件時用的: 有照片或影片附件的信(不含促銷、社群通知)
pub const DEFAULT_QUERY: &str = "has:attachment -category:promotions -category:social \
     (filename:jpg OR filename:jpeg OR filename:heic OR filename:png OR filename:webp OR filename:mov OR filename:mp4)";
/// 一次讀幾封(照片、影片可能很大)
const CHUNK: usize = 5;
/// 比這小的圖片當作 Logo、簽名檔
const MIN_IMAGE: usize = 50 * 1024;
/// PNG 要比這大才存(小的多半是截圖、圖示)
const MIN_PNG: usize = 200 * 1024;
const MIN_VIDEO: usize = 100 * 1024;

/// 一封信裡要存的照片、影片: (檔名, 內容)
pub fn wanted_photos(raw: &[u8]) -> Vec<(String, Vec<u8>)> {
    let Some(m) = mail_parser::MessageParser::default().parse(raw) else { return Vec::new() };
    let mut out = Vec::new();
    // 所有的 part(attachments() 不含內嵌在信裡的圖片, iPhone 寄的照片常常是內嵌的; 轉寄的信也一起看)
    for p in m.parts() {
        let Some(name) = p.attachment_name() else { continue };
        let name = name.trim().to_string();
        if !is_photo(&name) || name.starts_with('.') || name.contains(['/', '\\', '\0']) {
            continue;
        }
        let data = p.decoded();
        let inline = p.content_id().is_some();
        let ok = match ext_lower(&name).as_str() {
            _ if is_video(&name) => data.len() >= MIN_VIDEO,
            "gif" => false,
            "png" => !inline && data.len() >= MIN_PNG,
            "heic" | "heif" => data.len() >= MIN_IMAGE,
            // JPEG、WebP: 內嵌的要有相機的拍攝時間
            _ => {
                data.len() >= MIN_IMAGE
                    && (!inline
                        || super::jpeg_exif(&data[..data.len().min(256 * 1024)]).is_some_and(|e| e.time.is_some()))
            }
        };
        if ok {
            out.push((name, data.to_vec()));
        }
    }
    out
}

impl Shared {
    /// 郵件建好後放進來
    pub fn set_mail(&self, mail: crate::plugins::mail::Shared) {
        let _ = self.0.mail.set(mail);
    }

    pub fn mail_import(&self) -> MailImport {
        self.0.mail_import.lock().unwrap().clone()
    }

    fn with_import(&self, f: impl FnOnce(&mut MailImport)) {
        f(&mut self.0.mail_import.lock().unwrap());
    }

    fn seen(&self) -> HashSet<String> {
        std::fs::read(SEEN_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save_seen(&self, seen: &HashSet<String>) {
        if let Ok(b) = serde_json::to_vec(seen) {
            let tmp = format!("{SEEN_FILE}.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, SEEN_FILE);
            }
        }
    }

    /// 把一張照片存到 `郵件/YYYY-MM/`(同名時加上 -1、-2…), 修改時間設成 `ts`。
    /// 相簿裡已經有同名同大小的檔案時回傳 Ok(None)
    pub fn add_mail_photo(&self, name: &str, data: &[u8], ts: i64) -> Result<Option<String>, String> {
        if self.find_same(name, data.len() as u64).is_some() {
            return Ok(None);
        }
        let month = chrono::DateTime::from_timestamp(ts, 0)
            .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m").to_string())
            .unwrap_or_else(|| "未知".into());
        let dir = self.dir().join(MAIL_DIR).join(&month);
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾: {e}"))?;
        let mut out = name.to_string();
        if dir.join(&out).exists() {
            let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
            out = (1..).map(|i| format!("{stem}-{i}.{ext}")).find(|n| !dir.join(n).exists()).unwrap();
        }
        // 先寫到隱藏檔(相簿不會列出), 寫完再改名
        let tmp = dir.join(format!(".{out}.part"));
        let write = || -> std::io::Result<()> {
            std::fs::write(&tmp, data)?;
            if ts > 0 {
                let f = std::fs::File::options().write(true).open(&tmp)?;
                f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(ts as u64))?;
            }
            std::fs::rename(&tmp, dir.join(&out))
        };
        if let Err(e) = write() {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        Ok(Some(format!("{MAIL_DIR}/{month}/{out}")))
    }

    /// 開始匯入: 在每個帳號找符合 query(Gmail 語法, 空的用 `DEFAULT_QUERY`)的信, 在背景把照片存進相簿。
    /// `accounts` 是空的時候用全部帳號
    pub fn start_mail_import(&self, accounts: &[String], query: &str) -> Result<MailImport, String> {
        let mail = self.0.mail.get().cloned().ok_or("沒有郵件")?;
        let all: Vec<String> = mail.accounts().into_iter().map(|a| a.name).collect();
        if all.is_empty() {
            return Err("還沒有設定郵件帳號".into());
        }
        if let Some(a) = accounts.iter().find(|a| !all.contains(a)) {
            return Err(format!("沒有郵件帳號 '{a}'(有: {})", all.join(", ")));
        }
        let accounts = if accounts.is_empty() { all } else { accounts.to_vec() };
        let query = if query.trim().is_empty() { DEFAULT_QUERY } else { query.trim() };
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
        let (me, query) = (self.clone(), query.to_string());
        std::thread::Builder::new()
            .name("photos-mail".into())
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
    }

    fn run_mail_import(
        &self,
        mail: &crate::plugins::mail::Shared,
        accounts: &[String],
        query: &str,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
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
            let key = |id: &u64| format!("{account}:{id}");
            let todo: Vec<u64> = ids.iter().copied().filter(|id| !seen.contains(&key(id))).collect();
            let skipped = ids.len() - todo.len();
            self.with_import(|p| p.done += skipped);
            for chunk in todo.chunks(CHUNK) {
                if self.0.mail_import.lock().unwrap().stopping {
                    return Ok(());
                }
                let Out::Raws(raws) = rt.block_on(mail.request(&account, Job::Peek { ids: chunk.to_vec() }))? else {
                    return Err("回應格式不對".into());
                };
                for (id, ts, raw) in raws {
                    let mut ok = true;
                    for (name, data) in wanted_photos(&raw) {
                        match self.add_mail_photo(&name, &data, ts) {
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
                self.save_seen(&seen);
                self.with_import(|p| p.done = (p.done + chunk.len()).min(p.total));
            }
        }
        Ok(())
    }

    fn finish_mail_import(&self, r: Result<(), String>) {
        let p = self.mail_import();
        let mut msg = format!("photos: 郵件照片匯入結束: 讀了 {} / {} 封, 存了 {} 張", p.done, p.total, p.saved);
        if p.dup > 0 {
            msg.push_str(&format!(", 相簿已經有的 {} 張略過", p.dup));
        }
        let err = match r {
            Err(e) => Some(e),
            Ok(()) if p.failed > 0 => Some(format!("失敗 {} 張(最後一個: {})", p.failed, p.error)),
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

    /// 有拍攝時間的 JPEG(EXIF DateTimeOriginal), 補到 `size` bytes
    fn camera_jpeg(size: usize) -> Vec<u8> {
        let date = b"2025:06:08 13:33:32\0";
        let mut tiff = b"MM\0\x2a\0\0\0\x08".to_vec();
        // IFD0: 一個項目 ExifIFD(0x8769) → 26
        tiff.extend([0, 1, 0x87, 0x69, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0]);
        // Exif IFD: DateTimeOriginal(0x9003) ASCII 20 bytes → 44
        tiff.extend([0, 1, 0x90, 0x03, 0, 2, 0, 0, 0, 20, 0, 0, 0, 44, 0, 0, 0, 0]);
        tiff.extend(date);
        let mut app1 = b"Exif\0\0".to_vec();
        app1.extend(&tiff);
        let mut j = vec![0xFF, 0xD8, 0xFF, 0xE1];
        j.extend(((app1.len() + 2) as u16).to_be_bytes());
        j.extend(app1);
        j.extend([0xFF, 0xDA]);
        j.resize(size, 0);
        j
    }

    fn part(ctype: &str, name: &str, cid: bool, data: &[u8]) -> String {
        let (disp, id) = if cid { ("inline", "Content-ID: <x>\r\n") } else { ("attachment", "") };
        format!(
            "--XX\r\nContent-Type: {ctype}\r\n{id}Content-Disposition: {disp}; filename=\"{name}\"\r\n\
             Content-Transfer-Encoding: base64\r\n\r\n{}\r\n",
            b64(data)
        )
    }

    #[test]
    fn picks_only_photos() {
        let plain = vec![0xFFu8; 80 * 1024];
        let mut body = String::from(
            "From: a@example.com\r\nSubject: hi\r\nMIME-Version: 1.0\r\n\
             Content-Type: multipart/mixed; boundary=\"XX\"\r\n\r\n--XX\r\nContent-Type: text/plain\r\n\r\nhello\r\n",
        );
        body += &part("image/jpeg", "IMG_1.jpg", false, &plain); // 附件照片: 要
        body += &part("image/jpeg", "banner.jpg", true, &plain); // 內嵌、沒有 EXIF: 不要
        body += &part("image/jpeg", "IMG_2.jpg", true, &camera_jpeg(80 * 1024)); // 內嵌、有 EXIF: 要
        body += &part("image/heic", "IMG_3.HEIC", true, &plain); // HEIC: 要
        body += &part("image/png", "logo.png", false, &vec![0u8; 60 * 1024]); // 小 PNG: 不要
        body += &part("image/jpeg", "sig.jpg", false, &[0xFF; 4096]); // 太小: 不要
        body += &part("image/gif", "a.gif", false, &plain); // GIF: 不要
        body += &part("video/quicktime", "IMG_4.MOV", false, &vec![0u8; 200 * 1024]); // 影片: 要
        body += &part("application/pdf", "a.pdf", false, &plain); // 不是照片
        body += "--XX--\r\n";
        let names: Vec<String> = wanted_photos(body.as_bytes()).into_iter().map(|f| f.0).collect();
        assert_eq!(names, ["IMG_1.jpg", "IMG_2.jpg", "IMG_3.HEIC", "IMG_4.MOV"]);
    }

    #[test]
    fn saves_once_by_month_with_mail_time() {
        let dir = std::env::temp_dir().join(format!("cng6-photos-mail-{}", std::process::id()));
        let s = Shared::new();
        *s.0.dir.write().unwrap() = dir.clone();
        let ts = chrono::NaiveDate::from_ymd_opt(2025, 3, 4)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap()
            .and_local_timezone(chrono::Local)
            .unwrap()
            .timestamp();
        let p = s.add_mail_photo("IMG_1.jpg", b"aaaa", ts).unwrap().unwrap();
        assert_eq!(p, "郵件/2025-03/IMG_1.jpg");
        let mtime = std::fs::metadata(dir.join(&p)).unwrap().modified().unwrap();
        assert_eq!(super::super::secs(Ok(mtime)), ts);
        // 同名同大小: 略過; 同名不同內容: 另存
        assert!(s.add_mail_photo("img_1.JPG", b"bbbb", ts).unwrap().is_none());
        assert_eq!(s.add_mail_photo("IMG_1.jpg", b"ccccc", ts).unwrap().unwrap(), "郵件/2025-03/IMG_1-1.jpg");
        assert!(
            !std::fs::read_dir(dir.join("郵件/2025-03"))
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with('.'))
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
