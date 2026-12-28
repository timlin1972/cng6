//! 同步: 書的閱讀進度與書籤、音樂播放清單、天氣與世界時間的城市、桌布設定、待辦清單、共用資料夾。
//!
//! 每一項是一個保留訊息(retain), 新加入的機器馬上拿到群組目前的資料。
//! 衝突時以最後修改的為準(時間較新的勝出)。
//!
//! - 本機定時檢查每一項的內容(雜湊值), 改變了就送出
//! - 收到比較新的就套用; 套用後內容和收到的一樣, 不會再被當成本機修改送回去
//! - 已知的狀態存在 cluster-sync.json, 重新啟動後不會把舊資料當成新的
//! - 共用資料夾(`shared:路徑`): 訊息裡只有內容的雜湊值與大小, 檔案本身透過 [`Bus`] 跟有這個版本的機器拿
//!   (先問發出的那台, 不在線上就問其他在線上的機器); 拿不到就稍後再試。
//!   兩邊都改了不會互相蓋掉, 見 [`shared_dir::plan`]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::http::Method;
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::bus::{Bus, Conn};
use super::mqtt::SharedState;
use crate::plugins::books;
use crate::plugins::books::library::Progress;
use crate::plugins::music;
use crate::plugins::music::library as mlib;
use crate::plugins::shared_dir::{self, Plan, SharedDir};
use crate::plugins::wallpaper;
use crate::plugins::{calendar, todo};
use crate::remote;

/// 同步的設定
pub const SETTING_KEYS: &[&str] =
    &["weather.locations", "worldclock.zones", "wallpaper.current", "wallpaper.rotate", "ai.node", "ai.model"];
const STATE_FILE: &str = crate::data_path!("cluster-sync.json");
/// 連線後先等保留訊息到齊, 才開始送本機的資料
const WARMUP: Duration = Duration::from_secs(8);
/// 共用資料夾的檔案
const SHARED_KEY: &str = "shared:";
/// 拿不到檔案時多久再試(乘上失敗次數, 最多 10 倍), 最多試幾次
const FETCH_RETRY: Duration = Duration::from_secs(60);
const FETCH_TRIES: u32 = 60;

/// 同步需要用到的其他 plugin
#[derive(Clone)]
pub struct Deps {
    pub books: books::Shared,
    pub music: music::Shared,
    pub wallpaper: wallpaper::Shared,
    pub todo: todo::Shared,
    pub calendar: calendar::Shared,
    pub shared_dir: SharedDir,
    pub remote: remote::Sender,
    /// 目前的設定值與是否為預設值(由 plugin 從 SettingsChanged 更新)
    pub settings: Arc<RwLock<BTreeMap<String, (String, bool)>>>,
    pub bus: Arc<Bus>,
    /// 群組裡的機器(找誰拿共用檔案)
    pub state: SharedState,
    /// 記錄到 Message 的訊息 (是不是警告, 內容)
    pub log: Sender<(bool, String)>,
}

/// 共用資料夾裡一個檔案在同步訊息裡的內容
fn file_value(e: &shared_dir::Entry) -> Value {
    json!({ "h": e.hash, "n": e.size })
}

/// 本機這個共用檔案目前的狀態(和 Known.hash 一樣的算法), 沒有就是 None
fn local_hash(dir: &SharedDir, rel: &str) -> Option<String> {
    let p = dir.abs(rel)?;
    let size = std::fs::metadata(&p).ok().filter(std::fs::Metadata::is_file)?.len();
    let h = dir.hash_of(rel)?;
    Some(hash(&json!({ "h": h, "n": size })))
}

/// 等著從別台拿的共用檔案
struct Pending {
    msg: SyncMsg,
    /// 收到時本機已知的版本(上次同步的)
    base: Option<String>,
    next: Instant,
    running: bool,
    tries: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Known {
    hash: String,
    ts: i64,
}

impl Known {
    /// 比較新; 時間一樣時用雜湊值決定, 每台的結論都一樣, 最後會收斂
    fn newer_than(&self, o: &Known) -> bool {
        (self.ts, &self.hash) > (o.ts, &o.hash)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMsg {
    key: String,
    ts: i64,
    origin: String,
    hash: String,
    /// null = 刪除(播放清單)
    value: Value,
}

const DELETED: &str = "deleted";

fn hash(v: &Value) -> String {
    if v.is_null() {
        return DELETED.into();
    }
    let s = serde_json::to_string(v).unwrap_or_default();
    digest(&SHA256, s.as_bytes()).as_ref().iter().take(10).map(|b| format!("{b:02x}")).collect()
}

fn mtime(p: &Path) -> i64 {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(p).map(|m| m.mtime()).unwrap_or(0)
}

/// 用引號包起來, 讓 CLI 把整個值當成一個參數
fn quote(v: &str) -> String {
    format!("\"{}\"", v.replace('\\', "\\\\").replace('"', "\\\""))
}

pub struct Sync {
    deps: Deps,
    known: BTreeMap<String, Known>,
    /// 這次連線收到的群組資料
    remote: HashMap<String, Known>,
    /// 要重新送出的(收到比較舊的資料)
    resend: HashSet<String>,
    path: PathBuf,
    dirty: bool,
    ready_at: Option<Instant>,
    /// 共用檔案: 等著拿的, 與拿到後要記下的已知狀態
    pending: Arc<Mutex<HashMap<String, Pending>>>,
    applied: Arc<Mutex<Vec<(String, Known)>>>,
}

impl Sync {
    pub fn new(deps: Deps) -> Self {
        let path = PathBuf::from(STATE_FILE);
        let known = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self {
            deps,
            known,
            remote: HashMap::new(),
            resend: HashSet::new(),
            path,
            dirty: false,
            ready_at: None,
            pending: Arc::default(),
            applied: Arc::default(),
        }
    }

    /// 新的連線: 等保留訊息到齊再開始
    pub fn connected(&mut self) {
        self.remote.clear();
        self.ready_at = Some(Instant::now() + WARMUP);
        // 先記下本機每一項目前的狀態(用它本身的時間), 群組裡比較舊的資料才不會蓋掉本機的
        for (key, (value, natural)) in self.local_items() {
            // 共用檔案: 還沒同步過的要和群組的比對(可能兩邊都有不同內容的同名檔案), 不先記下
            if key.starts_with(SHARED_KEY) {
                continue;
            }
            self.known.entry(key).or_insert_with(|| Known { hash: hash(&value), ts: natural });
        }
    }

    /// 本機目前的每一項: key → (內容, 本身的時間)
    fn local_items(&self) -> BTreeMap<String, (Value, i64)> {
        let mut out = BTreeMap::new();
        let bdir = self.deps.books.dir();
        for (file, p) in self.deps.books.lib().load_progress(&bdir) {
            if p.updated > 0 {
                let ts = p.updated as i64;
                out.insert(format!("book:{file}"), (serde_json::to_value(p).unwrap_or(Value::Null), ts));
            }
        }
        let mdir = self.deps.music.dir();
        for (name, files) in mlib::playlists(&mdir) {
            let ts = mtime(&mlib::playlist_path(&mdir, &name));
            out.insert(format!("playlist:{name}"), (Value::from(files), ts));
        }
        // 待辦: 每一項一筆, 時間用它最後修改的時間; 標籤也是每個一筆
        for (id, v, ts) in self.deps.todo.sync_items() {
            out.insert(format!("todo:{id}"), (v, ts));
        }
        for (id, v, ts) in self.deps.todo.sync_tags() {
            out.insert(format!("todotag:{id}"), (v, ts));
        }
        // 行事曆: 每個行程一筆
        for (id, v, ts) in self.deps.calendar.sync_items() {
            out.insert(format!("event:{id}"), (v, ts));
        }
        let settings = self.deps.settings.read().unwrap();
        for k in SETTING_KEYS {
            if let Some((v, is_default)) = settings.get(*k) {
                // 設定沒有時間: 預設值用 0, 有設定過的用 1,
                // 第一次加入群組時採用群組的設定, 但不會被別台的預設值蓋掉
                out.insert(format!("setting:{k}"), (Value::from(v.clone()), i64::from(!*is_default)));
            }
        }
        drop(settings);
        // 共用資料夾: 每個檔案一筆
        for e in self.deps.shared_dir.files() {
            out.insert(format!("{SHARED_KEY}{}", e.path), (file_value(&e), e.mtime));
        }
        out
    }

    /// 定時檢查: 送出本機改變的項目
    pub fn poll(&mut self, conn: &Conn, now: i64) {
        if self.ready_at.is_none_or(|t| Instant::now() < t) {
            return;
        }
        // 正在從別台拿的檔案: 寫到一半不要當成本機修改.
        // 先看哪些在拿, 再收拿完的: 反過來的話, 剛好在中間拿完的檔案會兩邊都沒算到, 被當成本機改的送出去
        let running: HashSet<String> =
            self.pending.lock().unwrap().iter().filter(|(_, p)| p.running).map(|(k, _)| k.clone()).collect();
        self.take_applied();
        let items = self.local_items();
        let mut send: Vec<(String, Value, Known)> = Vec::new();
        for (key, (value, natural)) in &items {
            if running.contains(key) {
                continue;
            }
            let h = hash(value);
            let known = self.known.get(key).cloned();
            let k = match &known {
                // 第一次看到: 用它本身的時間, 不要蓋掉群組比較新的資料
                None => Known { hash: h.clone(), ts: *natural },
                Some(k) if k.hash != h => Known {
                    hash: h.clone(),
                    // 閱讀進度、待辦有自己的修改時間, 比較準
                    ts: if (key.starts_with("book:")
                        || key.starts_with("todo:")
                        || key.starts_with("todotag:")
                        || key.starts_with("event:"))
                        && *natural > k.ts
                    {
                        *natural
                    } else {
                        now.max(k.ts + 1)
                    },
                },
                Some(k) => k.clone(),
            };
            let changed = known.as_ref() != Some(&k);
            // 群組裡沒有、或群組的比較舊: 送出
            let group_behind = self.remote.get(key).is_none_or(|r| k.newer_than(r));
            if changed || self.resend.remove(key) || group_behind {
                send.push((key.clone(), value.clone(), k.clone()));
            }
            if changed {
                self.known.insert(key.clone(), k);
                self.dirty = true;
            }
        }
        // 刪除的播放清單、待辦
        let deleted: Vec<String> = self
            .known
            .iter()
            .filter(|(k, v)| {
                (k.starts_with("playlist:")
                    || k.starts_with("todo:")
                    || k.starts_with("todotag:")
                    || k.starts_with("event:")
                    || k.starts_with(SHARED_KEY))
                    && v.hash != DELETED
                    && !items.contains_key(*k)
                    && !running.contains(*k)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in deleted {
            let k = Known { hash: DELETED.into(), ts: now };
            self.known.insert(key.clone(), k.clone());
            self.dirty = true;
            send.push((key, Value::Null, k));
        }
        for (key, value, k) in send {
            // 群組現在有這一份了, 下次檢查不用再送
            self.remote.insert(key.clone(), k.clone());
            let msg = SyncMsg { key: key.clone(), ts: k.ts, origin: conn.me.clone(), hash: k.hash, value };
            let topic = conn.cipher.sync_topic(&conn.group, &key);
            let payload = conn.cipher.seal(&topic, &serde_json::to_vec(&msg).unwrap_or_default());
            let _ = conn.client.try_publish(topic, rumqttc::QoS::AtLeastOnce, true, payload);
        }
        self.save();
        self.run_pending();
    }

    /// 拿到的共用檔案: 記下已知的狀態
    fn take_applied(&mut self) {
        let done: Vec<(String, Known)> = std::mem::take(&mut *self.applied.lock().unwrap());
        for (key, k) in done {
            self.known.insert(key, k);
            self.dirty = true;
        }
    }

    /// 收到共用檔案的新版本: 排進等著拿的清單
    fn queue_shared(&mut self, m: &SyncMsg, known: Option<&Known>) {
        let rel = &m.key[SHARED_KEY.len()..];
        let ok_value = m.value.is_null() || m.value.get("h").and_then(Value::as_str).is_some_and(|h| h.len() == 32);
        if shared_dir::safe(rel).is_none() || !ok_value {
            return;
        }
        let base = known.filter(|k| k.hash != DELETED).map(|k| k.hash.clone());
        let mut pending = self.pending.lock().unwrap();
        let (running, tries) = pending.get(&m.key).map_or((false, 0), |p| (p.running, p.tries));
        pending.insert(m.key.clone(), Pending { msg: m.clone(), base, next: Instant::now(), running, tries });
    }

    /// 開始拿到時間的共用檔案(每個檔案同時只有一個在拿)
    fn run_pending(&self) {
        let now = Instant::now();
        let due: Vec<(String, SyncMsg, Option<String>)> = self
            .pending
            .lock()
            .unwrap()
            .iter_mut()
            .filter(|(_, p)| !p.running && p.next <= now)
            .map(|(k, p)| {
                p.running = true;
                (k.clone(), p.msg.clone(), p.base.clone())
            })
            .collect();
        for (key, msg, base) in due {
            let deps = self.deps.clone();
            let pending = self.pending.clone();
            let applied = self.applied.clone();
            tokio::spawn(async move {
                let r = fetch_shared(&deps, &key, &msg, base).await;
                let mut pend = pending.lock().unwrap();
                let same = pend.get(&key).is_some_and(|p| p.msg.hash == msg.hash && p.msg.ts == msg.ts);
                match r {
                    Ok(note) => {
                        if same {
                            pend.remove(&key);
                        } else if let Some(p) = pend.get_mut(&key) {
                            // 拿的時候又來了更新的版本: 下次以這次的版本為準
                            p.running = false;
                            p.base = (!msg.value.is_null()).then(|| msg.hash.clone());
                        }
                        applied.lock().unwrap().push((key.clone(), Known { hash: msg.hash.clone(), ts: msg.ts }));
                        if let Some((warn, text)) = note {
                            let _ = deps.log.send((warn, format!("cluster: {text}")));
                        }
                    }
                    Err(e) => {
                        let Some(p) = pend.get_mut(&key) else { return };
                        p.running = false;
                        if !same {
                            return;
                        }
                        p.tries += 1;
                        if p.tries >= FETCH_TRIES {
                            pend.remove(&key);
                            let _ = deps.log.send((
                                true,
                                format!("cluster: 拿不到共用檔案 {}, 放棄: {e}", &key[SHARED_KEY.len()..]),
                            ));
                        } else {
                            p.next = Instant::now() + FETCH_RETRY * p.tries.min(10);
                        }
                    }
                }
            });
        }
    }

    fn save(&mut self) {
        if !self.dirty {
            return;
        }
        self.dirty = false;
        let _ = crate::util::save_json(&self.path, &self.known);
    }

    /// 收到群組的資料; 回傳要記錄的訊息
    pub fn on_message(&mut self, conn: &Conn, bus: &Arc<Bus>, topic: &str, m: SyncMsg) -> Option<String> {
        // topic 必須是這個 key 的 topic
        if conn.cipher.sync_topic(&conn.group, &m.key) != topic || hash(&m.value) != m.hash {
            return None;
        }
        // 剛從別台拿到的共用檔案要先記下, 不然下一個版本(一直在改的白板很快就來)會拿舊的當基準,
        // 本機的檔案看起來像自己改過 → 誤判成兩邊都改了
        self.take_applied();
        let incoming = Known { hash: m.hash.clone(), ts: m.ts };
        self.remote.insert(m.key.clone(), incoming.clone());
        let known = self.known.get(&m.key).cloned();
        match &known {
            Some(k) if k.hash == m.hash => {
                // 內容一樣: 只更新時間
                if m.ts > k.ts {
                    self.known.insert(m.key.clone(), incoming);
                    self.dirty = true;
                }
                return None;
            }
            Some(k) if !incoming.newer_than(k) => {
                // 本機的比較新: 送出本機的版本
                if m.origin != conn.me {
                    self.resend.insert(m.key.clone());
                }
                return None;
            }
            _ => {}
        }
        if m.origin == conn.me {
            return None;
        }
        if m.key.starts_with(SHARED_KEY) {
            self.queue_shared(&m, known.as_ref());
            return None;
        }
        let note = self.apply(bus, &m)?;
        self.known.insert(m.key.clone(), incoming);
        self.dirty = true;
        self.save();
        Some(note)
    }

    /// 套用一項; 回傳記錄用的說明
    fn apply(&self, bus: &Arc<Bus>, m: &SyncMsg) -> Option<String> {
        let (kind, name) = m.key.split_once(':')?;
        match kind {
            "book" => {
                let p: Progress = serde_json::from_value(m.value.clone()).ok()?;
                if !books::library::is_safe_path(name) {
                    return None;
                }
                let dir = self.deps.books.dir();
                if !dir.is_dir() {
                    return None;
                }
                self.deps.books.lib().save_progress(&dir, name, p).ok()?;
                Some(format!("同步閱讀進度: {name}(來自 {})", m.origin))
            }
            "playlist" => {
                if !mlib::is_playlist_name(name) {
                    return None;
                }
                let dir = self.deps.music.dir();
                if !dir.is_dir() {
                    return None;
                }
                if m.value.is_null() {
                    let _ = std::fs::remove_file(mlib::playlist_path(&dir, name));
                    Some(format!("同步刪除播放清單: {name}(來自 {})", m.origin))
                } else {
                    let files: Vec<String> = serde_json::from_value(m.value.clone()).ok()?;
                    mlib::write_playlist(&dir, name, &files).ok()?;
                    Some(format!("同步播放清單: {name}(來自 {})", m.origin))
                }
            }
            "todo" => self.deps.todo.apply_sync(name, (!m.value.is_null()).then(|| m.value.clone()), &m.origin),
            "todotag" => self.deps.todo.apply_tag_sync(name, (!m.value.is_null()).then(|| m.value.clone()), &m.origin),
            "event" => self.deps.calendar.apply_sync(name, (!m.value.is_null()).then(|| m.value.clone()), &m.origin),
            "setting" => {
                if !SETTING_KEYS.contains(&name) {
                    return None;
                }
                let value = m.value.as_str()?.to_string();
                let key = name.to_string();
                let remote = self.deps.remote.clone();
                let origin = m.origin.clone();
                // 桌布: 本機沒有這張圖就先從對方抓過來
                let fetch =
                    (key == "wallpaper.current" && value != wallpaper::DEFAULT && wallpaper::is_safe_name(&value))
                        .then(|| self.deps.wallpaper.get().dir.join(&value))
                        .filter(|p| !p.exists());
                let bus = bus.clone();
                tokio::spawn(async move {
                    if let Some(path) = fetch {
                        let uri = format!("/wallpapers/{}", urlencode(&value));
                        match bus.call(&origin, Method::GET, &uri, None, Vec::new()).await {
                            Ok((200, data)) => {
                                if let Some(parent) = path.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                if std::fs::write(&path, data).is_err() {
                                    return;
                                }
                            }
                            _ => return,
                        }
                    }
                    let (tx, _rx) = tokio::sync::oneshot::channel();
                    let _ = remote.send(remote::Request {
                        session: "cluster-sync".into(),
                        peer: format!("cluster:{origin}"),
                        op: remote::Op::Exec,
                        line: format!("settings set {key} {}", quote(&value)),
                        reply: tx,
                    });
                });
                None // 執行設定時 Message 會記錄
            }
            _ => None,
        }
    }
}

/// 要記錄的訊息 (是不是警告, 內容)
type Note = Option<(bool, String)>;

/// 套用一個共用檔案的新版本(需要時跟別台拿內容); 回傳要記錄的訊息 (是不是警告, 內容)
async fn fetch_shared(deps: &Deps, key: &str, msg: &SyncMsg, base: Option<String>) -> Result<Note, String> {
    let rel = key[SHARED_KEY.len()..].to_string();
    let origin = msg.origin.clone();
    let incoming = (!msg.value.is_null()).then(|| msg.hash.clone());
    let dir = deps.shared_dir.clone();
    let blocking = |f: Box<dyn FnOnce() -> Result<Note, String> + Send>| async move {
        tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
    };
    let (d, r, b, i, o) = (dir.clone(), rel.clone(), base.clone(), incoming.clone(), origin.clone());
    let first =
        blocking(Box::new(move || match shared_dir::plan(local_hash(&d, &r).as_deref(), b.as_deref(), i.as_deref()) {
            Plan::Nothing => Ok(Some((false, String::new()))),
            Plan::Trash => d.trash(&r).map(|()| Some((false, format!("同步刪除 共用/{r}(來自 {o})")))),
            Plan::Write | Plan::Conflict => Ok(None),
        }))
        .await?;
    if let Some((warn, text)) = first {
        return Ok((!text.is_empty()).then_some((warn, text)));
    }
    // 跟發出的那台拿, 不在線上就問其他在線上的機器(內容一樣才收)
    let want = msg.value.get("h").and_then(Value::as_str).unwrap_or_default().to_string();
    let mut nodes = vec![origin.clone()];
    nodes.extend(
        deps.state
            .read()
            .unwrap()
            .nodes
            .values()
            .filter(|n| n.online && !n.me && n.name != origin)
            .map(|n| n.name.clone()),
    );
    let uri = format!("/api/notes/shared?path={}&hash={want}", urlencode(&rel));
    let mut data = None;
    let mut err = String::from("沒有機器在線上");
    for n in nodes {
        match deps.bus.call(&n, Method::GET, &uri, None, Vec::new()).await {
            Ok((200, d)) if shared_dir::hash_bytes(&d) == want => {
                data = Some(d);
                break;
            }
            Ok((code, _)) => err = format!("{n} 回應 {code}"),
            Err(e) => err = format!("{n}: {e}"),
        }
    }
    let data = data.ok_or(err)?;
    // 拿的時候本機可能又改了: 重新判斷
    blocking(Box::new(move || {
        match shared_dir::plan(local_hash(&dir, &rel).as_deref(), base.as_deref(), incoming.as_deref()) {
            Plan::Write => dir.write(&rel, &data).map(|()| Some((false, format!("同步 共用/{rel}(來自 {origin})")))),
            Plan::Conflict => {
                let name = dir.conflict_name(&rel, &origin);
                dir.write(&name, &data)?;
                Ok(Some((true, format!("共用/{rel} 兩邊都改了: 這台的版本留著, {origin} 的版本存成 共用/{name}"))))
            }
            Plan::Nothing | Plan::Trash => Ok(None),
        }
    }))
    .await
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(quote(r#"a "b" \c"#), r#""a \"b\" \\c""#);
        assert_eq!(
            crate::parse::split_args(&format!("settings set k {}", quote("台北@25,121; X@1,2"))),
            ["settings", "set", "k", "台北@25,121; X@1,2"]
        );
        assert_eq!(hash(&Value::Null), DELETED);
        assert_eq!(hash(&Value::from("a")), hash(&Value::from("a")));
        assert_ne!(hash(&Value::from("a")), hash(&Value::from("b")));
        assert_eq!(urlencode("桌 1.jpg"), "%E6%A1%8C%201.jpg");
    }
}
