//! Todo plugin: 待辦清單, 整個 cluster 共用一份。
//!
//! - 每一項有優先順序(高 / 中 / 低)、完成與否、備註、到期日(選填)
//! - 存在 todos.json; cluster 的同步(sync.rs)把每一項當成一筆資料同步, 衝突時最後修改的為準
//! - 到期日可以帶時間(YYYY-MM-DD HH:MM); 到期時推播提醒(只有日期的在當天早上 9 點), 見 `take_due`
//! - 排序: 未完成在前, 依優先順序 → 到期日 → 建立時間; 完成的依完成時間(新的在前)
//! - 重複(每天、平日、每週幾、每月幾號、每年, 見 `repeat`): 完成時不變成已完成, 到期日移到下一次
//! - 標籤: 每一項可以有好幾個標籤(例如「個人」+「攝影」; 預設有「個人」「公司」, 可以新增、改名、換顏色、刪除);
//!   標籤存在 todo-tags.json, 也是每個標籤一筆同步(`todotag:<id>`); 刪除標籤只是從待辦拿掉, 不會刪待辦

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, Status, WebMeta};

pub mod repeat;

const FILE: &str = crate::data_path!("todos.json");
/// 標籤(和 todos.json 放在同一個資料夾)
const TAGS_FILE: &str = "todo-tags.json";
/// 預設的標籤: 每台都一樣的 id, 各自建立也不會重複
pub const PERSONAL: &str = "personal";
const WORK: &str = "work";
/// 標籤可以選的顏色(和網頁的色票同名)
pub const COLORS: &[&str] = &["blue", "orange", "green", "red", "purple", "pink", "teal", "yellow", "gray"];
const MAX_TAG_NAME: usize = 30;
const MAX_TAGS: usize = 50;
/// 一項待辦最多幾個標籤
const MAX_ITEM_TAGS: usize = 10;
/// 已經提醒過的(id → 到期日), 只記在這台
const REMIND_FILE: &str = "todo-reminded.json";
/// 只有日期的待辦: 當天幾點提醒
const REMIND_HOUR: u32 = 9;
/// 錯過太久(例如這段時間沒開機)就不補送
const REMIND_LATE: i64 = 12 * 3600;
/// 標題、備註的長度上限(字元)
const MAX_TITLE: usize = 500;
const MAX_NOTES: usize = 5000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Item {
    pub id: String,
    pub title: String,
    /// 1 高、2 中、3 低
    pub priority: u8,
    #[serde(default)]
    pub done: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// 到期日 YYYY-MM-DD 或 YYYY-MM-DD HH:MM
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
    /// 建立、最後修改、完成的時間(unix 秒)
    pub created: i64,
    pub updated: i64,
    /// 完成的時間; 重複的待辦是上次完成的時間
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_at: Option<i64>,
    /// 重複規則(見 `repeat`), 例如 weekly:1
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat: Option<String>,
    /// 最後是哪一台改的
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub by: String,
    /// 標籤(標籤的 id, 可以好幾個); 舊資料沒有, 當成「個人」
    #[serde(default = "personal")]
    pub tags: Vec<String>,
}

fn personal() -> Vec<String> {
    vec![PERSONAL.into()]
}

/// 一個標籤(例如「公司」「個人」「攝影」)
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Tag {
    pub id: String,
    pub name: String,
    /// 顏色名稱(見 COLORS)
    pub color: String,
    /// 排列順序(小的在前)
    #[serde(default)]
    pub pos: i64,
    /// 最後修改的時間; 預設標籤是 0, 別台改過的會蓋過來
    #[serde(default)]
    pub updated: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub by: String,
}

fn default_tags() -> Vec<Tag> {
    let t = |id: &str, name: &str, color: &str, pos| Tag {
        id: id.into(),
        name: name.into(),
        color: color.into(),
        pos,
        updated: 0,
        by: String::new(),
    };
    vec![t(PERSONAL, "個人", "blue", 0), t(WORK, "公司", "orange", 1)]
}

/// 修改標籤(沒給的欄位不變)
#[derive(Debug, Default, Deserialize)]
pub struct TagPatch {
    pub name: Option<String>,
    pub color: Option<String>,
    pub pos: Option<i64>,
}

/// 修改的內容(沒給的欄位不變)
#[derive(Debug, Default, Deserialize)]
pub struct Patch {
    pub title: Option<String>,
    pub priority: Option<u8>,
    pub done: Option<bool>,
    pub notes: Option<String>,
    /// 空字串表示清掉到期日
    pub due: Option<String>,
    /// 重複規則(英文或中文, 例如「每週一」); 空字串表示不重複
    pub repeat: Option<String>,
    /// 換成這些標籤(id 或名稱; 沒有的名稱會新增標籤); 空的表示拿掉全部標籤
    pub tags: Option<Vec<String>>,
}

pub fn priority_name(p: u8) -> &'static str {
    match p {
        1 => "高",
        3 => "低",
        _ => "中",
    }
}

/// 高 / 中 / 低、1~3、high / medium / low
pub fn parse_priority(s: &str) -> Option<u8> {
    match s.trim().to_lowercase().as_str() {
        "高" | "1" | "high" | "h" | "!!!" => Some(1),
        "中" | "2" | "medium" | "m" | "!!" => Some(2),
        "低" | "3" | "low" | "l" | "!" => Some(3),
        _ => None,
    }
}

fn valid_due(s: &str) -> bool {
    remind_time(s).is_some()
}

/// 什麼時候提醒: 有時間就是那個時間, 只有日期是當天早上 REMIND_HOUR 點
pub fn remind_time(due: &str) -> Option<chrono::NaiveDateTime> {
    if let Ok(t) = chrono::NaiveDateTime::parse_from_str(due, "%Y-%m-%d %H:%M") {
        return Some(t);
    }
    chrono::NaiveDate::parse_from_str(due, "%Y-%m-%d").ok()?.and_hms_opt(REMIND_HOUR, 0, 0)
}

/// 到期日的日期與時間部分("YYYY-MM-DD HH:MM" → (日期, " HH:MM"))
fn split_due(due: &str) -> Option<(chrono::NaiveDate, &str)> {
    let date = chrono::NaiveDate::parse_from_str(due.get(..10)?, "%Y-%m-%d").ok()?;
    Some((date, &due[10..]))
}

/// 重複的待辦完成了: 下一次的到期日(在今天之後; 保留時間)
pub fn next_due(rule: &str, due: Option<&str>, today: chrono::NaiveDate) -> Option<String> {
    let (date, time) = due.and_then(split_due).unwrap_or((today, ""));
    let mut next = repeat::next_after(rule, date)?;
    for _ in 0..5000 {
        if next > today {
            return Some(format!("{next}{time}"));
        }
        next = repeat::next_after(rule, next)?;
    }
    None
}

fn local_today() -> chrono::NaiveDate {
    chrono::Local::now().date_naive()
}

use crate::util::now;

fn new_id() -> String {
    crate::util::random_hex(8)
}

/// 排序用: 未完成在前(優先順序、到期日、建立時間), 完成的在後(最近完成的在前)
fn order(a: &Item, b: &Item) -> std::cmp::Ordering {
    a.done.cmp(&b.done).then_with(|| {
        if a.done {
            b.done_at.unwrap_or(b.updated).cmp(&a.done_at.unwrap_or(a.updated))
        } else {
            a.priority
                .cmp(&b.priority)
                .then_with(|| match (&a.due, &b.due) {
                    (Some(x), Some(y)) => x.cmp(y),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                })
                .then(a.created.cmp(&b.created))
        }
    })
}

struct Inner {
    path: PathBuf,
    items: Mutex<Vec<Item>>,
    tags: Mutex<Vec<Tag>>,
    /// 這台的名稱(記錄誰改的)
    me: Mutex<String>,
    /// 已經提醒過的: id → 當時的到期日(改了到期日會再提醒)
    reminded: Mutex<HashMap<String, String>>,
}

/// 和網頁伺服器、cluster 同步共用的狀態
#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Shared {
    pub fn new() -> Self {
        Self::with_path(PathBuf::from(FILE))
    }

    fn with_path(path: PathBuf) -> Self {
        let items = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let me = sysinfo::System::host_name().unwrap_or_default();
        let reminded = std::fs::read(path.with_file_name(REMIND_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let tags: Vec<Tag> = std::fs::read(path.with_file_name(TAGS_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(default_tags);
        Self(Arc::new(Inner {
            path,
            items: Mutex::new(items),
            tags: Mutex::new(tags),
            me: Mutex::new(me),
            reminded: Mutex::new(reminded),
        }))
    }

    // ---- 標籤 ----

    /// 依順序排好的標籤
    pub fn tags(&self) -> Vec<Tag> {
        let mut v = self.0.tags.lock().unwrap().clone();
        v.sort_by(|a, b| a.pos.cmp(&b.pos).then_with(|| a.name.cmp(&b.name)));
        v
    }

    fn save_tags(&self, tags: &[Tag]) -> Result<(), String> {
        crate::util::save_json(&self.0.path.with_file_name(TAGS_FILE), tags)
    }

    /// 找標籤: 可以給 id 或名稱(不分大小寫, 前面可以有 @ 或 #)
    pub fn find_tag(&self, key: &str) -> Option<Tag> {
        let key = key.trim().trim_start_matches(['@', '#']);
        let tags = self.tags();
        tags.iter()
            .find(|t| t.id == key)
            .or_else(|| tags.iter().find(|t| t.name.to_lowercase() == key.to_lowercase()))
            .cloned()
    }

    /// 標籤的名稱(依標籤的順序)
    pub fn tag_names(&self, ids: &[String]) -> Vec<String> {
        self.tags().into_iter().filter(|t| ids.contains(&t.id)).map(|t| t.name).collect()
    }

    /// id 或名稱 → 標籤的 id; 沒有這個名稱就新增一個標籤
    fn resolve_tags(&self, keys: &[String]) -> Result<Vec<String>, String> {
        let mut out: Vec<String> = Vec::new();
        for k in keys.iter().map(|k| k.trim().trim_start_matches(['@', '#'])).filter(|k| !k.is_empty()) {
            let id = match self.find_tag(k) {
                Some(t) => t.id,
                None => self.add_tag(k, "")?.id,
            };
            if !out.contains(&id) {
                out.push(id);
            }
        }
        if out.len() > MAX_ITEM_TAGS {
            return Err("標籤太多了".into());
        }
        Ok(out)
    }

    fn check_tag_name(&self, name: &str, except: Option<&str>) -> Result<String, String> {
        let name = name.trim().trim_start_matches(['@', '#']).trim();
        if name.is_empty() {
            return Err("標籤名稱不能是空的".into());
        }
        if name.chars().count() > MAX_TAG_NAME || name.contains(',') {
            return Err("標籤名稱太長了(也不能有逗號)".into());
        }
        if self.0.tags.lock().unwrap().iter().any(|t| Some(t.id.as_str()) != except && t.name == name) {
            return Err(format!("已經有「{name}」這個標籤了"));
        }
        Ok(name.to_string())
    }

    pub fn add_tag(&self, name: &str, color: &str) -> Result<Tag, String> {
        let name = self.check_tag_name(name, None)?;
        let mut tags = self.0.tags.lock().unwrap();
        if tags.len() >= MAX_TAGS {
            return Err("標籤太多了".into());
        }
        // 沒指定顏色: 用還沒被用過的第一個
        let color = if COLORS.contains(&color) {
            color.to_string()
        } else {
            COLORS.iter().find(|c| !tags.iter().any(|t| t.color == **c)).unwrap_or(&"gray").to_string()
        };
        let tag = Tag {
            id: new_id(),
            name,
            color,
            pos: tags.iter().map(|t| t.pos).max().unwrap_or(0) + 1,
            updated: now(),
            by: self.0.me.lock().unwrap().clone(),
        };
        tags.push(tag.clone());
        self.save_tags(&tags)?;
        Ok(tag)
    }

    pub fn update_tag(&self, id: &str, p: TagPatch) -> Result<Tag, String> {
        let name = p.name.as_deref().map(|n| self.check_tag_name(n, Some(id))).transpose()?;
        if let Some(c) = &p.color
            && !COLORS.contains(&c.as_str())
        {
            return Err("不支援的顏色".into());
        }
        let me = self.0.me.lock().unwrap().clone();
        let mut tags = self.0.tags.lock().unwrap();
        let t = tags.iter_mut().find(|t| t.id == id).ok_or("找不到這個標籤(可能已經刪除)")?;
        if let Some(n) = name {
            t.name = n;
        }
        if let Some(c) = p.color {
            t.color = c;
        }
        if let Some(pos) = p.pos {
            t.pos = pos;
        }
        t.updated = now().max(t.updated + 1);
        t.by = me;
        let out = t.clone();
        self.save_tags(&tags)?;
        Ok(out)
    }

    /// 刪除標籤: 待辦不會刪掉, 只是拿掉這個標籤。回傳有幾項待辦被拿掉
    pub fn remove_tag(&self, id: &str) -> Result<usize, String> {
        let mut tags = self.0.tags.lock().unwrap();
        let i = tags.iter().position(|t| t.id == id).ok_or("找不到這個標籤(可能已經刪除)")?;
        tags.remove(i);
        self.save_tags(&tags)?;
        drop(tags);
        let me = self.0.me.lock().unwrap().clone();
        let t = now();
        let mut items = self.0.items.lock().unwrap();
        let mut n = 0;
        for it in items.iter_mut().filter(|it| it.tags.iter().any(|x| x == id)) {
            it.tags.retain(|x| x != id);
            // 改了時間, 同步才會送出去
            it.updated = t.max(it.updated + 1);
            it.by.clone_from(&me);
            n += 1;
        }
        self.save(&items)?;
        Ok(n)
    }

    /// 預設的標籤(「個人」還在的話)
    fn default_item_tags(&self) -> Vec<String> {
        if self.0.tags.lock().unwrap().iter().any(|t| t.id == PERSONAL) { personal() } else { Vec::new() }
    }

    /// 到了提醒時間、還沒提醒過的待辦(每一項只回傳一次; 改了到期日會再回傳)。
    /// 錯過超過 REMIND_LATE 的不補送, 只記成已提醒
    pub fn take_due(&self, now: chrono::NaiveDateTime) -> Vec<Item> {
        let items = self.list();
        let mut sent = self.0.reminded.lock().unwrap();
        let before = sent.clone();
        let mut out = Vec::new();
        for it in items.iter().filter(|i| !i.done) {
            let Some(due) = &it.due else { continue };
            let Some(t) = remind_time(due) else { continue };
            let late = (now - t).num_seconds();
            if late < 0 || sent.get(&it.id) == Some(due) {
                continue;
            }
            sent.insert(it.id.clone(), due.clone());
            if late <= REMIND_LATE {
                out.push(it.clone());
            }
        }
        sent.retain(|id, _| items.iter().any(|i| &i.id == id && !i.done));
        if *sent != before
            && let Ok(b) = serde_json::to_vec(&*sent)
        {
            let _ = std::fs::write(self.0.path.with_file_name(REMIND_FILE), b);
        }
        out
    }

    /// 排序好的清單
    pub fn list(&self) -> Vec<Item> {
        let mut v = self.0.items.lock().unwrap().clone();
        v.sort_by(order);
        v
    }

    fn save(&self, items: &[Item]) -> Result<(), String> {
        crate::util::save_json(&self.0.path, items)
    }

    pub fn add(&self, title: &str, priority: u8, due: Option<String>, notes: &str) -> Result<Item, String> {
        self.add_repeat(title, priority, due, notes, None)
    }

    /// 新增並加上標籤(id 或名稱; 沒有的名稱會新增標籤)
    pub fn add_tagged(
        &self,
        tags: &[String],
        title: &str,
        priority: u8,
        due: Option<String>,
        notes: &str,
        repeat: Option<&str>,
    ) -> Result<Item, String> {
        // 先檢查內容, 不要因為內容不對而多出新的標籤
        if title.trim().is_empty() {
            return Err("內容不能是空的".into());
        }
        let tags = self.resolve_tags(tags)?;
        self.create(tags, title, priority, due, notes, repeat)
    }

    /// 新增; repeat 是重複規則(英文或中文), 沒有到期日時從今天起的第一次
    pub fn add_repeat(
        &self,
        title: &str,
        priority: u8,
        due: Option<String>,
        notes: &str,
        repeat: Option<&str>,
    ) -> Result<Item, String> {
        self.create(self.default_item_tags(), title, priority, due, notes, repeat)
    }

    fn create(
        &self,
        tags: Vec<String>,
        title: &str,
        priority: u8,
        due: Option<String>,
        notes: &str,
        repeat: Option<&str>,
    ) -> Result<Item, String> {
        let repeat = match repeat {
            Some(r) => repeat::parse(r)?,
            None => None,
        };
        let title = title.trim();
        if title.is_empty() {
            return Err("內容不能是空的".into());
        }
        if title.chars().count() > MAX_TITLE || notes.chars().count() > MAX_NOTES {
            return Err("內容太長了".into());
        }
        let due = due.filter(|d| !d.is_empty());
        if let Some(d) = &due
            && !valid_due(d)
        {
            return Err("到期日格式是 YYYY-MM-DD".into());
        }
        let due = match (&repeat, due) {
            (Some(r), None) => repeat::first_from(r, local_today()).map(|d| d.to_string()),
            (_, d) => d,
        };
        let t = now();
        let item = Item {
            id: new_id(),
            title: title.to_string(),
            priority: priority.clamp(1, 3),
            done: false,
            notes: notes.trim().to_string(),
            due,
            created: t,
            updated: t,
            done_at: None,
            repeat,
            by: self.0.me.lock().unwrap().clone(),
            tags,
        };
        let mut items = self.0.items.lock().unwrap();
        items.push(item.clone());
        self.save(&items)?;
        Ok(item)
    }

    pub fn update(&self, id: &str, p: Patch) -> Result<Item, String> {
        let tags = p.tags.as_deref().map(|t| self.resolve_tags(t)).transpose()?;
        let me = self.0.me.lock().unwrap().clone();
        let mut items = self.0.items.lock().unwrap();
        let it = items.iter_mut().find(|i| i.id == id).ok_or("找不到這一項(可能已經刪除)")?;
        if let Some(t) = p.title {
            let t = t.trim();
            if t.is_empty() {
                return Err("內容不能是空的".into());
            }
            if t.chars().count() > MAX_TITLE {
                return Err("內容太長了".into());
            }
            it.title = t.to_string();
        }
        if let Some(pr) = p.priority {
            it.priority = pr.clamp(1, 3);
        }
        if let Some(t) = tags {
            it.tags = t;
        }
        if let Some(n) = p.notes {
            if n.chars().count() > MAX_NOTES {
                return Err("備註太長了".into());
            }
            it.notes = n.trim().to_string();
        }
        if let Some(d) = p.due {
            let d = d.trim();
            if d.is_empty() {
                it.due = None;
            } else if valid_due(d) {
                it.due = Some(d.to_string());
            } else {
                return Err("到期日格式是 YYYY-MM-DD".into());
            }
        }
        if let Some(r) = p.repeat {
            it.repeat = repeat::parse(&r)?;
            if let Some(r) = &it.repeat
                && it.due.is_none()
            {
                it.due = repeat::first_from(r, local_today()).map(|d| d.to_string());
            }
        }
        let t = now();
        if let Some(done) = p.done
            && done != it.done
        {
            match (&it.repeat, done) {
                // 重複的: 不變成已完成, 移到下一次
                (Some(r), true) => {
                    it.due = Some(next_due(r, it.due.as_deref(), local_today()).ok_or("算不出下一次的日期")?);
                    it.done_at = Some(t);
                }
                _ => {
                    it.done = done;
                    it.done_at = done.then_some(t);
                }
            }
        }
        // 同一秒改兩次: 時間也要往前, 同步才知道是新的
        it.updated = t.max(it.updated + 1);
        it.by = me;
        let out = it.clone();
        self.save(&items)?;
        Ok(out)
    }

    pub fn remove(&self, id: &str) -> Result<Item, String> {
        let mut items = self.0.items.lock().unwrap();
        let i = items.iter().position(|i| i.id == id).ok_or("找不到這一項(可能已經刪除)")?;
        let it = items.remove(i);
        self.save(&items)?;
        Ok(it)
    }

    /// 清掉全部已完成的
    pub fn clear_done(&self) -> Result<usize, String> {
        self.clear_done_in(None)
    }

    /// 清掉已完成的; tag: 只清有這個標籤的
    pub fn clear_done_in(&self, tag: Option<&str>) -> Result<usize, String> {
        let mut items = self.0.items.lock().unwrap();
        let before = items.len();
        items.retain(|i| !i.done || tag.is_some_and(|t| !i.tags.iter().any(|x| x == t)));
        let n = before - items.len();
        self.save(&items)?;
        Ok(n)
    }

    // ---- cluster 同步用 ----

    /// 每一項: id → (內容, 最後修改時間)
    pub fn sync_items(&self) -> Vec<(String, serde_json::Value, i64)> {
        self.0
            .items
            .lock()
            .unwrap()
            .iter()
            .map(|i| (i.id.clone(), serde_json::to_value(i).unwrap_or_default(), i.updated))
            .collect()
    }

    /// 每個標籤: id → (內容, 最後修改時間)
    pub fn sync_tags(&self) -> Vec<(String, serde_json::Value, i64)> {
        self.0
            .tags
            .lock()
            .unwrap()
            .iter()
            .map(|t| (t.id.clone(), serde_json::to_value(t).unwrap_or_default(), t.updated))
            .collect()
    }

    /// 套用群組來的標籤(None 表示刪除; 待辦上的標籤各自有同步)
    pub fn apply_tag_sync(&self, id: &str, value: Option<serde_json::Value>, origin: &str) -> Option<String> {
        let mut tags = self.0.tags.lock().unwrap();
        let note = match value {
            None => {
                let i = tags.iter().position(|t| t.id == id)?;
                format!("同步刪除待辦標籤: {}(來自 {origin})", tags.remove(i).name)
            }
            Some(v) => {
                let mut t: Tag = serde_json::from_value(v).ok()?;
                if t.id != id || t.name.trim().is_empty() {
                    return None;
                }
                if !COLORS.contains(&t.color.as_str()) {
                    t.color = "gray".into();
                }
                let note = format!("同步待辦標籤: {}(來自 {origin})", t.name);
                match tags.iter_mut().find(|x| x.id == id) {
                    Some(old) => *old = t,
                    None => tags.push(t),
                }
                note
            }
        };
        let _ = self.save_tags(&tags);
        Some(note)
    }

    /// 套用群組來的一項(None 表示刪除); 回傳記錄用的說明(cluster 會記錄)。
    /// 不合法的資料回傳 None(不套用)
    pub fn apply_sync(&self, id: &str, value: Option<serde_json::Value>, origin: &str) -> Option<String> {
        let mut items = self.0.items.lock().unwrap();
        let note = match value {
            None => match items.iter().position(|i| i.id == id) {
                Some(i) => format!("同步刪除待辦: {}(來自 {origin})", items.remove(i).title),
                None => format!("同步刪除待辦(來自 {origin})"),
            },
            Some(v) => {
                let mut it: Item = serde_json::from_value(v).ok()?;
                if it.id != id || it.title.trim().is_empty() {
                    return None;
                }
                it.priority = it.priority.clamp(1, 3);
                let note = format!("同步待辦: {}(來自 {origin})", it.title);
                match items.iter_mut().find(|i| i.id == id) {
                    Some(old) => *old = it,
                    None => items.push(it),
                }
                note
            }
        };
        let _ = self.save(&items);
        Some(note)
    }
}

pub struct Todo {
    shared: Shared,
}

impl Todo {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    /// 指令裡的編號(todo list 顯示的 1、2、3…)或 id
    fn find(&self, key: &str) -> Option<Item> {
        let list = self.shared.list();
        match key.trim_start_matches('#').parse::<usize>() {
            Ok(n) if n >= 1 && n <= list.len() => Some(list[n - 1].clone()),
            _ => list.into_iter().find(|i| i.id.starts_with(key) && key.len() >= 4),
        }
    }
}

fn line(n: usize, i: &Item, tags: &[String]) -> String {
    let mut s = format!("  {n:>2}. [{}] {} {}", if i.done { "x" } else { " " }, priority_name(i.priority), i.title);
    for t in tags {
        s.push_str(&format!(" #{t}"));
    }
    if let Some(d) = &i.due {
        s.push_str(&format!("  (到期 {d})"));
    }
    if let Some(r) = &i.repeat {
        s.push_str(&format!("  ↻ {}", repeat::label(r)));
    }
    s
}

impl Plugin for Todo {
    fn name(&self) -> &str {
        "todo"
    }

    fn description(&self) -> &str {
        "待辦清單(整個 cluster 共用一份)"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list [標籤]", "列出待辦(未完成在前, 依優先順序); 給標籤只列有這個標籤的"),
            (
                "add [@標籤…] [高|中|低] <內容>",
                "新增, 例如: todo add @個人 @攝影 高 買記憶卡(沒有的標籤會新增; 沒給是「個人」)",
            ),
            ("tag <編號> <標籤…>", "換成這些標籤(例如: todo tag 3 個人 攝影); 給「-」拿掉全部標籤"),
            ("tags", "列出標籤"),
            ("newtag <名稱>", "新增標籤"),
            ("renametag <標籤> <新名稱>", "標籤改名"),
            ("deltag <標籤>", "刪除標籤(待辦不會刪掉, 只是拿掉這個標籤)"),
            ("done <編號>", "標成完成"),
            ("undo <編號>", "標成未完成"),
            ("pri <編號> <高|中|低>", "改優先順序"),
            ("repeat <編號> <規則>", "設定重複: 每天、平日、每週一、每月5號、每年3/5、不重複"),
            ("del <編號>", "刪除"),
            ("clear", "清掉全部已完成的"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["list" | "renametag" | "deltag"] | ["tag", _, ..] => {
                self.shared.tags().into_iter().map(|t| (t.name, String::new())).collect()
            }
            ["add", ..] if args.len() <= 3 => self
                .shared
                .tags()
                .into_iter()
                .map(|t| (format!("@{}", t.name), String::new()))
                .chain(["高", "中", "低"].iter().map(|p| (p.to_string(), String::new())))
                .collect(),
            ["done" | "undo" | "pri" | "del" | "repeat" | "tag"] => {
                self.shared.list().iter().enumerate().map(|(n, i)| ((n + 1).to_string(), i.title.clone())).collect()
            }
            ["repeat", _] => {
                ["每天", "平日", "每週一", "每月1號", "不重複"].iter().map(|p| (p.to_string(), String::new())).collect()
            }
            ["pri", _] => ["高", "中", "低"].iter().map(|p| (p.to_string(), String::new())).collect(),
            _ => complete_from_help(&self.help(), args),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        let res: Result<String, String> = match args {
            [] | ["list"] => {
                let list = self.shared.list();
                if list.is_empty() {
                    ctx.info("  沒有待辦事項");
                }
                for (n, i) in list.iter().enumerate() {
                    ctx.info(line(n + 1, i, &self.shared.tag_names(&i.tags)));
                }
                return;
            }
            ["list", key] => {
                let Some(t) = self.shared.find_tag(key) else {
                    ctx.error(format!("沒有「{key}」這個標籤"));
                    return;
                };
                // 編號和 todo list 一樣(done、del 用的編號)
                let mut any = false;
                for (n, i) in self.shared.list().iter().enumerate().filter(|(_, i)| i.tags.contains(&t.id)) {
                    ctx.info(line(n + 1, i, &self.shared.tag_names(&i.tags)));
                    any = true;
                }
                if !any {
                    ctx.info(format!("  「{}」沒有待辦事項", t.name));
                }
                return;
            }
            ["tags"] => {
                let items = self.shared.list();
                for t in self.shared.tags() {
                    let open = items.iter().filter(|i| i.tags.contains(&t.id) && !i.done).count();
                    ctx.info(format!("  {}  ({open} 項未完成)", t.name));
                }
                return;
            }
            ["newtag", name @ ..] if !name.is_empty() => {
                self.shared.add_tag(&name.join(" "), "").map(|t| format!("已新增標籤: {}", t.name))
            }
            ["renametag", key, name @ ..] if !name.is_empty() => match self.shared.find_tag(key) {
                Some(t) => self
                    .shared
                    .update_tag(&t.id, TagPatch { name: Some(name.join(" ")), ..Default::default() })
                    .map(|n| format!("標籤改名: {} → {}", t.name, n.name)),
                None => Err(format!("沒有「{key}」這個標籤")),
            },
            ["deltag", key] => match self.shared.find_tag(key) {
                Some(t) => {
                    self.shared.remove_tag(&t.id).map(|n| format!("已刪除標籤「{}」({n} 項待辦拿掉這個標籤)", t.name))
                }
                None => Err(format!("沒有「{key}」這個標籤")),
            },
            ["tag", key, tags @ ..] if !tags.is_empty() => match self.find(key) {
                Some(i) => {
                    let tags: Vec<String> =
                        if tags == ["-"] { Vec::new() } else { tags.iter().map(ToString::to_string).collect() };
                    self.shared.update(&i.id, Patch { tags: Some(tags), ..Default::default() }).map(|i| {
                        let names = self.shared.tag_names(&i.tags);
                        if names.is_empty() {
                            format!("{} → 沒有標籤", i.title)
                        } else {
                            format!("{} → {}", i.title, names.join("、"))
                        }
                    })
                }
                None => Err(format!("沒有第 {key} 項")),
            },
            ["add", rest @ ..] if !rest.is_empty() => {
                // @標籤 可以放在最前面(好幾個)
                let n = rest.iter().take_while(|w| w.starts_with('@') && w.len() > 1).count().min(rest.len() - 1);
                let (tags, rest) = rest.split_at(n);
                let (pri, words) = match parse_priority(rest[0]) {
                    Some(p) if rest.len() > 1 => (p, &rest[1..]),
                    _ => (2, rest),
                };
                let res = if tags.is_empty() {
                    self.shared.add(&words.join(" "), pri, None, "")
                } else {
                    let tags: Vec<String> = tags.iter().map(ToString::to_string).collect();
                    self.shared.add_tagged(&tags, &words.join(" "), pri, None, "", None)
                };
                res.map(|i| {
                    let names = self.shared.tag_names(&i.tags);
                    let tag = if names.is_empty() { String::new() } else { format!(" #{}", names.join(" #")) };
                    format!("已新增({}): {}{tag}", priority_name(i.priority), i.title)
                })
            }
            ["done" | "undo", key] => match self.find(key) {
                Some(i) => {
                    let done = args[0] == "done";
                    self.shared.update(&i.id, Patch { done: Some(done), ..Default::default() }).map(|i| {
                        match (&i.repeat, done) {
                            (Some(_), true) => format!("完成: {}(下次 {})", i.title, i.due.unwrap_or_default()),
                            _ => format!("{}: {}", if done { "完成" } else { "改回未完成" }, i.title),
                        }
                    })
                }
                None => Err(format!("沒有第 {key} 項")),
            },
            ["pri", key, p] => match (self.find(key), parse_priority(p)) {
                (Some(i), Some(p)) => self
                    .shared
                    .update(&i.id, Patch { priority: Some(p), ..Default::default() })
                    .map(|i| format!("{} → {}", i.title, priority_name(i.priority))),
                (None, _) => Err(format!("沒有第 {key} 項")),
                (_, None) => Err("優先順序請用 高 / 中 / 低".into()),
            },
            ["repeat", key, rule @ ..] if !rule.is_empty() => match self.find(key) {
                Some(i) => {
                    self.shared.update(&i.id, Patch { repeat: Some(rule.join(" ")), ..Default::default() }).map(|i| {
                        match &i.repeat {
                            Some(r) => {
                                format!("{} → {}(下次 {})", i.title, repeat::label(r), i.due.unwrap_or_default())
                            }
                            None => format!("{} → 不重複", i.title),
                        }
                    })
                }
                None => Err(format!("沒有第 {key} 項")),
            },
            ["del", key] => match self.find(key) {
                Some(i) => self.shared.remove(&i.id).map(|i| format!("已刪除: {}", i.title)),
                None => Err(format!("沒有第 {key} 項")),
            },
            ["clear"] => self.shared.clear_done().map(|n| format!("已清掉 {n} 項已完成的")),
            _ => Err("用法: 輸入 'help todo' 查看".into()),
        };
        match res {
            Ok(m) => ctx.info(format!("todo: {m}")),
            Err(e) => ctx.error(e),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("待辦", "todo", "orange"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("todo")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        let open: Vec<&Item> = list.iter().filter(|i| !i.done).collect();
        let high = open.iter().filter(|i| i.priority == 1).count();
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        let overdue = open.iter().filter(|i| i.due.as_deref().is_some_and(|d| d < today.as_str())).count();
        let summary = if open.is_empty() {
            "沒有待辦事項".to_string()
        } else {
            let mut s = format!("{} 項未完成", open.len());
            // 每個標籤幾項(例如 公司 3 · 個人 5; 一項可以算在好幾個標籤)
            let per: Vec<String> = self
                .shared
                .tags()
                .iter()
                .map(|t| (t, open.iter().filter(|i| i.tags.contains(&t.id)).count()))
                .filter(|(_, n)| *n > 0)
                .take(4)
                .map(|(t, n)| format!("{} {n}", t.name))
                .collect();
            if per.len() > 1 {
                s.push_str(&format!("({})", per.join(" · ")));
            }
            if high > 0 {
                s.push_str(&format!(" · 高 {high}"));
            }
            if overdue > 0 {
                s.push_str(&format!(" · 過期 {overdue}"));
            }
            s
        };
        let status = if overdue > 0 { Status::Warning } else { Status::Good };
        let mut card = Card::new().status(status).summary(summary);
        let rows: Vec<(String, String)> =
            open.iter().take(6).map(|i| (priority_name(i.priority).to_string(), i.title.clone())).collect();
        if !rows.is_empty() {
            card = card.table(rows);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_update_sort_sync() {
        let dir = std::env::temp_dir().join(format!("cng6-todo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = Shared::with_path(dir.join("t.json"));
        let low = t.add("低的", 3, None, "").unwrap();
        let high = t.add("高的", 1, Some("2026-12-01".into()), "").unwrap();
        let mid = t.add("中的", 2, None, "").unwrap();
        assert!(t.add("  ", 2, None, "").is_err());
        assert!(t.add("x", 2, Some("12/1".into()), "").is_err());
        let names = |t: &Shared| t.list().iter().map(|i| i.title.clone()).collect::<Vec<_>>();
        assert_eq!(names(&t), ["高的", "中的", "低的"]);
        // 完成的排到最後
        t.update(&high.id, Patch { done: Some(true), ..Default::default() }).unwrap();
        assert_eq!(names(&t), ["中的", "低的", "高的"]);
        // 改優先順序
        t.update(&low.id, Patch { priority: Some(1), ..Default::default() }).unwrap();
        assert_eq!(names(&t), ["低的", "中的", "高的"]);
        // 存檔後讀回
        let t2 = Shared::with_path(dir.join("t.json"));
        assert_eq!(names(&t2), names(&t));
        // 同步: 新增、修改、刪除
        let mut v = serde_json::to_value(&mid).unwrap();
        v["title"] = "別台改的".into();
        t2.apply_sync(&mid.id, Some(v), "pi4");
        assert!(names(&t2).contains(&"別台改的".to_string()));
        t2.apply_sync(&mid.id, None, "pi4");
        assert!(!names(&t2).contains(&"別台改的".to_string()));
        // id 不符的不套用
        let v = serde_json::to_value(&low).unwrap();
        t2.apply_sync("other", Some(v), "pi4");
        assert_eq!(t2.list().len(), 2);
        assert_eq!(t2.clear_done().unwrap(), 1);
        // 到期提醒: 時間到才回傳, 每項一次, 錯過太久的不補
        let at = |s: &str| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap();
        let r = Shared::with_path(dir.join("r.json"));
        let a = r.add("開會", 2, Some("2026-12-01 14:30".into()), "").unwrap();
        r.add("繳費", 2, Some("2026-12-01".into()), "").unwrap();
        r.add("很久以前", 2, Some("2026-11-01".into()), "").unwrap();
        let titles = |v: Vec<Item>| v.into_iter().map(|i| i.title).collect::<Vec<_>>();
        assert_eq!(titles(r.take_due(at("2026-12-01 08:00"))), Vec::<String>::new());
        assert_eq!(titles(r.take_due(at("2026-12-01 09:00"))), ["繳費"]);
        assert!(r.take_due(at("2026-12-01 10:00")).is_empty());
        assert_eq!(titles(r.take_due(at("2026-12-01 14:31"))), ["開會"]);
        r.update(&a.id, Patch { due: Some("2026-12-02 10:00".into()), ..Default::default() }).unwrap();
        assert_eq!(titles(r.take_due(at("2026-12-02 10:00"))), ["開會"]);
        assert!(r.add("x", 2, Some("2026-12-01 25:00".into()), "").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeating() {
        let dir = std::env::temp_dir().join(format!("cng6-todo-rep-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = Shared::with_path(dir.join("t.json"));
        let d = |s: &str| chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap();
        // 完成後移到下一次(今天之後), 保留時間
        assert_eq!(
            next_due("weekly:1", Some("2026-12-07 08:00"), d("2026-12-03")).as_deref(),
            Some("2026-12-14 08:00")
        );
        // 過期很久: 跳到今天之後的那一次
        assert_eq!(next_due("weekly:1", Some("2026-11-02"), d("2026-12-03")).as_deref(), Some("2026-12-07"));
        assert_eq!(next_due("daily", Some("2026-12-03"), d("2026-12-03")).as_deref(), Some("2026-12-04"));
        assert_eq!(next_due("monthly:5", None, d("2026-12-03")).as_deref(), Some("2026-12-05"));
        // 沒有到期日: 從今天起的第一次
        let a = t.add_repeat("倒垃圾", 2, None, "", Some("每天")).unwrap();
        assert_eq!(a.due.as_deref(), Some(local_today().to_string().as_str()));
        assert!(t.add_repeat("x", 2, None, "", Some("亂寫")).is_err());
        // 完成: 還是未完成, 到期日變成明天, 記下完成時間
        let a2 = t.update(&a.id, Patch { done: Some(true), ..Default::default() }).unwrap();
        assert!(!a2.done && a2.done_at.is_some());
        assert_eq!(a2.due, local_today().succ_opt().map(|x| x.to_string()));
        // 取消重複後完成: 真的完成
        let a3 = t.update(&a.id, Patch { repeat: Some(String::new()), ..Default::default() }).unwrap();
        assert_eq!(a3.repeat, None);
        assert!(t.update(&a.id, Patch { done: Some(true), ..Default::default() }).unwrap().done);
        // 存檔讀回
        let b = t.add_repeat("繳卡費", 1, Some("2026-12-15".into()), "", Some("每月15號")).unwrap();
        let t2 = Shared::with_path(dir.join("t.json"));
        assert_eq!(t2.list().iter().find(|i| i.id == b.id).unwrap().repeat.as_deref(), Some("monthly:15"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tags() {
        let dir = std::env::temp_dir().join(format!("cng6-todo-tags-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 舊資料沒有標籤: 當成「個人」
        std::fs::write(dir.join("t.json"), r#"[{"id":"a1","title":"舊的","priority":2,"created":1,"updated":1}]"#)
            .unwrap();
        let t = Shared::with_path(dir.join("t.json"));
        assert_eq!(t.list()[0].tags, [PERSONAL]);
        let names: Vec<String> = t.tags().into_iter().map(|l| l.name).collect();
        assert_eq!(names, ["個人", "公司"]);
        // 好幾個標籤; 沒有的名稱會新增標籤(顏色自動挑沒用過的)
        let a = t.add_tagged(&["個人".into(), "@攝影".into()], "買記憶卡", 1, None, "", None).unwrap();
        assert_eq!(t.tag_names(&a.tags), ["個人", "攝影"]);
        assert_eq!(t.find_tag("攝影").unwrap().color, "green");
        // 內容不對時不會多出標籤
        assert!(t.add_tagged(&["亂七八糟".into()], " ", 2, None, "", None).is_err());
        assert!(t.find_tag("亂七八糟").is_none());
        assert_eq!(t.add("沒給標籤", 2, None, "").unwrap().tags, [PERSONAL]);
        assert!(t.add_tag("攝影", "").is_err());
        // 換標籤; 空的表示拿掉全部
        let w =
            t.update(&a.id, Patch { tags: Some(vec!["公司".into(), "攝影".into()]), ..Default::default() }).unwrap();
        assert_eq!(w.tags, [WORK.to_string(), t.find_tag("攝影").unwrap().id]);
        assert!(t.update(&a.id, Patch { tags: Some(vec![]), ..Default::default() }).unwrap().tags.is_empty());
        t.update(&a.id, Patch { tags: Some(vec!["攝影".into()]), ..Default::default() }).unwrap();
        let photo = t.find_tag("攝影").unwrap();
        assert!(t.update_tag(&photo.id, TagPatch { name: Some("公司".into()), ..Default::default() }).is_err());
        assert!(t.update_tag(&photo.id, TagPatch { color: Some("rainbow".into()), ..Default::default() }).is_err());
        assert!(
            t.update_tag(&photo.id, TagPatch { name: Some("拍照".into()), ..Default::default() }).unwrap().updated > 0
        );
        // 只清某個標籤的已完成
        t.update(&a.id, Patch { done: Some(true), ..Default::default() }).unwrap();
        assert_eq!(t.clear_done_in(Some(PERSONAL)).unwrap(), 0);
        assert_eq!(t.clear_done_in(Some(&photo.id)).unwrap(), 1);
        // 刪除標籤: 待辦還在, 只是拿掉標籤
        let b = t.add_tagged(&["拍照".into(), "個人".into()], "洗底片", 2, None, "", None).unwrap();
        let before = t.list().len();
        assert_eq!(t.remove_tag(&photo.id).unwrap(), 1);
        assert_eq!(t.list().len(), before);
        assert_eq!(t.list().iter().find(|i| i.id == b.id).unwrap().tags, [PERSONAL]);
        // 存檔讀回
        let t2 = Shared::with_path(dir.join("t.json"));
        assert_eq!(t2.tags().len(), 2);
        // 同步: 別台改名、刪除標籤
        let mut v = serde_json::to_value(&default_tags()[1]).unwrap();
        v["name"] = "工作".into();
        t2.apply_tag_sync(WORK, Some(v), "pi4").unwrap();
        assert_eq!(t2.find_tag("工作").unwrap().id, WORK);
        t2.apply_tag_sync(WORK, None, "pi4").unwrap();
        assert!(t2.find_tag("工作").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn priorities() {
        assert_eq!(parse_priority("高"), Some(1));
        assert_eq!(parse_priority("low"), Some(3));
        assert_eq!(parse_priority("x"), None);
        assert_eq!(priority_name(2), "中");
    }
}
