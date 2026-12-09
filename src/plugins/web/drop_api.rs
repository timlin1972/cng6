//! 互傳的網頁 API。
//!
//! - GET    /api/drop?v=           {version, items}; v 和目前的版本一樣時只回 {version}(網頁每幾秒問一次)
//! - POST   /api/drop/text         {text, from, dev, endpoint?} → 項目
//! - PUT    /api/drop/file?name=&from=&dev=&endpoint=   檔案內容(串流寫入, 不限大小) → 項目
//! - GET    /drop/file/{id}?dl=1   檔案(圖片、影片、音訊、PDF 可以直接顯示, 其他一律下載)
//! - DELETE /api/drop/{id}
//! - POST   /api/drop/clear
//!
//! 新增時推播通知其他裝置(endpoint 是送出那台自己的推播訂閱, 不通知它)

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use super::files_api::disposition;
use super::push;
use crate::plugins::drop::{Item, Shared};

#[derive(Clone)]
pub struct DropState {
    pub drop: Shared,
    pub push: push::Shared,
}

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

fn notify(st: &DropState, item: &Item, endpoint: &str) {
    let (title, body) = Shared::notice(item);
    st.push.notify_except(
        push::Message { title, body, tag: "drop".into(), mail: None, app: Some("drop".into()) },
        endpoint,
    );
}

#[derive(Deserialize)]
pub struct ListQ {
    #[serde(default)]
    v: Option<u64>,
}

pub async fn list(State(st): State<DropState>, Query(q): Query<ListQ>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        let items = st.drop.list();
        let version = st.drop.version();
        if q.v == Some(version) { json!({ "version": version }) } else { json!({ "version": version, "items": items }) }
    })
    .await;
    match r {
        Ok(v) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct TextReq {
    text: String,
    #[serde(default)]
    from: String,
    #[serde(default)]
    dev: String,
    #[serde(default)]
    endpoint: String,
}

pub async fn text(State(st): State<DropState>, Json(r): Json<TextReq>) -> Response {
    let st2 = st.clone();
    match tokio::task::spawn_blocking(move || st2.drop.add_text(&r.text, &r.from, &r.dev).map(|i| (i, r.endpoint)))
        .await
    {
        Ok(Ok((item, endpoint))) => {
            notify(&st, &item, &endpoint);
            Json(item).into_response()
        }
        Ok(Err(e)) => err(StatusCode::BAD_REQUEST, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct FileQ {
    name: String,
    #[serde(default)]
    from: String,
    #[serde(default)]
    dev: String,
    #[serde(default)]
    endpoint: String,
}

pub async fn file_upload(
    State(st): State<DropState>,
    Query(q): Query<FileQ>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let (id, tmp, dst) = match st.drop.new_file() {
        Ok(x) => x,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    let mut file = match tokio::fs::File::create(&tmp).await {
        Ok(f) => f,
        Err(e) => return err(StatusCode::INTERNAL_SERVER_ERROR, format!("無法寫入: {e}")),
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
            return err(StatusCode::BAD_REQUEST, e);
        }
    }
    if let Err(e) = file.flush().await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    drop(file);
    if let Err(e) = tokio::fs::rename(&tmp, &dst).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    }
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    match st.drop.add_file(&id, &q.name, total, &mime, &q.from, &q.dev) {
        Ok(item) => {
            notify(&st, &item, &q.endpoint);
            Json(item).into_response()
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&dst).await;
            err(StatusCode::INTERNAL_SERVER_ERROR, e)
        }
    }
}

/// 可以直接在網頁顯示的類型(其他一律下載, 避免使用者的 HTML/SVG 在這個網站執行)
fn inline_ok(mime: &str) -> bool {
    matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "image/bmp"
            | "video/mp4"
            | "video/webm"
            | "video/quicktime"
            | "application/pdf"
    ) || mime.starts_with("audio/")
}

#[derive(Deserialize)]
pub struct DlQ {
    #[serde(default)]
    dl: Option<String>,
}

pub async fn file(State(st): State<DropState>, Path(id): Path<String>, Query(q): Query<DlQ>, req: Request) -> Response {
    let (Some(item), Some(path)) = (st.drop.get(&id), st.drop.file_path(&id)) else {
        return err(StatusCode::NOT_FOUND, "找不到(可能已經過期刪除)");
    };
    if item.kind != "file" {
        return err(StatusCode::NOT_FOUND, "不是檔案");
    }
    let inline = q.dl.is_none() && inline_ok(&item.mime);
    let mime = if inline { item.mime.clone() } else { "application/octet-stream".into() };
    let Ok(m) = mime.parse() else { return StatusCode::INTERNAL_SERVER_ERROR.into_response() };
    let mut res = match ServeFile::new_with_mime(path, &m).oneshot(req).await {
        Ok(r) => r.map(Body::new).into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    h.insert(header::CONTENT_DISPOSITION, disposition(if inline { "inline" } else { "attachment" }, &item.name));
    if item.mime != "application/pdf" {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    }
    res
}

pub async fn remove(State(st): State<DropState>, Path(id): Path<String>) -> Response {
    match tokio::task::spawn_blocking(move || st.drop.remove(&id)).await {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => err(StatusCode::NOT_FOUND, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn clear(State(st): State<DropState>) -> Response {
    match tokio::task::spawn_blocking(move || st.drop.clear()).await {
        Ok(Ok(n)) => Json(json!({ "cleared": n })).into_response(),
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
