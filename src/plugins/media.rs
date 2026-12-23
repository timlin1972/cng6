//! 音樂與影片共用的部分: 檔名檢查、附屬檔(封面、字幕)、播放清單、yt-dlp 下載工作。
//!
//! 檔案命名(和 yt-dlp 下載的一致):
//! - 主檔: `<名稱>.<副檔名>`(音樂或影片)
//! - 封面 / 縮圖: `<名稱>.jpg|jpeg|png|webp`
//! - 歌詞 / 字幕: `<名稱>.<語言>.srt|lrc|vtt` 或 `<名稱>.srt|lrc|vtt`
//! - 播放清單: `<清單名稱>.m3u8`, 一行一個檔名(相對路徑)

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::plugin::Ctx;

pub const COVER_EXT: &[&str] = &["jpg", "jpeg", "png", "webp"];
pub const SUB_EXT: &[&str] = &["lrc", "srt", "vtt"];
pub const PLAYLIST_EXT: &str = "m3u8";

pub fn ext_of(name: &str) -> Option<String> {
    Path::new(name).extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase)
}

pub fn stem(name: &str) -> &str {
    name.rsplit_once('.').map_or(name, |(s, _)| s)
}

/// 檔名是否安全(不含路徑、不是隱藏檔)
pub fn is_safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 400
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

/// 相對路徑是否安全: 每一段都是安全的檔名(沒有 ..、不是隱藏檔、不是絕對路徑)
pub fn is_safe_path(path: &str) -> bool {
    path.len() <= 1000 && !path.contains('\\') && path.split('/').all(is_safe_name)
}

/// 相對路徑分成 (資料夾, 檔名); 在最上層時資料夾是 ""
pub fn split_path(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// 看起來像語言代碼: en、ja、zh-TW、zh-Hant、pt-BR…
pub fn is_lang(s: &str) -> bool {
    let mut parts = s.split('-');
    let first = parts.next().unwrap_or("");
    (2..=3).contains(&first.len())
        && first.chars().all(|c| c.is_ascii_lowercase())
        && parts.all(|p| (2..=8).contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphanumeric()))
}

/// 字幕檔名 `<名稱>.<語言>` 或 `<名稱>`(已去掉副檔名) → (名稱, 語言)
pub fn sub_key(base: &str) -> (&str, String) {
    match base.rsplit_once('.') {
        Some((k, l)) if is_lang(l) => (k, l.to_string()),
        _ => (base, String::new()),
    }
}

/// 刪除一個主檔與它的封面、字幕(file 是相對路徑), 回傳刪除的檔案。
/// media: 主檔的副檔名(同名的其他主檔共用附屬檔時就不刪附屬檔)
pub fn delete_media(root: &Path, file: &str, media: &[&str]) -> std::io::Result<Vec<String>> {
    std::fs::remove_file(root.join(file))?;
    let mut removed = vec![file.to_string()];
    let (sub, file) = split_path(file);
    let dir = &root.join(sub);
    let prefix = if sub.is_empty() { String::new() } else { format!("{sub}/") };
    let base = stem(file);
    if media.iter().any(|a| dir.join(format!("{base}.{a}")).exists()) {
        return Ok(removed);
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            let Some(ext) = ext_of(&name) else { continue };
            let s = stem(&name);
            let is_side = (COVER_EXT.contains(&ext.as_str()) && s == base)
                || (SUB_EXT.contains(&ext.as_str()) && sub_key(s).0 == base);
            if is_side && std::fs::remove_file(e.path()).is_ok() {
                removed.push(format!("{prefix}{name}"));
            }
        }
    }
    Ok(removed)
}

/// 主檔改檔名(副檔名不變, 只給名稱時自動加上; 留在同一個資料夾), 封面與字幕一起改名,
/// 播放清單裡的也換掉。rel 是相對路徑, 回傳新的相對路徑
pub fn rename_media(root: &Path, rel: &str, new_name: &str, media: &[&str]) -> Result<String, String> {
    let (sub, file) = split_path(rel);
    let dir = &root.join(sub);
    let prefix = if sub.is_empty() { String::new() } else { format!("{sub}/") };
    let new_name = new_name.trim();
    let ext = ext_of(file).unwrap_or_default();
    let new_file =
        if ext_of(new_name).is_some_and(|e| e == ext) { new_name.to_string() } else { format!("{new_name}.{ext}") };
    if !is_safe_name(&new_file) || stem(&new_file).trim().is_empty() {
        return Err("檔名不能是空的, 也不能有 / \\ 或以 . 開頭".into());
    }
    if new_file == file {
        return Ok(format!("{prefix}{new_file}"));
    }
    // 只差大小寫時(在不分大小寫的檔案系統上)也算同一個檔案
    if dir.join(&new_file).exists() && !new_file.eq_ignore_ascii_case(file) {
        return Err(format!("已經有 {new_file}"));
    }
    let (old_base, new_base) = (stem(file), stem(&new_file));
    // 同名的其他主檔(不同格式)共用封面、字幕時, 只改主檔
    let shared = media.iter().any(|a| *a != ext && dir.join(format!("{old_base}.{a}")).exists());
    let mut sides = Vec::new();
    if !shared && let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            let Some(e_ext) = ext_of(&name) else { continue };
            let s = stem(&name);
            let rest = if COVER_EXT.contains(&e_ext.as_str()) || SUB_EXT.contains(&e_ext.as_str()) {
                if s == old_base {
                    Some(String::new())
                } else {
                    s.rsplit_once('.')
                        .filter(|(k, l)| *k == old_base && is_lang(l) && SUB_EXT.contains(&e_ext.as_str()))
                        .map(|(_, l)| format!(".{l}"))
                }
            } else {
                None
            };
            if let Some(rest) = rest {
                let ext_part = &name[name.len() - e_ext.len()..];
                let to = format!("{new_base}{rest}.{ext_part}");
                if dir.join(&to).exists() {
                    return Err(format!("已經有 {to}"));
                }
                sides.push((name, to));
            }
        }
    }
    std::fs::rename(dir.join(file), dir.join(&new_file)).map_err(|e| format!("無法改名: {e}"))?;
    for (from, to) in sides {
        let _ = std::fs::rename(dir.join(from), dir.join(to));
    }
    let new_rel = format!("{prefix}{new_file}");
    for (name, files) in playlists(root) {
        if files.iter().any(|f| f == rel) {
            let v: Vec<String> = files.into_iter().map(|f| if f == rel { new_rel.clone() } else { f }).collect();
            let _ = write_playlist(root, &name, &v);
        }
    }
    Ok(new_rel)
}

// ---------------------------------------------------------------- 播放清單

/// 播放清單名稱是否合法(會成為檔名)
pub fn is_playlist_name(name: &str) -> bool {
    is_safe_name(name) && name.chars().count() <= 60 && !name.ends_with(' ')
}

/// 所有播放清單: 名稱 → 檔名
pub fn playlists(dir: &Path) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in entries.flatten() {
        let Ok(name) = e.file_name().into_string() else {
            continue;
        };
        if let Some(list) = name.strip_suffix(&format!(".{PLAYLIST_EXT}"))
            && is_safe_name(&name)
        {
            out.insert(list.to_string(), read_playlist(&e.path()));
        }
    }
    out
}

fn read_playlist(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        // 只接受資料夾裡的檔案(可以在子資料夾)
        .filter(|l| is_safe_path(l))
        .map(str::to_string)
        .collect()
}

pub fn playlist_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.{PLAYLIST_EXT}"))
}

pub fn write_playlist(dir: &Path, name: &str, files: &[String]) -> std::io::Result<()> {
    let mut out = String::from("#EXTM3U\n");
    for f in files {
        out.push_str(f);
        out.push('\n');
    }
    std::fs::write(playlist_path(dir, name), out)
}

/// 播放清單指令的用詞(音樂: 歌曲/首; 影片: 影片/部)
pub struct Words {
    /// 指令名稱: music / video
    pub cmd: &'static str,
    /// 內容的名稱: 歌曲 / 影片
    pub item: &'static str,
    /// 數量單位: 首 / 部
    pub unit: &'static str,
    /// 找不到檔案時的說法: 音樂檔 / 影片
    pub file: &'static str,
}

/// `<cmd> playlist ...`; 改了播放清單時回傳 true(呼叫的地方要更新 version)
pub fn playlist_cmd(dir: &Path, args: &[&str], ctx: &mut Ctx, w: &Words, is_media: impl Fn(&str) -> bool) -> bool {
    let lists = playlists(dir);
    let exists = |n: &str| lists.contains_key(n);
    let (cmd, unit) = (w.cmd, w.unit);
    let result: Result<String, String> = match args {
        [] | ["list"] => {
            if lists.is_empty() {
                ctx.info(format!("  (還沒有播放清單, 用 {cmd} playlist create <name> 建立)"));
            }
            for (n, f) in &lists {
                ctx.info(format!("  {n}  ({} {unit})", f.len()));
            }
            return false;
        }
        ["show", name] => match lists.get(*name) {
            Some(files) => {
                for (i, f) in files.iter().enumerate() {
                    ctx.info(format!("  {:>3}. {f}", i + 1));
                }
                if files.is_empty() {
                    ctx.info("  (空的播放清單)");
                }
                return false;
            }
            None => Err(format!("沒有播放清單 '{name}'")),
        },
        ["create", name] => {
            if !is_playlist_name(name) {
                Err(format!("'{name}' 不能當作播放清單名稱"))
            } else if exists(name) {
                Err(format!("播放清單 '{name}' 已經存在"))
            } else {
                write_playlist(dir, name, &[]).map(|()| format!("已建立播放清單 {name}")).map_err(|e| e.to_string())
            }
        }
        ["delete", name] => {
            if !exists(name) {
                Err(format!("沒有播放清單 '{name}'"))
            } else {
                std::fs::remove_file(playlist_path(dir, name))
                    .map(|()| format!("已刪除播放清單 {name}({}沒有被刪除)", w.item))
                    .map_err(|e| e.to_string())
            }
        }
        ["rename", old, new] => {
            if !exists(old) {
                Err(format!("沒有播放清單 '{old}'"))
            } else if !is_playlist_name(new) || exists(new) {
                Err(format!("'{new}' 不能使用(名稱不合法或已經存在)"))
            } else {
                std::fs::rename(playlist_path(dir, old), playlist_path(dir, new))
                    .map(|()| format!("播放清單 {old} 已改名為 {new}"))
                    .map_err(|e| e.to_string())
            }
        }
        ["add", name, file] => match lists.get(*name) {
            None => Err(format!("沒有播放清單 '{name}'")),
            Some(_) if !is_safe_path(file) || !dir.join(file).is_file() || !is_media(file) => {
                Err(format!("沒有{} '{file}'", w.file))
            }
            Some(files) if files.iter().any(|f| f == file) => Err(format!("'{file}' 已經在 {name} 裡")),
            Some(files) => {
                let mut files = files.clone();
                files.push(file.to_string());
                write_playlist(dir, name, &files).map(|()| format!("已加入 {name}: {file}")).map_err(|e| e.to_string())
            }
        },
        ["remove", name, file] => match lists.get(*name) {
            None => Err(format!("沒有播放清單 '{name}'")),
            Some(files) if !files.iter().any(|f| f == file) => Err(format!("'{file}' 不在 {name} 裡")),
            Some(files) => {
                let files: Vec<String> = files.iter().filter(|f| f != file).cloned().collect();
                write_playlist(dir, name, &files)
                    .map(|()| format!("已從 {name} 移除: {file}"))
                    .map_err(|e| e.to_string())
            }
        },
        // 調整順序: 把第 from 個移到第 to 個(從 1 開始)
        ["move", name, from, to] => match (lists.get(*name), from.parse::<usize>(), to.parse::<usize>()) {
            (None, ..) => Err(format!("沒有播放清單 '{name}'")),
            (Some(files), Ok(a), Ok(b)) if (1..=files.len()).contains(&a) && (1..=files.len()).contains(&b) => {
                let mut files = files.clone();
                let f = files.remove(a - 1);
                files.insert(b - 1, f);
                write_playlist(dir, name, &files)
                    .map(|()| format!("{name}: 第 {a} {unit}移到第 {b} {unit}"))
                    .map_err(|e| e.to_string())
            }
            _ => Err(format!("用法: {cmd} playlist move <name> <from> <to> (從 1 開始)")),
        },
        _ => Err(format!("用法: 輸入 'help {cmd}' 查看")),
    };
    match result {
        Ok(msg) => {
            ctx.info(msg);
            true
        }
        Err(e) => {
            ctx.error(e);
            false
        }
    }
}

/// 從所有播放清單移除一個檔案(刪除檔案時用)
pub fn remove_from_playlists(dir: &Path, file: &str) {
    for (name, files) in playlists(dir) {
        if files.iter().any(|f| f == file) {
            let kept: Vec<String> = files.into_iter().filter(|f| f != file).collect();
            let _ = write_playlist(dir, &name, &kept);
        }
    }
}

pub fn fmt_size(b: u64) -> String {
    const MIB: f64 = 1024.0 * 1024.0;
    if b as f64 >= 1024.0 * MIB {
        format!("{:.1} GiB", b as f64 / 1024.0 / MIB)
    } else {
        format!("{:.0} MiB", b as f64 / MIB)
    }
}

// ---------------------------------------------------------------- yt-dlp 下載

/// 下載工作的狀態
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum JobState {
    /// 下載中: 百分比、剩餘時間、目前階段
    Running {
        percent: f64,
        eta: String,
        phase: String,
    },
    Done {
        file: String,
    },
    Failed {
        error: String,
    },
    Canceled,
}

#[derive(Debug, Clone, Serialize)]
pub struct JobView {
    pub id: u64,
    pub url: String,
    pub title: String,
    #[serde(flatten)]
    pub state: JobState,
}

struct Job {
    view: JobView,
    child: Option<Arc<Mutex<Child>>>,
    /// 完成訊息已經輸出到 Message
    notified: bool,
}

#[derive(Default)]
struct DlInner {
    jobs: Mutex<Vec<Job>>,
    next_id: AtomicU64,
}

/// yt-dlp 下載工作(進度、取消、完成時通知)
#[derive(Clone, Default)]
pub struct Downloads(Arc<DlInner>);

impl Downloads {
    pub fn jobs(&self) -> Vec<JobView> {
        self.0.jobs.lock().unwrap().iter().map(|j| j.view.clone()).collect()
    }

    pub fn running(&self) -> usize {
        self.0.jobs.lock().unwrap().iter().filter(|j| matches!(j.view.state, JobState::Running { .. })).count()
    }

    fn update(&self, id: u64, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.0.jobs.lock().unwrap().iter_mut().find(|j| j.view.id == id) {
            f(j);
        }
    }

    /// 在 dir 執行 yt-dlp(args: 格式、輸出等選項, 這裡再加上進度與網址), 回傳工作編號。
    /// 結束時(不論成功與否)呼叫 on_end
    pub fn start(
        &self,
        dir: &Path,
        args: &[&str],
        url: &str,
        on_end: impl Fn() + Send + 'static,
    ) -> Result<u64, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("無法建立資料夾 {}: {e}", dir.display()))?;
        let mut cmd = Command::new("yt-dlp");
        cmd.current_dir(dir)
            .arg("--no-playlist")
            .args(args)
            .args([
                "--newline",
                // --print 會讓 yt-dlp 安靜(連進度都不印), 要明講
                "--progress",
                "--no-simulate",
                "--progress-template",
                // 影片會分開下載影像和聲音: vcodec 是 none 的是聲音
                "download:[cng6] %(progress._percent_str)s|%(progress._eta_str)s|%(info.vcodec)s",
                "--print",
                "before_dl:[title] %(title)s",
                "--print",
                "after_move:[file] %(filepath)s",
                url,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("無法執行 yt-dlp: {e} (請確認已安裝 yt-dlp)"))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let child = Arc::new(Mutex::new(child));

        let id = self.0.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.0.jobs.lock().unwrap().push(Job {
            view: JobView {
                id,
                url: url.to_string(),
                title: url.to_string(),
                state: JobState::Running { percent: 0.0, eta: String::new(), phase: "準備中".into() },
            },
            child: Some(Arc::clone(&child)),
            notified: false,
        });

        // 錯誤訊息: 留最後幾行 stderr
        let errors = Arc::new(Mutex::new(Vec::<String>::new()));
        if let Some(err) = stderr {
            let errors = Arc::clone(&errors);
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    let mut e = errors.lock().unwrap();
                    e.push(line);
                    if e.len() > 5 {
                        e.remove(0);
                    }
                }
            });
        }

        let me = self.clone();
        std::thread::spawn(move || {
            let mut file = None;
            if let Some(out) = stdout {
                for line in BufReader::new(out).lines().map_while(Result::ok) {
                    me.on_output(id, &line, &mut file);
                }
            }
            let status = child.lock().unwrap().wait();
            let state = match (status, file) {
                (Ok(s), Some(f)) if s.success() => JobState::Done { file: f },
                _ => {
                    let canceled =
                        me.0.jobs
                            .lock()
                            .unwrap()
                            .iter()
                            .any(|j| j.view.id == id && matches!(j.view.state, JobState::Canceled));
                    if canceled {
                        JobState::Canceled
                    } else {
                        let e = errors.lock().unwrap();
                        let msg = e
                            .iter()
                            .rev()
                            .find(|l| l.contains("ERROR"))
                            .or_else(|| e.last())
                            .cloned()
                            .unwrap_or_else(|| "下載失敗".into());
                        JobState::Failed { error: msg.trim_start_matches("ERROR: ").to_string() }
                    }
                }
            };
            me.update(id, |j| {
                j.view.state = state;
                j.child = None;
            });
            on_end();
        });
        Ok(id)
    }

    /// 解析 yt-dlp 的輸出, 更新進度
    fn on_output(&self, id: u64, line: &str, file: &mut Option<String>) {
        if let Some(t) = line.strip_prefix("[title] ") {
            let t = t.to_string();
            self.update(id, |j| j.view.title = t);
        } else if let Some(p) = line.strip_prefix("[file] ") {
            *file = PathBuf::from(p).file_name().map(|f| f.to_string_lossy().into_owned());
        } else if let Some(rest) = line.strip_prefix("[cng6] ") {
            let mut parts = rest.split('|');
            let percent = parts.next().unwrap_or("").trim().trim_end_matches('%').trim().parse().unwrap_or(0.0);
            let eta = parts.next().unwrap_or("").trim().to_string();
            // 影片先下載影像再下載聲音; 聲音(或音樂唯一的一段)下載完就是合併、轉檔
            let phase = match parts.next().map(str::trim) {
                Some("none") if percent >= 100.0 => "處理中",
                Some("none") => "下載聲音",
                Some(v) if !v.is_empty() && v != "NA" => "下載影像",
                _ => "下載中",
            }
            .to_string();
            self.update(id, |j| j.view.state = JobState::Running { percent, eta, phase });
        } else if [
            "[ExtractAudio]",
            "[ThumbnailsConvertor]",
            "[SubtitlesConvertor]",
            "[Metadata]",
            "[Merger]",
            "[EmbedThumbnail]",
            "[FixupM3u8]",
            "[FixupM4a]",
        ]
        .iter()
        .any(|p| line.starts_with(p))
        {
            self.update(id, |j| {
                if let JobState::Running { phase, .. } = &mut j.view.state {
                    *phase = "處理中".into();
                }
            });
        }
    }

    pub fn cancel(&self, id: u64) -> Result<(), String> {
        let child = {
            let mut jobs = self.0.jobs.lock().unwrap();
            let job = jobs.iter_mut().find(|j| j.view.id == id).ok_or_else(|| format!("沒有下載工作 #{id}"))?;
            if !matches!(job.view.state, JobState::Running { .. }) {
                return Err(format!("下載工作 #{id} 已經結束"));
            }
            job.view.state = JobState::Canceled;
            job.child.clone()
        };
        if let Some(c) = child {
            let _ = c.lock().unwrap().kill();
        }
        Ok(())
    }

    /// 下載結束時在 Message 顯示一行(在 on_tick 呼叫), 只保留最近 20 個已結束的工作
    pub fn notify(&self, ctx: &mut Ctx, cmd: &str) {
        let mut jobs = self.0.jobs.lock().unwrap();
        for j in jobs.iter_mut().filter(|j| !j.notified) {
            match &j.view.state {
                JobState::Running { .. } => continue,
                JobState::Done { file } => ctx.info(format!("{cmd}: 下載完成 {file}")),
                JobState::Failed { error } => ctx.error(format!("{cmd}: 下載失敗 {}: {error}", j.view.title)),
                JobState::Canceled => ctx.warn(format!("{cmd}: 已取消下載 {}", j.view.title)),
            }
            j.notified = true;
        }
        let finished = jobs.iter().filter(|j| !matches!(j.view.state, JobState::Running { .. })).count();
        if finished > 20 {
            let mut drop = finished - 20;
            jobs.retain(|j| {
                if drop > 0 && j.notified && !matches!(j.view.state, JobState::Running { .. }) {
                    drop -= 1;
                    false
                } else {
                    true
                }
            });
        }
    }

    /// `<cmd> downloads` 的輸出
    pub fn list(&self, ctx: &mut Ctx) {
        let jobs = self.jobs();
        if jobs.is_empty() {
            ctx.info("  (沒有下載工作)");
        }
        for j in jobs {
            let state = match &j.state {
                JobState::Running { percent, eta, phase } => {
                    format!(
                        "{phase} {percent:.0}%{}",
                        if eta.is_empty() { String::new() } else { format!(" 剩 {eta}") }
                    )
                }
                JobState::Done { file } => format!("完成 → {file}"),
                JobState::Failed { error } => format!("失敗: {error}"),
                JobState::Canceled => "已取消".into(),
            };
            ctx.info(format!("  #{} {}  {state}", j.id, j.title));
        }
    }

    /// 正在下載的工作 (編號, 標題), 給指令補完用
    pub fn running_names(&self) -> Vec<(String, String)> {
        self.jobs()
            .into_iter()
            .filter(|j| matches!(j.state, JobState::Running { .. }))
            .map(|j| (j.id.to_string(), j.title))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lang_codes() {
        assert!(is_lang("en"));
        assert!(is_lang("zh-TW"));
        assert!(is_lang("zh-Hant"));
        assert!(!is_lang("MUSIC VIDEO"));
        assert!(!is_lang("Official Music Video"));
        assert!(!is_lang("e"));
        assert_eq!(sub_key("A.zh-TW"), ("A", "zh-TW".to_string()));
        assert_eq!(sub_key("A.B"), ("A.B", String::new()));
    }

    #[test]
    fn progress_phases() {
        let d = Downloads::default();
        d.0.jobs.lock().unwrap().push(Job {
            view: JobView {
                id: 1,
                url: String::new(),
                title: String::new(),
                state: JobState::Running { percent: 0.0, eta: String::new(), phase: String::new() },
            },
            child: None,
            notified: false,
        });
        let mut f = None;
        let phase = |d: &Downloads| match &d.jobs()[0].state {
            JobState::Running { percent, phase, .. } => (*percent, phase.clone()),
            _ => unreachable!(),
        };
        d.on_output(1, "[cng6]  42.5%|00:10|vp9", &mut f);
        assert_eq!(phase(&d), (42.5, "下載影像".into()));
        d.on_output(1, "[cng6]  60.0%|00:02|none", &mut f);
        assert_eq!(phase(&d), (60.0, "下載聲音".into()));
        d.on_output(1, "[cng6] 100.0%|00:00|none", &mut f);
        assert_eq!(phase(&d), (100.0, "處理中".into()));
        // 音樂(只有聲音)的舊格式也看得懂
        d.on_output(1, "[cng6]  10%|01:00", &mut f);
        assert_eq!(phase(&d).1, "下載中");
        d.on_output(1, "[Merger] Merging formats into \"a.mp4\"", &mut f);
        assert_eq!(phase(&d).1, "處理中");
        d.on_output(1, "[file] /x/y/a.mp4", &mut f);
        assert_eq!(f.as_deref(), Some("a.mp4"));
    }
}
