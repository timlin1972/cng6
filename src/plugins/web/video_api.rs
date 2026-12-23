//! 影片相關的網頁 API
//!
//! - `GET /api/video`              → 影片、播放清單、下載進度、看到哪裡
//! - `POST /api/video/progress`    → {file, pos, duration} 記下看到哪裡 → 記下的內容
//! - `GET /video/file/{name}`      → 影片檔(支援 Range, 可以拖曳進度)
//! - `GET /video/thumb/{name}`     → 縮圖
//! - `GET /video/sub/{name}`       → 字幕(srt 會轉成 WebVTT)
//!
//! 下載、刪除與播放清單的修改透過 `/api/cli` 執行 `video ...` 指令, 和 CLI 走同一條路。

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::plugins::media::{self, JobView, is_safe_path};
use crate::plugins::video::library::{self, Video};
use crate::plugins::video::{Progress, Shared};

#[derive(Serialize)]
struct Playlist {
    name: String,
    files: Vec<String>,
}

#[derive(Serialize)]
struct Info {
    version: u64,
    dir: String,
    videos: Vec<Video>,
    playlists: Vec<Playlist>,
    downloads: Vec<JobView>,
    progress: std::collections::HashMap<String, Progress>,
}

pub async fn info(State(shared): State<Shared>) -> Response {
    // 掃描資料夾、ffprobe 都會讀檔, 放到 blocking thread
    let res = tokio::task::spawn_blocking(move || {
        let dir = shared.dir();
        Info {
            version: shared.version(),
            dir: dir.display().to_string(),
            videos: shared.videos(),
            playlists: media::playlists(&dir).into_iter().map(|(name, files)| Playlist { name, files }).collect(),
            downloads: shared.jobs(),
            progress: shared.progress(),
        }
    })
    .await;
    match res {
        Ok(info) => ([(header::CACHE_CONTROL, "no-store")], Json(info)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct ProgressReq {
    file: String,
    pos: f64,
    #[serde(default)]
    duration: f64,
}

pub async fn progress(State(shared): State<Shared>, Json(r): Json<ProgressReq>) -> Response {
    if !r.pos.is_finite() || !r.duration.is_finite() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match tokio::task::spawn_blocking(move || shared.set_progress(&r.file, r.pos, r.duration)).await {
        Ok(Ok(p)) => Json(p).into_response(),
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// 用 tower-http 送出檔案(處理 Range、Last-Modified、Content-Type)
async fn serve(path: std::path::PathBuf, req: Request, content_type: Option<&'static str>) -> Response {
    let svc = match content_type {
        Some(ct) => ServeFile::new_with_mime(path, &ct.parse().unwrap()),
        None => ServeFile::new(path),
    };
    match svc.oneshot(req).await {
        Ok(res) => res.map(Body::new).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn file(State(shared): State<Shared>, Path(name): Path<String>, req: Request) -> Response {
    if !is_safe_path(&name) || !library::is_video(&name) {
        return StatusCode::NOT_FOUND.into_response();
    }
    serve(shared.dir().join(&name), req, library::mime(&name)).await
}

pub async fn thumb(State(shared): State<Shared>, Path(name): Path<String>, req: Request) -> Response {
    let img = media::ext_of(&name).is_some_and(|e| media::COVER_EXT.contains(&e.as_str()));
    if !is_safe_path(&name) || !img {
        return StatusCode::NOT_FOUND.into_response();
    }
    serve(shared.dir().join(&name), req, None).await
}

pub async fn sub(State(shared): State<Shared>, Path(name): Path<String>) -> Response {
    let ext = media::ext_of(&name);
    if !is_safe_path(&name) || !matches!(ext.as_deref(), Some("vtt" | "srt")) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = shared.dir().join(&name);
    let Ok(text) = tokio::fs::read(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let text = String::from_utf8_lossy(&text);
    let body = if ext.as_deref() == Some("srt") { library::srt_to_vtt(&text) } else { text.into_owned() };
    ([(header::CONTENT_TYPE, "text/vtt; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], body).into_response()
}
