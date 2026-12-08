//! Notes plugin: 筆記, 編輯 `notebook/` 資料夾裡的文字檔(.md、.txt)。
//!
//! - 網頁上列出、搜尋(繁簡不分)、編輯(自動儲存)、Markdown 預覽
//! - 檔案就是一般的文字檔, 用別的編輯器或檔案管理員改也可以
//! - 儲存時比對修改時間: 別的地方改過就不覆蓋, 回報衝突
//! - 刪除是移到資料夾裡的 `.trash/`, 不會直接刪掉
//! - 圖片: 貼上或插入的圖片存到 `附件/`, 筆記裡寫成 `![](附件/…)`(相對於筆記的位置)
//! - 連結: `[[筆記名稱]]` 或 `[[筆記名稱|顯示文字]]`; 改名時一起更新其他筆記裡的連結
//! - 釘選: 釘選的筆記排在最前面, 記在資料夾裡的 `.pinned.json`
//! - 白板(`.board`): 手繪筆記, 內容是筆畫的 JSON(一行一筆), 網頁上用手指、觸控筆或滑鼠畫;
//!   搜尋只比對名稱, 不參與 [[連結]]
//! - 共用: 「共用/」底下的筆記其實放在共用資料夾(`library/shared/`), 會在 cluster 的機器之間同步
//!   (見 [`crate::plugins::shared_dir`]); 共用筆記貼上的圖片存到 `共用/附件/`

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::Serialize;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::shared_dir::{self, SharedDir};
use crate::webui::{Card, WebMeta};

const DEFAULT_DIR: &str = crate::library_path!("notebook");
const TRASH: &str = ".trash";
const PIN_FILE: &str = ".pinned.json";
/// 貼上的圖片放在這裡(筆記資料夾下)
pub const ATTACH_DIR: &str = "附件";
pub const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp"];
/// 一張圖片最大多少(位元組)
pub const MAX_IMAGE: usize = 20 * 1024 * 1024;
const EXTS: &[&str] = &["md", "markdown", "txt", "board"];
/// 白板(手繪筆記)的副檔名
pub const BOARD_EXT: &str = "board";
/// 共用資料夾在筆記裡的名稱
pub const SHARED: &str = "共用";
/// 一個筆記最大多少(位元組)
pub const MAX_SIZE: usize = 2 * 1024 * 1024;
/// 一個白板最大多少(筆畫比較佔空間)
pub const MAX_BOARD: usize = 8 * 1024 * 1024;
/// 最多列出幾個檔案、往下找幾層資料夾
const MAX_FILES: usize = 5000;
const MAX_DEPTH: usize = 4;

#[derive(Debug, Clone, Serialize)]
pub struct NoteInfo {
    /// 相對於筆記資料夾的路徑(用 / 分隔), 當作識別
    pub path: String,
    /// 檔名(不含副檔名)
    pub title: String,
    pub size: u64,
    /// 修改時間(unix 毫秒), 儲存時用來判斷有沒有被別人改過
    pub modified: i64,
    /// 開頭的一段文字
    pub preview: String,
    /// 釘選(排在最前面)
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub info: NoteInfo,
    /// 符合的那一段(前後一些文字)
    pub snippet: String,
}

#[derive(Clone)]
pub struct Shared {
    dir: Arc<RwLock<PathBuf>>,
    shared: SharedDir,
}

impl Default for Shared {
    fn default() -> Self {
        Self::new()
    }
}

fn mtime_ms(p: &Path) -> i64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

/// 是不是白板
pub fn is_board(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, e)| e.eq_ignore_ascii_case(BOARD_EXT))
}

/// 這個筆記最大多少
fn max_size(path: &str) -> usize {
    if is_board(path) { MAX_BOARD } else { MAX_SIZE }
}

fn is_note(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(s, e)| !s.is_empty() && EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// 「共用/…」: 共用資料夾裡的路徑
fn shared_rest(path: &str) -> Option<&str> {
    path.strip_prefix(SHARED).and_then(|r| r.strip_prefix('/')).filter(|r| !r.is_empty())
}

fn title_of(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').map_or(name, |(s, _)| s).to_string()
}

/// 檢查相對路徑: 不能有 ..、絕對路徑、隱藏檔, 副檔名要是 .md/.txt
fn check(path: &str) -> Result<PathBuf, String> {
    let bad = || format!("不能用這個檔名: {path}");
    if path.is_empty() || path.len() > 400 || path.chars().any(char::is_control) || path.contains('\\') {
        return Err(bad());
    }
    let mut out = PathBuf::new();
    for c in Path::new(path).components() {
        match c {
            Component::Normal(s) => {
                let s = s.to_str().ok_or_else(bad)?;
                if s.starts_with('.') || s.trim().is_empty() {
                    return Err(bad());
                }
                out.push(s);
            }
            _ => return Err(bad()),
        }
    }
    if !is_note(path) {
        return Err("筆記只能是 .md、.txt 或白板".into());
    }
    Ok(out)
}

/// 圖片語法 `![說明](路徑)` 換成「[圖片]」(清單的摘要用)
fn strip_images(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("![") {
        let after = &rest[i + 2..];
        let end = after
            .find("](")
            .filter(|&j| !after[..j].contains('\n'))
            .and_then(|j| after[j + 2..].find(')').filter(|&k| !after[j + 2..j + 2 + k].contains('\n')).map(|k| j + 2 + k + 1));
        match end {
            Some(e) => {
                out.push_str(&rest[..i]);
                out.push_str("[圖片]");
                rest = &after[e..];
            }
            None => {
                out.push_str(&rest[..i + 2]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn preview_of(text: &str) -> String {
    let t: String = strip_images(text)
        .lines()
        .map(|l| l.trim().trim_start_matches('#').trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    t.chars().take(120).collect()
}

/// 連到這個筆記可以用的名稱: 檔名(不含副檔名), 與含資料夾的路徑
fn link_names(path: &str) -> Vec<String> {
    let stem = path.rsplit_once('.').map_or(path, |(s, _)| s).to_string();
    let title = title_of(path);
    if stem == title { vec![title] } else { vec![title, stem] }
}

/// 內容裡所有 `[[名稱]]` / `[[名稱|顯示]]` / `[[名稱#標題]]` 的名稱
fn wiki_links(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find("[[") {
        rest = &rest[i + 2..];
        let Some(j) = rest.find("]]") else { break };
        let inner = &rest[..j];
        if !inner.contains('\n') {
            let name = inner.split(['|', '#']).next().unwrap_or("").trim();
            if !name.is_empty() {
                out.push(name);
            }
        }
        rest = &rest[j + 2..];
    }
    out
}

/// 把連到 olds 的 `[[…]]` 改成新名稱(保留 |顯示文字 與 #標題); 用路徑連的改成新路徑
fn replace_links(text: &str, olds: &[String], new: &str, new_path: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("[[") {
        out.push_str(&rest[..i + 2]);
        rest = &rest[i + 2..];
        let Some(j) = rest.find("]]") else { break };
        let inner = &rest[..j];
        let cut = inner.find(['|', '#']).unwrap_or(inner.len());
        let name = inner[..cut].trim();
        match olds.iter().position(|o| o.eq_ignore_ascii_case(name)) {
            Some(k) if !inner.contains('\n') => {
                out.push_str(if k == 0 { new } else { new_path });
                out.push_str(&inner[cut..]);
            }
            _ => out.push_str(inner),
        }
        out.push_str("]]");
        rest = &rest[j + 2..];
    }
    out.push_str(rest);
    out
}

/// 符合的地方前後一段文字(找不到時是開頭)
fn snippet(text: &str, words: &[String]) -> String {
    let chars: Vec<char> = text.chars().collect();
    let folded: Vec<char> = chars
        .iter()
        .map(|c| crate::zhfold::fold(&c.to_string()).chars().next().unwrap_or(*c))
        .collect();
    let pos = words.iter().find_map(|w| {
        let w: Vec<char> = w.chars().collect();
        (!w.is_empty() && w.len() <= folded.len())
            .then(|| folded.windows(w.len()).position(|x| x == w.as_slice()))
            .flatten()
    });
    let Some(pos) = pos else { return preview_of(text) };
    let start = pos.saturating_sub(30);
    let end = (pos + 90).min(chars.len());
    let mut s: String = chars[start..end].iter().map(|c| if c.is_whitespace() { ' ' } else { *c }).collect();
    if start > 0 {
        s.insert(0, '…');
    }
    if end < chars.len() {
        s.push('…');
    }
    s
}

impl Shared {
    pub fn new() -> Self {
        Self {
            dir: Arc::new(RwLock::new(DEFAULT_DIR.into())),
            shared: SharedDir::new(),
        }
    }

    pub fn dir(&self) -> PathBuf {
        self.dir.read().unwrap().clone()
    }

    /// 共用資料夾(cluster 同步用)
    pub fn shared_dir(&self) -> SharedDir {
        self.shared.clone()
    }

    /// 筆記裡的路徑 → 實際位置(「共用/…」在共用資料夾)
    fn abs(&self, rel: &str) -> PathBuf {
        match shared_rest(rel) {
            Some(rest) => self.shared.dir().join(rest),
            None => self.dir().join(rel),
        }
    }

    /// 檢查路徑並換成實際位置
    fn file(&self, path: &str) -> Result<PathBuf, String> {
        check(path)?;
        Ok(self.abs(path))
    }

    fn info(&self, rel: &str, text: Option<&str>) -> Option<NoteInfo> {
        let p = self.abs(rel);
        let meta = std::fs::metadata(&p).ok()?;
        let preview = match text {
            _ if is_board(rel) => "白板".to_string(),
            Some(t) => preview_of(t),
            None => {
                // 只讀開頭
                use std::io::Read;
                let mut buf = vec![0u8; 2048];
                let n = std::fs::File::open(&p).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
                preview_of(&String::from_utf8_lossy(&buf[..n]))
            }
        };
        Some(NoteInfo {
            path: rel.to_string(),
            title: title_of(rel),
            size: meta.len(),
            modified: mtime_ms(&p),
            preview,
            pinned: false,
        })
    }

    /// 所有筆記的相對路徑
    fn paths(&self) -> Vec<String> {
        fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<String>) {
            // 根目錄真的有「共用」資料夾時不列(這個名稱是共用資料夾)
            let Ok(rd) = std::fs::read_dir(dir) else { return };
            for e in rd.flatten() {
                if out.len() >= MAX_FILES {
                    return;
                }
                let Ok(name) = e.file_name().into_string() else { continue };
                if name.starts_with('.') || (prefix.is_empty() && name == SHARED) {
                    continue;
                }
                let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() && depth < MAX_DEPTH {
                    walk(&e.path(), &rel, depth + 1, out);
                } else if ft.is_file() && is_note(&name) {
                    out.push(rel);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.dir(), "", 0, &mut out);
        walk(&self.shared.dir(), SHARED, 1, &mut out);
        out
    }

    /// 所有筆記, 釘選的在前, 再來是最近修改的
    pub fn list(&self) -> Vec<NoteInfo> {
        let pins = self.pins();
        let mut v: Vec<NoteInfo> = self
            .paths()
            .iter()
            .filter_map(|p| self.info(p, None))
            .map(|mut n| {
                n.pinned = pins.contains(&n.path);
                n
            })
            .collect();
        v.sort_by(|a, b| b.pinned.cmp(&a.pinned).then(b.modified.cmp(&a.modified)).then_with(|| a.path.cmp(&b.path)));
        v
    }

    // ------------------------------------------------------------ 釘選

    fn pins(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir().join(PIN_FILE))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn save_pins(&self, pins: &[String]) -> Result<(), String> {
        let f = self.dir().join(PIN_FILE);
        let tmp = self.dir().join(".pinned.json.tmp");
        std::fs::create_dir_all(self.dir()).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, serde_json::to_string_pretty(pins).unwrap_or_default()).map_err(|e| format!("無法儲存釘選: {e}"))?;
        std::fs::rename(&tmp, &f).map_err(|e| format!("無法儲存釘選: {e}"))
    }

    /// 釘選或取消釘選
    pub fn set_pin(&self, path: &str, on: bool) -> Result<(), String> {
        check(path)?;
        if !self.abs(path).is_file() {
            return Err(format!("找不到 {path}"));
        }
        let mut pins = self.pins();
        pins.retain(|p| p != path);
        if on {
            pins.push(path.to_string());
        }
        self.save_pins(&pins)
    }

    // ------------------------------------------------------------ 連結

    /// 連到這個筆記的其他筆記(內容有 `[[名稱]]` 或 `[[名稱|…]]`)
    pub fn backlinks(&self, path: &str) -> Vec<NoteInfo> {
        let targets = link_names(path);
        self.list()
            .into_iter()
            .filter(|n| n.path != path && !is_board(&n.path) && (n.size as usize) <= MAX_SIZE)
            .filter(|n| {
                std::fs::read_to_string(self.abs(&n.path))
                    .is_ok_and(|t| wiki_links(&t).iter().any(|l| targets.iter().any(|x| x.eq_ignore_ascii_case(l))))
            })
            .collect()
    }

    /// 改名後, 把其他筆記裡連到舊名稱的 `[[…]]` 改成新名稱; 回傳改了幾個筆記
    fn relink(&self, from: &str, to: &str) -> usize {
        let olds = link_names(from);
        let new = title_of(to);
        // 舊名稱用了資料夾路徑(例如 [[子/筆記]])時, 新名稱也用路徑
        let new_path = to.rsplit_once('.').map_or(to, |(s, _)| s).to_string();
        let mut n = 0;
        for p in self.paths().into_iter().filter(|p| !is_board(p)) {
            let Ok(text) = std::fs::read_to_string(self.abs(&p)) else { continue };
            let out = replace_links(&text, &olds, &new, &new_path);
            if out != text && self.write(&p, &out, None).is_ok() {
                n += 1;
            }
        }
        n
    }

    // ------------------------------------------------------------ 圖片

    /// 存一張貼上的圖片到 附件/(共用筆記存到 共用/附件/), 回傳相對於筆記資料夾的路徑
    pub fn save_image(&self, note: &str, ext: &str, data: &[u8]) -> Result<String, String> {
        let ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
        if !IMAGE_EXTS.contains(&ext.as_str()) {
            return Err("只接受 PNG、JPG、GIF、WebP 圖片".into());
        }
        if data.is_empty() {
            return Err("圖片是空的".into());
        }
        if data.len() > MAX_IMAGE {
            return Err("圖片太大(最多 20 MB)".into());
        }
        let prefix = if shared_rest(note).is_some() { format!("{SHARED}/{ATTACH_DIR}") } else { ATTACH_DIR.to_string() };
        let dir = self.abs(&prefix);
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾: {e}"))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
        let name = (1..1000)
            .map(|i| if i == 1 { format!("{stamp}.{ext}") } else { format!("{stamp}-{i}.{ext}") })
            .find(|n| !dir.join(n).exists())
            .ok_or("同名的圖片太多了")?;
        let tmp = dir.join(format!(".{name}.tmp"));
        std::fs::write(&tmp, data).map_err(|e| format!("無法儲存圖片: {e}"))?;
        std::fs::rename(&tmp, dir.join(&name)).map_err(|e| format!("無法儲存圖片: {e}"))?;
        Ok(format!("{prefix}/{name}"))
    }

    /// 筆記裡的圖片(只有圖片檔, 不能有 ..、隱藏檔)
    pub fn image_path(&self, path: &str) -> Option<PathBuf> {
        if path.is_empty() || path.len() > 400 || path.contains('\\') {
            return None;
        }
        let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
        if !IMAGE_EXTS.contains(&ext.as_str()) {
            return None;
        }
        for c in Path::new(path).components() {
            match c {
                Component::Normal(s) if !s.to_str()?.starts_with('.') => {}
                _ => return None,
            }
        }
        let out = self.abs(path);
        out.is_file().then_some(out)
    }

    /// 搜尋檔名與內容(繁簡、大小寫不分; 空白分開的每個詞都要出現), 最近修改的在前
    pub fn search(&self, q: &str, max: usize) -> Vec<Hit> {
        let words: Vec<String> = crate::zhfold::fold(q).split_whitespace().map(String::from).collect();
        if words.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for info in self.list() {
            // 白板只比對名稱
            if is_board(&info.path) {
                if words.iter().all(|w| crate::zhfold::fold(&info.path).contains(w.as_str())) {
                    out.push(Hit { snippet: "白板".into(), info });
                }
                continue;
            }
            if info.size as usize > MAX_SIZE {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(self.abs(&info.path)) else { continue };
            let hay = crate::zhfold::fold(&format!("{}\n{text}", info.path));
            if words.iter().all(|w| hay.contains(w.as_str())) {
                out.push(Hit { snippet: snippet(&text, &words), info });
                if out.len() >= max {
                    break;
                }
            }
        }
        out
    }

    /// 讀一個筆記: (內容, 修改時間)
    pub fn read(&self, path: &str) -> Result<(String, i64), String> {
        let p = self.file(path)?;
        let meta = std::fs::metadata(&p).map_err(|_| format!("找不到 {path}"))?;
        if meta.len() as usize > max_size(path) {
            return Err("檔案太大, 請用檔案管理員打開".into());
        }
        let b = std::fs::read(&p).map_err(|e| format!("無法讀取 {path}: {e}"))?;
        let text = String::from_utf8(b).map_err(|_| format!("{path} 不是 UTF-8 文字檔"))?;
        Ok((text, mtime_ms(&p)))
    }

    /// 儲存; base 是開啟時的修改時間, 檔案在那之後被改過(或刪掉)時不覆蓋。回傳新的修改時間
    pub fn write(&self, path: &str, text: &str, base: Option<i64>) -> Result<i64, String> {
        let p = self.file(path)?;
        if text.len() > max_size(path) {
            return Err("內容太長".into());
        }
        if let Some(b) = base {
            if !p.exists() {
                return Err("CONFLICT: 這個筆記已經被刪除或改名".into());
            }
            if mtime_ms(&p) != b {
                return Err("CONFLICT: 這個筆記在別的地方被修改過".into());
            }
        }
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("無法建立資料夾: {e}"))?;
        }
        // 先寫到暫存檔再改名, 寫到一半斷電也不會壞掉
        let tmp = p.with_file_name(format!(".{}.tmp", p.file_name().and_then(|s| s.to_str()).unwrap_or("note")));
        std::fs::write(&tmp, text).map_err(|e| format!("無法儲存: {e}"))?;
        std::fs::rename(&tmp, &p).map_err(|e| format!("無法儲存: {e}"))?;
        Ok(mtime_ms(&p))
    }

    /// 新增一個筆記(名稱重複時加上編號), 回傳路徑
    pub fn create(&self, name: &str, text: &str) -> Result<String, String> {
        let name = name.trim();
        let name = if name.is_empty() { "新筆記" } else { name };
        let (stem, ext) = if is_note(name) {
            let (s, e) = name.rsplit_once('.').unwrap_or((name, "md"));
            (s.to_string(), e.to_string())
        } else {
            (name.to_string(), "md".to_string())
        };
        for n in 1..1000 {
            let path = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem} {n}.{ext}") };
            let p = self.file(&path)?;
            if !p.exists() {
                self.write(&path, text, None)?;
                return Ok(path);
            }
        }
        Err("同名的筆記太多了".into())
    }

    /// 改名(可以移到子資料夾); 只給名稱時沿用原本的副檔名
    pub fn rename(&self, from: &str, to: &str) -> Result<String, String> {
        let src = self.file(from)?;
        let to = to.trim();
        let to = if is_note(to) {
            to.to_string()
        } else {
            format!("{to}.{}", from.rsplit_once('.').map_or("md", |(_, e)| e))
        };
        let dst = self.file(&to)?;
        if !src.is_file() {
            return Err(format!("找不到 {from}"));
        }
        if dst.exists() && !to.eq_ignore_ascii_case(from) {
            return Err(format!("已經有 {to}"));
        }
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("無法建立資料夾: {e}"))?;
        }
        std::fs::rename(&src, &dst).map_err(|e| format!("無法改名: {e}"))?;
        let mut pins = self.pins();
        if let Some(p) = pins.iter_mut().find(|p| *p == from) {
            *p = to.clone();
            let _ = self.save_pins(&pins);
        }
        self.relink(from, &to);
        Ok(to)
    }

    /// 刪除: 移到 .trash/(檔名加上時間)
    pub fn delete(&self, path: &str) -> Result<(), String> {
        let src = self.file(path)?;
        if !src.is_file() {
            return Err(format!("找不到 {path}"));
        }
        // 共用筆記移到共用資料夾的 .trash/
        let (trash, rel) = match shared_rest(path) {
            Some(rest) => (self.shared.dir().join(shared_dir::TRASH), rest),
            None => (self.dir().join(TRASH), path),
        };
        std::fs::create_dir_all(&trash).map_err(|e| format!("無法刪除: {e}"))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let name = rel.replace('/', "_");
        std::fs::rename(&src, trash.join(format!("{stamp} {name}"))).map_err(|e| format!("無法刪除: {e}"))?;
        let mut pins = self.pins();
        if pins.iter().any(|p| p == path) {
            pins.retain(|p| p != path);
            let _ = self.save_pins(&pins);
        }
        Ok(())
    }
}

pub struct Notes {
    shared: Shared,
}

impl Notes {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for Notes {
    fn name(&self) -> &str {
        "notes"
    }

    fn description(&self) -> &str {
        "筆記: notebook 資料夾的 .md / .txt"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list", "列出筆記(最近修改的在前)"),
            ("search <關鍵字>", "搜尋檔名與內容(繁簡不分)"),
            ("show <檔名>", "顯示筆記內容"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["show"] => self.shared.list().into_iter().map(|n| (n.path, n.preview)).collect(),
            _ => complete_from_help(&self.help(), args),
        }
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("dir", "筆記資料夾", DEFAULT_DIR.into()),
            ("shared_dir", "共用資料夾(在 cluster 的機器之間同步)", shared_dir::DEFAULT_DIR.into()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" if !value.trim().is_empty() => {
                *self.shared.dir.write().unwrap() = PathBuf::from(value.trim());
                Ok(())
            }
            "shared_dir" if !value.trim().is_empty() => {
                self.shared.shared.set_dir(PathBuf::from(value.trim()));
                Ok(())
            }
            "dir" | "shared_dir" => Err("請輸入資料夾".into()),
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] => {
                let list = self.shared.list();
                if list.is_empty() {
                    ctx.info(format!("  {} 裡還沒有筆記", self.shared.dir().display()));
                }
                for n in list {
                    ctx.info(format!("  {}  {}", n.path, n.preview.chars().take(40).collect::<String>()));
                }
            }
            ["search", q @ ..] if !q.is_empty() => {
                let hits = self.shared.search(&q.join(" "), 50);
                if hits.is_empty() {
                    ctx.info("  找不到");
                }
                for h in hits {
                    ctx.info(format!("  {}: {}", h.info.path, h.snippet));
                }
            }
            ["show", path @ ..] if !path.is_empty() => match self.shared.read(&path.join(" ")) {
                Ok((text, _)) => {
                    for l in text.lines() {
                        ctx.info(format!("  {l}"));
                    }
                }
                Err(e) => ctx.error(e),
            },
            _ => ctx.error("用法: 輸入 'help notes' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("筆記", "note", "yellow"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("notes")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        let mut card = Card::new().summary(if list.is_empty() {
            "還沒有筆記".to_string()
        } else {
            format!("{} 個筆記", list.len())
        });
        let rows: Vec<(String, String)> = list.iter().take(5).map(|n| (n.title.clone(), n.preview.chars().take(30).collect())).collect();
        if !rows.is_empty() {
            card = card.table(rows);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_checked() {
        assert!(check("a.md").is_ok());
        assert!(check("資料夾/筆記.txt").is_ok());
        for bad in ["../a.md", "/etc/a.md", ".x.md", "a/.h/b.md", "a.sh", "", "a\\b.md"] {
            assert!(check(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn create_save_search_rename_delete() {
        let dir = std::env::temp_dir().join(format!("cng6-notes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Shared::new();
        *s.dir.write().unwrap() = dir.clone();
        // 不要讀到這台真正的共用資料夾
        s.shared.set_dir(dir.join(".no-shared"));
        let p = s.create("購物", "# 清單\n買牛奶和雞蛋\n電費單").unwrap();
        assert_eq!(p, "購物.md");
        assert_eq!(s.create("購物", "").unwrap(), "購物 2.md");
        let (text, m) = s.read(&p).unwrap();
        assert!(text.contains("牛奶"));
        // 繁簡不分
        let hits = s.search("电费", 10);
        assert_eq!(hits.len(), 1);
        assert!(hits[0].snippet.contains("電費單"), "{}", hits[0].snippet);
        assert!(s.search("牛奶 不存在", 10).is_empty());
        // 修改時間不對: 衝突
        assert!(s.write(&p, "x", Some(m - 1)).unwrap_err().starts_with("CONFLICT"));
        let m2 = s.write(&p, "新內容", Some(m)).unwrap();
        assert_eq!(s.read(&p).unwrap().0, "新內容");
        assert_eq!(s.rename(&p, "子/改名").unwrap(), "子/改名.md");
        assert!(s.write(&p, "y", Some(m2)).is_err());
        assert!(s.rename("購物 2.md", "子/改名.md").is_err());
        s.delete("子/改名.md").unwrap();
        assert_eq!(s.list().len(), 1);
        assert_eq!(std::fs::read_dir(dir.join(TRASH)).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn previews_hide_images() {
        assert_eq!(preview_of("# 標題\n![](附件/1.png)\n文字 ![a](b.jpg) 結尾"), "標題 [圖片] 文字 [圖片] 結尾");
        assert_eq!(preview_of("![沒有結尾"), "![沒有結尾");
    }

    #[test]
    fn links() {
        assert_eq!(wiki_links("見 [[購物]] 和 [[旅行|去玩]]、[[a#b]] [[\n]] [[]]"), vec!["購物", "旅行", "a"]);
        let olds = link_names("子/購物.md");
        assert_eq!(olds, vec!["購物", "子/購物"]);
        assert_eq!(
            replace_links("[[購物]] [[購物|清單]] [[子/購物#x]] [[別的]] [[購物", &olds, "買菜", "子/買菜"),
            "[[買菜]] [[買菜|清單]] [[子/買菜#x]] [[別的]] [[購物"
        );
    }

    #[test]
    fn pins_backlinks_relink_images() {
        let dir = std::env::temp_dir().join(format!("cng6-notes2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Shared::new();
        *s.dir.write().unwrap() = dir.clone();
        // 不要讀到這台真正的共用資料夾
        s.shared.set_dir(dir.join(".no-shared"));
        let a = s.create("購物", "牛奶").unwrap();
        let b = s.create("日記", "今天買了 [[購物|東西]]").unwrap();
        // b 比較新, 排在前面; 釘選 a 之後 a 在前
        std::thread::sleep(std::time::Duration::from_millis(20));
        s.write(&b, "今天買了 [[購物|東西]]", None).unwrap();
        assert_eq!(s.list()[0].path, b);
        s.set_pin(&a, true).unwrap();
        let l = s.list();
        assert_eq!((l[0].path.as_str(), l[0].pinned, l[1].pinned), (a.as_str(), true, false));
        assert_eq!(s.backlinks(&a).iter().map(|n| n.path.as_str()).collect::<Vec<_>>(), vec![b.as_str()]);
        // 改名: 釘選跟著走, 連結也更新
        let a2 = s.rename(&a, "買菜").unwrap();
        assert_eq!(s.read(&b).unwrap().0, "今天買了 [[買菜|東西]]");
        assert!(s.list().iter().any(|n| n.path == a2 && n.pinned));
        s.delete(&a2).unwrap();
        assert!(s.pins().is_empty());
        assert!(s.set_pin("沒有.md", true).is_err());
        // 圖片
        let img = s.save_image(&b, "PNG", b"\x89PNG").unwrap();
        assert!(img.starts_with("附件/") && img.ends_with(".png"));
        assert!(s.image_path(&img).is_some());
        assert_ne!(s.save_image(&b, "png", b"x").unwrap(), img);
        assert!(s.save_image(&b, "svg", b"<svg>").is_err());
        assert!(s.image_path("../x.png").is_none());
        assert!(s.image_path(&b).is_none());
        // 附件不會出現在筆記清單
        assert!(s.list().iter().all(|n| !n.path.starts_with("附件")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_folder() {
        let base = std::env::temp_dir().join(format!("cng6-notes3-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let s = Shared::new();
        *s.dir.write().unwrap() = base.join("notebook");
        s.shared.set_dir(base.join("shared"));
        let p = s.create("共用/會議", "共用的").unwrap();
        assert_eq!(p, "共用/會議.md");
        assert!(base.join("shared/會議.md").is_file());
        s.create("自己的", "x").unwrap();
        // 筆記資料夾裡真的叫「共用」的資料夾不列
        std::fs::create_dir_all(base.join("notebook/共用")).unwrap();
        std::fs::write(base.join("notebook/共用/假的.md"), "x").unwrap();
        let mut paths: Vec<String> = s.list().into_iter().map(|n| n.path).collect();
        paths.sort();
        assert_eq!(paths, vec!["共用/會議.md", "自己的.md"]);
        assert_eq!(s.read(&p).unwrap().0, "共用的");
        // 共用筆記的圖片存到 共用/附件/
        let img = s.save_image(&p, "png", b"x").unwrap();
        assert!(img.starts_with("共用/附件/"), "{img}");
        assert!(s.image_path(&img).is_some());
        assert!(base.join("shared/附件").is_dir());
        assert!(s.save_image("自己的.md", "png", b"x").unwrap().starts_with("附件/"));
        // 移進共用 = 分享; 刪除進共用資料夾的 .trash
        assert_eq!(s.rename("自己的.md", "共用/自己的").unwrap(), "共用/自己的.md");
        s.delete(&p).unwrap();
        assert_eq!(std::fs::read_dir(base.join("shared/.trash")).unwrap().count(), 1);
        assert_eq!(s.shared_dir().files().iter().filter(|e| e.path.ends_with(".md")).count(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn boards() {
        let dir = std::env::temp_dir().join(format!("cng6-notes4-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Shared::new();
        *s.dir.write().unwrap() = dir.clone();
        s.shared.set_dir(dir.join(".no-shared"));
        let b = s.create("共用/會議白板.board", "{\"v\":1,\"strokes\":[]}").unwrap();
        assert_eq!(b, "共用/會議白板.board");
        assert!(is_board(&b) && !is_board("a.md"));
        let n = s.list().into_iter().find(|n| n.path == b).unwrap();
        assert_eq!(n.preview, "白板");
        // 搜尋只比對名稱
        assert_eq!(s.search("會議", 10).len(), 1);
        assert!(s.search("strokes", 10).is_empty());
        // 白板可以比文字筆記大
        let big = format!("{{\"v\":1,\"strokes\":[\"{}\"]}}", "x".repeat(MAX_SIZE + 10));
        assert!(s.write(&b, &big, None).is_ok());
        assert!(s.write("a.md", &big, None).is_err());
        assert_eq!(s.rename(&b, "共用/改名").unwrap(), "共用/改名.board");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
