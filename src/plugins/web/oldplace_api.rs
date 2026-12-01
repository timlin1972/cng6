//! 古地名 API(AI 在別台時整組轉給那台, 紀錄也存在那台)
//!
//! - GET    /api/oldplace          查過的(新的在前)
//! - POST   /api/oldplace          {q, hint, force} 查一個地名(要等 AI 與 OpenStreetMap, 約 5~30 秒)
//! - DELETE /api/oldplace/{id}     刪除一筆
//! - POST   /api/oldplace/clear    清除全部

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::plugins::oldplace::Shared;

pub fn router(op: Shared, ai: crate::plugins::ai::Shared) -> Router {
    Router::new()
        .route("/api/oldplace", get(list).post(lookup))
        .route("/api/oldplace/clear", post(clear))
        .route("/api/oldplace/{id}", delete(remove))
        .route_layer(axum::middleware::from_fn_with_state(ai, super::ai_api::dispatch))
        .with_state(op)
}

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

async fn list(State(op): State<Shared>) -> Response {
    Json(json!({ "entries": op.list(), "ver": op.version() })).into_response()
}

#[derive(Deserialize)]
struct LookupReq {
    q: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    force: bool,
}

async fn lookup(State(op): State<Shared>, Json(r): Json<LookupReq>) -> Response {
    match tokio::task::spawn_blocking(move || op.lookup(&r.q, &r.hint, r.force)).await {
        Ok(Ok(e)) => Json(e).into_response(),
        Ok(Err(e)) => err(StatusCode::BAD_REQUEST, e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn remove(State(op): State<Shared>, Path(id): Path<String>) -> Response {
    match op.remove(&id) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

async fn clear(State(op): State<Shared>) -> Response {
    match op.clear() {
        Ok(n) => Json(json!({ "ok": true, "removed": n })).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}
