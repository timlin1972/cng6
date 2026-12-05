//! - `GET /api/weather`: 所有城市的天氣(目前、逐小時、7 天、警示)
//! - `GET /api/weather/here?lat=&lon=`: 某個位置的天氣(網頁的「目前位置」, 用瀏覽器的定位)

use axum::Json;
use axum::extract::{Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::plugins::weather::{City, Shared};

#[derive(Serialize)]
struct Info {
    version: u64,
    cities: Vec<City>,
}

pub async fn info(State(shared): State<Shared>) -> Response {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(Info {
            version: shared.version(),
            cities: shared.cities(),
        }),
    )
        .into_response()
}

#[derive(Deserialize)]
pub struct HereQ {
    lat: f64,
    lon: f64,
}

pub async fn here(State(shared): State<Shared>, Query(q): Query<HereQ>) -> Response {
    match tokio::task::spawn_blocking(move || shared.here(q.lat, q.lon)).await {
        Ok(Ok(city)) => ([(header::CACHE_CONTROL, "no-store")], Json(city)).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({ "error": e }))).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
