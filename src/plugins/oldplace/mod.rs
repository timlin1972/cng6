//! Oldplace plugin: 古地名。讀古書時遇到「涼州」這類舊地名, 查出它在今天的哪裡並標在地圖上。
//!
//! - 用 AI(Gemini)查: 同一個地名在不同朝代位置可能不同, 每個時期各列一筆(治所、今天的位置、大約範圍)
//! - AI 給的座標用離線的 GeoNames 資料校正: 今天的城市名稱找得到、而且離 AI 給的點不遠時, 改用資料裡的座標
//! - 區域(州、郡、國): AI 列出大約涵蓋今天的哪些行政區, 從 OpenStreetMap 抓這些行政區的邊界畫出來;
//!   對不上今天的行政區時, 用 AI 描的大約輪廓
//! - 河川: 從 OpenStreetMap 抓今天的河道; 古河道和今天不同時, 另外畫 AI 描的古河道
//! - 查過的存在 `oldplaces.json`(新的在前), 同一個地名再問直接用存的, 可以要求重新查詢
//! - AI 只放在一台時, 網頁的請求會轉到那台(紀錄也存在那台)

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::plugins::photos::places;
use crate::webui::{Card, WebMeta};

mod osm;

const FILE: &str = "oldplaces.json";
const MAX_ENTRIES: usize = 500;
pub const MAX_QUERY: usize = 40;
pub const MAX_HINT: usize = 200;
const MAX_SPOTS: usize = 8;
/// AI 的座標離同名城市多近, 才改用資料裡的座標(公里)
const SNAP_KM: f64 = 80.0;
const MAX_AREAS: usize = 8;
const MAX_OUTLINE: usize = 60;

/// 地圖上要畫的形狀
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Shape {
    /// "area"(今天的行政區)、"river"(今天的河道)、"outline"(AI 描的大約範圍)、"course"(AI 描的古河道)
    pub kind: String,
    #[serde(default)]
    pub name: String,
    /// GeoJSON geometry(座標是 [經度, 緯度])
    pub geo: Value,
}

/// 一個時期的位置
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Spot {
    /// 當時的名稱(例如 涼州、武威郡)
    pub name: String,
    /// 朝代或年代(例如 西漢~東漢)
    #[serde(default)]
    pub era: String,
    /// 治所(當時的名稱)
    #[serde(default)]
    pub seat: String,
    /// 今天的位置(例如 甘肅省武威市涼州區)
    #[serde(default)]
    pub modern: String,
    pub lat: f64,
    pub lng: f64,
    /// 大約的轄區半徑(公里); 0 表示是一個點(城、關、山)
    #[serde(default)]
    pub radius_km: f64,
    #[serde(default)]
    pub note: String,
    /// 座標用 GeoNames 校正過(否則是 AI 估的)
    #[serde(default)]
    pub snapped: bool,
    /// "region"、"river" 或 "point"
    #[serde(default)]
    pub kind: String,
    /// 區域: 大約涵蓋今天的哪些行政區
    #[serde(default)]
    pub areas: Vec<String>,
    /// 河川: 今天的河名
    #[serde(default)]
    pub river: String,
    #[serde(default)]
    pub shapes: Vec<Shape>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub id: String,
    /// 問的地名
    pub q: String,
    /// 補充(朝代、書名、上下文)
    #[serde(default)]
    pub hint: String,
    /// 由來與演變
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub spots: Vec<Spot>,
    /// 相關的其他古地名
    #[serde(default)]
    pub related: Vec<String>,
    /// 查詢時的問題(例如 OpenStreetMap 連不上)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub warn: String,
    pub ts: i64,
}

struct Inner {
    file: Mutex<PathBuf>,
    entries: Mutex<Vec<Entry>>,
    version: AtomicU64,
    ai: crate::plugins::ai::Shared,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn clean(s: &str, max: usize) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

fn text(v: &Value, k: &str, max: usize) -> String {
    clean(v[k].as_str().unwrap_or(""), max)
}

fn prompt(q: &str, hint: &str) -> String {
    format!(
        "使用者在讀中文古書或歷史, 想知道古地名「{q}」在今天的哪裡。{}\
         用繁體中文(台灣用語)回傳 JSON:\n\
         {{\"summary\": 2~4 句說明這個地名的由來、在各朝代的演變、在歷史上的重要性, \
         \"spots\": [ {{\"name\": 當時的正式名稱(例如 涼州、武威郡), \"era\": 朝代或年代範圍(例如 東漢~三國), \
         \"kind\": \"region\"(州、郡、國、道這類有範圍的區域) 或 \"river\"(河川、水道) 或 \"point\"(城、縣城、關、山、寺這類一個點), \
         \"seat\": 治所在哪(當時的名稱, 沒有就空字串), \"modern\": 今天的位置(省、市、縣區), \
         \"city\": 今天最接近的城市或縣名(只寫名稱, 例如 武威、張掖、敦煌), \
         \"lat\": 緯度, \"lng\": 經度(治所或這個地方的中心; 河川用中游的一點; 盡量精確), \
         \"radius_km\": 轄區大約的半徑(公里; point 和 river 填 0), \
         \"areas\": region 時列出大約涵蓋的今天的行政區(地級市或縣, 最多 {MAX_AREAS} 個), \
            用 OpenStreetMap 上的當地正式名稱並加上省名, 中國大陸用簡體字, 例如 \"武威市, 甘肃省\"; 其他 kind 填 [], \
         \"river\": river 時今天這條河在 OpenStreetMap 上的名稱(中國大陸用簡體字, 例如 \"渭河\"; 古今名稱不同時寫今天的), 其他填空字串, \
         \"outline\": region 但今天的行政區對不上時, 用 10~30 個 [緯度, 經度] 依序描出大約邊界; \
            river 但古河道和今天明顯不同時(例如黃河改道), 用 [緯度, 經度] 從上游到下游描出古河道; 其他情況填 [], \
         \"note\": 一句補充(例如 轄區包含哪些今天的地方、發生過什麼事)}} ], \
         \"related\": 最多 6 個相關或容易混淆的古地名}}\n\
         規則: 同一個名稱在不同朝代位置或範圍明顯不同時, 各列一筆, 依年代先後排序, 最多 {MAX_SPOTS} 筆。\
         有補充說明時, 把最符合的時期放在第一筆。\
         如果不是地名或查不到, spots 回傳空陣列, summary 說明原因。不確定的地方在 note 註明。",
        if hint.is_empty() { String::new() } else { format!("補充(朝代、書名或上下文): {hint}。") }
    )
}

/// AI 描的 [[緯度, 經度], …] 變成 GeoJSON(區域: 封閉的 Polygon; 河: LineString)
fn outline(v: &Value, closed: bool) -> Option<Value> {
    let mut pts: Vec<[f64; 2]> = v
        .as_array()?
        .iter()
        .filter_map(|p| Some([p.get(1)?.as_f64()?, p.get(0)?.as_f64()?]))
        .filter(|[lng, lat]| (-180.0..=180.0).contains(lng) && (-90.0..=90.0).contains(lat))
        .take(MAX_OUTLINE)
        .collect();
    if pts.len() < if closed { 3 } else { 2 } {
        return None;
    }
    if closed {
        if pts.first() != pts.last() {
            pts.push(pts[0]);
        }
        Some(serde_json::json!({ "type": "Polygon", "coordinates": [pts] }))
    } else {
        Some(serde_json::json!({ "type": "LineString", "coordinates": pts }))
    }
}

/// 從 OpenStreetMap 補上今天的行政區邊界、河道。抓不到的略過(只是少畫); 全部連不上時回傳錯誤訊息
fn fill_shapes(entry: &mut Entry) -> Option<String> {
    use std::collections::HashMap;
    let mut cache: HashMap<(String, bool), Option<Value>> = HashMap::new();
    let mut err = None;
    for spot in &mut entry.spots {
        let near = (spot.lat, spot.lng);
        let mut wants: Vec<(String, osm::Want)> = spot.areas.iter().map(|a| (a.clone(), osm::Want::Area)).collect();
        if !spot.river.is_empty() {
            wants.push((spot.river.clone(), osm::Want::River));
        }
        let mut got = Vec::new();
        for (name, want) in wants {
            let key = (name.clone(), want == osm::Want::River);
            let geo = match cache.get(&key) {
                Some(g) => g.clone(),
                None => {
                    let g = match osm::shape(&name, want, near) {
                        Ok(g) => g,
                        Err(e) => {
                            err = Some(e);
                            None
                        }
                    };
                    cache.insert(key, g.clone());
                    g
                }
            };
            if let Some(geo) = geo {
                let kind = if want == osm::Want::River { "river" } else { "area" };
                got.push(Shape { kind: kind.into(), name, geo });
            }
        }
        // 今天的行政區抓到了, 就不用 AI 描的大約輪廓
        if got.iter().any(|g| g.kind == "area") {
            spot.shapes.retain(|s| s.kind != "outline");
        }
        spot.shapes.extend(got);
    }
    err
}

/// 把 AI 的 JSON 變成 Entry(座標不對的丟掉, 能校正的校正)
pub fn parse(q: &str, hint: &str, v: &Value) -> Entry {
    let mut spots = Vec::new();
    for s in v["spots"].as_array().into_iter().flatten().take(MAX_SPOTS) {
        let (Some(lat), Some(lng)) = (s["lat"].as_f64(), s["lng"].as_f64()) else { continue };
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) || (lat == 0.0 && lng == 0.0) {
            continue;
        }
        let mut spot = Spot {
            name: text(s, "name", 40),
            era: text(s, "era", 60),
            seat: text(s, "seat", 60),
            modern: text(s, "modern", 80),
            lat,
            lng,
            radius_km: s["radius_km"].as_f64().unwrap_or(0.0).clamp(0.0, 1500.0),
            note: text(s, "note", 300),
            snapped: false,
            kind: match s["kind"].as_str().unwrap_or("") {
                k @ ("region" | "river") => k.to_string(),
                _ => "point".to_string(),
            },
            areas: Vec::new(),
            river: String::new(),
            shapes: Vec::new(),
        };
        if spot.kind == "region" {
            spot.areas = s["areas"].as_array().into_iter().flatten().filter_map(|a| a.as_str()).map(|a| clean(a, 40)).filter(|a| !a.is_empty()).take(MAX_AREAS).collect();
        }
        if spot.kind == "river" {
            spot.river = text(s, "river", 30);
            spot.radius_km = 0.0;
        }
        if spot.kind != "region" {
            spot.radius_km = 0.0;
        }
        if let Some(geo) = outline(&s["outline"], spot.kind == "region") {
            let kind = if spot.kind == "region" { "outline" } else { "course" };
            spot.shapes.push(Shape { kind: kind.into(), name: spot.name.clone(), geo });
        }
        if spot.name.is_empty() {
            spot.name = q.to_string();
        }
        let city = text(s, "city", 20);
        if let Some((_, la, lo, _)) = places::find_near(&city, (lat, lng)).filter(|x| x.3 <= SNAP_KM) {
            spot.lat = la;
            spot.lng = lo;
            spot.snapped = true;
        }
        spots.push(spot);
    }
    let related = v["related"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r.as_str())
        .map(|r| clean(r, MAX_QUERY))
        .filter(|r| !r.is_empty() && r != q)
        .take(6)
        .collect();
    Entry { id: new_id(), q: q.to_string(), hint: hint.to_string(), summary: text(v, "summary", 1000), spots, related, warn: String::new(), ts: now() }
}

impl Shared {
    pub fn new(ai: crate::plugins::ai::Shared) -> Self {
        let s = Self(Arc::new(Inner {
            file: Mutex::new(PathBuf::from(FILE)),
            entries: Mutex::new(Vec::new()),
            version: AtomicU64::new(1),
            ai,
        }));
        s.reload();
        s
    }

    fn reload(&self) {
        let path = self.0.file.lock().unwrap().clone();
        let list: Vec<Entry> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        *self.0.entries.lock().unwrap() = list;
        self.bump();
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn save(&self, list: &[Entry]) -> Result<(), String> {
        let path = self.0.file.lock().unwrap().clone();
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(list).unwrap_or_default())
            .and_then(|_| std::fs::rename(&tmp, &path))
            .map_err(|e| format!("無法儲存 {}: {e}", path.display()))
    }

    /// 查過的(新的在前)
    pub fn list(&self) -> Vec<Entry> {
        self.0.entries.lock().unwrap().clone()
    }

    /// 查一個古地名。問過的(地名與補充都一樣)直接用存的, 除非 `force`。會花幾秒, 不要在 async 裡直接呼叫
    pub fn lookup(&self, q: &str, hint: &str, force: bool) -> Result<Entry, String> {
        let q = clean(q, MAX_QUERY + 1);
        let hint = clean(hint, MAX_HINT + 1);
        if q.is_empty() {
            return Err("請輸入地名".into());
        }
        if q.chars().count() > MAX_QUERY || hint.chars().count() > MAX_HINT {
            return Err(format!("地名最多 {MAX_QUERY} 字, 補充最多 {MAX_HINT} 字"));
        }
        let same = |e: &Entry| crate::zhfold::fold(&e.q) == crate::zhfold::fold(&q) && crate::zhfold::fold(&e.hint) == crate::zhfold::fold(&hint);
        if !force {
            let mut list = self.0.entries.lock().unwrap();
            if let Some(i) = list.iter().position(same) {
                let e = list.remove(i);
                list.insert(0, e.clone());
                let _ = self.save(&list);
                drop(list);
                self.bump();
                return Ok(e);
            }
        }
        let v = self.0.ai.ask_json(&prompt(&q, &hint))?;
        let mut entry = parse(&q, &hint, &v);
        if let Some(e) = fill_shapes(&mut entry) {
            entry.warn = format!("地圖形狀沒有抓完整({e})");
        }
        let mut list = self.0.entries.lock().unwrap();
        list.retain(|e| !same(e));
        list.insert(0, entry.clone());
        list.truncate(MAX_ENTRIES);
        self.save(&list)?;
        drop(list);
        self.bump();
        Ok(entry)
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut list = self.0.entries.lock().unwrap();
        let n = list.len();
        list.retain(|e| e.id != id);
        if list.len() == n {
            return Err("找不到這筆".into());
        }
        self.save(&list)?;
        drop(list);
        self.bump();
        Ok(())
    }

    pub fn clear(&self) -> Result<usize, String> {
        let mut list = self.0.entries.lock().unwrap();
        let n = list.len();
        list.clear();
        self.save(&list)?;
        drop(list);
        self.bump();
        Ok(n)
    }
}

pub struct Oldplace {
    shared: Shared,
}

impl Oldplace {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for Oldplace {
    fn name(&self) -> &str {
        "oldplace"
    }

    fn description(&self) -> &str {
        "古地名: 查舊時代的地名在今天的哪裡, 標在地圖上(用 AI)"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("list", "列出查過的古地名"), ("clear", "清除全部紀錄")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![("file", "紀錄存放的檔案", FILE.into())]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "file" if !value.trim().is_empty() => {
                *self.shared.0.file.lock().unwrap() = PathBuf::from(value.trim());
                self.shared.reload();
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] => {
                let list = self.shared.list();
                if list.is_empty() {
                    ctx.info("  還沒有查過(到網頁的「古地名」查詢)");
                }
                for e in list {
                    let first = e.spots.first().map(|s| format!("{} {}", s.era, s.modern)).unwrap_or_else(|| "(查不到)".into());
                    ctx.info(format!("  {}  {first}", e.q));
                }
            }
            ["clear"] => match self.shared.clear() {
                Ok(n) => ctx.info(format!("oldplace: 已清除 {n} 筆")),
                Err(e) => ctx.error(e),
            },
            _ => ctx.error("用法: 輸入 'help oldplace' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("古地名", "oldplace", "orange"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("oldplace")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        Some(Card::new().summary(if list.is_empty() { "還沒有查過".to_string() } else { format!("查過 {} 個", list.len()) }))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_and_snaps() {
        let v = json!({
            "summary": "涼州是…",
            "spots": [
                { "name": "涼州", "kind": "region", "era": "東漢", "seat": "隴縣", "modern": "甘肅省張家川", "city": "", "lat": 34.99, "lng": 106.2, "radius_km": 600, "note": "" },
                // 城市名稱找得到又近: 校正
                { "name": "涼州", "era": "唐", "seat": "姑臧", "modern": "甘肅省武威市", "city": "武威", "lat": 37.9, "lng": 102.6, "radius_km": 200, "note": "" },
                // 同名但太遠: 不校正
                { "name": "x", "city": "武威", "lat": 30.0, "lng": 110.0 },
                // 壞座標: 丟掉
                { "name": "y", "lat": "abc", "lng": 1 },
                { "name": "z", "lat": 0, "lng": 0 },
            ],
            "related": ["雍州", "涼州", " "],
        });
        let e = parse("涼州", "", &v);
        assert_eq!(e.spots.len(), 3);
        assert!(!e.spots[0].snapped);
        assert!(e.spots[1].snapped);
        assert!((e.spots[1].lat - 37.927).abs() < 1e-6);
        assert!(!e.spots[2].snapped);
        assert_eq!(e.spots[0].radius_km, 600.0);
        assert_eq!(e.related, vec!["雍州"]);
        assert_eq!(e.spots[0].kind, "region");
        // 區域與河: 行政區清單、AI 描的輪廓(轉成 [經度, 緯度])
        let v = json!({ "spots": [
            { "name": "涼州", "kind": "region", "lat": 37.9, "lng": 102.6, "radius_km": 300,
              "areas": ["武威市, 甘肃省", "金昌市, 甘肃省"], "outline": [[38, 101], [38, 104], [36, 104]] },
            { "name": "渭水", "kind": "river", "lat": 34.4, "lng": 108.0, "radius_km": 50, "river": "渭河",
              "outline": [[35, 104], [34.5, 108]] },
            { "name": "玉門關", "kind": "pass?", "lat": 40.35, "lng": 93.86, "radius_km": 10, "areas": ["x"], "outline": [[1, 2]] },
        ]});
        let e = parse("涼州", "", &v);
        let [r, w, p] = &e.spots[..] else { panic!() };
        assert_eq!((r.kind.as_str(), r.areas.len(), r.radius_km), ("region", 2, 300.0));
        assert_eq!(r.shapes[0].kind, "outline");
        assert_eq!(r.shapes[0].geo["coordinates"][0][0], json!([101.0, 38.0]));
        assert_eq!(r.shapes[0].geo["coordinates"][0][3], json!([101.0, 38.0]));
        assert_eq!((w.kind.as_str(), w.river.as_str(), w.radius_km), ("river", "渭河", 0.0));
        assert_eq!((w.shapes[0].kind.as_str(), w.shapes[0].geo["type"].as_str()), ("course", Some("LineString")));
        assert_eq!((p.kind.as_str(), p.areas.len(), p.shapes.len(), p.radius_km), ("point", 0, 0, 0.0));
        // 不是地名
        let e = parse("你好", "", &json!({ "summary": "不是地名", "spots": [] }));
        assert!(e.spots.is_empty());
        assert_eq!(e.summary, "不是地名");
    }
}
