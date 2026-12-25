//! 物品與保固 API
//!
//! - GET    /api/items                      {items, version, locations, categories, tags, stats, ai, today}
//! - POST   /api/items                      {name, ...} 新增
//! - GET    /api/items/{id}                 {item, docs}(連結文件的標題)
//! - PATCH  /api/items/{id}                 {name, location, ..., docs, disposed}
//! - DELETE /api/items/{id}
//! - PUT    /api/items/{id}/photos          加一張照片(body 是圖片)
//! - DELETE /api/items/{id}/photos/{name}
//! - POST   /api/items/{id}/ai              AI 辨識(只填空著的欄位) → {item, filled}
//! - POST   /api/items/mail-scan         {query} 從郵件找購物紀錄(背景; 進度在 GET /api/items 的 mail_scan)
//! - POST   /api/items/mail-scan/stop
//! - GET    /api/items/export.csv
//! - GET    /items/photo/{name}

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use crate::plugins::items::{Edit, Shared, Warranty, today};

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
        let t = today();
        let items: Vec<serde_json::Value> = s
            .list(&q.q)
            .into_iter()
            .map(|i| {
                let w: Warranty = i.warranty(t);
                let days = i.warranty_days(t);
                let mut v = serde_json::to_value(&i).unwrap_or_default();
                v["warranty"] = json!(w);
                v["warranty_days"] = json!(days);
                v
            })
            .collect();
        let (locations, categories, tags) = s.facets();
        let (count, value, soon) = s.stats();
        Ok(json!({
            "items": items,
            "version": s.version(),
            "locations": locations,
            "categories": categories,
            "tags": tags,
            "stats": { "count": count, "value": value, "soon": soon },
            "ai": s.ai_ready(),
            "today": t.format("%Y-%m-%d").to_string(),
            "mail_scan": s.mail_scan(),
        }))
    })
    .await
}

pub async fn create(State(s): State<Shared>, Json(e): Json<Edit>) -> Response {
    blocking(move || s.create(e)).await
}

pub async fn get_item(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || {
        let it = s.get(&id).ok_or("沒有這件物品")?;
        let docs = s.doc_refs(&it);
        Ok(json!({ "item": it, "docs": docs }))
    })
    .await
}

pub async fn patch(State(s): State<Shared>, Path(id): Path<String>, Json(e): Json<Edit>) -> Response {
    blocking(move || {
        let it = s.update(&id, e)?;
        let docs = s.doc_refs(&it);
        Ok(json!({ "item": it, "docs": docs }))
    })
    .await
}

pub async fn remove(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || s.delete(&id).map(|_| json!({ "ok": true }))).await
}

pub async fn add_photo(State(s): State<Shared>, Path(id): Path<String>, body: Bytes) -> Response {
    blocking(move || s.add_photo(&id, &body)).await
}

pub async fn remove_photo(State(s): State<Shared>, Path((id, name)): Path<(String, String)>) -> Response {
    blocking(move || s.remove_photo(&id, &name)).await
}

pub async fn ai(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    blocking(move || {
        let (it, filled) = s.ai_fill(&id)?;
        let docs = s.doc_refs(&it);
        Ok(json!({ "item": it, "docs": docs, "filled": filled }))
    })
    .await
}

#[derive(Deserialize, Default)]
pub struct ScanReq {
    #[serde(default)]
    query: String,
}

pub async fn mail_scan(State(s): State<Shared>, body: Option<Json<ScanReq>>) -> Response {
    let q = body.map(|b| b.0).unwrap_or_default().query;
    blocking(move || s.start_mail_scan(&[], &q)).await
}

pub async fn mail_scan_stop(State(s): State<Shared>) -> Response {
    s.stop_mail_scan();
    Json(s.mail_scan()).into_response()
}

pub async fn export(State(s): State<Shared>) -> Response {
    let csv = tokio::task::spawn_blocking(move || {
        let items = s.list("");
        crate::plugins::items::to_csv(&items, |i| s.doc_refs(i))
    })
    .await
    .unwrap_or_default();
    let name = format!("物品-{}.csv", today().format("%Y%m%d"));
    let mut res = (StatusCode::OK, Body::from(csv)).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/csv; charset=utf-8"));
    h.insert(header::CONTENT_DISPOSITION, super::files_api::disposition("attachment", &name));
    res
}

pub async fn photo(State(s): State<Shared>, Path(name): Path<String>) -> Response {
    let Some(path) = s.photo_path(&name) else {
        return err(StatusCode::NOT_FOUND, "沒有這張照片");
    };
    let mime = match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "image/jpeg",
    };
    match tokio::fs::read(path).await {
        Ok(b) => ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "private, max-age=86400")], b).into_response(),
        Err(_) => err(StatusCode::NOT_FOUND, "沒有這張照片"),
    }
}
