//! 文件歸檔: 帳單、合約、收據、報價單… 存在 `library/documents/<年>/`, 讀出文字可以全文搜尋。
//!
//! - 加入: 網頁上傳(也可以從文件掃描、郵件附件直接存進來)、`docs import <路徑>`,
//!   或直接把檔案放進資料夾(`docs scan` 或開 App 時會找到)
//! - 讀文字: PDF 用文字層, 掃描檔與照片用 Tesseract OCR(繁中 + 英文), Office 先轉成 PDF
//! - AI 整理(Gemini): 取標題、日期、來源、類別、標籤、摘要。預設要按「AI 整理」才送,
//!   `docs.ai_auto = true` 時新文件讀完文字就自動送。AI 在別台(`ai.node`)時經由 cluster 送過去
//! - 索引(標題、標籤、讀出的文字…)存在 `data/docs.json`; 檔案本身在資料夾裡, 一起備份

pub mod extract;
pub mod mail;

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::media::{fmt_size, is_safe_name};
use crate::webui::{Card, Status, WebMeta};
use extract::Kind;

const DEFAULT_DIR: &str = crate::library_path!("documents");
const INDEX_FILE: &str = crate::data_path!("docs.json");
/// 頁面圖片的快取
const CACHE_DIR: &str = crate::data_path!("docs-cache");
/// 送給 AI 的文字最多幾個字
const AI_MAX_CHARS: usize = 15000;
/// 沒有文字(掃描檔又沒有 OCR)時, 送給 AI 看前幾頁的圖片
const AI_MAX_PAGES: u32 = 3;
/// 搜尋結果的摘錄長度(字)
const SNIPPET: usize = 60;
pub const OCR_HINT: &str = "要先安裝 Tesseract 才能讀掃描檔: sudo apt install tesseract-ocr tesseract-ocr-chi-tra";

/// (名稱, 幾份), 多的在前
pub type Counts = Vec<(String, usize)>;

/// 一份文件
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Doc {
    pub id: String,
    /// 資料夾裡的相對路徑, 例如 `2026/報價單.pdf`
    pub file: String,
    pub title: String,
    /// pdf / image / office / text
    pub kind: String,
    pub size: u64,
    #[serde(default)]
    pub pages: u32,
    /// 加入的時間(unix 秒)
    pub added: i64,
    /// 文件上的日期 YYYY-MM-DD(預設是加入那天)
    #[serde(default)]
    pub date: String,
    /// 來源: 開立或寄來的公司、機關、人
    #[serde(default)]
    pub correspondent: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub note: String,
    /// 讀出來的文字
    #[serde(default)]
    pub text: String,
    /// 文字是 OCR 讀的(或 AI 看圖片讀的)
    #[serde(default)]
    pub ocr: bool,
    /// pending: 等著讀文字 / ready / need_ocr: 掃描檔但沒有 OCR / error
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub error: String,
    /// 最後一次 AI 整理的時間
    #[serde(default)]
    pub ai_at: Option<i64>,
    /// 從哪裡來的(上傳、掃描、郵件…)
    #[serde(default)]
    pub source: String,
    /// 自動匯入的來源識別(例如 `mail:<Message-ID>:<檔名>`), 用來避免重複存
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub origin: String,
}

/// 網頁清單用(不含全文)
#[derive(Debug, Clone, Serialize)]
pub struct DocView {
    #[serde(flatten)]
    pub doc: Doc,
    /// 搜尋時: 符合的那一段
    #[serde(skip_serializing_if = "String::is_empty")]
    pub snippet: String,
    pub chars: usize,
}

impl DocView {
    fn new(mut d: Doc, snippet: String) -> Self {
        let chars = d.text.chars().count();
        d.text = String::new();
        Self { doc: d, snippet, chars }
    }
}

/// 可以改的欄位(沒給的不改)
#[derive(Debug, Default, Deserialize)]
pub struct Edit {
    pub title: Option<String>,
    pub date: Option<String>,
    pub correspondent: Option<String>,
    pub category: Option<String>,
    pub tags: Option<Vec<String>>,
    pub summary: Option<String>,
    pub note: Option<String>,
}

#[derive(Default)]
struct Inner {
    dir: RwLock<PathBuf>,
    docs: Mutex<Vec<Doc>>,
    /// 索引存在哪裡(測試時是空的: 不存檔)
    index_file: PathBuf,
    cache_dir: PathBuf,
    version: AtomicU64,
    ai_auto: AtomicBool,
    /// 等著讀文字的文件
    queue: Mutex<VecDeque<String>>,
    wake: Condvar,
    /// 正在處理的文件(讀文字或 AI 整理)
    busy: Mutex<Vec<String>>,
    ai: Option<crate::plugins::ai::Shared>,
    /// 上次掃描資料夾(unix 秒)
    scanned: AtomicU64,
    /// 背景工作的結果, 下一次 tick 顯示在訊息裡 (是不是錯誤, 文字)
    logs: Mutex<Vec<(bool, String)>>,
    /// 「AI 整理全部」的進度
    batch: Mutex<Batch>,
    mail: Option<crate::plugins::mail::Shared>,
    /// 郵件附件匯入的進度
    mail_import: Mutex<mail::MailImport>,
}

/// 「AI 整理全部」的進度
#[derive(Debug, Clone, Default, Serialize)]
pub struct Batch {
    pub running: bool,
    /// 按了停止, 做完手上這份就停
    pub stopping: bool,
    pub done: usize,
    pub failed: usize,
    /// 這次要整理的份數(還在讀文字的整理到時才算進來, 會變多)
    pub total: usize,
    /// 正在整理的文件標題
    pub current: String,
    /// 最後一個錯誤
    pub error: String,
    /// 暫時的錯誤(用量限制、模型太忙): 等到這個時間(unix 秒)再試同一份
    pub retry_at: i64,
    /// 結束的時間(unix 秒; 還沒結束是 0), 網頁用來顯示這次的結果
    pub ended: i64,
}

/// 「AI 整理全部」每份之間等一下(免費額度每分鐘有次數限制)
const BATCH_GAP: std::time::Duration = std::time::Duration::from_secs(2);
/// 「AI 整理全部」進行中的記號: 伺服器重啟(更新程式)後接著整理
const BATCH_FLAG: &str = crate::data_path!("docs-batch.run");
/// 暫時的錯誤: 第一次等幾秒再試(之後加倍)
const RETRY_FIRST: i64 = 30;
const RETRY_MAX: i64 = 600;
/// 一直是暫時的錯誤超過這麼久(秒)就放棄
const RETRY_GIVE_UP: i64 = 3 * 3600;

/// 等一下再試就會好的錯誤(用量限制、模型太忙、連不上)
fn transient(e: &str) -> bool {
    ["用量超過限制", "太忙", "沒有回應", "無法連到", "Gemini 錯誤 5", "逾時", "連不到"].iter().any(|k| e.contains(k))
}

/// 和網頁伺服器共用的狀態
#[derive(Clone, Default)]
pub struct Shared(Arc<Inner>);

/// `mail:<key>:<其他>` → (key, 其他); key 是 Message-ID(有 @)或帳號名稱
fn parse_mail_origin(origin: &str) -> Option<(&str, &str)> {
    origin.strip_prefix("mail:")?.split_once(':')
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn valid_date(s: &str) -> bool {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

/// 標籤: 去掉空白、`#`, 不重複
fn clean_tags(tags: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags {
        let t = t.trim().trim_start_matches('#').trim().to_string();
        if !t.is_empty() && t.chars().count() <= 30 && !out.contains(&t) {
            out.push(t);
        }
    }
    out.truncate(12);
    out
}

/// 檔名在資料夾裡已經有了: 加上 (2)、(3)…
fn unique_name(dir: &Path, name: &str) -> String {
    if !dir.join(name).exists() {
        return name.to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) => (s, format!(".{e}")),
        None => (name, String::new()),
    };
    (2..).map(|i| format!("{stem} ({i}){ext}")).find(|n| !dir.join(n).exists()).unwrap()
}

fn stem(file: &str) -> String {
    let name = file.rsplit('/').next().unwrap_or(file);
    name.rsplit_once('.').map_or(name, |(s, _)| s).to_string()
}

/// 每個詞都出現的話, 回傳第一個詞附近的一段文字
fn matches(d: &Doc, words: &[String]) -> Option<String> {
    let fold = crate::zhfold::fold;
    let meta = fold(&format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}",
        d.title,
        d.file,
        d.correspondent,
        d.category,
        d.tags.join(" "),
        d.summary,
        d.note
    ));
    let text = fold(&d.text);
    if !words.iter().all(|w| meta.contains(w.as_str()) || text.contains(w.as_str())) {
        return None;
    }
    // 摘錄: 第一個出現在全文裡的詞(fold 不改變字數, 位置可以對回原文)
    let snippet = words
        .iter()
        .find_map(|w| text.find(w.as_str()).map(|b| text[..b].chars().count()))
        .map(|at| {
            let chars: Vec<char> = d.text.chars().collect();
            let from = at.saturating_sub(SNIPPET / 3);
            let to = (from + SNIPPET).min(chars.len());
            let s: String = chars[from..to].iter().collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
            format!("{}{s}{}", if from > 0 { "…" } else { "" }, if to < chars.len() { "…" } else { "" })
        })
        .unwrap_or_default();
    Some(snippet)
}

impl Shared {
    pub fn new(ai: crate::plugins::ai::Shared, mail: crate::plugins::mail::Shared) -> Self {
        let s = Self(Arc::new(Inner {
            index_file: INDEX_FILE.into(),
            cache_dir: CACHE_DIR.into(),
            ai: Some(ai),
            mail: Some(mail),
            ..Inner::default()
        }));
        *s.0.dir.write().unwrap() = DEFAULT_DIR.into();
        s.0.version.store(1, Ordering::Relaxed);
        if let Some(d) = std::fs::read(INDEX_FILE).ok().and_then(|b| serde_json::from_slice::<Vec<Doc>>(&b).ok()) {
            // 上次沒讀完的重新排隊
            let pending: Vec<String> = d.iter().filter(|x| x.state == "pending").map(|x| x.id.clone()).collect();
            *s.0.docs.lock().unwrap() = d;
            s.0.queue.lock().unwrap().extend(pending);
        }
        let me = s.clone();
        std::thread::Builder::new().name("docs".into()).spawn(move || me.worker()).ok();
        s
    }

    pub fn dir(&self) -> PathBuf {
        self.0.dir.read().unwrap().clone()
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn ai_auto(&self) -> bool {
        self.0.ai_auto.load(Ordering::Relaxed)
    }

    /// AI 能不能用(這台有 key 或設定在別台)
    pub fn ai_ready(&self) -> bool {
        self.0.ai.as_ref().is_some_and(|a| a.configured() || a.remote().is_some())
    }

    /// 還沒 AI 整理過的文件(讀取失敗的不算)
    fn unorganized(&self) -> Vec<Doc> {
        self.0.docs.lock().unwrap().iter().filter(|d| d.ai_at.is_none() && d.state != "error").cloned().collect()
    }

    /// 還沒 AI 整理過的份數
    pub fn unorganized_count(&self) -> usize {
        self.unorganized().len()
    }

    pub fn batch(&self) -> Batch {
        self.0.batch.lock().unwrap().clone()
    }

    /// 開始「AI 整理全部」: 在背景一份一份整理還沒整理過的文件(還在讀文字的等讀完)
    pub fn start_batch(&self) -> Result<Batch, String> {
        if !self.ai_ready() {
            return Err("還沒有設定 AI(到 AI app 設定 API key)".into());
        }
        let total = self.unorganized_count();
        {
            let mut b = self.0.batch.lock().unwrap();
            if b.running {
                return Err("已經在整理了".into());
            }
            if total == 0 {
                return Err("所有文件都整理過了".into());
            }
            *b = Batch { running: true, total, ..Batch::default() };
        }
        if !self.0.index_file.as_os_str().is_empty() {
            let _ = std::fs::write(BATCH_FLAG, now().to_string());
        }
        self.bump();
        let me = self.clone();
        std::thread::Builder::new().name("docs-ai".into()).spawn(move || me.run_batch()).map_err(|e| e.to_string())?;
        Ok(self.batch())
    }

    /// 停止「AI 整理全部」(做完手上這份)
    pub fn stop_batch(&self) {
        let mut b = self.0.batch.lock().unwrap();
        if b.running {
            b.stopping = true;
        }
        drop(b);
        self.bump();
    }

    fn with_batch(&self, f: impl FnOnce(&mut Batch)) {
        f(&mut self.0.batch.lock().unwrap());
        self.bump();
    }

    fn run_batch(&self) {
        let mut tried: std::collections::HashSet<String> = std::collections::HashSet::new();
        // 連續暫時錯誤: 開始的時間、下次等幾秒
        let mut retry: Option<(i64, i64)> = None;
        let mut give_up = None;
        loop {
            if self.0.batch.lock().unwrap().stopping {
                break;
            }
            let left: Vec<Doc> = self.unorganized().into_iter().filter(|d| !tried.contains(&d.id)).collect();
            let busy = self.busy();
            let next = left.iter().find(|d| d.state != "pending" && !busy.contains(&d.id));
            let Some(d) = next else {
                if left.is_empty() {
                    break;
                }
                // 剩下的還在讀文字(或正在被自動整理): 等一下
                std::thread::sleep(std::time::Duration::from_secs(2));
                continue;
            };
            let id = d.id.clone();
            let title = d.title.clone();
            // 整理到這時才多出來的(剛放進來、讀完文字的)也算進總數
            self.with_batch(|b| {
                b.total = b.total.max(b.done + b.failed + left.len());
                b.current = title.clone();
            });
            match self.organize(&id) {
                Ok(_) => {
                    tried.insert(id);
                    retry = None;
                    self.with_batch(|b| {
                        b.done += 1;
                        b.retry_at = 0;
                    });
                }
                Err(e) if transient(&e) => {
                    // 同一份等一下再試, 不要算失敗(不然用量限制時剩下的會一下子全部失敗)
                    let (since, wait) = retry.unwrap_or((now(), RETRY_FIRST));
                    if now() - since > RETRY_GIVE_UP {
                        give_up = Some(format!("一直無法整理, 先停下來: {e}"));
                        break;
                    }
                    retry = Some((since, (wait * 2).min(RETRY_MAX)));
                    self.with_batch(|b| {
                        b.error = e.clone();
                        b.retry_at = now() + wait;
                    });
                    for _ in 0..wait {
                        if self.0.batch.lock().unwrap().stopping {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_secs(1));
                    }
                    self.with_batch(|b| b.retry_at = 0);
                    continue;
                }
                Err(e) => {
                    tried.insert(id);
                    let fatal = e.contains("API key") || e.contains("還沒有設定 AI");
                    self.with_batch(|b| {
                        b.failed += 1;
                        b.error = format!("{title}: {e}");
                    });
                    if fatal {
                        break;
                    }
                }
            }
            std::thread::sleep(BATCH_GAP);
        }
        if let Some(e) = give_up {
            self.with_batch(|b| b.error = e);
        }
        let _ = std::fs::remove_file(BATCH_FLAG);
        let b = self.batch();
        let mut msg = format!("docs: AI 整理全部結束, 整理好 {} 份", b.done);
        if b.failed > 0 || !b.error.is_empty() {
            msg.push_str(&format!(", 失敗 {} 份(最後的錯誤: {})", b.failed, b.error));
        }
        self.0.logs.lock().unwrap().push((b.failed > 0, msg));
        self.with_batch(|b| {
            b.running = false;
            b.stopping = false;
            b.retry_at = 0;
            b.ended = now();
            b.current.clear();
        });
    }

    pub fn busy(&self) -> Vec<String> {
        self.0.busy.lock().unwrap().clone()
    }

    fn save(&self, docs: &[Doc]) {
        let path = &self.0.index_file;
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(b) = serde_json::to_vec(docs) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }

    /// 改一份文件並存檔
    fn edit_doc<T>(&self, id: &str, f: impl FnOnce(&mut Doc) -> T) -> Result<T, String> {
        let mut docs = self.0.docs.lock().unwrap();
        let d = docs.iter_mut().find(|d| d.id == id).ok_or_else(|| format!("沒有文件 '{id}'"))?;
        let r = f(d);
        self.save(&docs);
        drop(docs);
        self.bump();
        Ok(r)
    }

    /// 用自動匯入的來源識別找文件
    /// 設定文件從哪裡來(網頁從郵件存進來的附件)
    pub fn set_origin(&self, id: &str, origin: &str) -> Result<Doc, String> {
        self.edit_doc(id, |d| {
            d.origin = origin.to_string();
            d.clone()
        })
    }

    /// 從郵件來的文件, 原本那封信: (帳號, 信件 id)。
    /// `origin` 是 `mail:<Message-ID>:<檔名>`(郵件匯入, 用 Message-ID 在每個帳號找)
    /// 或 `mail:<帳號>:<信件 id>:<檔名>`(沒有 Message-ID 的信、網頁的「歸檔」)
    pub fn mail_of(&self, id: &str) -> Result<(String, u64), String> {
        let d = self.get(id).ok_or("沒有這份文件")?;
        let (key, rest) = parse_mail_origin(&d.origin).ok_or("這份文件不是從郵件來的")?;
        let mail = self.0.mail.clone().ok_or("沒有郵件")?;
        let accounts: Vec<String> = mail.accounts().into_iter().map(|a| a.name).collect();
        if !key.contains('@') {
            let uid = rest.split(':').next().and_then(|x| x.parse().ok()).ok_or("找不到原本的信")?;
            return if accounts.iter().any(|a| a == key) {
                Ok((key.to_string(), uid))
            } else {
                Err(format!("沒有郵件帳號 '{key}'"))
            };
        }
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
        let q = format!("rfc822msgid:{key}");
        for a in accounts {
            if let Ok(crate::plugins::mail::imap::Out::Ids(ids)) =
                rt.block_on(mail.request(&a, crate::plugins::mail::imap::Job::Search { q: q.clone() }))
                && let Some(&uid) = ids.first()
            {
                return Ok((a, uid));
            }
        }
        Err("在信箱裡找不到原本的信(可能已經刪掉了)".into())
    }

    pub fn find_origin(&self, origin: &str) -> Option<Doc> {
        if origin.is_empty() {
            return None;
        }
        self.0.docs.lock().unwrap().iter().find(|d| d.origin == origin).cloned()
    }

    pub fn get(&self, id: &str) -> Option<Doc> {
        self.0.docs.lock().unwrap().iter().find(|d| d.id == id).cloned()
    }

    /// 文件的完整路徑
    pub fn path(&self, d: &Doc) -> PathBuf {
        self.dir().join(&d.file)
    }

    /// 所有文件(新的在前: 文件日期、加入時間); 有關鍵字時只留符合的, 附上摘錄
    pub fn list(&self, q: &str) -> Vec<DocView> {
        let words: Vec<String> = crate::zhfold::fold(q).split_whitespace().map(String::from).collect();
        let mut out: Vec<DocView> = self
            .0
            .docs
            .lock()
            .unwrap()
            .iter()
            .filter_map(|d| {
                if words.is_empty() {
                    Some(DocView::new(d.clone(), String::new()))
                } else {
                    matches(d, &words).map(|s| DocView::new(d.clone(), s))
                }
            })
            .collect();
        out.sort_by(|a, b| b.doc.date.cmp(&a.doc.date).then(b.doc.added.cmp(&a.doc.added)));
        out
    }

    /// 用過的類別與標籤(多的在前)
    pub fn facets(&self) -> (Counts, Counts) {
        let mut cats: HashMap<String, usize> = HashMap::new();
        let mut tags: HashMap<String, usize> = HashMap::new();
        for d in self.0.docs.lock().unwrap().iter() {
            if !d.category.is_empty() {
                *cats.entry(d.category.clone()).or_default() += 1;
            }
            for t in &d.tags {
                *tags.entry(t.clone()).or_default() += 1;
            }
        }
        let sorted = |m: HashMap<String, usize>| {
            let mut v: Counts = m.into_iter().collect();
            v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            v
        };
        (sorted(cats), sorted(tags))
    }

    /// 加入一個檔案(搬進 `<資料夾>/<年>/`); `remove`: 搬完刪掉來源(上傳的暫存檔)
    pub fn add(&self, src: &Path, name: &str, source: &str, remove: bool) -> Result<Doc, String> {
        let name = name.trim().rsplit(['/', '\\']).next().unwrap_or("").to_string();
        if name.is_empty() || name.len() > 200 || !is_safe_name(&name) {
            return Err(format!("檔名不合法: '{name}'"));
        }
        let kind = extract::kind_of(&name).ok_or("不支援的檔案(可以放 PDF、圖片、Office 文件、文字檔)")?;
        let year = chrono::Local::now().format("%Y").to_string();
        let dir = self.dir().join(&year);
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾 {}: {e}", dir.display()))?;
        let name = unique_name(&dir, &name);
        let dst = dir.join(&name);
        if remove {
            if std::fs::rename(src, &dst).is_err() {
                std::fs::copy(src, &dst).map_err(|e| format!("無法存檔: {e}"))?;
                let _ = std::fs::remove_file(src);
            }
        } else {
            std::fs::copy(src, &dst).map_err(|e| format!("無法存檔: {e}"))?;
        }
        let size = std::fs::metadata(&dst).map(|m| m.len()).unwrap_or(0);
        Ok(self.insert(format!("{year}/{name}"), kind, size, source))
    }

    /// 存一個檔案的內容(郵件附件等自動匯入用)。`date`: 文件日期(放在那年的資料夾);
    /// `origin` 一樣的已經存過時回傳 None
    pub fn add_bytes(
        &self,
        name: &str,
        data: &[u8],
        source: &str,
        date: &str,
        origin: &str,
    ) -> Result<Option<Doc>, String> {
        if !origin.is_empty() && self.0.docs.lock().unwrap().iter().any(|d| d.origin == origin) {
            return Ok(None);
        }
        let name = name.trim().rsplit(['/', '\\']).next().unwrap_or("").to_string();
        if name.is_empty() || name.len() > 200 || !is_safe_name(&name) {
            return Err(format!("檔名不合法: '{name}'"));
        }
        let kind = extract::kind_of(&name).ok_or("不支援的檔案")?;
        let year = if valid_date(date) { date[..4].to_string() } else { chrono::Local::now().format("%Y").to_string() };
        let dir = self.dir().join(&year);
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾 {}: {e}", dir.display()))?;
        let name = unique_name(&dir, &name);
        std::fs::write(dir.join(&name), data).map_err(|e| format!("無法存檔: {e}"))?;
        let mut d = self.insert(format!("{year}/{name}"), kind, data.len() as u64, source);
        if valid_date(date) || !origin.is_empty() {
            d = self.edit_doc(&d.id, |x| {
                if valid_date(date) {
                    x.date = date.to_string();
                }
                x.origin = origin.to_string();
                x.clone()
            })?;
        }
        Ok(Some(d))
    }

    fn insert(&self, file: String, kind: Kind, size: u64, source: &str) -> Doc {
        let d = Doc {
            id: crate::util::random_hex(6),
            title: stem(&file),
            file,
            kind: kind.name().into(),
            size,
            added: now(),
            date: today(),
            state: "pending".into(),
            source: source.into(),
            ..Doc::default()
        };
        let mut docs = self.0.docs.lock().unwrap();
        docs.push(d.clone());
        self.save(&docs);
        drop(docs);
        self.bump();
        self.enqueue(&d.id);
        d
    }

    fn enqueue(&self, id: &str) {
        let mut q = self.0.queue.lock().unwrap();
        if !q.iter().any(|x| x == id) {
            q.push_back(id.to_string());
        }
        self.0.wake.notify_one();
    }

    /// 找資料夾裡還沒有索引的檔案(自己放進去的)加進來, 檔案不見了的移除。回傳 (新增, 移除)
    pub fn scan(&self) -> (usize, usize) {
        self.0.scanned.store(now() as u64, Ordering::Relaxed);
        let root = self.dir();
        if !root.is_dir() {
            return (0, 0);
        }
        let mut found: Vec<(String, u64)> = Vec::new();
        walk(&root, "", 0, &mut found);
        let known: std::collections::HashSet<String> =
            self.0.docs.lock().unwrap().iter().map(|d| d.file.clone()).collect();
        let mut added = 0;
        for (file, size) in &found {
            if !known.contains(file)
                && let Some(kind) = extract::kind_of(file)
            {
                self.insert(file.clone(), kind, *size, "資料夾");
                added += 1;
            }
        }
        let have: std::collections::HashSet<&String> = found.iter().map(|(f, _)| f).collect();
        let mut docs = self.0.docs.lock().unwrap();
        let before = docs.len();
        docs.retain(|d| have.contains(&d.file));
        let removed = before - docs.len();
        if removed > 0 {
            self.save(&docs);
            drop(docs);
            self.bump();
        }
        (added, removed)
    }

    /// 開 App 時順便掃描(最多一分鐘一次)
    pub fn scan_if_stale(&self) {
        if now() as u64 >= self.0.scanned.load(Ordering::Relaxed) + 60 {
            self.scan();
        }
    }

    pub fn update(&self, id: &str, e: Edit) -> Result<Doc, String> {
        if let Some(date) = e.date.as_deref()
            && !date.is_empty()
            && !valid_date(date)
        {
            return Err(format!("日期格式要是 YYYY-MM-DD: '{date}'"));
        }
        if e.title.as_deref().is_some_and(|t| t.trim().is_empty()) {
            return Err("標題不能是空的".into());
        }
        self.edit_doc(id, |d| {
            let t = |s: String| s.trim().to_string();
            if let Some(v) = e.title {
                d.title = t(v);
            }
            if let Some(v) = e.date {
                d.date = t(v);
            }
            if let Some(v) = e.correspondent {
                d.correspondent = t(v);
            }
            if let Some(v) = e.category {
                d.category = t(v);
            }
            if let Some(v) = e.tags {
                d.tags = clean_tags(v);
            }
            if let Some(v) = e.summary {
                d.summary = t(v);
            }
            if let Some(v) = e.note {
                d.note = v.trim_end().to_string();
            }
            d.clone()
        })
    }

    /// 刪除文件(檔案和索引)
    pub fn delete(&self, id: &str) -> Result<Doc, String> {
        let d = self.get(id).ok_or_else(|| format!("沒有文件 '{id}'"))?;
        let path = self.path(&d);
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| format!("無法刪除 {}: {e}", d.file))?;
        }
        let mut docs = self.0.docs.lock().unwrap();
        docs.retain(|x| x.id != id);
        self.save(&docs);
        drop(docs);
        self.clear_cache(id);
        self.bump();
        Ok(d)
    }

    fn clear_cache(&self, id: &str) {
        if let Ok(rd) = std::fs::read_dir(&self.0.cache_dir) {
            for e in rd.flatten() {
                if e.file_name().to_string_lossy().starts_with(&format!("{id}-")) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }

    /// 重新讀文字(例如裝好 Tesseract 之後)
    pub fn reprocess(&self, id: &str) -> Result<(), String> {
        self.edit_doc(id, |d| {
            d.state = "pending".into();
            d.error.clear();
        })?;
        self.enqueue(id);
        Ok(())
    }

    /// 頁面圖片(JPEG), 已經有就用快取。會花時間, 要在 blocking thread 呼叫
    pub fn page(&self, id: &str, page: u32, width: u32) -> Result<PathBuf, String> {
        let d = self.get(id).ok_or_else(|| format!("沒有文件 '{id}'"))?;
        let kind = extract::kind_of(&d.file).ok_or("不支援的檔案")?;
        let max = if kind == Kind::Image { 1 } else { d.pages.max(1) };
        if page == 0 || page > max {
            return Err(format!("沒有第 {page} 頁"));
        }
        let width = width.clamp(120, 2000);
        let out = self.0.cache_dir.join(format!("{id}-{page}-{width}.jpg"));
        if !out.is_file() {
            extract::render_page(&self.path(&d), kind, page, width, &out)?;
        }
        Ok(out)
    }

    fn set_busy(&self, id: &str, on: bool) {
        let mut b = self.0.busy.lock().unwrap();
        b.retain(|x| x != id);
        if on {
            b.push(id.to_string());
        }
        drop(b);
        self.bump();
    }

    /// 背景: 一份一份讀文字, 讀完(有開自動)送 AI 整理
    fn worker(&self) {
        self.scan();
        // 上次「AI 整理全部」做到一半伺服器就重啟了: 接著整理
        if !self.0.index_file.as_os_str().is_empty() && std::path::Path::new(BATCH_FLAG).exists() {
            let me = self.clone();
            std::thread::spawn(move || {
                // 等 AI 準備好(API key、cluster 的 AI 節點)
                std::thread::sleep(std::time::Duration::from_secs(20));
                match me.start_batch() {
                    Ok(b) => {
                        me.0.logs.lock().unwrap().push((false, format!("docs: 接著 AI 整理全部(剩 {} 份)", b.total)));
                    }
                    Err(e) => {
                        let _ = std::fs::remove_file(BATCH_FLAG);
                        me.0.logs.lock().unwrap().push((true, format!("docs: 無法接著 AI 整理全部: {e}")));
                    }
                }
            });
        }
        loop {
            let id = {
                let mut q = self.0.queue.lock().unwrap();
                loop {
                    if let Some(id) = q.pop_front() {
                        break id;
                    }
                    q = self.0.wake.wait(q).unwrap();
                }
            };
            self.process(&id);
            let ok = self.get(&id).is_some_and(|d| d.state != "error" && d.ai_at.is_none());
            if ok && self.ai_auto() && self.ai_ready() {
                let _ = self.organize(&id);
            }
        }
    }

    fn process(&self, id: &str) {
        let Some(d) = self.get(id) else { return };
        let Some(kind) = extract::kind_of(&d.file) else { return };
        self.set_busy(id, true);
        let _ = std::fs::create_dir_all(&self.0.cache_dir);
        let path = self.path(&d);
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(d.size);
        let r = extract::extract(&path, kind, &self.0.cache_dir);
        let _ = self.edit_doc(id, |d| {
            d.size = size;
            match r {
                Ok(x) => {
                    d.pages = if kind == Kind::Image { 1 } else { x.pages };
                    // AI 看圖片讀出來的文字, 沒有 OCR 時不要蓋掉
                    if !(x.need_ocr && x.text.trim().is_empty() && !d.text.is_empty()) {
                        d.text = x.text;
                        d.ocr = x.ocr;
                    }
                    d.state = if x.need_ocr && d.text.trim().is_empty() { "need_ocr" } else { "ready" }.into();
                    d.error.clear();
                }
                Err(e) => {
                    d.state = "error".into();
                    d.error = e;
                }
            }
        });
        self.set_busy(id, false);
    }

    /// AI 整理: 取標題、日期、來源、類別、標籤、摘要。會花幾秒, 不要在 async 裡直接呼叫
    pub fn organize(&self, id: &str) -> Result<Doc, String> {
        let ai = self.0.ai.clone().ok_or("沒有 AI")?;
        if !self.ai_ready() {
            return Err("還沒有設定 AI(到 AI app 設定 API key)".into());
        }
        let d = self.get(id).ok_or_else(|| format!("沒有文件 '{id}'"))?;
        if d.state == "pending" {
            return Err("還在讀文件的文字, 等一下再整理".into());
        }
        self.set_busy(id, true);
        let r = self.ask_ai(&ai, &d);
        self.set_busy(id, false);
        let v = r?;
        let s = |k: &str| v[k].as_str().unwrap_or("").trim().to_string();
        self.edit_doc(id, |d| {
            let title = s("title");
            if !title.is_empty() {
                d.title = title;
            }
            let date = s("date");
            if valid_date(&date) {
                d.date = date;
            }
            d.correspondent = s("correspondent");
            let cat = s("category");
            if !cat.is_empty() {
                d.category = cat;
            }
            let tags: Vec<String> = v["tags"]
                .as_array()
                .map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect())
                .unwrap_or_default();
            if !tags.is_empty() {
                d.tags = clean_tags(tags);
            }
            d.summary = s("summary");
            // 沒有文字時 AI 看圖片讀出來的
            let text = s("text");
            if d.text.trim().is_empty() && !text.is_empty() {
                d.text = text;
                d.ocr = true;
                if d.state == "need_ocr" {
                    d.state = "ready".into();
                }
            }
            d.ai_at = Some(now());
            d.clone()
        })
    }

    fn ask_ai(&self, ai: &crate::plugins::ai::Shared, d: &Doc) -> Result<Value, String> {
        let (cats, tags) = self.facets();
        let names = |v: Counts| v.into_iter().take(40).map(|x| x.0).collect::<Vec<_>>().join("、");
        let has_text = !d.text.trim().is_empty();
        let mut parts = Vec::new();
        if !has_text {
            let kind = extract::kind_of(&d.file).ok_or("不支援的檔案")?;
            if kind == Kind::Text {
                return Err("文件是空的".into());
            }
            let n = if kind == Kind::Image { 1 } else { d.pages.clamp(1, AI_MAX_PAGES) };
            for p in 1..=n {
                let img = self.page(&d.id, p, 1400)?;
                let data = std::fs::read(&img).map_err(|e| e.to_string())?;
                parts.push(
                    json!({ "inlineData": { "mimeType": "image/jpeg", "data": crate::plugins::ai::b64(&data) } }),
                );
            }
        }
        let text: String = d.text.chars().take(AI_MAX_CHARS).collect();
        parts.push(json!({ "text": prompt(&d.file, &text, &names(cats), &names(tags), &today()) }));
        ai.ask_json_routed(parts)
    }
}

fn prompt(file: &str, text: &str, cats: &str, tags: &str, today: &str) -> String {
    let source = if text.is_empty() {
        "文件內容在上面的圖片裡(掃描檔)。另外把圖片上的文字完整抄寫在 text 欄位(保留換行)。".to_string()
    } else {
        format!("文件內容(讀出來的文字, 可能有 OCR 錯字):\n<<<\n{text}\n>>>\ntext 欄位給空字串。")
    };
    format!(
        "你是家庭文件歸檔助理, 幫忙整理一份文件。今天是 {today}。檔名: {file}\n{source}\n\n\
         回傳 JSON 物件, 欄位:\n\
         - title: 簡短清楚的標題, 繁體中文, 20 字以內, 看得出是什麼文件(例如「台電電費帳單 2026 年 11 月」「吉林路裝修報價單」)\n\
         - date: 文件本身的日期 YYYY-MM-DD(開立、帳單、簽約日期; 找不到給空字串)\n\
         - correspondent: 開立或寄出這份文件的公司、機關或人(簡短名稱; 找不到給空字串)\n\
         - category: 一個類別。現有類別: [{cats}]。適合的話用現有的, 都不適合再新增一個簡短的(例如 帳單、收據、合約、保險、醫療、稅務、薪資、報價、證件、說明書、信件、其他)\n\
         - tags: 1~5 個標籤(陣列)。現有標籤: [{tags}], 適合的話優先用現有的\n\
         - summary: 2~3 句繁體中文重點: 金額、期限、要做的事\n\
         - text: 見上面說明"
    )
}

/// 列出資料夾裡的檔案(相對路徑, 大小); 跳過 `.` 開頭的, 最多三層
fn walk(dir: &Path, rel: &str, depth: usize, out: &mut Vec<(String, u64)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let Ok(m) = e.metadata() else { continue };
        if m.is_dir() {
            if depth < 2 {
                walk(&e.path(), &r, depth + 1, out);
            }
        } else if m.is_file() {
            out.push((r, m.len()));
        }
    }
}

fn state_name(d: &Doc) -> &'static str {
    match d.state.as_str() {
        "pending" => "讀取中",
        "need_ocr" => "需要 OCR",
        "error" => "錯誤",
        _ => "",
    }
}

pub struct DocsPlugin {
    shared: Shared,
}

impl DocsPlugin {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    fn ids(&self) -> Vec<(String, String)> {
        self.shared.list("").into_iter().map(|d| (d.doc.id, d.doc.title)).collect()
    }

    /// 在背景執行(AI 整理會花幾秒), 結果用訊息回報
    fn background(&self, f: impl FnOnce(&Shared) -> Result<String, String> + Send + 'static) {
        let s = self.shared.clone();
        std::thread::spawn(move || {
            let msg = match f(&s) {
                Ok(m) => (false, m),
                Err(e) => (true, format!("docs: {e}")),
            };
            s.0.logs.lock().unwrap().push(msg);
        });
    }
}

impl Plugin for DocsPlugin {
    fn name(&self) -> &str {
        "docs"
    }

    fn description(&self) -> &str {
        "文件歸檔: 帳單、合約、收據… OCR 讀文字、全文搜尋、AI 整理標題與標籤"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list [keyword]", "列出文件(關鍵字會找全文)"),
            ("show <id>", "文件的資料與讀出來的文字"),
            ("import <path>", "把檔案複製進來(PDF、圖片、Office、文字檔)"),
            ("organize <id>", "AI 整理: 標題、日期、來源、類別、標籤、摘要"),
            ("organize-all", "在背景 AI 整理所有還沒整理過的文件"),
            ("organize-stop", "停止 AI 整理全部"),
            ("reprocess <id>", "重新讀文字(例如裝好 Tesseract 之後)"),
            ("delete <id>", "刪除文件(檔案也會刪除)"),
            ("scan", "找資料夾裡新放進來的檔案"),
            ("mail-import [query]", "把郵件附件存進來(Gmail 語法, 預設 has:attachment; 在背景, 不會重複存)"),
            ("mail-stop", "停止郵件附件匯入"),
            ("status", "資料夾、文件數、OCR 與 AI 狀態"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["show" | "organize" | "reprocess" | "delete"] => self.ids(),
            _ => complete_from_help(&self.help(), args),
        }
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("dir", "存放文件的資料夾", DEFAULT_DIR.into()),
            ("ai_auto", "新文件讀完文字後自動送 AI 整理 (false 時要在文件上按「AI 整理」)", "false".into()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" => {
                if value.trim().is_empty() {
                    return Err("請輸入資料夾".into());
                }
                *self.shared.0.dir.write().unwrap() = PathBuf::from(value.trim());
                self.shared.bump();
            }
            "ai_auto" => {
                self.shared.0.ai_auto.store(crate::plugin::parse_bool(value)?, Ordering::Relaxed);
                self.shared.bump();
            }
            _ => return Err(format!("不支援的設定 '{key}'")),
        }
        Ok(())
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["list", rest @ ..] => {
                let docs = self.shared.list(&rest.join(" "));
                for v in &docs {
                    let d = &v.doc;
                    let mut line = format!("  {}  {}  {}", d.id, d.date, d.title);
                    if !d.category.is_empty() {
                        line.push_str(&format!("  [{}]", d.category));
                    }
                    let st = state_name(d);
                    if !st.is_empty() {
                        line.push_str(&format!("  ({st})"));
                    }
                    ctx.info(line);
                    if !v.snippet.is_empty() {
                        ctx.info(format!("      {}", v.snippet));
                    }
                }
                ctx.info(format!("  共 {} 份", docs.len()));
            }
            ["show", id] => match self.shared.get(id) {
                Some(d) => {
                    ctx.info(format!("{}  ({})", d.title, d.file));
                    ctx.info(format!("  日期: {}  來源: {}  類別: {}", d.date, d.correspondent, d.category));
                    if !d.tags.is_empty() {
                        ctx.info(format!("  標籤: {}", d.tags.join(", ")));
                    }
                    if !d.summary.is_empty() {
                        ctx.info(format!("  摘要: {}", d.summary));
                    }
                    let st = state_name(&d);
                    if !st.is_empty() {
                        ctx.info(format!("  狀態: {st} {}", d.error));
                    }
                    for l in d.text.lines().filter(|l| !l.trim().is_empty()).take(30) {
                        ctx.info(format!("  │ {l}"));
                    }
                }
                None => ctx.error(format!("沒有文件 '{id}'")),
            },
            ["import", path @ ..] if !path.is_empty() => {
                let p = PathBuf::from(path.join(" "));
                let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if !p.is_file() {
                    ctx.error(format!("找不到檔案 {}", p.display()));
                } else {
                    match self.shared.add(&p, &name, "匯入", false) {
                        Ok(d) => ctx.info(format!("已加入 {} ({}), 正在讀文字", d.title, d.id)),
                        Err(e) => ctx.error(e),
                    }
                }
            }
            ["organize", id] => {
                let id = id.to_string();
                ctx.info("AI 整理中…");
                self.background(move |s| {
                    let d = s.organize(&id)?;
                    Ok(format!("AI 整理好了: {}  [{}] {}", d.title, d.category, d.tags.join(", ")))
                });
            }
            ["organize-all"] => match self.shared.start_batch() {
                Ok(b) => ctx.info(format!("開始 AI 整理全部: {} 份(在背景, 'docs status' 看進度)", b.total)),
                Err(e) => ctx.error(e),
            },
            ["organize-stop"] => {
                self.shared.stop_batch();
                ctx.info("整理完手上這份就停止");
            }
            ["reprocess", id] => match self.shared.reprocess(id) {
                Ok(()) => ctx.info("重新讀文字中"),
                Err(e) => ctx.error(e),
            },
            ["delete", id] => match self.shared.delete(id) {
                Ok(d) => ctx.info(format!("已刪除 {}", d.file)),
                Err(e) => ctx.error(e),
            },
            ["mail-import", q @ ..] => {
                let q = if q.is_empty() { "has:attachment".to_string() } else { q.join(" ") };
                match self.shared.start_mail_import(&[], &q) {
                    Ok(_) => ctx.info(format!("開始從郵件匯入附件: {q}(在背景, 'docs status' 看進度)")),
                    Err(e) => ctx.error(e),
                }
            }
            ["mail-stop"] => {
                self.shared.stop_mail_import();
                ctx.info("讀完手上這幾封就停止");
            }
            ["scan"] => {
                let (a, r) = self.shared.scan();
                ctx.info(format!("新增 {a} 份, 移除 {r} 份(檔案已不在)"));
            }
            ["status"] => {
                let docs = self.shared.list("");
                let size: u64 = docs.iter().map(|d| d.doc.size).sum();
                let pending = docs.iter().filter(|d| d.doc.state == "pending").count();
                ctx.info(format!("資料夾: {}", self.shared.dir().display()));
                ctx.info(format!("文件:   {} 份, {}", docs.len(), fmt_size(size)));
                if pending > 0 {
                    ctx.info(format!("讀取中: {pending} 份"));
                }
                match extract::ocr_langs() {
                    Some(l) => ctx.info(format!("OCR:    Tesseract ({l})")),
                    None => ctx.info(format!("OCR:    沒有安裝 — {OCR_HINT}")),
                }
                let ai = if !self.shared.ai_ready() {
                    "沒有設定"
                } else if self.shared.ai_auto() {
                    "自動整理新文件"
                } else {
                    "手動(按「AI 整理」)"
                };
                ctx.info(format!("AI:     {ai}"));
                let m = self.shared.mail_import();
                if m.running {
                    ctx.info(format!("郵件匯入: {}/{} 封, 存了 {} 份 ({})", m.done, m.total, m.saved, m.query));
                }
                let b = self.shared.batch();
                if b.running {
                    ctx.info(format!(
                        "整理全部: {}/{} (失敗 {}) 正在整理 {}",
                        b.done + b.failed,
                        b.total,
                        b.failed,
                        b.current
                    ));
                } else {
                    ctx.info(format!("還沒整理: {} 份", self.shared.unorganized_count()));
                }
            }
            _ => ctx.error("用法: 輸入 'help docs' 查看"),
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
        Some(WebMeta::new("文件歸檔", "archive", "teal"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("docs")
    }

    fn web_card(&self) -> Option<Card> {
        let docs = self.shared.list("");
        let pending = docs.iter().filter(|d| d.doc.state == "pending").count();
        let mut summary = format!("{} 份文件", docs.len());
        if pending > 0 {
            summary.push_str(&format!(" · 讀取中 {pending}"));
        }
        let mut card = Card::new().summary(summary).table([
            ("文件", format!("{} 份", docs.len())),
            ("大小", fmt_size(docs.iter().map(|d| d.doc.size).sum())),
            ("OCR", if extract::ocr_langs().is_some() { "Tesseract".into() } else { "沒有安裝".to_string() }),
        ]);
        if pending > 0 {
            card = card.status(Status::Good);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> (Shared, PathBuf) {
        let dir = std::env::temp_dir().join(format!("cng6-docs-{}-{}", std::process::id(), crate::util::random_hex(3)));
        std::fs::create_dir_all(&dir).unwrap();
        // Shared::default(): 不存索引、沒有背景執行緒、沒有 AI
        let s = Shared::default();
        *s.0.dir.write().unwrap() = dir.join("lib");
        (s, dir)
    }

    #[test]
    fn add_search_edit_delete() {
        let (s, dir) = temp();
        let src = dir.join("電費.txt");
        std::fs::write(&src, "台灣電力公司 繳費通知\n本期應繳金額 1,234 元").unwrap();
        let d = s.add(&src, "電費.txt", "test", false).unwrap();
        assert!(src.exists());
        assert!(d.file.ends_with("/電費.txt") && d.state == "pending" && d.title == "電費");
        // 同名: 加 (2)
        let d2 = s.add(&src, "電費.txt", "test", true).unwrap();
        assert!(d2.file.ends_with("/電費 (2).txt") && !src.exists());
        // 不支援的檔案、不安全的檔名
        assert!(s.add(&dir, "a.mp3", "", false).is_err());
        assert!(s.add(&dir, "..", "", false).is_err());

        s.process(&d.id);
        let got = s.get(&d.id).unwrap();
        assert_eq!(got.state, "ready");
        assert!(got.text.contains("應繳金額"));

        // 全文搜尋(繁簡、大小寫不分), 附摘錄
        let r = s.list("电力 1,234");
        assert_eq!(r.len(), 1);
        assert!(r[0].snippet.contains("電力") && r[0].doc.text.is_empty());
        assert!(s.list("瓦斯").is_empty());

        let e = Edit {
            title: Some(" 台電電費 ".into()),
            date: Some("2026-11-30".into()),
            tags: Some(vec!["#帳單".into(), "帳單".into(), " 電費".into()]),
            ..Edit::default()
        };
        let u = s.update(&d.id, e).unwrap();
        assert_eq!((u.title.as_str(), u.date.as_str()), ("台電電費", "2026-11-30"));
        assert_eq!(u.tags, ["帳單", "電費"]);
        assert!(s.update(&d.id, Edit { date: Some("11/30".into()), ..Edit::default() }).is_err());
        assert_eq!(s.list("帳單").len(), 1);
        let (_, tags) = s.facets();
        assert_eq!(tags[0], ("帳單".to_string(), 1));

        s.delete(&d.id).unwrap();
        assert!(s.get(&d.id).is_none() && !s.dir().join(&d.file).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn scan_finds_new_and_drops_missing() {
        let (s, dir) = temp();
        let lib = s.dir();
        std::fs::create_dir_all(lib.join("2025")).unwrap();
        std::fs::write(lib.join("2025/合約.pdf"), b"x").unwrap();
        std::fs::write(lib.join("music.mp3"), b"x").unwrap();
        std::fs::write(lib.join(".hidden.pdf"), b"x").unwrap();
        assert_eq!(s.scan(), (1, 0));
        assert_eq!(s.scan(), (0, 0));
        std::fs::remove_file(lib.join("2025/合約.pdf")).unwrap();
        assert_eq!(s.scan(), (0, 1));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parses_mail_origin() {
        assert_eq!(parse_mail_origin("mail:abc@x.com:bill.pdf"), Some(("abc@x.com", "bill.pdf")));
        assert_eq!(parse_mail_origin("mail:gmail:1234:a:b.pdf"), Some(("gmail", "1234:a:b.pdf")));
        assert_eq!(parse_mail_origin("upload"), None);
    }

    #[test]
    fn transient_errors_retry() {
        assert!(transient("用量超過限制(請稍後再試): Resource has been exhausted"));
        assert!(transient("Gemini 這個模型目前太忙, 請稍後再試"));
        assert!(transient("Gemini 錯誤 500: internal"));
        assert!(!transient("API key 無效: x"));
        assert!(!transient("AI 回的不是 JSON"));
    }

    #[test]
    fn batch_needs_ai_and_counts_unorganized() {
        let (s, dir) = temp();
        let src = dir.join("a.txt");
        std::fs::write(&src, "x").unwrap();
        let d = s.add(&src, "a.txt", "", false).unwrap();
        s.add(&src, "b.txt", "", false).unwrap();
        assert_eq!(s.unorganized_count(), 2);
        s.edit_doc(&d.id, |d| d.ai_at = Some(1)).unwrap();
        assert_eq!(s.unorganized_count(), 1);
        // 沒有 AI: 不能開始
        assert!(s.start_batch().is_err());
        assert!(!s.batch().running);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unique_names() {
        let dir = std::env::temp_dir().join(format!("cng6-docs-u-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unique_name(&dir, "a.pdf"), "a.pdf");
        std::fs::write(dir.join("a.pdf"), b"").unwrap();
        std::fs::write(dir.join("a (2).pdf"), b"").unwrap();
        assert_eq!(unique_name(&dir, "a.pdf"), "a (3).pdf");
        std::fs::write(dir.join("README"), b"").unwrap();
        assert_eq!(unique_name(&dir, "README"), "README (2)");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
