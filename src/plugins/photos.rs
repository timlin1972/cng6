//! Photos plugin: 相簿, 瀏覽 `photos/` 資料夾(含子資料夾)裡的照片。
//!
//! - 依拍攝時間排列(JPEG 的 EXIF DateTimeOriginal, 沒有時用檔案修改時間)
//! - 縮圖(小: 列表, 大: 檢視)用 ffmpeg 產生(會依 EXIF 轉正), 存在 `photo-thumbs/`;
//!   檔名含原檔的路徑、大小、修改時間, 原檔改了會重新產生
//! - HEIC(iPhone): 瀏覽器不支援, 一律轉成 JPEG。優先用 pillow-heif(`utils/heic2jpg.py`, 內建新版 libheif;
//!   Debian 12 的 libheif 1.15 讀不了新款 iPhone 的照片), 沒有時改用 heif-convert(libheif-examples)
//! - 影片(.mov .mp4 .m4v): 拍攝時間與長度用 ffprobe 讀; 播放用轉成網頁通用的 MP4(H.264 + AAC),
//!   H.264 的只換聲音格式(很快), 其他(例如 HEVC)要整段轉檔, 在背景做, 網頁顯示進度
//! - iPhone 原況照片: 同名的照片和 .mov 合成一張, 檢視時可以播放動態
//! - 刪除是丟到資源回收桶(和檔案管理員同一個), 可以在檔案管理員還原; 原況照片的影片一起刪
//! - 地點: 照片 EXIF / 影片的 GPS, 離線找最近的城市名稱(`places`), 網頁的地圖與依地點分的相簿用
//! - 相簿: 自己建的(`albums`, 存在 photo-albums.json)
//! - 那年今日: 往年同一天拍的照片; 每天早上推播提醒(設定 memories 可以關掉)
//! - 上傳: 網頁上傳(含手機的分享選單)放到 `上傳/YYYY-MM/`
//! - 郵件: 把信裡的照片、影片存到 `郵件/YYYY-MM/`(`mail`)
//! - AI 描述: AI(Gemini)看縮圖寫的一句話描述與關鍵字, 存在 photo-ai.json, 用來搜尋(「海邊」「生日蛋糕」)

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::UNIX_EPOCH;

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::Serialize;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

pub mod albums;
pub mod dups;
pub mod mail;
pub mod places;

pub use albums::Album;

const DEFAULT_DIR: &str = crate::library_path!("photos");
/// 上傳的照片放在相簿資料夾下的這裡(再依月份分)
pub const UPLOAD_DIR: &str = "上傳";
/// AI 描述(照片路徑 → 描述)
const AI_FILE: &str = crate::data_path!("photo-ai.json");
/// 那年今日: 記錄今天推播過了沒(重開也不會再送)
const MEMORIES_FILE: &str = crate::data_path!("photo-memories.txt");
/// 那年今日幾點提醒
const MEMORIES_HOUR: u32 = 9;
pub const THUMB_DIR: &str = crate::data_path!("photo-thumbs");
const EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "heic", "heif"];
const VIDEO_EXTS: &[&str] = &["mov", "mp4", "m4v"];

fn ext_lower(name: &str) -> String {
    name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default()
}

pub fn is_video(name: &str) -> bool {
    VIDEO_EXTS.contains(&ext_lower(name).as_str())
}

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
    /// 影片
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub video: bool,
    /// 影片長度(秒)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    /// 原況照片: 動態的影片路徑
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<String>,
    /// 拍攝地點 [緯度, 經度]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gps: Option<[f64; 2]>,
    /// 拍攝地點附近的城市
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<&'static str>,
    /// AI 寫的描述(還沒描述時沒有)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    /// AI 給的關鍵字
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// AI 對一張照片的描述
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct AiDesc {
    /// 描述時檔案的修改時間(檔案改了要重新描述)
    pub mtime: i64,
    pub caption: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// AI 描述的設定與資料(存成一個檔)
#[derive(Default, Serialize, serde::Deserialize)]
struct AiIndex {
    /// 自動描述新的照片
    #[serde(default)]
    auto: bool,
    #[serde(default)]
    items: HashMap<String, AiDesc>,
}

/// 一個檔案讀到的資訊(依修改時間、大小快取)
#[derive(Clone)]
struct Meta {
    mtime: i64,
    size: u64,
    taken: i64,
    exif: bool,
    duration: Option<f64>,
    gps: Option<[f64; 2]>,
}

/// 網頁播放用的影片
pub enum WebVideo {
    Ready(PathBuf),
    /// 轉檔中(百分比)
    Working(f64),
    /// 等別的影片轉完
    Queued,
    Failed(String),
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
    cache: Mutex<HashMap<PathBuf, Meta>>,
    /// 轉檔中的影片: 輸出檔 → 進度(0~1)或錯誤
    jobs: Arc<Mutex<HashMap<PathBuf, Result<f64, String>>>>,
    /// 相簿檔案的讀寫一次一個
    albums: Mutex<()>,
    /// AI 描述
    ai: Mutex<AiIndex>,
    /// 那年今日的推播
    memories: AtomicBool,
    /// 找重複照片用的 dHash 等資料
    dups: Mutex<dups::Index>,
    /// 背景算 dHash 的進度
    dup_job: Mutex<DupJob>,
    /// 郵件(比相簿晚建立, 用 `set_mail` 放進來), 從郵件匯入照片用
    mail: std::sync::OnceLock<crate::plugins::mail::Shared>,
    /// 從郵件匯入照片的進度
    mail_import: Mutex<crate::plugins::docs::mail::MailImport>,
    /// 要顯示在 log 的訊息(警告, 內容)
    logs: Mutex<Vec<(bool, String)>>,
}

/// 背景算 dHash 的進度
#[derive(Debug, Default, Clone, Serialize)]
pub struct DupJob {
    pub running: bool,
    pub done: usize,
    pub total: usize,
    pub failed: usize,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Default for Shared {
    fn default() -> Self {
        Self::new()
    }
}

fn is_photo(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(s, _)| !s.is_empty()) && {
        let e = ext_lower(name);
        EXTS.contains(&e.as_str()) || VIDEO_EXTS.contains(&e.as_str())
    }
}

/// ffprobe 讀到的影片資訊
#[derive(Default)]
struct Probe {
    /// 拍攝時間(unix 秒)
    taken: Option<i64>,
    duration: Option<f64>,
    /// 影像編碼
    codec: String,
    gps: Option<[f64; 2]>,
}

/// ISO 6709 的位置, 例如 "+25.0330+121.5654+010.000/"
fn parse_iso6709(s: &str) -> Option<[f64; 2]> {
    let mut nums = Vec::new();
    let mut cur = String::new();
    for c in s.chars() {
        if (c == '+' || c == '-') && !cur.is_empty() {
            nums.push(cur.parse::<f64>().ok()?);
            cur.clear();
        }
        if c == '/' {
            break;
        }
        cur.push(c);
    }
    if !cur.is_empty() {
        nums.push(cur.parse::<f64>().ok()?);
    }
    valid_gps(*nums.first()?, *nums.get(1)?)
}

fn valid_gps(lat: f64, lng: f64) -> Option<[f64; 2]> {
    // (0, 0) 通常是沒有定位
    ((-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng) && (lat != 0.0 || lng != 0.0))
        .then_some([lat, lng])
}

fn probe(path: &Path) -> Option<Probe> {
    let o = std::process::Command::new("ffprobe")
        .args(["-v", "error", "-print_format", "json", "-show_entries"])
        .arg("format=duration:format_tags=creation_time,com.apple.quicktime.creationdate,com.apple.quicktime.location.ISO6709,location:stream=codec_type,codec_name")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let v: serde_json::Value = serde_json::from_slice(&o.stdout).ok()?;
    let tags = &v["format"]["tags"];
    // Apple 的有時區(拍攝地的本地時間), creation_time 是 UTC
    let taken = tags["com.apple.quicktime.creationdate"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_str(t, "%Y-%m-%dT%H:%M:%S%z").ok())
        .map(|t| t.timestamp())
        .or_else(|| {
            tags["creation_time"]
                .as_str()
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.timestamp())
                .filter(|&t| t > 0)
        });
    let duration = v["format"]["duration"].as_str().and_then(|d| d.parse().ok());
    let codec = v["streams"]
        .as_array()
        .and_then(|a| a.iter().find(|s| s["codec_type"] == "video"))
        .and_then(|s| s["codec_name"].as_str())
        .unwrap_or("")
        .to_string();
    let gps =
        tags["com.apple.quicktime.location.ISO6709"].as_str().or(tags["location"].as_str()).and_then(parse_iso6709);
    Some(Probe { taken, duration, codec, gps })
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

/// EXIF 裡用到的資訊
#[derive(Default, Debug, PartialEq)]
struct ExifInfo {
    /// 拍攝時間 "YYYY:MM:DD HH:MM:SS"(DateTimeOriginal, 沒有時用 DateTime)
    time: Option<String>,
    gps: Option<[f64; 2]>,
}

fn exif_info(path: &Path) -> Option<ExifInfo> {
    if path.to_str().is_some_and(is_heif) {
        return heif_exif(path).and_then(|t| tiff_info(&t));
    }
    use std::io::Read;
    let mut buf = vec![0u8; 256 * 1024];
    let n = std::fs::File::open(path).ok()?.read(&mut buf).ok()?;
    jpeg_exif(&buf[..n])
}

/// JPEG 開頭(前 256KB 就夠)的 EXIF
fn jpeg_exif(b: &[u8]) -> Option<ExifInfo> {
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
            return tiff_info(b.get(i + 10..i + 2 + len)?);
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
    let count = if v < 2 {
        let c = be16(o)?;
        o += 2;
        c
    } else {
        let c = be32(o)?;
        o += 4;
        c
    };
    for _ in 0..count.min(10_000) {
        let id = if v < 2 {
            let x = be16(o)?;
            o += 2;
            x
        } else {
            let x = be32(o)?;
            o += 4;
            x
        };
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

fn tiff_info(t: &[u8]) -> Option<ExifInfo> {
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
    // 度、分、秒(3 個 RATIONAL)
    let dms = |e: usize| -> Option<f64> {
        if u16_at(e + 2)? != 5 || u32_at(e + 4)? != 3 {
            return None;
        }
        let off = u32_at(e + 8)? as usize;
        let mut v = 0.0;
        for (k, div) in [1.0, 60.0, 3600.0].iter().enumerate() {
            let (n, d) = (u32_at(off + k * 8)?, u32_at(off + k * 8 + 4)?);
            if d != 0 {
                v += n as f64 / d as f64 / div;
            }
        }
        Some(v)
    };
    let ifd0 = u32_at(4)? as usize;
    let mut info = ExifInfo::default();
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
                        info.time = Some(s);
                    }
                }
            }
            0x8825 => {
                let sub = u32_at(e + 8)? as usize;
                let (mut lat, mut lng, mut south, mut west) = (None, None, false, false);
                for (tag, e) in entries(sub) {
                    match tag {
                        1 => south = t.get(e + 8) == Some(&b'S'),
                        2 => lat = dms(e),
                        3 => west = t.get(e + 8) == Some(&b'W'),
                        4 => lng = dms(e),
                        _ => {}
                    }
                }
                if let (Some(la), Some(lo)) = (lat, lng) {
                    info.gps = valid_gps(if south { -la } else { la }, if west { -lo } else { lo });
                }
            }
            _ => {}
        }
    }
    if info.time.is_none() {
        info.time = fallback;
    }
    Some(info)
}

fn parse_exif_time(s: &str) -> Option<i64> {
    let t = chrono::NaiveDateTime::parse_from_str(s, "%Y:%m:%d %H:%M:%S").ok()?;
    t.and_local_timezone(chrono::Local).earliest().map(|t| t.timestamp())
}

fn secs(t: std::io::Result<std::time::SystemTime>) -> i64 {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs() as i64)
}

impl Shared {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            dir: RwLock::new(DEFAULT_DIR.into()),
            cache: Mutex::new(HashMap::new()),
            jobs: Arc::new(Mutex::new(HashMap::new())),
            albums: Mutex::new(()),
            ai: Mutex::new(
                std::fs::read(AI_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default(),
            ),
            memories: AtomicBool::new(true),
            dups: Mutex::new(dups::Index::load(Path::new(dups::FILE))),
            dup_job: Mutex::new(DupJob::default()),
            mail: std::sync::OnceLock::new(),
            mail_import: Mutex::default(),
            logs: Mutex::default(),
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
                let video = is_video(&rel);
                let m = match cache.get(&full) {
                    Some(m) if m.mtime == mtime && m.size == size => m.clone(),
                    _ => {
                        let m = if video {
                            let p = probe(&full).unwrap_or_default();
                            Meta {
                                mtime,
                                size,
                                taken: p.taken.unwrap_or(mtime),
                                exif: p.taken.is_some(),
                                duration: p.duration,
                                gps: p.gps,
                            }
                        } else {
                            let info = exif_info(&full).unwrap_or_default();
                            let t = info.time.as_deref().and_then(parse_exif_time);
                            Meta {
                                mtime,
                                size,
                                taken: t.unwrap_or(mtime),
                                exif: t.is_some(),
                                duration: None,
                                gps: info.gps,
                            }
                        };
                        cache.insert(full.clone(), m.clone());
                        m
                    }
                };
                let place = m.gps.and_then(|[la, lo]| places::name(la, lo));
                Photo {
                    path: rel,
                    taken: m.taken,
                    exif: m.exif,
                    size,
                    mtime,
                    video,
                    duration: m.duration,
                    live: None,
                    gps: m.gps,
                    place,
                    caption: None,
                    tags: Vec::new(),
                }
            })
            .collect();
        drop(cache);
        pair_live(&mut out);
        {
            let ai = self.0.ai.lock().unwrap();
            for p in &mut out {
                if let Some(d) = ai.items.get(&p.path).filter(|d| d.mtime == p.mtime) {
                    p.caption = Some(d.caption.clone());
                    p.tags = d.tags.clone();
                }
            }
        }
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
            let mut thumbs: Vec<PathBuf> =
                [Size::Small, Size::Large].iter().filter_map(|s| self.thumb_path(rel, *s).ok()).collect();
            thumbs.extend(self.web_video_path(rel).ok());
            // 原況照片的動態影片一起刪
            let companions: Vec<String> = if is_video(rel) { Vec::new() } else { live_companions(&self.dir(), rel) };
            match crate::plugins::files::trash::trash(&full) {
                Ok(()) => {
                    ok += 1;
                    for c in companions {
                        thumbs.extend(self.web_video_path(&c).ok());
                        thumbs.extend([Size::Small, Size::Large].iter().filter_map(|s| self.thumb_path(&c, *s).ok()));
                        if let Some(cp) = check(&c) {
                            let _ = crate::plugins::files::trash::trash(&self.dir().join(cp));
                        }
                    }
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
        if ok > 0 {
            let _ = self.edit_albums(|a| Ok(a.forget(paths)));
            let mut ix = self.0.dups.lock().unwrap();
            ix.forget(paths);
            let _ = ix.save(Path::new(dups::FILE));
        }
        (ok, err)
    }

    // ------------------------------------------------------------ AI 描述

    fn save_ai(&self, ai: &AiIndex) {
        let tmp = format!("{AI_FILE}.tmp");
        if std::fs::write(&tmp, serde_json::to_vec(ai).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, AI_FILE);
        }
    }

    /// 還沒有 AI 描述(或檔案改過)的照片, 新的在前
    pub fn ai_missing(&self) -> Vec<Photo> {
        self.list().into_iter().filter(|p| p.caption.is_none()).collect()
    }

    pub fn set_ai_desc(&self, path: &str, mtime: i64, caption: &str, tags: Vec<String>) {
        let mut ai = self.0.ai.lock().unwrap();
        ai.items.insert(path.to_string(), AiDesc { mtime, caption: caption.trim().to_string(), tags });
        // 刪掉的照片不用留
        if ai.items.len().is_multiple_of(50) {
            let dir = self.dir();
            ai.items.retain(|p, _| check(p).is_some_and(|r| dir.join(r).is_file()));
        }
        self.save_ai(&ai);
    }

    /// 自動描述新照片(開始描述時打開, 停止時關掉)
    pub fn ai_auto(&self) -> bool {
        self.0.ai.lock().unwrap().auto
    }

    pub fn set_ai_auto(&self, on: bool) {
        let mut ai = self.0.ai.lock().unwrap();
        ai.auto = on;
        self.save_ai(&ai);
    }

    /// 用 AI 描述、地點、檔名搜尋(繁簡、大小寫不分; 空白分開的詞都要出現), 可以限定日期 [from, to]
    pub fn ai_search(&self, q: &str, from: Option<chrono::NaiveDate>, to: Option<chrono::NaiveDate>) -> Vec<Photo> {
        let words: Vec<String> = crate::zhfold::fold(q).split_whitespace().map(String::from).collect();
        self.list()
            .into_iter()
            .filter(|p| {
                let d = local_date(p.taken);
                from.is_none_or(|f| d.is_some_and(|d| d >= f)) && to.is_none_or(|t| d.is_some_and(|d| d <= t))
            })
            .filter(|p| {
                if words.is_empty() {
                    return true;
                }
                let hay = crate::zhfold::fold(&format!(
                    "{} {} {} {}",
                    p.caption.as_deref().unwrap_or(""),
                    p.tags.join(" "),
                    p.place.unwrap_or(""),
                    p.path
                ));
                words.iter().all(|w| hay.contains(w.as_str()))
            })
            .collect()
    }

    // ------------------------------------------------------------ 相簿

    pub fn albums(&self) -> Vec<Album> {
        let _g = self.0.albums.lock().unwrap();
        albums::Albums::load(Path::new(albums::FILE)).albums
    }

    /// 讀出相簿、修改、存回去(一次一個)
    pub fn edit_albums<T>(&self, f: impl FnOnce(&mut albums::Albums) -> Result<T, String>) -> Result<T, String> {
        let _g = self.0.albums.lock().unwrap();
        let file = Path::new(albums::FILE);
        let mut a = albums::Albums::load(file);
        let r = f(&mut a)?;
        a.save(file)?;
        Ok(r)
    }

    // ------------------------------------------------------------ 重複的照片

    /// 現在的組(不含按過「不是重複」的; 新的組在前, 組裡依拍攝時間新的在前)與還沒算 dHash 的張數
    fn dup_groups(&self) -> (Vec<Vec<Photo>>, usize) {
        let photos: Vec<Photo> = self.list().into_iter().filter(|p| !p.video).collect();
        let ix = self.0.dups.lock().unwrap();
        let mut missing = 0;
        let (mut paths, mut hashes) = (Vec::new(), Vec::new());
        for p in &photos {
            match ix.fresh(&p.path, p.mtime, p.size) {
                None => missing += 1,
                Some(e) => {
                    if let Some(h) = e.hash {
                        paths.push(p);
                        hashes.push(h);
                    }
                }
            }
        }
        let groups = dups::groups(&hashes, dups::MAX_DIST)
            .into_iter()
            .map(|g| g.into_iter().map(|i| paths[i].clone()).collect::<Vec<_>>())
            .filter(|g| !ix.is_ignored(&g.iter().map(|p| p.path.clone()).collect::<Vec<_>>()))
            .collect();
        (groups, missing)
    }

    /// 組裡還要補的資料: (照片, 要查解析度, 要算 SHA-256(組裡有一樣大小的才算, 看是不是同一個檔案))
    fn dup_needs(&self, groups: &[Vec<Photo>]) -> Vec<(Photo, bool, bool)> {
        let ix = self.0.dups.lock().unwrap();
        let mut need = Vec::new();
        for g in groups {
            for p in g {
                let Some(e) = ix.fresh(&p.path, p.mtime, p.size) else { continue };
                let same_size = g.iter().filter(|q| q.size == p.size).count() > 1;
                let (dim, sha) = (e.dim.is_none(), same_size && e.sha.is_none());
                if dim || sha {
                    need.push((p.clone(), dim, sha));
                }
            }
        }
        need
    }

    /// 看起來重複的照片。還有照片沒算過(或組裡的照片還沒查解析度)就在背景開始算, 先回傳已經有的部分。
    /// → {job: {running, done, total, failed}, missing, groups: [{items: [{path, dim?, sha?}]}]}
    pub fn dups(&self) -> serde_json::Value {
        let (groups, missing) = self.dup_groups();
        if missing > 0 || !self.dup_needs(&groups).is_empty() {
            self.start_dup_scan();
        }
        let ix = self.0.dups.lock().unwrap();
        let groups: Vec<serde_json::Value> = groups
            .iter()
            .map(|g| {
                let shas: Vec<Option<&String>> = g
                    .iter()
                    .map(|p| ix.fresh(&p.path, p.mtime, p.size).and_then(|e| e.sha.as_ref()).filter(|s| !s.is_empty()))
                    .collect();
                let items: Vec<serde_json::Value> = g
                    .iter()
                    .zip(&shas)
                    .map(|(p, sha)| {
                        let dim = ix.fresh(&p.path, p.mtime, p.size).and_then(|e| e.dim).filter(|d| d[0] > 0);
                        // 只在組裡有另一張一模一樣時才給
                        let sha = sha.filter(|s| shas.iter().filter(|x| **x == Some(*s)).count() > 1);
                        serde_json::json!({ "path": p.path, "dim": dim, "sha": sha })
                    })
                    .collect();
                serde_json::json!({ "items": items })
            })
            .collect();
        let job = self.0.dup_job.lock().unwrap().clone();
        serde_json::json!({ "job": job, "missing": missing, "groups": groups })
    }

    /// 「不是重複」: 這幾張之後不再列出(除非有新的相似照片加進來)
    pub fn dups_ignore(&self, paths: &[String]) -> Result<(), String> {
        let mut ix = self.0.dups.lock().unwrap();
        ix.ignore(paths);
        ix.save(Path::new(dups::FILE))
    }

    /// 背景算還沒算過的 dHash(一次一個, 已經在算就不再開)
    fn start_dup_scan(&self) {
        {
            let mut j = self.0.dup_job.lock().unwrap();
            if j.running {
                return;
            }
            *j = DupJob { running: true, ..DupJob::default() };
        }
        let me = self.clone();
        std::thread::spawn(move || {
            // 降低這個執行緒(和它開的 ffmpeg)的優先順序, 不要卡到網頁
            #[cfg(target_os = "linux")]
            unsafe {
                libc::setpriority(libc::PRIO_PROCESS, libc::gettid() as libc::id_t, 10);
            }
            me.dup_scan();
            me.0.dup_job.lock().unwrap().running = false;
        });
    }

    fn dup_scan(&self) {
        let photos: Vec<Photo> = self.list().into_iter().filter(|p| !p.video).collect();
        let todo: Vec<&Photo> = {
            let mut ix = self.0.dups.lock().unwrap();
            // 已經不在的照片不用留
            let now: std::collections::HashSet<&str> = photos.iter().map(|p| p.path.as_str()).collect();
            ix.items.retain(|k, _| now.contains(k.as_str()));
            photos.iter().filter(|p| ix.fresh(&p.path, p.mtime, p.size).is_none()).collect()
        };
        self.0.dup_job.lock().unwrap().total = todo.len();
        for (i, p) in todo.iter().enumerate() {
            let hash = self.thumb(&p.path, Size::Small).and_then(|t| dups::hash_file(&t));
            let mut ix = self.0.dups.lock().unwrap();
            ix.items.insert(
                p.path.clone(),
                dups::Entry { mtime: p.mtime, size: p.size, hash: hash.as_ref().ok().copied(), dim: None, sha: None },
            );
            if i % 50 == 49 || i + 1 == todo.len() {
                let _ = ix.save(Path::new(dups::FILE));
            }
            drop(ix);
            let mut j = self.0.dup_job.lock().unwrap();
            j.done = i + 1;
            if hash.is_err() {
                j.failed += 1;
            }
        }
        // 組裡的照片: 查解析度; 一樣大小的算內容的 SHA-256
        let (groups, _) = self.dup_groups();
        let need = self.dup_needs(&groups);
        self.0.dup_job.lock().unwrap().total += need.len();
        for (i, (p, dim, sha)) in need.iter().enumerate() {
            let full = check(&p.path).map(|r| self.dir().join(r));
            let d = if *dim { full.as_deref().and_then(dups::dimensions) } else { None };
            let s = if *sha { full.as_deref().and_then(dups::sha_file) } else { None };
            let mut ix = self.0.dups.lock().unwrap();
            if let Some(e) = ix.items.get_mut(&p.path).filter(|e| e.mtime == p.mtime && e.size == p.size) {
                // 查不到的記成 0×0 / 空字串, 不要每次都再查
                if *dim {
                    e.dim = Some(d.unwrap_or([0, 0]));
                }
                if *sha {
                    e.sha = Some(s.unwrap_or_default());
                }
            }
            if i % 20 == 19 || i + 1 == need.len() {
                let _ = ix.save(Path::new(dups::FILE));
            }
            drop(ix);
            self.0.dup_job.lock().unwrap().done += 1;
        }
    }

    // ------------------------------------------------------------ 那年今日

    /// 往年和 `today` 同一天(月、日)拍的照片, 新的在前
    pub fn memories(&self, today: chrono::NaiveDate) -> Vec<Photo> {
        use chrono::Datelike;
        self.list()
            .into_iter()
            .filter(|p| {
                local_date(p.taken)
                    .is_some_and(|d| d.month() == today.month() && d.day() == today.day() && d.year() < today.year())
            })
            .collect()
    }

    /// 該推播那年今日了: 過了早上 9 點、今天還沒送過、有照片 → 照片(並記下今天送過了)
    pub fn take_memories(&self, now: chrono::NaiveDateTime) -> Vec<Photo> {
        use chrono::Timelike;
        if !self.0.memories.load(Ordering::Relaxed) || now.hour() < MEMORIES_HOUR {
            return Vec::new();
        }
        let today = now.date().to_string();
        if std::fs::read_to_string(MEMORIES_FILE).is_ok_and(|s| s.trim() == today) {
            return Vec::new();
        }
        let _ = std::fs::write(MEMORIES_FILE, &today);
        self.memories(now.date())
    }

    // ------------------------------------------------------------ 上傳

    /// 上傳的照片要放的資料夾與檔名(同名時加上 -1、-2…); 檔名不合法時回傳錯誤
    pub fn upload_target(&self, name: &str, now: chrono::NaiveDate) -> Result<(PathBuf, String), String> {
        let name = name.trim();
        if name.is_empty() || name.starts_with('.') || name.contains(['/', '\\', '\0']) || name.len() > 255 {
            return Err(format!("檔名 '{name}' 不合法"));
        }
        if !is_photo(name) {
            return Err("只接受照片與影片(JPG、PNG、WebP、GIF、HEIC、MOV、MP4)".into());
        }
        let dir = self.dir().join(UPLOAD_DIR).join(now.format("%Y-%m").to_string());
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾: {e}"))?;
        let mut out = name.to_string();
        if dir.join(&out).exists() {
            let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
            out = (1..).map(|i| format!("{stem}-{i}.{ext}")).find(|n| !dir.join(n).exists()).unwrap();
        }
        Ok((dir, out))
    }

    /// 相簿裡已經有同名(不分大小寫)、同大小的檔案: 回傳它的路徑
    pub fn find_same(&self, name: &str, size: u64) -> Option<String> {
        let name = name.to_lowercase();
        let base = |p: &str| p.rsplit('/').next().unwrap_or(p).to_lowercase();
        let list = self.list();
        // 原況照片的影片不在清單裡, 另外比對
        list.iter().find(|p| p.size == size && base(&p.path) == name).map(|p| p.path.clone()).or_else(|| {
            list.iter().filter_map(|p| p.live.as_ref()).find(|l| base(l) == name).and_then(|l| {
                let f = self.dir().join(check(l)?);
                (std::fs::metadata(f).ok()?.len() == size).then(|| l.clone())
            })
        })
    }

    /// 網頁播放用的 MP4 放在哪裡(不一定已經產生)
    fn web_video_path(&self, rel: &str) -> Result<PathBuf, String> {
        let src = self.dir().join(check(rel).filter(|_| is_video(rel)).ok_or("不是影片")?);
        let meta = std::fs::metadata(&src).map_err(|_| "找不到影片".to_string())?;
        let key = format!("{}|{}|{}|web", src.display(), meta.len(), secs(meta.modified()));
        let hash = ring::digest::digest(&ring::digest::SHA256, key.as_bytes());
        let name: String = hash.as_ref()[..12].iter().map(|b| format!("{b:02x}")).collect();
        Ok(PathBuf::from(THUMB_DIR).join(format!("{name}.mp4")))
    }

    /// 網頁播放用的影片: 有就回傳; H.264 的馬上換成 AAC 聲音(很快);
    /// 其他編碼在背景轉檔(一次一個), 回傳進度。要在 blocking thread 呼叫
    pub fn web_video(&self, rel: &str) -> WebVideo {
        let out = match self.web_video_path(rel) {
            Ok(p) => p,
            Err(e) => return WebVideo::Failed(e),
        };
        if out.is_file() {
            return WebVideo::Ready(out);
        }
        let mut jobs = self.0.jobs.lock().unwrap();
        match jobs.get(&out) {
            Some(Ok(p)) => return WebVideo::Working(*p),
            Some(Err(e)) => return WebVideo::Failed(e.clone()),
            None => {}
        }
        let Some(src) = check(rel).map(|p| self.dir().join(p)) else {
            return WebVideo::Failed("不能用這個路徑".into());
        };
        let codec = probe(&src).map(|p| p.codec).unwrap_or_default();
        let _ = std::fs::create_dir_all(THUMB_DIR);
        let tmp = out.with_extension("part.mp4");
        if codec == "h264" {
            drop(jobs);
            // 影像不動(保留旋轉資訊), 聲音轉成 AAC(Chrome 不支援 MOV 裡的 PCM)
            let st = std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-nostdin", "-i"])
                .arg(&src)
                .args(["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k"])
                .args(["-movflags", "+faststart", "-y"])
                .arg(&tmp)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .output();
            return match st {
                Ok(o) if o.status.success() && std::fs::rename(&tmp, &out).is_ok() => WebVideo::Ready(out),
                Ok(o) => {
                    let _ = std::fs::remove_file(&tmp);
                    WebVideo::Failed(format!("無法轉換影片: {}", String::from_utf8_lossy(&o.stderr).trim()))
                }
                Err(e) => WebVideo::Failed(format!("無法執行 ffmpeg: {e}")),
            };
        }
        // 要整段轉檔: 一次只轉一個(Pi 上很吃 CPU)
        if jobs.values().any(std::result::Result::is_ok) {
            return WebVideo::Queued;
        }
        jobs.insert(out.clone(), Ok(0.0));
        drop(jobs);
        let duration = probe(&src).and_then(|p| p.duration).unwrap_or(0.0);
        let jobs = self.0.jobs.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let set = |v: Result<f64, String>| {
                jobs.lock().unwrap().insert(out.clone(), v);
            };
            // 長邊不超過 1280, 依旋轉資訊轉正(ffmpeg 預設)
            let child = std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-nostdin", "-i"])
                .arg(&src)
                .args(["-map", "0:v:0", "-map", "0:a:0?"])
                .args(["-vf", "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'"])
                .args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"])
                .args(["-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"])
                .args(["-progress", "pipe:1", "-nostats", "-y"])
                .arg(&tmp)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn();
            let mut child = match child {
                Ok(c) => c,
                Err(e) => return set(Err(format!("無法執行 ffmpeg: {e}"))),
            };
            if let Some(out) = child.stdout.take() {
                for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                    if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.parse::<f64>().ok())
                        && duration > 0.0
                    {
                        set(Ok((us / 1e6 / duration).clamp(0.0, 0.99)));
                    }
                }
            }
            let ok = child.wait().is_ok_and(|s| s.success());
            if ok && std::fs::rename(&tmp, &out).is_ok() {
                jobs.lock().unwrap().remove(&out);
            } else {
                let _ = std::fs::remove_file(&tmp);
                let mut err = String::new();
                if let Some(mut e) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut e, &mut err);
                }
                set(Err(format!("無法轉換影片: {}", err.trim().lines().last().unwrap_or("失敗"))));
            }
        });
        WebVideo::Working(0.0)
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
        // 暫存檔名: 同時有兩個地方做同一張縮圖(網頁、找重複)也不會寫到同一個檔
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let uniq = format!("{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));
        let tmp = dir.join(format!(".{name}.{uniq}.jpg"));
        let px = size.px();
        // 小縮圖: 短邊縮到 px(方格裡裁切); 大圖: 長邊不超過 px
        let vf = match size {
            Size::Small => format!("scale={px}:{px}:force_original_aspect_ratio=increase"),
            Size::Large => format!("scale='min({px},iw)':'min({px},ih)':force_original_aspect_ratio=decrease"),
        };
        let heif = src.to_str().is_some_and(is_heif);
        // HEIC: 先試 pillow-heif, 直接產生縮圖
        let mut pillow_err = String::new();
        if heif {
            match heic_pillow(&src, &tmp, px, matches!(size, Size::Small)) {
                Ok(()) => {
                    std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
                    return Ok(out);
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    pillow_err = e;
                }
            }
        }
        // HEIC: ffmpeg 讀不了, 先轉成 JPEG(heif-convert 會依 HEIF 的設定轉正)
        let heic_tmp = dir.join(format!(".{name}.{uniq}.heic.jpg"));
        let input = if heif {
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
                    return Err(format!("無法轉換 HEIC: {pillow_err}; 也沒有 heif-convert"));
                }
                Err(e) => return Err(format!("無法執行 heif-convert: {e}")),
                Ok(o) if !heic_tmp.is_file() => {
                    // 有好幾張圖時會寫成 <名稱>-1.jpg
                    let alt = dir.join(format!(".{name}.{uniq}.heic-1.jpg"));
                    if alt.is_file() {
                        let _ = std::fs::rename(&alt, &heic_tmp);
                    } else {
                        return Err(format!(
                            "無法轉換 HEIC: {}{}",
                            String::from_utf8_lossy(&o.stderr).trim(),
                            if pillow_err.is_empty() { String::new() } else { format!("; pillow-heif: {pillow_err}") }
                        ));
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

/// 原況照片: 同一個資料夾、同名(不分大小寫)的照片和影片合成一個(影片放到照片的 live, 不另外列出)
fn pair_live(items: &mut Vec<Photo>) {
    let key = |p: &str| p.rsplit_once('.').map_or(p, |(s, _)| s).to_lowercase();
    let videos: HashMap<String, String> =
        items.iter().filter(|p| p.video).map(|p| (key(&p.path), p.path.clone())).collect();
    let mut paired = std::collections::HashSet::new();
    for p in items.iter_mut().filter(|p| !p.video) {
        if let Some(v) = videos.get(&key(&p.path)) {
            p.live = Some(v.clone());
            paired.insert(v.clone());
        }
    }
    items.retain(|p| !paired.contains(&p.path));
}

/// 和這張照片同名的影片(原況照片的動態)
fn live_companions(dir: &Path, rel: &str) -> Vec<String> {
    let stem = rel.rsplit_once('.').map_or(rel, |(s, _)| s);
    let (parent, name) = match stem.rsplit_once('/') {
        Some((d, n)) => (dir.join(d), n.to_lowercase()),
        None => (dir.to_path_buf(), stem.to_lowercase()),
    };
    let prefix = stem.rsplit_once('/').map(|(d, _)| format!("{d}/")).unwrap_or_default();
    let Ok(rd) = std::fs::read_dir(parent) else { return Vec::new() };
    rd.flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_video(n) && n.rsplit_once('.').is_some_and(|(s, _)| s.to_lowercase() == name))
        .map(|n| format!("{prefix}{n}"))
        .collect()
}

/// pillow-heif 的 Python(venv), 見 utils/heic2jpg.py
fn heif_python() -> PathBuf {
    std::env::var_os("CNG6_HEIF_PYTHON").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/cng6/heif/bin/python")
    })
}

/// 用 pillow-heif 把 HEIC 轉成 JPEG 縮圖(cover: 短邊縮到 px; 否則長邊不超過 px)
fn heic_pillow(src: &Path, out: &Path, px: u32, cover: bool) -> Result<(), String> {
    let py = heif_python();
    if !py.is_file() {
        return Err(format!("沒有 {}(請安裝 pillow-heif, 見 utils/heic2jpg.py)", py.display()));
    }
    // 程式碼編進執行檔, 執行時寫到縮圖資料夾(不管目前目錄在哪裡都找得到)
    let script = PathBuf::from(THUMB_DIR).join(".heic2jpg.py");
    const CODE: &str = include_str!("../../utils/heic2jpg.py");
    if std::fs::read_to_string(&script).ok().as_deref() != Some(CODE) {
        // 寫到暫存檔再改名: 同時產生好幾張縮圖時, 不會讀到寫一半的檔案
        let tmp = out.with_extension("py.tmp");
        std::fs::write(&tmp, CODE).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &script).map_err(|e| e.to_string())?;
    }
    let o = std::process::Command::new(&py)
        .arg("-I")
        .arg(&script)
        .arg(src)
        .arg(out)
        .arg(px.to_string())
        .arg(if cover { "cover" } else { "fit" })
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("無法執行 {}: {e}", py.display()))?;
    if o.status.success() && out.is_file() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&o.stderr);
        Err(err.trim().lines().last().unwrap_or("失敗").to_string())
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

fn local_date(ts: i64) -> Option<chrono::NaiveDate> {
    use chrono::TimeZone;
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.date_naive())
}

fn local(ts: i64) -> String {
    use chrono::TimeZone;
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.format("%Y-%m-%d %H:%M").to_string()).unwrap_or_default()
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
        vec![
            ("list", "列出照片(新的在前)"),
            ("status", "資料夾、照片數與縮圖快取"),
            ("albums", "列出相簿(自己建的與依地點分的)"),
            ("memories", "那年今日: 往年今天拍的照片"),
            ("mail-import [query]", "把郵件裡的照片、影片存進相簿(Gmail 語法; 在背景, 不會重複存)"),
            ("mail-stop", "停止從郵件匯入照片"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("dir", "照片資料夾", DEFAULT_DIR.into()), ("memories", "那年今日每天早上推播提醒 (on/off)", "on".into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" if !value.trim().is_empty() => {
                *self.shared.0.dir.write().unwrap() = PathBuf::from(value.trim());
                Ok(())
            }
            "dir" => Err("請輸入資料夾".into()),
            "memories" => {
                let on = match value.trim() {
                    "on" | "true" | "1" => true,
                    "off" | "false" | "0" => false,
                    _ => return Err("請輸入 on 或 off".into()),
                };
                self.shared.0.memories.store(on, Ordering::Relaxed);
                Ok(())
            }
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
                let thumbs = std::fs::read_dir(THUMB_DIR).map(std::iter::Iterator::count).unwrap_or(0);
                ctx.info(format!("資料夾: {}", self.shared.dir().display()));
                ctx.info(format!("照片:   {} 張, {:.1} MB", list.len(), size as f64 / 1048576.0));
                ctx.info(format!("縮圖:   {thumbs} 個 ({THUMB_DIR}/)"));
                let gps = list.iter().filter(|p| p.gps.is_some()).count();
                ctx.info(format!("有地點: {gps} 張"));
                let m = self.shared.mail_import();
                if m.running {
                    ctx.info(format!("郵件匯入: {} / {} 封, 存了 {} 張", m.done, m.total, m.saved));
                }
            }
            ["mail-import", q @ ..] => {
                let q = q.join(" ");
                match self.shared.start_mail_import(&[], &q) {
                    Ok(p) => ctx.info(format!("開始從郵件匯入照片({}), 在背景進行", p.query)),
                    Err(e) => ctx.error(e),
                }
            }
            ["mail-stop"] => {
                self.shared.stop_mail_import();
                ctx.info("停止從郵件匯入照片");
            }
            ["albums"] => {
                for a in self.shared.albums() {
                    ctx.info(format!("  {:>4} 張  {}", a.paths.len(), a.name));
                }
                let mut by_place: HashMap<&str, usize> = HashMap::new();
                for p in self.shared.list() {
                    if let Some(pl) = p.place {
                        *by_place.entry(pl).or_default() += 1;
                    }
                }
                let mut v: Vec<_> = by_place.into_iter().collect();
                v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
                for (pl, n) in v {
                    ctx.info(format!("  {n:>4} 張  📍 {pl}"));
                }
            }
            ["memories"] => {
                let list = self.shared.memories(chrono::Local::now().date_naive());
                for p in &list {
                    ctx.info(format!("  {}  {}", local(p.taken), p.path));
                }
                ctx.info(format!("  那年今日共 {} 張", list.len()));
            }
            _ => ctx.error("用法: 輸入 'help photos' 查看"),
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
        Some(WebMeta::new("相簿", "photo", "purple"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("photos")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        let mut card = Card::new().summary(format!("{} 張照片", list.len()));
        if let Some(p) = list.first() {
            card = card
                .table([("最新", local(p.taken)), ("最早", list.last().map(|p| local(p.taken)).unwrap_or_default())]);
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
        assert_eq!(exif_info(&p).and_then(|i| i.time).as_deref(), Some("2025:06:08 13:33:32"));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn reads_heic_exif_time() {
        // heif-enc 從 IMG_8288.jpeg 產生的 HEIC(有的話才測; 測試資料不放進 Git)
        let Some(p) = std::env::var_os("CNG6_TEST_HEIC") else { return };
        assert_eq!(exif_info(Path::new(&p)).and_then(|i| i.time).as_deref(), Some("2025:06:08 16:02:11"));
    }

    #[test]
    fn reads_exif_gps() {
        // little-endian, IFD0 → GPS IFD: 北緯 25°4'43.2", 東經 121°34'30"
        let mut t = b"II\x2a\0\x08\0\0\0".to_vec();
        t.extend([1, 0, 0x25, 0x88, 4, 0, 1, 0, 0, 0, 26, 0, 0, 0]); // GPS IFD 在 26
        t.extend([0, 0, 0, 0]);
        // 26: 4 個 entry
        t.extend([4, 0]);
        t.extend([1, 0, 2, 0, 2, 0, 0, 0, b'N', 0, 0, 0]);
        t.extend([2, 0, 5, 0, 3, 0, 0, 0, 80, 0, 0, 0]); // 緯度在 80
        t.extend([3, 0, 2, 0, 2, 0, 0, 0, b'E', 0, 0, 0]);
        t.extend([4, 0, 5, 0, 3, 0, 0, 0, 104, 0, 0, 0]); // 經度在 104
        t.extend([0, 0, 0, 0]);
        assert_eq!(t.len(), 80);
        for (n, d) in [(25u32, 1u32), (4, 1), (432, 10), (121, 1), (34, 1), (30, 1)] {
            t.extend(n.to_le_bytes());
            t.extend(d.to_le_bytes());
        }
        let info = tiff_info(&t).unwrap();
        let [la, lo] = info.gps.unwrap();
        assert!((la - 25.0787).abs() < 1e-3 && (lo - 121.575).abs() < 1e-3, "{la} {lo}");
        assert_eq!(info.time, None);
        assert_eq!(parse_iso6709("+25.0330+121.5654+010.000/"), Some([25.033, 121.5654]));
        assert_eq!(parse_iso6709("-33.8688+151.2093/"), Some([-33.8688, 151.2093]));
        assert_eq!(parse_iso6709("+00.0000+000.0000/"), None);
    }

    #[test]
    fn upload_names() {
        let s = Shared::new();
        let d = std::env::temp_dir().join(format!("cng6-up-{}", std::process::id()));
        *s.0.dir.write().unwrap() = d.clone();
        let day = chrono::NaiveDate::from_ymd_opt(2026, 3, 5).unwrap();
        let (dir, n) = s.upload_target("IMG_1.HEIC", day).unwrap();
        assert_eq!((dir.clone(), n.as_str()), (d.join("上傳/2026-03"), "IMG_1.HEIC"));
        std::fs::write(dir.join("IMG_1.HEIC"), b"x").unwrap();
        assert_eq!(s.upload_target("IMG_1.HEIC", day).unwrap().1, "IMG_1-1.HEIC");
        assert_eq!(s.find_same("img_1.heic", 1).as_deref(), Some("上傳/2026-03/IMG_1.HEIC"));
        assert_eq!(s.find_same("img_1.heic", 2), None);
        assert!(s.upload_target("../a.jpg", day).is_err());
        assert!(s.upload_target(".a.jpg", day).is_err());
        assert!(s.upload_target("a.txt", day).is_err());
        let _ = std::fs::remove_dir_all(&d);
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
