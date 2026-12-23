//! Music plugin: 管理 `music/` 資料夾的音樂、從 YouTube 下載、播放清單。
//!
//! 播放只在網頁上(PC 與手機), 這裡負責曲目資訊、下載與檔案管理;
//! 網頁伺服器透過 [`Shared`] 讀取曲目、封面、歌詞與下載進度。
//!
//! 下載用 yt-dlp: 最高音質的音訊(保留原始格式, 不重新編碼), 封面嵌入檔案並另存 `.jpg`,
//! 字幕轉成 `<名稱>.<語言>.srt`, 在網頁當歌詞顯示。
//!
//! 沒有歌詞的歌: 播放時自動從 LRCLIB 找有時間軸的歌詞(見 `lyrics`, 設定 lyrics_auto 可以關掉)。

pub mod library;
pub mod lyrics;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use ratatui::Frame;
use ratatui::layout::Rect;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::media::{self, Downloads, fmt_size};
use crate::webui::{Card, Status, WebMeta};
use library::{Cache, Track};

pub use media::{JobState, JobView};

const WORDS: media::Words = media::Words { cmd: "music", item: "歌曲", unit: "首", file: "音樂檔" };

const DEFAULT_DIR: &str = crate::library_path!("music");
/// yt-dlp 的 --sub-langs(可以用正規表示式)
const DEFAULT_SUB_LANGS: &str = "zh.*,ja,en";
/// 播放紀錄(最近播放、最常聽), 只記在這台
const PLAYS_FILE: &str = crate::data_path!("music-plays.json");
/// 自動找歌詞找不到的歌(檔名 → 時間), 一段時間內不再自動找
const LYRICS_MISS_FILE: &str = crate::data_path!("music-lyrics-miss.json");
const LYRICS_RETRY: i64 = 7 * 24 * 3600;

/// 找歌詞的結果
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum LyricsFetch {
    /// 找到了, 存成這個檔
    Found { file: String },
    /// 找不到
    None,
    /// 已經有歌詞, 或最近自動找過找不到, 或正在找
    Skip,
}

/// 一首歌的播放紀錄
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Play {
    /// 播放次數(聽超過 30 秒或一半才算)
    pub count: u32,
    /// 最後一次播放(unix 秒)
    pub last: i64,
}

#[derive(Default)]
struct Inner {
    dir: RwLock<PathBuf>,
    sub_langs: RwLock<String>,
    cache: Cache,
    downloads: Downloads,
    /// 曲目或播放清單改變時加一, 網頁用來判斷要不要重新整理
    version: AtomicU64,
    /// 檔名 → 播放紀錄
    plays: Mutex<HashMap<String, Play>>,
    /// 播放時自動找歌詞
    lyrics_auto: AtomicBool,
    /// 正在找歌詞的歌
    lyrics_busy: Mutex<std::collections::HashSet<String>>,
    /// 自動找不到歌詞的歌: 檔名 → 時間
    lyrics_miss: Mutex<HashMap<String, i64>>,
}

/// 和網頁伺服器共用的狀態
#[derive(Clone, Default)]
pub struct Shared(Arc<Inner>);

impl Shared {
    pub fn new() -> Self {
        let s = Self::default();
        *s.0.dir.write().unwrap() = DEFAULT_DIR.into();
        *s.0.sub_langs.write().unwrap() = DEFAULT_SUB_LANGS.into();
        s.0.version.store(1, Ordering::Relaxed);
        if let Some(p) = std::fs::read(PLAYS_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
            *s.0.plays.lock().unwrap() = p;
        }
        if let Some(m) = std::fs::read(LYRICS_MISS_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
            *s.0.lyrics_miss.lock().unwrap() = m;
        }
        s.0.lyrics_auto.store(true, Ordering::Relaxed);
        s
    }

    /// 播放時要不要自動找歌詞
    pub fn lyrics_auto(&self) -> bool {
        self.0.lyrics_auto.load(Ordering::Relaxed)
    }

    /// 從網路找這首歌的歌詞, 存成 `<名稱>.lrc`(會連網, 要在 blocking thread 呼叫)。
    /// auto: 播放時自動找的, 已經有歌詞或最近找過找不到就跳過
    pub fn fetch_lyrics(&self, file: &str, auto: bool) -> Result<LyricsFetch, String> {
        let t = self.tracks().into_iter().find(|t| t.file == file).ok_or_else(|| format!("沒有音樂檔 '{file}'"))?;
        let now = chrono::Utc::now().timestamp();
        if auto
            && (!t.lyrics.is_empty()
                || !self.lyrics_auto()
                || self.0.lyrics_miss.lock().unwrap().get(file).is_some_and(|&at| now - at < LYRICS_RETRY))
        {
            return Ok(LyricsFetch::Skip);
        }
        // 同一首同時只找一次
        if !self.0.lyrics_busy.lock().unwrap().insert(file.to_string()) {
            return Ok(LyricsFetch::Skip);
        }
        // 相對路徑(可能在子資料夾): 歌詞存在同一個資料夾, 搜尋只用檔名
        let stem = file.rsplit_once('.').map_or(file, |(s, _)| s).to_string();
        let base = library::split_path(&stem).1.to_string();
        let r = lyrics::find(&t.title, &t.artist, &base, t.duration);
        self.0.lyrics_busy.lock().unwrap().remove(file);
        let edit_miss = |f: &dyn Fn(&mut HashMap<String, i64>)| {
            let mut m = self.0.lyrics_miss.lock().unwrap();
            f(&mut m);
            if let Ok(b) = serde_json::to_vec(&*m) {
                let _ = std::fs::write(LYRICS_MISS_FILE, b);
            }
        };
        match r? {
            Some(text) => {
                let name = format!("{stem}.lrc");
                let dir = self.dir();
                let (sub, _) = library::split_path(&name);
                let tmp = dir.join(sub).join(format!(".{base}.lrc.tmp"));
                std::fs::write(&tmp, text)
                    .and_then(|()| std::fs::rename(&tmp, dir.join(&name)))
                    .map_err(|e| format!("無法儲存歌詞: {e}"))?;
                edit_miss(&|m| {
                    m.remove(file);
                });
                self.bump();
                Ok(LyricsFetch::Found { file: name })
            }
            None => {
                edit_miss(&|m| {
                    m.insert(file.to_string(), now);
                });
                Ok(LyricsFetch::None)
            }
        }
    }

    /// 所有歌的播放紀錄
    pub fn plays(&self) -> HashMap<String, Play> {
        self.0.plays.lock().unwrap().clone()
    }

    /// 記一次播放(不改 version: 網頁自己更新, 不必每台都重畫列表)
    pub fn record_play(&self, file: &str) -> Result<(), String> {
        if !library::is_safe_path(file) || !library::is_audio(file) || !self.dir().join(file).is_file() {
            return Err(format!("沒有音樂檔 '{file}'"));
        }
        self.edit_plays(|p| {
            let e = p.entry(file.to_string()).or_default();
            e.count += 1;
            e.last = chrono::Utc::now().timestamp();
        });
        Ok(())
    }

    /// 歌曲改檔名(封面、歌詞、播放清單、播放紀錄一起更新), 回傳新的檔名
    pub fn rename(&self, file: &str, new_name: &str) -> Result<String, String> {
        let dir = self.dir();
        if !library::is_safe_path(file) || !library::is_audio(file) || !dir.join(file).is_file() {
            return Err(format!("沒有音樂檔 '{file}'"));
        }
        let to = library::rename_track(&dir, file, new_name)?;
        if to != file {
            self.edit_plays(|p| {
                if let Some(v) = p.remove(file) {
                    p.insert(to.clone(), v);
                }
            });
            self.bump();
        }
        Ok(to)
    }

    /// 修改歌名/歌手/專輯標籤(寫入音樂檔), value 空字串表示清除
    pub fn set_tag(&self, file: &str, field: &str, value: &str) -> Result<(), String> {
        let dir = self.dir();
        if !library::is_safe_path(file) || !library::is_audio(file) || !dir.join(file).is_file() {
            return Err(format!("沒有音樂檔 '{file}'"));
        }
        library::set_tag(&dir.join(file), field, value).map_err(|e| format!("{file}: {e}"))?;
        self.bump();
        Ok(())
    }

    fn edit_plays(&self, f: impl FnOnce(&mut HashMap<String, Play>)) {
        let mut p = self.0.plays.lock().unwrap();
        f(&mut p);
        if let Ok(b) = serde_json::to_vec(&*p) {
            let _ = std::fs::write(PLAYS_FILE, b);
        }
    }

    pub fn dir(&self) -> PathBuf {
        self.0.dir.read().unwrap().clone()
    }

    pub fn tracks(&self) -> Vec<Track> {
        self.0.cache.scan(&self.dir())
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

    fn running_jobs(&self) -> usize {
        self.0.downloads.running()
    }

    /// 開始下載, 回傳工作編號
    fn download(&self, url: &str) -> Result<u64, String> {
        let langs = self.0.sub_langs.read().unwrap().clone();
        let args = [
            // 最高音質的音訊; -x 但不指定格式 = 只把音訊取出, 不重新編碼
            "-f",
            "bestaudio/best",
            "-x",
            "--embed-metadata",
            // 封面: 嵌入音樂檔(其他播放器也看得到), 同時另存 .jpg(有 --write-thumbnail 時會保留)
            "--write-thumbnail",
            "--convert-thumbnails",
            "jpg",
            "--embed-thumbnail",
            // 字幕(歌詞) 轉成 srt
            "--write-subs",
            "--sub-langs",
            &langs,
            "--convert-subs",
            "srt",
            "-o",
            "%(title)s.%(ext)s",
        ];
        let me = self.clone();
        self.0.downloads.start(&self.dir(), &args, url, move || me.bump())
    }
}

pub struct Music {
    shared: Shared,
}

impl Music {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    fn track_names(&self) -> Vec<(String, String)> {
        self.shared.tracks().into_iter().map(|t| (t.file, t.title)).collect()
    }

    fn playlist_names(&self) -> Vec<(String, String)> {
        library::playlists(&self.shared.dir()).into_iter().map(|(n, f)| (n, format!("{} 首", f.len()))).collect()
    }

    fn cmd_playlist(&mut self, args: &[&str], ctx: &mut Ctx) {
        if media::playlist_cmd(&self.shared.dir(), args, ctx, &WORDS, library::is_audio) {
            self.shared.bump();
        }
    }
}

impl Plugin for Music {
    fn name(&self) -> &str {
        "music"
    }

    fn description(&self) -> &str {
        "音樂: 網頁播放、YouTube 下載、播放清單"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list [keyword]", "列出歌曲(可以用關鍵字篩選)"),
            ("download <url>", "從 YouTube 下載最高音質的音訊、封面與歌詞"),
            ("downloads", "下載工作與進度"),
            ("cancel <id>", "取消下載"),
            ("delete <file>", "刪除歌曲(含封面與歌詞, 也會從播放清單移除)"),
            ("rename <file> <新檔名>", "歌曲改檔名(封面、歌詞一起改, 播放清單跟著更新)"),
            ("tag <file> <title|artist|album> [value]", "修改歌名/歌手/專輯(寫入音樂檔), 不寫內容表示清除"),
            ("playlist list", "列出播放清單"),
            ("playlist show <name>", "播放清單的歌曲"),
            ("playlist create <name>", "建立播放清單"),
            ("playlist delete <name>", "刪除播放清單(不會刪除歌曲)"),
            ("playlist rename <old> <new>", "播放清單改名"),
            ("playlist add <name> <file>", "加入歌曲"),
            ("playlist remove <name> <file>", "移除歌曲"),
            ("playlist move <name> <from> <to>", "調整順序"),
            ("status", "資料夾、歌曲數與下載狀態"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["delete" | "tag" | "rename"] => self.track_names(),
            ["rename", _] => vec![("<新檔名>".into(), "副檔名可以省略".into())],
            ["tag", _] => library::TAG_FIELDS.iter().map(|(f, d)| (f.to_string(), d.to_string())).collect(),
            ["tag", _, _] => vec![("[value]".into(), "新的內容, 不寫表示清除".into())],
            ["cancel"] => self.shared.0.downloads.running_names(),
            ["playlist", "show" | "delete" | "rename" | "add" | "remove" | "move"] => self.playlist_names(),
            ["playlist", "add", _] => self.track_names(),
            ["playlist", "remove", name] => library::playlists(&self.shared.dir())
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
            ("dir", "存放音樂的資料夾", DEFAULT_DIR.into()),
            (
                "sub_langs",
                "下載的歌詞(字幕)語言, 逗號分隔, 可用正規表示式 (yt-dlp --sub-langs)",
                DEFAULT_SUB_LANGS.into(),
            ),
            ("lyrics_auto", "播放沒有歌詞的歌時, 自動從 LRCLIB 找歌詞 (on/off)", "on".into()),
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
            "lyrics_auto" => {
                let on = match value.trim() {
                    "on" | "true" | "1" => true,
                    "off" | "false" | "0" => false,
                    _ => return Err("請輸入 on 或 off".into()),
                };
                self.shared.0.lyrics_auto.store(on, Ordering::Relaxed);
            }
            _ => return Err(format!("不支援的設定 '{key}'")),
        }
        Ok(())
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["list", rest @ ..] => {
                // 繁簡不分、大小寫不分; 空白分開的每個詞都要出現(在歌名、歌手或檔名裡)
                let fold = crate::zhfold::fold;
                let words: Vec<String> = fold(&rest.join(" ")).split_whitespace().map(String::from).collect();
                let tracks: Vec<Track> = self
                    .shared
                    .tracks()
                    .into_iter()
                    .filter(|t| {
                        let hay = format!("{}\n{}\n{}", fold(&t.title), fold(&t.artist), fold(&t.file));
                        words.iter().all(|w| hay.contains(w.as_str()))
                    })
                    .collect();
                for t in &tracks {
                    let artist = if t.artist.is_empty() { String::new() } else { format!(" — {}", t.artist) };
                    ctx.info(format!(
                        "  {}{artist}  [{}:{:02}]",
                        t.title,
                        t.duration as u64 / 60,
                        t.duration as u64 % 60
                    ));
                }
                ctx.info(format!("  共 {} 首", tracks.len()));
            }
            ["download", url] => match self.shared.download(url) {
                Ok(id) => ctx.info(format!("開始下載 #{id}: {url} (用 'music downloads' 查看進度)")),
                Err(e) => ctx.error(e),
            },
            ["download", ..] => ctx.error("用法: music download <url>"),
            ["downloads"] => self.shared.0.downloads.list(ctx),
            ["cancel", id] => match id.parse() {
                Ok(id) => match self.shared.0.downloads.cancel(id) {
                    Ok(()) => ctx.info(format!("已取消下載 #{id}")),
                    Err(e) => ctx.error(e),
                },
                Err(_) => ctx.error("用法: music cancel <id>"),
            },
            ["delete", file] => {
                let dir = self.shared.dir();
                if !library::is_safe_path(file) || !library::is_audio(file) || !dir.join(file).is_file() {
                    ctx.error(format!("沒有音樂檔 '{file}'"));
                    return;
                }
                match library::delete_track(&dir, file) {
                    Ok(removed) => {
                        media::remove_from_playlists(&dir, file);
                        self.shared.edit_plays(|p| {
                            p.remove(*file);
                        });
                        self.shared.bump();
                        ctx.info(format!("已刪除 {file}"));
                        if removed.len() > 1 {
                            ctx.info(format!("  一併刪除: {}", removed[1..].join(", ")));
                        }
                    }
                    Err(e) => ctx.error(format!("無法刪除 {file}: {e}")),
                }
            }
            ["rename", file, new @ ..] if !new.is_empty() => match self.shared.rename(file, &new.join(" ")) {
                Ok(to) if to == *file => ctx.info("檔名沒有改變"),
                Ok(to) => ctx.info(format!("已改名: {file} → {to}")),
                Err(e) => ctx.error(e),
            },
            ["tag", file, field, value @ ..] => {
                let value = value.join(" ");
                match self.shared.set_tag(file, field, &value) {
                    Ok(()) => {
                        let name = library::TAG_FIELDS.iter().find(|(f, _)| f == field).map_or(*field, |(_, n)| *n);
                        if value.trim().is_empty() {
                            ctx.info(format!("{file}: 已清除{name}"));
                        } else {
                            ctx.info(format!("{file}: {name} = {}", value.trim()));
                        }
                    }
                    Err(e) => ctx.error(e),
                }
            }
            ["playlist", rest @ ..] => self.cmd_playlist(rest, ctx),
            ["status"] => {
                let tracks = self.shared.tracks();
                let size: u64 = tracks.iter().map(|t| t.size).sum();
                ctx.info(format!("資料夾:   {}", self.shared.dir().display()));
                ctx.info(format!("歌曲:     {} 首, {}", tracks.len(), fmt_size(size)));
                ctx.info(format!("播放清單: {} 個", library::playlists(&self.shared.dir()).len()));
                ctx.info(format!("下載中:   {}", self.shared.running_jobs()));
            }
            _ => ctx.error("用法: 輸入 'help music' 查看"),
        }
    }

    fn on_tick(&mut self, ctx: &mut Ctx) {
        // 下載結束時在 Message 顯示一行
        self.shared.0.downloads.notify(ctx, "music");
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("音樂", "music", "pink"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("music")
    }

    fn web_card(&self) -> Option<Card> {
        let tracks = self.shared.tracks();
        let lists = library::playlists(&self.shared.dir()).len();
        let running = self.shared.running_jobs();
        let mut summary = format!("{} 首 · {lists} 個播放清單", tracks.len());
        if running > 0 {
            summary.push_str(&format!(" · 下載中 {running}"));
        }
        let mut card = Card::new().summary(summary).table([
            ("歌曲", format!("{} 首", tracks.len())),
            ("大小", fmt_size(tracks.iter().map(|t| t.size).sum())),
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
