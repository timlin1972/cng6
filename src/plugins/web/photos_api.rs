//! 相簿的網頁 API。
//!
//! - GET /api/photos                          {dir, items: [{path, taken, exif, size, mtime}]}(新的在前)
//! - GET /photos/thumb?path=&size=s|l&v=      縮圖(s: 列表用, l: 檢視用); 網址帶修改時間, 可以長時間快取
//! - GET /photos/file?path=                   原始檔案(下載)
//! - POST /api/photos/delete {paths}          丟到資源回收桶 → {deleted, error?}
//! - GET /api/photos/video?path=              準備網頁播放用的影片 → {state: ready|working|queued|error, percent?, error?}
//! - GET /photos/video?path=&v=               播放(準備好之後; 支援 Range)

use std::sync::OnceLock;

use axum::Json;
use axum::body::Body;
use axum::extract::{Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use tokio::sync::Semaphore;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::plugins::photos::{self, Shared, Size, WebVideo};

pub async fn list(State(s): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || serde_json::json!({ "dir": s.dir().display().to_string(), "items": s.list() })).await {
        Ok(v) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct ThumbQ {
    path: String,
    #[serde(default)]
    size: String,
}

/// 同時最多幾個 ffmpeg(Pi 上太多會卡)
fn workers() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(2))
}

async fn serve(path: std::path::PathBuf, req: Request, cache: bool) -> Response {
    match ServeFile::new(path).oneshot(req).await {
        Ok(res) => {
            let mut res = res.map(Body::new).into_response();
            if cache && res.status().is_success() {
                res.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
            }
            res
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn thumb(State(s): State<Shared>, Query(q): Query<ThumbQ>, req: Request) -> Response {
    let size = if q.size == "l" { Size::Large } else { Size::Small };
    // 已經有縮圖: 直接送, 不必排隊
    if let Ok(p) = s.thumb_path(&q.path, size)
        && p.is_file()
    {
        return serve(p, req, true).await;
    }
    let Ok(_permit) = workers().acquire().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match tokio::task::spawn_blocking(move || s.thumb(&q.path, size)).await {
        Ok(Ok(p)) => serve(p, req, true).await,
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct FileQ {
    path: String,
}

pub async fn file(State(s): State<Shared>, Query(q): Query<FileQ>, req: Request) -> Response {
    let Some(rel) = photos::check(&q.path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    serve(s.dir().join(rel), req, false).await
}

#[derive(Deserialize)]
pub struct DeleteReq {
    paths: Vec<String>,
}

pub async fn delete(State(s): State<Shared>, Json(r): Json<DeleteReq>) -> Response {
    match tokio::task::spawn_blocking(move || s.delete(&r.paths)).await {
        Ok((n, err)) => {
            let code = if n == 0 && err.is_some() { StatusCode::BAD_REQUEST } else { StatusCode::OK };
            (code, Json(serde_json::json!({ "deleted": n, "error": err }))).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn video_state(State(s): State<Shared>, Query(q): Query<FileQ>) -> Response {
    let r = tokio::task::spawn_blocking(move || match s.web_video(&q.path) {
        WebVideo::Ready(_) => serde_json::json!({ "state": "ready" }),
        WebVideo::Working(p) => serde_json::json!({ "state": "working", "percent": (p * 100.0).round() }),
        WebVideo::Queued => serde_json::json!({ "state": "queued" }),
        WebVideo::Failed(e) => serde_json::json!({ "state": "error", "error": e }),
    })
    .await;
    match r {
        Ok(v) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn video(State(s): State<Shared>, Query(q): Query<FileQ>, req: Request) -> Response {
    let r = tokio::task::spawn_blocking(move || s.web_video(&q.path)).await;
    match r {
        Ok(WebVideo::Ready(p)) => serve(p, req, true).await,
        Ok(_) => (StatusCode::NOT_FOUND, "影片還沒準備好").into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
