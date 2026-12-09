//! 從 OpenStreetMap(Nominatim)抓今天的行政區邊界、河道形狀(GeoJSON)
//!
//! - Nominatim 的使用規定: 每秒最多 1 次、要有 User-Agent; 這裡全部排隊, 間隔 1.1 秒
//! - 同名的地方很多: 只用離 AI 給的位置夠近的結果
//! - 河川: 取最長的那筆(整條河的 relation), 不是河的某一段

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::plugins::photos::places::km;

const BASE: &str = "https://nominatim.openstreetmap.org/search";
const GAP: Duration = Duration::from_millis(1100);
/// 形狀太大就不要(瀏覽器畫不動, 紀錄檔也會太大)
const MAX_BYTES: usize = 400 * 1024;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Want {
    /// 行政區邊界(Polygon / MultiPolygon)
    Area,
    /// 河道(LineString / MultiLineString)
    River,
}

fn agent() -> &'static ureq::Agent {
    static A: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    A.get_or_init(|| {
        ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(30)))
            .http_status_as_error(false)
            .user_agent("cng6/1.0 (personal map viewer)")
            .build()
            .new_agent()
    })
}

/// 排隊: 和上一次請求至少間隔 GAP
fn wait_turn() {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap();
    if let Some(t) = *last {
        let since = t.elapsed();
        if since < GAP {
            std::thread::sleep(GAP.saturating_sub(since));
        }
    }
    *last = Some(Instant::now());
}

fn search(q: &str, threshold: f64) -> Result<Vec<Value>, String> {
    wait_turn();
    let mut res = agent()
        .get(BASE)
        .query("q", q)
        .query("format", "jsonv2")
        .query("polygon_geojson", "1")
        .query("polygon_threshold", threshold.to_string())
        .query("limit", "6")
        .query("accept-language", "zh-TW")
        .call()
        .map_err(|e| format!("連不到 OpenStreetMap: {e}"))?;
    if res.status().as_u16() != 200 {
        return Err(format!("OpenStreetMap 回應錯誤 {}", res.status().as_u16()));
    }
    let text = res.body_mut().with_config().limit(16 * 1024 * 1024).read_to_string().map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(v.as_array().cloned().unwrap_or_default())
}

/// 結果的範圍中心
fn center(r: &Value) -> Option<(f64, f64)> {
    let b = r["boundingbox"].as_array()?;
    let f = |i: usize| b.get(i).and_then(|x| x.as_str()).and_then(|x| x.parse::<f64>().ok());
    Some((f64::midpoint(f(0)?, f(1)?), f64::midpoint(f(2)?, f(3)?)))
}

/// 從搜尋結果挑一個: 種類對、離 `near` 夠近、不要太大
pub fn pick(results: &[Value], want: Want, near: (f64, f64)) -> Option<Value> {
    let (types, max_km): (&[&str], f64) = match want {
        Want::Area => (&["Polygon", "MultiPolygon"], 700.0),
        Want::River => (&["LineString", "MultiLineString"], 2500.0),
    };
    let ok = results.iter().filter(|r| {
        let t = r["geojson"]["type"].as_str().unwrap_or("");
        let cat = r["category"].as_str().unwrap_or("");
        let kind_ok = match want {
            Want::Area => cat == "boundary" || cat == "place",
            Want::River => cat == "waterway" || cat == "natural",
        };
        kind_ok && types.contains(&t) && center(r).is_some_and(|c| km(c, near) <= max_km)
    });
    let best = match want {
        // Nominatim 已經依重要性排好
        Want::Area => ok.into_iter().next(),
        // 整條河的 relation 通常比某一段長
        Want::River => ok.max_by_key(|r| r["geojson"].to_string().len()),
    }?;
    let geo = best["geojson"].clone();
    (geo.to_string().len() <= MAX_BYTES).then_some(geo)
}

/// 找一個今天的地方的形狀
pub fn shape(q: &str, want: Want, near: (f64, f64)) -> Result<Option<Value>, String> {
    let threshold = match want {
        Want::Area => 0.005,
        Want::River => 0.01,
    };
    let r = search(q, threshold)?;
    if let Some(g) = pick(&r, want, near) {
        return Ok(Some(g));
    }
    // 太大: 再簡化一點試一次
    let big = r.iter().any(|x| x["geojson"].to_string().len() > MAX_BYTES);
    if big { Ok(pick(&search(q, threshold * 5.0)?, want, near)) } else { Ok(None) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_right_kind_and_place() {
        let r = vec![
            json!({ "category": "place", "boundingbox": ["37.9","37.95","102.6","102.65"], "geojson": { "type": "Point", "coordinates": [102.6, 37.9] } }),
            json!({ "category": "boundary", "boundingbox": ["10","11","10","11"], "geojson": { "type": "Polygon", "coordinates": [[[10,10],[11,10],[11,11],[10,10]]] } }),
            json!({ "category": "boundary", "boundingbox": ["37","39","101","104"], "geojson": { "type": "Polygon", "coordinates": [[[101,37],[104,37],[104,39],[101,37]]] } }),
        ];
        let g = pick(&r, Want::Area, (37.9, 102.6)).unwrap();
        assert_eq!(g["coordinates"][0][0][0], 101);
        assert!(pick(&r, Want::River, (37.9, 102.6)).is_none());
        // 河: 取最長的
        let r = vec![
            json!({ "category": "waterway", "boundingbox": ["34","35","108","109"], "geojson": { "type": "LineString", "coordinates": [[108,34],[109,35]] } }),
            json!({ "category": "waterway", "boundingbox": ["34","36","104","110"], "geojson": { "type": "MultiLineString", "coordinates": [[[104,35],[106,34.5],[108,34.4],[110,34.6]]] } }),
        ];
        assert_eq!(pick(&r, Want::River, (34.5, 107.0)).unwrap()["type"], "MultiLineString");
    }
}
