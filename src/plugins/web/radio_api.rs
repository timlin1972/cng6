//! 網路收音機(在音樂 App 裡)的網頁 API
//!
//! - `GET /api/music/radio/search?q=&country=&tag=` → 電台清單(來自公開的 Radio Browser 目錄);
//!   都沒填時是台灣最熱門的電台
//! - `POST /api/music/radio/click?id=`             → 告訴 Radio Browser 有人聽了這台(目錄的熱門排序用)
//! - `GET /api/music/radio/favorites`              → 我的最愛(存在 data/radio.json, 每台裝置共用)
//! - `PUT /api/music/radio/favorites`              → 整份換掉(加入、移除、排序都是送整份)
//! - `GET /api/music/radio/stream?url=`            → 中轉: http 的電台(https 網頁不能直接播)、HLS 串流,
//!   由 ffmpeg 轉成 MP3 送給瀏覽器; 只轉發, 不錄音也不存檔
//! - `GET /api/music/radio/now?url=`               → 正在播的歌名(電台有送 ICY 資訊時)
//!
//! 中轉與歌名查詢會由這台機器去連外: 只接受 http/https, 不連本機與區網的位址,
//! 同時最多 [`MAX_STREAMS`] 路。

use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

const FAVORITES: &str = crate::data_path!("radio.json");
/// Radio Browser 的伺服器(一台連不上就換下一台)
const SERVERS: [&str; 3] =
    ["https://de1.api.radio-browser.info", "https://fi1.api.radio-browser.info", "https://de2.api.radio-browser.info"];
/// 同時最多幾路中轉(每路是一個 ffmpeg)
const MAX_STREAMS: usize = 4;
const MAX_FAVORITES: usize = 500;
/// 中轉時瀏覽器多久沒收資料就當作已經離開(例如暫停)
const STALL: Duration = Duration::from_secs(60);

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static FAV_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Station {
    /// Radio Browser 的 stationuuid
    pub id: String,
    pub name: String,
    /// 串流網址(已經解開 .pls / .m3u)
    pub url: String,
    #[serde(default)]
    pub favicon: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub country: String,
    #[serde(default)]
    pub countrycode: String,
    #[serde(default)]
    pub tags: String,
    #[serde(default)]
    pub codec: String,
    #[serde(default)]
    pub bitrate: u32,
    #[serde(default)]
    pub hls: bool,
}

/// Radio Browser 回傳的格式(只取用得到的欄位)
#[derive(Deserialize)]
struct RbStation {
    stationuuid: String,
    name: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    url_resolved: String,
    #[serde(default)]
    favicon: String,
    #[serde(default)]
    homepage: String,
    #[serde(default)]
    country: String,
    #[serde(default)]
    countrycode: String,
    #[serde(default)]
    tags: String,
    #[serde(default)]
    codec: String,
    #[serde(default)]
    bitrate: u32,
    #[serde(default)]
    hls: u8,
}

impl From<RbStation> for Station {
    fn from(s: RbStation) -> Self {
        let url = if s.url_resolved.is_empty() { s.url } else { s.url_resolved };
        Self {
            id: s.stationuuid,
            name: s.name.trim().to_string(),
            url,
            favicon: s.favicon,
            homepage: s.homepage,
            country: s.country,
            countrycode: s.countrycode,
            tags: s.tags,
            codec: s.codec,
            bitrate: s.bitrate,
            hls: s.hls != 0,
        }
    }
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .user_agent(concat!("cng6/", env!("CARGO_PKG_VERSION")))
        .build()
        .new_agent()
}

/// 問 Radio Browser(依序試每台伺服器)
fn rb_get<T: serde::de::DeserializeOwned>(path: &str, query: &[(&str, String)]) -> Result<T, String> {
    let agent = agent(Duration::from_secs(12));
    let mut last = String::new();
    for server in SERVERS {
        let res = agent
            .get(format!("{server}{path}"))
            .query_pairs(query.iter().map(|(k, v)| (*k, v.as_str())))
            .call()
            .and_then(|mut r| r.body_mut().with_config().limit(8 << 20).read_json::<T>());
        match res {
            Ok(v) => return Ok(v),
            Err(e) => last = e.to_string(),
        }
    }
    Err(format!("電台目錄連不上: {last}"))
}

#[derive(Deserialize, Default)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    country: String,
    #[serde(default)]
    tag: String,
}

/// 搜尋條件 → Radio Browser 的參數; 都沒填時是台灣最熱門的
fn search_params(q: &SearchQuery) -> Vec<(&'static str, String)> {
    let name = q.q.trim();
    let tag = q.tag.trim();
    let mut country = q.country.trim().to_ascii_uppercase();
    if name.is_empty() && tag.is_empty() && country.is_empty() {
        country = "TW".into();
    }
    let mut p = vec![
        ("hidebroken", "true".to_string()),
        ("order", "clickcount".to_string()),
        ("reverse", "true".to_string()),
        ("limit", "120".to_string()),
    ];
    if !name.is_empty() {
        p.push(("name", name.to_string()));
    }
    if !tag.is_empty() {
        p.push(("tag", tag.to_lowercase()));
    }
    if country.len() == 2 && country.chars().all(|c| c.is_ascii_alphabetic()) {
        p.push(("countrycode", country));
    }
    p
}

/// 同一個串流網址只留一台(目錄裡常有重複登記的)
fn dedupe(list: Vec<Station>) -> Vec<Station> {
    let mut seen = std::collections::HashSet::new();
    list.into_iter().filter(|s| !s.url.is_empty() && seen.insert(s.url.trim_end_matches('/').to_string())).collect()
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

pub async fn search(Query(q): Query<SearchQuery>) -> Response {
    let params = search_params(&q);
    let res = tokio::task::spawn_blocking(move || rb_get::<Vec<RbStation>>("/json/stations/search", &params)).await;
    match res {
        Ok(Ok(list)) => {
            let list = dedupe(list.into_iter().map(Station::from).collect());
            ([(header::CACHE_CONTROL, "no-store")], Json(list)).into_response()
        }
        Ok(Err(e)) => err(StatusCode::BAD_GATEWAY, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
pub struct IdQuery {
    id: String,
}

pub async fn click(Query(q): Query<IdQuery>) -> Response {
    // 只接受 uuid 的字元, 背景送出, 失敗也沒關係
    if q.id.is_empty() || q.id.len() > 64 || !q.id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return StatusCode::BAD_REQUEST.into_response();
    }
    tokio::task::spawn_blocking(move || {
        let _ = rb_get::<serde_json::Value>(&format!("/json/url/{}", q.id), &[]);
    });
    StatusCode::NO_CONTENT.into_response()
}

// ---------------------------------------------------------------- 我的最愛

fn load_favorites() -> Vec<Station> {
    std::fs::read_to_string(FAVORITES).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_favorites(list: &[Station]) -> Result<(), String> {
    let _ = std::fs::create_dir_all(crate::paths::DATA_DIR);
    let tmp = format!("{FAVORITES}.tmp");
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("無法寫入 {FAVORITES}: {e}"))?;
    std::fs::rename(&tmp, FAVORITES).map_err(|e| format!("無法寫入 {FAVORITES}: {e}"))
}

pub async fn favorites() -> Response {
    let list = tokio::task::spawn_blocking(|| {
        let _g = FAV_LOCK.lock().unwrap();
        load_favorites()
    })
    .await
    .unwrap_or_default();
    ([(header::CACHE_CONTROL, "no-store")], Json(list)).into_response()
}

pub async fn set_favorites(Json(list): Json<Vec<Station>>) -> Response {
    if list.len() > MAX_FAVORITES {
        return err(StatusCode::BAD_REQUEST, format!("我的最愛最多 {MAX_FAVORITES} 台"));
    }
    if let Some(s) = list.iter().find(|s| s.name.trim().is_empty() || check_url(&s.url).is_err()) {
        return err(StatusCode::BAD_REQUEST, format!("電台資料不完整: {}", s.name));
    }
    let res = tokio::task::spawn_blocking(move || {
        let _g = FAV_LOCK.lock().unwrap();
        save_favorites(&list).map(|()| list)
    })
    .await;
    match res {
        Ok(Ok(list)) => Json(list).into_response(),
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ---------------------------------------------------------------- 網址檢查

/// 網址裡的主機名稱(不含 port); 只接受 http / https, 不接受帳號密碼
fn url_host(url: &str) -> Result<(&str, u16), String> {
    if url.len() > 2048 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("網址不合法".into());
    }
    let (rest, port) = if let Some(r) = url.strip_prefix("http://") {
        (r, 80)
    } else if let Some(r) = url.strip_prefix("https://") {
        (r, 443)
    } else {
        return Err("只支援 http / https 的電台".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("網址不合法".into());
    }
    // [IPv6]:port 或 host:port
    if let Some(v6) = authority.strip_prefix('[') {
        let (host, tail) = v6.split_once(']').ok_or("網址不合法")?;
        let port = tail.strip_prefix(':').map_or(Ok(port), str::parse).map_err(|_| "網址不合法")?;
        return Ok((host, port));
    }
    match authority.rsplit_once(':') {
        Some((host, p)) => Ok((host, p.parse().map_err(|_| "網址不合法")?)),
        None => Ok((authority, port)),
    }
}

/// 本機、區網、保留位址: 中轉不連這些(避免被拿來存取內部的服務)
fn is_internal(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                // 100.64.0.0/10 (CGNAT、Tailscale)
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_internal(IpAddr::V4(v4));
            }
            let s = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // 唯一本地位址
                || (s[0] & 0xffc0) == 0xfe80 // 鏈路本地位址
        }
    }
}

/// 可以由這台機器去連的電台網址(會查 DNS, 要在 blocking thread 呼叫)
fn check_url(url: &str) -> Result<(), String> {
    let (host, port) = url_host(url)?;
    let addrs: Vec<IpAddr> =
        (host, port).to_socket_addrs().map_err(|e| format!("找不到 {host}: {e}"))?.map(|a| a.ip()).collect();
    if addrs.is_empty() {
        return Err(format!("找不到 {host}"));
    }
    if addrs.iter().any(|ip| is_internal(*ip)) {
        return Err("不能連到本機或區網的位址".into());
    }
    Ok(())
}

// ---------------------------------------------------------------- 中轉

#[derive(Deserialize)]
pub struct UrlQuery {
    url: String,
}

/// 結束時把同時中轉的數量減回去
struct Slot;

impl Slot {
    fn take() -> Option<Self> {
        let n = ACTIVE.fetch_add(1, Ordering::SeqCst);
        if n >= MAX_STREAMS {
            ACTIVE.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

fn ffmpeg_args(url: &str) -> Vec<String> {
    [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        // 只准連網路(不能讀本機檔案)
        "-protocol_whitelist",
        "http,https,tcp,tls,crypto",
        "-user_agent",
        "Mozilla/5.0 (cng6 radio)",
        // 網路斷掉時重新連線; 15 秒沒資料就放棄
        "-reconnect",
        "1",
        "-reconnect_streamed",
        "1",
        "-reconnect_delay_max",
        "5",
        "-rw_timeout",
        "15000000",
        "-i",
        url,
        "-vn",
        "-ac",
        "2",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-f",
        "mp3",
        "pipe:1",
    ]
    .iter()
    .map(ToString::to_string)
    .collect()
}

/// 送一段給瀏覽器; 瀏覽器已經離開, 或 [`STALL`] 這麼久都收不下(暫停)時回傳 false
fn send_or_stall(tx: &tokio::sync::mpsc::Sender<Result<Bytes, std::io::Error>>, data: Bytes) -> bool {
    use tokio::sync::mpsc::error::TrySendError;
    let start = std::time::Instant::now();
    let mut item = Ok(data);
    loop {
        match tx.try_send(item) {
            Ok(()) => return true,
            Err(TrySendError::Closed(_)) => return false,
            Err(TrySendError::Full(back)) => {
                if start.elapsed() > STALL {
                    return false;
                }
                item = back;
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
}

pub async fn stream(Query(q): Query<UrlQuery>) -> Response {
    let Some(slot) = Slot::take() else {
        return err(StatusCode::SERVICE_UNAVAILABLE, format!("同時最多中轉 {MAX_STREAMS} 個電台"));
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    // 先等到第一段聲音才回應: 連不上時可以直接回錯誤, 瀏覽器那邊才知道
    let started = tokio::task::spawn_blocking(move || -> Result<(), String> {
        check_url(&q.url)?;
        let mut child = Command::new("ffmpeg")
            .args(ffmpeg_args(&q.url))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("無法執行 ffmpeg: {e}"))?;
        let mut out = child.stdout.take().ok_or("ffmpeg 沒有輸出")?;
        let mut buf = vec![0u8; 16 * 1024];
        let n = out.read(&mut buf).unwrap_or(0);
        if n == 0 {
            let _ = child.kill();
            let mut msg = String::new();
            if let Some(mut e) = child.stderr.take() {
                let _ = e.read_to_string(&mut msg);
            }
            let _ = child.wait();
            let line = msg.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("沒有聲音資料");
            return Err(format!("電台無法播放: {line}"));
        }
        let first = Bytes::copy_from_slice(&buf[..n]);
        std::thread::spawn(move || {
            let _slot = slot;
            let mut chunk = Some(first);
            loop {
                let data = match chunk.take() {
                    Some(d) => d,
                    None => match out.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => Bytes::copy_from_slice(&buf[..n]),
                    },
                };
                // 瀏覽器離開(關掉、換台)或太久沒收資料(例如暫停): 結束 ffmpeg
                if !send_or_stall(&tx, data) {
                    break;
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        });
        Ok(())
    })
    .await;
    match started {
        Ok(Ok(())) => (
            [(header::CONTENT_TYPE, "audio/mpeg"), (header::CACHE_CONTROL, "no-store")],
            Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
        )
            .into_response(),
        Ok(Err(e)) => err(StatusCode::BAD_GATEWAY, e),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

// ---------------------------------------------------------------- 正在播的歌名

/// ICY 資訊裡的 `StreamTitle='...';`
fn parse_stream_title(meta: &[u8]) -> Option<String> {
    let text = match std::str::from_utf8(meta) {
        Ok(s) => s.to_string(),
        // 台灣的電台有些用 Big5
        Err(_) => encoding_rs::BIG5.decode(meta).0.into_owned(),
    };
    let start = text.find("StreamTitle='")? + "StreamTitle='".len();
    let rest = &text[start..];
    let end = rest.find("';").unwrap_or_else(|| rest.rfind('\'').unwrap_or(rest.len()));
    let title = rest[..end].trim().trim_matches('\0').trim();
    (!title.is_empty() && title != "-").then(|| title.to_string())
}

fn now_playing(url: &str) -> Result<Option<String>, String> {
    check_url(url)?;
    let mut res =
        agent(Duration::from_secs(10)).get(url).header("Icy-MetaData", "1").call().map_err(|e| e.to_string())?;
    let Some(metaint) = res
        .headers()
        .get("icy-metaint")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|n| (1..=512 * 1024).contains(n))
    else {
        return Ok(None);
    };
    let mut r = res.body_mut().with_config().limit(metaint + 4096 + 1).reader();
    std::io::copy(&mut (&mut r).take(metaint), &mut std::io::sink()).map_err(|e| e.to_string())?;
    let mut len = [0u8; 1];
    r.read_exact(&mut len).map_err(|e| e.to_string())?;
    let mut meta = vec![0u8; usize::from(len[0]) * 16];
    r.read_exact(&mut meta).map_err(|e| e.to_string())?;
    Ok(parse_stream_title(&meta))
}

pub async fn now(Query(q): Query<UrlQuery>) -> Response {
    let res = tokio::task::spawn_blocking(move || now_playing(&q.url)).await;
    let title = match res {
        Ok(Ok(t)) => t,
        _ => None,
    };
    ([(header::CACHE_CONTROL, "no-store")], Json(serde_json::json!({ "title": title }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_search_is_taiwan() {
        let p = search_params(&SearchQuery::default());
        assert!(p.contains(&("countrycode", "TW".to_string())));
        let p = search_params(&SearchQuery { q: "jazz fm".into(), ..Default::default() });
        assert!(p.contains(&("name", "jazz fm".to_string())));
        assert!(!p.iter().any(|(k, _)| *k == "countrycode"));
        let p = search_params(&SearchQuery { country: "jp".into(), tag: "Jazz".into(), ..Default::default() });
        assert!(p.contains(&("countrycode", "JP".to_string())));
        assert!(p.contains(&("tag", "jazz".to_string())));
    }

    #[test]
    fn hosts() {
        assert_eq!(url_host("https://n03.rcs.revma.com/78fm9wyy2tzuv").unwrap(), ("n03.rcs.revma.com", 443));
        assert_eq!(url_host("http://202.39.43.67:1935/live/x.m3u8").unwrap(), ("202.39.43.67", 1935));
        assert_eq!(url_host("http://[2001:db8::1]:8000/s").unwrap(), ("2001:db8::1", 8000));
        assert!(url_host("file:///etc/passwd").is_err());
        assert!(url_host("http://user:pw@example.com/").is_err());
        assert!(url_host("http:///x").is_err());
        assert!(url_host("http://a b/").is_err());
    }

    #[test]
    fn internal_addresses() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.5",
            "172.16.0.1",
            "169.254.1.1",
            "100.100.1.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:192.168.1.1",
        ] {
            assert!(is_internal(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "202.39.43.67", "2001:4860::8888"] {
            assert!(!is_internal(ip.parse().unwrap()), "{ip}");
        }
        assert!(check_url("http://127.0.0.1:9760/").is_err());
        assert!(check_url("http://localhost/").is_err());
    }

    #[test]
    fn stream_titles() {
        assert_eq!(parse_stream_title(b"StreamTitle='Artist - Song';StreamUrl='';\0\0"), Some("Artist - Song".into()));
        assert_eq!(parse_stream_title(b"StreamTitle='';\0"), None);
        assert_eq!(parse_stream_title(b"nothing"), None);
        // Big5 的「周杰倫」
        let mut b = b"StreamTitle='".to_vec();
        b.extend(encoding_rs::BIG5.encode("周杰倫 - 晴天").0.iter());
        b.extend(b"';");
        assert_eq!(parse_stream_title(&b), Some("周杰倫 - 晴天".into()));
    }

    #[test]
    fn duplicates_removed() {
        let s = |id: &str, url: &str| Station {
            id: id.into(),
            name: id.into(),
            url: url.into(),
            favicon: String::new(),
            homepage: String::new(),
            country: String::new(),
            countrycode: String::new(),
            tags: String::new(),
            codec: String::new(),
            bitrate: 0,
            hls: false,
        };
        let out = dedupe(vec![s("a", "https://x/s"), s("b", "https://x/s/"), s("c", ""), s("d", "https://y/s")]);
        assert_eq!(out.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["a", "d"]);
    }
}
