//! Video plugin: 管理 `library/videos/` 的影片、從 YouTube 下載、播放清單、看到哪裡。
//!
//! 播放只在網頁上(PC 與手機), 這裡負責影片資訊、下載與檔案管理;
//! 網頁伺服器透過 [`Shared`] 讀取影片、縮圖、字幕與下載進度。
//!
//! 下載用 yt-dlp: 解析度最高的影像 + 聲音, 合併成 mp4(不重新編碼)。
//! 同樣的解析度優先選 H.264 與 AAC(iPhone 等裝置都能播), 沒有時才用 VP9 / AV1;
//! 優先選一般動態範圍(SDR), HDR 在一般螢幕上顏色會不對。
//! 縮圖另存 `.jpg`, 字幕轉成 `<名稱>.<語言>.vtt`(瀏覽器直接用)。

pub mod library;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::media::{self, Downloads, JobState, JobView, fmt_size, is_safe_path};
use crate::webui::{Card, Status, WebMeta};
use library::{Cache, Video};

const DEFAULT_DIR: &str = crate::library_path!("videos");
const DEFAULT_SUB_LANGS: &str = "zh.*,en";
/// 每部影片看到哪裡(每台機器各自記)
const PROGRESS_FILE: &str = crate::data_path!("video-progress.json");
/// 離結尾不到這麼多秒(或看了 95%)就算看完
const END_MARGIN: f64 = 20.0;

const WORDS: media::Words = media::Words { cmd: "video", item: "影片", unit: "部", file: "影片" };

/// 一部影片看到哪裡
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Progress {
    /// 看到第幾秒(看完了是 0)
    pub pos: f64,
    /// 看完過
    #[serde(default)]
    pub done: bool,
    /// 最後一次看(unix 秒)
    pub at: i64,
}

#[derive(Default)]
struct Inner {
    dir: RwLock<PathBuf>,
    sub_langs: RwLock<String>,
    cache: Cache,
    downloads: Downloads,
    /// 影片或播放清單改變時加一, 網頁用來判斷要不要重新整理
    version: AtomicU64,
    progress: Mutex<HashMap<String, Progress>>,
    /// 觀看紀錄存在哪裡(測試時是空的: 不存檔)
    progress_file: PathBuf,
}

/// 和網頁伺服器共用的狀態
#[derive(Clone, Default)]
pub struct Shared(Arc<Inner>);

impl Shared {
    pub fn new() -> Self {
        let s = Self(Arc::new(Inner { progress_file: PROGRESS_FILE.into(), ..Inner::default() }));
        *s.0.dir.write().unwrap() = DEFAULT_DIR.into();
        *s.0.sub_langs.write().unwrap() = DEFAULT_SUB_LANGS.into();
        s.0.version.store(1, Ordering::Relaxed);
        if let Some(p) = std::fs::read(PROGRESS_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
            *s.0.progress.lock().unwrap() = p;
        }
        s
    }

    pub fn dir(&self) -> PathBuf {
        self.0.dir.read().unwrap().clone()
    }

    /// 所有影片(會用 ffprobe 讀沒讀過的影片, 要在 blocking thread 呼叫)
    pub fn videos(&self) -> Vec<Video> {
        self.0.cache.scan(&self.dir(), true)
    }

    /// 數量與大小用(不讀影片資訊)
    fn quick(&self) -> Vec<Video> {
        self.0.cache.scan(&self.dir(), false)
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn jobs(&self) -> Vec<JobView> {
        self.0.downloads.jobs()
    }

    pub fn progress(&self) -> HashMap<String, Progress> {
        self.0.progress.lock().unwrap().clone()
    }

    fn check(&self, file: &str) -> Result<(), String> {
        if is_safe_path(file) && library::is_video(file) && self.dir().join(file).is_file() {
            Ok(())
        } else {
            Err(format!("沒有影片 '{file}'"))
        }
    }

    /// 記下看到哪裡; 接近結尾就算看完(下次從頭開始)。回傳記下的內容
    pub fn set_progress(&self, file: &str, pos: f64, duration: f64) -> Result<Progress, String> {
        self.check(file)?;
        let done = duration > 0.0 && (pos >= duration - END_MARGIN || pos >= duration * 0.95);
        let mut p = self.0.progress.lock().unwrap();
        let e = p.entry(file.to_string()).or_default();
        e.done |= done;
        e.pos = if done { 0.0 } else { pos.max(0.0) };
        e.at = chrono::Utc::now().timestamp();
        let r = e.clone();
        self.save_progress(&p);
        Ok(r)
    }

    /// 清除觀看紀錄(變回沒看過)
    pub fn clear_progress(&self, file: &str) {
        let mut p = self.0.progress.lock().unwrap();
        if p.remove(file).is_some() {
            self.save_progress(&p);
        }
    }

    fn edit_progress(&self, f: impl FnOnce(&mut HashMap<String, Progress>)) {
        let mut p = self.0.progress.lock().unwrap();
        f(&mut p);
        self.save_progress(&p);
    }

    fn save_progress(&self, p: &HashMap<String, Progress>) {
        let path = &self.0.progress_file;
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(b) = serde_json::to_vec(p) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }

    /// 開始下載, 回傳工作編號
    fn download(&self, url: &str) -> Result<u64, String> {
        let langs = self.0.sub_langs.read().unwrap().clone();
        let args = [
            // 解析度最高的影像 + 聲音; 同樣解析度時: 高張數、SDR、H.264、AAC 優先
            "-f",
            "bv*+ba/b",
            "-S",
            "res,fps,hdr:sdr,vcodec:h264,acodec:aac",
            "--merge-output-format",
            "mp4",
            "--embed-metadata",
            "--write-thumbnail",
            "--convert-thumbnails",
            "jpg",
            "--write-subs",
            "--sub-langs",
            &langs,
            "--convert-subs",
            "vtt",
            "-o",
            "%(title)s.%(ext)s",
        ];
        let me = self.clone();
        self.0.downloads.start(&self.dir(), &args, url, move || me.bump())
    }

    /// 影片改檔名(縮圖、字幕、播放清單、觀看紀錄一起更新), 回傳新的檔名
    pub fn rename(&self, file: &str, new_name: &str) -> Result<String, String> {
        self.check(file)?;
        let to = media::rename_media(&self.dir(), file, new_name, library::VIDEO_EXT)?;
        if to != file {
            self.edit_progress(|p| {
                if let Some(v) = p.remove(file) {
                    p.insert(to.clone(), v);
                }
            });
            self.bump();
        }
        Ok(to)
    }

    /// 刪除影片(縮圖、字幕一起刪, 也從播放清單移除), 回傳刪掉的檔案
    pub fn delete(&self, file: &str) -> Result<Vec<String>, String> {
        self.check(file)?;
        let dir = self.dir();
        let removed =
            media::delete_media(&dir, file, library::VIDEO_EXT).map_err(|e| format!("無法刪除 {file}: {e}"))?;
        media::remove_from_playlists(&dir, file);
        self.clear_progress(file);
        self.bump();
        Ok(removed)
    }
}

fn fmt_dur(s: f64) -> String {
    let s = s.max(0.0) as u64;
    if s >= 3600 {
        format!("{}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
    } else {
        format!("{}:{:02}", s / 60, s % 60)
    }
}

pub struct VideoPlugin {
    shared: Shared,
}

impl VideoPlugin {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    fn names(&self) -> Vec<(String, String)> {
        self.shared.quick().into_iter().map(|v| (v.file, String::new())).collect()
    }
}

impl Plugin for VideoPlugin {
    fn name(&self) -> &str {
        "video"
    }

    fn description(&self) -> &str {
        "影片: 網頁播放、YouTube 下載(最高畫質)、播放清單、記住看到哪裡"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list [keyword]", "列出影片(可以用關鍵字篩選)"),
            ("download <url>", "從 YouTube 下載最高畫質的影片、縮圖與字幕"),
            ("downloads", "下載工作與進度"),
            ("cancel <id>", "取消下載"),
            ("delete <file>", "刪除影片(含縮圖與字幕, 也會從播放清單移除)"),
            ("rename <file> <新檔名>", "影片改檔名(縮圖、字幕一起改, 播放清單跟著更新)"),
            ("unwatch <file>", "清除觀看紀錄(變回沒看過)"),
            ("playlist list", "列出播放清單"),
            ("playlist show <name>", "播放清單的影片"),
            ("playlist create <name>", "建立播放清單"),
            ("playlist delete <name>", "刪除播放清單(不會刪除影片)"),
            ("playlist rename <old> <new>", "播放清單改名"),
            ("playlist add <name> <file>", "加入影片"),
            ("playlist remove <name> <file>", "移除影片"),
            ("playlist move <name> <from> <to>", "調整順序"),
            ("status", "資料夾、影片數與下載狀態"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["delete" | "rename" | "unwatch"] => self.names(),
            ["rename", _] => vec![("<新檔名>".into(), "副檔名可以省略".into())],
            ["cancel"] => self.shared.0.downloads.running_names(),
            ["playlist", "show" | "delete" | "rename" | "add" | "remove" | "move"] => {
                media::playlists(&self.shared.dir()).into_iter().map(|(n, f)| (n, format!("{} 部", f.len()))).collect()
            }
            ["playlist", "add", _] => self.names(),
            ["playlist", "remove", name] => media::playlists(&self.shared.dir())
                .remove(*name)
                .unwrap_or_default()
                .into_iter()
                .map(|f| (f, String::new()))
                .collect(),
            _ => complete_from_help(&self.help(), args),
        }
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("dir", "存放影片的資料夾", DEFAULT_DIR.into()),
            ("sub_langs", "下載的字幕語言, 逗號分隔, 可用正規表示式 (yt-dlp --sub-langs)", DEFAULT_SUB_LANGS.into()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" => {
                *self.shared.0.dir.write().unwrap() = PathBuf::from(value);
                self.shared.bump();
            }
            "sub_langs" => {
                if value.trim().is_empty() {
                    return Err("請輸入至少一個語言".into());
                }
                *self.shared.0.sub_langs.write().unwrap() = value.trim().to_string();
            }
            _ => return Err(format!("不支援的設定 '{key}'")),
        }
        Ok(())
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["list", rest @ ..] => {
                // 繁簡不分、大小寫不分; 空白分開的每個詞都要出現(在檔名或頻道裡)
                let fold = crate::zhfold::fold;
                let words: Vec<String> = fold(&rest.join(" ")).split_whitespace().map(String::from).collect();
                let vids: Vec<Video> = self
                    .shared
                    .videos()
                    .into_iter()
                    .filter(|v| {
                        let hay = format!("{}\n{}", fold(&v.file), fold(&v.channel));
                        words.iter().all(|w| hay.contains(w.as_str()))
                    })
                    .collect();
                for v in &vids {
                    ctx.info(format!("  {}  [{} · {}p]", v.file, fmt_dur(v.duration), v.height));
                }
                ctx.info(format!("  共 {} 部", vids.len()));
            }
            ["download", url] => match self.shared.download(url) {
                Ok(id) => ctx.info(format!("開始下載 #{id}: {url} (用 'video downloads' 查看進度)")),
                Err(e) => ctx.error(e),
            },
            ["download", ..] => ctx.error("用法: video download <url>"),
            ["downloads"] => self.shared.0.downloads.list(ctx),
            ["cancel", id] => match id.parse() {
                Ok(id) => match self.shared.0.downloads.cancel(id) {
                    Ok(()) => ctx.info(format!("已取消下載 #{id}")),
                    Err(e) => ctx.error(e),
                },
                Err(_) => ctx.error("用法: video cancel <id>"),
            },
            ["delete", file] => match self.shared.delete(file) {
                Ok(removed) => {
                    ctx.info(format!("已刪除 {file}"));
                    if removed.len() > 1 {
                        ctx.info(format!("  一併刪除: {}", removed[1..].join(", ")));
                    }
                }
                Err(e) => ctx.error(e),
            },
            ["rename", file, new @ ..] if !new.is_empty() => match self.shared.rename(file, &new.join(" ")) {
                Ok(to) if to == *file => ctx.info("檔名沒有改變"),
                Ok(to) => ctx.info(format!("已改名: {file} → {to}")),
                Err(e) => ctx.error(e),
            },
            ["unwatch", file] => match self.shared.check(file) {
                Ok(()) => {
                    self.shared.clear_progress(file);
                    ctx.info(format!("{file}: 已清除觀看紀錄"));
                }
                Err(e) => ctx.error(e),
            },
            ["playlist", rest @ ..] => {
                if media::playlist_cmd(&self.shared.dir(), rest, ctx, &WORDS, library::is_video) {
                    self.shared.bump();
                }
            }
            ["status"] => {
                let vids = self.shared.quick();
                let size: u64 = vids.iter().map(|v| v.size).sum();
                ctx.info(format!("資料夾:   {}", self.shared.dir().display()));
                ctx.info(format!("影片:     {} 部, {}", vids.len(), fmt_size(size)));
                ctx.info(format!("播放清單: {} 個", media::playlists(&self.shared.dir()).len()));
                ctx.info(format!("下載中:   {}", self.shared.0.downloads.running()));
            }
            _ => ctx.error("用法: 輸入 'help video' 查看"),
        }
    }

    fn on_tick(&mut self, ctx: &mut Ctx) {
        self.shared.0.downloads.notify(ctx, "video");
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("影片", "video", "red"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("video")
    }

    fn web_card(&self) -> Option<Card> {
        let vids = self.shared.quick();
        let lists = media::playlists(&self.shared.dir()).len();
        let running = self.shared.0.downloads.running();
        let mut summary = format!("{} 部 · {lists} 個播放清單", vids.len());
        if running > 0 {
            summary.push_str(&format!(" · 下載中 {running}"));
        }
        let mut card = Card::new().summary(summary).table([
            ("影片", format!("{} 部", vids.len())),
            ("大小", fmt_size(vids.iter().map(|v| v.size).sum())),
            ("播放清單", format!("{lists} 個")),
        ]);
        for j in self.shared.jobs() {
            if let JobState::Running { percent, phase, .. } = j.state {
                card = card.meter(j.title, percent / 100.0, format!("{phase} {percent:.0}%"), None);
            }
        }
        if running > 0 {
            card = card.status(Status::Good);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_marks_done_near_the_end() {
        let dir = std::env::temp_dir().join(format!("cng6-video-p-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.mp4"), b"x").unwrap();
        // Shared::default(): 不讀寫真的紀錄檔
        let s = Shared::default();
        *s.0.dir.write().unwrap() = dir.clone();
        assert!(s.check("a.mp4").is_ok() && s.check("../a.mp4").is_err() && s.check("b.mp4").is_err());
        assert!(s.set_progress("b.mp4", 1.0, 10.0).is_err());
        let p = s.set_progress("a.mp4", 100.0, 600.0).unwrap();
        assert_eq!((p.pos, p.done), (100.0, false));
        // 離結尾不到 20 秒: 看完, 下次從頭
        let p = s.set_progress("a.mp4", 585.0, 600.0).unwrap();
        assert_eq!((p.pos, p.done), (0.0, true));
        // 重看到一半: 還是記得看完過
        let p = s.set_progress("a.mp4", 30.0, 600.0).unwrap();
        assert_eq!((p.pos, p.done), (30.0, true));
        // 短片: 看了 95% 算看完
        std::fs::write(dir.join("short.mp4"), b"x").unwrap();
        assert!(!s.set_progress("short.mp4", 5.0, 30.0).unwrap().done);
        // 改名: 紀錄跟著走
        assert_eq!(s.rename("a.mp4", "b").unwrap(), "b.mp4");
        assert_eq!(s.progress()["b.mp4"].pos, 30.0);
        s.delete("b.mp4").unwrap();
        assert!(!s.progress().contains_key("b.mp4"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
