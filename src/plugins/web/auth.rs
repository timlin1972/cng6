//! 外部連線的登入。
//!
//! 哪些連線要登入:
//! - 公開入口(只聽 127.0.0.1 的 `public_port`, 給 Tailscale Funnel 轉進來): 一律要
//! - 一般 port: 來源不是 Tailscale 網段(100.64.0.0/10、fd7a:115c:a1e0::/48)也不是本機的(例如區網), 或是
//!   帶有 Funnel 標記(`Tailscale-Funnel-Request`)的請求
//!
//! Tailnet 裡的裝置和本機照舊免登入。密碼用 PBKDF2 存雜湊; 登入後發一個隨機的 session cookie
//! (檔案裡只存它的 SHA-256)。登入失敗有次數限制。

use std::collections::HashMap;
use std::net::IpAddr;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Form;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use ring::rand::{SecureRandom, SystemRandom};
use ring::{digest, pbkdf2};
use serde::{Deserialize, Serialize};

use super::server::{Peer, PeerAddr};

const FILE: &str = crate::data_path!("web-auth.json");
const COOKIE: &str = "cng6_session";
/// 登入維持 30 天
const SESSION_SECS: u64 = 30 * 24 * 3600;
const MAX_SESSIONS: usize = 50;
pub const MIN_PASSWORD: usize = 8;
const ITERATIONS: u32 = 210_000;
/// 同一個來源 15 分鐘內最多錯 5 次; 所有來源加起來最多 20 次, 超過就暫停登入
const WINDOW: Duration = Duration::from_mins(15);
const MAX_FAIL_PER_IP: u32 = 5;
const MAX_FAIL_TOTAL: u32 = 20;

#[derive(Serialize, Deserialize, Default)]
struct Store {
    /// PBKDF2-HMAC-SHA256 的 salt / 雜湊(hex), 沒設定密碼時是空的
    #[serde(default)]
    salt: String,
    #[serde(default)]
    hash: String,
    #[serde(default)]
    sessions: Vec<Session>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Session {
    /// token 的 SHA-256(hex)
    id: String,
    created: u64,
    #[serde(default)]
    ip: String,
    #[serde(default)]
    agent: String,
}

#[derive(Default)]
struct Fails {
    per_ip: HashMap<String, (u32, Instant)>,
    total: Option<(u32, Instant)>,
}

/// 登入狀態, web plugin 與伺服器共用
#[derive(Clone)]
pub struct Shared {
    store: Arc<Mutex<Store>>,
    fails: Arc<Mutex<Fails>>,
}

/// 每個連線的資訊: 是不是從公開入口進來的
#[derive(Clone, Copy)]
pub struct Entry {
    pub public: bool,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

fn sha256(s: &str) -> String {
    hex(digest::digest(&digest::SHA256, s.as_bytes()).as_ref())
}

fn iterations() -> NonZeroU32 {
    NonZeroU32::new(ITERATIONS).unwrap_or(NonZeroU32::MIN)
}

/// 來源是 Tailnet 或本機
pub fn trusted_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback() || (o[0] == 100 && (64..128).contains(&o[1]))
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback() || (s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0)
        }
    }
}

impl Shared {
    pub fn load() -> Self {
        let store = std::fs::read_to_string(FILE).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self { store: Arc::new(Mutex::new(store)), fails: Arc::default() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn save(store: &Store) -> Result<(), String> {
        let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
        if let Some(dir) = std::path::Path::new(FILE).parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = format!("{FILE}.tmp");
        std::fs::write(&tmp, json).map_err(|e| format!("無法寫入 {tmp}: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, FILE).map_err(|e| format!("無法寫入 {FILE}: {e}"))
    }

    pub fn has_password(&self) -> bool {
        !self.lock().hash.is_empty()
    }

    pub fn session_count(&self) -> usize {
        let cutoff = now().saturating_sub(SESSION_SECS);
        self.lock().sessions.iter().filter(|s| s.created > cutoff).count()
    }

    /// 設定新密碼(所有已登入的裝置都要重新登入)
    pub fn set_password(&self, password: &str) -> Result<(), String> {
        if password.chars().count() < MIN_PASSWORD {
            return Err(format!("密碼至少要 {MIN_PASSWORD} 個字"));
        }
        let mut salt = [0u8; 16];
        SystemRandom::new().fill(&mut salt).map_err(|_| "無法產生亂數".to_string())?;
        let mut out = [0u8; digest::SHA256_OUTPUT_LEN];
        pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, iterations(), &salt, password.as_bytes(), &mut out);
        let mut st = self.lock();
        st.salt = hex(&salt);
        st.hash = hex(&out);
        st.sessions.clear();
        Self::save(&st)
    }

    /// 清除密碼: 外部連線全部擋掉
    pub fn clear_password(&self) -> Result<(), String> {
        let mut st = self.lock();
        st.salt.clear();
        st.hash.clear();
        st.sessions.clear();
        Self::save(&st)
    }

    /// 登出所有裝置
    pub fn logout_all(&self) -> Result<usize, String> {
        let mut st = self.lock();
        let n = st.sessions.len();
        st.sessions.clear();
        Self::save(&st)?;
        Ok(n)
    }

    fn check_password(&self, password: &str) -> bool {
        let (salt, hash) = {
            let st = self.lock();
            (unhex(&st.salt), unhex(&st.hash))
        };
        let (Some(salt), Some(hash)) = (salt, hash) else {
            return false;
        };
        !hash.is_empty()
            && pbkdf2::verify(pbkdf2::PBKDF2_HMAC_SHA256, iterations(), &salt, password.as_bytes(), &hash).is_ok()
    }

    fn valid_session(&self, token: &str) -> bool {
        if token.len() != 64 {
            return false;
        }
        let id = sha256(token);
        let cutoff = now().saturating_sub(SESSION_SECS);
        self.lock().sessions.iter().any(|s| s.id == id && s.created > cutoff)
    }

    fn new_session(&self, ip: &str, agent: &str) -> Result<String, String> {
        let mut raw = [0u8; 32];
        SystemRandom::new().fill(&mut raw).map_err(|_| "無法產生亂數".to_string())?;
        let token = hex(&raw);
        let mut st = self.lock();
        let cutoff = now().saturating_sub(SESSION_SECS);
        st.sessions.retain(|s| s.created > cutoff);
        if st.sessions.len() >= MAX_SESSIONS {
            st.sessions.remove(0);
        }
        st.sessions.push(Session {
            id: sha256(&token),
            created: now(),
            ip: ip.to_string(),
            agent: agent.chars().take(200).collect(),
        });
        Self::save(&st)?;
        Ok(token)
    }

    fn end_session(&self, token: &str) {
        let id = sha256(token);
        let mut st = self.lock();
        let before = st.sessions.len();
        st.sessions.retain(|s| s.id != id);
        if st.sessions.len() != before {
            let _ = Self::save(&st);
        }
    }

    /// 這個來源現在可以嘗試登入嗎(失敗太多次時要等)
    fn blocked(&self, ip: &str) -> bool {
        let mut f = self.fails.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        f.per_ip.retain(|_, (_, t)| t.elapsed() < WINDOW);
        if f.total.is_some_and(|(_, t)| t.elapsed() >= WINDOW) {
            f.total = None;
        }
        f.total.is_some_and(|(n, _)| n >= MAX_FAIL_TOTAL)
            || f.per_ip.get(ip).is_some_and(|(n, _)| *n >= MAX_FAIL_PER_IP)
    }

    fn failed(&self, ip: &str) {
        let mut f = self.fails.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        f.per_ip.entry(ip.to_string()).or_insert((0, Instant::now())).0 += 1;
        f.total.get_or_insert((0, Instant::now())).0 += 1;
    }

    fn succeeded(&self, ip: &str) {
        let mut f = self.fails.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        f.per_ip.remove(ip);
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == COOKIE)
        .map(|(_, v)| v.to_string())
}

/// 真正的來源 IP: 從公開入口進來時是 Tailscale 轉過來的, 取 X-Forwarded-For 最後一個(Tailscale 加的)
fn client_ip(entry: Entry, peer: &PeerAddr, headers: &HeaderMap) -> String {
    let fwd = header_str(headers, "x-forwarded-for").and_then(|v| v.rsplit(',').next()).map(str::trim);
    match (entry.public, fwd, peer) {
        (true, Some(ip), _) if !ip.is_empty() => ip.to_string(),
        (_, _, p) => p.ip(),
    }
}

/// 這個請求需要登入嗎
fn needs_login(entry: Entry, peer: &PeerAddr, headers: &HeaderMap) -> bool {
    if entry.public || headers.contains_key("tailscale-funnel-request") {
        return true;
    }
    match peer {
        PeerAddr::Tcp(addr) => !trusted_ip(addr.ip()),
        PeerAddr::Cluster(_) => false,
    }
}

/// 不用登入也可以拿的東西(登入頁要用的圖示)
fn open_path(path: &str) -> bool {
    matches!(
        path,
        "/login"
            | "/favicon.svg"
            | "/favicon.ico"
            | "/apple-touch-icon.png"
            | "/manifest.webmanifest"
            | "/carrier.webmanifest"
    ) || path.starts_with("/icons/")
}

/// 只能轉到本站的路徑
fn safe_next(next: Option<&str>) -> String {
    match next {
        Some(n) if n.starts_with('/') && !n.starts_with("//") && !n.contains('\\') && !n.starts_with("/login") => {
            n.to_string()
        }
        _ => "/".to_string(),
    }
}

/// 網頁問「這次是不是登入進來的」(是的話顯示登出按鈕)
const ME: &str = "/api/auth/me";

/// middleware: 需要登入卻沒有登入時, 網頁顯示登入頁, API 回 401
pub async fn guard(State(auth): State<Shared>, req: Request, next: Next) -> Response {
    let entry = req.extensions().get::<Entry>().copied().unwrap_or(Entry { public: true });
    let Some(Peer(peer)) = req.extensions().get::<Peer>().cloned() else {
        return (StatusCode::FORBIDDEN, "403 Forbidden").into_response();
    };
    let headers = req.headers();
    if !needs_login(entry, &peer, headers) {
        // 免登入的連線(Tailnet、本機): 網頁不顯示登出
        if req.uri().path() == ME {
            return axum::Json(serde_json::json!({ "login": false })).into_response();
        }
        return next.run(req).await;
    }
    if open_path(req.uri().path()) {
        return next.run(req).await;
    }
    if cookie(headers).is_some_and(|t| auth.valid_session(&t)) {
        match req.uri().path() {
            "/logout" => return logout(&auth, headers),
            ME => return axum::Json(serde_json::json!({ "login": true })).into_response(),
            _ => return next.run(req).await,
        }
    }
    let path = req.uri().path();
    if path.starts_with("/api/") || req.method() != Method::GET {
        return (StatusCode::UNAUTHORIZED, [(header::HeaderName::from_static("x-cng6-login"), "1")], "需要登入")
            .into_response();
    }
    let next_url = req.uri().path_and_query().map_or("/", |p| p.as_str()).to_string();
    login_page(StatusCode::UNAUTHORIZED, &auth, &safe_next(Some(&next_url)), None)
}

fn logout(auth: &Shared, headers: &HeaderMap) -> Response {
    if let Some(t) = cookie(headers) {
        auth.end_session(&t);
    }
    let clear = format!("{COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict");
    ([(header::SET_COOKIE, clear)], Redirect::to("/login")).into_response()
}

#[derive(Deserialize)]
pub struct LoginForm {
    #[serde(default)]
    password: String,
    #[serde(default)]
    next: String,
}

/// `GET /login`
pub async fn login_get(
    State(auth): State<Shared>,
    axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>,
) -> Response {
    login_page(StatusCode::OK, &auth, &safe_next(q.get("next").map(String::as_str)), None)
}

/// `POST /login`: 表單送出密碼
pub async fn login_post(
    State(auth): State<Shared>,
    axum::extract::Extension(entry): axum::extract::Extension<Entry>,
    axum::extract::Extension(Peer(peer)): axum::extract::Extension<Peer>,
    headers: HeaderMap,
    Form(form): Form<LoginForm>,
) -> Response {
    let next = safe_next(Some(&form.next));
    let ip = client_ip(entry, &peer, &headers);
    if !auth.has_password() {
        return login_page(StatusCode::FORBIDDEN, &auth, &next, None);
    }
    if auth.blocked(&ip) {
        return login_page(StatusCode::TOO_MANY_REQUESTS, &auth, &next, Some("嘗試太多次, 請 15 分鐘後再試"));
    }
    let ok = {
        let auth = auth.clone();
        let pw = form.password.clone();
        tokio::task::spawn_blocking(move || auth.check_password(&pw)).await.unwrap_or(false)
    };
    if !ok {
        auth.failed(&ip);
        tokio::time::sleep(Duration::from_secs(1)).await;
        return login_page(StatusCode::UNAUTHORIZED, &auth, &next, Some("密碼不對"));
    }
    auth.succeeded(&ip);
    let agent = header_str(&headers, "user-agent").unwrap_or("");
    match auth.new_session(&ip, agent) {
        Ok(token) => {
            let set = format!("{COOKIE}={token}; Path=/; Max-Age={SESSION_SECS}; HttpOnly; Secure; SameSite=Strict");
            // 303: 送出表單後用 GET 開首頁
            ([(header::SET_COOKIE, set)], Redirect::to(&next)).into_response()
        }
        Err(e) => login_page(StatusCode::INTERNAL_SERVER_ERROR, &auth, &next, Some(&e)),
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

fn login_page(status: StatusCode, auth: &Shared, next: &str, error: Option<&str>) -> Response {
    let body = if auth.has_password() {
        let err = error.map(|e| format!(r#"<p class="err">{}</p>"#, escape(e))).unwrap_or_default();
        format!(
            r#"<form method="post" action="/login">
<input type="hidden" name="next" value="{}">
<input type="password" name="password" placeholder="密碼" autocomplete="current-password" autofocus required>
{err}<button type="submit">登入</button>
</form>"#,
            escape(next)
        )
    } else {
        r#"<p class="msg">還沒有設定外部連線的密碼。<br>請在 cng6 輸入 <code>web password 新密碼</code> 設定。</p>"#
            .to_string()
    };
    let html = format!(
        r#"<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>登入 · CNG6</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
:root{{color-scheme:light dark}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif;
background:radial-gradient(circle at 30% 20%,#3b5bdb33,transparent 60%),#0f1220;color:#e8eaf2}}
.box{{width:min(320px,86vw);padding:32px 28px;border-radius:18px;background:#1a1e30;box-shadow:0 20px 60px #0008;text-align:center}}
img{{width:64px;height:64px}}
h1{{font-size:20px;margin:12px 0 20px;font-weight:600}}
input{{box-sizing:border-box;width:100%;padding:12px 14px;border-radius:10px;border:1px solid #39405c;background:#0f1220;color:inherit;font:inherit}}
input:focus{{outline:2px solid #5c7cfa;border-color:transparent}}
button{{width:100%;margin-top:14px;padding:12px;border:0;border-radius:10px;background:#3b5bdb;color:#fff;font:inherit;font-weight:600;cursor:pointer}}
button:hover{{background:#4c6ef5}}
.err{{color:#ff8787;margin:10px 0 0;font-size:14px}}
.msg{{color:#adb5bd;font-size:14px}}
code{{background:#0f1220;padding:2px 6px;border-radius:6px}}
</style></head><body><div class="box">
<img src="/favicon.svg" alt="">
<h1>CNG6</h1>
{body}
</div></body></html>"#
    );
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::HeaderName::from_static("x-frame-options"), "DENY"),
        ],
        html,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;

    fn tcp(ip: &str) -> PeerAddr {
        PeerAddr::Tcp(SocketAddr::new(ip.parse().unwrap(), 1234))
    }

    #[test]
    fn who_needs_login() {
        let main = Entry { public: false };
        let public = Entry { public: true };
        let none = HeaderMap::new();
        assert!(!needs_login(main, &tcp("100.100.1.61"), &none));
        assert!(!needs_login(main, &tcp("127.0.0.1"), &none));
        assert!(!needs_login(main, &tcp("fd7a:115c:a1e0::1"), &none));
        assert!(needs_login(main, &tcp("192.168.1.20"), &none));
        assert!(needs_login(main, &tcp("100.128.0.1"), &none));
        assert!(needs_login(main, &tcp("8.8.8.8"), &none));
        assert!(needs_login(public, &tcp("127.0.0.1"), &none));
        let mut funnel = HeaderMap::new();
        funnel.insert("tailscale-funnel-request", "?1".parse().unwrap());
        assert!(needs_login(main, &tcp("127.0.0.1"), &funnel));
        assert!(!needs_login(main, &PeerAddr::Cluster("pc".into()), &none));
    }

    #[test]
    fn next_stays_on_site() {
        assert_eq!(safe_next(Some("/?app=mail")), "/?app=mail");
        assert_eq!(safe_next(Some("//evil.com/")), "/");
        assert_eq!(safe_next(Some("https://evil.com/")), "/");
        assert_eq!(safe_next(Some("/\\evil.com")), "/");
        assert_eq!(safe_next(Some("/login?next=/")), "/");
        assert_eq!(safe_next(None), "/");
    }

    #[test]
    fn reads_cookie_and_forwarded_ip() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "a=1; cng6_session=abc; b=2".parse().unwrap());
        assert_eq!(cookie(&h).as_deref(), Some("abc"));
        h.insert("x-forwarded-for", "1.2.3.4, 5.6.7.8".parse().unwrap());
        assert_eq!(client_ip(Entry { public: true }, &tcp("127.0.0.1"), &h), "5.6.7.8");
        assert_eq!(client_ip(Entry { public: false }, &tcp("192.168.1.2"), &h), "192.168.1.2");
    }

    #[test]
    fn hex_round_trip() {
        assert_eq!(unhex(&hex(&[0, 15, 255])), Some(vec![0, 15, 255]));
        assert_eq!(unhex("abc"), None);
        assert_eq!(sha256("").len(), 64);
    }
}
