//! Brief plugin: 每日早報。每天早上(預設 07:30)整理一份, 推播重點, 點開看完整的。
//!
//! - 台指近(重點): 夜盤和日盤的收盤、漲跌、高低、成交量, 和加權指數收盤的價差
//! - 美股: 四大指數、重要個股(台積電 ADR、輝達、蘋果…)、VIX、美債殖利率、美元/台幣;
//!   台積電 ADR 換算成台幣和台股收盤比溢價
//! - 自選股: 前一個交易日漲跌最多的
//! - 天氣(第一個城市)、今天的行程、到期 / 過期的待辦、三天內的訂閱扣款
//! - 只在放資產、AI 的那一台產生(自選股、訂閱在那裡); 存在 brief.json

pub mod market;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{Datelike, NaiveDate, NaiveDateTime, NaiveTime};
use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};
use market::{Index, Txf};

const FILE: &str = crate::data_path!("brief.json");
const DEFAULT_TIME: &str = "07:30";
/// 過了推播時間多久以內還補送(例如那時候在重新開機); 再晚就不送了
const LATE_MINS: i64 = 180;
const WEEK: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Weather {
    pub city: String,
    pub desc: String,
    pub code: u8,
    pub min: f64,
    pub max: f64,
    /// 降雨機率 %
    pub prob: f64,
    pub alerts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Event {
    /// "全天" 或 "HH:MM"
    pub when: String,
    pub title: String,
    pub location: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Todo {
    pub title: String,
    pub due: String,
    pub overdue: bool,
    pub priority: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Payment {
    pub name: String,
    pub amount: f64,
    pub cur: String,
    pub date: String,
    pub days: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Mover {
    pub code: String,
    pub name: String,
    pub price: f64,
    pub change: f64,
    pub pct: f64,
    pub held: bool,
}

/// 台積電 ADR 換算: 1 ADR = 5 股
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Adr {
    /// 換算成每股台幣
    pub twd: f64,
    /// 台股 2330 收盤
    pub tw: f64,
    /// 溢價 %
    pub premium: f64,
    pub fx: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Brief {
    /// YYYY-MM-DD
    pub date: String,
    /// 產生的時間(unix 秒)
    pub made: i64,
    pub txf: Txf,
    pub us: Vec<Index>,
    #[serde(default)]
    pub us_error: String,
    pub adr: Option<Adr>,
    pub movers: Vec<Mover>,
    pub weather: Option<Weather>,
    pub events: Vec<Event>,
    pub todos: Vec<Todo>,
    pub payments: Vec<Payment>,
}

fn signed(v: f64, d: usize) -> String {
    let s = format!("{:.*}", d, v.abs());
    if v > 0.0 {
        format!("+{s}")
    } else if v < 0.0 {
        format!("-{s}")
    } else {
        s
    }
}

/// 千分位
pub fn thousands(v: f64, d: usize) -> String {
    let s = format!("{:.*}", d, v.abs());
    let (int, frac) = s.split_once('.').map_or((s.as_str(), ""), |(a, b)| (a, b));
    let mut out = String::new();
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    if !frac.is_empty() {
        out.push('.');
        out.push_str(frac);
    }
    if v < 0.0 { format!("-{out}") } else { out }
}

impl Brief {
    /// 推播的標題, 例如「早報 12/30(三)」
    pub fn title(&self) -> String {
        let d = NaiveDate::parse_from_str(&self.date, "%Y-%m-%d").ok();
        d.map_or_else(
            || "早報".into(),
            |d| format!("早報 {}/{}({})", d.month(), d.day(), WEEK[d.weekday().num_days_from_monday() as usize]),
        )
    }

    /// 台指近一行, 例如「台指近 夜盤 39,250 +149 (+0.38%)」
    pub fn txf_line(&self) -> Option<String> {
        let s = self.txf.latest()?;
        let kind = if s.kind == "night" { "夜盤" } else { "日盤" };
        Some(format!("台指近 {kind} {} {} ({}%)", thousands(s.price, 0), signed(s.change, 0), signed(s.pct, 2)))
    }

    /// 推播的內容(手機通知只看得到幾行: 台指近、美股、天氣與今天的事)
    pub fn body(&self) -> String {
        let mut lines = Vec::new();
        if let Some(l) = self.txf_line() {
            lines.push(l);
        }
        let us: Vec<String> = ["費城半導體", "那斯達克", "台積電 ADR"]
            .iter()
            .filter_map(|n| self.us.iter().find(|i| i.name == *n))
            .map(|i| format!("{} {}%", i.name.replace("費城半導體", "費半"), signed(i.pct, 2)))
            .collect();
        if !us.is_empty() {
            lines.push(us.join(" · "));
        }
        let mut day = Vec::new();
        if let Some(w) = &self.weather {
            let mut s = format!("{} {} {:.0}–{:.0}°", w.city, w.desc, w.min, w.max);
            if w.prob >= 30.0 {
                s.push_str(&format!(" 降雨 {:.0}%", w.prob));
            }
            day.push(s);
        }
        if !self.events.is_empty() {
            day.push(format!("行程 {}", self.events.len()));
        }
        if !self.todos.is_empty() {
            day.push(format!("待辦 {}", self.todos.len()));
        }
        if !self.payments.is_empty() {
            day.push(format!("扣款 {}", self.payments.len()));
        }
        if !day.is_empty() {
            lines.push(day.join(" · "));
        }
        if lines.is_empty() { "今天沒有特別的事".into() } else { lines.join("\n") }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Stored {
    /// 最後一次推播的日期
    #[serde(default)]
    sent: String,
    #[serde(default)]
    brief: Option<Brief>,
}

#[derive(Clone)]
pub struct Deps {
    pub weather: crate::plugins::weather::Shared,
    pub calendar: crate::plugins::calendar::Shared,
    pub todo: crate::plugins::todo::Shared,
    pub subs: crate::plugins::subs::Shared,
    pub assets: crate::plugins::assets::Shared,
    pub ai: crate::plugins::ai::Shared,
}

struct Inner {
    file: PathBuf,
    deps: Option<Deps>,
    stored: Mutex<Stored>,
    /// 推播時間 HH:MM(空白不推播)
    time: Mutex<String>,
    weekdays_only: AtomicBool,
    busy: AtomicBool,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

pub fn now_local() -> NaiveDateTime {
    chrono::Local::now().naive_local()
}

fn parse_time(s: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(s.trim(), "%H:%M").ok()
}

impl Shared {
    pub fn new(deps: Deps) -> Self {
        Self::build(PathBuf::from(FILE), Some(deps))
    }

    fn build(file: PathBuf, deps: Option<Deps>) -> Self {
        let stored = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self(Arc::new(Inner {
            file,
            deps,
            stored: Mutex::new(stored),
            time: Mutex::new(DEFAULT_TIME.into()),
            weekdays_only: AtomicBool::new(false),
            busy: AtomicBool::new(false),
        }))
    }

    fn save(&self) {
        if self.0.file.as_os_str().is_empty() {
            return;
        }
        let s = self.0.stored.lock().unwrap().clone();
        let _ = crate::util::write_atomic(&self.0.file, &serde_json::to_vec_pretty(&s).unwrap_or_default());
    }

    /// 這台要不要做早報(AI 在別台的話那台做)
    fn here(&self) -> bool {
        self.0.deps.as_ref().is_some_and(|d| d.ai.remote().is_none())
    }

    pub fn latest(&self) -> Option<Brief> {
        self.0.stored.lock().unwrap().brief.clone()
    }

    pub fn time(&self) -> String {
        self.0.time.lock().unwrap().clone()
    }

    pub fn busy(&self) -> bool {
        self.0.busy.load(Ordering::Acquire)
    }

    /// 現在整理一份(會連網路, 十幾秒)
    pub fn make(&self) -> Result<Brief, String> {
        let deps = self.0.deps.clone().ok_or("早報沒有設定")?;
        if self.0.busy.swap(true, Ordering::AcqRel) {
            return Err("正在整理, 等一下".into());
        }
        let b = build(&deps, now_local());
        self.0.busy.store(false, Ordering::Release);
        self.0.stored.lock().unwrap().brief = Some(b.clone());
        self.save();
        Ok(b)
    }

    /// 到了推播時間就整理一份, 回傳要推播的(一天一次)
    pub fn take_due(&self, now: NaiveDateTime) -> Option<Brief> {
        if !self.here() {
            return None;
        }
        let at = parse_time(&self.time())?;
        let today = now.date();
        if self.0.weekdays_only.load(Ordering::Relaxed) && today.weekday().num_days_from_monday() >= 5 {
            return None;
        }
        let mins = (now.time() - at).num_minutes();
        let date = today.format("%Y-%m-%d").to_string();
        if !(0..=LATE_MINS).contains(&mins) || self.0.stored.lock().unwrap().sent == date {
            return None;
        }
        // 先記下來: 失敗也不要每 30 秒重試一次
        self.0.stored.lock().unwrap().sent = date;
        self.save();
        self.make().ok()
    }
}

/// 整理一份早報
fn build(d: &Deps, now: NaiveDateTime) -> Brief {
    let today = now.date();
    // 市場的資料同時抓
    let (txf, (us, us_error)) = std::thread::scope(|s| {
        let a = s.spawn(market::fetch_txf);
        let b = s.spawn(market::fetch_us);
        (a.join().unwrap_or_default(), b.join().unwrap_or_default())
    });
    let mut b = Brief {
        date: today.format("%Y-%m-%d").to_string(),
        made: crate::util::now(),
        txf,
        us,
        us_error,
        ..Brief::default()
    };

    // 自選股: 漲跌幅最大的幾檔(前一個交易日)
    let view = d.assets.watchlist();
    let mut movers: Vec<Mover> = view
        .rows
        .iter()
        .filter(|r| !["t00", "o00", "TXF", "MXF", "TMF"].contains(&r.code.as_str()))
        .filter_map(|r| {
            Some(Mover {
                code: r.code.clone(),
                name: r.name.clone(),
                price: r.price?,
                change: r.change?,
                pct: r.pct?,
                held: r.held,
            })
        })
        .collect();
    // 台積電 ADR 溢價
    if let (Some(adr), Some(tw), Some(fx)) = (
        b.us.iter().find(|i| i.name == "台積電 ADR"),
        view.rows.iter().find(|r| r.code == "2330").and_then(|r| r.price),
        b.us.iter().find(|i| i.name == "美元/台幣").map(|i| i.price).or_else(|| d.assets.twd_rate("USD")),
    ) {
        let twd = adr.price * fx / 5.0;
        b.adr = Some(Adr { twd, tw, premium: (twd / tw - 1.0) * 100.0, fx });
    }
    movers.sort_by(|a, b| b.pct.abs().total_cmp(&a.pct.abs()));
    movers.truncate(8);
    b.movers = movers;

    // 天氣: 第一個城市的今天
    if let Some(c) = d.weather.cities().into_iter().next()
        && let Some(f) = &c.forecast
        && let Some(day) = f.daily.iter().find(|x| x.date == b.date).or(f.daily.first())
    {
        b.weather = Some(Weather {
            city: c.loc.name.clone(),
            desc: crate::plugins::weather::api::describe(day.code).into(),
            code: day.code,
            min: day.min,
            max: day.max,
            prob: day.prob,
            alerts: f.alerts.iter().map(|a| a.title.clone()).collect(),
        });
    }

    // 今天的行程
    b.events = d
        .calendar
        .occurrences(today, today)
        .into_iter()
        .filter(|o| !o.holiday || o.all_day)
        .map(|o| Event {
            when: if o.all_day { "全天".into() } else { o.start.get(11..16).unwrap_or("").into() },
            title: o.title,
            location: o.location,
        })
        .collect();
    b.events.sort_by(|a, b| (a.when != "全天", &a.when).cmp(&(b.when != "全天", &b.when)));

    // 今天到期、已經過期的待辦
    let mut todos: Vec<Todo> = d
        .todo
        .list()
        .into_iter()
        .filter(|t| !t.done)
        .filter_map(|t| {
            let due = t.due.clone()?;
            let day = NaiveDate::parse_from_str(due.get(..10)?, "%Y-%m-%d").ok()?;
            (day <= today).then(|| Todo { title: t.title, due, overdue: day < today, priority: t.priority })
        })
        .collect();
    todos.sort_by(|a, b| (a.priority, &a.due).cmp(&(b.priority, &b.due)));
    todos.truncate(10);
    b.todos = todos;

    // 三天內的扣款
    b.payments = d
        .subs
        .list()
        .into_iter()
        .filter(|s| !s.cancelled)
        .filter_map(|s| {
            let day = NaiveDate::parse_from_str(&s.next, "%Y-%m-%d").ok()?;
            let days = (day - today).num_days();
            (0..=3).contains(&days).then_some(Payment {
                name: s.name,
                amount: s.amount,
                cur: s.cur,
                date: s.next,
                days,
            })
        })
        .collect();
    b.payments.sort_by_key(|p| p.days);
    b
}

// ---------------------------------------------------------------- plugin

pub struct BriefPlugin {
    shared: Shared,
}

impl BriefPlugin {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for BriefPlugin {
    fn name(&self) -> &str {
        "brief"
    }

    fn description(&self) -> &str {
        "每日早報: 台指近(夜盤)、美股、自選股、天氣、行程、待辦"
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("早報", "brief", "orange"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("brief")
    }

    fn web_card(&self) -> Option<Card> {
        let Some(b) = self.shared.latest() else {
            return Some(Card::new().summary(format!("每天 {} 推播", self.shared.time())));
        };
        let mut card = Card::new().summary(b.txf_line().unwrap_or_else(|| b.title()));
        let mut rows = vec![("日期", b.date.clone())];
        if let Some(l) = b.txf_line() {
            rows.push(("台指近", l.trim_start_matches("台指近 ").to_string()));
        }
        for n in ["費城半導體", "那斯達克"] {
            if let Some(i) = b.us.iter().find(|i| i.name == n) {
                rows.push((if n == "費城半導體" { "費半" } else { "那斯達克" }, format!("{}%", signed(i.pct, 2))));
            }
        }
        card = card.table(rows);
        Some(card)
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("now", "現在整理一份早報並顯示(不推播)"), ("show", "顯示最近一份")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("time", "每天推播早報的時間 HH:MM(空白不推播)", DEFAULT_TIME.into()),
            ("weekdays_only", "只在週一到週五推播", "false".into()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "time" => {
                let v = value.trim();
                if !v.is_empty() && parse_time(v).is_none() {
                    return Err("時間請用 HH:MM, 例如 07:30".into());
                }
                *self.shared.0.time.lock().unwrap() = v.to_string();
                Ok(())
            }
            "weekdays_only" => {
                let v = match value.trim() {
                    "true" => true,
                    "false" => false,
                    _ => return Err("請用 true 或 false".into()),
                };
                self.shared.0.weekdays_only.store(v, Ordering::Relaxed);
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        let b = match args {
            ["now"] => match self.shared.make() {
                Ok(b) => b,
                Err(e) => return ctx.error(e),
            },
            ["show"] | [] => match self.shared.latest() {
                Some(b) => b,
                None => return ctx.info("brief: 還沒有早報, 用 'brief now' 整理一份"),
            },
            _ => return ctx.error("用法: 輸入 'help brief' 查看"),
        };
        ctx.info(format!("  {}", b.title()));
        for l in b.body().lines() {
            ctx.info(format!("  {l}"));
        }
        if !b.txf.error.is_empty() {
            ctx.warn(format!("  台指近: {}", b.txf.error));
        }
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use market::Session;

    #[test]
    fn texts() {
        assert_eq!(thousands(39250.0, 0), "39,250");
        assert_eq!(thousands(-1234567.891, 2), "-1,234,567.89");
        assert_eq!(thousands(950.0, 0), "950");
        let b = Brief {
            date: "2026-12-30".into(),
            txf: Txf {
                night: Some(Session {
                    kind: "night".into(),
                    date: "2026-12-29".into(),
                    price: 39250.0,
                    prev: 39101.0,
                    change: 149.0,
                    pct: 0.381,
                    ..Session::default()
                }),
                ..Txf::default()
            },
            us: vec![Index { name: "費城半導體".into(), pct: 1.234, ..Index::default() }],
            weather: Some(Weather {
                city: "台北".into(),
                desc: "晴".into(),
                min: 18.0,
                max: 25.4,
                ..Weather::default()
            }),
            events: vec![Event::default(), Event::default()],
            ..Brief::default()
        };
        assert_eq!(b.title(), "早報 12/30(三)");
        assert_eq!(b.body(), "台指近 夜盤 39,250 +149 (+0.38%)\n費半 +1.23%\n台北 晴 18–25° · 行程 2");
    }

    #[test]
    fn due_once_a_day() {
        let s = Shared::build(PathBuf::new(), None);
        // 沒有 deps(測試): 不在這台做
        let t = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap().and_hms_opt(7, 31, 0).unwrap();
        assert!(s.take_due(t).is_none());
        assert_eq!(parse_time("7:30"), NaiveTime::from_hms_opt(7, 30, 0));
        assert!(parse_time("25:00").is_none());
    }
}
