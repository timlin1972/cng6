//! 網頁內容: 判斷來源裝置, 依裝置產生頁面。

use std::fmt;

/// 來源裝置類型
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Device {
    /// 桌機/筆電等大畫面
    Pc,
    /// 手機等小畫面
    Mobile,
}

impl Device {
    fn as_str(self) -> &'static str {
        match self {
            Device::Pc => "pc",
            Device::Mobile => "mobile",
        }
    }
}

impl fmt::Display for Device {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// 判斷來源裝置, 優先順序:
///
/// 1. 網址參數 `?device=pc|mobile`(手動指定, 方便測試)
/// 2. `Sec-CH-UA-Mobile` client hint(Chromium 系瀏覽器會送, `?1` 表示 mobile)
/// 3. User-Agent 含有 `Mobi`(MDN 建議的判斷方式, 涵蓋 iPhone / Android 手機)
///
/// 平板(Android 平板、iPadOS)通常會被判斷為 PC, 符合「大畫面」的分類。
pub fn detect_device(query: Option<&str>, ch_mobile: Option<&str>, user_agent: &str) -> Device {
    let forced = query.into_iter().flat_map(|q| q.split('&')).find_map(|kv| match kv.split_once('=') {
        Some(("device", "pc")) => Some(Device::Pc),
        Some(("device", "mobile")) => Some(Device::Mobile),
        _ => None,
    });
    if let Some(d) = forced {
        return d;
    }
    match ch_mobile.map(str::trim) {
        Some("?1") => return Device::Mobile,
        Some("?0") => return Device::Pc,
        _ => {}
    }
    if user_agent.contains("Mobi") { Device::Mobile } else { Device::Pc }
}

/// PC 版桌面(Dock + 視窗), 編譯時嵌入程式
const DESKTOP_HTML: &str = include_str!("assets/desktop.html");
// 桌面的樣式, 後面接各種風格(Ubuntu、Windows…)
const DESKTOP_CSS: &str = concat!(
    include_str!("assets/desktop.css"),
    "\n",
    include_str!("assets/about.css"),
    "\n",
    include_str!("assets/desktop-skins.css"),
    "\n",
    include_str!("assets/desktop-skins-retro.css"),
    "\n",
    include_str!("assets/desktop-beauty.css")
);
// 桌面: 群組圖示庫(desktop-group-icons.js)、視窗、Dock、選單列(desktop.js)、桌面圖示(desktop-icons.js)和「關於 cng6」(about.js)
const DESKTOP_JS: &str = concat!(
    include_str!("assets/desktop-group-icons.js"),
    "\n",
    include_str!("assets/desktop.js"),
    "\n",
    include_str!("assets/desktop-icons.js"),
    "\n",
    include_str!("assets/desktop-beauty.js"),
    "\n",
    include_str!("assets/about.js")
);
const APPS_CSS: &str = include_str!("assets/apps.css");
// 共用的小工具 + 手機條碼的 Code 39(發票 App、手機版長按底部分頁列都用)
const COMMON_JS: &str = concat!(include_str!("assets/common.js"), "\n", include_str!("assets/code39.js"));
const APPS_JS: &str = include_str!("assets/apps.js");
/// 手機版
const MOBILE_HTML: &str = include_str!("assets/mobile.html");
// 總覽的桌面面板(mobile-dash)接在後面 / 前面(mobile.js 會用到 MobileDash)
const MOBILE_CSS: &str = concat!(include_str!("assets/mobile.css"), "\n", include_str!("assets/mobile-dash.css"));
const MOBILE_JS: &str = concat!(include_str!("assets/mobile-dash.js"), "\n", include_str!("assets/mobile.js"));
/// 音樂(PC 與手機共用)
const MUSIC_CSS: &str = include_str!("assets/music.css");
// 音樂: 播放器、歌詞在前面, 畫面(music.js)在最後
const MUSIC_JS: &str = concat!(
    include_str!("assets/music-player.js"),
    "\n",
    include_str!("assets/music-lyrics.js"),
    "\n",
    include_str!("assets/music.js")
);
/// 天氣(PC 與手機共用)
const WEATHER_CSS: &str = include_str!("assets/weather.css");
const WEATHER_JS: &str = include_str!("assets/weather.js");
/// 世界時間(PC 與手機共用)
const WC_CSS: &str = include_str!("assets/worldclock.css");
const WC_JS: &str = include_str!("assets/worldclock.js");
/// 電子書(PC 與手機共用)
const BOOKS_CSS: &str = include_str!("assets/books.css");
const BOOKS_JS: &str = include_str!("assets/books.js");
/// 檔案管理員(PC 與手機共用)
const FILES_CSS: &str = include_str!("assets/files.css");
const FILES_JS: &str = include_str!("assets/files.js");
/// 郵件(PC 與手機共用)
const MAIL_CSS: &str = include_str!("assets/mail.css");
const MAIL_JS: &str = include_str!("assets/mail.js");
/// 終端機(PC 與手機共用)
const TERM_CSS: &str = include_str!("assets/terminal.css");
const TERM_JS: &str = include_str!("assets/terminal.js");
/// 待辦清單(PC 與手機共用)
const TODO_CSS: &str = include_str!("assets/todo.css");
const TODO_JS: &str = include_str!("assets/todo.js");
/// 筆記(PC 與手機共用)
// 白板(手繪筆記)是筆記的一部分, 接在筆記前面
const NOTES_CSS: &str = concat!(include_str!("assets/notes.css"), "\n", include_str!("assets/notes-board.css"));
const CALENDAR_CSS: &str = include_str!("assets/calendar.css");
const DROP_CSS: &str = include_str!("assets/drop.css");
const DROP_JS: &str = include_str!("assets/drop.js");
// 資產的 CSS 照原本的順序接起來(後面的規則會蓋過前面的, 順序不能換)
const ASSETS_CSS: &str = concat!(
    include_str!("assets/assets.css"),
    "\n",
    include_str!("assets/assets-import.css"),
    "\n",
    include_str!("assets/assets-mobile.css"),
    "\n",
    include_str!("assets/assets-report.css"),
    "\n",
    include_str!("assets/assets-accounts.css"),
    "\n",
    include_str!("assets/assets-stock.css")
);
// 資產: 共用工具在最前面, 主程式(assets.js)在最後, 中間是拆出去的各個畫面
const ASSETS_JS: &str = concat!(
    include_str!("assets/assets-util.js"),
    "\n",
    include_str!("assets/assets-crop.js"),
    "\n",
    include_str!("assets/assets-import.js"),
    "\n",
    include_str!("assets/assets-stock.js"),
    "\n",
    include_str!("assets/assets-report.js"),
    "\n",
    include_str!("assets/assets.js")
);
const OLDPLACE_CSS: &str = include_str!("assets/oldplace.css");
const OLDPLACE_JS: &str = include_str!("assets/oldplace.js");
const ENGLISH_CSS: &str = include_str!("assets/english.css");
const ENGLISH_JS: &str = include_str!("assets/english.js");
const CALC_CSS: &str = include_str!("assets/calc.css");
const CALC_JS: &str = include_str!("assets/calc.js");
const TRANSIT_CSS: &str = include_str!("assets/transit.css");
const TRANSIT_JS: &str = include_str!("assets/transit.js");
const DOCSCAN_CSS: &str = include_str!("assets/docscan.css");
const DOCSCAN_JS: &str = include_str!("assets/docscan.js");
const CALENDAR_JS: &str = include_str!("assets/calendar.js");
// 筆記: 白板的資料模型在最前面, 白板拆出去的各部分, 白板主程式, 最後是筆記
const NOTES_JS: &str = concat!(
    include_str!("assets/notes-board-model.js"),
    "\n",
    include_str!("assets/notes-board-layers.js"),
    "\n",
    include_str!("assets/notes-board-clip.js"),
    "\n",
    include_str!("assets/notes-board-text.js"),
    "\n",
    include_str!("assets/notes-board-images.js"),
    "\n",
    include_str!("assets/notes-board-snap.js"),
    "\n",
    include_str!("assets/notes-board-export.js"),
    "\n",
    include_str!("assets/notes-board.js"),
    "\n",
    include_str!("assets/notes.js")
);
/// 相簿(PC 與手機共用)
const PHOTOS_CSS: &str = include_str!("assets/photos.css");
const PHOTOS_JS: &str = include_str!("assets/photos.js");
/// 影片(PC 與手機共用)
const VIDEO_CSS: &str = include_str!("assets/video.css");
const VIDEO_JS: &str = include_str!("assets/video.js");
const DOCS_CSS: &str = include_str!("assets/docs.css");
const DOCS_JS: &str = include_str!("assets/docs.js");
const SUBS_CSS: &str = include_str!("assets/subs.css");
const SUBS_JS: &str = include_str!("assets/subs.js");
const STOCKS_CSS: &str = include_str!("assets/stocks.css");
const STOCKS_JS: &str = include_str!("assets/stocks.js");
const BRIEF_CSS: &str = include_str!("assets/brief.css");
const BRIEF_JS: &str = include_str!("assets/brief.js");
const ITEMS_CSS: &str = include_str!("assets/items.css");
const ITEMS_JS: &str = include_str!("assets/items.js");
/// 全域搜尋(PC 與手機共用)
const SEARCH_CSS: &str = include_str!("assets/search.css");
const SEARCH_JS: &str = include_str!("assets/search.js");
/// 電子發票(PC 與手機共用)
const INV_CSS: &str = include_str!("assets/invoice.css");
const INV_JS: &str = include_str!("assets/invoice.js");
const AI_CSS: &str = include_str!("assets/ai.css");
const AI_JS: &str = include_str!("assets/ai.js");
/// Cluster(PC 與手機共用)
const CLUSTER_CSS: &str = include_str!("assets/cluster.css");
const CLUSTER_JS: &str = include_str!("assets/cluster.js");
const SYSTEM_CSS: &str = include_str!("assets/system.css");
const SYSTEM_JS: &str = include_str!("assets/system.js");
const SHELL_CSS: &str = include_str!("assets/shell.css");
const SHELL_JS: &str = include_str!("assets/shell.js");
const SETTINGS_CSS: &str = include_str!("assets/settings.css");
const SETTINGS_JS: &str = include_str!("assets/settings.js");

/// apps.js 前面加上 ZhFold(繁簡不分的搜尋)和共用小工具(common.js), 各 App 都可以用
fn apps_js() -> &'static str {
    static JS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    JS.get_or_init(|| format!("{}\n{COMMON_JS}\n{APPS_JS}", crate::zhfold::js()))
}

/// 依裝置產生頁面
pub fn render_page(device: Device, name: &str) -> String {
    let name = html_escape(name);
    let html = match device {
        Device::Pc => DESKTOP_HTML
            .replacen("/*CSS*/", DESKTOP_CSS, 1)
            .replacen("/*APPSCSS*/", APPS_CSS, 1)
            .replacen("/*APPSJS*/", apps_js(), 1)
            .replacen("/*SYSCSS*/", SYSTEM_CSS, 1)
            .replacen("/*SYSJS*/", SYSTEM_JS, 1)
            .replacen("/*SHELLCSS*/", SHELL_CSS, 1)
            .replacen("/*SHELLJS*/", SHELL_JS, 1)
            .replacen("/*SETCSS*/", SETTINGS_CSS, 1)
            .replacen("/*SETJS*/", SETTINGS_JS, 1)
            .replacen("/*MUSICCSS*/", MUSIC_CSS, 1)
            .replacen("/*MUSICJS*/", MUSIC_JS, 1)
            .replacen("/*WEATHERCSS*/", WEATHER_CSS, 1)
            .replacen("/*WEATHERJS*/", WEATHER_JS, 1)
            .replacen("/*WCCSS*/", WC_CSS, 1)
            .replacen("/*WCJS*/", WC_JS, 1)
            .replacen("/*BOOKSCSS*/", BOOKS_CSS, 1)
            .replacen("/*BOOKSJS*/", BOOKS_JS, 1)
            .replacen("/*FILESCSS*/", FILES_CSS, 1)
            .replacen("/*FILESJS*/", FILES_JS, 1)
            .replacen("/*MAILCSS*/", MAIL_CSS, 1)
            .replacen("/*MAILJS*/", MAIL_JS, 1)
            .replacen("/*TERMCSS*/", TERM_CSS, 1)
            .replacen("/*TERMJS*/", TERM_JS, 1)
            .replacen("/*TODOCSS*/", TODO_CSS, 1)
            .replacen("/*TODOJS*/", TODO_JS, 1)
            .replacen("/*NOTESCSS*/", NOTES_CSS, 1)
            .replacen("/*NOTESJS*/", NOTES_JS, 1)
            .replacen("/*CALENDARCSS*/", CALENDAR_CSS, 1)
            .replacen("/*CALENDARJS*/", CALENDAR_JS, 1)
            .replacen("/*DROPCSS*/", DROP_CSS, 1)
            .replacen("/*DROPJS*/", DROP_JS, 1)
            .replacen("/*OLDPLACECSS*/", OLDPLACE_CSS, 1)
            .replacen("/*ASSETSCSS*/", ASSETS_CSS, 1)
            .replacen("/*ASSETSJS*/", ASSETS_JS, 1)
            .replacen("/*OLDPLACEJS*/", OLDPLACE_JS, 1)
            .replacen("/*ENGLISHCSS*/", ENGLISH_CSS, 1)
            .replacen("/*ENGLISHJS*/", ENGLISH_JS, 1)
            .replacen("/*CALCCSS*/", CALC_CSS, 1)
            .replacen("/*CALCJS*/", CALC_JS, 1)
            .replacen("/*TRANSITCSS*/", TRANSIT_CSS, 1)
            .replacen("/*TRANSITJS*/", TRANSIT_JS, 1)
            .replacen("/*DOCSCANCSS*/", DOCSCAN_CSS, 1)
            .replacen("/*DOCSCANJS*/", DOCSCAN_JS, 1)
            .replacen("/*PHOTOSCSS*/", PHOTOS_CSS, 1)
            .replacen("/*PHOTOSJS*/", PHOTOS_JS, 1)
            .replacen("/*VIDEOCSS*/", VIDEO_CSS, 1)
            .replacen("/*VIDEOJS*/", VIDEO_JS, 1)
            .replacen("/*DOCSCSS*/", DOCS_CSS, 1)
            .replacen("/*DOCSJS*/", DOCS_JS, 1)
            .replacen("/*SUBSCSS*/", SUBS_CSS, 1)
            .replacen("/*SUBSJS*/", SUBS_JS, 1)
            .replacen("/*STOCKSCSS*/", STOCKS_CSS, 1)
            .replacen("/*STOCKSJS*/", STOCKS_JS, 1)
            .replacen("/*BRIEFCSS*/", BRIEF_CSS, 1)
            .replacen("/*BRIEFJS*/", BRIEF_JS, 1)
            .replacen("/*ITEMSCSS*/", ITEMS_CSS, 1)
            .replacen("/*ITEMSJS*/", ITEMS_JS, 1)
            .replacen("/*SEARCHCSS*/", SEARCH_CSS, 1)
            .replacen("/*SEARCHJS*/", SEARCH_JS, 1)
            .replacen("/*INVCSS*/", INV_CSS, 1)
            .replacen("/*INVJS*/", INV_JS, 1)
            .replacen("/*AICSS*/", AI_CSS, 1)
            .replacen("/*AIJS*/", AI_JS, 1)
            .replacen("/*CLUSTERCSS*/", CLUSTER_CSS, 1)
            .replacen("/*CLUSTERJS*/", CLUSTER_JS, 1)
            .replacen("/*JS*/", DESKTOP_JS, 1),
        // 手機: 底部分頁(總覽 / 指令 / 設定), 共用 apps / shell / system 的程式
        Device::Mobile => MOBILE_HTML
            .replacen("/*APPSCSS*/", APPS_CSS, 1)
            .replacen("/*SYSCSS*/", SYSTEM_CSS, 1)
            .replacen("/*MOBILECSS*/", MOBILE_CSS, 1)
            .replacen("/*APPSJS*/", apps_js(), 1)
            .replacen("/*SYSJS*/", SYSTEM_JS, 1)
            .replacen("/*SHELLJS*/", SHELL_JS, 1)
            .replacen("/*MUSICCSS*/", MUSIC_CSS, 1)
            .replacen("/*MUSICJS*/", MUSIC_JS, 1)
            .replacen("/*WEATHERCSS*/", WEATHER_CSS, 1)
            .replacen("/*WEATHERJS*/", WEATHER_JS, 1)
            .replacen("/*WCCSS*/", WC_CSS, 1)
            .replacen("/*WCJS*/", WC_JS, 1)
            .replacen("/*BOOKSCSS*/", BOOKS_CSS, 1)
            .replacen("/*BOOKSJS*/", BOOKS_JS, 1)
            .replacen("/*FILESCSS*/", FILES_CSS, 1)
            .replacen("/*FILESJS*/", FILES_JS, 1)
            .replacen("/*MAILCSS*/", MAIL_CSS, 1)
            .replacen("/*MAILJS*/", MAIL_JS, 1)
            .replacen("/*TERMCSS*/", TERM_CSS, 1)
            .replacen("/*TERMJS*/", TERM_JS, 1)
            .replacen("/*TODOCSS*/", TODO_CSS, 1)
            .replacen("/*TODOJS*/", TODO_JS, 1)
            .replacen("/*NOTESCSS*/", NOTES_CSS, 1)
            .replacen("/*NOTESJS*/", NOTES_JS, 1)
            .replacen("/*CALENDARCSS*/", CALENDAR_CSS, 1)
            .replacen("/*CALENDARJS*/", CALENDAR_JS, 1)
            .replacen("/*DROPCSS*/", DROP_CSS, 1)
            .replacen("/*DROPJS*/", DROP_JS, 1)
            .replacen("/*OLDPLACECSS*/", OLDPLACE_CSS, 1)
            .replacen("/*ASSETSCSS*/", ASSETS_CSS, 1)
            .replacen("/*ASSETSJS*/", ASSETS_JS, 1)
            .replacen("/*OLDPLACEJS*/", OLDPLACE_JS, 1)
            .replacen("/*ENGLISHCSS*/", ENGLISH_CSS, 1)
            .replacen("/*ENGLISHJS*/", ENGLISH_JS, 1)
            .replacen("/*CALCCSS*/", CALC_CSS, 1)
            .replacen("/*CALCJS*/", CALC_JS, 1)
            .replacen("/*TRANSITCSS*/", TRANSIT_CSS, 1)
            .replacen("/*TRANSITJS*/", TRANSIT_JS, 1)
            .replacen("/*DOCSCANCSS*/", DOCSCAN_CSS, 1)
            .replacen("/*DOCSCANJS*/", DOCSCAN_JS, 1)
            .replacen("/*PHOTOSCSS*/", PHOTOS_CSS, 1)
            .replacen("/*PHOTOSJS*/", PHOTOS_JS, 1)
            .replacen("/*VIDEOCSS*/", VIDEO_CSS, 1)
            .replacen("/*VIDEOJS*/", VIDEO_JS, 1)
            .replacen("/*DOCSCSS*/", DOCS_CSS, 1)
            .replacen("/*DOCSJS*/", DOCS_JS, 1)
            .replacen("/*SUBSCSS*/", SUBS_CSS, 1)
            .replacen("/*SUBSJS*/", SUBS_JS, 1)
            .replacen("/*STOCKSCSS*/", STOCKS_CSS, 1)
            .replacen("/*STOCKSJS*/", STOCKS_JS, 1)
            .replacen("/*BRIEFCSS*/", BRIEF_CSS, 1)
            .replacen("/*BRIEFJS*/", BRIEF_JS, 1)
            .replacen("/*ITEMSCSS*/", ITEMS_CSS, 1)
            .replacen("/*ITEMSJS*/", ITEMS_JS, 1)
            .replacen("/*SEARCHCSS*/", SEARCH_CSS, 1)
            .replacen("/*SEARCHJS*/", SEARCH_JS, 1)
            .replacen("/*INVCSS*/", INV_CSS, 1)
            .replacen("/*INVJS*/", INV_JS, 1)
            .replacen("/*AICSS*/", AI_CSS, 1)
            .replacen("/*AIJS*/", AI_JS, 1)
            .replacen("/*CLUSTERCSS*/", CLUSTER_CSS, 1)
            .replacen("/*CLUSTERJS*/", CLUSTER_JS, 1)
            .replacen("/*MOBILEJS*/", MOBILE_JS, 1),
    };
    // 主畫面圖示直接嵌在頁面裡: iPhone 加到主畫面時由另一個程序下載圖示,
    // 它不接受自簽憑證(Safari 裡按過信任也一樣), 抓不到就會改用網頁截圖
    let html = html.replacen(
        "href=\"/apple-touch-icon.png\"",
        &format!("href=\"data:image/png;base64,{}\"", touch_icon_b64()),
        1,
    );
    let html = html.replacen("<!--VERSION-->", env!("CARGO_PKG_VERSION"), 1);
    // 設備名稱: 放在最後替換, 避免名稱裡剛好有其他的佔位字串
    html.replace("<!--NAME-->", &name)
}

/// 壓縮過的頁面快取: (裝置類型, 設備名稱) → gzip 內容
type GzipCache = std::sync::Mutex<std::collections::HashMap<(Device, String), std::sync::Arc<Vec<u8>>>>;

/// gzip 壓縮過的頁面: 頁面只隨裝置類型和設備名稱改變, 壓縮一次後快取起來
/// (整頁約 1.3MB, 壓縮後約 1/4; 每次都壓縮在 debug 版會很慢)
pub fn render_page_gzip(device: Device, name: &str) -> std::sync::Arc<Vec<u8>> {
    use std::io::Write;
    use std::sync::{Arc, OnceLock};
    static CACHE: OnceLock<GzipCache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let key = (device, name.to_string());
    if let Some(v) = cache.lock().unwrap().get(&key) {
        return v.clone();
    }
    let html = render_page(device, name);
    let mut enc = flate2::write::GzEncoder::new(Vec::with_capacity(html.len() / 3), flate2::Compression::best());
    // 寫進 Vec 不會失敗
    let _ = enc.write_all(html.as_bytes());
    let gz = Arc::new(enc.finish().unwrap_or_default());
    let mut c = cache.lock().unwrap();
    // 設備改名時舊的就用不到了: 不讓快取一直長大
    if c.len() >= 8 {
        c.clear();
    }
    c.insert(key, gz.clone());
    gz
}

/// 瀏覽器接不接受 gzip(Accept-Encoding 有 gzip 而且不是 q=0)
pub fn accepts_gzip(accept_encoding: Option<&str>) -> bool {
    accept_encoding.is_some_and(|v| {
        v.split(',').any(|part| {
            let mut it = part.split(';').map(str::trim);
            let enc = it.next().unwrap_or("");
            let q0 = it.any(|p| p.strip_prefix("q=").is_some_and(|q| q.parse::<f32>().is_ok_and(|q| q <= 0.0)));
            (enc.eq_ignore_ascii_case("gzip") || enc == "*") && !q0
        })
    })
}

fn touch_icon_b64() -> &'static str {
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| base64(include_bytes!("assets/apple-touch-icon.png")))
}

pub(super) fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// 前端程式(HTML / CSS / JS)的版本: 內容的雜湊, 重新編譯後有改變才會不同
pub fn assets_version() -> &'static str {
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        render_page(Device::Pc, "").hash(&mut h);
        render_page(Device::Mobile, "").hash(&mut h);
        format!("{:016x}", h.finish())
    })
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    const IPHONE: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const ANDROID: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";
    const ANDROID_TABLET: &str =
        "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
    const WINDOWS: &str =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

    #[test]
    fn gzip_page_round_trip() {
        use std::io::Read;
        let gz = render_page_gzip(Device::Pc, "pi5");
        assert!(gz.len() < render_page(Device::Pc, "pi5").len() / 2);
        let mut out = String::new();
        flate2::read::GzDecoder::new(&gz[..]).read_to_string(&mut out).unwrap();
        assert_eq!(out, render_page(Device::Pc, "pi5"));
        // 第二次用快取(同一份)
        assert!(std::sync::Arc::ptr_eq(&gz, &render_page_gzip(Device::Pc, "pi5")));
    }

    #[test]
    fn gzip_accept_encoding() {
        assert!(accepts_gzip(Some("gzip, deflate, br, zstd")));
        assert!(accepts_gzip(Some("br;q=1.0, gzip;q=0.8")));
        assert!(accepts_gzip(Some("*")));
        assert!(!accepts_gzip(Some("gzip;q=0")));
        assert!(!accepts_gzip(Some("br, deflate")));
        assert!(!accepts_gzip(None));
    }

    #[test]
    fn base64_encode() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn detect() {
        assert_eq!(detect_device(None, None, IPHONE), Device::Mobile);
        assert_eq!(detect_device(None, None, ANDROID), Device::Mobile);
        assert_eq!(detect_device(None, None, ANDROID_TABLET), Device::Pc);
        assert_eq!(detect_device(None, None, WINDOWS), Device::Pc);
        assert_eq!(detect_device(None, None, ""), Device::Pc);
        // client hint 優先於 User-Agent
        assert_eq!(detect_device(None, Some("?1"), WINDOWS), Device::Mobile);
        assert_eq!(detect_device(None, Some("?0"), ANDROID), Device::Pc);
        // 網址參數優先於全部
        assert_eq!(detect_device(Some("a=1&device=pc"), Some("?1"), IPHONE), Device::Pc);
        assert_eq!(detect_device(Some("device=mobile"), None, WINDOWS), Device::Mobile);
        assert_eq!(detect_device(Some("device=xx"), None, IPHONE), Device::Mobile);
    }
}
