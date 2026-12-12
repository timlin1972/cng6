//! 寫回 Google 日曆: 新增的行程不存在本機, 透過使用者自己部署的 Apps Script(`utils/google-calendar.gs`)
//! 寫到他的 Google 日曆, 之後從 Google 日曆的 .ics 訂閱看到。
//!
//! - 設定: Apps Script 的網頁應用程式網址與密語, 存在 `calendar-google.json`(權限 600, 只在這台)
//! - 不用 Google Cloud 專案與 OAuth: Apps Script 以使用者本人的身分執行, 不會過期
//! - 寫上去之後到訂閱更新之前(Google 的 .ics 有時要等一陣子), 先用「同步中」的暫存顯示
//!   (`calendar-google-pending.json`), 訂閱裡出現同一個 UID 或過了 3 天就拿掉
//! - Google 日曆(訂閱)裡的行程也可以在 cng6 修改、刪除(Apps Script 依 iCalUID 找到它);
//!   重複的改整個系列。Google 的重複規則 cng6 表示不了時(每兩週、到某天為止…), 只能改標題、地點、備註
//! - 改了、刪了之後到訂閱更新之前, 一樣先用暫存的顯示

use chrono::{Duration, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{ALL_DAY_HOUR, Event, parse_when};
use crate::plugins::todo::repeat;

pub const CONFIG_FILE: &str = "calendar-google.json";
pub const PENDING_FILE: &str = "calendar-google-pending.json";
/// Apps Script 的程式碼(網頁上可以複製)
pub const SCRIPT: &str = include_str!("../../../utils/google-calendar.gs");
/// 「同步中」最多顯示多久
pub const PENDING_MAX_SECS: i64 = 3 * 86400;
const URL_PREFIX: &str = "https://script.google.com/macros/s/";
/// Google 的提醒最多 4 週前
const MAX_REMIND: i64 = 40320;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub url: String,
    pub secret: String,
    /// 寫到哪一本(Apps Script 回報的名稱, 顯示用)
    #[serde(default)]
    pub calendar: String,
}

/// 寫上去、訂閱還沒看到的變更(event.id 是 Google 的 iCalUID)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pending {
    pub event: Event,
    pub at: i64,
    #[serde(default)]
    pub kind: Kind,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// 新增, 或改了時間: 用這份取代訂閱裡的
    #[default]
    Full,
    /// 只改了標題、地點、備註: 時間與重複照訂閱的
    Text,
    /// 刪掉了: 訂閱裡的先不顯示
    Deleted,
}

/// Google(.ics)的重複規則 → cng6 的規則; 表示不了的(每兩週、COUNT、UNTIL、有例外)是 Err
pub fn rule_of(ev: &super::ics::IcsEvent) -> Result<Option<String>, ()> {
    use super::ics::Freq;
    use chrono::Datelike;
    let Some(r) = &ev.rrule else { return Ok(None) };
    if r.interval != 1 || r.count.is_some() || r.until.is_some() || !ev.exdates.is_empty() {
        return Err(());
    }
    let d = ev.start.date();
    let rule = match r.freq {
        Freq::Daily if r.by_day.is_empty() => "daily".to_string(),
        Freq::Weekly => {
            let mut days = if r.by_day.is_empty() { vec![d.weekday().number_from_monday()] } else { r.by_day.clone() };
            days.sort_unstable();
            days.dedup();
            if days == [1, 2, 3, 4, 5] {
                "weekdays".to_string()
            } else {
                format!("weekly:{}", days.iter().map(u32::to_string).collect::<Vec<_>>().join(","))
            }
        }
        Freq::Monthly if r.by_day.is_empty() => format!("monthly:{}", d.day()),
        Freq::Yearly if r.by_day.is_empty() => format!("yearly:{:02}-{:02}", d.month(), d.day()),
        _ => return Err(()),
    };
    Ok(Some(rule))
}

pub fn check(url: &str, secret: &str) -> Result<(), String> {
    let url = url.trim();
    if !url.starts_with(URL_PREFIX) || !url.ends_with("/exec") {
        return Err(format!("網址應該是 {URL_PREFIX}…/exec(Apps Script「網頁應用程式」的網址)"));
    }
    if secret.trim().chars().count() < 8 {
        return Err("密語至少 8 個字".into());
    }
    Ok(())
}

/// 網址只給後面一段(網址本身不算祕密, 但沒必要整個顯示)
pub fn url_hint(url: &str) -> String {
    let id = url.trim_end_matches("/exec").rsplit('/').next().unwrap_or("");
    let n = id.chars().count();
    format!("…{}", id.chars().skip(n.saturating_sub(6)).collect::<String>())
}

fn local_ms(t: NaiveDateTime) -> i64 {
    chrono::Local
        .from_local_datetime(&t)
        .earliest()
        .map_or_else(|| t.and_utc().timestamp_millis(), |d| d.timestamp_millis())
}

/// 給 Apps Script 的行程內容(見 google-calendar.gs 的 create)
pub fn payload(ev: &Event) -> Result<Value, String> {
    let (mut start, all_day) = parse_when(&ev.start).ok_or("開始時間不對")?;
    let len = ev.end.as_deref().and_then(parse_when).map(|(e, _)| e - start);
    // 重複: 從第一次符合規則的那天開始(Google 不顯示不符合規則的開始日)
    if let Some(d) = ev.repeat.as_deref().and_then(|r| repeat::first_from(r, start.date())) {
        start = d.and_time(start.time());
    }
    let (s, e) = if all_day {
        // cng6 整天的結束是最後一天(含), Google 是隔天(不含)
        let last = start + len.unwrap_or_else(Duration::zero);
        (json!(start.date().to_string()), json!((last.date() + Duration::days(1)).to_string()))
    } else {
        // 沒有結束時間: 一個小時(Google 的預設)
        (json!(local_ms(start)), json!(local_ms(start + len.unwrap_or_else(|| Duration::hours(1)))))
    };
    // 提醒: cng6 整天的行程從當天早上 9 點往前算, Google 從 0 點往前算
    let remind = ev.remind.map(|m| if all_day { m - ALL_DAY_HOUR as i64 * 60 } else { m }.clamp(0, MAX_REMIND));
    Ok(json!({
        "title": ev.title, "location": ev.location, "notes": ev.notes, "allDay": all_day,
        "start": s, "end": e, "remind": remind, "repeat": ev.repeat,
    }))
}

/// 呼叫 Apps Script; 回傳它的回應(ok 是 true 的)
fn call(cfg: &Config, mut body: Value) -> Result<Value, String> {
    body["secret"] = json!(cfg.secret);
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(40)))
        .user_agent("cng6 calendar")
        .http_status_as_error(false)
        .build()
        .new_agent();
    // Apps Script 先回 302 轉到 googleusercontent.com, ureq 會改用 GET 跟過去拿結果
    let mut res = agent.post(&cfg.url).send_json(&body).map_err(|e| format!("無法連到 Apps Script: {e}"))?;
    let status = res.status().as_u16();
    let text = res.body_mut().with_config().limit(1024 * 1024).read_to_string().unwrap_or_default();
    let v: Value = serde_json::from_str(&text).map_err(|_| match status {
        404 => "找不到這個 Apps Script(404), 網址對嗎? 部署作業還在嗎?".to_string(),
        // 不是所有人都能存取時, Google 回登入頁(HTML)
        _ => format!(
            "Apps Script 的回應不是 JSON(HTTP {status}): 部署時「誰可以存取」要選「所有人」, 「執行身分」選「我」"
        ),
    })?;
    if v["ok"].as_bool() == Some(true) {
        Ok(v)
    } else {
        Err(format!("Google 日曆: {}", v["error"].as_str().unwrap_or("不明的錯誤")))
    }
}

/// 舊版的 Apps Script 沒有修改、刪除
fn old_script(e: String) -> String {
    if e.contains("不支援的動作") {
        "Apps Script 是舊版的, 不能修改或刪除: 把新的程式碼(行事曆 → 訂閱 → 寫回 Google 日曆 → 重新設定 → 複製程式碼)\
         貼到 script.google.com 取代舊的(SECRET 留著), 存檔後「部署」→「管理部署作業」→ 編輯 → 版本選「新版本」→ 部署"
            .into()
    } else {
        e
    }
}

/// 修改 Google 上的行程; set_time: 改時間與重複, set_remind: 改提醒
pub fn update(cfg: &Config, id: &str, ev: &Event, set_time: bool, set_remind: bool) -> Result<(), String> {
    let mut p = payload(ev)?;
    p["setTime"] = json!(set_time);
    p["keepRemind"] = json!(!set_remind);
    call(cfg, json!({ "op": "update", "id": id, "event": p })).map(|_| ()).map_err(old_script)
}

/// 刪除 Google 上的行程(重複的整個系列)
pub fn delete(cfg: &Config, id: &str) -> Result<(), String> {
    call(cfg, json!({ "op": "delete", "id": id })).map(|_| ()).map_err(old_script)
}

/// 測試設定; 回傳日曆的名稱
pub fn ping(cfg: &Config) -> Result<String, String> {
    Ok(call(cfg, json!({ "op": "ping" }))?["calendar"].as_str().unwrap_or("").to_string())
}

/// 寫一個行程; 回傳 Google 的 iCalUID
pub fn create(cfg: &Config, ev: &Event) -> Result<String, String> {
    let v = call(cfg, json!({ "op": "create", "event": payload(ev)? }))?;
    v["id"].as_str().filter(|s| !s.is_empty()).map(str::to_string).ok_or_else(|| "Apps Script 沒有回傳行程的 id".into())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    fn ev(start: &str, end: Option<&str>) -> Event {
        Event {
            id: "x".into(),
            title: "t".into(),
            start: start.into(),
            end: end.map(Into::into),
            location: String::new(),
            notes: String::new(),
            remind: None,
            repeat: None,
            created: 0,
            updated: 0,
            by: String::new(),
        }
    }

    #[test]
    fn all_day_end_is_exclusive() {
        let p = payload(&ev("2026-12-24", Some("2026-12-26"))).unwrap();
        assert_eq!(
            (p["start"].as_str(), p["end"].as_str(), p["allDay"].as_bool()),
            (Some("2026-12-24"), Some("2026-12-27"), Some(true))
        );
        let p = payload(&ev("2026-12-24", None)).unwrap();
        assert_eq!(p["end"], "2026-12-25");
    }

    #[test]
    fn timed_default_one_hour() {
        let p = payload(&ev("2026-12-24 10:00", None)).unwrap();
        assert_eq!(p["end"].as_i64().unwrap() - p["start"].as_i64().unwrap(), 3_600_000);
        let p = payload(&ev("2026-12-24 10:00", Some("2026-12-24 10:30"))).unwrap();
        assert_eq!(p["end"].as_i64().unwrap() - p["start"].as_i64().unwrap(), 1_800_000);
    }

    #[test]
    fn repeat_starts_on_first_match_and_remind() {
        // 2026-12-24 是週四; 每週一 → 12/28
        let mut e = ev("2026-12-24", None);
        e.repeat = Some("weekly:1".into());
        e.remind = Some(24 * 60); // 前一天早上 9 點
        let p = payload(&e).unwrap();
        assert_eq!((p["start"].as_str(), p["remind"].as_i64()), (Some("2026-12-28"), Some(15 * 60)));
        e.remind = Some(0); // 當天 9 點: Google 最多到 0 點
        assert_eq!(payload(&e).unwrap()["remind"], 0);
    }

    /// 假的 Apps Script: POST 回 302, 跟過去的 GET 回 JSON(和 Google 的行為一樣)
    pub(in crate::plugins::calendar) fn fake_script(reply: &'static str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/exec", l.local_addr().unwrap());
        let h = std::thread::spawn(move || {
            let mut posted = String::new();
            for _ in 0..2 {
                let (mut c, _) = l.accept().unwrap();
                let mut r = BufReader::new(c.try_clone().unwrap());
                let mut first = String::new();
                r.read_line(&mut first).unwrap();
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    r.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap();
                    }
                }
                if first.starts_with("POST") {
                    let mut b = vec![0; len];
                    r.read_exact(&mut b).unwrap();
                    posted = String::from_utf8(b).unwrap();
                    c.write_all(
                        b"HTTP/1.1 302 Found\r\nLocation: /result\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap();
                } else {
                    assert!(first.starts_with("GET /result"), "{first}");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    );
                    c.write_all(resp.as_bytes()).unwrap();
                }
            }
            posted
        });
        (url, h)
    }

    #[test]
    fn create_follows_redirect() {
        let (url, h) = fake_script(r#"{"ok":true,"id":"abc123@google.com"}"#);
        let cfg = Config { url, secret: "s3cret-words".into(), calendar: String::new() };
        let id = create(&cfg, &ev("2026-12-24 10:00", None)).unwrap();
        assert_eq!(id, "abc123@google.com");
        let posted: Value = serde_json::from_str(&h.join().unwrap()).unwrap();
        assert_eq!((posted["op"].as_str(), posted["secret"].as_str()), (Some("create"), Some("s3cret-words")));
        assert_eq!(posted["event"]["title"], "t");
    }

    #[test]
    fn script_error_is_reported() {
        let (url, h) = fake_script(r#"{"ok":false,"error":"密語不對"}"#);
        let cfg = Config { url, secret: "wrong-secret".into(), calendar: String::new() };
        assert_eq!(ping(&cfg).unwrap_err(), "Google 日曆: 密語不對");
        h.join().unwrap();
    }

    #[test]
    fn rules_from_ics() {
        let text = |rrule: &str| {
            format!(
                "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:a\nDTSTART;VALUE=DATE:20261224\n{rrule}SUMMARY:x\nEND:VEVENT\nEND:VCALENDAR\n"
            )
        };
        let rule = |rr: &str| rule_of(&super::super::ics::parse(&text(rr))[0]);
        assert_eq!(rule(""), Ok(None));
        assert_eq!(rule("RRULE:FREQ=DAILY\n"), Ok(Some("daily".into())));
        assert_eq!(rule("RRULE:FREQ=WEEKLY\n"), Ok(Some("weekly:4".into())));
        assert_eq!(rule("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\n"), Ok(Some("weekdays".into())));
        assert_eq!(rule("RRULE:FREQ=WEEKLY;BYDAY=FR,MO\n"), Ok(Some("weekly:1,5".into())));
        assert_eq!(rule("RRULE:FREQ=MONTHLY\n"), Ok(Some("monthly:24".into())));
        assert_eq!(rule("RRULE:FREQ=YEARLY\n"), Ok(Some("yearly:12-24".into())));
        assert_eq!(rule("RRULE:FREQ=WEEKLY;INTERVAL=2\n"), Err(()));
        assert_eq!(rule("RRULE:FREQ=DAILY;COUNT=3\n"), Err(()));
        assert_eq!(rule("RRULE:FREQ=DAILY\nEXDATE;VALUE=DATE:20261225\n"), Err(()));
    }

    #[test]
    fn checks() {
        assert!(check("https://script.google.com/macros/s/AKfy/exec", "12345678").is_ok());
        assert!(check("https://example.com/exec", "12345678").is_err());
        assert!(check("https://script.google.com/macros/s/AKfy/exec", "short").is_err());
        assert_eq!(url_hint("https://script.google.com/macros/s/AKfycbx123456/exec"), "…123456");
    }
}
