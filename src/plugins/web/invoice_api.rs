//! 電子發票的網頁 API。
//!
//! - GET  /api/invoice                 {progress, items, unknown, periods, carrier}(carrier: 手機條碼, 沒設定是空的)
//! - POST /api/invoice/scan            {full}: 檢查新信 / 全部重新掃描
//! - POST /api/invoice/delete          {mails: [[帳號, 信件 id]]}: 把信移到 Gmail 垃圾桶
//! - POST /api/invoice/manual          {number, date, amount?, note?, account?, msg?}
//! - POST /api/invoice/remove          {key}: 移除手動加入的
//! - POST /api/invoice/claimed         {key, claimed}
//! - POST /api/invoice/dismiss         {account, msg}: 不是發票
//! - GET  /invoice/zxing/{file}        掃描發票 QR code 用的 zxing-wasm(內嵌, 用到才載入)
//! - GET  /api/invoice/carrier         {carrier}: 手機條碼(手機版長按底部分頁列時顯示)
//! - GET  /carrier                     手機條碼的全螢幕頁(可以加入主畫面; service worker 存著, 沒網路也能開)
//! - GET  /carrier.webmanifest         條碼頁自己的 manifest(加入主畫面時打開的是條碼頁, 不是首頁)

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use crate::plugins::invoice::Shared;
use crate::plugins::invoice::lottery::Period;

/// zxing-wasm 3.1.9(zxing-cpp 的 WebAssembly 版, MIT, 檔案在 assets/zxing/)
///
/// 紙本發票是熱感紙, 印得糊, QR code 又密: jsQR、@zxing/library(Java 版移植)都解不出來, zxing-cpp 可以
pub async fn zxing(Path(name): Path<String>) -> Response {
    let (ctype, body): (&str, &[u8]) = match name.as_str() {
        "zxing-reader.js" => ("text/javascript; charset=utf-8", include_bytes!("assets/zxing/zxing-reader.js")),
        "zxing_reader.wasm" => ("application/wasm", include_bytes!("assets/zxing/zxing_reader.wasm")),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, ctype), (header::CACHE_CONTROL, "public, max-age=604800")], body).into_response()
}

/// 手機條碼
pub async fn carrier(State(s): State<Shared>) -> Response {
    Json(serde_json::json!({ "carrier": s.carrier() })).into_response()
}

/// 手機條碼頁的 HTML: 號碼用 JSON 字串放進頁面(格式已經檢查過, 只有 / 0-9 A-Z . + -)
fn carrier_html(code: &str) -> String {
    include_str!("assets/carrier.html").replacen("/*CODE39*/", include_str!("assets/code39.js"), 1).replacen(
        "/*CARRIER*/",
        &serde_json::Value::from(code).to_string(),
        1,
    )
}

/// 手機條碼的全螢幕頁
pub async fn carrier_page(State(s): State<Shared>) -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        carrier_html(&s.carrier()),
    )
        .into_response()
}

/// 條碼頁的 manifest: 加入主畫面後打開條碼頁
pub async fn carrier_manifest() -> Response {
    let icon = |src: &str, size: &str| serde_json::json!({ "src": src, "sizes": size, "type": "image/png" });
    let m = serde_json::json!({
        "id": "/carrier",
        "name": "手機條碼",
        "short_name": "手機條碼",
        "lang": "zh-Hant",
        "start_url": "/carrier",
        "scope": "/carrier",
        "display": "standalone",
        "background_color": "#ffffff",
        "theme_color": "#ffffff",
        "icons": [icon("/icons/icon-192.png", "192x192"), icon("/icons/icon-512.png", "512x512")],
    });
    ([(header::CONTENT_TYPE, "application/manifest+json"), (header::CACHE_CONTROL, "no-cache")], m.to_string())
        .into_response()
}

fn ok() -> Response {
    Json(serde_json::json!({ "ok": true })).into_response()
}

fn err(code: StatusCode, msg: String) -> Response {
    (code, Json(serde_json::json!({ "error": msg }))).into_response()
}

pub async fn info(State(s): State<Shared>) -> Response {
    let periods: Vec<serde_json::Value> = s
        .periods()
        .into_iter()
        .map(|(k, w)| {
            let p = Period::parse_key(&k);
            serde_json::json!({
                "key": k,
                "label": p.map(|p| p.label()).unwrap_or_default(),
                "special": w.special,
                "grand": w.grand,
                "first": w.first,
            })
        })
        .collect();
    Json(serde_json::json!({
        "progress": s.progress(),
        "items": s.views(),
        "unknown": s.unknown(),
        "periods": periods,
        "carrier": s.carrier(),
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct ScanBody {
    #[serde(default)]
    full: bool,
}

pub async fn scan(State(s): State<Shared>, Json(b): Json<ScanBody>) -> Response {
    s.request_scan(b.full);
    ok()
}

#[derive(Deserialize)]
pub struct DeleteBody {
    mails: Vec<(String, String)>,
}

pub async fn delete(State(s): State<Shared>, Json(b): Json<DeleteBody>) -> Response {
    match s.delete_mails(b.mails).await {
        Ok(n) => Json(serde_json::json!({ "deleted": n })).into_response(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub struct ManualBody {
    number: String,
    date: String,
    #[serde(default)]
    amount: Option<u64>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    msg: Option<String>,
}

pub async fn manual(State(s): State<Shared>, Json(b): Json<ManualBody>) -> Response {
    match s.add_manual(&b.number, &b.date, b.amount, &b.note, b.account, b.msg) {
        Ok(()) => ok(),
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
pub struct KeyBody {
    key: String,
    #[serde(default)]
    claimed: bool,
}

pub async fn remove(State(s): State<Shared>, Json(b): Json<KeyBody>) -> Response {
    match s.remove_manual(&b.key) {
        Ok(()) => ok(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

pub async fn claimed(State(s): State<Shared>, Json(b): Json<KeyBody>) -> Response {
    match s.set_claimed(&b.key, b.claimed) {
        Ok(()) => ok(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

#[derive(Deserialize)]
pub struct DismissBody {
    account: String,
    msg: String,
}

pub async fn dismiss(State(s): State<Shared>, Json(b): Json<DismissBody>) -> Response {
    s.dismiss(&b.account, &b.msg);
    ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn carrier_page_has_code_and_barcode() {
        let html = super::carrier_html("/ABC1234");
        assert!(html.contains(r#"const CARRIER = "/ABC1234";"#));
        assert!(html.contains("const Code39 = "));
        assert!(!html.contains("/*CODE39*/") && !html.contains("/*CARRIER*/"));
        assert!(super::carrier_html("").contains(r#"const CARRIER = "";"#));
    }
}
