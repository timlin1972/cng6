//! Notes plugin: 筆記, 編輯 `notebook/` 資料夾裡的文字檔(.md、.txt)。
//!
//! - 網頁上列出、搜尋(繁簡不分)、編輯(自動儲存)、Markdown 預覽
//! - 檔案就是一般的文字檔, 用別的編輯器或檔案管理員改也可以
//! - 儲存時比對修改時間: 別的地方改過就不覆蓋, 回報衝突
//! - 刪除是移到資料夾裡的 `.trash/`, 不會直接刪掉

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::Serialize;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

const DEFAULT_DIR: &str = "notebook";
const TRASH: &str = ".trash";
const EXTS: &[&str] = &["md", "markdown", "txt"];
/// 一個筆記最大多少(位元組)
pub const MAX_SIZE: usize = 2 * 1024 * 1024;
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
}

#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub info: NoteInfo,
    /// 符合的那一段(前後一些文字)
    pub snippet: String,
}

#[derive(Clone)]
pub struct Shared(Arc<RwLock<PathBuf>>);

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

fn is_note(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(s, e)| !s.is_empty() && EXTS.contains(&e.to_ascii_lowercase().as_str()))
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
        return Err("筆記只能是 .md 或 .txt".into());
    }
    Ok(out)
}

fn preview_of(text: &str) -> String {
    let t: String = text
        .lines()
        .map(|l| l.trim().trim_start_matches('#').trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    t.chars().take(120).collect()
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
        Self(Arc::new(RwLock::new(DEFAULT_DIR.into())))
    }

    pub fn dir(&self) -> PathBuf {
        self.0.read().unwrap().clone()
    }

    fn info(&self, rel: &str, text: Option<&str>) -> Option<NoteInfo> {
        let p = self.dir().join(rel);
        let meta = std::fs::metadata(&p).ok()?;
        let preview = match text {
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
        })
    }

    /// 所有筆記的相對路徑
    fn paths(&self) -> Vec<String> {
        fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<String>) {
            let Ok(rd) = std::fs::read_dir(dir) else { return };
            for e in rd.flatten() {
                if out.len() >= MAX_FILES {
                    return;
                }
                let Ok(name) = e.file_name().into_string() else { continue };
                if name.starts_with('.') {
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
        out
    }

    /// 所有筆記, 最近修改的在前
    pub fn list(&self) -> Vec<NoteInfo> {
        let mut v: Vec<NoteInfo> = self.paths().iter().filter_map(|p| self.info(p, None)).collect();
        v.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.path.cmp(&b.path)));
        v
    }

    /// 搜尋檔名與內容(繁簡、大小寫不分; 空白分開的每個詞都要出現), 最近修改的在前
    pub fn search(&self, q: &str, max: usize) -> Vec<Hit> {
        let words: Vec<String> = crate::zhfold::fold(q).split_whitespace().map(String::from).collect();
        if words.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for info in self.list() {
            if info.size as usize > MAX_SIZE {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(self.dir().join(&info.path)) else { continue };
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
        let p = self.dir().join(check(path)?);
        let meta = std::fs::metadata(&p).map_err(|_| format!("找不到 {path}"))?;
        if meta.len() as usize > MAX_SIZE {
            return Err("檔案太大, 請用檔案管理員打開".into());
        }
        let b = std::fs::read(&p).map_err(|e| format!("無法讀取 {path}: {e}"))?;
        let text = String::from_utf8(b).map_err(|_| format!("{path} 不是 UTF-8 文字檔"))?;
        Ok((text, mtime_ms(&p)))
    }

    /// 儲存; base 是開啟時的修改時間, 檔案在那之後被改過(或刪掉)時不覆蓋。回傳新的修改時間
    pub fn write(&self, path: &str, text: &str, base: Option<i64>) -> Result<i64, String> {
        let rel = check(path)?;
        if text.len() > MAX_SIZE {
            return Err("內容太長".into());
        }
        let p = self.dir().join(&rel);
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
            let rel = check(&path)?;
            let p = self.dir().join(&rel);
            if !p.exists() {
                self.write(&path, text, None)?;
                return Ok(path);
            }
        }
        Err("同名的筆記太多了".into())
    }

    /// 改名(可以移到子資料夾); 只給名稱時沿用原本的副檔名
    pub fn rename(&self, from: &str, to: &str) -> Result<String, String> {
        let src = self.dir().join(check(from)?);
        let to = to.trim();
        let to = if is_note(to) {
            to.to_string()
        } else {
            format!("{to}.{}", from.rsplit_once('.').map_or("md", |(_, e)| e))
        };
        let dst = self.dir().join(check(&to)?);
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
        Ok(to)
    }

    /// 刪除: 移到 .trash/(檔名加上時間)
    pub fn delete(&self, path: &str) -> Result<(), String> {
        let src = self.dir().join(check(path)?);
        if !src.is_file() {
            return Err(format!("找不到 {path}"));
        }
        let trash = self.dir().join(TRASH);
        std::fs::create_dir_all(&trash).map_err(|e| format!("無法刪除: {e}"))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let name = path.replace('/', "_");
        std::fs::rename(&src, trash.join(format!("{stamp} {name}"))).map_err(|e| format!("無法刪除: {e}"))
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
        vec![("dir", "筆記資料夾", DEFAULT_DIR.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" if !value.trim().is_empty() => {
                *self.shared.0.write().unwrap() = PathBuf::from(value.trim());
                Ok(())
            }
            "dir" => Err("請輸入資料夾".into()),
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
        *s.0.write().unwrap() = dir.clone();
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
}
