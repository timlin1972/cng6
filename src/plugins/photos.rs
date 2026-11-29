//! Photos plugin: 相簿, 瀏覽 `photos/` 資料夾(含子資料夾)裡的照片。
//!
//! - 依拍攝時間排列(JPEG 的 EXIF DateTimeOriginal, 沒有時用檔案修改時間)
//! - 縮圖(小: 列表, 大: 檢視)用 ffmpeg 產生(會依 EXIF 轉正), 存在 `photo-thumbs/`;
//!   檔名含原檔的路徑、大小、修改時間, 原檔改了會重新產生
//! - HEIC(iPhone): 先用 heif-convert(libheif-examples)轉成 JPEG 再縮圖; 瀏覽器不支援 HEIC, 檢視都用 JPEG
//! - 刪除是丟到資源回收桶(和檔案管理員同一個), 可以在檔案管理員還原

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
const EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "heic", "heif"];

fn is_heif(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, e)| matches!(e.to_ascii_lowercase().as_str(), "heic" | "heif"))
}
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

/// 拍攝時間 "YYYY:MM:DD HH:MM:SS"(DateTimeOriginal, 沒有時用 DateTime)
fn exif_time(path: &Path) -> Option<String> {
    if path.to_str().is_some_and(is_heif) {
        return heif_exif(path).and_then(|t| tiff_time(&t));
    }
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

/// HEIF(ISO BMFF): meta → iinf 找 Exif 項目, iloc 找它在檔案裡的位置, 回傳 TIFF 資料
fn heif_exif(path: &Path) -> Option<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let mut head = vec![0u8; 512 * 1024];
    let n = f.read(&mut head).ok()?;
    let b = &head[..n];
    let be16 = |o: usize| b.get(o..o + 2).map(|x| u16::from_be_bytes([x[0], x[1]]) as u64);
    let be32 = |o: usize| b.get(o..o + 4).map(|x| u32::from_be_bytes([x[0], x[1], x[2], x[3]]) as u64);
    let be = |o: usize, size: usize| -> Option<u64> {
        match size {
            0 => Some(0),
            2 => be16(o),
            4 => be32(o),
            8 => Some((be32(o)? << 32) | be32(o + 4)?),
            _ => None,
        }
    };
    // 一層 box: (type, 內容開始, 結束)
    let boxes = |start: usize, end: usize| -> Vec<(&[u8], usize, usize)> {
        let mut out = Vec::new();
        let mut o = start;
        while o + 8 <= end {
            let Some(size) = be32(o) else { break };
            let (hdr, size) = if size == 1 { (16, be(o + 8, 8).unwrap_or(0) as usize) } else { (8, size as usize) };
            let size = if size == 0 { end - o } else { size };
            if size < hdr || o + size > end {
                break;
            }
            out.push((&b[o + 4..o + 8], o + hdr, o + size));
            o += size;
        }
        out
    };
    let (_, ms, me) = boxes(0, b.len()).into_iter().find(|x| x.0 == b"meta")?;
    let children = boxes(ms + 4, me);
    // iinf: 找 item_type 是 Exif 的 item_ID
    let (_, is, ie) = *children.iter().find(|x| x.0 == b"iinf")?;
    let v = b[is];
    let first = is + 4 + if v == 0 { 2 } else { 4 };
    let exif_id = boxes(first, ie).into_iter().filter(|x| x.0 == b"infe").find_map(|(_, s, _)| {
        let v = b[s];
        let (id, o) = match v {
            2 => (be16(s + 4)?, s + 6),
            3 => (be32(s + 4)?, s + 8),
            _ => return None,
        };
        (b.get(o + 2..o + 6)? == b"Exif").then_some(id)
    })?;
    // iloc: 那個項目的位置
    let (_, ls, _) = *children.iter().find(|x| x.0 == b"iloc")?;
    let v = b[ls];
    let mut o = ls + 4;
    let (off_size, len_size) = ((b[o] >> 4) as usize, (b[o] & 15) as usize);
    let (base_size, idx_size) = ((b[o + 1] >> 4) as usize, if v >= 1 { (b[o + 1] & 15) as usize } else { 0 });
    o += 2;
    let count = if v < 2 { let c = be16(o)?; o += 2; c } else { let c = be32(o)?; o += 4; c };
    for _ in 0..count.min(10_000) {
        let id = if v < 2 { let x = be16(o)?; o += 2; x } else { let x = be32(o)?; o += 4; x };
        if v >= 1 {
            o += 2;
        }
        o += 2; // data_reference_index
        let base = be(o, base_size)?;
        o += base_size;
        let extents = be16(o)?;
        o += 2;
        let mut first = None;
        for _ in 0..extents {
            o += idx_size;
            let eo = be(o, off_size)?;
            o += off_size;
            let el = be(o, len_size)?;
            o += len_size;
            first.get_or_insert((eo, el));
        }
        if id == exif_id {
            let (eo, el) = first?;
            if !(8..=4 * 1024 * 1024).contains(&el) {
                return None;
            }
            let mut data = vec![0u8; el as usize];
            f.seek(SeekFrom::Start(base + eo)).ok()?;
            f.read_exact(&mut data).ok()?;
            // 前 4 bytes 是到 TIFF 開頭的距離(通常跳過 "Exif\0\0")
            let skip = u32::from_be_bytes(data[..4].try_into().ok()?) as usize;
            return data.get(4 + skip..).map(<[u8]>::to_vec);
        }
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

    /// 丟到資源回收桶(可以在檔案管理員還原), 一併刪掉縮圖。回傳成功的數量與第一個錯誤
    pub fn delete(&self, paths: &[String]) -> (usize, Option<String>) {
        let mut ok = 0;
        let mut err = None;
        for rel in paths {
            let Some(p) = check(rel) else {
                err.get_or_insert(format!("不能用這個路徑: {rel}"));
                continue;
            };
            let full = self.dir().join(p);
            if !full.is_file() {
                err.get_or_insert(format!("找不到 {rel}"));
                continue;
            }
            let thumbs: Vec<PathBuf> = [Size::Small, Size::Large].iter().filter_map(|s| self.thumb_path(rel, *s).ok()).collect();
            match crate::plugins::files::trash::trash(&full) {
                Ok(()) => {
                    ok += 1;
                    for t in thumbs {
                        let _ = std::fs::remove_file(t);
                    }
                    self.0.cache.lock().unwrap().remove(&full);
                }
                Err(e) => {
                    err.get_or_insert(format!("{rel}: {e}"));
                }
            }
        }
        (ok, err)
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
        // HEIC: ffmpeg 讀不了, 先轉成 JPEG(heif-convert 會依 HEIF 的設定轉正)
        let heic_tmp = dir.join(format!(".{name}.{}.heic.jpg", std::process::id()));
        let input = if src.to_str().is_some_and(is_heif) {
            let r = std::process::Command::new("heif-convert")
                .args(["-q", "92"])
                .arg(&src)
                .arg(&heic_tmp)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .output();
            match r {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Err("HEIC 需要 heif-convert(sudo apt install libheif-examples)".into());
                }
                Err(e) => return Err(format!("無法執行 heif-convert: {e}")),
                Ok(o) if !heic_tmp.is_file() => {
                    // 有好幾張圖時會寫成 <名稱>-1.jpg
                    let alt = dir.join(format!(".{name}.{}.heic-1.jpg", std::process::id()));
                    if alt.is_file() {
                        let _ = std::fs::rename(&alt, &heic_tmp);
                    } else {
                        return Err(format!("無法轉換 HEIC: {}", String::from_utf8_lossy(&o.stderr).trim()));
                    }
                }
                Ok(_) => {}
            }
            heic_tmp.clone()
        } else {
            src.clone()
        };
        // HEIC 轉出來的已經轉正, 但 EXIF 的方向標記還在: 不要再轉一次
        let mut cmd = std::process::Command::new("ffmpeg");
        cmd.args(["-v", "error", "-nostdin"]);
        if input == heic_tmp {
            cmd.arg("-noautorotate");
        }
        let st = cmd
            .arg("-i")
            .arg(&input)
            .args(["-vf", &vf, "-frames:v", "1", "-q:v", if matches!(size, Size::Small) { "5" } else { "3" }, "-y"])
            .arg(&tmp)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .output();
        let _ = std::fs::remove_file(&heic_tmp);
        let st = st.map_err(|e| format!("無法執行 ffmpeg: {e}"))?;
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
    fn reads_heic_exif_time() {
        // heif-enc 從 IMG_8288.jpeg 產生的 HEIC(有的話才測; 測試資料不放進 Git)
        let Some(p) = std::env::var_os("CNG6_TEST_HEIC") else { return };
        assert_eq!(exif_time(Path::new(&p)).as_deref(), Some("2025:06:08 16:02:11"));
    }

    #[test]
    fn paths_are_checked() {
        assert!(check("2025/a.jpg").is_some());
        assert!(check("../a.jpg").is_none());
        assert!(check(".h/a.jpg").is_none());
        assert!(check("a.txt").is_none());
        assert!(check("IMG_1.HEIC").is_some());
    }
}
