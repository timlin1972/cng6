//! 筆記的網頁 API(檔案操作在 blocking thread 執行)。
//!
//! - GET  /api/notes?q=          {items}: 所有筆記(最近修改的在前); 有 q 時是搜尋結果(含 snippet)
//! - GET  /api/notes/file?path=  {path, text, modified}
//! - PUT  /api/notes/file        {path, text, base?} → {modified}; base 和檔案的修改時間不同時回 409
//! - POST /api/notes/new         {name?, text?} → {path}
//! - POST /api/notes/rename      {from, to} → {path}
//! - POST /api/notes/delete      {path}(移到 .trash/)
//! - POST /api/notes/pin         {path, pinned}
//! - GET  /api/notes/backlinks?path=  {items}: 連到這個筆記的其他筆記
//! - PUT  /api/notes/image?ext=&note=  圖片內容 → {path}(存到 附件/; 共用筆記存到 共用/附件/)
//! - GET  /notes/image?path=     筆記裡的圖片
//! - GET  /api/notes/shared?path=&hash=  共用資料夾裡的檔案(cluster 同步時其他機器來拿; hash 要一樣)

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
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
    run(move || s.read(&q.path).map(|(text, modified)| json!({ "path": q.path, "text": text, "modified": modified })))
        .await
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

#[derive(Deserialize)]
pub struct PinReq {
    path: String,
    pinned: bool,
}

pub async fn pin(State(s): State<Shared>, Json(r): Json<PinReq>) -> Response {
    run(move || s.set_pin(&r.path, r.pinned).map(|()| json!({ "ok": true }))).await
}

pub async fn backlinks(State(s): State<Shared>, Query(q): Query<PathQ>) -> Response {
    run(move || Ok(json!({ "items": s.backlinks(&q.path) }))).await
}

#[derive(Deserialize)]
pub struct ImageQ {
    ext: String,
    #[serde(default)]
    note: String,
}

pub async fn save_image(State(s): State<Shared>, Query(q): Query<ImageQ>, body: Bytes) -> Response {
    run(move || s.save_image(&q.note, &q.ext, &body).map(|p| json!({ "path": p }))).await
}

#[derive(Deserialize)]
pub struct SharedQ {
    path: String,
    #[serde(default)]
    hash: String,
}

pub async fn shared_file(State(s): State<Shared>, Query(q): Query<SharedQ>) -> Response {
    let dir = s.shared_dir();
    match tokio::task::spawn_blocking(move || dir.read_if(&q.path, &q.hash)).await {
        Ok(Some(data)) => ([(header::CONTENT_TYPE, "application/octet-stream")], data).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

pub async fn image(State(s): State<Shared>, Query(q): Query<PathQ>, req: Request) -> Response {
    let Ok(Some(p)) = tokio::task::spawn_blocking(move || s.image_path(&q.path)).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    use tower::ServiceExt;
    match tower_http::services::ServeFile::new(p).oneshot(req).await {
        Ok(res) => {
            let mut res = res.map(axum::body::Body::new).into_response();
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
            res
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
