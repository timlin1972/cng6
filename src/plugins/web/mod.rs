//! Web plugin: 內建 web 伺服器, 可以用 CLI 啟動/關閉。
//!
//! - 預設使用 https, 同一個 port 收到 http 時會轉址到 https([`server`])
//! - 每個請求都會判斷來源是 PC(大畫面)或 mobile, 再依裝置產生頁面([`page`])
//! - 請求紀錄透過 channel 傳回, 在 `on_tick` 時輸出到 Message

mod ai_api;
mod assets_api;
mod auth;
mod books_api;
mod brief_api;
mod claude_api;
mod cli_api;
mod cluster_api;
mod desktop_api;
mod files_api;
mod invoice_api;
mod items_api;
mod mail_api;
mod subs_api;
pub use mail_api::org_domain;
mod calendar_api;
mod docs_api;
mod drop_api;
mod english_api;
mod music_api;
mod notes_api;
mod oldplace_api;
mod page;
mod pdfjs;
mod photos_api;
pub mod push;
mod radio_api;
mod search_api;
pub mod server;
mod sysmon;
mod term_api;
mod todo_api;
mod transit_api;
mod video_api;
mod wallpaper_api;
mod weather_api;
mod worldclock_api;

use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};

use ratatui::Frame;
use ratatui::layout::Rect;

use crate::plugin::{Ctx, Plugin, parse_bool, parse_usize};
use crate::remote;
use crate::webui::{Button, Card, Status, WebMeta};
use server::{Config, Handle};

const DEFAULT_PORT: u16 = 9760;
/// 公開入口(給 Tailscale Funnel), 只聽 127.0.0.1
const DEFAULT_PUBLIC_PORT: u16 = 9761;
const DEFAULT_CERT: &str = crate::data_path!("web_cert.pem");
const DEFAULT_KEY: &str = crate::data_path!("web_key.pem");

struct Running {
    handle: Handle,
    /// 啟動時使用的設定
    config: Config,
    /// 可以連線的網址(啟動時算好, 狀態卡片不用每次查網卡)
    urls: Vec<String>,
}

pub struct Web {
    config: Config,
    log_requests: bool,
    running: Option<Running>,
    tx: Sender<String>,
    rx: Receiver<String>,
    /// 下次 tick 時提示設定要 restart 才生效
    restart_notice: bool,
    /// 網頁 CLI 的請求送到主迴圈
    remote: remote::Sender,
    services: server::Services,
    auth: auth::Shared,
}

impl Web {
    pub fn new(remote: remote::Sender, services: server::Services) -> Self {
        let (tx, rx) = mpsc::channel();
        // cluster 用本機的網頁 API 處理別台轉過來的請求(web 沒有啟動也可以)
        services.cluster.set_router(server::local_api(tx.clone(), remote.clone(), services.clone()));
        Self {
            config: Config {
                port: DEFAULT_PORT,
                https: true,
                cert: DEFAULT_CERT.into(),
                key: DEFAULT_KEY.into(),
                public_port: DEFAULT_PUBLIC_PORT,
            },
            log_requests: true,
            running: None,
            tx,
            rx,
            restart_notice: false,
            remote,
            services,
            auth: auth::Shared::load(),
        }
    }

    /// 執行中, 但設定已經和啟動時不同
    fn restart_needed(&self) -> bool {
        self.running.as_ref().is_some_and(|r| r.config != self.config)
    }

    fn start(&mut self, ctx: &mut Ctx) {
        if let Some(r) = &self.running {
            ctx.warn(format!("web 已經在 port {} 執行中", r.config.port));
            return;
        }
        match server::start(
            &self.config,
            self.tx.clone(),
            self.remote.clone(),
            self.services.clone(),
            self.auth.clone(),
        ) {
            Ok((handle, notes)) => {
                for n in notes {
                    ctx.info(n);
                }
                self.running = Some(Running { handle, urls: Self::urls(&self.config), config: self.config.clone() });
                self.restart_notice = false;
                let scheme = if self.config.https { "https (http 會轉到 https)" } else { "http" };
                ctx.info(format!("web 已啟動, port {}, {scheme}", self.config.port));
                self.show_urls(ctx);
            }
            Err(e) => ctx.error(format!("web 無法啟動: {e}")),
        }
    }

    fn urls(cfg: &Config) -> Vec<String> {
        let scheme = if cfg.https { "https" } else { "http" };
        let port = cfg.port;
        let mut urls = vec![format!("{scheme}://localhost:{port}/")];
        urls.extend(server::local_ips().iter().map(|ip| format!("{scheme}://{ip}:{port}/")));
        urls
    }

    fn show_urls(&self, ctx: &mut Ctx) {
        let urls = match &self.running {
            Some(r) => r.urls.clone(),
            None => Self::urls(&self.config),
        };
        for url in urls {
            ctx.info(format!("  {url}"));
        }
    }

    /// 把伺服器傳回的請求紀錄輸出到 Message
    fn drain(&mut self, ctx: &mut Ctx) {
        while let Ok(line) = self.rx.try_recv() {
            if self.log_requests {
                ctx.info(line);
            }
        }
    }

    fn stop(&mut self) -> bool {
        match self.running.take() {
            Some(mut r) => {
                r.handle.stop();
                true
            }
            None => false,
        }
    }

    /// 修改需要 restart 才生效的設定
    fn set_server(&mut self, f: impl FnOnce(&mut Config)) {
        f(&mut self.config);
        self.restart_notice = self.restart_needed();
    }
}

impl Plugin for Web {
    fn name(&self) -> &str {
        "web"
    }

    fn description(&self) -> &str {
        "Web 伺服器"
    }

    /// 背景服務, 沒有畫面
    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![
            ("start", "啟動 web 伺服器"),
            ("stop", "關閉 web 伺服器"),
            ("restart", "重新啟動(套用新的設定)"),
            ("status", "顯示狀態與連線網址"),
            ("password <密碼>", "設定外部連線(Funnel、區網)登入用的密碼, 至少 8 個字; 已登入的裝置要重新登入"),
            ("password clear", "清除密碼: 外部連線全部擋掉"),
            ("logout", "登出所有外部登入的裝置"),
        ]
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("port", "Web 伺服器 port, 1~65535 (執行中修改需 restart)", DEFAULT_PORT.to_string()),
            ("https", "使用 https, http 連線會轉到 https (執行中修改需 restart)", "true".into()),
            ("cert", "https 憑證檔 (PEM), 和私鑰都不存在時自動產生自簽憑證", DEFAULT_CERT.into()),
            ("key", "https 私鑰檔 (PEM)", DEFAULT_KEY.into()),
            (
                "public_port",
                "公開入口 port, 只聽 127.0.0.1, 一律要登入; Tailscale Funnel 轉到這裡, 0 = 不開 (執行中修改需 restart)",
                DEFAULT_PUBLIC_PORT.to_string(),
            ),
            ("log_requests", "在 Message 顯示每個網頁請求", "true".into()),
            (
                "mobile_tabs",
                "手機底部分頁, 用逗號分隔, 最多 5 個, 一定要有 overview。可用: overview(總覽) cli(指令) settings(設定) 或 plugin 名稱(music weather books mail files cluster…)",
                DEFAULT_MOBILE_TABS.into(),
            ),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "port" => {
                let port = parse_usize(value, 1, 65535)? as u16;
                self.set_server(|c| c.port = port);
            }
            "https" => {
                let https = parse_bool(value)?;
                self.set_server(|c| c.https = https);
            }
            "cert" => self.set_server(|c| c.cert = PathBuf::from(value)),
            "key" => self.set_server(|c| c.key = PathBuf::from(value)),
            "public_port" => {
                let port = parse_usize(value, 0, 65535)? as u16;
                self.set_server(|c| c.public_port = port);
            }
            "log_requests" => self.log_requests = parse_bool(value)?,
            // 網頁直接讀設定值, 這裡只檢查格式
            "mobile_tabs" => check_mobile_tabs(value)?,
            _ => return Err(format!("不支援的設定 '{key}'")),
        }
        Ok(())
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["start"] => self.start(ctx),
            ["stop"] => {
                let stopped = self.stop();
                self.drain(ctx);
                if stopped {
                    ctx.info("web 已關閉");
                } else {
                    ctx.warn("web 沒有在執行");
                }
            }
            ["restart"] => {
                self.stop();
                self.drain(ctx);
                self.start(ctx);
            }
            ["status"] => match &self.running {
                Some(r) => {
                    let scheme = if r.config.https { "https" } else { "http" };
                    ctx.info(format!("web 執行中, port {}, {scheme}", r.config.port));
                    self.show_urls(ctx);
                    if self.restart_needed() {
                        ctx.warn("設定已變更, 執行 web restart 後生效");
                    }
                }
                None => ctx.info(format!("web 未啟動 (port {})", self.config.port)),
            },
            ["password"] => {
                if self.auth.has_password() {
                    ctx.info(format!("已設定外部連線密碼, {} 個裝置登入中", self.auth.session_count()));
                } else {
                    ctx.info("還沒有設定外部連線密碼: 外部連線全部擋掉。用 web password <密碼> 設定");
                }
            }
            ["password", "clear"] => match self.auth.clear_password() {
                Ok(()) => ctx.info("已清除密碼, 外部連線全部擋掉"),
                Err(e) => ctx.error(e),
            },
            ["password", pw] => match self.auth.set_password(pw) {
                Ok(()) => ctx.info("已設定外部連線密碼(之前登入的裝置要重新登入)"),
                Err(e) => ctx.error(e),
            },
            ["password", ..] => ctx.error("密碼不能有空白"),
            ["logout"] => match self.auth.logout_all() {
                Ok(n) => ctx.info(format!("已登出 {n} 個裝置")),
                Err(e) => ctx.error(e),
            },
            _ => ctx.error("用法: 輸入 'help web' 查看"),
        }
    }

    fn on_tick(&mut self, ctx: &mut Ctx) {
        if std::mem::take(&mut self.restart_notice) {
            ctx.warn("web 設定已變更, 執行 web restart 後生效");
        }
        self.drain(ctx);
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("Web", "web", "purple"))
    }

    fn web_card(&self) -> Option<Card> {
        let card = match &self.running {
            Some(r) => {
                let scheme = if r.config.https { "https" } else { "http" };
                let mut card = Card::new()
                    .status(Status::Good)
                    .summary(format!("執行中 · {scheme} · port {}", r.config.port))
                    .table([
                        ("狀態", "執行中".to_string()),
                        ("port", r.config.port.to_string()),
                        ("協定", scheme.to_string()),
                    ]);
                if self.restart_needed() {
                    card = card.text("設定已變更, 重新啟動後生效", Some(Status::Warning));
                }
                for url in r.urls.iter().filter(|u| !u.contains("localhost")) {
                    card = card.link(url.clone(), url.clone());
                }
                card.buttons(vec![
                    Button::new("重新啟動", "/web restart").confirm(),
                    Button::new("停止", "/web stop").confirm(),
                ])
            }
            None => Card::new()
                .status(Status::Off)
                .summary(format!("未啟動 · port {}", self.config.port))
                .text("web 伺服器沒有在執行", Some(Status::Off))
                .buttons(vec![Button::new("啟動", "/web start")]),
        };
        Some(card.toggle("在 Message 顯示網頁請求", "web.log_requests", self.log_requests))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

/// 手機底部分頁的預設值(總覽、音樂、天氣、資產、郵件)
const DEFAULT_MOBILE_TABS: &str = "overview,music,weather,assets,mail";

fn check_mobile_tabs(value: &str) -> Result<(), String> {
    let items: Vec<&str> = value.split([',', '，', '、']).map(str::trim).filter(|s| !s.is_empty()).collect();
    if items.is_empty() || items.len() > 5 {
        return Err("要有 1~5 個分頁, 用逗號分隔".into());
    }
    if !items.iter().any(|s| *s == "overview" || *s == "總覽") {
        return Err("一定要有 overview(總覽), 其他畫面都從總覽打開".into());
    }
    let mut seen = std::collections::HashSet::new();
    if let Some(dup) = items.iter().find(|s| !seen.insert(**s)) {
        return Err(format!("'{dup}' 重複了"));
    }
    Ok(())
}

#[cfg(test)]
mod mobile_tabs_tests {
    use super::*;

    #[test]
    fn check() {
        assert!(check_mobile_tabs(DEFAULT_MOBILE_TABS).is_ok());
        assert!(check_mobile_tabs("總覽, 音樂，郵件").is_ok());
        assert!(check_mobile_tabs("music,mail").is_err());
        assert!(check_mobile_tabs("overview,a,b,c,d,e").is_err());
        assert!(check_mobile_tabs("overview,mail,mail").is_err());
        assert!(check_mobile_tabs("").is_err());
    }
}
