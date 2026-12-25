//! 物品與保固: 家裡有什麼、放在哪、什麼時候買的、保固到哪天。
//!
//! - 每件物品: 名稱、位置(用 `/` 分層, 例如 `客廳/電視櫃`)、類別、標籤、數量、品牌型號序號、
//!   購買日期、價格、店家、保固到期日、備註、照片
//! - 收據、保固卡、說明書放在文件歸檔, 物品這邊只連結(文件的文字也可以搜尋)
//! - 保固快到期(30 天內)和到期時推播提醒
//! - AI 辨識(手動按): 看物品照片和連結的收據, 只填還空著的欄位
//! - 從郵件找購物紀錄(背景, AI 讀信): 見 [`mail`]
//! - 資料存在 `data/items.json`, 照片在 `library/items/`

pub mod mail;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use chrono::NaiveDate;
use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::media::is_safe_name;
use crate::webui::{Card, Status, WebMeta};

const DATA_FILE: &str = crate::data_path!("items.json");
const DEFAULT_PHOTO_DIR: &str = crate::library_path!("items");
/// 保固剩幾天內算「快到期」並提醒
pub const SOON_DAYS: i64 = 30;
/// 一件物品最多幾張照片
const MAX_PHOTOS: usize = 12;
/// 一張照片最大多少(網頁會先縮小)
pub const MAX_PHOTO: usize = 15 * 1024 * 1024;
/// 送給 AI 的照片張數與每份收據的字數
const AI_PHOTOS: usize = 3;
const AI_DOC_CHARS: usize = 4000;

/// 一件物品
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Item {
    pub id: String,
    pub name: String,
    /// 放在哪, `/` 分層
    pub location: String,
    pub category: String,
    pub tags: Vec<String>,
    pub quantity: u32,
    pub brand: String,
    pub model: String,
    pub serial: String,
    /// YYYY-MM-DD
    pub purchase_date: String,
    /// 單價(沒填是 None)
    pub price: Option<f64>,
    pub store: String,
    /// 保固到期日 YYYY-MM-DD(沒有保固是空的)
    pub warranty_until: String,
    pub warranty_note: String,
    pub notes: String,
    /// 照片檔名(在照片資料夾裡)
    pub photos: Vec<String>,
    /// 連結的文件歸檔 id(收據、保固卡、說明書)
    pub docs: Vec<String>,
    /// 已經處理掉(賣掉、丟掉、送人)的日期; 空的是還在
    pub disposed: String,
    pub created: i64,
    pub updated: i64,
    /// 已經送過的提醒(`<到期日>:soon` / `<到期日>:end`), 改了到期日會重新提醒
    pub notified: Vec<String>,
    /// 自動匯入的來源識別(例如 `mail:<Message-ID>:<第幾件>`), 用來避免重複
    #[serde(skip_serializing_if = "String::is_empty")]
    pub origin: String,
}

/// 保固狀態
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Warranty {
    None,
    Ok,
    Soon,
    Expired,
}

impl Item {
    /// 保固還剩幾天(沒填是 None; 過期是負的)
    pub fn warranty_days(&self, today: NaiveDate) -> Option<i64> {
        let until = NaiveDate::parse_from_str(&self.warranty_until, "%Y-%m-%d").ok()?;
        Some((until - today).num_days())
    }

    pub fn warranty(&self, today: NaiveDate) -> Warranty {
        match self.warranty_days(today) {
            None => Warranty::None,
            Some(d) if d < 0 => Warranty::Expired,
            Some(d) if d <= SOON_DAYS => Warranty::Soon,
            Some(_) => Warranty::Ok,
        }
    }

    fn haystack(&self) -> String {
        [
            self.name.as_str(),
            &self.location,
            &self.category,
            &self.tags.join(" "),
            &self.brand,
            &self.model,
            &self.serial,
            &self.store,
            &self.notes,
            &self.warranty_note,
        ]
        .join("\n")
    }
}

/// 可以改的欄位(沒給的不改)
#[derive(Debug, Default, Deserialize)]
pub struct Edit {
    pub name: Option<String>,
    pub location: Option<String>,
    pub category: Option<String>,
    pub tags: Option<Vec<String>>,
    pub quantity: Option<u32>,
    pub brand: Option<String>,
    pub model: Option<String>,
    pub serial: Option<String>,
    pub purchase_date: Option<String>,
    /// 0 或負的: 清除
    pub price: Option<f64>,
    pub store: Option<String>,
    pub warranty_until: Option<String>,
    pub warranty_note: Option<String>,
    pub notes: Option<String>,
    pub docs: Option<Vec<String>>,
    pub disposed: Option<String>,
}

/// 連結的文件(網頁顯示用)
#[derive(Debug, Clone, Serialize)]
pub struct DocRef {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub category: String,
}

#[derive(Default)]
struct Inner {
    items: Mutex<Vec<Item>>,
    /// 資料存在哪裡(測試時是空的: 不存檔)
    file: PathBuf,
    photo_dir: RwLock<PathBuf>,
    version: AtomicU64,
    docs: Option<crate::plugins::docs::Shared>,
    ai: Option<crate::plugins::ai::Shared>,
    mail: Option<crate::plugins::mail::Shared>,
    /// 從郵件找購物紀錄的進度
    mail_scan: Mutex<mail::MailScan>,
    /// 背景工作的結果, 下一次 tick 顯示在訊息裡 (是不是錯誤, 文字)
    logs: Mutex<Vec<(bool, String)>>,
}

/// 和網頁伺服器共用的狀態
#[derive(Clone, Default)]
pub struct Shared(Arc<Inner>);

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

pub fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

fn valid_date(s: &str) -> bool {
    s.is_empty() || NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

fn clean_tags(tags: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags {
        let t = t.trim().trim_start_matches('#').trim().to_string();
        if !t.is_empty() && t.chars().count() <= 30 && !out.contains(&t) {
            out.push(t);
        }
    }
    out.truncate(12);
    out
}

/// 位置: 每一層去掉空白, 去掉空的層
fn clean_location(s: &str) -> String {
    s.split('/').map(str::trim).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("/")
}

/// (名稱, 幾件), 多的在前
pub type Counts = Vec<(String, usize)>;

impl Shared {
    pub fn new(
        docs: crate::plugins::docs::Shared,
        ai: crate::plugins::ai::Shared,
        mail: crate::plugins::mail::Shared,
    ) -> Self {
        let s = Self(Arc::new(Inner {
            file: DATA_FILE.into(),
            docs: Some(docs),
            ai: Some(ai),
            mail: Some(mail),
            ..Inner::default()
        }));
        *s.0.photo_dir.write().unwrap() = DEFAULT_PHOTO_DIR.into();
        s.0.version.store(1, Ordering::Relaxed);
        if let Some(v) = std::fs::read(DATA_FILE).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
            *s.0.items.lock().unwrap() = v;
        }
        s
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn photo_dir(&self) -> PathBuf {
        self.0.photo_dir.read().unwrap().clone()
    }

    pub fn ai_ready(&self) -> bool {
        self.0.ai.as_ref().is_some_and(|a| a.configured() || a.remote().is_some())
    }

    fn save(&self, items: &[Item]) {
        let path = &self.0.file;
        if path.as_os_str().is_empty() {
            return;
        }
        if let Ok(b) = serde_json::to_vec(items) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }

    fn edit_item<T>(&self, id: &str, f: impl FnOnce(&mut Item) -> Result<T, String>) -> Result<T, String> {
        let mut items = self.0.items.lock().unwrap();
        let it = items.iter_mut().find(|x| x.id == id).ok_or_else(|| format!("沒有物品 '{id}'"))?;
        let r = f(it)?;
        it.updated = now();
        self.save(&items);
        drop(items);
        self.bump();
        Ok(r)
    }

    pub fn get(&self, id: &str) -> Option<Item> {
        self.0.items.lock().unwrap().iter().find(|x| x.id == id).cloned()
    }

    /// 所有物品(最近改的在前); 有關鍵字時只留符合的(也找連結文件的文字)
    pub fn list(&self, q: &str) -> Vec<Item> {
        let fold = crate::zhfold::fold;
        let words: Vec<String> = fold(q).split_whitespace().map(String::from).collect();
        let items = self.0.items.lock().unwrap().clone();
        let doc_text: HashMap<String, String> = if words.is_empty() {
            HashMap::new()
        } else {
            let ids: std::collections::HashSet<&String> = items.iter().flat_map(|i| &i.docs).collect();
            self.0
                .docs
                .as_ref()
                .map(|d| {
                    ids.into_iter()
                        .filter_map(|id| d.get(id).map(|x| (id.clone(), fold(&format!("{}\n{}", x.title, x.text)))))
                        .collect()
                })
                .unwrap_or_default()
        };
        let mut out: Vec<Item> = items
            .into_iter()
            .filter(|i| {
                if words.is_empty() {
                    return true;
                }
                let mut hay = fold(&i.haystack());
                for d in &i.docs {
                    if let Some(t) = doc_text.get(d) {
                        hay.push('\n');
                        hay.push_str(t);
                    }
                }
                words.iter().all(|w| hay.contains(w.as_str()))
            })
            .collect();
        out.sort_by_key(|i| std::cmp::Reverse(i.updated));
        out
    }

    /// 用過的位置、類別、標籤(還在的物品)
    pub fn facets(&self) -> (Counts, Counts, Counts) {
        let mut loc: HashMap<String, usize> = HashMap::new();
        let mut cat: HashMap<String, usize> = HashMap::new();
        let mut tag: HashMap<String, usize> = HashMap::new();
        for i in self.0.items.lock().unwrap().iter().filter(|i| i.disposed.is_empty()) {
            // 位置: 每一層都算(「客廳」包含「客廳/電視櫃」)
            let parts: Vec<&str> = i.location.split('/').filter(|x| !x.is_empty()).collect();
            for n in 1..=parts.len() {
                *loc.entry(parts[..n].join("/")).or_default() += 1;
            }
            if !i.category.is_empty() {
                *cat.entry(i.category.clone()).or_default() += 1;
            }
            for t in &i.tags {
                *tag.entry(t.clone()).or_default() += 1;
            }
        }
        let by_count = |m: HashMap<String, usize>| {
            let mut v: Counts = m.into_iter().collect();
            v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            v
        };
        let mut locs: Counts = loc.into_iter().collect();
        locs.sort();
        (locs, by_count(cat), by_count(tag))
    }

    /// 還在的物品數、總價值、保固快到期數
    pub fn stats(&self) -> (usize, f64, usize) {
        let t = today();
        let items = self.0.items.lock().unwrap();
        let have: Vec<&Item> = items.iter().filter(|i| i.disposed.is_empty()).collect();
        let value = have.iter().map(|i| i.price.unwrap_or(0.0) * i.quantity.max(1) as f64).sum();
        let soon = have.iter().filter(|i| i.warranty(t) == Warranty::Soon).count();
        (have.len(), value, soon)
    }

    pub fn create(&self, e: Edit) -> Result<Item, String> {
        let name = e.name.as_deref().map(str::trim).unwrap_or("");
        if name.is_empty() {
            return Err("請輸入名稱".into());
        }
        let it =
            Item { id: crate::util::random_hex(5), quantity: 1, created: now(), updated: now(), ..Item::default() };
        let mut tmp = it.clone();
        apply(&mut tmp, e)?;
        let mut items = self.0.items.lock().unwrap();
        items.push(tmp.clone());
        self.save(&items);
        drop(items);
        self.bump();
        Ok(tmp)
    }

    pub fn update(&self, id: &str, e: Edit) -> Result<Item, String> {
        self.edit_item(id, |it| {
            apply(it, e)?;
            Ok(it.clone())
        })
    }

    /// 刪除物品(照片也刪; 連結的文件留在文件歸檔)
    pub fn delete(&self, id: &str) -> Result<Item, String> {
        let mut items = self.0.items.lock().unwrap();
        let pos = items.iter().position(|x| x.id == id).ok_or_else(|| format!("沒有物品 '{id}'"))?;
        let it = items.remove(pos);
        self.save(&items);
        drop(items);
        let dir = self.photo_dir();
        for p in &it.photos {
            let _ = std::fs::remove_file(dir.join(p));
        }
        self.bump();
        Ok(it)
    }

    /// 加一張照片(JPEG / PNG / WebP 的內容), 回傳物品
    pub fn add_photo(&self, id: &str, data: &[u8]) -> Result<Item, String> {
        let ext = match data {
            [0xFF, 0xD8, ..] => "jpg",
            [0x89, b'P', b'N', b'G', ..] => "png",
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
            _ => return Err("只能放 JPEG、PNG、WebP 照片".into()),
        };
        let it = self.get(id).ok_or_else(|| format!("沒有物品 '{id}'"))?;
        if it.photos.len() >= MAX_PHOTOS {
            return Err(format!("一件物品最多 {MAX_PHOTOS} 張照片"));
        }
        let dir = self.photo_dir();
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立資料夾: {e}"))?;
        let name = format!("{id}-{}.{ext}", crate::util::random_hex(4));
        std::fs::write(dir.join(&name), data).map_err(|e| format!("無法存檔: {e}"))?;
        self.edit_item(id, |it| {
            it.photos.push(name.clone());
            Ok(it.clone())
        })
    }

    pub fn remove_photo(&self, id: &str, name: &str) -> Result<Item, String> {
        let it = self.edit_item(id, |it| {
            let n = it.photos.len();
            it.photos.retain(|p| p != name);
            if it.photos.len() == n {
                return Err("沒有這張照片".into());
            }
            Ok(it.clone())
        })?;
        let _ = std::fs::remove_file(self.photo_dir().join(name));
        Ok(it)
    }

    /// 照片的完整路徑(要是某件物品的照片)
    pub fn photo_path(&self, name: &str) -> Option<PathBuf> {
        if !is_safe_name(name) {
            return None;
        }
        let ok = self.0.items.lock().unwrap().iter().any(|i| i.photos.iter().any(|p| p == name));
        ok.then(|| self.photo_dir().join(name))
    }

    /// 連結的文件(文件歸檔裡已經刪掉的略過)
    pub fn doc_refs(&self, it: &Item) -> Vec<DocRef> {
        let Some(d) = &self.0.docs else { return Vec::new() };
        it.docs
            .iter()
            .filter_map(|id| d.get(id))
            .map(|x| DocRef { id: x.id, title: x.title, kind: x.kind, category: x.category })
            .collect()
    }

    /// 要送的保固提醒(每個階段只送一次): (物品, 剩幾天)
    pub fn take_reminders(&self, today: NaiveDate) -> Vec<(Item, i64)> {
        let mut out = Vec::new();
        let mut items = self.0.items.lock().unwrap();
        for it in items.iter_mut().filter(|i| i.disposed.is_empty()) {
            let Some(days) = it.warranty_days(today) else { continue };
            // 過期太久的(例如剛輸入的舊東西)不提醒
            let stage = match days {
                0..=SOON_DAYS => "soon",
                -7..=-1 => "end",
                _ => continue,
            };
            let key = format!("{}:{stage}", it.warranty_until);
            if !it.notified.contains(&key) {
                it.notified.push(key);
                out.push((it.clone(), days));
            }
        }
        if !out.is_empty() {
            self.save(&items);
            drop(items);
            self.bump();
        }
        out
    }

    /// AI 辨識: 看照片和連結的收據, 只填還空著的欄位。回傳 (物品, 填了哪些欄位)。
    /// 會花幾秒, 不要在 async 裡直接呼叫
    pub fn ai_fill(&self, id: &str) -> Result<(Item, Vec<String>), String> {
        let ai = self.0.ai.clone().ok_or("沒有 AI")?;
        if !self.ai_ready() {
            return Err("還沒有設定 AI(到 AI app 設定 API key)".into());
        }
        let it = self.get(id).ok_or_else(|| format!("沒有物品 '{id}'"))?;
        let mut parts = Vec::new();
        let dir = self.photo_dir();
        for p in it.photos.iter().take(AI_PHOTOS) {
            let Ok(data) = std::fs::read(dir.join(p)) else { continue };
            let mime = match p.rsplit('.').next() {
                Some("png") => "image/png",
                Some("webp") => "image/webp",
                _ => "image/jpeg",
            };
            parts.push(json!({ "inlineData": { "mimeType": mime, "data": crate::plugins::ai::b64(&data) } }));
        }
        let mut docs_text = String::new();
        if let Some(d) = &self.0.docs {
            for x in it.docs.iter().filter_map(|id| d.get(id)) {
                let t: String = x.text.chars().take(AI_DOC_CHARS).collect();
                if !t.trim().is_empty() {
                    docs_text.push_str(&format!("\n--- 文件「{}」---\n{t}\n", x.title));
                }
            }
        }
        if parts.is_empty() && docs_text.is_empty() {
            return Err("先加照片或連結收據(文件), AI 才有東西可以看".into());
        }
        let (_, cats, _) = self.facets();
        let cats: Vec<String> = cats.into_iter().take(30).map(|c| c.0).collect();
        parts.push(json!({ "text": ai_prompt(&it, &docs_text, &cats.join("、")) }));
        let v = ai.ask_json_routed(parts)?;
        self.edit_item(id, |it| {
            let filled = fill_empty(it, &v);
            Ok((it.clone(), filled))
        })
    }
}

fn ai_prompt(it: &Item, docs: &str, cats: &str) -> String {
    let docs = if docs.is_empty() {
        String::new()
    } else {
        format!("\n連結的收據、保固卡等文件(讀出來的文字, 可能有錯字):{docs}")
    };
    format!(
        "你是家中物品管理助理。根據上面的照片(物品本身、標籤、收據)和下面的資料, 辨識這件物品。\n\
         目前名稱: {}{docs}\n\n\
         回傳 JSON 物件, 看不出來的欄位給空字串(數字給 0):\n\
         - name: 簡短的物品名稱, 繁體中文(例如「Dyson V12 吸塵器」)\n\
         - brand: 品牌\n- model: 型號\n- serial: 序號(S/N)\n\
         - category: 類別, 現有類別: [{cats}], 適合的話用現有的(例如 家電、3C、家具、廚房、工具、衣物、運動)\n\
         - purchase_date: 購買日期 YYYY-MM-DD\n- price: 單價(數字, 新台幣)\n- store: 購買的店家\n\
         - warranty_months: 保固幾個月(數字; 收據或保固卡上有寫才填)\n\
         - warranty_note: 保固的說明(例如 原廠保固兩年、延長保固到期日、送修電話)",
        it.name
    )
}

/// 把 AI 的結果填進空著的欄位, 回傳填了哪些(中文名稱)
fn fill_empty(it: &mut Item, v: &Value) -> Vec<String> {
    let s = |k: &str| v[k].as_str().unwrap_or("").trim().to_string();
    let mut filled = Vec::new();
    let mut put = |field: &mut String, val: String, label: &str| {
        if field.trim().is_empty() && !val.is_empty() {
            *field = val;
            filled.push(label.to_string());
        }
    };
    put(&mut it.brand, s("brand"), "品牌");
    put(&mut it.model, s("model"), "型號");
    put(&mut it.serial, s("serial"), "序號");
    put(&mut it.category, s("category"), "類別");
    put(&mut it.store, s("store"), "店家");
    put(&mut it.warranty_note, s("warranty_note"), "保固說明");
    let date = s("purchase_date");
    if NaiveDate::parse_from_str(&date, "%Y-%m-%d").is_ok() {
        put(&mut it.purchase_date, date, "購買日期");
    }
    // 名稱: 原本是檔名一樣的預設名稱時才換(使用者打的不動)
    let name = s("name");
    if !name.is_empty() && (it.name.trim().is_empty() || it.name == "新物品") {
        it.name = name;
        filled.push("名稱".into());
    }
    if it.price.is_none()
        && let Some(p) = v["price"].as_f64().filter(|p| *p > 0.0)
    {
        it.price = Some(p);
        filled.push("價格".into());
    }
    let months = v["warranty_months"].as_u64().unwrap_or(0);
    if it.warranty_until.is_empty()
        && months > 0
        && months <= 240
        && let Ok(d) = NaiveDate::parse_from_str(&it.purchase_date, "%Y-%m-%d")
        && let Some(until) = d.checked_add_months(chrono::Months::new(months as u32))
    {
        it.warranty_until = until.format("%Y-%m-%d").to_string();
        filled.push("保固到期".into());
    }
    filled
}

fn apply(it: &mut Item, e: Edit) -> Result<(), String> {
    for (label, d) in [("購買日期", &e.purchase_date), ("保固到期日", &e.warranty_until), ("處理日期", &e.disposed)]
    {
        if let Some(d) = d
            && !valid_date(d.trim())
        {
            return Err(format!("{label}的格式要是 YYYY-MM-DD: '{d}'"));
        }
    }
    let t = |s: String| s.trim().to_string();
    if let Some(v) = e.name {
        if v.trim().is_empty() {
            return Err("名稱不能是空的".into());
        }
        it.name = t(v);
    }
    if let Some(v) = e.location {
        it.location = clean_location(&v);
    }
    if let Some(v) = e.category {
        it.category = t(v);
    }
    if let Some(v) = e.tags {
        it.tags = clean_tags(v);
    }
    if let Some(v) = e.quantity {
        it.quantity = v.clamp(1, 100_000);
    }
    if let Some(v) = e.brand {
        it.brand = t(v);
    }
    if let Some(v) = e.model {
        it.model = t(v);
    }
    if let Some(v) = e.serial {
        it.serial = t(v);
    }
    if let Some(v) = e.purchase_date {
        it.purchase_date = t(v);
    }
    if let Some(v) = e.price {
        it.price = (v > 0.0 && v.is_finite()).then_some(v);
    }
    if let Some(v) = e.store {
        it.store = t(v);
    }
    if let Some(v) = e.warranty_until {
        it.warranty_until = t(v);
    }
    if let Some(v) = e.warranty_note {
        it.warranty_note = t(v);
    }
    if let Some(v) = e.notes {
        it.notes = v.trim_end().to_string();
    }
    if let Some(v) = e.docs {
        let mut d: Vec<String> = Vec::new();
        for x in v {
            if !x.is_empty() && !d.contains(&x) {
                d.push(x);
            }
        }
        it.docs = d;
    }
    if let Some(v) = e.disposed {
        it.disposed = t(v);
    }
    Ok(())
}

/// CSV(Excel 打開不會亂碼: 前面加 BOM)
pub fn to_csv(items: &[Item], docs: impl Fn(&Item) -> Vec<DocRef>) -> String {
    let q = |s: &str| {
        if s.contains([',', '"', '\n', '\r']) { format!("\"{}\"", s.replace('"', "\"\"")) } else { s.to_string() }
    };
    let mut out = String::from(
        "\u{feff}名稱,位置,類別,標籤,數量,品牌,型號,序號,購買日期,單價,店家,保固到期,保固說明,備註,文件,處理日期\n",
    );
    for i in items {
        let price = i.price.map(|p| format!("{p}")).unwrap_or_default();
        let d: Vec<String> = docs(i).into_iter().map(|d| d.title).collect();
        let row = [
            i.name.as_str(),
            &i.location,
            &i.category,
            &i.tags.join(" "),
            &i.quantity.to_string(),
            &i.brand,
            &i.model,
            &i.serial,
            &i.purchase_date,
            &price,
            &i.store,
            &i.warranty_until,
            &i.warranty_note,
            &i.notes,
            &d.join(" / "),
            &i.disposed,
        ];
        out.push_str(&row.iter().map(|x| q(x)).collect::<Vec<_>>().join(","));
        out.push('\n');
    }
    out
}

pub fn fmt_money(v: f64) -> String {
    let n = v.round() as i64;
    let s = n.abs().to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    format!("{}{out}", if n < 0 { "-" } else { "" })
}

fn warranty_text(it: &Item, t: NaiveDate) -> String {
    match it.warranty_days(t) {
        None => String::new(),
        Some(d) if d < 0 => format!("保固已過期 ({})", it.warranty_until),
        Some(0) => "保固今天到期".into(),
        Some(d) => format!("保固剩 {d} 天 ({})", it.warranty_until),
    }
}

pub struct Items {
    shared: Shared,
}

impl Items {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }

    fn ids(&self) -> Vec<(String, String)> {
        self.shared.list("").into_iter().map(|i| (i.id, i.name)).collect()
    }
}

impl Plugin for Items {
    fn name(&self) -> &str {
        "items"
    }

    fn description(&self) -> &str {
        "物品與保固: 家裡有什麼、放在哪、保固到哪天(到期前提醒), 連結收據與說明書"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("list [keyword]", "列出物品(關鍵字也找連結文件的文字)"),
            ("show <id>", "物品的資料"),
            ("add <名稱>", "新增物品"),
            ("move <id> <位置>", "改放的位置(用 / 分層, 例如 客廳/電視櫃)"),
            ("delete <id>", "刪除物品(照片也刪)"),
            ("warranty", "保固快到期與剛過期的物品"),
            ("mail-scan [query]", "從郵件找購物紀錄加進來(AI 讀信, 在背景; 不填 query 用預設的)"),
            ("mail-stop", "停止從郵件找購物紀錄"),
            ("status", "物品數、總價值、保固狀態"),
        ]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        match args {
            ["show" | "move" | "delete"] => self.ids(),
            ["move", _] => self.shared.facets().0.into_iter().map(|(l, n)| (l, format!("{n} 件"))).collect(),
            _ => complete_from_help(&self.help(), args),
        }
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("photo_dir", "存放物品照片的資料夾", DEFAULT_PHOTO_DIR.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "photo_dir" if !value.trim().is_empty() => {
                *self.shared.0.photo_dir.write().unwrap() = PathBuf::from(value.trim());
                self.shared.bump();
                Ok(())
            }
            "photo_dir" => Err("請輸入資料夾".into()),
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        let t = today();
        match args {
            ["list", rest @ ..] => {
                let items = self.shared.list(&rest.join(" "));
                for i in &items {
                    let mut line = format!("  {}  {}", i.id, i.name);
                    if !i.location.is_empty() {
                        line.push_str(&format!("  @{}", i.location));
                    }
                    let w = warranty_text(i, t);
                    if !w.is_empty() {
                        line.push_str(&format!("  [{w}]"));
                    }
                    if !i.disposed.is_empty() {
                        line.push_str(&format!("  (已處理 {})", i.disposed));
                    }
                    ctx.info(line);
                }
                ctx.info(format!("  共 {} 件", items.len()));
            }
            ["show", id] => match self.shared.get(id) {
                Some(i) => {
                    ctx.info(format!("{}  ({})", i.name, i.id));
                    for (k, v) in [
                        ("位置", i.location.clone()),
                        ("類別", i.category.clone()),
                        ("標籤", i.tags.join(", ")),
                        ("數量", if i.quantity > 1 { i.quantity.to_string() } else { String::new() }),
                        ("品牌型號", format!("{} {}", i.brand, i.model).trim().to_string()),
                        ("序號", i.serial.clone()),
                        ("購買", format!("{} {}", i.purchase_date, i.store).trim().to_string()),
                        ("價格", i.price.map(fmt_money).unwrap_or_default()),
                        ("保固", warranty_text(&i, t)),
                        ("保固說明", i.warranty_note.clone()),
                        ("文件", self.shared.doc_refs(&i).into_iter().map(|d| d.title).collect::<Vec<_>>().join(", ")),
                        ("已處理", i.disposed.clone()),
                    ] {
                        if !v.is_empty() {
                            ctx.info(format!("  {k}: {v}"));
                        }
                    }
                    for l in i.notes.lines() {
                        ctx.info(format!("  │ {l}"));
                    }
                }
                None => ctx.error(format!("沒有物品 '{id}'")),
            },
            ["add", name @ ..] if !name.is_empty() => {
                match self.shared.create(Edit { name: Some(name.join(" ")), ..Edit::default() }) {
                    Ok(i) => ctx.info(format!("已新增 {} ({})", i.name, i.id)),
                    Err(e) => ctx.error(e),
                }
            }
            ["move", id, loc @ ..] if !loc.is_empty() => {
                match self.shared.update(id, Edit { location: Some(loc.join(" ")), ..Edit::default() }) {
                    Ok(i) => ctx.info(format!("{} → {}", i.name, i.location)),
                    Err(e) => ctx.error(e),
                }
            }
            ["delete", id] => match self.shared.delete(id) {
                Ok(i) => ctx.info(format!("已刪除 {}", i.name)),
                Err(e) => ctx.error(e),
            },
            ["warranty"] => {
                let mut list: Vec<(i64, Item)> = self
                    .shared
                    .list("")
                    .into_iter()
                    .filter(|i| i.disposed.is_empty())
                    .filter_map(|i| i.warranty_days(t).filter(|d| (-30..=SOON_DAYS).contains(d)).map(|d| (d, i)))
                    .collect();
                list.sort_by_key(|x| x.0);
                for (_, i) in &list {
                    ctx.info(format!("  {}  {}  {}", i.id, i.name, warranty_text(i, t)));
                }
                if list.is_empty() {
                    ctx.info(format!("  沒有 {SOON_DAYS} 天內到期或剛過期的保固"));
                }
            }
            ["mail-scan", q @ ..] => match self.shared.start_mail_scan(&[], &q.join(" ")) {
                Ok(p) => ctx.info(format!("開始從郵件找購物紀錄: {}(在背景, 'items status' 看進度)", p.query)),
                Err(e) => ctx.error(e),
            },
            ["mail-stop"] => {
                self.shared.stop_mail_scan();
                ctx.info("讀完手上這幾封就停止");
            }
            ["status"] => {
                let m = self.shared.mail_scan();
                if m.running {
                    ctx.info(format!("郵件購物紀錄: {}/{} 封, 加了 {} 件", m.done, m.total, m.found));
                }
                let (n, value, soon) = self.shared.stats();
                ctx.info(format!("物品:     {n} 件"));
                ctx.info(format!("總價值:   {} 元", fmt_money(value)));
                ctx.info(format!("保固快到期: {soon} 件"));
                ctx.info(format!("照片:     {}", self.shared.photo_dir().display()));
            }
            _ => ctx.error("用法: 輸入 'help items' 查看"),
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
        Some(WebMeta::new("物品", "box", "orange"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("items")
    }

    fn web_card(&self) -> Option<Card> {
        let (n, value, soon) = self.shared.stats();
        let mut summary = format!("{n} 件物品");
        if soon > 0 {
            summary.push_str(&format!(" · {soon} 件保固快到期"));
        }
        let mut card = Card::new().summary(summary).table([
            ("物品", format!("{n} 件")),
            ("總價值", format!("{} 元", fmt_money(value))),
            ("保固快到期", format!("{soon} 件")),
        ]);
        if soon > 0 {
            card = card.status(Status::Warning);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

/// 測試用: 不存檔、沒有文件歸檔與 AI
#[cfg(test)]
fn temp(dir: &std::path::Path) -> Shared {
    let s = Shared::default();
    *s.0.photo_dir.write().unwrap() = dir.to_path_buf();
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn create_edit_search_delete() {
        let dir = std::env::temp_dir().join(format!("cng6-items-{}", std::process::id()));
        let s = temp(&dir);
        assert!(s.create(Edit::default()).is_err());
        let e = Edit {
            name: Some("吸塵器".into()),
            location: Some(" 客廳 / / 儲藏櫃 ".into()),
            brand: Some("Dyson".into()),
            price: Some(19900.0),
            quantity: Some(0),
            tags: Some(vec!["#家電".into(), "家電".into()]),
            ..Edit::default()
        };
        let i = s.create(e).unwrap();
        assert_eq!(i.location, "客廳/儲藏櫃");
        assert_eq!((i.quantity, i.tags.clone()), (1, vec!["家電".to_string()]));
        assert!(s.update(&i.id, Edit { purchase_date: Some("12/1".into()), ..Edit::default() }).is_err());
        s.update(&i.id, Edit { quantity: Some(2), price: Some(0.0), ..Edit::default() }).unwrap();
        assert_eq!(s.get(&i.id).unwrap().price, None);
        s.update(&i.id, Edit { price: Some(100.0), ..Edit::default() }).unwrap();
        assert_eq!(s.stats().1, 200.0);
        assert_eq!(s.list("dyson 储藏").len(), 1);
        assert!(s.list("電視").is_empty());
        let (locs, _, tags) = s.facets();
        assert_eq!(locs, [("客廳".to_string(), 1), ("客廳/儲藏櫃".to_string(), 1)]);
        assert_eq!(tags[0].0, "家電");

        // 照片: 只收圖片
        assert!(s.add_photo(&i.id, b"hello").is_err());
        let it = s.add_photo(&i.id, &[0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
        let p = it.photos[0].clone();
        assert!(s.photo_path(&p).unwrap().is_file());
        assert!(s.photo_path("../x.jpg").is_none() && s.photo_path("other.jpg").is_none());
        s.delete(&i.id).unwrap();
        assert!(!dir.join(&p).exists() && s.get(&i.id).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn warranty_and_reminders() {
        let s = temp(std::path::Path::new("/nonexistent"));
        let i = s
            .create(Edit { name: Some("冰箱".into()), warranty_until: Some("2027-01-20".into()), ..Edit::default() })
            .unwrap();
        assert_eq!(i.warranty(d("2026-12-01")), Warranty::Ok);
        assert_eq!(i.warranty(d("2026-12-25")), Warranty::Soon);
        assert_eq!(i.warranty(d("2027-01-21")), Warranty::Expired);
        // 30 天內: 提醒一次
        assert!(s.take_reminders(d("2026-12-01")).is_empty());
        assert_eq!(s.take_reminders(d("2026-12-25"))[0].1, 26);
        assert!(s.take_reminders(d("2026-12-26")).is_empty());
        // 過期: 再提醒一次; 過期很久的不提醒
        assert_eq!(s.take_reminders(d("2027-01-22")).len(), 1);
        assert!(s.take_reminders(d("2027-01-23")).is_empty());
        // 改了到期日: 重新提醒
        s.update(&i.id, Edit { warranty_until: Some("2027-02-01".into()), ..Edit::default() }).unwrap();
        assert_eq!(s.take_reminders(d("2027-01-25")).len(), 1);
        // 處理掉的不提醒
        s.update(
            &i.id,
            Edit { warranty_until: Some("2027-03-01".into()), disposed: Some("2027-01-25".into()), ..Edit::default() },
        )
        .unwrap();
        assert!(s.take_reminders(d("2027-02-20")).is_empty());
    }

    #[test]
    fn ai_fills_only_empty_fields() {
        let mut it = Item { name: "新物品".into(), brand: "我填的".into(), ..Item::default() };
        let v = json!({ "name": "Dyson V12", "brand": "Dyson", "model": "SV46", "price": 19900, "purchase_date": "2026-03-01", "warranty_months": 24, "serial": "" });
        let filled = fill_empty(&mut it, &v);
        assert_eq!(it.brand, "我填的");
        assert_eq!(
            (it.name.as_str(), it.model.as_str(), it.warranty_until.as_str()),
            ("Dyson V12", "SV46", "2028-03-01")
        );
        assert_eq!(it.price, Some(19900.0));
        assert!(
            filled.contains(&"型號".to_string())
                && !filled.contains(&"品牌".to_string())
                && !filled.contains(&"序號".to_string())
        );
    }

    #[test]
    fn csv_and_money() {
        let it = Item { name: "a,\"b\"".into(), quantity: 1, price: Some(1234.0), ..Item::default() };
        let c = to_csv(&[it], |_| Vec::new());
        assert!(c.starts_with('\u{feff}'));
        assert!(c.lines().nth(1).unwrap().starts_with("\"a,\"\"b\"\"\",,,,1,"));
        assert_eq!(fmt_money(1234567.4), "1,234,567");
        assert_eq!(fmt_money(12.0), "12");
    }
}
