//! 行事曆的網頁 API。
//!
//! - GET    /api/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD
//!   → {items: [行程的每一次], todos: [有到期日、未完成的待辦], subs: [訂閱]}
//! - POST   /api/calendar          {title, start, end?, location?, notes?, remind?, repeat?} → 行程
//! - PUT    /api/calendar/{id}     (同上, 沒給的不變) → 行程
//! - DELETE /api/calendar/{id}
//! - POST   /api/calendar/subs     {name, url} → {events}(馬上下載一次)
//! - DELETE /api/calendar/subs/{name}
//! - POST   /api/calendar/refresh  重新下載訂閱
//! - GET    /api/calendar/google   寫回 Google 日曆的設定 → {configured, url_hint?, calendar?}
//! - POST   /api/calendar/google   {url, secret} 先試一次, 成功才存 → {calendar}
//! - DELETE /api/calendar/google   停用(之後新增的存在本機)
//! - GET    /api/calendar/google/script  Apps Script 的程式碼(貼到 script.google.com)

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use chrono::NaiveDate;
use serde::Deserialize;
use serde_json::json;

use crate::plugins::calendar::{self, Input, TW_HOLIDAYS};
use crate::plugins::todo;

#[derive(Clone)]
pub struct CalState {
    pub cal: calendar::Shared,
    pub todo: todo::Shared,
}

fn err(code: StatusCode, msg: String) -> Response {
    (code, Json(json!({ "error": msg }))).into_response()
}

/// 失敗: 狀態碼與訊息
struct Fail(StatusCode, String);

impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        err(self.0, self.1)
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, Fail> {
    match tokio::task::spawn_blocking(f).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(Fail(StatusCode::BAD_REQUEST, e)),
        Err(_) => Err(Fail(StatusCode::INTERNAL_SERVER_ERROR, "內部錯誤".into())),
    }
}

#[derive(Deserialize)]
pub struct RangeQ {
    from: String,
    to: String,
}

pub async fn list(State(s): State<CalState>, Query(q): Query<RangeQ>) -> Response {
    let (Ok(from), Ok(to)) =
        (NaiveDate::parse_from_str(&q.from, "%Y-%m-%d"), NaiveDate::parse_from_str(&q.to, "%Y-%m-%d"))
    else {
        return err(StatusCode::BAD_REQUEST, "from / to 的格式是 YYYY-MM-DD".into());
    };
    if to < from || (to - from).num_days() > 400 {
        return err(StatusCode::BAD_REQUEST, "日期範圍不對(最多 400 天)".into());
    }
    let r = blocking(move || {
        let items = s.cal.occurrences(from, to);
        let (f, t) = (from.to_string(), to.to_string());
        let todos: Vec<_> = s
            .todo
            .list()
            .into_iter()
            .filter(|i| {
                !i.done
                    && i.due.as_deref().is_some_and(|d| d.get(..10).is_some_and(|d| d >= f.as_str() && d <= t.as_str()))
            })
            .map(|i| json!({ "id": i.id, "title": i.title, "due": i.due, "priority": i.priority, "repeat": i.repeat }))
            .collect();
        Ok(json!({ "items": items, "todos": todos, "subs": s.cal.sub_views(), "holidays_url": TW_HOLIDAYS,
            "google": s.cal.google_view() }))
    })
    .await;
    match r {
        Ok(v) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn add(State(s): State<CalState>, Json(i): Json<Input>) -> Response {
    match blocking(move || s.cal.add(i)).await {
        Ok(e) => Json(e).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn update(State(s): State<CalState>, Path(id): Path<String>, Json(i): Json<Input>) -> Response {
    match blocking(move || s.cal.update(&id, i)).await {
        Ok(e) => Json(e).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn remove(State(s): State<CalState>, Path(id): Path<String>) -> Response {
    match blocking(move || s.cal.remove(&id)).await {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize)]
pub struct SubReq {
    name: String,
    url: String,
}

pub async fn add_sub(State(s): State<CalState>, Json(r): Json<SubReq>) -> Response {
    match blocking(move || s.cal.add_sub(&r.name, &r.url)).await {
        Ok((name, n)) => Json(json!({ "name": name, "events": n })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn remove_sub(State(s): State<CalState>, Path(name): Path<String>) -> Response {
    match blocking(move || s.cal.remove_sub(&name)).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn refresh(State(s): State<CalState>) -> Response {
    match blocking(move || {
        s.cal.refresh(true);
        Ok(s.cal.sub_views())
    })
    .await
    {
        Ok(v) => Json(json!({ "subs": v })).into_response(),
        Err(e) => e.into_response(),
    }
}

// ---------------------------------------------------------------- 寫回 Google 日曆

pub async fn google(State(s): State<CalState>) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(s.cal.google_view())).into_response()
}

#[derive(Deserialize)]
pub struct GoogleReq {
    url: String,
    secret: String,
}

pub async fn set_google(State(s): State<CalState>, Json(r): Json<GoogleReq>) -> Response {
    match blocking(move || s.cal.set_google(&r.url, &r.secret)).await {
        Ok(name) => Json(json!({ "calendar": name })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn clear_google(State(s): State<CalState>) -> Response {
    match blocking(move || s.cal.clear_google()).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn google_script() -> Response {
    ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], calendar::google::SCRIPT).into_response()
}
