//! 影片庫: 掃描資料夾、讀取影片資訊(ffprobe)、配對縮圖與字幕。
//!
//! 檔案命名(和 yt-dlp 下載的一致):
//! - 影片: `<名稱>.mp4|m4v|webm|mkv|mov`
//! - 縮圖: `<名稱>.jpg|jpeg|png|webp`
//! - 字幕: `<名稱>.<語言>.vtt|srt` 或 `<名稱>.vtt|srt`
//! - 播放清單: `<清單名稱>.m3u8`
//! - 子資料夾(最多 MAX_DEPTH 層)裡的影片也算, 用相對路徑當識別

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;

use crate::plugins::media::{COVER_EXT, ext_of, is_safe_name, stem, sub_key};

pub const VIDEO_EXT: &[&str] = &["mp4", "m4v", "webm", "mkv", "mov"];
const SUB_EXT: &[&str] = &["vtt", "srt"];
const MAX_DEPTH: usize = 4;

pub fn is_video(name: &str) -> bool {
    ext_of(name).is_some_and(|e| VIDEO_EXT.contains(&e.as_str()))
}

/// 瀏覽器用的 Content-Type
pub fn mime(name: &str) -> Option<&'static str> {
    match ext_of(name).as_deref() {
        Some("mp4" | "m4v") => Some("video/mp4"),
        Some("webm") => Some("video/webm"),
        Some("mkv") => Some("video/x-matroska"),
        Some("mov") => Some("video/quicktime"),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Sub {
    pub file: String,
    /// 語言代碼, 例如 zh-TW; 沒有標示時為空
    pub lang: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Video {
    /// 相對路徑(當作識別)
    pub file: String,
    pub title: String,
    /// 頻道(yt-dlp 寫在 artist 標籤)
    pub channel: String,
    /// 上傳日期 YYYYMMDD(yt-dlp 寫在 date 標籤), 沒有時為空
    pub date: String,
    /// 秒
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    /// 影像編碼: h264 / vp9 / av1 / hevc…
    pub vcodec: String,
    pub size: u64,
    /// 檔案修改時間(unix 秒), 當作加入時間
    pub mtime: i64,
    pub thumb: Option<String>,
    pub subs: Vec<Sub>,
}

/// ffprobe 讀出的資訊(要開一個程式, 比較慢; 依修改時間快取)
#[derive(Clone, Default)]
struct Meta {
    mtime: Option<SystemTime>,
    size: u64,
    channel: String,
    date: String,
    duration: f64,
    width: u32,
    height: u32,
    vcodec: String,
}

#[derive(Default)]
pub struct Cache(Mutex<HashMap<PathBuf, Meta>>);

fn probe(path: &Path) -> Meta {
    let mut m = Meta::default();
    let out = std::process::Command::new("ffprobe")
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .stdin(std::process::Stdio::null())
        .output();
    let Ok(out) = out else { return m };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else { return m };
    parse_probe(&v, &mut m);
    m
}

fn parse_probe(v: &serde_json::Value, m: &mut Meta) {
    let s = |x: &serde_json::Value| x.as_str().unwrap_or("").trim().to_string();
    let fmt = &v["format"];
    m.duration = s(&fmt["duration"]).parse().unwrap_or(0.0);
    // 標籤名稱有的大寫(mkv)、有的小寫(mp4)
    if let Some(tags) = fmt["tags"].as_object() {
        let tag = |k: &str| tags.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map(|(_, v)| s(v)).unwrap_or_default();
        m.channel = tag("artist");
        m.date = tag("date").chars().filter(char::is_ascii_digit).take(8).collect();
    }
    if let Some(st) = v["streams"].as_array().and_then(|a| {
        a.iter().find(|x| x["codec_type"] == "video" && x["disposition"]["attached_pic"].as_i64() != Some(1))
    }) {
        m.vcodec = s(&st["codec_name"]);
        m.width = st["width"].as_u64().unwrap_or(0) as u32;
        m.height = st["height"].as_u64().unwrap_or(0) as u32;
    }
}

impl Cache {
    /// 掃描資料夾(含子資料夾), 回傳新加入的在前面的影片。
    /// probe = false 時沒有快取的影片不讀資訊(很快, 只用來算數量與大小)
    pub fn scan(&self, dir: &Path, probe: bool) -> Vec<Video> {
        let mut out = Vec::new();
        self.scan_dir(dir, "", 0, probe, &mut out);
        if probe {
            self.0.lock().unwrap().retain(|p, _| p.exists());
        }
        out.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.file.cmp(&b.file)));
        out
    }

    fn scan_dir(&self, dir: &Path, prefix: &str, depth: usize, do_probe: bool, out: &mut Vec<Video>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut videos = Vec::new();
        let mut others: Vec<String> = Vec::new();
        for e in entries.flatten() {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if !is_safe_name(&name) {
                continue;
            }
            let Ok(md) = e.metadata() else { continue };
            if md.is_dir() {
                if depth < MAX_DEPTH {
                    self.scan_dir(&e.path(), &format!("{prefix}{name}/"), depth + 1, do_probe, out);
                }
            } else if md.is_file() {
                // 下載到一半的檔案(xxx.f137.mp4、xxx.mp4.part)不算
                if is_video(&name) && !is_partial(&name) {
                    videos.push((name, md));
                } else {
                    others.push(name);
                }
            }
        }
        let mut thumbs: HashMap<&str, &str> = HashMap::new();
        let mut subs: HashMap<&str, Vec<Sub>> = HashMap::new();
        for name in &others {
            let Some(ext) = ext_of(name) else { continue };
            let base = stem(name);
            if COVER_EXT.contains(&ext.as_str()) {
                thumbs.entry(base).or_insert(name);
            } else if SUB_EXT.contains(&ext.as_str()) {
                let (key, lang) = sub_key(base);
                subs.entry(key).or_default().push(Sub { file: format!("{prefix}{name}"), lang });
            }
        }
        for (name, md) in videos {
            let path = dir.join(&name);
            let mtime = md.modified().ok();
            let cached = self.0.lock().unwrap().get(&path).filter(|m| m.mtime == mtime && m.size == md.len()).cloned();
            let meta = match cached {
                Some(m) => m,
                None if do_probe => {
                    let mut m = probe(&path);
                    m.mtime = mtime;
                    m.size = md.len();
                    self.0.lock().unwrap().insert(path, m.clone());
                    m
                }
                None => Meta { size: md.len(), ..Meta::default() },
            };
            let base = stem(&name);
            let mut s = subs.get(base).cloned().unwrap_or_default();
            // 字幕依語言排序; 同一個語言 vtt 優先(瀏覽器直接用)
            s.sort_by(|a, b| a.lang.cmp(&b.lang).then_with(|| b.file.ends_with(".vtt").cmp(&a.file.ends_with(".vtt"))));
            s.dedup_by(|b, a| a.lang == b.lang);
            out.push(Video {
                title: base.to_string(),
                channel: meta.channel,
                date: meta.date,
                duration: meta.duration,
                width: meta.width,
                height: meta.height,
                vcodec: meta.vcodec,
                size: md.len(),
                mtime: mtime
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_secs() as i64),
                thumb: thumbs.get(base).map(|t| format!("{prefix}{t}")),
                subs: s,
                file: format!("{prefix}{name}"),
            });
        }
    }
}

/// yt-dlp 下載中的暫存檔: `xxx.f137.mp4`(還沒合併的影像/聲音)、`xxx.temp.mp4`
fn is_partial(name: &str) -> bool {
    let base = stem(name);
    base.ends_with(".temp")
        || base.rsplit_once('.').is_some_and(|(_, f)| {
            f.strip_prefix('f').is_some_and(|r| {
                r.starts_with(|c: char| c.is_ascii_digit()) && r.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            })
        })
}

/// srt 字幕轉成 WebVTT(瀏覽器的 <track> 只吃 vtt): 加上檔頭, 時間的逗號換成點
pub fn srt_to_vtt(srt: &str) -> String {
    let srt = srt.trim_start_matches('\u{feff}');
    let mut out = String::from("WEBVTT\n\n");
    for line in srt.lines() {
        if line.contains("-->") {
            out.push_str(&line.replace(',', "."));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_pairs_thumbs_and_subs() {
        let dir = std::env::temp_dir().join(format!("cng6-video-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("旅行")).unwrap();
        for f in [
            "A.mp4",
            "A.jpg",
            "A.zh-TW.vtt",
            "A.zh-TW.srt",
            "A.en.vtt",
            "B.f137.mp4",
            "C.temp.mp4",
            "旅行/D.webm",
            "旅行/D.webp",
            "notes.txt",
        ] {
            std::fs::write(dir.join(f), b"x").unwrap();
        }
        let vids = Cache::default().scan(&dir, false);
        let mut files: Vec<_> = vids.iter().map(|v| v.file.as_str()).collect();
        files.sort_unstable();
        assert_eq!(files, ["A.mp4", "旅行/D.webm"]);
        let a = vids.iter().find(|v| v.file == "A.mp4").unwrap();
        assert_eq!(a.thumb.as_deref(), Some("A.jpg"));
        let subs: Vec<_> = a.subs.iter().map(|s| s.file.as_str()).collect();
        assert_eq!(subs, ["A.en.vtt", "A.zh-TW.vtt"]);
        let d = vids.iter().find(|v| v.file == "旅行/D.webm").unwrap();
        assert_eq!((d.title.as_str(), d.thumb.as_deref()), ("D", Some("旅行/D.webp")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn probe_json() {
        let v = serde_json::json!({
            "streams": [
                {"codec_type": "video", "codec_name": "mjpeg", "width": 1280, "height": 720, "disposition": {"attached_pic": 1}},
                {"codec_type": "video", "codec_name": "vp9", "width": 3840, "height": 2160, "disposition": {"attached_pic": 0}},
                {"codec_type": "audio", "codec_name": "aac"}
            ],
            "format": {"duration": "634.5", "tags": {"ARTIST": "某頻道", "date": "20240131"}}
        });
        let mut m = Meta::default();
        parse_probe(&v, &mut m);
        assert_eq!((m.vcodec.as_str(), m.width, m.height), ("vp9", 3840, 2160));
        assert_eq!((m.channel.as_str(), m.date.as_str(), m.duration), ("某頻道", "20240131", 634.5));
    }

    #[test]
    fn srt_conversion() {
        let v = srt_to_vtt("\u{feff}1\n00:00:01,500 --> 00:00:03,000\n你好, 世界\n");
        assert_eq!(v, "WEBVTT\n\n1\n00:00:01.500 --> 00:00:03.000\n你好, 世界\n");
    }

    #[test]
    fn partial_files() {
        assert!(is_partial("x.f137.mp4") && is_partial("x.f251-drc.webm") && is_partial("x.temp.mp4"));
        assert!(!is_partial("x.mp4") && !is_partial("x.final.mp4") && !is_partial("f1.mp4"));
    }
}
