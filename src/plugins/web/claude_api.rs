//! Claude Code 額度的網頁 API(見 `plugins::claude`)。
//!
//! - POST /api/claude/statusline  Claude Code statusLine 的 JSON(由 utils/claude-statusline.sh 送來;
//!   header `X-Claude-Account` 是登入帳號的代號)
//! - GET  /api/claude/usage       {five_hour: {used, resets_at}|null, seven_day, updated_at, now}

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

use crate::plugins::claude::Shared;

pub async fn statusline(State(c): State<Shared>, headers: HeaderMap, Json(v): Json<Value>) -> Response {
    let now = chrono::Utc::now().timestamp();
    let account = headers.get("x-claude-account").and_then(|h| h.to_str().ok()).unwrap_or("");
    if c.apply_statusline(&v, account, now) {
        StatusCode::NO_CONTENT.into_response()
    } else {
        // 沒有 rate_limits(還沒有第一個回應、或不是 Pro/Max)不算錯
        (StatusCode::ACCEPTED, Json(serde_json::json!({ "ok": false }))).into_response()
    }
}

pub async fn usage(State(c): State<Shared>) -> Response {
    let now = chrono::Utc::now().timestamp();
    let u = c.get().view(now);
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({
            "five_hour": u.five_hour,
            "seven_day": u.seven_day,
            "updated_at": u.updated_at,
            "now": now,
        })),
    )
        .into_response()
}
