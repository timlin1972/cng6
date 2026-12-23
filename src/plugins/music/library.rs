//! 音樂庫: 掃描資料夾、讀取曲目資訊、配對封面與歌詞、播放清單。
//!
//! 檔案命名(和 yt-dlp 下載的一致):
//! - 音樂: `<名稱>.mp3|m4a|opus|flac|ogg|wav|webm`
//! - 封面: `<名稱>.jpg|jpeg|png|webp`(沒有時用檔案內嵌的封面)
//! - 歌詞: `<名稱>.<語言>.srt|lrc|vtt` 或 `<名稱>.srt|lrc|vtt`
//! - 播放清單: `<清單名稱>.m3u8`, 一行一個檔名
//! - 子資料夾(最多 MAX_DEPTH 層)裡的歌也算, 用相對路徑當識別(例如 `一把青/歌.mp3`);
//!   封面、歌詞在同一個資料夾裡配對

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use lofty::prelude::*;
use serde::Serialize;

// 檔名檢查、播放清單和影片共用
use crate::plugins::media::{COVER_EXT, SUB_EXT as LYRICS_EXT, ext_of, stem, sub_key};
pub use crate::plugins::media::{
    is_playlist_name, is_safe_name, is_safe_path, playlist_path, playlists, split_path, write_playlist,
};

pub const AUDIO_EXT: &[&str] = &["mp3", "m4a", "opus", "flac", "ogg", "oga", "wav", "webm", "aac"];
/// 往下找幾層子資料夾
const MAX_DEPTH: usize = 4;

pub fn is_audio(name: &str) -> bool {
    ext_of(name).is_some_and(|e| AUDIO_EXT.contains(&e.as_str()))
}

/// 一首歌的歌詞檔
#[derive(Debug, Clone, Serialize)]
pub struct Lyrics {
    pub file: String,
    /// 語言代碼, 例如 zh-TW; 沒有標示時為空
    pub lang: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Track {
    /// 檔名(在資料夾中唯一, 當作識別)
    pub file: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    /// 秒
    pub duration: f64,
    pub size: u64,
    /// 封面: 封面檔名; 只有內嵌封面時為 "embedded"; 沒有封面時為 None
    pub cover: Option<String>,
    pub lyrics: Vec<Lyrics>,
}

/// 從音樂檔讀出的資訊(讀檔比較慢, 依修改時間快取)
#[derive(Clone)]
struct Meta {
    mtime: SystemTime,
    size: u64,
    title: String,
    artist: String,
    album: String,
    duration: f64,
    embedded_cover: bool,
}

#[derive(Default)]
pub struct Cache(Mutex<HashMap<PathBuf, Meta>>);

fn read_meta(path: &Path, mtime: SystemTime, size: u64) -> Meta {
    let mut meta = Meta {
        mtime,
        size,
        title: String::new(),
        artist: String::new(),
        album: String::new(),
        duration: 0.0,
        embedded_cover: false,
    };
    if let Ok(file) = lofty::read_from_path(path) {
        meta.duration = file.properties().duration().as_secs_f64();
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            meta.title = tag.title().map(|s| s.trim().to_string()).unwrap_or_default();
            meta.artist = tag.artist().map(|s| s.trim().to_string()).unwrap_or_default();
            meta.album = tag.album().map(|s| s.trim().to_string()).unwrap_or_default();
            meta.embedded_cover = !tag.pictures().is_empty();
        }
    }
    meta
}

impl Cache {
    /// 掃描資料夾(含子資料夾), 回傳依路徑排序的曲目
    pub fn scan(&self, dir: &Path) -> Vec<Track> {
        let mut tracks = Vec::new();
        self.scan_dir(dir, "", 0, &mut tracks);
        // 刪掉的檔案不必留在快取
        self.0.lock().unwrap().retain(|p, _| p.exists());
        tracks.sort_by_key(|t| t.file.to_lowercase());
        tracks
    }

    /// 掃描一個資料夾; prefix 是它相對於音樂資料夾的路徑("" 或 "a/b/")
    fn scan_dir(&self, dir: &Path, prefix: &str, depth: usize, out: &mut Vec<Track>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut audio = Vec::new();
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
                    self.scan_dir(&e.path(), &format!("{prefix}{name}/"), depth + 1, out);
                }
                continue;
            }
            if !md.is_file() {
                continue;
            }
            if is_audio(&name) {
                audio.push((name, md));
            } else {
                others.push(name);
            }
        }

        // 封面與歌詞依「名稱」分組
        let mut covers: HashMap<&str, &str> = HashMap::new();
        let mut lyrics: HashMap<&str, Vec<Lyrics>> = HashMap::new();
        for name in &others {
            let Some(ext) = ext_of(name) else { continue };
            let base = stem(name);
            if COVER_EXT.contains(&ext.as_str()) {
                covers.entry(base).or_insert(name);
            } else if LYRICS_EXT.contains(&ext.as_str()) {
                // <名稱>.<語言>.srt 或 <名稱>.srt
                let (key, lang) = sub_key(base);
                lyrics.entry(key).or_default().push(Lyrics { file: format!("{prefix}{name}"), lang });
            }
        }

        let mut cache = self.0.lock().unwrap();
        let tracks = audio.into_iter().map(|(name, md)| {
            let path = dir.join(&name);
            let mtime = md.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let meta = match cache.get(&path) {
                Some(m) if m.mtime == mtime && m.size == md.len() => m.clone(),
                _ => {
                    let m = read_meta(&path, mtime, md.len());
                    cache.insert(path, m.clone());
                    m
                }
            };
            let base = stem(&name);
            let cover = covers
                .get(base)
                .map(|c| format!("{prefix}{c}"))
                .or_else(|| meta.embedded_cover.then(|| "embedded".to_string()));
            let mut ly = lyrics.get(base).cloned().unwrap_or_default();
            ly.sort_by(|a, b| a.lang.cmp(&b.lang));
            Track {
                title: if meta.title.is_empty() { base.to_string() } else { meta.title.clone() },
                artist: meta.artist.clone(),
                album: meta.album.clone(),
                duration: meta.duration,
                size: meta.size,
                cover,
                lyrics: ly,
                file: format!("{prefix}{name}"),
            }
        });
        out.extend(tracks);
    }
}

/// 可以修改的標籤欄位
pub const TAG_FIELDS: &[(&str, &str)] = &[("title", "歌名"), ("artist", "歌手"), ("album", "專輯")];

/// 修改音樂檔的標籤(歌名、歌手、專輯); value 是空字串時清除該欄位。
/// 其他標籤與內嵌封面保持不變。
pub fn set_tag(path: &Path, field: &str, value: &str) -> Result<(), String> {
    use lofty::config::WriteOptions;
    use lofty::tag::Tag;

    let mut file = lofty::read_from_path(path).map_err(|e| format!("無法讀取標籤: {e}"))?;
    let primary = file.primary_tag_type();
    // 沒有主要標籤(例如只有 ID3v1 的 mp3): 先複製現有的標籤, 不然其他欄位會不見
    if file.primary_tag().is_none() {
        let mut tag = file.first_tag().cloned().unwrap_or_else(|| Tag::new(primary));
        tag.re_map(primary);
        file.insert_tag(tag);
    }
    let tag = file.primary_tag_mut().ok_or("這個格式不支援寫入標籤")?;
    let value = value.trim().to_string();
    match (field, value.is_empty()) {
        ("title", true) => tag.remove_title(),
        ("title", false) => tag.set_title(value),
        ("artist", true) => tag.remove_artist(),
        ("artist", false) => tag.set_artist(value),
        ("album", true) => tag.remove_album(),
        ("album", false) => tag.set_album(value),
        _ => {
            return Err(format!("不能修改的欄位 '{field}', 可用 title / artist / album"));
        }
    }
    tag.save_to_path(path, WriteOptions::default()).map_err(|e| format!("無法寫入標籤: {e}"))
}

/// 內嵌封面 (資料, MIME)
pub fn embedded_cover(path: &Path) -> Option<(Vec<u8>, String)> {
    let file = lofty::read_from_path(path).ok()?;
    let tag = file.primary_tag().or_else(|| file.first_tag())?;
    let pic = tag.pictures().first()?;
    let mime = pic.mime_type().map(|m| m.as_str().to_string()).unwrap_or_else(|| "image/jpeg".into());
    Some((pic.data().to_vec(), mime))
}

/// 刪除一首歌與它的封面、歌詞檔(file 是相對路徑), 回傳刪除的檔案
pub fn delete_track(root: &Path, file: &str) -> std::io::Result<Vec<String>> {
    crate::plugins::media::delete_media(root, file, AUDIO_EXT)
}

/// 歌曲改檔名(封面與歌詞一起改名, 播放清單裡的也換掉), 回傳新的相對路徑
pub fn rename_track(root: &Path, rel: &str, new_name: &str) -> Result<String, String> {
    crate::plugins::media::rename_media(root, rel, new_name, AUDIO_EXT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_pairs_sidecars() {
        let dir = std::env::temp_dir().join(format!("cng6-music-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["A song.mp3", "A song.jpg", "A song.zh-TW.srt", "A song.en.srt", "B.flac", "B.lrc", "notes.txt"] {
            std::fs::write(dir.join(f), b"x").unwrap();
        }
        let tracks = Cache::default().scan(&dir);
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].file, "A song.mp3");
        assert_eq!(tracks[0].title, "A song");
        assert_eq!(tracks[0].cover.as_deref(), Some("A song.jpg"));
        let langs: Vec<_> = tracks[0].lyrics.iter().map(|l| l.lang.as_str()).collect();
        assert_eq!(langs, ["en", "zh-TW"]);
        assert_eq!(tracks[1].lyrics[0].lang, "");

        let removed = delete_track(&dir, "A song.mp3").unwrap();
        assert_eq!(removed.len(), 4);
        assert!(dir.join("notes.txt").exists());

        write_playlist(&dir, "最愛", &["B.flac".into()]).unwrap();
        // 改檔名: 歌詞、封面一起改, 播放清單跟著換
        std::fs::write(dir.join("B.jpg"), b"x").unwrap();
        std::fs::write(dir.join("B.en.srt"), b"x").unwrap();
        assert_eq!(rename_track(&dir, "B.flac", "新的 名字").unwrap(), "新的 名字.flac");
        for f in ["新的 名字.flac", "新的 名字.jpg", "新的 名字.lrc", "新的 名字.en.srt"] {
            assert!(dir.join(f).exists(), "{f}");
        }
        assert!(!dir.join("B.jpg").exists());
        assert_eq!(playlists(&dir)["最愛"], ["新的 名字.flac"]);
        std::fs::write(dir.join("C.flac"), b"x").unwrap();
        assert!(rename_track(&dir, "C.flac", "新的 名字").is_err());
        assert!(rename_track(&dir, "C.flac", "a/b").is_err());
        assert_eq!(rename_track(&dir, "新的 名字.flac", "B.flac").unwrap(), "B.flac");
        assert_eq!(playlists(&dir)["最愛"], ["B.flac"]);
        // 不是真的音樂檔: 寫標籤要回報錯誤, 不能 panic
        assert!(set_tag(&dir.join("B.flac"), "artist", "X").is_err());
        assert_eq!(playlists(&dir)["最愛"], ["B.flac"]);

        // 子資料夾: 路徑當識別, 封面歌詞在同一個資料夾配對; 隱藏資料夾不算
        std::fs::create_dir_all(dir.join("一把青/內")).unwrap();
        std::fs::create_dir_all(dir.join(".hidden")).unwrap();
        for f in ["一把青/D.mp3", "一把青/D.jpg", "一把青/D.lrc", "一把青/內/E.mp3", ".hidden/F.mp3", "D.jpg"]
        {
            std::fs::write(dir.join(f), b"x").unwrap();
        }
        let tracks = Cache::default().scan(&dir);
        let files: Vec<_> = tracks.iter().map(|t| t.file.as_str()).collect();
        assert_eq!(files, ["B.flac", "C.flac", "一把青/D.mp3", "一把青/內/E.mp3"]);
        let d = &tracks[2];
        assert_eq!(
            (d.title.as_str(), d.cover.as_deref(), d.lyrics[0].file.as_str()),
            ("D", Some("一把青/D.jpg"), "一把青/D.lrc")
        );
        write_playlist(&dir, "最愛", &["B.flac".into(), "一把青/D.mp3".into()]).unwrap();
        assert_eq!(playlists(&dir)["最愛"], ["B.flac", "一把青/D.mp3"]);
        assert_eq!(rename_track(&dir, "一把青/D.mp3", "新D").unwrap(), "一把青/新D.mp3");
        assert!(dir.join("一把青/新D.lrc").exists() && dir.join("D.jpg").exists());
        assert_eq!(playlists(&dir)["最愛"], ["B.flac", "一把青/新D.mp3"]);
        let removed = delete_track(&dir, "一把青/新D.mp3").unwrap();
        assert_eq!(removed.len(), 3, "{removed:?}");
        assert!(dir.join("D.jpg").exists());
        assert!(
            is_safe_path("a/b.mp3")
                && !is_safe_path("../a.mp3")
                && !is_safe_path("a/.h/b.mp3")
                && !is_safe_path("/a.mp3")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
