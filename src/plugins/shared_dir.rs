//! 共用資料夾(預設 `library/shared/`): 裡面的檔案會在 cluster 的機器之間同步(見 cluster/sync.rs),
//! 每台都有一份, 在本機編輯, 背景同步; 筆記把它顯示成「共用/」資料夾。
//!
//! - 檔案用內容的雜湊值判斷有沒有變, 只傳有變的檔案
//! - 兩邊都改了同一個檔案: 不會蓋掉, 對方的版本另存成「名稱 (衝突 機器 時間).副檔名」
//! - 刪除是移到 `.trash/`; 本機改過但對方刪了: 保留本機的
//! - 以 `.` 開頭的檔案與資料夾(暫存檔、`.trash/`)不同步

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::UNIX_EPOCH;

use ring::digest::{SHA256, digest};

pub const DEFAULT_DIR: &str = crate::library_path!("shared");
pub const TRASH: &str = ".trash";
/// 同步的單一檔案上限
pub const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 5000;
const MAX_DEPTH: usize = 6;

/// 一個檔案的狀態
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    /// 相對路徑(用 / 分隔)
    pub path: String,
    pub hash: String,
    pub size: u64,
    /// 修改時間(Unix 秒)
    pub mtime: i64,
}

/// 路徑 → (修改時間 ns, 大小, 雜湊值)
type Cache = HashMap<String, (u128, u64, String)>;

#[derive(Clone)]
pub struct SharedDir {
    dir: Arc<RwLock<PathBuf>>,
    /// 沒變的檔案不用重算雜湊值
    cache: Arc<Mutex<Cache>>,
}

impl Default for SharedDir {
    fn default() -> Self {
        Self::new()
    }
}

/// 內容的雜湊值(SHA-256 前 16 bytes)
pub fn hash_bytes(data: &[u8]) -> String {
    digest(&SHA256, data).as_ref().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// 檢查相對路徑: 不能有 ..、絕對路徑、以 . 開頭的名稱
pub fn safe(rel: &str) -> Option<PathBuf> {
    if rel.is_empty() || rel.len() > 400 || rel.contains('\\') || rel.chars().any(char::is_control) {
        return None;
    }
    let mut out = PathBuf::new();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(s) => {
                let s = s.to_str()?;
                if s.starts_with('.') || s.trim().is_empty() {
                    return None;
                }
                out.push(s);
            }
            _ => return None,
        }
    }
    Some(out)
}

/// 收到對方的版本時要怎麼做
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    /// 已經一樣(或對方刪了而本機也沒有)
    Nothing,
    /// 用對方的版本
    Write,
    /// 移到 .trash
    Trash,
    /// 兩邊都改了: 本機的留著, 對方的另存一份
    Conflict,
}

/// local: 本機目前的雜湊值; base: 上次同步時的雜湊值; incoming: 對方的(None = 刪除)
pub fn plan(local: Option<&str>, base: Option<&str>, incoming: Option<&str>) -> Plan {
    match incoming {
        None if local.is_none() => Plan::Nothing,
        None if local == base => Plan::Trash,
        // 本機改過, 對方刪了: 保留本機的(之後會再送出去)
        None => Plan::Nothing,
        Some(h) if local == Some(h) => Plan::Nothing,
        // 本機沒有(或本機刪了但對方改了): 用對方的
        Some(_) if local.is_none() || local == base => Plan::Write,
        Some(_) => Plan::Conflict,
    }
}

impl SharedDir {
    pub fn new() -> Self {
        Self {
            dir: Arc::new(RwLock::new(DEFAULT_DIR.into())),
            cache: Arc::default(),
        }
    }

    pub fn dir(&self) -> PathBuf {
        self.dir.read().unwrap().clone()
    }

    pub fn set_dir(&self, p: PathBuf) {
        *self.dir.write().unwrap() = p;
        self.cache.lock().unwrap().clear();
    }

    pub fn abs(&self, rel: &str) -> Option<PathBuf> {
        safe(rel).map(|r| self.dir().join(r))
    }

    /// 所有要同步的檔案
    pub fn files(&self) -> Vec<Entry> {
        fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, PathBuf)>) {
            let Ok(rd) = std::fs::read_dir(dir) else { return };
            for e in rd.flatten() {
                if out.len() >= MAX_FILES {
                    return;
                }
                let Ok(name) = e.file_name().into_string() else { continue };
                if name.starts_with('.') {
                    continue;
                }
                let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() && depth < MAX_DEPTH {
                    walk(&e.path(), &rel, depth + 1, out);
                } else if ft.is_file() {
                    out.push((rel, e.path()));
                }
            }
        }
        let mut found = Vec::new();
        walk(&self.dir(), "", 0, &mut found);
        let mut cache = self.cache.lock().unwrap();
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (rel, p) in found {
            if let Some(e) = entry(&mut cache, &rel, &p) {
                seen.insert(rel);
                out.push(e);
            }
        }
        cache.retain(|k, _| seen.contains(k));
        out
    }

    /// 本機這個檔案目前的雜湊值(沒有就是 None)
    pub fn hash_of(&self, rel: &str) -> Option<String> {
        let p = self.abs(rel)?;
        if !p.is_file() {
            return None;
        }
        entry(&mut self.cache.lock().unwrap(), rel, &p).map(|e| e.hash)
    }

    /// 內容(hash 有給時要一樣才回傳)
    pub fn read_if(&self, rel: &str, hash: &str) -> Option<Vec<u8>> {
        let p = self.abs(rel)?;
        if std::fs::metadata(&p).ok()?.len() > MAX_FILE {
            return None;
        }
        let data = std::fs::read(&p).ok()?;
        (hash.is_empty() || hash_bytes(&data) == hash).then_some(data)
    }

    /// 安全地寫檔(先寫到同資料夾的 .暫存檔 再改名)
    pub fn write(&self, rel: &str, data: &[u8]) -> Result<(), String> {
        let p = self.abs(rel).ok_or_else(|| format!("不能用這個檔名: {rel}"))?;
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("無法建立資料夾: {e}"))?;
        }
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("file");
        let tmp = p.with_file_name(format!(".{name}.sync-tmp"));
        std::fs::write(&tmp, data).map_err(|e| format!("無法寫入 {rel}: {e}"))?;
        std::fs::rename(&tmp, &p).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("無法寫入 {rel}: {e}")
        })
    }

    /// 移到 .trash/(檔名加上時間)
    pub fn trash(&self, rel: &str) -> Result<(), String> {
        let p = self.abs(rel).ok_or_else(|| format!("不能用這個檔名: {rel}"))?;
        if !p.is_file() {
            return Ok(());
        }
        let trash = self.dir().join(TRASH);
        std::fs::create_dir_all(&trash).map_err(|e| format!("無法刪除: {e}"))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        std::fs::rename(&p, trash.join(format!("{stamp} {}", rel.replace('/', "_")))).map_err(|e| format!("無法刪除 {rel}: {e}"))
    }

    /// 衝突時對方版本的檔名: `資料夾/名稱 (衝突 機器 12-04 1530).md`(重複時加編號)
    pub fn conflict_name(&self, rel: &str, who: &str) -> String {
        let (dir, name) = rel.rsplit_once('/').map_or(("", rel), |(d, n)| (d, n));
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
            _ => (name, String::new()),
        };
        let who: String = who.chars().filter(|c| !"/\\.".contains(*c) && !c.is_control()).take(30).collect();
        let stamp = chrono::Local::now().format("%m-%d %H%M");
        let join = |n: &str| if dir.is_empty() { n.to_string() } else { format!("{dir}/{n}") };
        (1..1000)
            .map(|i| {
                let suffix = if i == 1 { String::new() } else { format!(" {i}") };
                join(&format!("{stem} (衝突 {who} {stamp}{suffix}){ext}"))
            })
            .find(|r| self.abs(r).is_some_and(|p| !p.exists()))
            .unwrap_or_else(|| join(&format!("{stem} (衝突){ext}")))
    }
}

fn entry(cache: &mut Cache, rel: &str, p: &Path) -> Option<Entry> {
    let meta = std::fs::metadata(p).ok()?;
    let size = meta.len();
    if size > MAX_FILE {
        return None;
    }
    let mt = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let ns = mt.as_nanos();
    let hash = match cache.get(rel) {
        Some((n, s, h)) if *n == ns && *s == size => h.clone(),
        _ => {
            let h = hash_bytes(&std::fs::read(p).ok()?);
            cache.insert(rel.to_string(), (ns, size, h.clone()));
            h
        }
    };
    Some(Entry {
        path: rel.to_string(),
        hash,
        size,
        mtime: mt.as_secs() as i64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans() {
        use Plan::*;
        // 對方刪除
        assert_eq!(plan(None, Some("a"), None), Nothing);
        assert_eq!(plan(Some("a"), Some("a"), None), Trash);
        assert_eq!(plan(Some("b"), Some("a"), None), Nothing);
        // 對方修改
        assert_eq!(plan(Some("b"), Some("a"), Some("b")), Nothing);
        assert_eq!(plan(None, None, Some("b")), Write);
        assert_eq!(plan(None, Some("a"), Some("b")), Write);
        assert_eq!(plan(Some("a"), Some("a"), Some("b")), Write);
        assert_eq!(plan(Some("c"), Some("a"), Some("b")), Conflict);
        // 第一次同步, 兩邊都有同名但內容不同的檔案
        assert_eq!(plan(Some("c"), None, Some("b")), Conflict);
    }

    #[test]
    fn files_write_trash_conflict() {
        let dir = std::env::temp_dir().join(format!("cng6-shared-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = SharedDir::new();
        s.set_dir(dir.clone());
        s.write("筆記/a.md", b"hello").unwrap();
        s.write("附件/x.png", b"png").unwrap();
        std::fs::write(dir.join(".hidden"), "x").unwrap();
        let mut f = s.files();
        f.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(f.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), vec!["筆記/a.md", "附件/x.png"]);
        assert_eq!(f[0].hash, hash_bytes(b"hello"));
        assert_eq!(s.hash_of("筆記/a.md"), Some(hash_bytes(b"hello")));
        assert_eq!(s.hash_of("沒有.md"), None);
        assert_eq!(s.read_if("筆記/a.md", &hash_bytes(b"hello")).unwrap(), b"hello");
        assert!(s.read_if("筆記/a.md", "wrong").is_none());
        assert!(s.read_if("../x", "").is_none());
        assert!(s.write("../x", b"").is_err() && s.write(".trash/x", b"").is_err());
        let c = s.conflict_name("筆記/a.md", "公司PC");
        assert!(c.starts_with("筆記/a (衝突 公司PC ") && c.ends_with(").md"), "{c}");
        s.write(&c, b"x").unwrap();
        assert_ne!(s.conflict_name("筆記/a.md", "公司PC"), c);
        s.trash("筆記/a.md").unwrap();
        assert!(s.hash_of("筆記/a.md").is_none());
        assert_eq!(std::fs::read_dir(dir.join(TRASH)).unwrap().count(), 1);
        assert_eq!(s.files().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
