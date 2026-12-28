//! 待辦清單的網頁 API。
//!
//! - GET    /api/todo           {items(排序好的), tags(依順序), colors}
//! - POST   /api/todo           {title, priority, due?, notes?, repeat?, tags?} → item
//! - PUT    /api/todo/{id}      {title?, priority?, done?, due?, notes?, repeat?, tags?} → item
//!   (repeat: 重複規則, 空字串是不重複; 重複的待辦 done: true 時是移到下一次;
//!   tags: 標籤的 id 或名稱, 沒有的名稱會新增標籤; 沒給 tags 的新增是「個人」)
//! - DELETE /api/todo/{id}
//! - POST   /api/todo/clear     {tag?} 清掉已完成的(有 tag 時只清有這個標籤的)
//! - POST   /api/todo/tags      {name, color?} → tag
//! - PUT    /api/todo/tags/{id}   {name?, color?, pos?} → tag
//! - DELETE /api/todo/tags/{id}   刪除標籤(待辦不會刪, 只是拿掉這個標籤) → {untagged}

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::plugins::todo::{COLORS, Patch, Shared, TagPatch};

fn err(code: StatusCode, msg: String) -> Response {
    (code, Json(serde_json::json!({ "error": msg }))).into_response()
}

pub async fn list(State(t): State<Shared>) -> Response {
    Json(serde_json::json!({ "items": t.list(), "tags": t.tags(), "colors": COLORS })).into_response()
}

#[derive(Deserialize)]
pub struct NewItem {
    title: String,
    #[serde(default = "mid")]
    priority: u8,
    #[serde(default)]
    due: Option<String>,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    repeat: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
}

fn mid() -> u8 {
    2
}

pub async fn add(State(t): State<Shared>, Json(n): Json<NewItem>) -> Response {
    let repeat = n.repeat.as_deref().filter(|r| !r.is_empty());
    let res = match &n.tags {
        Some(tags) => t.add_tagged(tags, &n.title, n.priority, n.due, &n.notes, repeat),
        None => t.add_repeat(&n.title, n.priority, n.due, &n.notes, repeat),
    };
    match res {
        Ok(i) => Json(i).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn update(State(t): State<Shared>, Path(id): Path<String>, Json(p): Json<Patch>) -> Response {
    match t.update(&id, p) {
        Ok(i) => Json(i).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn remove(State(t): State<Shared>, Path(id): Path<String>) -> Response {
    match t.remove(&id) {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

#[derive(Deserialize, Default)]
pub struct ClearReq {
    #[serde(default)]
    tag: Option<String>,
}

pub async fn clear(State(t): State<Shared>, body: Option<Json<ClearReq>>) -> Response {
    let tag = body.map(|b| b.0).unwrap_or_default().tag.filter(|l| !l.is_empty());
    match t.clear_done_in(tag.as_deref()) {
        Ok(n) => Json(serde_json::json!({ "cleared": n })).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct NewTag {
    name: String,
    #[serde(default)]
    color: String,
}

pub async fn add_tag(State(t): State<Shared>, Json(n): Json<NewTag>) -> Response {
    match t.add_tag(&n.name, &n.color) {
        Ok(l) => Json(l).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn update_tag(State(t): State<Shared>, Path(id): Path<String>, Json(p): Json<TagPatch>) -> Response {
    match t.update_tag(&id, p) {
        Ok(l) => Json(l).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn remove_tag(State(t): State<Shared>, Path(id): Path<String>) -> Response {
    match t.remove_tag(&id) {
        Ok(n) => Json(serde_json::json!({ "untagged": n })).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}
