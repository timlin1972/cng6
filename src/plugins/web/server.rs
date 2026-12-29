//! Web 伺服器本體: 在獨立的 thread 跑 tokio runtime。
//!
//! https 模式下同一個 port 同時接受 https 與 http: 每個連線先偷看第一個 byte,
//! TLS 握手(0x16)就走 https, 否則當成 http 並轉址到 `https://` 同一個位址。

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::extract::{Extension, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{any, get, post, put};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::CryptoProvider;
use tokio_rustls::rustls::crypto::ring;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::server::{ClientHello, ResolvesServerCert};
use tokio_rustls::rustls::sign::CertifiedKey;

use super::auth::Entry;
use super::books_api::{self, BooksState};
use super::calendar_api;
use super::claude_api;
use super::cli_api;
use super::cluster_api;
use super::docs_api;
use super::drop_api;
use super::files_api::{self, FilesState};
use super::invoice_api;
use super::items_api;
use super::mail_api;
use super::music_api;
use super::notes_api;
use super::page::{detect_device, render_page};
use super::photos_api;
use super::radio_api;
use super::search_api;
use super::sysmon::{self, SysMon};
use super::term_api;
use super::todo_api;
use super::video_api;
use super::wallpaper_api::{self, WpState};
use super::weather_api;
use super::worldclock_api;
use crate::plugins::{
    books, cluster, files, invoice, mail, music, notes, photos, terminal, todo, update, video, wallpaper, weather,
    worldclock,
};
use crate::remote;

/// 啟動伺服器需要的設定
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub port: u16,
    pub https: bool,
    pub cert: PathBuf,
    pub key: PathBuf,
    /// 公開入口(只聽 127.0.0.1, 給 Tailscale Funnel 轉進來, 一律要登入), 0 = 不開
    pub public_port: u16,
}

/// 執行中的伺服器, `stop()` 或 drop 時關閉
pub struct Handle {
    shutdown: Option<oneshot::Sender<()>>,
    thread: Option<JoinHandle<()>>,
}

impl Handle {
    pub fn stop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 連線來源(每個連線放進 request extension)
#[derive(Clone)]
pub struct Peer(pub PeerAddr);

#[derive(Clone, Debug)]
pub enum PeerAddr {
    /// 一般的網路連線
    Tcp(SocketAddr),
    /// 透過 cluster 從另一台機器轉過來的請求(機器名稱)
    Cluster(String),
}

impl PeerAddr {
    /// 記錄用的來源: IP 或 `cluster:<名稱>`
    pub fn ip(&self) -> String {
        match self {
            PeerAddr::Tcp(a) => a.ip().to_string(),
            PeerAddr::Cluster(name) => format!("cluster:{name}"),
        }
    }
}

#[derive(Clone)]
struct AppState {
    log: Sender<String>,
    port: u16,
    /// 網頁 CLI 的請求交給主迴圈
    remote: remote::Sender,
    services: Services,
}

/// 其他 plugin 和網頁伺服器共用的狀態; 新的 plugin 需要網頁 API 時加在這裡
#[derive(Clone)]
pub struct Services {
    pub wallpaper: wallpaper::Shared,
    pub music: music::Shared,
    pub video: video::Shared,
    pub docs: crate::plugins::docs::Shared,
    pub items: crate::plugins::items::Shared,
    pub weather: weather::Shared,
    pub worldclock: worldclock::Shared,
    pub books: books::Shared,
    pub files: files::Shared,
    pub cluster: cluster::Shared,
    pub update: update::Shared,
    pub mail: mail::Shared,
    pub terminal: terminal::Shared,
    pub todo: todo::Shared,
    pub calendar: crate::plugins::calendar::Shared,
    pub drop: crate::plugins::drop::Shared,
    pub notes: notes::Shared,
    pub photos: photos::Shared,
    pub invoice: invoice::Shared,
    pub push: super::push::Shared,
    pub ai: crate::plugins::ai::Shared,
    pub oldplace: crate::plugins::oldplace::Shared,
    pub english: crate::plugins::english::Shared,
    pub assets: crate::plugins::assets::Shared,
    pub subs: crate::plugins::subs::Shared,
    pub brief: crate::plugins::brief::Shared,
    pub claude: crate::plugins::claude::Shared,
}

/// 啟動伺服器。成功時回傳 handle 與要顯示的提示訊息。
///
/// 憑證與 port 在這裡同步檢查, 錯誤可以直接回報給 CLI。
pub fn start(
    cfg: &Config,
    log: Sender<String>,
    remote: remote::Sender,
    services: Services,
    auth: super::auth::Shared,
) -> Result<(Handle, Vec<String>), String> {
    let mut notes = Vec::new();
    services.push.set_log(log.clone());
    let tls = if cfg.https {
        if !cfg.cert.exists() && !cfg.key.exists() {
            generate_cert(&cfg.cert, &cfg.key)?;
            notes.push(format!(
                "已產生自簽憑證 {} / {} (瀏覽器第一次連線會顯示不安全警告)",
                cfg.cert.display(),
                cfg.key.display()
            ));
        }
        Some(TlsAcceptor::from(load_tls(&cfg.cert, &cfg.key, log.clone())?))
    } else {
        None
    };

    // 這次啟動的編號: 網頁看到它變了(cng6 或 web 重新啟動過)就重新載入
    SERVER_START.store(
        SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(1),
        std::sync::atomic::Ordering::Relaxed,
    );
    let listener =
        std::net::TcpListener::bind(("0.0.0.0", cfg.port)).map_err(|e| format!("無法使用 port {}: {e}", cfg.port))?;
    listener.set_nonblocking(true).map_err(|e| format!("無法設定 socket: {e}"))?;
    // 公開入口開不起來時一般 port 照常運作, 只提示
    let public = if cfg.public_port == 0 {
        None
    } else {
        match std::net::TcpListener::bind(("127.0.0.1", cfg.public_port)).and_then(|l| {
            l.set_nonblocking(true)?;
            Ok(l)
        }) {
            Ok(l) => {
                notes.push(format!("公開入口 http://127.0.0.1:{} (要登入, 給 Tailscale Funnel 用)", cfg.public_port));
                Some(l)
            }
            Err(e) => {
                notes.push(format!("公開入口 port {} 無法使用: {e}", cfg.public_port));
                None
            }
        }
    };

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("cng6-web")
        .enable_all()
        .build()
        .map_err(|e| format!("無法建立 runtime: {e}"))?;

    let state = AppState { log, port: cfg.port, remote, services };
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let thread = std::thread::spawn(move || {
        rt.block_on(async move {
            let Ok(listener) = TcpListener::from_std(listener) else {
                return;
            };
            let public = public.and_then(|l| TcpListener::from_std(l).ok());
            let app = build_app(&state, auth);
            let public_loop = async {
                match public {
                    Some(l) => public_loop(l, app.clone()).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = accept_loop(listener, tls, state, app.clone()) => {}
                () = public_loop => {}
                _ = shutdown_rx => {}
            }
        });
        // 結束還在處理中的連線
        rt.shutdown_timeout(Duration::from_secs(1));
    });

    Ok((Handle { shutdown: Some(shutdown_tx), thread: Some(thread) }, notes))
}

/// 各 plugin 的網頁 API(不含首頁與系統監控)。
///
/// 也給 cluster 用: 其他機器透過 MQTT 轉過來的請求, 直接在本機交給這個 Router 處理。
pub fn local_api(log: Sender<String>, remote: remote::Sender, services: Services) -> Router {
    let state = AppState { log, port: 0, remote, services };
    let wp = Router::new()
        .route("/api/wallpaper", get(wallpaper_api::info))
        .route("/api/wallpaper/{name}", put(wallpaper_api::upload).delete(wallpaper_api::delete))
        .route("/wallpapers/{name}", get(wallpaper_api::image))
        .layer(DefaultBodyLimit::max(wallpaper_api::MAX_UPLOAD))
        .with_state(WpState { shared: state.services.wallpaper.clone(), log: state.log.clone() });
    let books = Router::new()
        .route("/api/books", get(books_api::list))
        .route("/api/books/{file}", get(books_api::detail))
        .route("/api/books/{file}/progress", put(books_api::save_progress))
        .route("/api/books/upload/{name}", put(books_api::upload))
        .route("/api/books/haodoo", get(books_api::haodoo_index))
        .route("/api/books/haodoo/download", post(books_api::haodoo_download))
        .route("/api/books/haodoo/{m}/{id}", get(books_api::haodoo_volumes))
        .route("/books/res/{file}/{*path}", get(books_api::resource))
        .route("/books/txt/{file}/{n}", get(books_api::txt_chapter))
        .route("/books/page/{file}/{n}", get(books_api::comic_page))
        .route("/books/file/{file}", get(books_api::raw_file))
        .route("/books/cover/{file}", get(books_api::cover))
        .route("/books/fonts/f/{*path}", get(books_api::font_file))
        .route("/books/fonts/{name}", get(books_api::font_css))
        .route("/pdfjs/{*path}", get(super::pdfjs::file))
        .layer(DefaultBodyLimit::max(books_api::MAX_UPLOAD))
        .with_state(BooksState { shared: state.services.books.clone(), log: state.log.clone() });
    let files = Router::new()
        .route("/api/files/roots", get(files_api::roots))
        .route("/api/files/desktop", get(files_api::desktop))
        .route("/api/files/list", get(files_api::list))
        .route("/api/files/usage", get(files_api::usage))
        .route("/api/files/text", get(files_api::read_text).put(files_api::save_text))
        .route("/api/files/op", post(files_api::op))
        .route("/api/files/trash", get(files_api::trash_list))
        .route("/api/files/smb", get(files_api::smb_list).post(files_api::smb_op))
        .route("/files/raw", get(files_api::raw))
        .route("/files/office", get(files_api::office_view))
        .route("/api/files/office", post(files_api::office_prepare))
        .route("/files/zip", get(files_api::zip))
        // 上傳串流寫入檔案, 不限大小
        .route("/api/files/upload", put(files_api::upload).layer(DefaultBodyLimit::disable()))
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .with_state(FilesState { shared: state.services.files.clone(), log: state.log.clone() });
    let mail = Router::new()
        .route("/api/mail", get(mail_api::overview))
        .route("/api/mail/notices", get(mail_api::notices))
        .route("/api/mail/avatar/{domain}", get(mail_api::avatar))
        .route("/api/mail/trust", post(mail_api::trust))
        .route("/api/mail/pdfpw", get(mail_api::pdf_password).post(mail_api::set_pdf_password))
        .route("/api/mail/accounts", post(mail_api::add_account))
        .route("/api/mail/accounts/{name}", axum::routing::delete(mail_api::remove_account))
        .route("/api/mail/a/{acct}/labels", get(mail_api::labels))
        .route("/api/mail/a/{acct}/list", get(mail_api::list))
        .route("/api/mail/a/{acct}/op", post(mail_api::op))
        .route("/api/mail/a/{acct}/empty-trash", post(mail_api::empty_trash))
        .route("/api/mail/a/{acct}/msg/{id}", get(mail_api::message))
        .route("/api/mail/a/{acct}/msg/{id}/body", get(mail_api::body))
        .route("/api/mail/a/{acct}/msg/{id}/part/{n}", get(mail_api::part))
        .with_state(state.services.mail.clone());
    let term = Router::new()
        .route("/api/term", get(term_api::list).post(term_api::open))
        .route("/api/term/{id}", axum::routing::delete(term_api::close))
        .route("/api/term/{id}/out", get(term_api::output))
        .route("/api/term/{id}/in", post(term_api::input))
        .route("/api/term/{id}/resize", post(term_api::resize))
        .route("/xterm/{name}", get(term_api::xterm_file))
        .with_state(state.services.terminal.clone());
    let todo = Router::new()
        .route("/api/todo", get(todo_api::list).post(todo_api::add))
        .route("/api/todo/clear", post(todo_api::clear))
        .route("/api/todo/tags", post(todo_api::add_tag))
        .route("/api/todo/tags/{id}", put(todo_api::update_tag).delete(todo_api::remove_tag))
        .route("/api/todo/{id}", put(todo_api::update).delete(todo_api::remove))
        .with_state(state.services.todo.clone());
    let drop = Router::new()
        .route("/api/drop", get(drop_api::list))
        .route("/api/drop/text", post(drop_api::text))
        .route("/api/drop/clear", post(drop_api::clear))
        // 檔案串流寫入, 不限大小
        .route("/api/drop/file", put(drop_api::file_upload).layer(DefaultBodyLimit::disable()))
        .route("/api/drop/{id}", axum::routing::delete(drop_api::remove))
        .route("/drop/file/{id}", get(drop_api::file))
        .layer(DefaultBodyLimit::max(drop_api_text_limit()))
        .with_state(drop_api::DropState { drop: state.services.drop.clone(), push: state.services.push.clone() });
    let calendar = Router::new()
        .route("/api/calendar", get(calendar_api::list).post(calendar_api::add))
        .route("/api/calendar/subs", post(calendar_api::add_sub))
        .route("/api/calendar/subs/{name}", axum::routing::delete(calendar_api::remove_sub))
        .route("/api/calendar/refresh", post(calendar_api::refresh))
        .route(
            "/api/calendar/google",
            get(calendar_api::google).post(calendar_api::set_google).delete(calendar_api::clear_google),
        )
        .route("/api/calendar/google/script", get(calendar_api::google_script))
        .route("/api/calendar/{id}", put(calendar_api::update).delete(calendar_api::remove))
        .with_state(calendar_api::CalState { cal: state.services.calendar.clone(), todo: state.services.todo.clone() });
    let notes = Router::new()
        .route("/api/notes", get(notes_api::list))
        // 白板最大 8 MB, 包在 JSON 字串裡會變大(跳脫引號)
        .route(
            "/api/notes/file",
            get(notes_api::read)
                .put(notes_api::write)
                .layer(DefaultBodyLimit::max(crate::plugins::notes::MAX_BOARD * 2 + 65536)),
        )
        .route("/api/notes/new", post(notes_api::create))
        .route("/api/notes/rename", post(notes_api::rename))
        .route("/api/notes/delete", post(notes_api::delete))
        .route("/api/notes/pin", post(notes_api::pin))
        .route("/api/notes/backlinks", get(notes_api::backlinks))
        .route(
            "/api/notes/image",
            put(notes_api::save_image).layer(DefaultBodyLimit::max(crate::plugins::notes::MAX_IMAGE + 1024)),
        )
        .route("/notes/image", get(notes_api::image))
        .route("/api/notes/shared", get(notes_api::shared_file))
        .with_state(state.services.notes.clone());
    let photos = Router::new()
        .route("/api/photos", get(photos_api::list))
        .route("/photos/thumb", get(photos_api::thumb))
        .route("/photos/file", get(photos_api::file))
        .route("/api/photos/delete", post(photos_api::delete))
        .route("/api/photos/video", get(photos_api::video_state))
        .route("/photos/video", get(photos_api::video))
        .route("/api/photos/albums", get(photos_api::albums).post(photos_api::album_op))
        .route("/api/photos/dups", get(photos_api::dups).post(photos_api::dups_ignore))
        .route("/photos/leaflet/{name}", get(photos_api::leaflet))
        // 上傳串流寫入檔案, 不限大小(影片可能很大)
        .route("/api/photos/upload", put(photos_api::upload).layer(DefaultBodyLimit::disable()))
        .with_state(state.services.photos.clone());
    // 台北交通: 車站資料(編譯時放進來的)、機捷的官方時刻表
    let transit = Router::new()
        .route("/transit/data.json", get(transit_data))
        .route("/api/transit/tymc", get(super::transit_api::tymc));
    let search = Router::new()
        .route("/api/search", get(search_api::all))
        .route("/api/search/mail", get(search_api::mail))
        .with_state(state.services.clone());
    let invoice = Router::new()
        .route("/api/invoice", get(invoice_api::info))
        .route("/api/invoice/scan", post(invoice_api::scan))
        .route("/api/invoice/delete", post(invoice_api::delete))
        .route("/api/invoice/manual", post(invoice_api::manual))
        .route("/invoice/zxing/{name}", get(invoice_api::zxing))
        .route("/api/invoice/carrier", get(invoice_api::carrier))
        .route("/carrier", get(invoice_api::carrier_page))
        .route("/carrier.webmanifest", get(invoice_api::carrier_manifest))
        .route("/api/invoice/remove", post(invoice_api::remove))
        .route("/api/invoice/claimed", post(invoice_api::claimed))
        .route("/api/invoice/dismiss", post(invoice_api::dismiss))
        .with_state(state.services.invoice.clone());
    let push = Router::new()
        .route("/api/push", get(super::push::info))
        .route("/api/push/subscribe", post(super::push::subscribe))
        .route("/api/push/unsubscribe", post(super::push::unsubscribe))
        .route("/api/push/test", post(super::push::test))
        .with_state(state.services.push.clone());
    // 桌面的共用設定(Dock 的群組、順序、不放的 App): 每個瀏覽器看到的一樣
    let desktop = Router::new()
        .route("/api/desktop/dock", get(super::desktop_api::get_dock).put(super::desktop_api::put_dock))
        .layer(DefaultBodyLimit::max(super::desktop_api::MAX_BODY));
    let update = Router::new().route("/api/update", get(update_info)).with_state(state.services.update.clone());
    let worldclock =
        Router::new().route("/api/worldclock", get(worldclock_api::info)).with_state(state.services.worldclock.clone());
    let claude = Router::new()
        .route("/api/claude/usage", get(claude_api::usage))
        .route("/api/claude/statusline", post(claude_api::statusline))
        .with_state(state.services.claude.clone());
    let weather = Router::new()
        .route("/api/weather", get(weather_api::info))
        .route("/api/weather/here", get(weather_api::here))
        .with_state(state.services.weather.clone());
    let music = Router::new()
        .route("/api/music", get(music_api::info))
        .route("/api/music/played", post(music_api::played))
        .route("/music/file/{name}", get(music_api::file))
        .route("/music/cover/{name}", get(music_api::cover))
        .route("/music/lyrics/{name}", get(music_api::lyrics))
        // 網路收音機(在音樂 App 裡)
        .route("/api/music/radio/search", get(radio_api::search))
        .route("/api/music/radio/click", post(radio_api::click))
        .route("/api/music/radio/favorites", get(radio_api::favorites).put(radio_api::set_favorites))
        .route("/api/music/radio/stream", get(radio_api::stream))
        .route("/api/music/radio/now", get(radio_api::now))
        .with_state(state.services.music.clone());
    let video = Router::new()
        .route("/api/video", get(video_api::info))
        .route("/api/video/progress", post(video_api::progress))
        .route("/video/file/{name}", get(video_api::file))
        .route("/video/thumb/{name}", get(video_api::thumb))
        .route("/video/sub/{name}", get(video_api::sub))
        .with_state(state.services.video.clone());
    let docs = Router::new()
        .route("/api/docs", get(docs_api::list))
        .route("/api/docs/upload", put(docs_api::upload).layer(DefaultBodyLimit::max(docs_api::MAX_UPLOAD as usize)))
        .route("/api/docs/{id}", get(docs_api::get_doc).patch(docs_api::patch).delete(docs_api::remove))
        .route("/api/docs/{id}/ai", post(docs_api::organize))
        .route("/api/docs/{id}/reprocess", post(docs_api::reprocess))
        .route("/api/docs/{id}/mail", get(docs_api::mail_of))
        .route("/api/docs/ai-all", post(docs_api::organize_all))
        .route("/api/docs/ai-all/stop", post(docs_api::organize_stop))
        .route("/api/docs/mail-import", post(docs_api::mail_import))
        .route("/api/docs/mail-import/stop", post(docs_api::mail_import_stop))
        .route("/docs/file/{id}", get(docs_api::file))
        .route("/docs/page/{id}/{page}", get(docs_api::page))
        .with_state(state.services.docs.clone());
    let items = Router::new()
        .route("/api/items", get(items_api::list).post(items_api::create))
        .route("/api/items/export.csv", get(items_api::export))
        .route("/api/items/mail-scan", post(items_api::mail_scan))
        .route("/api/items/mail-scan/stop", post(items_api::mail_scan_stop))
        .route("/api/items/{id}", get(items_api::get_item).patch(items_api::patch).delete(items_api::remove))
        .route(
            "/api/items/{id}/photos",
            put(items_api::add_photo).layer(DefaultBodyLimit::max(crate::plugins::items::MAX_PHOTO)),
        )
        .route("/api/items/{id}/photos/{name}", axum::routing::delete(items_api::remove_photo))
        .route("/api/items/{id}/ai", post(items_api::ai))
        .route("/items/photo/{name}", get(items_api::photo))
        .with_state(state.services.items.clone());
    let cli = Router::new().route("/api/cli", post(cli_api::cli)).with_state(state.remote.clone());
    // 把本機的檔案傳到另一台; 放在這裡, 別台看這台的檔案時也能叫這台傳送
    let cluster_send =
        Router::new().route("/api/cluster/send", post(cluster_api::send)).with_state(cluster_api::ClusterState {
            shared: state.services.cluster.clone(),
            files: state.services.files.clone(),
        });
    Router::new()
        .merge(cli)
        .merge(cluster_send)
        .merge(wp)
        .merge(music)
        .merge(video)
        .merge(docs)
        .merge(items)
        .merge(weather)
        .merge(worldclock)
        .merge(desktop)
        .merge(claude)
        .merge(update)
        .merge(mail)
        .merge(term)
        .merge(todo)
        .merge(calendar)
        .merge(drop)
        .merge(notes)
        .merge(photos)
        .merge(search)
        .merge(transit)
        .merge(invoice)
        .merge(push)
        .merge(super::ai_api::router(state.services.ai.clone()))
        .merge(super::oldplace_api::router(state.services.oldplace.clone(), state.services.ai.clone()))
        .merge(super::english_api::router(state.services.english.clone(), state.services.ai.clone()))
        .merge(super::assets_api::router(state.services.assets.clone(), state.services.ai.clone()))
        .merge(super::subs_api::router(state.services.subs.clone(), state.services.ai.clone()))
        .merge(super::brief_api::router(state.services.brief.clone(), state.services.ai.clone()))
        .merge(books)
        .merge(files)
}

/// 台北交通的車站、路線資料(編進執行檔, 改版才會變)
/// 台北交通的車站資料: 瀏覽器每次都問一下有沒有變(ETag), 沒變就回 304;
/// 不能讓瀏覽器直接用舊的, 不然換版後路線圖還是舊的位置
async fn transit_data(headers: HeaderMap) -> Response {
    static ETAG: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let etag = ETAG.get_or_init(|| {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        crate::plugins::transit::DATA.hash(&mut h);
        format!("\"{:016x}\"", h.finish())
    });
    let cache = [(header::CACHE_CONTROL, "no-cache"), (header::ETAG, etag.as_str())];
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim() == etag))
    {
        return (StatusCode::NOT_MODIFIED, cache).into_response();
    }
    (cache, [(header::CONTENT_TYPE, "application/json; charset=utf-8")], crate::plugins::transit::DATA).into_response()
}

async fn backup_status() -> Response {
    let v = crate::plugins::backup::status(chrono::Local::now().timestamp());
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(v)).into_response()
}

/// 整個網站(首頁、各 plugin 的 API), 外面包一層登入檢查
fn build_app(state: &AppState, auth: super::auth::Shared) -> Router {
    let api = Router::new()
        .route("/api/system", get(sysmon::snapshot))
        .route("/api/system/stream", get(sysmon::stream))
        .with_state(SysMon::spawn())
        // 備份狀態(utils/backup.sh 寫的狀態檔)
        .route("/api/backup", get(backup_status));
    let cluster = Router::new()
        .route("/api/cluster", get(cluster_api::info))
        .route("/api/cluster/clip", post(cluster_api::clip))
        // 透過 MQTT 轉給另一台機器(檔案上傳不限大小, 由 cluster 限制)
        .route("/api/cluster/node/{name}/{*rest}", any(cluster_api::proxy).layer(DefaultBodyLimit::disable()))
        .with_state(cluster_api::ClusterState {
            shared: state.services.cluster.clone(),
            files: state.services.files.clone(),
        });
    let login = Router::new()
        .route("/login", get(super::auth::login_get).post(super::auth::login_post))
        .with_state(auth.clone());
    Router::new()
        .route("/", get(index))
        .route("/favicon.svg", get(favicon))
        .route("/favicon.ico", get(favicon))
        .route("/apple-touch-icon.png", get(touch_icon))
        .route("/manifest.webmanifest", get(manifest))
        .route("/sw.js", get(super::push::service_worker))
        .route("/icons/{file}", get(app_icon))
        .fallback(not_found)
        .with_state(state.clone())
        .merge(api)
        .merge(local_api(state.log.clone(), state.remote.clone(), state.services.clone()))
        .merge(cluster)
        .merge(login)
        .layer(axum::middleware::from_fn_with_state(auth, super::auth::guard))
}

/// 公開入口: Tailscale Funnel 轉進來的 http, 每個請求都要登入
async fn public_loop(listener: TcpListener, app: Router) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            continue;
        };
        let app = app.clone().layer(Extension(Peer(PeerAddr::Tcp(peer)))).layer(Extension(Entry { public: true }));
        tokio::spawn(serve(stream, app));
    }
}

async fn accept_loop(listener: TcpListener, tls: Option<TlsAcceptor>, state: AppState, app: Router) {
    let redirect = Router::new().fallback(redirect).with_state(state);
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            continue;
        };
        let app = app.clone().layer(Extension(Peer(PeerAddr::Tcp(peer)))).layer(Extension(Entry { public: false }));
        let redirect = redirect.clone().layer(Extension(Peer(PeerAddr::Tcp(peer))));
        let tls = tls.clone();
        tokio::spawn(async move {
            match tls {
                None => serve(stream, app).await,
                Some(acceptor) => {
                    if is_tls(&stream).await {
                        if let Ok(s) = acceptor.accept(stream).await {
                            serve(s, app).await;
                        }
                    } else {
                        serve(stream, redirect).await;
                    }
                }
            }
        });
    }
}

/// 偷看第一個 byte 判斷是不是 TLS 握手(不會消耗資料)
async fn is_tls(stream: &TcpStream) -> bool {
    let mut b = [0u8; 1];
    matches!(tokio::time::timeout(Duration::from_secs(10), stream.peek(&mut b)).await, Ok(Ok(1))) && b[0] == 0x16
}

async fn serve<S>(stream: S, app: Router)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let _ = auto::Builder::new(TokioExecutor::new())
        .serve_connection_with_upgrades(TokioIo::new(stream), TowerToHyperService::new(app))
        .await;
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn index(
    State(st): State<AppState>,
    Extension(Peer(peer)): Extension<Peer>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let device = detect_device(
        uri.query(),
        header_str(&headers, "sec-ch-ua-mobile"),
        header_str(&headers, "user-agent").unwrap_or(""),
    );
    // HTTP/2 的 uri 含有 scheme 與 host, 只記錄路徑讓紀錄一致
    let path = uri.path_and_query().map_or("/", |p| p.as_str());
    let _ = st.log.send(format!("web: {} {method} {path} → {device}", peer.ip()));
    let base = [
        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
        // 請瀏覽器之後的請求附上 Sec-CH-UA-Mobile, 並告訴快取頁面會依裝置不同(和是否壓縮)
        (header::HeaderName::from_static("accept-ch"), "Sec-CH-UA-Mobile"),
        (header::VARY, "User-Agent, Sec-CH-UA-Mobile, Accept-Encoding"),
    ];
    let name = st.services.cluster.name();
    // 整頁很大(所有 JS / CSS 都在裡面): 瀏覽器接受就送 gzip 壓縮過的
    if super::page::accepts_gzip(header_str(&headers, "accept-encoding")) {
        let gz = tokio::task::spawn_blocking(move || super::page::render_page_gzip(device, &name)).await;
        if let Ok(gz) = gz {
            return (base, [(header::CONTENT_ENCODING, "gzip")], gz.to_vec()).into_response();
        }
        return (base, render_page(device, &st.services.cluster.name())).into_response();
    }
    (base, render_page(device, &name)).into_response()
}

/// 自動更新的狀態, 加上前端程式的版本(網頁發現版本變了會重新載入)
/// 網站這次啟動的時間(毫秒), 當作啟動編號; cng6 重開、`/web restart` 都會變
static SERVER_START: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

async fn update_info(State(u): State<update::Shared>) -> Response {
    let mut v = serde_json::to_value(u.snapshot()).unwrap_or_default();
    v["assets"] = serde_json::Value::String(super::page::assets_version().to_string());
    v["boot"] = serde_json::Value::String(SERVER_START.load(std::sync::atomic::Ordering::Relaxed).to_string());
    axum::Json(v).into_response()
}

/// 網站圖示: CNG6 (Controller Next Generation Six) 的「6」
async fn favicon() -> Response {
    (
        [(header::CONTENT_TYPE, "image/svg+xml"), (header::CACHE_CONTROL, "public, max-age=86400")],
        include_str!("assets/icon.svg"),
    )
        .into_response()
}

/// iPhone / iPad 加到主畫面時的圖示(要 PNG)
async fn touch_icon() -> Response {
    (
        [(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "public, max-age=86400")],
        &include_bytes!("assets/apple-touch-icon.png")[..],
    )
        .into_response()
}

/// PWA 的 Web App Manifest: 讓瀏覽器可以把網站「安裝」成獨立視窗的 App。
/// 名稱用設備名稱, 這樣不同機器裝起來的圖示分得出來
async fn manifest(State(st): State<AppState>) -> Response {
    let name = st.services.cluster.name();
    let icon = |src: &str, size: &str, purpose: &str| serde_json::json!({ "src": src, "sizes": size, "type": "image/png", "purpose": purpose });
    let m = serde_json::json!({
        "id": "/",
        "name": format!("{name} · CNG6"),
        "short_name": name,
        "description": "CNG6 (Controller Next Generation Six)",
        "lang": "zh-Hant",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#000000",
        "theme_color": "#3b5bdb",
        // Android: 在其他 App 按「分享」可以選這個網站(service worker 接手):
        // 文字、網址、任何檔案傳到「互傳」; 只有照片影片時也可以選存到相簿
        "share_target": {
            "action": "/share-target",
            "method": "POST",
            "enctype": "multipart/form-data",
            "params": {
                "title": "title",
                "text": "text",
                "url": "url",
                "files": [{ "name": "files", "accept": ["*/*"] }],
            },
        },
        "icons": [
            icon("/icons/icon-192.png", "192x192", "any"),
            icon("/icons/icon-512.png", "512x512", "any"),
            icon("/icons/icon-maskable-192.png", "192x192", "maskable"),
            icon("/icons/icon-maskable-512.png", "512x512", "maskable"),
        ],
    });
    ([(header::CONTENT_TYPE, "application/manifest+json"), (header::CACHE_CONTROL, "no-cache")], m.to_string())
        .into_response()
}

/// PWA 安裝用的圖示 (maskable: 滿版、圖案在安全範圍內, 給 Android 裁成各種形狀)
async fn app_icon(axum::extract::Path(file): axum::extract::Path<String>) -> Response {
    let data: &'static [u8] = match file.as_str() {
        "icon-192.png" => include_bytes!("assets/icon-192.png"),
        "icon-512.png" => include_bytes!("assets/icon-512.png"),
        "icon-maskable-192.png" => include_bytes!("assets/icon-maskable-192.png"),
        "icon-maskable-512.png" => include_bytes!("assets/icon-maskable-512.png"),
        _ => return not_found().await,
    };
    ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "public, max-age=86400")], data).into_response()
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "404 Not Found").into_response()
}

/// http 連線: 轉址到 https 的同一個位址
async fn redirect(
    State(st): State<AppState>,
    Extension(Peer(peer)): Extension<Peer>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let host = header_str(&headers, "host").map(str::to_string).unwrap_or_else(|| format!("localhost:{}", st.port));
    let path = uri.path_and_query().map_or("/", |p| p.as_str());
    let target = format!("https://{host}{path}");
    let _ = st.log.send(format!("web: {} {method} {path} (http) → {target}", peer.ip()));
    // 用暫時轉址: 之後關掉 https 時, 瀏覽器不會記住舊的轉址
    Redirect::temporary(&target).into_response()
}

fn load_tls(cert: &Path, key: &Path, log: Sender<String>) -> Result<Arc<ServerConfig>, String> {
    let provider = Arc::new(ring::default_provider());
    let resolver = ReloadingCert::new(cert, key, provider.clone(), log)?;
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS 設定錯誤: {e}"))?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(resolver));
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

fn load_certified_key(cert: &Path, key: &Path, provider: &CryptoProvider) -> Result<Arc<CertifiedKey>, String> {
    let certs = CertificateDer::pem_file_iter(cert)
        .and_then(std::iter::Iterator::collect::<Result<Vec<_>, _>>)
        .map_err(|e| format!("無法讀取憑證 {}: {e}", cert.display()))?;
    let key = PrivateKeyDer::from_pem_file(key).map_err(|e| format!("無法讀取私鑰 {}: {e}", key.display()))?;
    CertifiedKey::from_der(certs, key, provider).map(Arc::new).map_err(|e| format!("憑證與私鑰不符或格式錯誤: {e}"))
}

/// 憑證檔案換了就自動改用新的, 不用重新啟動 web (例如 utils/tls-renew.sh 每月續約 Tailscale 憑證)。
/// 每分鐘最多檢查一次檔案時間; 新檔案讀不進來(例如憑證和私鑰只換了一半)就先用舊的, 下次再試。
#[derive(Debug)]
struct ReloadingCert {
    cert: PathBuf,
    key: PathBuf,
    provider: Arc<CryptoProvider>,
    log: Sender<String>,
    state: Mutex<CertState>,
}

#[derive(Debug)]
struct CertState {
    checked: Instant,
    stamp: Option<(SystemTime, SystemTime)>,
    current: Arc<CertifiedKey>,
}

impl ReloadingCert {
    const CHECK_EVERY: Duration = Duration::from_secs(60);

    fn new(cert: &Path, key: &Path, provider: Arc<CryptoProvider>, log: Sender<String>) -> Result<Self, String> {
        let stamp = Self::stamp(cert, key);
        let current = load_certified_key(cert, key, &provider)?;
        Ok(Self {
            cert: cert.to_path_buf(),
            key: key.to_path_buf(),
            provider,
            log,
            state: Mutex::new(CertState { checked: Instant::now(), stamp, current }),
        })
    }

    fn stamp(cert: &Path, key: &Path) -> Option<(SystemTime, SystemTime)> {
        let m = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
        Some((m(cert)?, m(key)?))
    }
}

impl ResolvesServerCert for ReloadingCert {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let mut st = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if st.checked.elapsed() >= Self::CHECK_EVERY {
            st.checked = Instant::now();
            let stamp = Self::stamp(&self.cert, &self.key);
            if stamp.is_some() && stamp != st.stamp {
                // 失敗也記下時間: 同一組壞檔只回報一次, 檔案再變動時才重試
                st.stamp = stamp;
                match load_certified_key(&self.cert, &self.key, &self.provider) {
                    Ok(k) => {
                        st.current = k;
                        let _ = self.log.send(format!("web: 憑證已更新, 改用新的 {}", self.cert.display()));
                    }
                    Err(e) => {
                        let _ = self.log.send(format!("web: 新憑證無法使用, 繼續用舊的: {e}"));
                    }
                }
            }
        }
        Some(st.current.clone())
    }
}

/// 產生自簽憑證, 涵蓋 localhost、主機名稱與本機所有 IP
fn generate_cert(cert: &Path, key: &Path) -> Result<(), String> {
    let mut names = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    if let Some(host) = sysinfo::System::host_name() {
        names.push(host.clone());
        names.push(format!("{host}.local"));
    }
    names.extend(local_ips().iter().map(IpAddr::to_string));
    names.dedup();
    let ck = rcgen::generate_simple_self_signed(names).map_err(|e| format!("無法產生憑證: {e}"))?;
    std::fs::write(cert, ck.cert.pem()).map_err(|e| format!("無法寫入 {}: {e}", cert.display()))?;
    std::fs::write(key, ck.signing_key.serialize_pem()).map_err(|e| format!("無法寫入 {}: {e}", key.display()))?;
    // 私鑰只給自己讀
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(key, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 本機的 IPv4 位址(不含 loopback)
pub fn local_ips() -> Vec<IpAddr> {
    let nets = sysinfo::Networks::new_with_refreshed_list();
    let mut ips: Vec<IpAddr> = nets
        .values()
        .flat_map(|n| n.ip_networks().iter().map(|ip| ip.addr))
        .filter(|ip| ip.is_ipv4() && !ip.is_loopback())
        .collect();
    ips.sort();
    ips.dedup();
    ips
}

/// 互傳的文字請求上限(文字本身最多 200 KB, JSON 跳脫後可能變大)
fn drop_api_text_limit() -> usize {
    crate::plugins::drop::MAX_TEXT * 8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn transit_data_revalidates() {
        let r = transit_data(HeaderMap::new()).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-cache");
        let etag = r.headers()[header::ETAG].clone();
        let mut h = HeaderMap::new();
        h.insert(header::IF_NONE_MATCH, etag);
        assert_eq!(transit_data(h).await.status(), StatusCode::NOT_MODIFIED);
        let mut h = HeaderMap::new();
        h.insert(header::IF_NONE_MATCH, "\"old\"".parse().unwrap());
        assert_eq!(transit_data(h).await.status(), StatusCode::OK);
    }
}
