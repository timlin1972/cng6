//! 英文 API(AI 在別台時整組轉給那台, 紀錄也存在那台)
//!
//! - GET    /api/english/stats                 生字數、要複習的數量、連續天數、今天做了多少
//! - GET    /api/english/words                 生字本
//! - POST   /api/english/lookup                {word, context} 查單字(不存)
//! - POST   /api/english/words                 {word, ipa, pos, meaning, ...} 加入生字本
//! - DELETE /api/english/words/{id}
//! - POST   /api/english/words/{id}/review     {grade: 0 忘了 | 1 模糊 | 2 記得}
//! - POST   /api/english/words/{id}/check      {sentence} 造句, AI 看用法對不對
//! - GET    /api/english/chats                 對話清單
//! - POST   /api/english/chats                 {group, title, setting, invent} 開始對話(AI 先開口)
//! - GET    /api/english/chats/{id}
//! - DELETE /api/english/chats/{id}
//! - POST   /api/english/chats/{id}/say        {text} 說一句
//! - POST   /api/english/chats/{id}/end        結束並總結
//! - GET    /api/english/articles              文章清單(今天的還沒準備好就在背景準備)
//! - POST   /api/english/articles              {topic} 指定主題寫一篇
//! - GET    /api/english/articles/{id}
//! - DELETE /api/english/articles/{id}
//! - POST   /api/english/articles/{id}/read    讀完
//! - POST   /api/english/explain               {text, context} 解釋一句

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde::Serialize;
use serde_json::json;

use crate::plugins::english::{Scene, Shared, Word};

pub fn router(en: Shared, ai: crate::plugins::ai::Shared) -> Router {
    Router::new()
        .route("/api/english/stats", get(stats))
        .route("/api/english/words", get(words).post(add_word))
        .route("/api/english/words/{id}", delete(remove_word))
        .route("/api/english/words/{id}/review", post(review))
        .route("/api/english/words/{id}/check", post(check))
        .route("/api/english/lookup", post(lookup))
        .route("/api/english/chats", get(chats).post(start))
        .route("/api/english/chats/{id}", get(chat).delete(remove_chat))
        .route("/api/english/chats/{id}/say", post(say))
        .route("/api/english/chats/{id}/end", post(end))
        .route("/api/english/articles", get(articles).post(write))
        .route("/api/english/articles/{id}", get(article).delete(remove_article))
        .route("/api/english/articles/{id}/read", post(mark_read))
        .route("/api/english/explain", post(explain))
        .route_layer(axum::middleware::from_fn_with_state(ai, super::ai_api::dispatch))
        .with_state(en)
}

fn err(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({ "error": msg.into() }))).into_response()
}

fn reply<T: Serialize>(r: Result<T, String>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

fn ok(r: Result<(), String>) -> Response {
    reply(r.map(|()| json!({ "ok": true })))
}

/// 要等 AI 的(幾秒到十幾秒)放到 blocking 執行緒
async fn slow<T: Serialize + Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(r) => reply(r),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

async fn stats(State(en): State<Shared>) -> Response {
    Json(en.stats()).into_response()
}

async fn words(State(en): State<Shared>) -> Response {
    Json(json!({ "words": en.words(), "ver": en.version() })).into_response()
}

#[derive(Deserialize)]
struct LookupReq {
    word: String,
    #[serde(default)]
    context: String,
}

async fn lookup(State(en): State<Shared>, Json(r): Json<LookupReq>) -> Response {
    slow(move || en.lookup(&r.word, &r.context)).await
}

async fn add_word(State(en): State<Shared>, Json(w): Json<Word>) -> Response {
    reply(en.add_word(w))
}

async fn remove_word(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    ok(en.remove_word(&id))
}

#[derive(Deserialize)]
struct ReviewReq {
    grade: u8,
}

async fn review(State(en): State<Shared>, Path(id): Path<String>, Json(r): Json<ReviewReq>) -> Response {
    reply(en.review(&id, r.grade))
}

#[derive(Deserialize)]
struct CheckReq {
    sentence: String,
}

async fn check(State(en): State<Shared>, Path(id): Path<String>, Json(r): Json<CheckReq>) -> Response {
    slow(move || en.check(&id, &r.sentence)).await
}

async fn chats(State(en): State<Shared>) -> Response {
    Json(json!({ "chats": en.chats() })).into_response()
}

async fn start(State(en): State<Shared>, Json(s): Json<Scene>) -> Response {
    slow(move || en.start(s)).await
}

async fn chat(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    match en.chat(&id) {
        Some(c) => Json(c).into_response(),
        None => err(StatusCode::NOT_FOUND, "找不到這個對話"),
    }
}

async fn remove_chat(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    ok(en.remove_chat(&id))
}

#[derive(Deserialize)]
struct SayReq {
    text: String,
}

async fn say(State(en): State<Shared>, Path(id): Path<String>, Json(r): Json<SayReq>) -> Response {
    slow(move || en.say(&id, &r.text)).await
}

async fn end(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    slow(move || en.end(&id)).await
}

async fn articles(State(en): State<Shared>) -> Response {
    en.ensure_daily();
    Json(json!({
        "articles": en.articles(),
        "preparing": en.preparing(),
        "error": en.prepare_error(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct WriteReq {
    topic: String,
}

async fn write(State(en): State<Shared>, Json(r): Json<WriteReq>) -> Response {
    slow(move || en.write(&r.topic)).await
}

async fn article(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    match en.article(&id) {
        Some(a) => Json(a).into_response(),
        None => err(StatusCode::NOT_FOUND, "找不到這篇文章"),
    }
}

async fn remove_article(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    ok(en.remove_article(&id))
}

async fn mark_read(State(en): State<Shared>, Path(id): Path<String>) -> Response {
    ok(en.mark_read(&id))
}

#[derive(Deserialize)]
struct ExplainReq {
    text: String,
    #[serde(default)]
    context: String,
}

async fn explain(State(en): State<Shared>, Json(r): Json<ExplainReq>) -> Response {
    slow(move || en.explain(&r.text, &r.context)).await
}
