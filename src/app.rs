//! App: 管理 plugin、panel 顯示狀態、指令分派與版面配置。
//!
//! CLI 是多層次的: 單獨輸入一個群組名稱(例如 `panel`)就會進入該層,
//! 之後輸入的指令都相對於該層解讀(`toggle message` 等同 `panel toggle message`)。

use std::collections::{HashMap, VecDeque};

use ratatui::Frame;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Constraint, Layout};
use ratatui::widgets::Clear;

use unicode_width::UnicodeWidthStr;

use crate::help_view::HelpView;
use crate::menu_view::{ItemKind, MenuEvent, MenuItem, MenuView};
use crate::parse::{quote_arg, split_args};
use crate::plugin::{Action, Ctx, Event, Level, PanelRect, Plugin, SettingRow, complete_from_help, is_placeholder};
use crate::plugins::{
    books::{self, Books},
    cli::Cli,
    cluster::{self, Cluster},
    files::{self, Files},
    invoice::{self, Invoice},
    mail::{self, Mail},
    menu::Menu,
    message::Message,
    music::{self, Music},
    settings::SettingsPanel,
    system::SystemInfo,
    terminal::{self, Terminal},
    todo::{self, Todo},
    update::{self, Update},
    wallpaper::{self, Wallpaper},
    weather::{self, Weather},
    web::Web,
    worldclock::{self, WorldClock},
};
use crate::remote::{self, Candidate, Op, Reply, Request};
use crate::settings::Settings;
use crate::webui::{AppInfo, WebMeta};

mod commands;
mod complete;
mod menu;
mod settings;
mod web_cli;

use complete::complete_path;

const CLI: &str = "cli";
/// 系統設定檔
pub const SETTINGS_FILE: &str = "settings.conf";
/// 單次處理最多執行的指令數, 防止 script 互相 source 造成無窮迴圈
const MAX_EXECUTE: usize = 10_000;

/// 只能在 TUI 使用的指令(網頁 CLI 不能執行, 也不會出現在補完)
const TUI_ONLY: &[&str] = &["panel", "focus", "menu", "cli", "message"];

/// 最多記住幾個遠端連線的層次
const MAX_SESSIONS: usize = 64;

/// 核心(非 plugin)的指令群組
const CORE_GROUPS: &[(&str, &str)] = &[("panel", "panel 顯示控制"), ("plugin", "plugin 資訊")];

/// 在任何層次都可以使用的指令
const GLOBAL_HELP: &[(&str, &str)] = &[
    ("help [cmd]", "顯示說明"),
    ("?", "(按鍵) 立即列出游標位置可用的指令"),
    ("..", "回上一層"),
    ("exit", "回上一層, 在最上層時離開程式"),
    ("/", "回最上層"),
    ("/<cmd>", "從最上層執行指令, 例如 /panel list"),
    ("quit | q", "離開程式 (Ctrl-C 亦可)"),
    ("restart", "重新啟動 cng6, 載入新編譯的版本"),
    ("echo <text>", "輸出文字"),
    ("source <file>", "執行 script 檔"),
];

/// 最上層的單一指令(非群組)
const TOP_CMDS: &[(&str, &str)] = &[("focus [name]", "查看/切換 focus 到 panel 或 cli")];

/// 按鍵說明
const KEY_HELP: &[(&str, &str)] = &[
    ("Esc", "panel 有 focus 時: 回到 CLI; CLI: 清除輸入/回上一層"),
    ("Ctrl-N / Ctrl-P", "切換 focus 到下一個/上一個 panel (含 CLI)"),
    ("?", "CLI: 列出游標位置可用的指令; panel: 顯示該 panel 的說明"),
    ("Tab", "補完"),
    ("↑ / ↓", "指令歷史"),
    ("PgUp / PgDn", "捲動 Message"),
    ("F10", "開啟/關閉選單"),
    ("Ctrl-C", "離開程式"),
];

/// 全域指令(給 `?` 與 Tab 使用)
const GLOBAL_CMDS: &[(&str, &str)] = &[
    ("help", "顯示說明"),
    ("..", "回上一層"),
    ("exit", "回上一層, 在最上層時離開程式"),
    ("quit", "離開程式"),
    ("restart", "重新啟動 cng6, 載入新編譯的版本"),
    ("echo", "輸出文字"),
    ("source", "執行 script 檔"),
];

const PANEL_HELP: &[(&str, &str)] = &[
    ("list", "列出所有 panel 的顯示狀態與位置"),
    ("show <name> [x1 y1 x2 y2]", "顯示 panel, 可同時指定位置"),
    ("hide <name>", "隱藏 panel"),
    ("toggle <name> [x1 y1 x2 y2]", "切換 panel 顯示, 可同時指定位置"),
    ("rect <name> [x1 y1 x2 y2]", "查看/設定 panel 位置"),
    ("reset <name>", "panel 位置恢復預設"),
    ("help <name>", "顯示 panel 的使用說明視窗"),
];
/// 位置參數的說明(給 `?` 使用)
const RECT_PARAMS: &[(&str, &str)] = &[
    ("<x1>", "左上角 x (0~100%)"),
    ("<y1>", "左上角 y (0~100%)"),
    ("<x2>", "右下角 x (0~100%)"),
    ("<y2>", "右下角 y (0~100%)"),
];
const PLUGIN_HELP: &[(&str, &str)] = &[("list", "列出所有 plugin")];

pub struct App {
    plugins: Vec<Box<dyn Plugin>>,
    /// 目前顯示的 panel(依顯示順序)
    visible: Vec<String>,
    /// 用指令設定過的 panel 位置, 沒有設定的使用 plugin 的預設值
    rects: HashMap<String, PanelRect>,
    /// 目前有 focus 的 panel, None 表示 CLI
    focus: Option<String>,
    /// 開啟中的說明視窗(modal)
    help_view: Option<HelpView>,
    /// 開啟中的選單視窗(modal)
    menu: Option<MenuView>,
    /// 系統設定(設定檔)
    settings: Settings,
    /// CLI 目前所在的層次, 空的表示最上層
    path: Vec<String>,
    running: bool,
    /// restart 指令: 結束後重新啟動
    restart: bool,
    /// 網頁 CLI 送來的請求
    remote_rx: remote::Receiver,
    /// 每個遠端連線所在的層次
    sessions: HashMap<String, Vec<String>>,
    /// 執行遠端請求時, 收集輸出(不送到 TUI)
    capture: Option<Reply>,
}

impl App {
    pub fn new() -> Self {
        let (remote_tx, remote_rx) = remote::channel();
        let mut app = Self {
            plugins: Vec::new(),
            visible: Vec::new(),
            rects: HashMap::new(),
            focus: None,
            help_view: None,
            menu: None,
            settings: Settings::new(SETTINGS_FILE),
            path: Vec::new(),
            running: true,
            restart: false,
            remote_rx,
            sessions: HashMap::new(),
            capture: None,
        };
        // 預設必備的 plugin
        app.register(Box::new(Cli::new()));
        app.register(Box::new(Message::new()));
        // 其他 plugin
        app.register(Box::new(SystemInfo::new()));
        app.register(Box::new(SettingsPanel::new()));
        app.register(Box::new(Menu));
        // 桌布: plugin 負責設定與指令, web 讀取同一份狀態
        let wallpaper = wallpaper::Shared::new();
        app.register(Box::new(Wallpaper::new(wallpaper.clone())));
        // 音樂: plugin 負責下載與檔案管理, web 提供播放
        let music = music::Shared::new();
        app.register(Box::new(Music::new(music.clone())));
        // 影片: plugin 負責下載與檔案管理, web 提供播放
        let video = crate::plugins::video::Shared::new();
        app.register(Box::new(crate::plugins::video::VideoPlugin::new(video.clone())));
        // 天氣: plugin 在背景更新, web 讀取同一份資料
        let weather = weather::Shared::new();
        app.register(Box::new(Weather::new(weather.clone())));
        let worldclock = worldclock::Shared::new();
        app.register(Box::new(WorldClock::new(worldclock.clone())));
        // 計算機: 只有網頁畫面
        app.register(Box::new(crate::plugins::calc::Calc));
        // 台北交通: 只有網頁畫面
        app.register(Box::new(crate::plugins::transit::Transit));
        // 文件掃描: 只有網頁畫面
        app.register(Box::new(crate::plugins::docscan::DocScan));
        // Claude Code 額度: statusLine 送來的用量, 給 Ulanzi 按鍵讀
        let claude = crate::plugins::claude::Shared::new();
        app.register(Box::new(crate::plugins::claude::Claude::new(claude.clone())));
        // 電子書: plugin 負責書庫與轉檔, web 提供閱讀器
        let books = books::Shared::new();
        app.register(Box::new(Books::new(books.clone())));
        // 檔案管理員: plugin 負責設定(根目錄)與回收桶指令, web 提供操作介面
        let files = files::Shared::new();
        // 網路磁碟: 把設定裡的掛上(背景)
        files.smb.start();
        app.register(Box::new(Files::new(files.clone())));
        // 待辦清單: 整個 cluster 共用一份(由 cluster 同步)
        let todo = todo::Shared::new();
        app.register(Box::new(Todo::new(todo.clone())));
        // 行事曆: 整個 cluster 共用一份(由 cluster 同步), 可以訂閱 .ics
        let calendar = crate::plugins::calendar::Shared::new();
        calendar.start_refresh();
        app.register(Box::new(crate::plugins::calendar::Calendar::new(calendar.clone())));
        // 互傳: 手機和電腦之間傳文字與檔案
        let drop = crate::plugins::drop::Shared::new();
        app.register(Box::new(crate::plugins::drop::Drop::new(drop.clone())));
        // 筆記: notebook/ 資料夾的 .md / .txt
        let notes = crate::plugins::notes::Shared::new();
        app.register(Box::new(crate::plugins::notes::Notes::new(notes.clone())));
        // 相簿: photos/ 資料夾的照片
        let photos = crate::plugins::photos::Shared::new();
        app.register(Box::new(crate::plugins::photos::Photos::new(photos.clone())));
        // Cluster: plugin 在背景連 MQTT, web 顯示群組裡每台機器的狀態
        let cluster = cluster::Shared::new();
        app.register(Box::new(Cluster::new(
            cluster.clone(),
            remote_tx.clone(),
            books.clone(),
            music.clone(),
            wallpaper.clone(),
            todo.clone(),
            calendar.clone(),
            notes.shared_dir(),
            claude.clone(),
        )));
        // 郵件: plugin 在背景連 Gmail(IMAP), web 提供信箱畫面
        let mail = mail::Shared::new();
        app.register(Box::new(Mail::new(mail.clone())));
        // 相簿從郵件匯入照片用
        photos.set_mail(mail.clone());
        // 電子發票: 從 Gmail 收集, 開獎後自動對獎, 中獎的加到待辦
        let invoice = invoice::Shared::new(mail.clone(), todo.clone());
        app.register(Box::new(Invoice::new(invoice.clone())));
        // AI 助理(Gemini): API key 只放一台, 其他機器經由 cluster 使用
        let ai = crate::plugins::ai::Shared::new(crate::plugins::ai::tools::Deps {
            mail: mail.clone(),
            todo: todo.clone(),
            calendar: calendar.clone(),
            invoice: invoice.clone(),
            weather: weather.clone(),
            cluster: cluster.clone(),
            music: music.clone(),
            notes: notes.clone(),
            books: books.clone(),
            photos: photos.clone(),
            docs: Default::default(),
            items: Default::default(),
        });
        app.register(Box::new(crate::plugins::ai::Ai::new(ai.clone())));
        // 古地名: 用 AI 查舊地名在今天的哪裡, 標在地圖上
        let oldplace = crate::plugins::oldplace::Shared::new(ai.clone());
        app.register(Box::new(crate::plugins::oldplace::Oldplace::new(oldplace.clone())));
        // 英文: AI 情境對話、生字本、每日閱讀(和 AI 同一台)
        let english = crate::plugins::english::Shared::new(ai.clone());
        app.register(Box::new(crate::plugins::english::English::new(english.clone())));
        // 資產: 銀行帳戶(截圖給 AI 讀交易), 只存一台(和 AI 同一台)
        let assets = crate::plugins::assets::Shared::new(ai.clone());
        app.register(Box::new(crate::plugins::assets::Assets::new(assets.clone())));
        // 自選股與到價提醒(資料和報價都在資產)
        app.register(Box::new(crate::plugins::assets::watch::Stocks::new(assets.clone())));
        // 訂閱與固定支出: 從資產的交易和郵件找(和資產同一台)
        let subs = crate::plugins::subs::Shared::new(assets.clone(), ai.clone(), mail.clone());
        app.register(Box::new(crate::plugins::subs::Subs::new(subs.clone())));
        // 每日早報: 台指近(夜盤)、美股、自選股、天氣、行程、待辦(和資產同一台)
        let brief = crate::plugins::brief::Shared::new(crate::plugins::brief::Deps {
            weather: weather.clone(),
            calendar: calendar.clone(),
            todo: todo.clone(),
            subs: subs.clone(),
            assets: assets.clone(),
            ai: ai.clone(),
        });
        app.register(Box::new(crate::plugins::brief::BriefPlugin::new(brief.clone())));
        // 文件歸檔: 讀文字(OCR)、全文搜尋, AI 整理標題與標籤
        let docs = crate::plugins::docs::Shared::new(ai.clone(), mail.clone());
        ai.set_docs(docs.clone());
        app.register(Box::new(crate::plugins::docs::DocsPlugin::new(docs.clone())));
        // 物品與保固: 放在哪、保固到哪天, 收據連結到文件歸檔
        let items = crate::plugins::items::Shared::new(docs.clone(), ai.clone(), mail.clone());
        ai.set_items(items.clone());
        app.register(Box::new(crate::plugins::items::Items::new(items.clone())));
        // 終端機: 網頁上的 shell(cluster 也能開別台的)
        let terminal = terminal::Shared::new();
        app.register(Box::new(Terminal::new(terminal.clone())));
        // 自動更新: 背景檢查 Git, 有新版時編譯並重新啟動(cluster 傳輸中會延後)
        let update = update::Shared::new();
        app.register(Box::new(Update::new(update.clone(), cluster.clone())));
        // 推播通知: 新郵件、發票中獎送到訂閱的手機/電腦(網頁關著也收得到)
        let push = crate::plugins::web::push::Shared::new();
        {
            let push = push.clone();
            mail.on_notice(Box::new(move |n| {
                // 發票的通知: account 是「發票」或信箱名稱, from 是「中獎」之類的說明
                let invoice = n.from.contains('獎');
                push.notify(crate::plugins::web::push::Message {
                    title: if invoice { format!("發票 · {}", n.from) } else { n.from.clone() },
                    body: if invoice { n.subject.clone() } else { format!("{}\n{}", n.subject, n.account) },
                    tag: format!("mail-{}", n.id),
                    mail: (!n.msg.is_empty()).then(|| (n.account.clone(), n.msg.clone())),
                    app: None,
                });
            }));
        }
        // 待辦到期提醒: 每 30 秒檢查一次(每台都檢查, 送給訂閱這台的裝置; 同一項的 tag 一樣, 不會重複顯示)
        {
            let (todo, push) = (todo.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    for it in todo.take_due(chrono::Local::now().naive_local()) {
                        let due = it.due.clone().unwrap_or_default();
                        let mut body =
                            format!("到期 {due} · 優先順序{}", crate::plugins::todo::priority_name(it.priority));
                        if let Some(n) = it.notes.lines().find(|l| !l.trim().is_empty()) {
                            body.push('\n');
                            body.push_str(n.trim());
                        }
                        push.notify(crate::plugins::web::push::Message {
                            // 標出標籤(例如「待辦(公司): ...」)
                            title: match todo.tag_names(&it.tags) {
                                t if t.is_empty() => format!("待辦: {}", it.title),
                                t => format!("待辦({}): {}", t.join("、"), it.title),
                            },
                            body,
                            tag: format!("todo-{}", it.id),
                            mail: None,
                            app: Some("todo".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_secs(30));
                }
            });
        }
        // 保固提醒: 30 天內到期、剛過期時各提醒一次(每小時檢查)
        {
            let (items, push) = (items.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    for (it, days) in items.take_reminders(crate::plugins::items::today()) {
                        let when = match days {
                            d if d < 0 => format!("已經在 {} 過期", it.warranty_until),
                            0 => "今天到期".into(),
                            d => format!("剩 {d} 天 ({} 到期)", it.warranty_until),
                        };
                        let mut body = format!("保固{when}");
                        if !it.warranty_note.is_empty() {
                            body.push('\n');
                            body.push_str(&it.warranty_note);
                        }
                        push.notify(crate::plugins::web::push::Message {
                            title: format!("保固: {}", it.name),
                            body,
                            tag: format!("items-{}", it.id),
                            mail: None,
                            app: Some("items".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_secs(3600));
                }
            });
        }
        // 到價提醒: 盤中每分鐘檢查(資料只在資產那一台, 別台沒有自選股就什麼都不做)
        {
            let (assets, push) = (assets.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(60));
                    for f in assets.check_price_alerts() {
                        push.notify(crate::plugins::web::push::Message {
                            title: f.title(),
                            body: f.body(),
                            tag: format!("stocks-{}-{}", f.code, f.alert.id),
                            mail: None,
                            app: Some("stocks".into()),
                        });
                    }
                }
            });
        }
        // 訂閱扣款提醒: 扣款前幾天提醒一次(每小時檢查; 先等設定讀進來)
        {
            let (subs, push) = (subs.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(60));
                    subs.refresh();
                    for (s, days) in subs.take_reminders(crate::plugins::subs::today()) {
                        let when = if days == 0 { "今天".to_string() } else { format!("{days} 天後({})", s.next) };
                        push.notify(crate::plugins::web::push::Message {
                            title: format!("訂閱: {}", s.name),
                            body: format!(
                                "{when}扣款 {} {} · {}",
                                s.cur,
                                crate::plugins::subs::fmt_money(s.amount),
                                crate::plugins::subs::cycle_label(&s.cycle)
                            ),
                            tag: format!("subs-{}", s.id),
                            mail: None,
                            app: Some("subs".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_mins(59));
                }
            });
        }
        // 早報: 每天到了設定的時間整理一份並推播(先等設定讀進來)
        {
            let (brief, push) = (brief.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(30));
                    if let Some(b) = brief.take_due(crate::plugins::brief::now_local()) {
                        push.notify(crate::plugins::web::push::Message {
                            title: b.title(),
                            body: b.body(),
                            tag: format!("brief-{}", b.date),
                            mail: None,
                            app: Some("brief".into()),
                        });
                    }
                }
            });
        }
        // 行事曆提醒: 每 30 秒檢查一次(同一次行程的 tag 一樣, 不會重複顯示)
        {
            let (calendar, push) = (calendar.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    for o in calendar.take_reminders(chrono::Local::now().naive_local()) {
                        let mut body = crate::plugins::calendar::when_text(&o);
                        if !o.location.is_empty() {
                            body.push_str(&format!(" · {}", o.location));
                        }
                        push.notify(crate::plugins::web::push::Message {
                            title: format!("行程: {}", o.title),
                            body,
                            tag: format!("event-{}-{}", o.id, o.start),
                            mail: None,
                            app: Some("calendar".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_secs(30));
                }
            });
        }
        // AI 定時任務、自動描述新照片(推播用來通知定時任務的結果)
        ai.set_push(push.clone());
        ai.start_scheduler();
        // 備份: 超過 48 小時沒有成功就推播提醒(一天最多一次, 早上 9 點後)
        {
            let push = push.clone();
            std::thread::spawn(move || {
                loop {
                    if let Some((title, body)) = crate::plugins::backup::take_alert(chrono::Local::now()) {
                        push.notify(crate::plugins::web::push::Message {
                            title,
                            body,
                            tag: "backup-stale".into(),
                            mail: None,
                            app: Some("system".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_secs(600));
                }
            });
        }
        // 那年今日: 每天早上推播一次(有往年今天的照片才送)
        {
            let (photos, push) = (photos.clone(), push.clone());
            std::thread::spawn(move || {
                loop {
                    let now = chrono::Local::now().naive_local();
                    let list = photos.take_memories(now);
                    if !list.is_empty() {
                        use chrono::Datelike;
                        let mut years: Vec<i32> = list
                            .iter()
                            .filter_map(|p| chrono::DateTime::from_timestamp(p.taken, 0))
                            .map(|t| now.year() - t.with_timezone(&chrono::Local).year())
                            .collect();
                        years.sort_unstable();
                        years.dedup();
                        let ago: Vec<String> = years.iter().map(|y| format!("{y} 年前")).collect();
                        push.notify(crate::plugins::web::push::Message {
                            title: "那年今日".into(),
                            body: format!("{}的今天, {} 張照片", ago.join("、"), list.len()),
                            tag: "photos-memories".into(),
                            mail: None,
                            app: Some("photos".into()),
                        });
                    }
                    std::thread::sleep(std::time::Duration::from_secs(60));
                }
            });
        }
        app.register(Box::new(Web::new(
            remote_tx,
            crate::plugins::web::server::Services {
                wallpaper,
                music,
                video,
                docs,
                items,
                weather,
                worldclock,
                books,
                files,
                cluster,
                update,
                mail,
                terminal,
                todo,
                calendar,
                drop,
                notes,
                photos,
                invoice,
                push,
                ai,
                oldplace,
                english,
                assets,
                subs,
                brief,
                claude,
            },
        )));
        app
    }

    /// 註冊新的 plugin。新功能只要實作 `Plugin` 再在這裡註冊即可。
    /// 每個 plugin 的名稱自動成為一個 CLI 群組(層次)。
    pub fn register(&mut self, plugin: Box<dyn Plugin>) {
        self.plugins.push(plugin);
    }

    pub fn running(&self) -> bool {
        self.running
    }

    /// 結束時是否要重新啟動(restart 指令)
    pub fn restart_requested(&self) -> bool {
        self.restart
    }

    fn find(&self, name: &str) -> Option<usize> {
        self.plugins.iter().position(|p| p.name() == name)
    }

    fn broadcast(&mut self, ev: &Event) {
        // 執行遠端請求時: 輸出與補完結果回給網頁, 層次與歷史不影響 TUI
        if let Some(cap) = self.capture.as_mut() {
            match ev {
                Event::Output(level, text) => return cap.output.push((*level, text.clone())),
                Event::Completed { replacement, .. } => {
                    cap.replacement = Some(replacement.clone());
                    return;
                }
                Event::PathChanged(_) | Event::AddHistory(_) => return,
                Event::SettingsChanged(_) => {}
            }
        }
        for p in &mut self.plugins {
            p.on_event(ev);
        }
    }

    /// 是否為可以進入的群組
    fn is_group(&self, path: &[&str]) -> bool {
        match path {
            [name] => {
                CORE_GROUPS.iter().any(|(g, _)| g == name)
                    || self.find(name).is_some_and(|i| self.plugins[i].is_group())
            }
            _ => false,
        }
    }

    /// 是否為一般 panel(可以顯示、focus)
    fn is_panel(&self, name: &str) -> bool {
        self.find(name).is_some_and(|i| self.plugins[i].is_panel())
    }

    /// panel 目前的位置
    /// 優先順序: `panel rect` 指令設定的位置 > 設定檔的預設位置 > plugin 的預設位置
    fn rect_of(&self, name: &str) -> PanelRect {
        if let Some(r) = self.rects.get(name) {
            return *r;
        }
        self.default_rect_of(name)
    }

    /// panel 的預設位置(設定檔 > plugin 的預設位置), `panel reset` 會回到這個位置
    fn default_rect_of(&self, name: &str) -> PanelRect {
        let from_settings = self
            .settings
            .get(&format!("panel.{name}.rect"))
            .and_then(|v| PanelRect::parse(&v.split_whitespace().collect::<Vec<_>>()).ok());
        from_settings
            .unwrap_or_else(|| self.find(name).map(|i| self.plugins[i].default_rect()).unwrap_or(PanelRect::FULL))
    }

    fn set_path(&mut self, path: Vec<String>) {
        self.path = path;
        let ev = Event::PathChanged(self.path.clone());
        self.broadcast(&ev);
    }

    fn prompt(&self) -> String {
        format!("{}>", self.path.join(" "))
    }

    // ---------------------------------------------------------------- input

    pub fn on_key(&mut self, key: KeyEvent) {
        let mut ctx = Ctx::new();
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);

        // 系統保留鍵, 不會傳給 plugin
        match key.code {
            KeyCode::Char('c') if ctrl => {
                ctx.execute("quit");
                self.process(ctx.take());
                return;
            }
            _ if self.help_view.is_some() => {
                // 說明畫面開啟時, 按鍵都給它
                if self.help_view.as_mut().is_some_and(|h| h.on_key(key)) {
                    self.help_view = None;
                }
                return;
            }
            // F10: 開啟/關閉選單(說明視窗開著時除外)
            KeyCode::F(10) if self.menu.is_some() => {
                self.menu = None;
                return;
            }
            KeyCode::F(10) => {
                self.process(vec![Action::OpenMenu]);
                return;
            }
            _ if self.menu.is_some() => {
                // 選單開啟時, 按鍵都給它
                self.menu_key(key);
                return;
            }
            KeyCode::Char('?') if self.focus.is_some() => {
                let name = self.focus.clone().unwrap_or_default();
                self.help_view = Some(self.build_help(&name));
                return;
            }
            KeyCode::Char('n') if ctrl => return self.cycle_focus(1),
            KeyCode::Char('p') if ctrl => return self.cycle_focus(-1),
            KeyCode::Esc if self.focus.is_some() => {
                self.focus = None;
                return;
            }
            _ => {}
        }

        match self.focus.clone() {
            // panel 有 focus: 只有該 panel 收到按鍵
            Some(name) => {
                if let Some(i) = self.find(&name) {
                    self.plugins[i].on_key(key, &mut ctx);
                }
            }
            // CLI 有 focus: CLI 優先處理, 沒處理的按鍵(例如 PgUp)再交給顯示中的 panel
            None => {
                let order = std::iter::once(CLI.to_string()).chain(self.visible.iter().cloned());
                for name in order.collect::<Vec<_>>() {
                    if let Some(i) = self.find(&name)
                        && self.plugins[i].on_key(key, &mut ctx)
                    {
                        break;
                    }
                }
            }
        }
        self.process(ctx.take());
    }

    /// 依序切換 focus: CLI → 顯示中的 panel(依顯示順序) → CLI
    fn cycle_focus(&mut self, step: isize) {
        let mut ring: Vec<Option<String>> = vec![None];
        ring.extend(self.visible.iter().cloned().map(Some));
        let cur = ring.iter().position(|f| *f == self.focus).unwrap_or(0) as isize;
        let next = (cur + step).rem_euclid(ring.len() as isize) as usize;
        self.focus = ring[next].clone();
    }

    /// 定時呼叫所有 plugin 的 on_tick
    pub fn tick(&mut self) {
        let mut ctx = Ctx::new();
        for p in &mut self.plugins {
            p.on_tick(&mut ctx);
        }
        self.process(ctx.take());
    }

    /// 執行一行指令(例如程式啟動時執行 startup script)
    pub fn execute(&mut self, line: &str) {
        self.process(vec![Action::Execute(line.to_string())]);
    }

    fn process(&mut self, actions: Vec<Action>) {
        let mut queue: VecDeque<Action> = actions.into();
        let mut executed = 0;
        while let Some(action) = queue.pop_front() {
            match action {
                Action::Output(level, text) => self.broadcast(&Event::Output(level, text)),
                Action::Execute(line) => {
                    executed += 1;
                    if executed > MAX_EXECUTE {
                        queue.retain(|a| !matches!(a, Action::Execute(_)));
                        queue.push_front(Action::Output(
                            Level::Error,
                            format!("執行超過 {MAX_EXECUTE} 個指令, 已中止(script 是否互相 source?)"),
                        ));
                        continue;
                    }
                    let mut ctx = Ctx::new();
                    let shown = crate::plugin::redact_secret(&line).unwrap_or_else(|| line.clone());
                    ctx.push(Action::Output(Level::Command, format!("{} {shown}", self.prompt())));
                    self.run_line(&line, &mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::Complete(before) => {
                    let mut ctx = Ctx::new();
                    self.complete(&before, &mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::Describe(before) => {
                    let mut ctx = Ctx::new();
                    self.describe(&before, &mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::AddHistory(line) => self.broadcast(&Event::AddHistory(line)),
                Action::SetSetting(key, value) => {
                    let mut ctx = Ctx::new();
                    self.set_setting(&key, Some(&value), &mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::ResetSetting(key) => {
                    let mut ctx = Ctx::new();
                    self.set_setting(&key, None, &mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::LoadSettings => {
                    let mut ctx = Ctx::new();
                    self.reload_settings(&mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::SaveSettings => {
                    let mut ctx = Ctx::new();
                    self.save_settings(&mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::OpenMenu | Action::Quit if self.capture.is_some() => {
                    self.broadcast(&Event::Output(Level::Error, "這個指令只能在 TUI 使用".into()));
                }
                Action::OpenMenu => {
                    self.menu = Some(MenuView::new());
                    let mut ctx = Ctx::new();
                    self.menu_refresh(&mut ctx);
                    requeue(&mut queue, ctx);
                }
                Action::Quit => self.running = false,
                Action::Restart => {
                    self.restart = true;
                    self.running = false;
                }
            }
        }
    }

    // ----------------------------------------------------------- completion

    /// 解讀一行指令: 先處理全域指令, 其餘接在目前層次之後執行
    fn run_line(&mut self, line: &str, ctx: &mut Ctx) {
        let (absolute, rest) = match line.trim().strip_prefix('/') {
            Some(r) => (true, r),
            None => (false, line),
        };
        let owned = split_args(rest);
        let tokens: Vec<&str> = owned.iter().map(String::as_str).collect();
        let base = if absolute { Vec::new() } else { self.path.clone() };
        let mut full: Vec<&str> = base.iter().map(String::as_str).collect();

        let Some((&cmd, args)) = tokens.split_first() else {
            if absolute {
                self.set_path(Vec::new());
            }
            return;
        };

        match cmd {
            "help" | "?" => {
                full.extend_from_slice(args);
                self.cmd_help(&full, ctx);
            }
            "quit" | "q" => ctx.quit(),
            "restart" => {
                ctx.warn("重新啟動中…");
                ctx.push(Action::Restart);
            }
            ".." | "exit" => {
                if !self.path.is_empty() {
                    let mut p = self.path.clone();
                    p.pop();
                    self.set_path(p);
                } else if cmd == "exit" {
                    ctx.quit();
                } else {
                    ctx.warn("已在最上層");
                }
            }
            "echo" => ctx.info(args.join(" ")),
            "source" => Self::cmd_source(args, ctx),
            _ => {
                full.extend_from_slice(&tokens);
                if self.capture.is_some()
                    && let Some(first) = full.first()
                    && TUI_ONLY.contains(first)
                {
                    ctx.error(format!("'{first}' 只能在 TUI 使用"));
                    return;
                }
                if self.is_group(&full) {
                    self.set_path(full.iter().map(std::string::ToString::to_string).collect());
                } else {
                    self.dispatch(&full, ctx);
                }
            }
        }
    }

    /// 執行完整路徑的指令, 例如 `["panel", "show", "message"]`
    fn dispatch(&mut self, full: &[&str], ctx: &mut Ctx) {
        let Some((&cmd, args)) = full.split_first() else {
            return;
        };
        match cmd {
            "panel" => self.cmd_panel(args, ctx),
            "focus" => self.cmd_focus(args, ctx),
            "plugin" => self.cmd_plugin(args, ctx),
            _ => match self.find(cmd) {
                Some(i) => self.plugins[i].handle_command(args, ctx),
                None => ctx.error(format!("不認識的指令 '{}', 輸入 'help' 查看說明", full.join(" "))),
            },
        }
    }

    pub fn render(&mut self, frame: &mut Frame) {
        let [panels_area, cli_area] = Layout::vertical([Constraint::Min(0), Constraint::Length(1)]).areas(frame.area());

        // 依顯示順序繪製, 重疊時後顯示的在上層
        for name in self.visible.clone() {
            let area = self.rect_of(&name).to_area(panels_area);
            if area.width == 0 || area.height == 0 {
                continue;
            }
            if let Some(i) = self.find(&name) {
                let focused = self.focus.as_deref() == Some(name.as_str());
                frame.render_widget(Clear, area);
                self.plugins[i].render(frame, area, focused);
            }
        }

        if let Some(i) = self.find(CLI) {
            self.plugins[i].render(frame, cli_area, self.focus.is_none());
        }

        if let Some(m) = self.menu.as_mut() {
            m.render(frame, frame.area());
        }

        // 說明視窗蓋在最上面
        if let Some(h) = self.help_view.as_mut() {
            h.render(frame, frame.area());
        }
    }
}

/// 把新產生的 action 插在佇列最前面, 保持輸出順序
fn requeue(queue: &mut VecDeque<Action>, mut ctx: Ctx) {
    for a in ctx.take().into_iter().rev() {
        queue.push_front(a);
    }
}
