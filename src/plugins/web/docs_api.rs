//! 文件歸檔 API
//!
//! - GET    /api/docs?q=               {docs, version, busy, categories, tags, ocr, ai, ai_auto, batch, unorganized}; q: 全文搜尋
//! - PUT    /api/docs/upload?name=&source=   上傳一個檔案(body 是檔案內容)
//! - GET    /api/docs/{id}             完整資料(含讀出來的文字)
//! - PATCH  /api/docs/{id}             {title, date, correspondent, category, tags, summary, note}
//! - DELETE /api/docs/{id}
//! - POST   /api/docs/{id}/ai          AI 整理(等結果)
//! - POST   /api/docs/{id}/reprocess   重新讀文字
//! - POST   /api/docs/ai-all           AI 整理全部(還沒整理過的, 在背景; 進度在 GET /api/docs 的 batch)
//! - POST   /api/docs/ai-all/stop      停止
//! - POST   /api/docs/mail-import      {query, accounts} 從郵件匯入附件(在背景; 進度在 GET /api/docs 的 mail_import)
//! - POST   /api/docs/mail-import/stop
//! - GET    /docs/file/{id}?dl=1       原檔
//! - GET    /docs/page/{id}/{page}?w=  頁面圖片(JPEG)

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

use super::files_api::disposition;
use crate::plugins::docs::{Edit, Shared, extract};

/// 一個檔案最大多少(掃描的 PDF 可能很大)
pub const MAX_UPLOAD: u64 = 200 * 1024 * 1024;

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

async fn blocking<T: serde::Serialize + Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Json(v).into_response(),
        Ok(Err(e)) => err(StatusCode::BAD_REQUEST, e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct ListQ {
    #[serde(default)]
    q: String,
}

pub async fn list(State(s): State<Shared>, Query(q): Query<ListQ>) -> Response {
    blocking(move || {
        s.scan_if_stale();
        let (cats, tags) = s.facets();
        Ok(json!({
            "docs": s.list(&q.q),
            "version": s.version(),
            "busy": s.busy(),
            "categories": cats,
            "tags": tags,
            "ocr": extract::ocr_langs().is_some(),
            "ocr_hint": crate::plugins::docs::OCR_HINT,
            "ai": s.ai_ready(),
            "ai_auto": s.ai_auto(),
            "batch": s.batch(),
            "mail_import": s.mail_import(),
            "unorganized": s.unorganized_count(),
        }))
    })
    .await
}

#[derive(Deserialize)]
pub struct UploadQ {
    name: String,
    #[serde(default)]
    source: String,
    /// 從哪裡來(例如郵件的 `mail:<帳號>:<信件 id>:<檔名>`), 用來打開原本的信
    #[serde(default)]
    origin: String,
}

pub async fn upload(State(s): State<Shared>, Query(q): Query<UploadQ>, body: Body) -> Response {
    if extract::kind_of(&q.name).is_none() {
        return err(StatusCode::BAD_REQUEST, "不支援的檔案(可以放 PDF、圖片、Office 文件、文字檔)");
    }
    let tmp_dir = s.dir();
    if let Err(e) = tokio::fs::create_dir_all(&tmp_dir).await {
        return err(StatusCode::INTERNAL_SERVER_ERROR, format!("無法建立資料夾: {e}"));
    }
    // 暫存檔放在同一個資料夾(搬過去不用複製); `.` 開頭, 掃描時會跳過
    let tmp = tmp_dir.join(format!(".upload-{}", crate::util::random_hex(6)));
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
                if total > MAX_UPLOAD {
                    Err(format!("檔案太大(最多 {} MB)", MAX_UPLOAD >> 20))
                } else {
                    file.write_all(&b).await.map_err(|e| format!("無法寫入: {e}"))
                }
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
    let source = if q.source.is_empty() { "上傳".to_string() } else { q.source };
    blocking(move || {
        let r = s.add(&tmp, &q.name, &source, true);
        let _ = std::fs::remove_file(&tmp);
        match r {
            Ok(d) if q.origin.starts_with("mail:") => s.set_origin(&d.id, &q.origin),
            r => r,
        }
    })
    .await
}

/// 從郵件來的文件: 原本那封信在哪個帳號、信件 id(郵件 App 用來打開)
pub async fn mail_of(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    // 信件 id(Gmail 的 X-GM-MSGID)超過 JavaScript 數字的精確範圍, 用字串
    blocking(move || {
        s.mail_of(&id).map(|(account, id)| serde_json::json!({ "account": account, "id": id.to_string() }))
    })
    .await
}

pub async fn get_doc(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    match s.get(&id) {
        Some(d) => Json(d).into_response(),
        None => err(StatusCode::NOT_FOUND, "沒有這份文件"),
    }
}

pub async fn patch(State(s): State<Shared>, Path(id): Path<String>, Json(e): Json<Edit>) -> Response {
    blocking(move || s.update(&id, e)).await
}

pub async fn remove(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || s.delete(&id).map(|_| json!({ "ok": true }))).await
}

pub async fn organize(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || s.organize(&id)).await
}

pub async fn organize_all(State(s): State<Shared>) -> Response {
    blocking(move || s.start_batch()).await
}

pub async fn organize_stop(State(s): State<Shared>) -> Response {
    s.stop_batch();
    Json(s.batch()).into_response()
}

#[derive(Deserialize)]
pub struct MailImportReq {
    query: String,
    #[serde(default)]
    accounts: Vec<String>,
}

pub async fn mail_import(State(s): State<Shared>, Json(r): Json<MailImportReq>) -> Response {
    blocking(move || s.start_mail_import(&r.accounts, r.query.trim())).await
}

pub async fn mail_import_stop(State(s): State<Shared>) -> Response {
    s.stop_mail_import();
    Json(s.mail_import()).into_response()
}

pub async fn reprocess(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || s.reprocess(&id).map(|()| json!({ "ok": true }))).await
}

#[derive(Deserialize)]
pub struct DlQ {
    dl: Option<String>,
}

/// 可以直接在瀏覽器裡顯示的種類
fn mime_of(file: &str) -> Option<&'static str> {
    let ext = file.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => "application/pdf",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        _ => return None,
    })
}

pub async fn file(State(s): State<Shared>, Path(id): Path<String>, Query(q): Query<DlQ>, req: Request) -> Response {
    let Some(d) = s.get(&id) else {
        return err(StatusCode::NOT_FOUND, "沒有這份文件");
    };
    let path = s.path(&d);
    let name = d.file.rsplit('/').next().unwrap_or(&d.file).to_string();
    let inline = q.dl.is_none() && mime_of(&name).is_some();
    let mime = if inline { mime_of(&name).unwrap_or_default() } else { "application/octet-stream" };
    let Ok(m) = mime.parse() else { return StatusCode::INTERNAL_SERVER_ERROR.into_response() };
    let mut res = match ServeFile::new_with_mime(path, &m).oneshot(req).await {
        Ok(r) => r.map(Body::new).into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    h.insert(header::CONTENT_DISPOSITION, disposition(if inline { "inline" } else { "attachment" }, &name));
    if mime != "application/pdf" {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    }
    res
}

#[derive(Deserialize)]
pub struct PageQ {
    w: Option<u32>,
}

pub async fn page(State(s): State<Shared>, Path((id, n)): Path<(String, u32)>, Query(q): Query<PageQ>) -> Response {
    let r = tokio::task::spawn_blocking(move || {
        s.page(&id, n, q.w.unwrap_or(800)).and_then(|p| std::fs::read(p).map_err(|e| e.to_string()))
    })
    .await;
    match r {
        Ok(Ok(b)) => ([(header::CONTENT_TYPE, "image/jpeg"), (header::CACHE_CONTROL, "private, max-age=86400")], b)
            .into_response(),
        Ok(Err(e)) => err(StatusCode::NOT_FOUND, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
