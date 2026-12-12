//! 相簿的網頁 API。
//!
//! - GET /api/photos                          {dir, items: [{path, taken, exif, size, mtime}]}(新的在前)
//! - GET /photos/thumb?path=&size=s|l&v=      縮圖(s: 列表用, l: 檢視用); 網址帶修改時間, 可以長時間快取
//! - GET /photos/file?path=                   原始檔案(下載)
//! - POST /api/photos/delete {paths}          丟到資源回收桶 → {deleted, error?}
//! - GET /api/photos/video?path=              準備網頁播放用的影片 → {state: ready|working|queued|error, percent?, error?}
//! - GET /photos/video?path=&v=               播放(準備好之後; 支援 Range)
//! - PUT /api/photos/upload?name=&mtime=      上傳(串流寫入, 不限大小; mtime 毫秒) → {path, dup?};
//!   放到 上傳/YYYY-MM/, 已經有同名同大小的就不存, 回傳 dup
//! - GET /api/photos/albums                   自己建的相簿 → {albums: [{id, name, paths, created}]}
//! - POST /api/photos/albums {op, id?, name?, paths?}  op: create | add | remove | rename | delete
//! - GET /api/photos/dups                     看起來重複的照片 → {job, missing, groups: [{items: [{path, dim?, sha?}]}]}
//!   (還沒算過的照片在背景算, 先回傳算好的部分)
//! - POST /api/photos/dups {paths}            這幾張「不是重複」, 之後不再列出
//! - GET /photos/leaflet/{file}               地圖用的 Leaflet

use std::sync::OnceLock;

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::Semaphore;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use crate::plugins::photos::{self, Shared, Size, WebVideo};

pub async fn list(State(s): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(
        move || serde_json::json!({ "dir": s.dir().display().to_string(), "items": s.list() }),
    )
    .await
    {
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

// ---------------------------------------------------------------- 重複的照片

pub async fn dups(State(s): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || s.dups()).await {
        Ok(v) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn dups_ignore(State(s): State<Shared>, Json(r): Json<DeleteReq>) -> Response {
    match tokio::task::spawn_blocking(move || s.dups_ignore(&r.paths)).await {
        Ok(Ok(())) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": e }))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ---------------------------------------------------------------- 上傳

#[derive(Deserialize)]
pub struct UploadQ {
    name: String,
    /// 原檔的修改時間(毫秒), 沒有 EXIF 時用它排序
    #[serde(default)]
    mtime: Option<i64>,
}

fn bad(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, msg.into()).into_response()
}

pub async fn upload(State(s): State<Shared>, Query(q): Query<UploadQ>, body: Body) -> Response {
    let today = chrono::Local::now().date_naive();
    let s2 = s.clone();
    let name = q.name.clone();
    let (dir, final_name) = match tokio::task::spawn_blocking(move || s2.upload_target(&name, today)).await {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return bad(StatusCode::BAD_REQUEST, e),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let tmp = dir.join(format!(".{final_name}.uploading"));
    let mut file = match tokio::fs::File::create(&tmp).await {
        Ok(f) => f,
        Err(e) => return bad(StatusCode::INTERNAL_SERVER_ERROR, format!("無法寫入: {e}")),
    };
    let mut stream = body.into_data_stream();
    let mut total = 0u64;
    while let Some(chunk) = stream.next().await {
        let r = match chunk {
            Ok(b) => {
                total += b.len() as u64;
                file.write_all(&b).await.map_err(|e| format!("無法寫入: {e}"))
            }
            Err(e) => Err(format!("上傳中斷: {e}")),
        };
        if let Err(e) = r {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp).await;
            return bad(StatusCode::BAD_REQUEST, e);
        }
    }
    if let Err(e) = file.flush().await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let file = file.into_std().await;
    if total == 0 {
        let _ = tokio::fs::remove_file(&tmp).await;
        return bad(StatusCode::BAD_REQUEST, "檔案是空的");
    }
    let name = q.name.trim().to_string();
    let r = tokio::task::spawn_blocking(move || -> Result<serde_json::Value, String> {
        // 已經有一樣的(同名同大小): 不重複存
        if let Some(p) = s.find_same(&name, total) {
            drop(file);
            let _ = std::fs::remove_file(&tmp);
            return Ok(serde_json::json!({ "path": p, "dup": true }));
        }
        if let Some(ms) = q.mtime.filter(|&m| m > 0) {
            let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms as u64));
        }
        drop(file);
        let dest = dir.join(&final_name);
        std::fs::rename(&tmp, &dest).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        let rel = dest.strip_prefix(s.dir()).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or(final_name);
        Ok(serde_json::json!({ "path": rel }))
    })
    .await;
    match r {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => bad(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ---------------------------------------------------------------- 相簿

pub async fn albums(State(s): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || s.albums()).await {
        Ok(a) => ([(header::CACHE_CONTROL, "no-store")], Json(serde_json::json!({ "albums": a }))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct AlbumOp {
    op: String,
    #[serde(default)]
    id: u64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    paths: Vec<String>,
}

pub async fn album_op(State(s): State<Shared>, Json(r): Json<AlbumOp>) -> Response {
    let now = chrono::Local::now().timestamp();
    let res = tokio::task::spawn_blocking(move || {
        s.edit_albums(|a| match r.op.as_str() {
            "create" => a.create(&r.name, &r.paths, now).map(|al| serde_json::json!({ "album": al })),
            "add" => a.add(r.id, &r.paths).map(|n| serde_json::json!({ "count": n })),
            "remove" => a.remove(r.id, &r.paths).map(|n| serde_json::json!({ "count": n })),
            "rename" => a.rename(r.id, &r.name).map(|()| serde_json::json!({})),
            "delete" => a.delete(r.id).map(|()| serde_json::json!({})),
            op => Err(format!("不支援的動作 '{op}'")),
        })
    })
    .await;
    match res {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => bad(StatusCode::BAD_REQUEST, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ---------------------------------------------------------------- 地圖

pub async fn leaflet(Path(name): Path<String>) -> Response {
    let (ctype, body): (&str, &[u8]) = match name.as_str() {
        "leaflet.js" => ("text/javascript; charset=utf-8", include_bytes!("assets/leaflet/leaflet.js")),
        "leaflet.css" => ("text/css; charset=utf-8", include_bytes!("assets/leaflet/leaflet.css")),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, "public, max-age=604800")], body).into_response()
}
