//! 資產 API(只存一台: AI 在別台時整組轉給那台)
//!
//! - GET    /api/assets                         帳戶、各幣別餘額與對帳、總資產、匯率、分類
//! - POST   /api/assets/accounts                新增帳戶 {name, bank, last4, note, wallets:[{cur, start_date, start_balance}]}
//! - PUT    /api/assets/accounts/{id}           修改帳戶
//! - DELETE /api/assets/accounts/{id}           刪除帳戶(連同交易)
//! - PUT    /api/assets/accounts/order          帳戶順序 [id, ...]
//! - PUT    /api/assets/accounts/{id}/icon      設定圖示(body 是裁好的 PNG); DELETE 拿掉
//! - GET    /api/assets/icons/{id}?v=           圖示
//! - GET    /api/assets/accounts/{id}/txns      交易(依時間先後, 含算出來的餘額)與對帳點
//! - POST   /api/assets/accounts/{id}/txns      手動新增一筆
//! - PUT    /api/assets/txns/{id}               修改一筆; DELETE 刪除
//! - POST   /api/assets/accounts/{id}/checkpoints  新增對帳點; DELETE /api/assets/checkpoints/{id}
//! - PUT    /api/assets/categories              換整個分類清單
//! - POST   /api/assets/transfers               轉帳 {from:{account,cur}, to:{account,cur}, date, out_amount, in_amount, fee, note}
//! - POST   /api/assets/transfers/matches       新增轉帳前: 兩邊已經有的、可以直接用的交易(避免重複)
//! - GET    /api/assets/transfers/{link}        一筆轉帳的內容; PUT 修改; DELETE 刪除(兩邊一起)
//! - POST   /api/assets/transfers/{link}/unlink 取消配對(兩邊變回一般交易)
//! - GET    /api/assets/txns/{id}/candidates    可以和這筆配對成轉帳的交易
//! - POST   /api/assets/pair                    {a, b} 把兩筆配對成轉帳
//! - GET    /api/assets/report?scope=&account=&months=12         每月收支、總資產走勢
//! - GET    /api/assets/report/rows?scope=&account=&month=&from=&cat=&kind=in|out  某個分類的交易
//! - PUT    /api/assets/scan?account=ID         上傳一張截圖或 PDF 對帳單(body 是檔案; 有密碼的 PDF 把密碼放 x-pdf-password), AI 讀出交易(不存)
//! - POST   /api/assets/preview                 匯入後的餘額與對帳(不存)
//! - POST   /api/assets/import                  確認匯入
//! - GET    /api/assets/stock/{id}/trades       證券帳戶的買賣(新的在前, 含已實現損益)
//! - POST   /api/assets/stock/{id}/trades       新增 {trades:[...], hashes:[...]}(手動一筆或截圖匯入多筆)
//! - PUT    /api/assets/trades/{id}             修改一筆; DELETE 刪除
//! - GET    /api/assets/stock/{id}/lookup?code=&shares=&price=  查代號: 名稱、現價、手續費和稅的估算
//! - PUT    /api/assets/stock/{id}/scan         上傳券商截圖, AI 讀出成交、股利、庫存(不存)
//! - GET    /api/assets/stock-search?q=         用代號或名稱找股票(含加權、櫃買指數)
//! - GET    /api/assets/watch                   自選股(含持有的)的現價、漲跌、到價提醒
//! - POST   /api/assets/watch                   {code, group?} 加入自選股(在群組分頁加的也放進群組)
//! - PUT    /api/assets/watch/{code}            {note?, index?, groups?} 改備註、排序、群組; DELETE 移除
//! - POST   /api/assets/watch-groups            {name} 新增群組
//! - PUT    /api/assets/watch-groups/{id}       {name?, index?, order?} 改名、群組的位置、群組裡股票的順序; DELETE 刪除(股票留著)
//! - PUT    /api/assets/watch-order             [code, ...] 自選股的順序(「全部」分頁拖拉)
//! - POST   /api/assets/watch/{code}/alerts     {kind, value, repeat} 新增到價提醒
//! - PUT    /api/assets/watch/{code}/alerts/{id}  {active}; DELETE 刪除提醒

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use serde::Deserialize;
use serde_json::json;

use crate::plugins::assets::stock::TradeInput;
use crate::plugins::assets::transfer::TransferInput;
use crate::plugins::assets::{AccountInput, Category, CheckpointInput, ImportReq, Shared, TxnInput};

/// 截圖最大(手機截圖通常 1~5 MB)
const MAX_IMAGE: usize = 20 * 1024 * 1024;

pub fn router(s: Shared, ai: crate::plugins::ai::Shared) -> Router {
    Router::new()
        .route("/api/assets", get(overview))
        .route("/api/assets/accounts", post(add_account))
        .route("/api/assets/accounts/order", put(reorder))
        .route("/api/assets/accounts/{id}", put(update_account).delete(delete_account))
        .route("/api/assets/accounts/{id}/icon", put(set_icon).delete(clear_icon))
        .route("/api/assets/icons/{id}", get(icon))
        .route("/api/assets/accounts/{id}/txns", get(txns).post(add_txn))
        .route("/api/assets/accounts/{id}/checkpoints", post(add_checkpoint))
        .route("/api/assets/txns/{id}", put(update_txn).delete(delete_txn))
        .route("/api/assets/checkpoints/{id}", delete(delete_checkpoint))
        .route("/api/assets/categories", put(set_categories))
        .route("/api/assets/transfers", post(add_transfer))
        .route("/api/assets/transfers/matches", post(transfer_matches))
        .route("/api/assets/transfers/{link}", get(get_transfer).put(update_transfer).delete(delete_transfer))
        .route("/api/assets/transfers/{link}/unlink", post(unlink_transfer))
        .route("/api/assets/txns/{id}/candidates", get(candidates))
        .route("/api/assets/pair", post(pair))
        .route("/api/assets/report", get(report))
        .route("/api/assets/report/rows", get(report_rows))
        .route("/api/assets/scan", put(scan))
        .route("/api/assets/preview", post(preview))
        .route("/api/assets/import", post(import))
        .route("/api/assets/stock/{id}/trades", get(trades).post(add_trades))
        .route("/api/assets/trades/{id}", put(update_trade).delete(delete_trade))
        .route("/api/assets/stock/{id}/lookup", get(lookup))
        .route("/api/assets/stock/{id}/scan", put(stock_scan))
        .route("/api/assets/stock-search", get(stock_search))
        .route("/api/assets/watch", get(watchlist).post(add_watch))
        .route("/api/assets/watch/{code}", put(update_watch).delete(remove_watch))
        .route("/api/assets/watch/{code}/alerts", post(add_alert))
        .route("/api/assets/watch-groups", post(add_group))
        .route("/api/assets/watch-order", put(watch_order))
        .route("/api/assets/watch-groups/{id}", put(update_group).delete(remove_group))
        .route("/api/assets/watch/{code}/alerts/{id}", put(update_alert).delete(remove_alert))
        .route_layer(axum::middleware::from_fn_with_state(ai, super::ai_api::dispatch))
        .layer(DefaultBodyLimit::max(MAX_IMAGE))
        .with_state(s)
}

fn err(msg: impl Into<String>) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": msg.into() }))).into_response()
}

fn reply<T: serde::Serialize>(r: Result<T, String>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => err(e),
    }
}

/// 會寫檔或花時間的放到 blocking thread
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

async fn overview(State(s): State<Shared>) -> Response {
    Json(s.overview()).into_response()
}

// ---- 自選股與到價提醒 ----
#[derive(Deserialize)]
struct SearchQ {
    #[serde(default)]
    q: String,
}

async fn stock_search(State(s): State<Shared>, Query(q): Query<SearchQ>) -> Response {
    reply(blocking(move || Ok(s.search_stocks(&q.q))).await)
}

async fn watchlist(State(s): State<Shared>) -> Response {
    reply(blocking(move || Ok(s.watchlist())).await)
}

#[derive(Deserialize)]
struct WatchAdd {
    code: String,
    #[serde(default)]
    group: Option<String>,
}

async fn add_watch(State(s): State<Shared>, Json(r): Json<WatchAdd>) -> Response {
    reply(blocking(move || s.add_watch(&r.code, r.group.as_deref())).await)
}

#[derive(Deserialize)]
struct WatchEdit {
    note: Option<String>,
    index: Option<usize>,
    groups: Option<Vec<String>>,
}

async fn update_watch(State(s): State<Shared>, Path(code): Path<String>, Json(r): Json<WatchEdit>) -> Response {
    reply(blocking(move || s.update_watch(&code, r.note, r.index, r.groups).map(|()| json!({ "ok": true }))).await)
}

async fn remove_watch(State(s): State<Shared>, Path(code): Path<String>) -> Response {
    reply(blocking(move || s.remove_watch(&code).map(|()| json!({ "ok": true }))).await)
}

#[derive(Deserialize)]
struct GroupReq {
    name: Option<String>,
    index: Option<usize>,
    order: Option<Vec<String>>,
}

async fn watch_order(State(s): State<Shared>, Json(codes): Json<Vec<String>>) -> Response {
    reply(blocking(move || s.set_watch_order(&codes).map(|()| json!({ "ok": true }))).await)
}

async fn add_group(State(s): State<Shared>, Json(r): Json<GroupReq>) -> Response {
    reply(blocking(move || s.add_group(r.name.as_deref().unwrap_or(""))).await)
}

async fn update_group(State(s): State<Shared>, Path(id): Path<String>, Json(r): Json<GroupReq>) -> Response {
    reply(
        blocking(move || s.update_group(&id, r.name.as_deref(), r.index, r.order).map(|()| json!({ "ok": true })))
            .await,
    )
}

async fn remove_group(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.remove_group(&id).map(|()| json!({ "ok": true }))).await)
}

#[derive(Deserialize)]
struct AlertAdd {
    kind: String,
    value: f64,
    #[serde(default)]
    repeat: bool,
}

async fn add_alert(State(s): State<Shared>, Path(code): Path<String>, Json(r): Json<AlertAdd>) -> Response {
    reply(blocking(move || s.add_alert(&code, &r.kind, r.value, r.repeat)).await)
}

#[derive(Deserialize)]
struct AlertEdit {
    active: Option<bool>,
}

async fn update_alert(
    State(s): State<Shared>,
    Path((code, id)): Path<(String, String)>,
    Json(r): Json<AlertEdit>,
) -> Response {
    reply(blocking(move || s.update_alert(&code, &id, r.active, false).map(|()| json!({ "ok": true }))).await)
}

async fn remove_alert(State(s): State<Shared>, Path((code, id)): Path<(String, String)>) -> Response {
    reply(blocking(move || s.update_alert(&code, &id, None, true).map(|()| json!({ "ok": true }))).await)
}

async fn add_account(State(s): State<Shared>, Json(a): Json<AccountInput>) -> Response {
    reply(blocking(move || s.add_account(&a)).await)
}

async fn update_account(State(s): State<Shared>, Path(id): Path<String>, Json(a): Json<AccountInput>) -> Response {
    reply(blocking(move || s.update_account(&id, &a)).await)
}

async fn reorder(State(s): State<Shared>, Json(ids): Json<Vec<String>>) -> Response {
    reply(blocking(move || s.reorder(&ids).map(|()| json!({ "ok": true }))).await)
}

async fn set_icon(State(s): State<Shared>, Path(id): Path<String>, body: Bytes) -> Response {
    reply(blocking(move || s.set_icon(&id, &body).map(|v| json!({ "icon": v }))).await)
}

async fn clear_icon(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.clear_icon(&id).map(|()| json!({ "ok": true }))).await)
}

async fn icon(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    match s.icon(&id) {
        // 網址帶版本號, 換圖示就換網址, 可以放心快取
        Some(png) => (
            [
                (axum::http::header::CONTENT_TYPE, "image/png"),
                (axum::http::header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
            ],
            png,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn delete_account(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.delete_account(&id).map(|()| json!({ "ok": true }))).await)
}

async fn txns(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(s.txns(&id).map(|(txns, checkpoints)| json!({ "txns": txns, "checkpoints": checkpoints })))
}

async fn add_txn(State(s): State<Shared>, Path(id): Path<String>, Json(t): Json<TxnInput>) -> Response {
    reply(blocking(move || s.add_txn(&id, &t)).await)
}

async fn update_txn(State(s): State<Shared>, Path(id): Path<String>, Json(t): Json<TxnInput>) -> Response {
    reply(blocking(move || s.update_txn(&id, &t)).await)
}

async fn delete_txn(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.delete_txn(&id).map(|()| json!({ "ok": true }))).await)
}

async fn add_checkpoint(State(s): State<Shared>, Path(id): Path<String>, Json(c): Json<CheckpointInput>) -> Response {
    reply(blocking(move || s.add_checkpoint(&id, &c)).await)
}

async fn delete_checkpoint(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.delete_checkpoint(&id).map(|()| json!({ "ok": true }))).await)
}

async fn set_categories(State(s): State<Shared>, Json(list): Json<Vec<Category>>) -> Response {
    reply(blocking(move || s.set_categories(&list)).await)
}

#[derive(Deserialize)]
struct ScanQ {
    account: String,
}

async fn scan(State(s): State<Shared>, Query(q): Query<ScanQ>, headers: HeaderMap, body: Bytes) -> Response {
    let mime = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/webp" | "image/heic" | "image/heif" | "application/pdf"
    ) {
        return err("請上傳截圖(PNG、JPEG、WebP 或 HEIC)或 PDF");
    }
    if body.is_empty() {
        return err("沒有收到檔案");
    }
    if mime == "application/pdf" && !body.starts_with(b"%PDF") {
        return err("這個檔案不是 PDF");
    }
    // PDF 的密碼放在 header(不放網址, 免得留在記錄裡), 用 encodeURIComponent 編過
    let password = headers
        .get("x-pdf-password")
        .and_then(|v| v.to_str().ok())
        .map(crate::plugins::books::epub::percent_decode)
        .unwrap_or_default();
    let r = tokio::task::spawn_blocking(move || {
        use crate::plugins::assets::scan::{Unlock, unlock_pdf};
        let opened = if mime == "application/pdf" {
            match unlock_pdf(&body, &password) {
                Unlock::Plain => None,
                Unlock::Opened(d) => Some(d),
                Unlock::NeedPassword { wrong } => {
                    let msg = if wrong { "密碼不對" } else { "這個 PDF 有密碼" };
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": msg, "need_password": true, "wrong": wrong })),
                    )
                        .into_response();
                }
                Unlock::Failed(e) => return err(e),
            }
        } else {
            None
        };
        reply(s.scan(&q.account, &body, opened.as_deref().unwrap_or(&body), &mime))
    })
    .await;
    r.unwrap_or_else(|e| err(e.to_string()))
}

async fn preview(State(s): State<Shared>, Json(r): Json<ImportReq>) -> Response {
    reply(s.preview(&r).map(|w| json!({ "wallets": w })))
}

async fn import(State(s): State<Shared>, Json(r): Json<ImportReq>) -> Response {
    reply(blocking(move || s.import(&r).map(|n| json!({ "ok": true, "added": n }))).await)
}

async fn add_transfer(State(s): State<Shared>, Json(t): Json<TransferInput>) -> Response {
    reply(blocking(move || s.add_transfer(&t).map(|link| json!({ "link": link }))).await)
}

async fn get_transfer(State(s): State<Shared>, Path(link): Path<String>) -> Response {
    reply(s.get_transfer(&link))
}

async fn update_transfer(State(s): State<Shared>, Path(link): Path<String>, Json(t): Json<TransferInput>) -> Response {
    reply(blocking(move || s.update_transfer(&link, &t).map(|link| json!({ "link": link }))).await)
}

async fn delete_transfer(State(s): State<Shared>, Path(link): Path<String>) -> Response {
    reply(blocking(move || s.delete_transfer(&link).map(|()| json!({ "ok": true }))).await)
}

async fn unlink_transfer(State(s): State<Shared>, Path(link): Path<String>) -> Response {
    reply(blocking(move || s.unlink_transfer(&link).map(|()| json!({ "ok": true }))).await)
}

async fn candidates(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(s.pair_candidates(&id))
}

#[derive(Deserialize)]
struct PairReq {
    a: String,
    b: String,
}

async fn pair(State(s): State<Shared>, Json(r): Json<PairReq>) -> Response {
    reply(blocking(move || s.pair(&r.a, &r.b).map(|link| json!({ "link": link }))).await)
}

#[derive(Deserialize)]
struct ReportQ {
    #[serde(default)]
    scope: String,
    #[serde(default)]
    account: String,
    #[serde(default)]
    months: Option<u32>,
}

async fn report(State(s): State<Shared>, Query(q): Query<ReportQ>) -> Response {
    let months = q.months.unwrap_or(12).min(600);
    reply(blocking(move || Ok(s.report(&q.scope, &q.account, months))).await)
}

#[derive(Deserialize)]
struct RowsQ {
    #[serde(default)]
    scope: String,
    #[serde(default)]
    account: String,
    #[serde(default)]
    month: String,
    #[serde(default)]
    from: String,
    cat: String,
    kind: String,
}

async fn report_rows(State(s): State<Shared>, Query(q): Query<RowsQ>) -> Response {
    reply(Ok::<_, String>(s.report_rows(&q.scope, &q.account, &q.month, &q.from, &q.cat, q.kind == "in")))
}

async fn transfer_matches(State(s): State<Shared>, Json(t): Json<TransferInput>) -> Response {
    reply(s.transfer_matches(&t))
}

#[derive(Deserialize)]
struct AddTrades {
    trades: Vec<TradeInput>,
    #[serde(default)]
    hashes: Vec<String>,
    /// "manual" 或 "scan"
    #[serde(default)]
    src: String,
}

async fn trades(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(s.trades(&id))
}

async fn add_trades(State(s): State<Shared>, Path(id): Path<String>, Json(r): Json<AddTrades>) -> Response {
    let src = if r.src == "scan" { "scan" } else { "manual" };
    reply(blocking(move || s.add_trades(&id, &r.trades, src, &r.hashes)).await)
}

async fn update_trade(State(s): State<Shared>, Path(id): Path<String>, Json(t): Json<TradeInput>) -> Response {
    reply(blocking(move || s.update_trade(&id, &t)).await)
}

async fn delete_trade(State(s): State<Shared>, Path(id): Path<String>) -> Response {
    reply(blocking(move || s.delete_trade(&id).map(|()| json!({ "ok": true }))).await)
}

#[derive(Deserialize)]
struct LookupQ {
    code: String,
    #[serde(default)]
    shares: f64,
    #[serde(default)]
    price: f64,
}

async fn lookup(State(s): State<Shared>, Path(id): Path<String>, Query(q): Query<LookupQ>) -> Response {
    reply(blocking(move || s.lookup(&id, &q.code, q.shares, q.price)).await)
}

async fn stock_scan(State(s): State<Shared>, Path(id): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    let mime = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp" | "image/heic" | "image/heif") {
        return err("請上傳截圖(PNG、JPEG、WebP 或 HEIC)");
    }
    if body.is_empty() {
        return err("沒有收到圖片");
    }
    reply(blocking(move || s.stock_scan(&id, &body, &mime)).await)
}
