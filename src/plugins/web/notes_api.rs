//! 筆記的網頁 API(檔案操作在 blocking thread 執行)。
//!
//! - GET  /api/notes?q=          {items}: 所有筆記(最近修改的在前); 有 q 時是搜尋結果(含 snippet)
//! - GET  /api/notes/file?path=  {path, text, modified}
//! - PUT  /api/notes/file        {path, text, base?} → {modified}; base 和檔案的修改時間不同時回 409
//! - POST /api/notes/new         {name?, text?} → {path}
//! - POST /api/notes/rename      {from, to} → {path}
//! - POST /api/notes/delete      {path}(移到 .trash/)

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::plugins::notes::Shared;

fn reply(r: Result<Result<Value, String>, tokio::task::JoinError>) -> Response {
    match r {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) if e.starts_with("CONFLICT: ") => {
            (StatusCode::CONFLICT, Json(json!({ "error": e.trim_start_matches("CONFLICT: ") }))).into_response()
        }
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn run(f: impl FnOnce() -> Result<Value, String> + Send + 'static) -> Response {
    reply(tokio::task::spawn_blocking(f).await)
}

#[derive(Deserialize)]
pub struct ListQ {
    #[serde(default)]
    q: String,
}

pub async fn list(State(s): State<Shared>, Query(q): Query<ListQ>) -> Response {
    run(move || {
        Ok(if q.q.trim().is_empty() {
            json!({ "dir": s.dir().display().to_string(), "items": s.list() })
        } else {
            json!({ "dir": s.dir().display().to_string(), "items": s.search(&q.q, 200) })
        })
    })
    .await
}

#[derive(Deserialize)]
pub struct PathQ {
    path: String,
}

pub async fn read(State(s): State<Shared>, Query(q): Query<PathQ>) -> Response {
    run(move || s.read(&q.path).map(|(text, modified)| json!({ "path": q.path, "text": text, "modified": modified }))).await
}

#[derive(Deserialize)]
pub struct WriteReq {
    path: String,
    text: String,
    #[serde(default)]
    base: Option<i64>,
}

pub async fn write(State(s): State<Shared>, Json(r): Json<WriteReq>) -> Response {
    run(move || s.write(&r.path, &r.text, r.base).map(|m| json!({ "modified": m }))).await
}

#[derive(Deserialize)]
pub struct NewReq {
    #[serde(default)]
    name: String,
    #[serde(default)]
    text: String,
}

pub async fn create(State(s): State<Shared>, Json(r): Json<NewReq>) -> Response {
    run(move || s.create(&r.name, &r.text).map(|p| json!({ "path": p }))).await
}

#[derive(Deserialize)]
pub struct RenameReq {
    from: String,
    to: String,
}

pub async fn rename(State(s): State<Shared>, Json(r): Json<RenameReq>) -> Response {
    run(move || s.rename(&r.from, &r.to).map(|p| json!({ "path": p }))).await
}

pub async fn delete(State(s): State<Shared>, Json(r): Json<PathQ>) -> Response {
    run(move || s.delete(&r.path).map(|()| json!({ "ok": true }))).await
}
