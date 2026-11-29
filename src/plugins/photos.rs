//! Photos plugin: 相簿, 瀏覽 `photos/` 資料夾(含子資料夾)裡的照片。
//!
//! - 依拍攝時間排列(JPEG 的 EXIF DateTimeOriginal, 沒有時用檔案修改時間)
//! - 縮圖(小: 列表, 大: 檢視)用 ffmpeg 產生(會依 EXIF 轉正), 存在 `photo-thumbs/`;
//!   檔名含原檔的路徑、大小、修改時間, 原檔改了會重新產生
//! - 只讀不改: 刪除、搬移請用檔案管理員

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::UNIX_EPOCH;

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::Serialize;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

const DEFAULT_DIR: &str = "photos";
pub const THUMB_DIR: &str = "photo-thumbs";
const EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif"];
const MAX_DEPTH: usize = 6;
const MAX_FILES: usize = 50_000;

#[derive(Debug, Clone, Serialize)]
pub struct Photo {
    /// 相對於相簿資料夾的路徑(/ 分隔)
    pub path: String,
    /// 拍攝時間(unix 秒; EXIF 的時間當作本地時間)
    pub taken: i64,
    /// 時間是從 EXIF 來的(否則是檔案修改時間)
    pub exif: bool,
    pub size: u64,
    /// 修改時間(unix 秒), 網址帶著它, 檔案改了瀏覽器就會重新抓
    pub mtime: i64,
}

/// 縮圖大小
#[derive(Clone, Copy)]
pub enum Size {
    Small,
    Large,
}

impl Size {
    fn px(self) -> u32 {
        match self {
            Size::Small => 360,
            Size::Large => 1920,
        }
    }
}

struct Inner {
    dir: RwLock<PathBuf>,
    /// 路徑 → (修改時間, 大小, 拍攝時間, 是否 EXIF)
    cache: Mutex<HashMap<PathBuf, (i64, u64, i64, bool)>>,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Default for Shared {
    fn default() -> Self {
        Self::new()
    }
}

fn is_photo(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(s, e)| !s.is_empty() && EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// 相對路徑: 不能有 ..、絕對路徑、隱藏檔
pub fn check(path: &str) -> Option<PathBuf> {
    if path.is_empty() || path.len() > 1000 || path.contains('\\') {
        return None;
    }
    let mut out = PathBuf::new();
    for c in Path::new(path).components() {
        match c {
            Component::Normal(s) if !s.to_str()?.starts_with('.') => out.push(s),
            _ => return None,
        }
    }
    is_photo(path).then_some(out)
}

// ---------------------------------------------------------------- EXIF

/// JPEG 的拍攝時間 "YYYY:MM:DD HH:MM:SS"(DateTimeOriginal, 沒有時用 DateTime)
fn exif_time(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut buf = vec![0u8; 256 * 1024];
    let n = std::fs::File::open(path).ok()?.read(&mut buf).ok()?;
    let b = &buf[..n];
    if b.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    // 找 APP1 Exif
    let mut i = 2;
    while i + 4 <= b.len() {
        if b[i] != 0xFF {
            return None;
        }
        let marker = b[i + 1];
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if marker == 0xE1 && b.get(i + 4..i + 10) == Some(b"Exif\0\0") {
            return tiff_time(b.get(i + 10..i + 2 + len)?);
        }
        if marker == 0xDA {
            return None;
        }
        i += 2 + len;
    }
    None
}

fn tiff_time(t: &[u8]) -> Option<String> {
    let le = match t.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |o: usize| -> Option<u16> {
        let x = t.get(o..o + 2)?;
        Some(if le { u16::from_le_bytes([x[0], x[1]]) } else { u16::from_be_bytes([x[0], x[1]]) })
    };
    let u32_at = |o: usize| -> Option<u32> {
        let x = t.get(o..o + 4)?;
        let a = [x[0], x[1], x[2], x[3]];
        Some(if le { u32::from_le_bytes(a) } else { u32::from_be_bytes(a) })
    };
    // 一個 IFD 裡的某些標籤: 回傳 (tag, 值的位置)
    let entries = |ifd: usize| -> Vec<(u16, usize)> {
        let n = u16_at(ifd).unwrap_or(0) as usize;
        (0..n.min(200))
            .filter_map(|k| {
                let e = ifd + 2 + k * 12;
                Some((u16_at(e)?, e))
            })
            .collect()
    };
    let ascii = |e: usize| -> Option<String> {
        let count = u32_at(e + 4)? as usize;
        let off = if count <= 4 { e + 8 } else { u32_at(e + 8)? as usize };
        let s = t.get(off..off + count.min(19))?;
        let s = std::str::from_utf8(s).ok()?.trim_end_matches('\0').to_string();
        (s.len() == 19 && !s.starts_with("0000")).then_some(s)
    };
    let ifd0 = u32_at(4)? as usize;
    let mut fallback = None;
    for (tag, e) in entries(ifd0) {
        match tag {
            0x0132 => fallback = ascii(e),
            0x8769 => {
                let sub = u32_at(e + 8)? as usize;
                for (tag, e) in entries(sub) {
                    if tag == 0x9003
                        && let Some(s) = ascii(e)
                    {
                        return Some(s);
                    }
                }
            }
            _ => {}
        }
    }
    fallback
}

fn parse_exif_time(s: &str) -> Option<i64> {
    let t = chrono::NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M:%S").ok()?;
    t.and_local_timezone(chrono::Local).earliest().map(|t| t.timestamp())
}

fn secs(t: std::io::Result<std::time::SystemTime>) -> i64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64)
}

impl Shared {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            dir: RwLock::new(DEFAULT_DIR.into()),
            cache: Mutex::new(HashMap::new()),
        }))
    }

    pub fn dir(&self) -> PathBuf {
        self.0.dir.read().unwrap().clone()
    }

    /// 所有照片, 新的在前
    pub fn list(&self) -> Vec<Photo> {
        fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<(String, PathBuf, std::fs::Metadata)>) {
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
                let Ok(meta) = e.metadata() else { continue };
                if meta.is_dir() && depth < MAX_DEPTH {
                    walk(&e.path(), &rel, depth + 1, out);
                } else if meta.is_file() && is_photo(&name) {
                    out.push((rel, e.path(), meta));
                }
            }
        }
        let mut files = Vec::new();
        walk(&self.dir(), "", 0, &mut files);
        let mut cache = self.0.cache.lock().unwrap();
        let mut out: Vec<Photo> = files
            .into_iter()
            .map(|(rel, full, meta)| {
                let mtime = secs(meta.modified());
                let size = meta.len();
                let (taken, exif) = match cache.get(&full) {
                    Some(&(m, s, t, x)) if m == mtime && s == size => (t, x),
                    _ => {
                        let v = exif_time(&full).and_then(|s| parse_exif_time(&s)).map_or((mtime, false), |t| (t, true));
                        cache.insert(full.clone(), (mtime, size, v.0, v.1));
                        v
                    }
                };
                Photo { path: rel, taken, exif, size, mtime }
            })
            .collect();
        out.sort_by(|a, b| b.taken.cmp(&a.taken).then_with(|| b.path.cmp(&a.path)));
        out
    }

    /// 縮圖檔的位置(不一定已經產生)
    pub fn thumb_path(&self, rel: &str, size: Size) -> Result<PathBuf, String> {
        let src = self.dir().join(check(rel).ok_or("不能用這個路徑")?);
        let meta = std::fs::metadata(&src).map_err(|_| "找不到照片".to_string())?;
        let key = format!("{}|{}|{}|{}", src.display(), meta.len(), secs(meta.modified()), size.px());
        let hash = ring::digest::digest(&ring::digest::SHA256, key.as_bytes());
        let name: String = hash.as_ref()[..12].iter().map(|b| format!("{b:02x}")).collect();
        let dir = PathBuf::from(THUMB_DIR);
        Ok(dir.join(format!("{name}.jpg")))
    }

    /// 縮圖檔(沒有就用 ffmpeg 產生); 會花一點時間, 要在 blocking thread 呼叫
    pub fn thumb(&self, rel: &str, size: Size) -> Result<PathBuf, String> {
        let out = self.thumb_path(rel, size)?;
        if out.is_file() {
            return Ok(out);
        }
        let src = self.dir().join(check(rel).ok_or("不能用這個路徑")?);
        let dir = PathBuf::from(THUMB_DIR);
        let name = out.file_stem().and_then(|s| s.to_str()).unwrap_or("t").to_string();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let tmp = dir.join(format!(".{name}.{}.jpg", std::process::id()));
        let px = size.px();
        // 小縮圖: 短邊縮到 px(方格裡裁切); 大圖: 長邊不超過 px
        let vf = match size {
            Size::Small => format!("scale={px}:{px}:force_original_aspect_ratio=increase"),
            Size::Large => format!("scale='min({px},iw)':'min({px},ih)':force_original_aspect_ratio=decrease"),
        };
        let st = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-nostdin", "-i"])
            .arg(&src)
            .args(["-vf", &vf, "-frames:v", "1", "-q:v", if matches!(size, Size::Small) { "5" } else { "3" }, "-y"])
            .arg(&tmp)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .output()
            .map_err(|e| format!("無法執行 ffmpeg: {e}"))?;
        if !st.status.success() || !tmp.is_file() {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("無法產生縮圖: {}", String::from_utf8_lossy(&st.stderr).trim()));
        }
        std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
        Ok(out)
    }
}

pub struct Photos {
    shared: Shared,
}

impl Photos {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

fn local(ts: i64) -> String {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_opt(ts, 0)
        .single()
        .map(|t| t.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

impl Plugin for Photos {
    fn name(&self) -> &str {
        "photos"
    }

    fn description(&self) -> &str {
        "相簿: photos 資料夾的照片"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("list", "列出照片(新的在前)"), ("status", "資料夾、照片數與縮圖快取")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("dir", "照片資料夾", DEFAULT_DIR.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" if !value.trim().is_empty() => {
                *self.shared.0.dir.write().unwrap() = PathBuf::from(value.trim());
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
                for p in &list {
                    ctx.info(format!("  {}  {}", local(p.taken), p.path));
                }
                ctx.info(format!("  共 {} 張", list.len()));
            }
            ["status"] => {
                let list = self.shared.list();
                let size: u64 = list.iter().map(|p| p.size).sum();
                let thumbs = std::fs::read_dir(THUMB_DIR).map(|r| r.count()).unwrap_or(0);
                ctx.info(format!("資料夾: {}", self.shared.dir().display()));
                ctx.info(format!("照片:   {} 張, {:.1} MB", list.len(), size as f64 / 1048576.0));
                ctx.info(format!("縮圖:   {thumbs} 個 ({THUMB_DIR}/)"));
            }
            _ => ctx.error("用法: 輸入 'help photos' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("相簿", "photo", "purple"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("photos")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        let mut card = Card::new().summary(format!("{} 張照片", list.len()));
        if let Some(p) = list.first() {
            card = card.table([("最新", local(p.taken)), ("最早", list.last().map(|p| local(p.taken)).unwrap_or_default())]);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_exif_time() {
        // 最小的 JPEG + APP1 Exif(big-endian, IFD0 → Exif IFD → DateTimeOriginal)
        let date = b"2025:06:08 13:33:32\0";
        let mut tiff = b"MM\0\x2a\0\0\0\x08".to_vec();
        tiff.extend([0, 1, 0x87, 0x69, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26]); // ExifIFD 指到 26
        tiff.extend([0, 0, 0, 0]);
        tiff.extend([0, 1, 0x90, 0x03, 0, 2, 0, 0, 0, 20, 0, 0, 0, 44]); // 值在 44
        tiff.extend([0, 0, 0, 0]);
        tiff.extend(date);
        let mut jpg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        let len = (2 + 6 + tiff.len()) as u16;
        jpg.extend(len.to_be_bytes());
        jpg.extend(b"Exif\0\0");
        jpg.extend(&tiff);
        jpg.extend([0xFF, 0xD9]);
        let p = std::env::temp_dir().join(format!("cng6-exif-{}.jpg", std::process::id()));
        std::fs::write(&p, &jpg).unwrap();
        assert_eq!(exif_time(&p).as_deref(), Some("2025:06:08 13:33:32"));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn paths_are_checked() {
        assert!(check("2025/a.jpg").is_some());
        assert!(check("../a.jpg").is_none());
        assert!(check(".h/a.jpg").is_none());
        assert!(check("a.txt").is_none());
    }
}
