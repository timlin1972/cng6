//! 桌面的共用設定: 存在這台機器上, 不同的瀏覽器連過來看到的都一樣
//!
//! - `GET /api/desktop/dock` → Dock 的設定 `{ groups, order, hidden, version }`
//! - `PUT /api/desktop/dock` → body `{ groups, order, hidden }`, 整份換掉, 回傳新的 version
//!
//! - groups: 群組, 內容(名稱、App、圖示……)由網頁決定, 這裡只檢查是物件、不要太多
//! - order: Dock 上拖曳排的順序(App id 或 `group:<id>`); hidden: 不放在 Dock 的 App
//!
//! version 是存檔的時間(毫秒), 網頁拿來判斷別的瀏覽器有沒有改過

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const FILE: &str = crate::data_path!("dock.json");
/// 上限, 避免存進奇怪的大東西
const MAX_GROUPS: usize = 100;
const MAX_IDS: usize = 1000;
pub const MAX_BODY: usize = 256 * 1024;

static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Default)]
pub struct Dock {
    #[serde(default)]
    groups: Vec<Value>,
    #[serde(default)]
    order: Vec<String>,
    #[serde(default)]
    hidden: Vec<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    #[serde(flatten)]
    dock: Dock,
    #[serde(default)]
    version: u64,
}

fn load(path: &Path) -> Stored {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

pub async fn get_dock() -> Response {
    let _g = LOCK.lock().unwrap();
    Json(load(Path::new(FILE))).into_response()
}

pub async fn put_dock(Json(d): Json<Dock>) -> Response {
    match save(Path::new(FILE), d) {
        Ok(version) => Json(json!({ "version": version })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

fn save(path: &Path, dock: Dock) -> Result<u64, String> {
    if dock.groups.len() > MAX_GROUPS {
        return Err(format!("群組最多 {MAX_GROUPS} 個"));
    }
    if dock.groups.iter().any(|g| !g.is_object()) {
        return Err("群組格式不對".into());
    }
    if dock.order.len() > MAX_IDS || dock.hidden.len() > MAX_IDS {
        return Err("Dock 的設定太多".into());
    }
    let _g = LOCK.lock().unwrap();
    // 同一毫秒存兩次也要不同的 version
    let version = now_ms().max(load(path).version + 1);
    crate::util::save_json(path, &Stored { dock, version })?;
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_and_load_dock() {
        let dir = std::env::temp_dir().join(format!("cng6-dockgroups-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("g.json");
        assert!(load(&path).dock.groups.is_empty());
        let groups = vec![json!({"id": "a", "name": "工作", "apps": ["mail"]})];
        let d = Dock { groups, order: vec!["group:a".into(), "mail".into()], hidden: vec!["cli".into()] };
        let v1 = save(&path, d).unwrap();
        let s = load(&path);
        assert_eq!(s.version, v1);
        assert_eq!(s.dock.groups[0]["name"], "工作");
        assert_eq!(s.dock.order, ["group:a", "mail"]);
        assert_eq!(s.dock.hidden, ["cli"]);
        let v2 = save(&path, Dock::default()).unwrap();
        assert!(v2 > v1);
        let bad = |groups| Dock { groups, ..Dock::default() };
        assert!(save(&path, bad(vec![json!(1)])).is_err());
        assert!(save(&path, bad(vec![json!({}); MAX_GROUPS + 1])).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
