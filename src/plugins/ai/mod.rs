//! AI plugin: 用 Google Gemini 的 AI 助理。
//!
//! - 網頁的「AI」App 聊天(可以貼圖片), 郵件看信時可以摘要、翻譯; TUI 用 `ai ask`
//! - AI 可以呼叫 cng6 的功能: 查郵件、待辦、發票、天氣、cluster 狀態(見 tools.rs)
//! - API key 只放在一台(ai-key, 權限 600); `ai.node` 設定(cluster 同步)記錄是哪台,
//!   其他機器的網頁與指令都經由 cluster 轉給那台
//! - 對話存在 ai-chats.json(權限 600), 手機和電腦看到同一份
//! - 回答在背景產生, 網頁用 long-poll 一邊收一邊顯示
//! - 定時任務(tasks.rs): 每天固定時間讓 AI 執行指示, 結果放在一個對話裡並推播
//! - 讀照片: 在背景請 AI 看相簿的每張照片(縮圖), 寫一句描述與關鍵字, 之後可以用文字找照片

pub mod gemini;
pub mod tasks;
pub mod tools;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::plugin::{Ctx, Plugin};
use crate::webui::{Card, Status, WebMeta};

const CHATS_FILE: &str = "ai-chats.json";
const KEY_FILE: &str = "ai-key";
/// 自動用最新的 Flash 模型(便宜、快)
pub const DEFAULT_MODEL: &str = "gemini-flash-latest";
const MAX_CHATS: usize = 200;
/// 一次回答最多呼叫幾輪工具
const MAX_ROUNDS: usize = 8;
/// 一則訊息最多幾張圖片、每張多大(base64 前)
pub const MAX_IMAGES: usize = 4;
pub const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub created: i64,
    pub updated: i64,
    /// Gemini 的 contents, 原樣保存(下一輪原樣送回去)
    pub contents: Vec<Value>,
    /// 顯示用的文字: 第幾個 content → 顯示的內容(例如郵件摘要只顯示「摘要這封信」, 不顯示整封信)
    #[serde(default)]
    pub display: BTreeMap<usize, String>,
}

/// 正在產生的回答
#[derive(Default)]
struct Run {
    running: bool,
    partial: String,
    status: String,
    error: Option<String>,
    stop: Arc<AtomicBool>,
}

/// 新訊息附的圖片
#[derive(Deserialize, Clone)]
pub struct Image {
    pub mime: String,
    /// base64
    pub data: String,
}

#[derive(Serialize)]
pub struct ChatMeta {
    pub id: String,
    pub title: String,
    pub updated: i64,
    pub running: bool,
}

#[derive(Serialize)]
pub struct MsgView {
    pub role: &'static str,
    pub text: String,
    /// 圖片: (content 的位置, part 的位置), 用 /api/ai/chats/{id}/img/{c}/{p} 取得
    pub images: Vec<(usize, usize)>,
    /// 用過的工具(中文說明)
    pub tools: Vec<String>,
}

#[derive(Serialize)]
pub struct ChatView {
    pub id: String,
    pub title: String,
    pub messages: Vec<MsgView>,
    pub running: bool,
    pub partial: String,
    pub status: String,
    pub error: Option<String>,
}

struct Inner {
    chats_file: PathBuf,
    key_file: PathBuf,
    /// 兩個都要鎖時, 一定先鎖 chats 再鎖 runs(順序相反會死結)
    chats: Mutex<Vec<Chat>>,
    runs: Mutex<HashMap<String, Run>>,
    key: RwLock<String>,
    model: RwLock<String>,
    node: RwLock<String>,
    ver: tokio::sync::watch::Sender<u64>,
    deps: tools::Deps,
    logs: Mutex<Vec<(bool, String)>>,
    /// 要執行的 CLI 指令(例如設定 key 後同步 ai.node)
    cmds: Mutex<Vec<String>>,
    /// TUI 目前的對話
    cli_chat: Mutex<Option<String>>,
    tasks_file: PathBuf,
    tasks: Mutex<Vec<tasks::Task>>,
    /// 推播(定時任務完成時通知; app 建好推播後才設定)
    push: Mutex<Option<crate::plugins::web::push::Shared>>,
    /// 照片描述的進度
    photo_job: Mutex<PhotoJob>,
}

/// 照片描述的背景工作
#[derive(Default, Clone, Serialize)]
pub struct PhotoJob {
    pub running: bool,
    /// 這次描述了幾張、還剩幾張
    pub done: usize,
    pub left: usize,
    pub failed: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip)]
    stop: bool,
}

/// 和網頁伺服器共用的狀態
#[derive(Clone)]
pub struct Shared(Arc<Inner>);

use crate::util::{now, write_private};

fn new_id() -> String {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 5];
    let _ = ring::rand::SystemRandom::new().fill(&mut b);
    format!("{:x}{}", now(), b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

/// 單行、最多 n 個字
fn short(s: &str, n: usize) -> String {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > n { one.chars().take(n).collect::<String>() + "…" } else { one }
}

fn is_tool_result(c: &Value) -> bool {
    c["parts"].as_array().is_some_and(|p| p.iter().any(|x| x.get("functionResponse").is_some()))
}

fn has_call(c: &Value) -> bool {
    c["parts"].as_array().is_some_and(|p| p.iter().any(|x| x.get("functionCall").is_some()))
}

/// 模型這一則的文字
fn model_text(c: &Value) -> String {
    c["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["thought"].as_bool() != Some(true))
        .filter_map(|p| p["text"].as_str())
        .collect()
}

/// 加新訊息前整理: 去掉沒做完的工具呼叫(例如中途停止), 對話要能接著送
fn repair(contents: &mut Vec<Value>) {
    loop {
        match contents.last() {
            Some(c) if c["role"] == "model" && has_call(c) => {
                contents.pop();
            }
            Some(c) if is_tool_result(c) => {
                contents.pop();
            }
            _ => break,
        }
    }
}

impl Shared {
    pub fn new(deps: tools::Deps) -> Self {
        Self::with_dir(PathBuf::from(crate::paths::DATA_DIR), deps)
    }

    fn with_dir(dir: PathBuf, deps: tools::Deps) -> Self {
        let chats_file = dir.join(CHATS_FILE);
        let key_file = dir.join(KEY_FILE);
        let chats = std::fs::read(&chats_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let key = std::fs::read_to_string(&key_file).unwrap_or_default().trim().to_string();
        let tasks_file = dir.join(tasks::FILE);
        let task_list =
            std::fs::read(&tasks_file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self(Arc::new(Inner {
            tasks_file,
            tasks: Mutex::new(task_list),
            push: Mutex::new(None),
            photo_job: Mutex::new(PhotoJob::default()),
            chats_file,
            key_file,
            chats: Mutex::new(chats),
            runs: Mutex::new(HashMap::new()),
            key: RwLock::new(key),
            model: RwLock::new(DEFAULT_MODEL.into()),
            node: RwLock::new(String::new()),
            ver: tokio::sync::watch::channel(0).0,
            deps,
            logs: Mutex::new(Vec::new()),
            cmds: Mutex::new(Vec::new()),
            cli_chat: Mutex::new(None),
        }))
    }

    fn log(&self, warn: bool, text: impl Into<String>) {
        self.0.logs.lock().unwrap().push((warn, text.into()));
    }

    fn bump(&self) {
        self.0.ver.send_modify(|v| *v += 1);
    }

    pub fn version(&self) -> u64 {
        *self.0.ver.borrow()
    }

    /// 等到有任何變化(或逾時), 回傳新的版本
    pub async fn wait(&self, after: u64, secs: u64) -> u64 {
        let mut rx = self.0.ver.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(secs), rx.wait_for(|v| *v != after)).await;
        *rx.borrow()
    }

    pub fn configured(&self) -> bool {
        !self.0.key.read().unwrap().is_empty()
    }

    pub fn model(&self) -> String {
        self.0.model.read().unwrap().clone()
    }

    /// 單次問答, 要求回傳 JSON(給其他 plugin 用, 例如古地名)。會花幾秒, 不要在 async 裡直接呼叫
    pub fn ask_json(&self, prompt: &str) -> Result<Value, String> {
        self.ask_json_parts(vec![json!({ "text": prompt })])
    }

    /// 同 `ask_json`, 可以帶圖片(例如讀截圖)
    pub fn ask_json_parts(&self, parts: Vec<Value>) -> Result<Value, String> {
        let key = self.0.key.read().unwrap().clone();
        if key.is_empty() {
            return Err("還沒有設定 AI 的 API key(到 AI app 設定)".into());
        }
        let model = self.model();
        let mut tries = 0;
        loop {
            match gemini::generate_json(&key, &model, parts.clone()) {
                Err(e) if tries < 1 && (e.contains("太忙") || e.contains("沒有回應")) => {
                    tries += 1;
                    std::thread::sleep(Duration::from_secs(5));
                }
                r => return r,
            }
        }
    }

    /// 同 `ask_json_parts`, AI 設定在別台(`ai.node`)時經由 cluster 送過去。
    /// 會花幾秒, 要在一般的執行緒呼叫(不能在 async 裡)
    pub fn ask_json_routed(&self, parts: Vec<Value>) -> Result<Value, String> {
        match self.remote() {
            None => self.ask_json_parts(parts),
            Some(node) => {
                let rt =
                    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
                rt.block_on(remote_call(self.cluster(), &node, "POST", "/api/ai/json", Some(json!({ "parts": parts }))))
            }
        }
    }

    pub fn me(&self) -> String {
        self.0.deps.cluster.name()
    }

    pub fn cluster(&self) -> &crate::plugins::cluster::Shared {
        &self.0.deps.cluster
    }

    /// AI 在別台時回傳那台的名稱
    pub fn remote(&self) -> Option<String> {
        let n = self.0.node.read().unwrap().clone();
        (!n.is_empty() && n != self.me()).then_some(n)
    }

    /// 設定 API key(空字串移除); 先向 Gemini 確認能用。會花幾秒, 不要在 async 裡直接呼叫
    pub fn set_key(&self, key: &str) -> Result<(), String> {
        let key = key.trim();
        if key.is_empty() {
            let _ = std::fs::remove_file(&self.0.key_file);
            self.0.key.write().unwrap().clear();
            self.0.cmds.lock().unwrap().push("/settings reset ai.node".into());
            self.bump();
            return Ok(());
        }
        // 只擋放不進 HTTP header 的字元; 能不能用交給 Gemini 判斷(key 有 AIza… 和 AQ.… 等格式)
        if !key.chars().all(|c| c.is_ascii_graphic()) || key.len() < 20 {
            return Err("API key 格式不對".into());
        }
        gemini::models(key)?;
        write_private(&self.0.key_file, key.as_bytes())?;
        *self.0.key.write().unwrap() = key.to_string();
        // 告訴 cluster 的其他機器: AI 在這台
        self.0.cmds.lock().unwrap().push(format!("/settings set ai.node {}", self.me()));
        self.bump();
        Ok(())
    }

    /// 換模型(寫進設定, cluster 同步)
    pub fn set_model(&self, model: &str) -> Result<(), String> {
        let m = model_name(model)?;
        self.0.cmds.lock().unwrap().push(format!("/settings set ai.model {m}"));
        Ok(())
    }

    pub fn models(&self) -> Result<Vec<String>, String> {
        let key = self.0.key.read().unwrap().clone();
        if key.is_empty() {
            return Err("還沒有設定 API key".into());
        }
        gemini::models(&key)
    }

    pub fn list(&self) -> Vec<ChatMeta> {
        // 鎖的順序一律是 chats → runs(view、create 也是), 反過來會互相等住(死結)
        let chats = self.0.chats.lock().unwrap();
        let runs = self.0.runs.lock().unwrap();
        let mut v: Vec<ChatMeta> = chats
            .iter()
            .map(|c| ChatMeta {
                id: c.id.clone(),
                title: if c.title.is_empty() { "新對話".into() } else { c.title.clone() },
                updated: c.updated,
                running: runs.get(&c.id).is_some_and(|r| r.running),
            })
            .collect();
        v.sort_by_key(|c| std::cmp::Reverse(c.updated));
        v
    }

    fn save(&self, chats: &[Chat]) {
        match serde_json::to_vec(chats) {
            Ok(b) => {
                if let Err(e) = write_private(&self.0.chats_file, &b) {
                    self.log(true, format!("ai: {e}"));
                }
            }
            Err(e) => self.log(true, format!("ai: {e}")),
        }
    }

    pub fn create(&self) -> String {
        let id = new_id();
        let mut chats = self.0.chats.lock().unwrap();
        chats.push(Chat { id: id.clone(), created: now(), updated: now(), ..Default::default() });
        // 太多時刪掉最舊的(沒有在回答中的)
        if chats.len() > MAX_CHATS {
            let runs = self.0.runs.lock().unwrap();
            chats.sort_by_key(|c| std::cmp::Reverse(c.updated));
            let mut keep = 0;
            chats.retain(|c| {
                keep += 1;
                keep <= MAX_CHATS || runs.get(&c.id).is_some_and(|r| r.running)
            });
        }
        self.save(&chats);
        drop(chats);
        self.bump();
        id
    }

    pub fn exists(&self, id: &str) -> bool {
        self.0.chats.lock().unwrap().iter().any(|c| c.id == id)
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        if let Some(r) = self.0.runs.lock().unwrap().remove(id) {
            r.stop.store(true, Ordering::Relaxed);
        }
        let mut chats = self.0.chats.lock().unwrap();
        let n = chats.len();
        chats.retain(|c| c.id != id);
        if chats.len() == n {
            return Err("找不到這個對話".into());
        }
        self.save(&chats);
        drop(chats);
        self.bump();
        Ok(())
    }

    pub fn rename(&self, id: &str, title: &str) -> Result<(), String> {
        let mut chats = self.0.chats.lock().unwrap();
        let c = chats.iter_mut().find(|c| c.id == id).ok_or("找不到這個對話")?;
        c.title = short(title, 60);
        self.save(&chats);
        drop(chats);
        self.bump();
        Ok(())
    }

    /// 圖片(content 位置, part 位置) → (mime, base64)
    pub fn image(&self, id: &str, c: usize, p: usize) -> Option<(String, String)> {
        let chats = self.0.chats.lock().unwrap();
        let part = &chats.iter().find(|x| x.id == id)?.contents.get(c)?["parts"][p]["inlineData"];
        Some((part["mimeType"].as_str()?.to_string(), part["data"].as_str()?.to_string()))
    }

    pub fn view(&self, id: &str) -> Option<ChatView> {
        let chats = self.0.chats.lock().unwrap();
        let c = chats.iter().find(|c| c.id == id)?;
        let mut msgs: Vec<MsgView> = Vec::new();
        for (i, content) in c.contents.iter().enumerate() {
            if is_tool_result(content) {
                continue;
            }
            let parts = content["parts"].as_array().cloned().unwrap_or_default();
            if content["role"] == "model" {
                let tools: Vec<String> = parts
                    .iter()
                    .filter_map(|p| p["functionCall"]["name"].as_str())
                    .map(|n| tools::label(n).to_string())
                    .collect();
                let text = model_text(content);
                // 工具呼叫和後面的回答併成同一則
                match msgs.last_mut() {
                    Some(m) if m.role == "model" => {
                        m.tools.extend(tools);
                        if !text.is_empty() {
                            if !m.text.is_empty() {
                                m.text.push_str("\n\n");
                            }
                            m.text.push_str(&text);
                        }
                    }
                    _ => msgs.push(MsgView { role: "model", text, images: Vec::new(), tools }),
                }
            } else {
                let text =
                    c.display.get(&i).cloned().unwrap_or_else(|| {
                        parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n")
                    });
                let images = parts
                    .iter()
                    .enumerate()
                    .filter(|(_, p)| p.get("inlineData").is_some())
                    .map(|(k, _)| (i, k))
                    .collect();
                msgs.push(MsgView { role: "user", text, images, tools: Vec::new() });
            }
        }
        let runs = self.0.runs.lock().unwrap();
        let r = runs.get(id);
        Some(ChatView {
            id: c.id.clone(),
            title: if c.title.is_empty() { "新對話".into() } else { c.title.clone() },
            messages: msgs,
            running: r.is_some_and(|r| r.running),
            partial: r.map(|r| r.partial.clone()).unwrap_or_default(),
            status: r.map(|r| r.status.clone()).unwrap_or_default(),
            error: r.and_then(|r| r.error.clone()),
        })
    }

    /// 送出新訊息並開始回答。`display` 是顯示用的文字(例如郵件摘要不顯示整封信)
    pub fn send(&self, id: &str, text: &str, images: Vec<Image>, display: Option<String>) -> Result<(), String> {
        if !self.configured() {
            return Err("還沒有設定 Gemini API key".into());
        }
        let text = text.trim();
        if text.is_empty() && images.is_empty() {
            return Err("內容是空的".into());
        }
        if images.len() > MAX_IMAGES {
            return Err(format!("一次最多 {MAX_IMAGES} 張圖片"));
        }
        if images.iter().any(|i| i.data.len() / 4 * 3 > MAX_IMAGE_BYTES || !i.mime.starts_with("image/")) {
            return Err("圖片太大或格式不對".into());
        }
        if self.0.runs.lock().unwrap().get(id).is_some_and(|r| r.running) {
            return Err("還在回答上一則".into());
        }
        let mut parts: Vec<Value> =
            images.iter().map(|i| json!({ "inlineData": { "mimeType": i.mime, "data": i.data } })).collect();
        if !text.is_empty() {
            parts.push(json!({ "text": text }));
        }
        {
            let mut chats = self.0.chats.lock().unwrap();
            let c = chats.iter_mut().find(|c| c.id == id).ok_or("找不到這個對話")?;
            repair(&mut c.contents);
            let n = c.contents.len();
            c.display.retain(|k, _| *k < n);
            // 上一則沒有得到回答(例如出錯): 接在同一則後面
            match c.contents.last_mut() {
                Some(last) if last["role"] == "user" => {
                    if let Some(p) = last["parts"].as_array_mut() {
                        p.extend(parts);
                    }
                    if let Some(d) = display.clone() {
                        c.display.insert(n - 1, d);
                    }
                }
                _ => {
                    c.contents.push(json!({ "role": "user", "parts": parts }));
                    if let Some(d) = display.clone() {
                        c.display.insert(n, d);
                    }
                }
            }
            if c.title.is_empty() {
                let t = display.as_deref().unwrap_or(text);
                c.title = short(if t.is_empty() { "圖片" } else { t }, 40);
            }
            c.updated = now();
            self.save(&chats);
        }
        self.start(id);
        Ok(())
    }

    /// 上一則出錯時再試一次
    pub fn retry(&self, id: &str) -> Result<(), String> {
        let last_user = {
            let mut chats = self.0.chats.lock().unwrap();
            let c = chats.iter_mut().find(|c| c.id == id).ok_or("找不到這個對話")?;
            repair(&mut c.contents);
            c.contents.last().is_some_and(|l| l["role"] == "user")
        };
        if !last_user {
            return Err("沒有要重試的訊息".into());
        }
        if self.0.runs.lock().unwrap().get(id).is_some_and(|r| r.running) {
            return Err("還在回答中".into());
        }
        self.start(id);
        Ok(())
    }

    pub fn stop(&self, id: &str) {
        if let Some(r) = self.0.runs.lock().unwrap().get(id) {
            r.stop.store(true, Ordering::Relaxed);
        }
    }

    fn start(&self, id: &str) {
        let stop = Arc::new(AtomicBool::new(false));
        self.0.runs.lock().unwrap().insert(
            id.to_string(),
            Run { running: true, status: "思考中…".into(), stop: stop.clone(), ..Default::default() },
        );
        self.bump();
        let me = self.clone();
        let id = id.to_string();
        std::thread::Builder::new()
            .name("ai".into())
            .spawn(move || {
                let err = me.run(&id, &stop).err();
                if let Some(r) = me.0.runs.lock().unwrap().get_mut(&id) {
                    r.running = false;
                    r.partial.clear();
                    r.status.clear();
                    r.error = err;
                }
                me.bump();
            })
            .ok();
    }

    fn with_run(&self, id: &str, f: impl FnOnce(&mut Run)) {
        if let Some(r) = self.0.runs.lock().unwrap().get_mut(id) {
            f(r);
        }
        self.bump();
    }

    /// 把一則 content 加到對話後面並存檔
    fn push(&self, id: &str, content: Value) {
        let mut chats = self.0.chats.lock().unwrap();
        if let Some(c) = chats.iter_mut().find(|c| c.id == id) {
            c.contents.push(content);
            c.updated = now();
            self.save(&chats);
        }
    }

    fn system_prompt(&self) -> String {
        let t = chrono::Local::now();
        let wd =
            ["一", "二", "三", "四", "五", "六", "日"][chrono::Datelike::weekday(&t).num_days_from_monday() as usize];
        let accounts: Vec<String> = self.0.deps.mail.accounts().into_iter().map(|a| a.name).collect();
        format!(
            "你是 cng6 裡的 AI 助理。cng6(Controller Next Generation Six)是使用者自己架設的系統, \
由幾台機器組成 cluster, 有郵件、待辦清單、行事曆、電子發票、天氣、音樂、電子書、筆記、相簿等功能。\n\
- 用繁體中文(台灣用語)回答, 除非使用者用別的語言\n\
- 可以用 Markdown(標題、清單、表格、程式碼區塊)\n\
- 需要使用者的資料時用工具查, 不要猜; 查不到就直說\n\
- 新增或修改待辦、行程前, 如果使用者的意思不清楚先確認; 刪除行程前一定要先確認\n\
- 改檔名、改歌曲資訊這類修改使用者檔案的動作, 一定要先列出要怎麼改, 使用者同意後才做\n\
- 刪除(移到垃圾桶)或封存郵件前, 一定要先用 search_mail 查出來, 告訴使用者總共幾封、列出幾封例子, 使用者同意後才做\n\
- 回答簡潔, 先講重點\n\n\
現在時間: {} (星期{wd})\n這台機器: {}\nGmail 帳號: {}",
            t.format("%Y-%m-%d %H:%M"),
            self.me(),
            if accounts.is_empty() { "(沒有)".to_string() } else { accounts.join(", ") },
        )
    }

    /// 產生回答(在背景 thread 執行): 串流接收, 需要時呼叫工具再繼續
    fn run(&self, id: &str, stop: &AtomicBool) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
        let key = self.0.key.read().unwrap().clone();
        let model = self.model();
        let system = self.system_prompt();
        let decls = tools::declarations();
        for _ in 0..MAX_ROUNDS {
            let contents = {
                let chats = self.0.chats.lock().unwrap();
                chats.iter().find(|c| c.id == id).ok_or("對話已刪除")?.contents.clone()
            };
            let res = gemini::stream(&key, &model, &system, &contents, &decls, stop, |t| {
                self.with_run(id, |r| {
                    r.partial.push_str(t);
                    r.status.clear();
                });
            });
            let reply = match res {
                Ok(r) => r,
                Err(e) => {
                    // 已經收到的部分留著
                    let partial = self.0.runs.lock().unwrap().get(id).map(|r| r.partial.clone()).unwrap_or_default();
                    if !partial.is_empty() {
                        self.push(id, json!({ "role": "model", "parts": [{ "text": partial }] }));
                    }
                    return Err(e);
                }
            };
            let stopped = stop.load(Ordering::Relaxed);
            let mut parts = reply.parts;
            if stopped {
                // 停止: 只留文字
                parts.retain(|p| p.get("functionCall").is_none());
            }
            if parts.is_empty() {
                if stopped {
                    return Ok(());
                }
                return Err(match reply.finish.as_str() {
                    "SAFETY" | "PROHIBITED_CONTENT" | "BLOCKLIST" => "Gemini 因為安全規則沒有回答".to_string(),
                    "" | "STOP" => "Gemini 沒有回應".to_string(),
                    f => format!("Gemini 沒有回應({f})"),
                });
            }
            let calls: Vec<Value> = parts.iter().filter(|p| p.get("functionCall").is_some()).cloned().collect();
            self.push(id, json!({ "role": "model", "parts": parts }));
            self.with_run(id, |r| r.partial.clear());
            if calls.is_empty() || stopped {
                if reply.finish == "MAX_TOKENS" {
                    return Err("回答太長, 被截斷了".into());
                }
                return Ok(());
            }
            let mut results = Vec::new();
            for c in calls {
                let f = &c["functionCall"];
                let name = f["name"].as_str().unwrap_or("");
                self.with_run(id, |r| r.status = format!("{}…", tools::label(name)));
                let out = match self.local_tool(name, &f["args"]) {
                    Some(v) => v,
                    None => rt.block_on(tools::run(&self.0.deps, name, &f["args"])),
                };
                let mut fr = json!({ "name": name, "response": { "result": out } });
                if let Some(cid) = f.get("id") {
                    fr["id"] = cid.clone();
                }
                results.push(json!({ "functionResponse": fr }));
            }
            self.push(id, json!({ "role": "user", "parts": results }));
            self.with_run(id, |r| r.status = "思考中…".into());
        }
        Err("工具呼叫太多次, 先停下來".into())
    }

    /// 問一個問題並等回答(TUI 與別台的 `ai ask` 用); chat 是 None 或不存在時開新的對話
    pub async fn ask(&self, chat: Option<String>, text: &str) -> Result<(String, String), String> {
        let id = match chat.filter(|c| self.exists(c)) {
            Some(c) => c,
            None => self.create(),
        };
        let before = self.0.chats.lock().unwrap().iter().find(|c| c.id == id).map_or(0, |c| c.contents.len());
        self.send(&id, text, Vec::new(), None)?;
        loop {
            let v = self.version();
            let running = self.0.runs.lock().unwrap().get(&id).is_some_and(|r| r.running);
            if !running {
                break;
            }
            self.wait(v, 30).await;
        }
        if let Some(e) = self.0.runs.lock().unwrap().get(&id).and_then(|r| r.error.clone()) {
            return Err(e);
        }
        let chats = self.0.chats.lock().unwrap();
        let c = chats.iter().find(|c| c.id == id).ok_or("對話已刪除")?;
        let answer: Vec<String> = c
            .contents
            .iter()
            .skip(before)
            .filter(|x| x["role"] == "model")
            .map(model_text)
            .filter(|t| !t.is_empty())
            .collect();
        Ok((id, answer.join("\n\n")))
    }
}

// ---------------------------------------------------------------- 定時任務、讀照片

impl Shared {
    /// 設定推播(app 建好推播之後)
    /// 設定文件歸檔(文件歸檔用到 AI, 比 AI 晚建立)
    pub fn set_docs(&self, docs: crate::plugins::docs::Shared) {
        let _ = self.0.deps.docs.set(docs);
    }

    /// 設定物品與保固(同上)
    pub fn set_items(&self, items: crate::plugins::items::Shared) {
        let _ = self.0.deps.items.set(items);
    }

    pub fn set_push(&self, push: crate::plugins::web::push::Shared) {
        *self.0.push.lock().unwrap() = Some(push);
    }

    pub fn tasks(&self) -> Vec<tasks::Task> {
        self.0.tasks.lock().unwrap().clone()
    }

    fn save_tasks(&self, list: &[tasks::Task]) -> Result<(), String> {
        write_private(&self.0.tasks_file, &serde_json::to_vec_pretty(list).unwrap_or_default())
    }

    fn apply_task(t: &mut tasks::Task, i: tasks::Input) -> Result<(), String> {
        if let Some(n) = i.name {
            let n = n.trim();
            if n.is_empty() || n.chars().count() > 60 {
                return Err("名稱不能是空的(60 字以內)".into());
            }
            t.name = n.to_string();
        }
        if let Some(p) = i.prompt {
            let p = p.trim();
            if p.is_empty() || p.chars().count() > 4000 {
                return Err("要 AI 做什麼不能是空的(4000 字以內)".into());
            }
            t.prompt = p.to_string();
        }
        if let Some(x) = i.time {
            t.time = tasks::parse_time(&x)?;
        }
        if let Some(d) = i.days {
            t.days = tasks::parse_days(&d)?;
        }
        if let Some(e) = i.enabled {
            t.enabled = e;
        }
        if let Some(p) = i.push {
            t.push = p;
        }
        Ok(())
    }

    pub fn add_task(&self, i: tasks::Input) -> Result<tasks::Task, String> {
        let mut t = tasks::Task {
            id: new_id(),
            name: String::new(),
            prompt: String::new(),
            time: String::new(),
            days: Vec::new(),
            enabled: true,
            push: true,
            chat: None,
            last_run: None,
            last_error: None,
            created: now(),
        };
        if i.name.is_none() || i.prompt.is_none() || i.time.is_none() {
            return Err("要有名稱、指示和時間".into());
        }
        Self::apply_task(&mut t, i)?;
        let mut list = self.0.tasks.lock().unwrap();
        if list.len() >= 50 {
            return Err("定時任務太多了(最多 50 個)".into());
        }
        list.push(t.clone());
        self.save_tasks(&list)?;
        drop(list);
        self.bump();
        Ok(t)
    }

    pub fn update_task(&self, id: &str, i: tasks::Input) -> Result<tasks::Task, String> {
        let mut list = self.0.tasks.lock().unwrap();
        let t = list.iter_mut().find(|t| t.id == id).ok_or("找不到這個定時任務")?;
        let mut new = t.clone();
        Self::apply_task(&mut new, i)?;
        *t = new.clone();
        self.save_tasks(&list)?;
        drop(list);
        self.bump();
        Ok(new)
    }

    pub fn delete_task(&self, id: &str) -> Result<tasks::Task, String> {
        let mut list = self.0.tasks.lock().unwrap();
        let i = list.iter().position(|t| t.id == id).ok_or("找不到這個定時任務")?;
        let t = list.remove(i);
        self.save_tasks(&list)?;
        drop(list);
        self.bump();
        Ok(t)
    }

    fn set_task_state(&self, id: &str, f: impl FnOnce(&mut tasks::Task)) {
        let mut list = self.0.tasks.lock().unwrap();
        if let Some(t) = list.iter_mut().find(|t| t.id == id) {
            f(t);
            let _ = self.save_tasks(&list);
        }
        drop(list);
        self.bump();
    }

    /// 執行一個定時任務(背景): 在它的對話裡送出指示, 等 AI 回答完, 推播結果。回傳對話 id
    pub fn run_task(&self, id: &str) -> Result<String, String> {
        if !self.configured() {
            return Err("還沒有設定 Gemini API key".into());
        }
        let t = self.tasks().into_iter().find(|t| t.id == id).ok_or("找不到這個定時任務")?;
        let chat = match t.chat.clone().filter(|c| self.exists(c)) {
            Some(c) => c,
            None => {
                let c = self.create();
                let _ = self.rename(&c, &format!("定時 · {}", t.name));
                c
            }
        };
        if self.0.runs.lock().unwrap().get(&chat).is_some_and(|r| r.running) {
            return Err("上一次還在執行".into());
        }
        let started = now();
        self.set_task_state(id, |x| {
            x.chat = Some(chat.clone());
            x.last_run = Some(started);
            x.last_error = None;
        });
        let before = self.0.chats.lock().unwrap().iter().find(|c| c.id == chat).map_or(0, |c| c.contents.len());
        let when = chrono::Local::now().format("%m/%d %H:%M");
        let prompt = format!(
            "(這是定時任務「{}」在 {when} 自動執行, 使用者現在不在線上: 不要反問, 需要資料就用工具查, 直接完成。\
             回答的第一行寫一句重點摘要(會當成推播通知的內容), 後面再寫細節。)\n\n{}",
            t.name, t.prompt
        );
        self.send(&chat, &prompt, Vec::new(), Some(format!("定時 · {}({})\n{}", t.name, when, t.prompt)))?;
        let me = self.clone();
        let (tid, cid) = (id.to_string(), chat.clone());
        std::thread::spawn(move || {
            // 等回答完
            for _ in 0..600 {
                std::thread::sleep(Duration::from_secs(1));
                if !me.0.runs.lock().unwrap().get(&cid).is_some_and(|r| r.running) {
                    break;
                }
            }
            let err = me.0.runs.lock().unwrap().get(&cid).and_then(|r| r.error.clone());
            let answer: String = {
                let chats = me.0.chats.lock().unwrap();
                chats
                    .iter()
                    .find(|c| c.id == cid)
                    .map(|c| {
                        c.contents
                            .iter()
                            .skip(before)
                            .filter(|x| x["role"] == "model")
                            .map(model_text)
                            .filter(|x| !x.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default()
            };
            me.set_task_state(&tid, |x| x.last_error = err.clone());
            let Some(task) = me.tasks().into_iter().find(|x| x.id == tid) else { return };
            if !task.push {
                return;
            }
            let body = match &err {
                Some(e) => format!("執行失敗: {e}"),
                None => {
                    // 第一行是摘要(去掉 Markdown 符號)
                    let first = answer
                        .lines()
                        .map(|l| l.trim().trim_start_matches(['#', '*', '-', '>', ' ']))
                        .find(|l| !l.is_empty())
                        .unwrap_or("");
                    short(&first.replace("**", ""), 160)
                }
            };
            if let Some(p) = me.0.push.lock().unwrap().clone() {
                p.notify(crate::plugins::web::push::Message {
                    title: format!("定時 · {}", task.name),
                    body,
                    tag: format!("ai-task-{tid}"),
                    mail: None,
                    app: Some("ai".into()),
                });
            }
        });
        Ok(chat)
    }

    /// 背景: 每 30 秒看有沒有該執行的定時任務; 有開自動描述時描述新照片(只在放 API key 的這台)
    pub fn start_scheduler(&self) {
        let me = self.clone();
        std::thread::Builder::new()
            .name("ai-tasks".into())
            .spawn(move || {
                // None: 還沒檢查過(不能用 now() - 1 小時: Instant 從開機算起, 剛開機時會 panic)
                let mut last_photo_check: Option<std::time::Instant> = None;
                loop {
                    std::thread::sleep(Duration::from_secs(30));
                    if !me.configured() || me.remote().is_some() {
                        continue;
                    }
                    let now = chrono::Local::now().naive_local();
                    for t in me.tasks() {
                        if tasks::due(&t, now)
                            && let Err(e) = me.run_task(&t.id)
                        {
                            me.set_task_state(&t.id, |x| {
                                x.last_run = Some(crate::plugins::ai::now());
                                x.last_error = Some(e.clone());
                            });
                            me.log(true, format!("定時任務「{}」: {e}", t.name));
                        }
                    }
                    // 新照片: 10 分鐘看一次
                    if last_photo_check.is_none_or(|t| t.elapsed() >= Duration::from_secs(600)) {
                        last_photo_check = Some(std::time::Instant::now());
                        if me.0.deps.photos.ai_auto()
                            && !me.photo_job().running
                            && !me.0.deps.photos.ai_missing().is_empty()
                        {
                            let _ = me.start_photo_job();
                        }
                    }
                }
            })
            .ok();
    }

    // ------------------------------------------------------------ 讀照片

    /// (照片總數, 還沒描述的)
    pub fn photo_counts(&self) -> (usize, usize) {
        let photos = &self.0.deps.photos;
        (photos.list().len(), photos.ai_missing().len())
    }

    /// 有沒有開自動描述新照片
    pub fn photo_auto(&self) -> bool {
        self.0.deps.photos.ai_auto()
    }

    pub fn photo_job(&self) -> PhotoJob {
        self.0.photo_job.lock().unwrap().clone()
    }

    /// 開始描述還沒描述的照片(背景, 一次一張); 之後新照片也會自動描述
    pub fn start_photo_job(&self) -> Result<(), String> {
        if !self.configured() {
            return Err("還沒有設定 Gemini API key".into());
        }
        {
            let mut j = self.0.photo_job.lock().unwrap();
            if j.running {
                return Ok(());
            }
            *j = PhotoJob { running: true, ..Default::default() };
        }
        self.0.deps.photos.set_ai_auto(true);
        self.bump();
        let me = self.clone();
        std::thread::Builder::new()
            .name("ai-photos".into())
            .spawn(move || {
                let photos = me.0.deps.photos.clone();
                let key = me.0.key.read().unwrap().clone();
                let model = me.model();
                let todo = photos.ai_missing();
                me.0.photo_job.lock().unwrap().left = todo.len();
                me.bump();
                let mut stop_err = None;
                for p in todo {
                    if me.0.photo_job.lock().unwrap().stop {
                        break;
                    }
                    let r = describe_photo(&photos, &key, &model, &p);
                    {
                        let mut j = me.0.photo_job.lock().unwrap();
                        j.left = j.left.saturating_sub(1);
                        match &r {
                            Ok(()) => j.done += 1,
                            Err(e) => {
                                j.failed += 1;
                                j.error = Some(format!("{}: {e}", p.path));
                            }
                        }
                    }
                    me.bump();
                    // API key 錯誤、用量超過: 先停下來
                    if let Err(e) = r
                        && (e.contains("API key") || e.contains("用量"))
                    {
                        stop_err = Some(e);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(800));
                }
                let mut j = me.0.photo_job.lock().unwrap();
                j.running = false;
                if let Some(e) = stop_err {
                    j.error = Some(e);
                }
                drop(j);
                me.bump();
            })
            .ok();
        Ok(())
    }

    /// 停止(之後也不自動描述新照片)
    pub fn stop_photo_job(&self) {
        self.0.photo_job.lock().unwrap().stop = true;
        self.0.deps.photos.set_ai_auto(false);
        self.bump();
    }

    /// 定時任務、讀照片的工具(需要用到 AI 自己); 其他的回傳 None
    fn local_tool(&self, name: &str, args: &Value) -> Option<Value> {
        let s = |k: &str| args[k].as_str().map(str::to_string);
        let r: Result<Value, String> = match name {
            "list_scheduled_tasks" => Ok(json!({ "tasks": self.tasks().iter().map(|t| json!({
                "id": t.id, "name": t.name, "prompt": t.prompt, "schedule": tasks::schedule_text(t), "enabled": t.enabled,
                "last_run": t.last_run.map(local_time), "last_error": t.last_error,
            })).collect::<Vec<_>>() })),
            "add_scheduled_task" => self
                .add_task(tasks::Input {
                    name: s("name"),
                    prompt: s("prompt"),
                    time: s("time"),
                    days: args.get("days").cloned(),
                    enabled: Some(true),
                    push: Some(true),
                })
                .map(|t| json!({ "added": { "id": t.id, "name": t.name, "schedule": tasks::schedule_text(&t) } })),
            "delete_scheduled_task" => {
                self.delete_task(&s("id").unwrap_or_default()).map(|t| json!({ "deleted": t.name }))
            }
            "photo_index_status" => {
                let total = self.0.deps.photos.list().len();
                let missing = self.0.deps.photos.ai_missing().len();
                Ok(
                    json!({ "photos": total, "described": total - missing, "not_described": missing, "job": self.photo_job() }),
                )
            }
            "start_photo_index" => self
                .start_photo_job()
                .map(|()| json!({ "started": true, "not_described": self.0.deps.photos.ai_missing().len() })),
            _ => return None,
        };
        Some(r.unwrap_or_else(|e| json!({ "error": e })))
    }
}

/// 標準的 base64(有補 =)
pub fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn local_time(ts: i64) -> String {
    use chrono::TimeZone;
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.format("%Y-%m-%d %H:%M").to_string()).unwrap_or_default()
}

/// 請 Gemini 看一張照片(縮圖), 寫描述與關鍵字
fn describe_photo(
    photos: &crate::plugins::photos::Shared,
    key: &str,
    model: &str,
    p: &crate::plugins::photos::Photo,
) -> Result<(), String> {
    let thumb = photos.thumb(&p.path, crate::plugins::photos::Size::Small)?;
    let data = std::fs::read(&thumb).map_err(|e| e.to_string())?;
    let when = {
        use chrono::TimeZone;
        chrono::Local.timestamp_opt(p.taken, 0).single().map(|t| t.format("%Y-%m-%d").to_string()).unwrap_or_default()
    };
    let hint = format!(
        "這是使用者相簿裡的一張{}(拍攝日期 {when}{})。用繁體中文(台灣用語)回傳 JSON: \
         {{\"caption\": 一句話描述畫面(30 字以內, 寫出場景、主要的人事物、在做什麼), \
         \"tags\": 5~12 個關鍵字(場景、地點類型、物品、動物、活動、天氣、白天或晚上、人數等, 每個 2~6 字)}}。\
         不要猜人的名字。",
        if p.video { "影片(這是第一個畫面)" } else { "照片" },
        p.place.map(|x| format!(", 地點在{x}附近")).unwrap_or_default(),
    );
    let parts =
        vec![json!({ "inlineData": { "mimeType": "image/jpeg", "data": b64(&data) } }), json!({ "text": hint })];
    let mut tries = 0;
    let v = loop {
        match gemini::generate_json(key, model, parts.clone()) {
            Ok(v) => break v,
            // 太忙、用量: 等一下再試
            Err(e) if tries < 2 && (e.contains("太忙") || e.contains("用量") || e.contains("沒有回應")) => {
                tries += 1;
                std::thread::sleep(Duration::from_secs(20));
            }
            Err(e) => return Err(e),
        }
    };
    let caption = v["caption"].as_str().unwrap_or("").trim().to_string();
    if caption.is_empty() {
        return Err("AI 沒有給描述".into());
    }
    let tags: Vec<String> = v["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t.as_str())
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .take(15)
        .collect();
    photos.set_ai_desc(&p.path, p.mtime, &caption, tags);
    Ok(())
}

/// 檢查模型名稱(可以帶 models/ 前綴)
fn model_name(value: &str) -> Result<String, String> {
    let v = value.trim().trim_start_matches("models/");
    if v.is_empty() || !v.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c)) {
        return Err("模型名稱格式不對, 例如 gemini-flash-latest".into());
    }
    Ok(v.to_string())
}

/// 從別台送到 AI 那台的請求加上這個標頭, 避免設定錯誤時互相轉來轉去
pub const HOP_HEADER: &str = "x-cng6-ai-hop";

/// 在別台的 AI 上執行(經由 cluster), 回傳 JSON
pub async fn remote_call(
    cluster: &crate::plugins::cluster::Shared,
    node: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let req = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header(HOP_HEADER, "1")
        .body(axum::body::Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
        .map_err(|e| e.to_string())?;
    let res = cluster.bus.http(node, req).await.map_err(|e| format!("連不到 {node}: {e}"))?;
    let ok = res.status().is_success();
    let bytes = axum::body::to_bytes(res.into_body(), 4 * 1024 * 1024).await.map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "error": String::from_utf8_lossy(&bytes).to_string() }));
    if ok { Ok(v) } else { Err(v["error"].as_str().unwrap_or("失敗").to_string()) }
}

pub struct Ai {
    shared: Shared,
}

impl Ai {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    /// 背景執行(要連網路), 結果寫到訊息區
    fn background(
        &self,
        f: impl FnOnce(&Shared, &tokio::runtime::Runtime) -> Result<Vec<String>, String> + Send + 'static,
    ) {
        let s = self.shared.clone();
        std::thread::spawn(move || {
            let res = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())
                .and_then(|rt| f(&s, &rt));
            match res {
                Ok(lines) => {
                    for l in lines {
                        s.log(false, l);
                    }
                }
                Err(e) => s.log(true, format!("ai: {e}")),
            }
        });
    }
}

impl Plugin for Ai {
    fn name(&self) -> &str {
        "ai"
    }

    fn description(&self) -> &str {
        "AI 助理(Google Gemini)"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("ask <問題>", "問 AI(接著這個畫面上一次的對話)"),
            ("new", "開始新的對話"),
            ("status", "目前的狀態"),
            ("models", "列出可以用的模型"),
            ("key <API key>", "設定 Gemini API key(存在這台, 權限 600; 其他機器會改用這台)"),
            ("key clear", "移除這台的 API key"),
        ]
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("model", "Gemini 模型(gemini-flash-latest 自動用最新的 Flash)", DEFAULT_MODEL.into()),
            ("node", "AI(API key)放在哪台, 空白表示這台; cluster 同步, 設定 key 時自動設定", String::new()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "model" => {
                *self.shared.0.model.write().unwrap() = model_name(value)?;
                self.shared.bump();
                Ok(())
            }
            "node" => {
                *self.shared.0.node.write().unwrap() = value.trim().to_string();
                self.shared.bump();
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["ask", rest @ ..] if !rest.is_empty() => {
                let q = rest.join(" ");
                ctx.info(format!("ai> {q}"));
                ctx.info("  (思考中…)");
                self.background(move |s, rt| {
                    let chat = s.0.cli_chat.lock().unwrap().clone();
                    let (id, answer) = match s.remote() {
                        Some(node) => {
                            let v = rt.block_on(remote_call(
                                s.cluster(),
                                &node,
                                "POST",
                                "/api/ai/ask",
                                Some(json!({ "chat": chat, "text": q })),
                            ))?;
                            (v["chat"].as_str().unwrap_or("").to_string(), v["text"].as_str().unwrap_or("").to_string())
                        }
                        None => rt.block_on(s.ask(chat, &q))?,
                    };
                    *s.0.cli_chat.lock().unwrap() = Some(id);
                    Ok(answer.lines().map(|l| format!("  {l}")).collect())
                });
            }
            ["new"] => {
                *self.shared.0.cli_chat.lock().unwrap() = None;
                ctx.info("ai: 下一個問題會開始新的對話");
            }
            [] | ["status"] => {
                let s = &self.shared;
                match s.remote() {
                    Some(n) => ctx.info(format!("ai: 使用 {n} 的 AI(經由 cluster)")),
                    None if s.configured() => ctx.info(format!("ai: 已設定 API key, 模型 {}", s.model())),
                    None => ctx.info("ai: 還沒有設定, 用 'ai key <API key>' 設定(到 aistudio.google.com 申請)"),
                }
                ctx.info(format!("ai: {} 個對話", s.list().len()));
            }
            ["models"] => self.background(|s, rt| {
                let list: Vec<String> = match s.remote() {
                    Some(node) => {
                        let v = rt.block_on(remote_call(s.cluster(), &node, "GET", "/api/ai/models", None))?;
                        v["models"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|m| m.as_str().map(str::to_string))
                            .collect()
                    }
                    None => s.models()?,
                };
                Ok(list.into_iter().map(|m| format!("  {m}")).collect())
            }),
            ["key", "clear"] => match self.shared.set_key("") {
                Ok(()) => ctx.info("ai: 已移除 API key"),
                Err(e) => ctx.error(e),
            },
            ["key", k] => {
                let k = k.to_string();
                ctx.info("ai: 確認 API key 中…");
                self.background(move |s, _| {
                    s.set_key(&k).map(|()| vec!["ai: API key 可以用, 已儲存(cluster 的其他機器會改用這台)".into()])
                });
            }
            _ => ctx.error("用法: 輸入 'help ai' 查看"),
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
        for c in std::mem::take(&mut *self.shared.0.cmds.lock().unwrap()) {
            ctx.execute(c);
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("AI", "ai", "indigo"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("ai")
    }

    fn web_card(&self) -> Option<Card> {
        let s = &self.shared;
        let (status, summary) = match s.remote() {
            Some(n) => (Status::Good, format!("使用 {n} 的 Gemini")),
            None if s.configured() => (Status::Good, format!("Gemini · {}", s.model())),
            None => (Status::Off, "還沒有設定 API key".to_string()),
        };
        let mut card = Card::new().status(status).summary(summary);
        if s.remote().is_none() {
            let rows: Vec<(String, String)> = s
                .list()
                .into_iter()
                .take(4)
                .map(|c| {
                    (
                        chrono::DateTime::from_timestamp(c.updated, 0)
                            .map(|t| t.with_timezone(&chrono::Local).format("%m/%d").to_string())
                            .unwrap_or_default(),
                        c.title,
                    )
                })
                .collect();
            if !rows.is_empty() {
                card = card.table(rows);
            }
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encodes() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(&[0xff, 0xee, 0xdd, 0xcc]), "/+7dzA==");
    }

    #[test]
    fn repair_drops_unfinished_tool_calls() {
        let mut c = vec![
            json!({"role": "user", "parts": [{"text": "hi"}]}),
            json!({"role": "model", "parts": [{"text": "hello"}]}),
            json!({"role": "user", "parts": [{"text": "q"}]}),
            json!({"role": "model", "parts": [{"functionCall": {"name": "weather", "args": {}}}]}),
            json!({"role": "user", "parts": [{"functionResponse": {"name": "weather", "response": {}}}]}),
        ];
        repair(&mut c);
        assert_eq!(c.len(), 3);
        assert_eq!(c[2]["parts"][0]["text"], "q");
        assert_eq!(model_text(&c[1]), "hello");
        assert_eq!(short("  a\n b  c ", 3), "a b…");
    }
}
