//! 訂閱的網頁 API(只存一台: AI 在別台時整組轉給那台, 和資產一樣)
//!
//! - GET    /api/subs                  訂閱(含每月換算)、建議、總額、從郵件找的進度
//! - POST   /api/subs                  新增 {name, amount, cur, cycle, next, category, account, note, source?, matcher?}
//! - PUT    /api/subs/{id}             修改(沒給的欄位不變; cancelled、seen_change)
//! - DELETE /api/subs/{id}
//! - POST   /api/subs/dismiss          {key} 忽略一個建議
//! - POST   /api/subs/mail-scan        {query?} 從郵件找(在背景); POST /api/subs/mail-scan/stop 停止

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use serde::Deserialize;

use crate::plugins::subs::{Edit, Shared};

fn err(code: StatusCode, msg: String) -> Response {
    (code, Json(serde_json::json!({ "error": msg }))).into_response()
}

pub fn router(s: Shared, ai: crate::plugins::ai::Shared) -> Router {
    Router::new()
        .route("/api/subs", get(overview).post(create))
        .route("/api/subs/dismiss", post(dismiss))
        .route("/api/subs/mail-scan", post(mail_scan))
        .route("/api/subs/mail-scan/stop", post(mail_stop))
        .route("/api/subs/{id}", put(update).delete(remove))
        .route_layer(axum::middleware::from_fn_with_state(ai, super::ai_api::dispatch))
        .with_state(s)
}

async fn overview(State(s): State<Shared>) -> Response {
    match tokio::task::spawn_blocking(move || s.overview()).await {
        Ok(o) => Json(o).into_response(),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn create(State(s): State<Shared>, Json(e): Json<Edit>) -> Response {
    match tokio::task::spawn_blocking(move || s.create(e)).await {
        Ok(Ok(x)) => Json(x).into_response(),
        Ok(Err(e)) => err(StatusCode::BAD_REQUEST, e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn update(State(s): State<Shared>, Path(id): Path<String>, Json(e): Json<Edit>) -> Response {
    match s.update(&id, e) {
        Ok(x) => Json(x).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

async fn remove(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    match s.remove(&id) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

#[derive(Deserialize)]
struct DismissReq {
    key: String,
}

async fn dismiss(State(s): State<Shared>, Json(r): Json<DismissReq>) -> Response {
    match s.dismiss(&r.key) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize, Default)]
struct ScanReq {
    #[serde(default)]
    query: String,
}

async fn mail_scan(State(s): State<Shared>, body: Option<Json<ScanReq>>) -> Response {
    let q = body.map(|b| b.0).unwrap_or_default().query;
    match s.start_mail_scan(&q) {
        Ok(p) => Json(p).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

async fn mail_stop(State(s): State<Shared>) -> Response {
    s.stop_mail_scan();
    Json(serde_json::json!({ "ok": true })).into_response()
}
