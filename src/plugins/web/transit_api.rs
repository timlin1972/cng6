//! `GET /api/transit/tymc?from=A9&to=A1`: 機場捷運今天這兩站之間的班次(官方時刻表)
//!
//! 回傳 `{date, trains: [{kind, dep, arr}]}`, 照出發時間排好(過半夜的排在最後); kind 是「普通車」「直達車」。
//! 資料從桃園捷運官網的「票價與時刻表查詢」拿, 同一天同一對車站只查一次。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axum::Json;
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

const URL: &str = "https://www.tymetro.com.tw/tymetro-new/tw/_pages/travel-guide/timetable-search.php";

#[derive(Clone, Serialize)]
pub struct Train {
    kind: String,
    dep: String,
    arr: String,
}

#[derive(Serialize)]
struct Out {
    date: String,
    trains: Vec<Train>,
}

#[derive(Deserialize)]
pub struct Q {
    from: String,
    to: String,
}

/// 站號 → 官網查詢表單的車站代碼(A14 還沒通車, A14a 機場旅館是 15)
fn site_code(code: &str) -> Option<u32> {
    if code == "A14a" {
        return Some(15);
    }
    let n: u32 = code.strip_prefix('A')?.parse().ok()?;
    match n {
        1..=13 => Some(n),
        15..=22 => Some(n + 1),
        _ => None,
    }
}

/// 時間排序用: 凌晨(4 點以前)算是前一天的末班車, 排到最後
fn order(t: &str) -> u32 {
    let h: u32 = t.get(..2).and_then(|s| s.parse().ok()).unwrap_or(0);
    let m: u32 = t.get(3..5).and_then(|s| s.parse().ok()).unwrap_or(0);
    (if h < 4 { h + 24 } else { h }) * 60 + m
}

/// 查詢結果的表格: 每一列是 車種、出發、抵達、行車時間
fn parse(html: &str) -> Vec<Train> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(
            r#"<tr class="[^"]*-car"[^>]*>\s*<td[^>]*>\s*([^<]*?)\s*</td>\s*<td[^>]*>\s*(\d\d:\d\d)\s*</td>\s*<td[^>]*>\s*(\d\d:\d\d)\s*</td>"#,
        )
        .expect("regex")
    });
    let mut out: Vec<Train> = re
        .captures_iter(html)
        .map(|c| Train { kind: c[1].to_string(), dep: c[2].to_string(), arr: c[3].to_string() })
        .collect();
    out.sort_by_key(|t| order(&t.dep));
    out
}

fn fetch(from: u32, to: u32, date: &str) -> Result<Vec<Train>, String> {
    static A: OnceLock<ureq::Agent> = OnceLock::new();
    let agent = A.get_or_init(|| {
        ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .user_agent("Mozilla/5.0 (cng6 transit)")
            .build()
            .new_agent()
    });
    let html = agent
        .post(URL)
        // 沒有從查詢頁來(Referer)的話官網不給結果
        .header("Referer", URL)
        .send_form([
            ("type", "0"),
            ("type2", "0"),
            ("start_station", &from.to_string()),
            ("end_station", &to.to_string()),
            ("godate", date),
            ("gotime", "04:00"),
        ])
        .map_err(|e| format!("查不到機捷時刻表: {e}"))?
        .body_mut()
        .read_to_string()
        .map_err(|e| format!("查不到機捷時刻表: {e}"))?;
    Ok(parse(&html))
}

type Cache = HashMap<(u32, u32), Vec<Train>>;

pub async fn tymc(Query(q): Query<Q>) -> Response {
    let (Some(from), Some(to)) = (site_code(&q.from), site_code(&q.to)) else {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "不是機捷的車站" }))).into_response();
    };
    if from == to {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "起站和終站是同一站" }))).into_response();
    }
    let date = chrono::Utc::now().with_timezone(&chrono_tz::Asia::Taipei).format("%Y-%m-%d").to_string();
    // 只留今天的(換日就清掉)
    static CACHE: OnceLock<Mutex<(String, Cache)>> = OnceLock::new();
    let cache = CACHE.get_or_init(Mutex::default);
    let hit = {
        let mut c = cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if c.0 != date {
            *c = (date.clone(), HashMap::new());
        }
        c.1.get(&(from, to)).cloned()
    };
    let trains = match hit {
        Some(t) => t,
        None => {
            let d = date.clone();
            match tokio::task::spawn_blocking(move || fetch(from, to, &d)).await {
                Ok(Ok(t)) => {
                    // 查不到班次(例如官網還沒放這天的時刻表)不存, 下次再查
                    if !t.is_empty() {
                        let mut c = cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                        if c.0 == date {
                            c.1.insert((from, to), t.clone());
                        }
                    }
                    t
                }
                Ok(Err(e)) => {
                    return (StatusCode::BAD_GATEWAY, Json(serde_json::json!({ "error": e }))).into_response();
                }
                Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            }
        }
    };
    ([(header::CACHE_CONTROL, "no-store")], Json(Out { date, trains })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes() {
        assert_eq!(site_code("A1"), Some(1));
        assert_eq!(site_code("A13"), Some(13));
        assert_eq!(site_code("A14a"), Some(15));
        assert_eq!(site_code("A22"), Some(23));
        assert_eq!(site_code("A14"), None);
        assert_eq!(site_code("BL12"), None);
    }

    #[test]
    fn parses_and_sorts() {
        let html = r#"
            <tr class="counter_1 express-car" style=" display: none;">
              <td class="all_time" style=" ">直達車</td>
              <td class="all_time">06:00</td>
              <td class="all_time">06:39</td>
              <td>00:39 </td>
            </tr>
            <tr class="counter_15 commuter-car" style=" ">
              <td class="all_time" style=" ">普通車</td>
              <td class="all_time">00:05</td>
              <td class="all_time">00:50</td>
              <td>00:45 </td>
            </tr>
            <tr class="counter_1 commuter-car" style=" ">
              <td class="all_time" style=" ">普通車</td>
              <td class="all_time">05:52</td>
              <td class="all_time">06:44</td>
              <td>00:52 </td>
            </tr>"#;
        let t = parse(html);
        let deps: Vec<_> = t.iter().map(|x| (x.kind.as_str(), x.dep.as_str(), x.arr.as_str())).collect();
        assert_eq!(deps, [("普通車", "05:52", "06:44"), ("直達車", "06:00", "06:39"), ("普通車", "00:05", "00:50")]);
    }

    /// 真的去官網查(要上網): cargo test --release live_timetable -- --ignored
    #[test]
    #[ignore = "需要網路"]
    fn live_timetable() {
        let date = chrono::Utc::now().with_timezone(&chrono_tz::Asia::Taipei).format("%Y-%m-%d").to_string();
        let t = fetch(9, 1, &date).unwrap();
        assert!(t.len() > 20, "{}", t.len());
        println!(
            "{} 班; 前幾班 {:?}",
            t.len(),
            t.iter().take(3).map(|x| format!("{} {}→{}", x.kind, x.dep, x.arr)).collect::<Vec<_>>()
        );
    }
}
