//! Calendar plugin: 行事曆。
//!
//! - 自己的行程存在 calendar.json, 整個 cluster 共用(cluster 同步, 衝突時最後修改的為準)
//! - 行程: 標題、開始(整天是 YYYY-MM-DD, 否則 YYYY-MM-DD HH:MM)、結束、地點、備註、
//!   重複(規則和待辦一樣, 見 `todo::repeat`)、提醒(開始前幾分鐘推播, 整天的從當天早上 9 點算)
//! - 訂閱: 其他行事曆的 .ics 網址(Google 日曆的「iCal 格式私人網址」、國定假日…), 唯讀,
//!   每 30 分鐘更新; 下載的內容存在 calendar-cache/, 連不上網時用上次的
//! - 有到期日的待辦也顯示在行事曆上(網頁 API 合併)
//! - 寫回 Google 日曆(選用, 見 google.rs): 設定之後新增的行程直接寫到 Google 日曆、不存在本機,
//!   之後從 Google 日曆的訂閱看到; Google 日曆的行程也可以在這裡修改、刪除。本來就在本機的行程不變

pub mod google;
pub mod ics;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use chrono::{Duration, NaiveDate, NaiveDateTime, NaiveTime};
use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::todo::repeat;
use crate::webui::{Card, WebMeta};

const FILE: &str = crate::data_path!("calendar.json");
const SUBS_FILE: &str = "calendar-subs.json";
const CACHE_DIR: &str = "calendar-cache";
/// 已經提醒過的(行程 id|那一次的開始 → 時間), 只記在這台
const REMIND_FILE: &str = "calendar-reminded.json";
/// 整天的行程: 提醒從當天幾點算
const ALL_DAY_HOUR: u32 = 9;
/// 錯過太久(例如這段時間沒開機)就不補送
const REMIND_LATE: i64 = 12 * 3600;
/// 訂閱多久更新一次
const REFRESH: StdDuration = StdDuration::from_mins(30);
const MAX_TITLE: usize = 300;
const MAX_NOTES: usize = 5000;
/// Google 的台灣國定假日(公開的)
pub const TW_HOLIDAYS: &str =
    "https://calendar.google.com/calendar/ical/zh-tw.taiwan%23holiday%40group.v.calendar.google.com/public/basic.ics";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Event {
    pub id: String,
    pub title: String,
    /// 整天: YYYY-MM-DD; 有時間: YYYY-MM-DD HH:MM
    pub start: String,
    /// 結束(和開始同一種寫法); 整天的是最後一天(含)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub location: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// 開始前幾分鐘提醒(0 = 準時)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remind: Option<i64>,
    /// 重複規則(見 todo::repeat)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat: Option<String>,
    pub created: i64,
    pub updated: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub by: String,
}

/// 新增或修改的內容(修改時沒給的欄位不變; 空字串表示清掉)
#[derive(Debug, Default, Clone, Deserialize)]
pub struct Input {
    pub title: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub location: Option<String>,
    pub notes: Option<String>,
    /// 提醒: 分鐘; 負數表示不提醒
    pub remind: Option<i64>,
    pub repeat: Option<String>,
}

/// 某一天(或一段時間)要顯示的一次行程
#[derive(Debug, Clone, Serialize)]
pub struct Occurrence {
    /// 行程 id(訂閱的是 UID)
    pub id: String,
    /// "local" 或訂閱的名稱
    pub source: String,
    pub title: String,
    /// 這一次的開始/結束(寫法和 Event 一樣)
    pub start: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    pub all_day: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub location: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// 國定假日(放假)
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub holiday: bool,
    /// 剛寫到 Google 日曆、訂閱還沒更新
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    /// Google 日曆的行程, 可以在這裡修改(透過 Apps Script)
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub google: bool,
    /// Google 的重複規則 cng6 表示不了(每兩週…): 只能改標題、地點、備註
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub custom_repeat: bool,
    /// 自己的行程: 原本的重複規則與提醒(編輯用)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remind: Option<i64>,
    /// 重複的行程: 系列原本的開始/結束(編輯時改的是整個系列)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<(String, Option<String>)>,
}

/// 訂閱的設定
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Sub {
    pub name: String,
    pub url: String,
}

/// 訂閱的狀態(給網頁看; 網址是私密的, 只給後面一段)
#[derive(Debug, Clone, Serialize)]
pub struct SubView {
    pub name: String,
    pub url_hint: String,
    pub events: usize,
    /// 上次成功更新(unix 秒)
    pub updated: Option<i64>,
    pub error: Option<String>,
}

#[derive(Default)]
struct SubState {
    events: Vec<ics::IcsEvent>,
    updated: Option<i64>,
    error: Option<String>,
    /// 上次嘗試(避免一直重試)
    tried: Option<std::time::Instant>,
}

use crate::util::now;

fn new_id() -> String {
    crate::util::random_hex(8)
}

/// "YYYY-MM-DD" 或 "YYYY-MM-DD HH:MM" → (時間, 是否整天)
pub fn parse_when(s: &str) -> Option<(NaiveDateTime, bool)> {
    let s = s.trim();
    if let Ok(t) = NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M") {
        return Some((t, false));
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().map(|d| (d.and_time(NaiveTime::MIN), true))
}

/// 重複的行程從第一次符合規則的那天開始(和 Google 上一樣)
fn align_repeat(ev: &mut Event) {
    if let Some(rule) = &ev.repeat
        && let Some((st, all_day)) = parse_when(&ev.start)
        && let Some(d) = repeat::first_from(rule, st.date())
        && d != st.date()
    {
        let shift = d - st.date();
        ev.start = fmt_when(st + shift, all_day);
        ev.end = ev.end.as_deref().and_then(parse_when).map(|(e, _)| fmt_when(e + shift, all_day));
    }
}

/// 訂閱裡的行程 → 編輯用的 Event(整天的結束換成最後一天(含); 和開始同一天就是沒有結束)
fn event_of(ie: &ics::IcsEvent, repeat: Option<String>) -> Event {
    let end = ie
        .end
        .map(|e| if ie.all_day { e - Duration::days(1) } else { e })
        .filter(|e| *e > ie.start)
        .map(|e| fmt_when(e, ie.all_day));
    Event {
        id: ie.uid.clone(),
        title: ie.title.clone(),
        start: fmt_when(ie.start, ie.all_day),
        end,
        location: ie.location.clone(),
        notes: ie.description.clone(),
        remind: None,
        repeat,
        created: 0,
        updated: 0,
        by: String::new(),
    }
}

fn fmt_when(t: NaiveDateTime, all_day: bool) -> String {
    if all_day { t.format("%Y-%m-%d").to_string() } else { t.format("%Y-%m-%d %H:%M").to_string() }
}

/// 檔名用: 網址的雜湊
fn url_key(url: &str) -> String {
    let h = ring::digest::digest(&ring::digest::SHA256, url.as_bytes());
    h.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

struct Inner {
    path: PathBuf,
    events: Mutex<Vec<Event>>,
    me: Mutex<String>,
    subs: Mutex<Vec<Sub>>,
    state: Mutex<HashMap<String, SubState>>,
    reminded: Mutex<HashMap<String, i64>>,
    /// 寫回 Google 日曆的設定(沒有就存在本機)
    google: Mutex<Option<google::Config>>,
    /// 寫到 Google、訂閱還沒看到的行程
    pending: Mutex<Vec<google::Pending>>,
}

/// 和網頁伺服器、cluster 同步、AI 共用的狀態
#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Default for Shared {
    fn default() -> Self {
        Self::new()
    }
}

impl Shared {
    pub fn new() -> Self {
        Self::with_path(PathBuf::from(FILE))
    }

    fn with_path(path: PathBuf) -> Self {
        let read = |p: &Path| std::fs::read(p).ok();
        let events = read(&path).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let subs: Vec<Sub> =
            read(&path.with_file_name(SUBS_FILE)).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let reminded =
            read(&path.with_file_name(REMIND_FILE)).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let gcfg = read(&path.with_file_name(google::CONFIG_FILE)).and_then(|b| serde_json::from_slice(&b).ok());
        let pending = read(&path.with_file_name(google::PENDING_FILE))
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let s = Self(Arc::new(Inner {
            path,
            events: Mutex::new(events),
            me: Mutex::new(sysinfo::System::host_name().unwrap_or_default()),
            subs: Mutex::new(subs.clone()),
            state: Mutex::new(HashMap::new()),
            reminded: Mutex::new(reminded),
            google: Mutex::new(gcfg),
            pending: Mutex::new(pending),
        }));
        // 先用上次下載的內容
        for sub in &subs {
            if let Ok(text) = std::fs::read_to_string(s.cache_path(&sub.url)) {
                let mut st = s.0.state.lock().unwrap();
                let e = st.entry(sub.name.clone()).or_default();
                e.events = ics::parse(&text);
                e.updated = std::fs::metadata(s.cache_path(&sub.url))
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64);
            }
        }
        s
    }

    fn cache_path(&self, url: &str) -> PathBuf {
        self.0.path.with_file_name(CACHE_DIR).join(format!("{}.ics", url_key(url)))
    }

    // ------------------------------------------------------------ 自己的行程

    pub fn list(&self) -> Vec<Event> {
        self.0.events.lock().unwrap().clone()
    }

    fn save(&self, events: &[Event]) -> Result<(), String> {
        crate::util::save_json(&self.0.path, events)
    }

    /// 檢查並套用 Input 到 ev
    fn apply(ev: &mut Event, i: Input) -> Result<(), String> {
        if let Some(t) = i.title {
            let t = t.trim();
            if t.is_empty() {
                return Err("標題不能是空的".into());
            }
            if t.chars().count() > MAX_TITLE {
                return Err("標題太長了".into());
            }
            ev.title = t.to_string();
        }
        if let Some(s) = i.start {
            parse_when(&s).ok_or("開始時間的格式是 YYYY-MM-DD 或 YYYY-MM-DD HH:MM")?;
            ev.start = s.trim().to_string();
        }
        if let Some(e) = i.end {
            ev.end = Some(e.trim().to_string()).filter(|e| !e.is_empty());
        }
        let (start, all_day) = parse_when(&ev.start).ok_or("開始時間不對")?;
        if let Some(e) = &ev.end {
            let (end, end_all_day) = parse_when(e).ok_or("結束時間的格式是 YYYY-MM-DD 或 YYYY-MM-DD HH:MM")?;
            if end_all_day != all_day {
                return Err("開始和結束要都是整天, 或都有時間".into());
            }
            if end < start {
                return Err("結束不能比開始早".into());
            }
        }
        if let Some(n) = i.location {
            ev.location = n.trim().chars().take(MAX_TITLE).collect();
        }
        if let Some(n) = i.notes {
            if n.chars().count() > MAX_NOTES {
                return Err("備註太長了".into());
            }
            ev.notes = n.trim().to_string();
        }
        if let Some(r) = i.remind {
            ev.remind = (r >= 0).then_some(r.min(60 * 24 * 30));
        }
        if let Some(r) = i.repeat {
            ev.repeat = repeat::parse(&r)?;
        }
        Ok(())
    }

    pub fn add(&self, i: Input) -> Result<Event, String> {
        if i.title.as_deref().is_none_or(|t| t.trim().is_empty()) {
            return Err("標題不能是空的".into());
        }
        if i.start.is_none() {
            return Err("請給開始時間".into());
        }
        let t = now();
        let mut ev = Event {
            id: new_id(),
            title: String::new(),
            start: String::new(),
            end: None,
            location: String::new(),
            notes: String::new(),
            remind: None,
            repeat: None,
            created: t,
            updated: t,
            by: self.0.me.lock().unwrap().clone(),
        };
        Self::apply(&mut ev, i)?;
        // 設定了寫回 Google 日曆: 寫上去, 本機不存(要在 blocking thread 呼叫)
        let gcfg = self.0.google.lock().unwrap().clone();
        if let Some(cfg) = gcfg {
            return self.add_to_google(&cfg, ev);
        }
        let mut events = self.0.events.lock().unwrap();
        events.push(ev.clone());
        self.save(&events)?;
        Ok(ev)
    }

    // ------------------------------------------------------------ 寫回 Google 日曆

    fn add_to_google(&self, cfg: &google::Config, mut ev: Event) -> Result<Event, String> {
        align_repeat(&mut ev);
        ev.id = google::create(cfg, &ev)?;
        self.set_pending(ev.clone(), google::Kind::Full);
        Ok(ev)
    }

    /// 記下 Google 上的變更(取代同一個行程之前的), 並安排更新訂閱
    fn set_pending(&self, ev: Event, kind: google::Kind) {
        {
            let mut p = self.0.pending.lock().unwrap();
            p.retain(|x| x.event.id != ev.id);
            p.push(google::Pending { event: ev, at: now(), kind });
            self.save_pending(&p);
        }
        // 馬上更新 Google 的訂閱; Google 的 .ics 常常慢一點, 過 2 分鐘、10 分鐘再試
        if cfg!(test) {
            return;
        }
        let s = self.clone();
        std::thread::spawn(move || {
            for wait in [0, 120, 480] {
                std::thread::sleep(StdDuration::from_secs(wait));
                if s.0.pending.lock().unwrap().is_empty() {
                    break;
                }
                s.refresh_google();
            }
        });
    }

    /// 可以在這裡改的 Google 行程: (目前的內容, 重複規則表示不了, 還沒出現在訂閱裡)
    fn google_base(&self, id: &str) -> Option<(Event, bool, bool)> {
        let text = {
            let p = self.0.pending.lock().unwrap();
            if let Some(x) = p.iter().find(|x| x.event.id == id && x.kind == google::Kind::Full) {
                return Some((x.event.clone(), false, true));
            }
            p.iter().find(|x| x.event.id == id && x.kind == google::Kind::Text).map(|x| x.event.clone())
        };
        let src = self.google_source();
        let st = self.0.state.lock().unwrap();
        let ie = st.get(&src)?.events.iter().find(|e| e.uid == id)?;
        let rule = google::rule_of(ie);
        let mut ev = event_of(ie, rule.clone().ok().flatten());
        if let Some(t) = text {
            (ev.title, ev.location, ev.notes) = (t.title, t.location, t.notes);
        }
        Some((ev, rule.is_err(), false))
    }

    fn update_google(&self, cfg: &google::Config, id: &str, i: Input) -> Result<Event, String> {
        let (base, custom, unseen) = self.google_base(id).ok_or("找不到這個行程(可能已經刪除)")?;
        let (set_remind, repeat_given) = (i.remind.is_some(), i.repeat.is_some());
        let mut ev = base.clone();
        Self::apply(&mut ev, i)?;
        let times = ev.start != base.start || ev.end != base.end || (repeat_given && ev.repeat != base.repeat);
        if times && custom {
            return Err(
                "這個行程在 Google 上的重複規則 cng6 不支援(例如每兩週、到某天為止), 時間和重複請到 Google 日曆改; \
                這裡可以改標題、地點、備註、提醒"
                    .into(),
            );
        }
        if times {
            align_repeat(&mut ev);
        }
        google::update(cfg, id, &ev, times, set_remind)?;
        ev.id = id.to_string();
        let kind = if times || unseen { google::Kind::Full } else { google::Kind::Text };
        self.set_pending(ev.clone(), kind);
        Ok(ev)
    }

    fn remove_google(&self, cfg: &google::Config, id: &str) -> Result<Event, String> {
        let (ev, _, unseen) = self.google_base(id).ok_or("找不到這個行程(可能已經刪除)")?;
        google::delete(cfg, id)?;
        if unseen {
            let mut p = self.0.pending.lock().unwrap();
            p.retain(|x| x.event.id != id);
            self.save_pending(&p);
        } else {
            self.set_pending(ev.clone(), google::Kind::Deleted);
        }
        Ok(ev)
    }

    fn save_pending(&self, p: &[google::Pending]) {
        let _ = crate::util::save_json(&self.0.path.with_file_name(google::PENDING_FILE), p);
    }

    /// 重新下載 Google 日曆的訂閱
    fn refresh_google(&self) {
        for sub in self.subs().into_iter().filter(|s| s.url.contains("calendar.google.com")) {
            let _ = self.fetch(&sub.name, &sub.url);
        }
    }

    /// 寫上去的行程要顯示在哪個名字底下: 自己的 Google 日曆訂閱(私人網址), 沒有就「Google 日曆」
    fn google_source(&self) -> String {
        self.subs()
            .into_iter()
            .find(|s| s.url.contains("calendar.google.com") && s.url.contains("/private-"))
            .map_or_else(|| "Google 日曆".to_string(), |s| s.name)
    }

    /// 還在「同步中」的變更; 訂閱已經是新的內容(或下載過、超過 30 分鐘, 以 Google 為準)、太久的拿掉
    fn pending_list(&self) -> Vec<google::Pending> {
        // 訂閱裡的 UID → (內容, 那個訂閱上次更新)
        let subs: HashMap<String, (ics::IcsEvent, Option<i64>)> = {
            let st = self.0.state.lock().unwrap();
            st.values().flat_map(|s| s.events.iter().map(move |e| (e.uid.clone(), (e.clone(), s.updated)))).collect()
        };
        let mut p = self.0.pending.lock().unwrap();
        let n = p.len();
        let t = now();
        p.retain(|x| {
            let sub = subs.get(&x.event.id);
            let caught_up = sub.is_some_and(|(_, u)| u.is_some_and(|u| u >= x.at + 1800));
            let e = &x.event;
            t - x.at < google::PENDING_MAX_SECS
                && match x.kind {
                    google::Kind::Full => {
                        !caught_up
                            && !sub.is_some_and(|(s, _)| s.title == e.title && fmt_when(s.start, s.all_day) == e.start)
                    }
                    google::Kind::Text => {
                        !caught_up
                            && sub.is_some_and(|(s, _)| {
                                (s.title.as_str(), s.location.as_str(), s.description.as_str())
                                    != (e.title.as_str(), e.location.as_str(), e.notes.as_str())
                            })
                    }
                    google::Kind::Deleted => sub.is_some() && !caught_up,
                }
        });
        if p.len() != n {
            self.save_pending(&p);
        }
        p.clone()
    }

    /// 給網頁: {configured, url_hint, calendar}
    pub fn google_view(&self) -> serde_json::Value {
        match &*self.0.google.lock().unwrap() {
            Some(c) => {
                serde_json::json!({ "configured": true, "url_hint": google::url_hint(&c.url), "calendar": c.calendar })
            }
            None => serde_json::json!({ "configured": false }),
        }
    }

    /// 設定寫回 Google 日曆: 先試一次, 成功才存; 回傳日曆名稱(要在 blocking thread 呼叫)
    pub fn set_google(&self, url: &str, secret: &str) -> Result<String, String> {
        google::check(url, secret)?;
        let mut cfg =
            google::Config { url: url.trim().to_string(), secret: secret.trim().to_string(), calendar: String::new() };
        cfg.calendar = google::ping(&cfg)?;
        crate::util::save_json_private(&self.0.path.with_file_name(google::CONFIG_FILE), &cfg)?;
        let name = cfg.calendar.clone();
        *self.0.google.lock().unwrap() = Some(cfg);
        Ok(name)
    }

    /// 停用寫回 Google 日曆(之後新增的存在本機)
    pub fn clear_google(&self) -> Result<(), String> {
        *self.0.google.lock().unwrap() = None;
        match std::fs::remove_file(self.0.path.with_file_name(google::CONFIG_FILE)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("無法刪除設定: {e}")),
            _ => Ok(()),
        }
    }

    /// 修改; 不在本機、是 Google 日曆的行程時改到 Google(要在 blocking thread 呼叫)
    pub fn update(&self, id: &str, i: Input) -> Result<Event, String> {
        let gcfg = self.0.google.lock().unwrap().clone();
        if let Some(cfg) = gcfg
            && !self.0.events.lock().unwrap().iter().any(|e| e.id == id)
        {
            return self.update_google(&cfg, id, i);
        }
        let me = self.0.me.lock().unwrap().clone();
        let mut events = self.0.events.lock().unwrap();
        let ev = events.iter_mut().find(|e| e.id == id).ok_or("找不到這個行程(可能已經刪除)")?;
        let mut new = ev.clone();
        Self::apply(&mut new, i)?;
        new.updated = now().max(ev.updated + 1);
        new.by = me;
        *ev = new.clone();
        self.save(&events)?;
        Ok(new)
    }

    /// 刪除; 不在本機、是 Google 日曆的行程時從 Google 刪(要在 blocking thread 呼叫)
    pub fn remove(&self, id: &str) -> Result<Event, String> {
        let gcfg = self.0.google.lock().unwrap().clone();
        if let Some(cfg) = gcfg
            && !self.0.events.lock().unwrap().iter().any(|e| e.id == id)
        {
            return self.remove_google(&cfg, id);
        }
        let mut events = self.0.events.lock().unwrap();
        let i = events.iter().position(|e| e.id == id).ok_or("找不到這個行程(可能已經刪除)")?;
        let ev = events.remove(i);
        self.save(&events)?;
        Ok(ev)
    }

    // ------------------------------------------------------------ 展開

    /// 自己的行程在 [from, to] 的每一次
    fn local_occurrences(&self, from: NaiveDate, to: NaiveDate) -> Vec<Occurrence> {
        expand(&self.list(), None, from, to)
    }
}

/// 行程在 [from, to] 的每一次; pending_source: 寫到 Google 還在同步中的(顯示在那個訂閱底下, 唯讀)
fn expand(list: &[Event], pending_source: Option<&str>, from: NaiveDate, to: NaiveDate) -> Vec<Occurrence> {
    {
        let mut out = Vec::new();
        for ev in list {
            let Some((start, all_day)) = parse_when(&ev.start) else { continue };
            let end = ev.end.as_deref().and_then(parse_when).map(|x| x.0);
            // 長度: 整天的結束是最後一天(含)
            let len = end.map_or(Duration::zero(), |e| e - start);
            let ie = ics::IcsEvent {
                uid: ev.id.clone(),
                title: ev.title.clone(),
                start,
                end: Some(start + len + if all_day { Duration::days(1) } else { Duration::zero() }),
                all_day,
                location: String::new(),
                description: String::new(),
                rrule: None,
                exdates: Vec::new(),
            };
            let starts: Vec<NaiveDateTime> = match &ev.repeat {
                None => ics::occurrences(&ie, from, to),
                Some(rule) => {
                    // 用待辦的重複規則一次一次往後算
                    let mut v = Vec::new();
                    let mut d = start.date();
                    for _ in 0..5000 {
                        if d > to {
                            break;
                        }
                        let s = d.and_time(start.time());
                        let one = ics::IcsEvent { start: s, end: ie.end.map(|e| s + (e - start)), ..ie.clone() };
                        v.extend(ics::occurrences(&one, from, to));
                        match repeat::next_after(rule, d) {
                            Some(n) => d = n,
                            None => break,
                        }
                    }
                    v
                }
            };
            for s in starts {
                let local = pending_source.is_none();
                out.push(Occurrence {
                    id: ev.id.clone(),
                    source: pending_source.unwrap_or("local").to_string(),
                    title: ev.title.clone(),
                    start: fmt_when(s, all_day),
                    end: end.map(|_| fmt_when(s + len, all_day)),
                    all_day,
                    location: ev.location.clone(),
                    notes: ev.notes.clone(),
                    holiday: false,
                    pending: !local,
                    google: !local,
                    custom_repeat: false,
                    repeat: ev.repeat.clone(),
                    remind: ev.remind.filter(|_| local),
                    origin: ev.repeat.as_ref().map(|_| (ev.start.clone(), ev.end.clone())),
                });
            }
        }
        out
    }
}

impl Shared {
    /// [from, to] 之間的所有行程(自己的 + 寫到 Google 還在同步中的 + 訂閱的), 依開始時間排序
    pub fn occurrences(&self, from: NaiveDate, to: NaiveDate) -> Vec<Occurrence> {
        let mut out = self.local_occurrences(from, to);
        let pending = self.pending_list();
        let gsrc = self.google_source();
        let full: Vec<Event> =
            pending.iter().filter(|x| x.kind == google::Kind::Full).map(|x| x.event.clone()).collect();
        out.extend(expand(&full, Some(&gsrc), from, to));
        // 訂閱裡先不顯示的(改了時間、刪掉了), 先換掉文字的(改了標題…)
        let hidden: std::collections::HashSet<&str> =
            pending.iter().filter(|x| x.kind != google::Kind::Text).map(|x| x.event.id.as_str()).collect();
        let text: HashMap<&str, &Event> =
            pending.iter().filter(|x| x.kind == google::Kind::Text).map(|x| (x.event.id.as_str(), &x.event)).collect();
        // 可以在這裡改的: 設定了寫回、而且是那本 Google 日曆的訂閱
        let editable = self.0.google.lock().unwrap().is_some();
        let st = self.0.state.lock().unwrap();
        for sub in self.subs() {
            let Some(s) = st.get(&sub.name) else { continue };
            let google = editable && sub.name == gsrc;
            for ev in &s.events {
                if hidden.contains(ev.uid.as_str()) {
                    continue;
                }
                let t = text.get(ev.uid.as_str());
                let rule = if google { google::rule_of(ev) } else { Ok(None) };
                let base = google.then(|| event_of(ev, rule.clone().ok().flatten()));
                for start in ics::occurrences(ev, from, to) {
                    let len = ev.end.map_or(Duration::zero(), |e| e - ev.start);
                    // 整天: 結束是最後一天(含)
                    let end = ev.end.map(|_| if ev.all_day { start + len - Duration::days(1) } else { start + len });
                    out.push(Occurrence {
                        id: ev.uid.clone(),
                        source: sub.name.clone(),
                        title: t.map_or(&ev.title, |t| &t.title).clone(),
                        start: fmt_when(start, ev.all_day),
                        end: end.filter(|e| *e > start).map(|e| fmt_when(e, ev.all_day)),
                        all_day: ev.all_day,
                        location: t.map_or(&ev.location, |t| &t.location).clone(),
                        notes: t.map_or(&ev.description, |t| &t.notes).clone(),
                        holiday: ev.all_day && ev.description.contains("國定假日"),
                        pending: t.is_some(),
                        google,
                        custom_repeat: google && rule.is_err(),
                        repeat: rule.clone().ok().flatten(),
                        remind: None,
                        // 重複的: 編輯時改整個系列(系列原本的開始/結束)
                        origin: base.as_ref().filter(|_| ev.rrule.is_some()).map(|b| (b.start.clone(), b.end.clone())),
                    });
                }
            }
        }
        // 依日期; 同一天整天的在前, 再依時間
        out.sort_by(|a, b| {
            a.start.get(..10).cmp(&b.start.get(..10)).then((!a.all_day).cmp(&!b.all_day)).then(a.start.cmp(&b.start))
        });
        out
    }

    // ------------------------------------------------------------ 提醒

    /// 到了提醒時間、還沒提醒過的行程(每一次只回傳一次)。錯過超過 REMIND_LATE 的不補送
    pub fn take_reminders(&self, now: NaiveDateTime) -> Vec<Occurrence> {
        let today = now.date();
        let occ = self.local_occurrences(today - Duration::days(1), today + Duration::days(31));
        let mut sent = self.0.reminded.lock().unwrap();
        let before = sent.len();
        let mut out = Vec::new();
        for o in occ {
            let Some(m) = o.remind else { continue };
            let Some((start, all_day)) = parse_when(&o.start) else { continue };
            let base = if all_day { start + Duration::hours(ALL_DAY_HOUR as i64) } else { start };
            let at = base - Duration::minutes(m);
            let late = (now - at).num_seconds();
            let key = format!("{}|{}", o.id, o.start);
            if late < 0 || sent.contains_key(&key) {
                continue;
            }
            sent.insert(key, at.and_utc().timestamp());
            if late <= REMIND_LATE {
                out.push(o);
            }
        }
        // 很久以前的紀錄不用留
        let old = (now - Duration::days(3)).and_utc().timestamp();
        sent.retain(|_, t| *t > old);
        if (sent.len() != before || !out.is_empty())
            && let Ok(b) = serde_json::to_vec(&*sent)
        {
            let _ = std::fs::write(self.0.path.with_file_name(REMIND_FILE), b);
        }
        out
    }

    // ------------------------------------------------------------ 訂閱

    pub fn subs(&self) -> Vec<Sub> {
        self.0.subs.lock().unwrap().clone()
    }

    pub fn sub_views(&self) -> Vec<SubView> {
        let st = self.0.state.lock().unwrap();
        self.subs()
            .into_iter()
            .map(|s| {
                let x = st.get(&s.name);
                // 私人網址不要整個給出去
                let tail: String = s.url.chars().rev().take(24).collect::<Vec<_>>().into_iter().rev().collect();
                SubView {
                    url_hint: format!("…{tail}"),
                    events: x.map_or(0, |x| x.events.len()),
                    updated: x.and_then(|x| x.updated),
                    error: x.and_then(|x| x.error.clone()),
                    name: s.name,
                }
            })
            .collect()
    }

    fn save_subs(&self, subs: &[Sub]) -> Result<(), String> {
        let f = self.0.path.with_file_name(SUBS_FILE);
        std::fs::write(&f, serde_json::to_vec_pretty(subs).unwrap_or_default())
            .map_err(|e| format!("無法寫入 {}: {e}", f.display()))
    }

    /// 新增訂閱(會馬上下載一次; 要在 blocking thread 呼叫)
    /// 名稱沒給時: 行事曆本身的名稱(X-WR-CALNAME), 或網址裡的帳號。回傳 (名稱, 行程數)
    pub fn add_sub(&self, name: &str, url: &str) -> Result<(String, usize), String> {
        let mut url = url.trim().to_string();
        if let Some(rest) = url.strip_prefix("webcal://") {
            url = format!("https://{rest}");
        }
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("網址要是 https:// 開頭(Google 日曆: 設定 → 行事曆的「iCal 格式的私人網址」)".into());
        }
        if self.subs().iter().any(|s| s.url == url) {
            return Err("已經訂閱這個行事曆了".into());
        }
        let text = download(&url)?;
        let mut name = name.trim().to_string();
        if name.is_empty() {
            name = ics::calendar_name(&text).or_else(|| account_of(&url)).unwrap_or_else(|| "行事曆".into());
        }
        let name: String = name.chars().take(40).collect();
        // 名稱重複: 加上編號
        let subs = self.subs();
        let name = (1..100)
            .map(|i| if i == 1 { name.clone() } else { format!("{name} {i}") })
            .find(|n| !subs.iter().any(|s| &s.name == n))
            .ok_or("同名的訂閱太多了")?;
        let n = self.store(&name, &url, text);
        let mut subs = self.0.subs.lock().unwrap();
        subs.push(Sub { name: name.clone(), url });
        self.save_subs(&subs)?;
        Ok((name, n))
    }

    pub fn remove_sub(&self, name: &str) -> Result<(), String> {
        let mut subs = self.0.subs.lock().unwrap();
        let i = subs.iter().position(|s| s.name == name).ok_or_else(|| format!("沒有「{name}」"))?;
        let s = subs.remove(i);
        self.save_subs(&subs)?;
        let _ = std::fs::remove_file(self.cache_path(&s.url));
        self.0.state.lock().unwrap().remove(name);
        Ok(())
    }

    /// 下載並解析一個訂閱, 回傳行程數; 失敗時記下錯誤(保留上次的內容)
    fn fetch(&self, name: &str, url: &str) -> Result<usize, String> {
        match download(url) {
            Ok(text) => Ok(self.store(name, url, text)),
            Err(e) => {
                let mut st = self.0.state.lock().unwrap();
                let s = st.entry(name.to_string()).or_default();
                s.tried = Some(std::time::Instant::now());
                s.error = Some(e.clone());
                Err(e)
            }
        }
    }

    /// 存下載到的內容(解析、寫快取), 回傳行程數
    fn store(&self, name: &str, url: &str, text: String) -> usize {
        let events = ics::parse(&text);
        let n = events.len();
        let mut st = self.0.state.lock().unwrap();
        let s = st.entry(name.to_string()).or_default();
        s.tried = Some(std::time::Instant::now());
        s.events = events;
        s.updated = Some(now());
        s.error = None;
        let p = self.cache_path(url);
        let _ = std::fs::create_dir_all(p.parent().unwrap_or(Path::new(".")));
        let _ = std::fs::write(p, text);
        n
    }

    /// 更新該更新的訂閱(force: 全部重新下載); 要在 blocking thread 呼叫
    pub fn refresh(&self, force: bool) {
        for sub in self.subs() {
            let due = {
                let st = self.0.state.lock().unwrap();
                st.get(&sub.name).and_then(|s| s.tried).is_none_or(|t| t.elapsed() >= REFRESH)
            };
            if force || due {
                let _ = self.fetch(&sub.name, &sub.url);
            }
        }
    }

    /// 背景定時更新訂閱
    pub fn start_refresh(&self) {
        let s = self.clone();
        std::thread::spawn(move || {
            loop {
                s.refresh(false);
                std::thread::sleep(StdDuration::from_secs(60));
            }
        });
    }

    // ------------------------------------------------------------ cluster 同步

    /// 每一項: id → (內容, 最後修改時間)
    pub fn sync_items(&self) -> Vec<(String, serde_json::Value, i64)> {
        self.list().iter().map(|e| (e.id.clone(), serde_json::to_value(e).unwrap_or_default(), e.updated)).collect()
    }

    /// 套用群組來的一項(None 表示刪除); 不合法的資料回傳 None
    pub fn apply_sync(&self, id: &str, value: Option<serde_json::Value>, origin: &str) -> Option<String> {
        let mut events = self.0.events.lock().unwrap();
        let note = match value {
            None => match events.iter().position(|e| e.id == id) {
                Some(i) => format!("同步刪除行程: {}(來自 {origin})", events.remove(i).title),
                None => format!("同步刪除行程(來自 {origin})"),
            },
            Some(v) => {
                let ev: Event = serde_json::from_value(v).ok()?;
                if ev.id != id || ev.title.trim().is_empty() || parse_when(&ev.start).is_none() {
                    return None;
                }
                let note = format!("同步行程: {}(來自 {origin})", ev.title);
                match events.iter_mut().find(|e| e.id == id) {
                    Some(old) => *old = ev,
                    None => events.push(ev),
                }
                note
            }
        };
        let _ = self.save(&events);
        Some(note)
    }
}

/// 下載 .ics; 錯誤訊息說明常見的原因
fn download(url: &str) -> Result<String, String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(StdDuration::from_secs(30)))
        .user_agent("cng6 calendar")
        .http_status_as_error(false)
        .build()
        .new_agent();
    let mut res = agent.get(url).call().map_err(|e| format!("無法連線: {e}"))?;
    let status = res.status().as_u16();
    let google = url.contains("calendar.google.com");
    match status {
        200..=299 => {}
        404 if google && url.contains("/public/") => {
            return Err("Google 回應找不到(404): 這是「公開網址」, 要先把行事曆設成公開才能用。\
                不想公開的話, 請改用設定裡的「iCal 格式的私人網址」(網址裡有 private-)"
                .into());
        }
        404 => return Err("找不到這個行事曆(404), 請確認網址是否正確".into()),
        401 | 403 => return Err(format!("沒有權限讀取({status}), 網址可能過期或被重設了")),
        _ => return Err(format!("下載失敗(HTTP {status})")),
    }
    let text =
        res.body_mut().with_config().limit(20 * 1024 * 1024).read_to_string().map_err(|e| format!("無法讀取: {e}"))?;
    if !text.contains("BEGIN:VCALENDAR") {
        return Err("這個網址不是 iCalendar(.ics)行事曆".into());
    }
    Ok(text)
}

/// Google 日曆網址裡的帳號, 例如 .../ical/abc%40gmail.com/... → abc@gmail.com
fn account_of(url: &str) -> Option<String> {
    let rest = url.split("/ical/").nth(1)?;
    let id = rest.split('/').next()?.replace("%40", "@").replace("%23", "#");
    (!id.is_empty() && !id.contains("group.v.calendar")).then_some(id)
}

/// 給人看的時間: 「12/1 (二) 14:00–15:00」
pub fn when_text(o: &Occurrence) -> String {
    const W: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];
    let Some((s, _)) = parse_when(&o.start) else { return o.start.clone() };
    use chrono::{Datelike, Timelike};
    let day = format!("{}/{} ({})", s.month(), s.day(), W[s.weekday().num_days_from_monday() as usize]);
    let end = o.end.as_deref().and_then(parse_when).map(|x| x.0);
    if o.all_day {
        return match end.filter(|e| e.date() != s.date()) {
            Some(e) => format!("{day}–{}/{} 整天", e.month(), e.day()),
            None => format!("{day} 整天"),
        };
    }
    let mut t = format!("{day} {:02}:{:02}", s.hour(), s.minute());
    if let Some(e) = end {
        if e.date() == s.date() {
            t.push_str(&format!("–{:02}:{:02}", e.hour(), e.minute()));
        } else {
            t.push_str(&format!(" – {}/{} {:02}:{:02}", e.month(), e.day(), e.hour(), e.minute()));
        }
    }
    t
}

pub struct Calendar {
    shared: Shared,
}

impl Calendar {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for Calendar {
    fn name(&self) -> &str {
        "calendar"
    }

    fn description(&self) -> &str {
        "行事曆(整個 cluster 共用一份; 可以訂閱 Google 日曆等 .ics)"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("list [天數]", "接下來的行程(預設 7 天)"), ("subs", "訂閱的行事曆"), ("refresh", "重新下載訂閱的行事曆")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] | ["list", _] => {
                let days: i64 = args.get(1).and_then(|d| d.parse().ok()).unwrap_or(7).clamp(1, 366);
                let today = chrono::Local::now().date_naive();
                let list = self.shared.occurrences(today, today + Duration::days(days - 1));
                if list.is_empty() {
                    ctx.info(format!("  接下來 {days} 天沒有行程"));
                }
                for o in list {
                    let src = if o.source == "local" { String::new() } else { format!("  [{}]", o.source) };
                    ctx.info(format!("  {}  {}{src}", when_text(&o), o.title));
                }
            }
            ["subs"] => {
                let v = self.shared.sub_views();
                if v.is_empty() {
                    ctx.info("  還沒有訂閱(在網頁的行事曆按「訂閱」加入)");
                }
                for s in v {
                    let st = match (&s.error, s.updated) {
                        (Some(e), _) => format!("錯誤: {e}"),
                        (None, Some(t)) => {
                            format!("{} 個行程, 更新於 {}", s.events, crate::plugins::calendar::local_time(t))
                        }
                        (None, None) => "還沒下載".into(),
                    };
                    ctx.info(format!("  {}  {st}", s.name));
                }
            }
            ["refresh"] => {
                let s = self.shared.clone();
                std::thread::spawn(move || s.refresh(true));
                ctx.info("calendar: 在背景重新下載訂閱的行事曆");
            }
            _ => ctx.error("用法: 輸入 'help calendar' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("行事曆", "calendar", "red"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("calendar")
    }

    fn web_card(&self) -> Option<Card> {
        let today = chrono::Local::now().date_naive();
        let list = self.shared.occurrences(today, today + Duration::days(6));
        let n_today = list.iter().filter(|o| o.start.starts_with(&today.to_string())).count();
        let mut card = Card::new().summary(if n_today > 0 {
            format!("今天 {n_today} 個行程")
        } else if list.is_empty() {
            "這週沒有行程".to_string()
        } else {
            format!("這週 {} 個行程", list.len())
        });
        let rows: Vec<(String, String)> = list.iter().take(6).map(|o| (when_text(o), o.title.clone())).collect();
        if !rows.is_empty() {
            card = card.table(rows);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

pub fn local_time(ts: i64) -> String {
    use chrono::TimeZone;
    chrono::Local.timestamp_opt(ts, 0).single().map(|t| t.format("%m/%d %H:%M").to_string()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }
    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }
    fn input(title: &str, start: &str, end: Option<&str>) -> Input {
        Input { title: Some(title.into()), start: Some(start.into()), end: end.map(String::from), ..Default::default() }
    }

    #[test]
    fn events_and_occurrences() {
        let dir = std::env::temp_dir().join(format!("cng6-cal-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let c = Shared::with_path(dir.join("c.json"));
        let a = c.add(input("看牙醫", "2026-12-03 14:00", Some("2026-12-03 15:00"))).unwrap();
        c.add(input("出差", "2026-12-07", Some("2026-12-09"))).unwrap();
        c.add(Input { repeat: Some("每週一".into()), ..input("週會", "2026-12-07 10:00", None) }).unwrap();
        assert!(c.add(input("", "2026-12-01", None)).is_err());
        assert!(c.add(input("x", "12/1", None)).is_err());
        assert!(c.add(input("x", "2026-12-02 10:00", Some("2026-12-01 10:00"))).is_err());
        assert!(c.add(input("x", "2026-12-02", Some("2026-12-03 10:00"))).is_err());
        let titles = |from: &str, to: &str| {
            c.occurrences(d(from), d(to)).iter().map(|o| format!("{} {}", o.start, o.title)).collect::<Vec<_>>()
        };
        assert_eq!(titles("2026-12-03", "2026-12-03"), ["2026-12-03 14:00 看牙醫"]);
        // 跨天的整天行程: 中間那天也算
        assert_eq!(titles("2026-12-08", "2026-12-08"), ["2026-12-07 出差"]);
        // 每週一的週會
        assert_eq!(titles("2026-12-14", "2026-12-21"), ["2026-12-14 10:00 週會", "2026-12-21 10:00 週會"]);
        // 修改、存檔讀回
        c.update(&a.id, Input { title: Some("看牙醫(改)".into()), remind: Some(30), ..Default::default() }).unwrap();
        let c2 = Shared::with_path(dir.join("c.json"));
        assert_eq!(c2.list().len(), 3);
        assert!(c2.list().iter().any(|e| e.title == "看牙醫(改)" && e.remind == Some(30)));
        // 提醒: 開始前 30 分鐘, 只送一次
        assert!(c2.take_reminders(at("2026-12-03 13:00")).is_empty());
        assert_eq!(c2.take_reminders(at("2026-12-03 13:31")).len(), 1);
        assert!(c2.take_reminders(at("2026-12-03 13:40")).is_empty());
        // 同步: 刪除
        c2.apply_sync(&a.id, None, "pi4");
        assert_eq!(c2.list().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn add_writes_to_google() {
        let dir = std::env::temp_dir().join(format!("cng6-cal3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (url, h) = google::tests::fake_script(r#"{"ok":true,"id":"g1@google.com"}"#);
        std::fs::write(
            dir.join(google::CONFIG_FILE),
            serde_json::json!({ "url": url, "secret": "s3cret-words", "calendar": "Tim" }).to_string(),
        )
        .unwrap();
        std::fs::write(dir.join(SUBS_FILE), r#"[{"name":"me","url":"https://example.invalid/me.ics"}]"#).unwrap();
        let c = Shared::with_path(dir.join("c.json"));
        assert_eq!(c.google_view()["calendar"], "Tim");
        let ev = c.add(input("聚餐", "2026-12-20 18:00", None)).unwrap();
        h.join().unwrap();
        assert_eq!(ev.id, "g1@google.com");
        // 本機不存, 先顯示「同步中」(唯讀)
        assert!(c.list().is_empty());
        let o = c.occurrences(d("2026-12-20"), d("2026-12-20"));
        assert_eq!((o.len(), o[0].pending, o[0].source.as_str()), (1, true, "Google 日曆"));
        // 重開也還在
        let c = Shared::with_path(dir.join("c.json"));
        assert_eq!(c.occurrences(d("2026-12-20"), d("2026-12-20")).len(), 1);
        // 訂閱裡出現同一個 UID: 換成訂閱那份, 不重複
        c.store(
            "me",
            "https://example.invalid/me.ics",
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:g1@google.com\nDTSTART:20261220T100000Z\nSUMMARY:聚餐\nEND:VEVENT\nEND:VCALENDAR\n".into(),
        );
        let o = c.occurrences(d("2026-12-20"), d("2026-12-20"));
        assert_eq!((o.len(), o[0].pending), (1, false));
        // 停用: 之後新增的存在本機
        c.clear_google().unwrap();
        assert!(!dir.join(google::CONFIG_FILE).exists());
        c.add(input("x", "2026-12-21", None)).unwrap();
        assert_eq!(c.list().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn edit_google_events() {
        let dir = std::env::temp_dir().join(format!("cng6-cal4-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let gurl = "https://calendar.google.com/calendar/ical/me%40gmail.com/private-x/basic.ics";
        std::fs::write(dir.join(SUBS_FILE), format!(r#"[{{"name":"me","url":"{gurl}"}}]"#)).unwrap();
        let c = Shared::with_path(dir.join("c.json"));
        let ics = |title: &str, start: &str, with_g2: bool| {
            let g2 = format!(
                "BEGIN:VEVENT\nUID:g2@google.com\nDTSTART:{start}\nDTEND:20261220T110000\nSUMMARY:{title}\nEND:VEVENT\n"
            );
            format!(
                "BEGIN:VCALENDAR\n{}BEGIN:VEVENT\nUID:g3@google.com\nDTSTART;VALUE=DATE:20261221\nRRULE:FREQ=WEEKLY;INTERVAL=2\nSUMMARY:隔週\nEND:VEVENT\nEND:VCALENDAR\n",
                if with_g2 { g2 } else { String::new() }
            )
        };
        c.store("me", gurl, ics("開會", "20261220T100000", true));
        let day = |s: &str| c.occurrences(d(s), d(s));
        // 沒設定寫回: 唯讀
        assert!(!day("2026-12-20")[0].google);
        let fake = |reply: &'static str| {
            let (url, h) = google::tests::fake_script(reply);
            *c.0.google.lock().unwrap() =
                Some(google::Config { url, secret: "s3cret-words".into(), calendar: "me".into() });
            h
        };
        let posted =
            |h: std::thread::JoinHandle<String>| serde_json::from_str::<serde_json::Value>(&h.join().unwrap()).unwrap();
        let h = fake(r#"{"ok":true}"#);
        let o = day("2026-12-20");
        assert_eq!((o[0].google, o[0].custom_repeat, o[0].origin.is_none()), (true, false, true));
        assert!(day("2026-12-21")[0].custom_repeat);
        // 只改標題: 不動時間與提醒; 訂閱更新前先顯示新標題
        c.update("g2@google.com", Input { title: Some("開會(改)".into()), ..Default::default() }).unwrap();
        let p = posted(h);
        assert_eq!((p["op"].as_str(), p["id"].as_str()), (Some("update"), Some("g2@google.com")));
        assert_eq!((p["event"]["setTime"].as_bool(), p["event"]["keepRemind"].as_bool()), (Some(false), Some(true)));
        let o = day("2026-12-20");
        assert_eq!(
            (o.len(), o[0].title.as_str(), o[0].pending, o[0].start.as_str()),
            (1, "開會(改)", true, "2026-12-20 10:00")
        );
        c.store("me", gurl, ics("開會(改)", "20261220T100000", true));
        assert!(!day("2026-12-20")[0].pending);
        // 改時間: 用改過的取代, 訂閱更新後拿掉
        let h = fake(r#"{"ok":true}"#);
        c.update("g2@google.com", Input { start: Some("2026-12-20 09:00".into()), ..Default::default() }).unwrap();
        assert_eq!(posted(h)["event"]["setTime"], true);
        let o = day("2026-12-20");
        assert_eq!(
            (o.len(), o[0].start.as_str(), o[0].end.as_deref()),
            (1, "2026-12-20 09:00", Some("2026-12-20 11:00"))
        );
        c.store("me", gurl, ics("開會(改)", "20261220T090000", true));
        assert!(!day("2026-12-20")[0].pending);
        // 規則表示不了的重複: 不能改時間
        assert!(c.update("g3@google.com", Input { start: Some("2026-12-22".into()), ..Default::default() }).is_err());
        // 刪除: 先不顯示, 訂閱裡沒有了就拿掉
        let h = fake(r#"{"ok":true}"#);
        c.remove("g2@google.com").unwrap();
        assert_eq!(posted(h)["op"], "delete");
        assert!(day("2026-12-20").is_empty());
        c.store("me", gurl, ics("", "", false));
        assert!(c.pending_list().is_empty());
        // 舊版的 Apps Script
        let h = fake(r#"{"ok":false,"error":"不支援的動作 update"}"#);
        let e = c.update("g3@google.com", Input { title: Some("x".into()), ..Default::default() }).unwrap_err();
        h.join().unwrap();
        assert!(e.contains("舊版"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn subscriptions_show_up() {
        let dir = std::env::temp_dir().join(format!("cng6-cal2-{}", std::process::id()));
        std::fs::create_dir_all(dir.join(CACHE_DIR)).unwrap();
        let url = "https://example.com/a.ics";
        std::fs::write(dir.join("calendar-subs.json"), format!(r#"[{{"name":"假日","url":"{url}"}}]"#)).unwrap();
        std::fs::write(
            dir.join(CACHE_DIR).join(format!("{}.ics", url_key(url))),
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:20261225\nDTEND;VALUE=DATE:20261226\nSUMMARY:行憲紀念日\nDESCRIPTION:國定假日\nEND:VEVENT\nEND:VCALENDAR\n",
        )
        .unwrap();
        let c = Shared::with_path(dir.join("c.json"));
        let o = c.occurrences(d("2026-12-25"), d("2026-12-25"));
        assert_eq!(o.len(), 1);
        assert_eq!(
            (o[0].title.as_str(), o[0].holiday, o[0].end.as_deref(), o[0].source.as_str()),
            ("行憲紀念日", true, None, "假日")
        );
        assert_eq!(c.sub_views()[0].events, 1);
        assert!(c.sub_views()[0].url_hint.starts_with('…'));
        assert!(c.add_sub("x", "ftp://a").is_err());
        assert_eq!(
            account_of("https://calendar.google.com/calendar/ical/abc%40gmail.com/public/basic.ics").as_deref(),
            Some("abc@gmail.com")
        );
        assert_eq!(account_of(TW_HOLIDAYS), None);
        assert_eq!(
            ics::calendar_name("BEGIN:VCALENDAR\nX-WR-CALNAME:我的日曆\nBEGIN:VEVENT\nEND:VEVENT\n").as_deref(),
            Some("我的日曆")
        );
        c.remove_sub("假日").unwrap();
        assert!(c.occurrences(d("2026-12-25"), d("2026-12-25")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
