//! 早報的網頁 API(在放資產、AI 的那一台做: AI 在別台時整組轉過去)
//!
//! - GET  /api/brief          最近一份早報、推播時間
//! - POST /api/brief/refresh  現在重新整理一份(十幾秒)

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use crate::plugins::brief::Shared;

fn err(code: StatusCode, msg: String) -> Response {
    (code, Json(serde_json::json!({ "error": msg }))).into_response()
}

pub fn router(s: Shared, ai: crate::plugins::ai::Shared) -> Router {
    Router::new()
        .route("/api/brief", get(latest))
        .route("/api/brief/refresh", post(refresh))
        .route_layer(axum::middleware::from_fn_with_state(ai, super::ai_api::dispatch))
        .with_state(s)
}

async fn latest(State(s): State<Shared>) -> Response {
    Json(serde_json::json!({ "brief": s.latest(), "time": s.time(), "busy": s.busy() })).into_response()
}

async fn refresh(State(s): State<Shared>) -> Response {
    let time = s.time();
    match tokio::task::spawn_blocking(move || s.make()).await {
        Ok(Ok(b)) => Json(serde_json::json!({ "brief": b, "time": time, "busy": false })).into_response(),
        Ok(Err(e)) => err(StatusCode::CONFLICT, e),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}
