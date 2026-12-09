//! 讀 iCalendar(.ics)訂閱: Google 日曆的「iCal 格式網址」、Outlook、iCloud、國定假日。
//!
//! 只讀 VEVENT 的 SUMMARY、DTSTART、DTEND、LOCATION、DESCRIPTION、RRULE、EXDATE;
//! RRULE 支援 FREQ=DAILY/WEEKLY/MONTHLY/YEARLY、INTERVAL、COUNT、UNTIL、BYDAY(每週的星期幾)。
//! 時間換成本地時間(有 TZID 時依那個時區, Z 結尾是 UTC)。

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, TimeZone};

#[derive(Debug, Clone, PartialEq)]
pub enum Freq {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rrule {
    pub freq: Freq,
    pub interval: u32,
    pub count: Option<u32>,
    pub until: Option<NaiveDateTime>,
    /// 每週的星期幾(1 = 週一 … 7 = 週日), 空的表示和開始那天一樣
    pub by_day: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IcsEvent {
    pub uid: String,
    pub title: String,
    /// 本地時間; 整天的是當天 00:00
    pub start: NaiveDateTime,
    /// 結束(不含); 整天的是最後一天的隔天 00:00
    pub end: Option<NaiveDateTime>,
    pub all_day: bool,
    pub location: String,
    pub description: String,
    pub rrule: Option<Rrule>,
    pub exdates: Vec<NaiveDate>,
}

/// 展開換行(下一行開頭是空白或 tab 表示接續)
fn unfold(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(rest) = line.strip_prefix([' ', '\t'])
            && let Some(last) = out.last_mut()
        {
            last.push_str(rest);
        } else {
            out.push(line.to_string());
        }
    }
    out
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() {
        if c == '\\' {
            match it.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(x) => out.push(x),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// 解析時間: (時間, 是否整天)
fn parse_dt(params: &str, value: &str) -> Option<(NaiveDateTime, bool)> {
    let value = value.trim();
    if params.contains("VALUE=DATE") && !params.contains("VALUE=DATE-TIME") || value.len() == 8 {
        let d = NaiveDate::parse_from_str(value, "%Y%m%d").ok()?;
        return Some((d.and_hms_opt(0, 0, 0)?, true));
    }
    let (v, utc) = match value.strip_suffix('Z') {
        Some(v) => (v, true),
        None => (value, false),
    };
    let t = NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%S").ok()?;
    let tzid = params.split(';').find_map(|p| p.strip_prefix("TZID=")).map(|z| z.trim_matches('"'));
    let local = if utc {
        chrono::Utc.from_utc_datetime(&t).with_timezone(&chrono::Local).naive_local()
    } else if let Some(tz) = tzid.and_then(|z| z.parse::<chrono_tz::Tz>().ok()) {
        tz.from_local_datetime(&t).earliest()?.with_timezone(&chrono::Local).naive_local()
    } else {
        t
    };
    Some((local, false))
}

fn weekday_num(s: &str) -> Option<u32> {
    // BYDAY 可能有序號(例如 1MO), 只取星期
    let d = s.trim_start_matches(|c: char| c.is_ascii_digit() || c == '-' || c == '+');
    ["MO", "TU", "WE", "TH", "FR", "SA", "SU"].iter().position(|x| *x == d).map(|i| i as u32 + 1)
}

fn parse_rrule(v: &str) -> Option<Rrule> {
    let mut r = Rrule { freq: Freq::Daily, interval: 1, count: None, until: None, by_day: Vec::new() };
    let mut freq = None;
    for part in v.split(';') {
        let (k, val) = part.split_once('=')?;
        match k {
            "FREQ" => {
                freq = Some(match val {
                    "DAILY" => Freq::Daily,
                    "WEEKLY" => Freq::Weekly,
                    "MONTHLY" => Freq::Monthly,
                    "YEARLY" => Freq::Yearly,
                    _ => return None,
                });
            }
            "INTERVAL" => r.interval = val.parse().ok().filter(|&n| n > 0)?,
            "COUNT" => r.count = val.parse().ok(),
            "UNTIL" => {
                r.until = parse_dt("", val)
                    .map(|(t, all_day)| if all_day { t + Duration::days(1) - Duration::seconds(1) } else { t });
            }
            "BYDAY" => r.by_day = val.split(',').filter_map(weekday_num).collect(),
            _ => {}
        }
    }
    r.freq = freq?;
    Some(r)
}

/// 行事曆的名稱(X-WR-CALNAME)
pub fn calendar_name(text: &str) -> Option<String> {
    unfold(text)
        .iter()
        .take_while(|l| *l != "BEGIN:VEVENT")
        .find_map(|l| l.strip_prefix("X-WR-CALNAME:").map(|v| unescape(v).trim().to_string()))
        .filter(|n| !n.is_empty())
}

/// 解析整個 .ics
pub fn parse(text: &str) -> Vec<IcsEvent> {
    let mut out = Vec::new();
    let mut cur: Option<IcsEvent> = None;
    let mut depth = 0; // VEVENT 裡的 VALARM 等不讀
    for line in unfold(text) {
        if line == "BEGIN:VEVENT" {
            cur = Some(IcsEvent {
                uid: String::new(),
                title: String::new(),
                start: NaiveDateTime::default(),
                end: None,
                all_day: false,
                location: String::new(),
                description: String::new(),
                rrule: None,
                exdates: Vec::new(),
            });
            depth = 0;
            continue;
        }
        let Some(ev) = cur.as_mut() else { continue };
        if line.starts_with("BEGIN:") {
            depth += 1;
            continue;
        }
        if line.starts_with("END:") && depth > 0 {
            depth -= 1;
            continue;
        }
        if line == "END:VEVENT" {
            if let Some(ev) = cur.take()
                && ev.start != NaiveDateTime::default()
            {
                out.push(ev);
            }
            continue;
        }
        if depth > 0 {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let (name, params) = key.split_once(';').unwrap_or((key, ""));
        match name {
            "UID" => ev.uid = value.to_string(),
            "SUMMARY" => ev.title = unescape(value),
            "LOCATION" => ev.location = unescape(value),
            "DESCRIPTION" => ev.description = unescape(value),
            "DTSTART" => {
                if let Some((t, all_day)) = parse_dt(params, value) {
                    ev.start = t;
                    ev.all_day = all_day;
                }
            }
            "DTEND" => ev.end = parse_dt(params, value).map(|x| x.0),
            "RRULE" => ev.rrule = parse_rrule(value),
            "EXDATE" => ev.exdates.extend(value.split(',').filter_map(|v| parse_dt(params, v)).map(|x| x.0.date())),
            _ => {}
        }
    }
    out
}

/// 某天加 n 個月(那個月沒有這一天時是 None)
fn add_months(d: NaiveDate, n: i64) -> Option<NaiveDate> {
    let m0 = d.year() as i64 * 12 + d.month0() as i64 + n;
    NaiveDate::from_ymd_opt((m0 / 12) as i32, (m0 % 12) as u32 + 1, d.day())
}

/// 在 [from, to] 之間開始(或還沒結束)的每一次: 回傳每次的開始時間
pub fn occurrences(ev: &IcsEvent, from: NaiveDate, to: NaiveDate) -> Vec<NaiveDateTime> {
    let len = ev.end.map_or(Duration::zero(), |e| e - ev.start).max(Duration::zero());
    // [開始, 結束) 和 [from 00:00, to 隔天 00:00) 有重疊
    let lo = from.and_hms_opt(0, 0, 0).unwrap_or_default();
    let hi = lo + Duration::days((to - from).num_days() + 1);
    let overlaps = |s: NaiveDateTime| s < hi && (s + len > lo || s >= lo);
    let Some(r) = &ev.rrule else {
        return if overlaps(ev.start) { vec![ev.start] } else { Vec::new() };
    };
    let time = ev.start.time();
    let start = ev.start.date();
    let mut out = Vec::new();
    let mut n = 0u32;
    let mut push = |d: NaiveDate, out: &mut Vec<NaiveDateTime>| -> bool {
        let s = d.and_time(time);
        if d < start {
            return true;
        }
        if r.until.is_some_and(|u| s > u) || r.count.is_some_and(|c| n >= c) || d > to {
            return false;
        }
        n += 1;
        if !ev.exdates.contains(&d) && overlaps(s) {
            out.push(s);
        }
        true
    };
    let step = r.interval as i64;
    for k in 0..5000i64 {
        let more = match r.freq {
            Freq::Daily => push(start + Duration::days(k * step), &mut out),
            Freq::Weekly => {
                let days =
                    if r.by_day.is_empty() { vec![start.weekday().number_from_monday()] } else { r.by_day.clone() };
                let monday =
                    start - Duration::days(start.weekday().num_days_from_monday() as i64) + Duration::weeks(k * step);
                let mut ok = true;
                let mut days = days;
                days.sort_unstable();
                for d in days {
                    if !push(monday + Duration::days(d as i64 - 1), &mut out) {
                        ok = false;
                        break;
                    }
                }
                ok
            }
            Freq::Monthly => match add_months(start, k * step) {
                Some(d) => push(d, &mut out),
                None => true,
            },
            Freq::Yearly => match add_months(start, k * step * 12) {
                Some(d) => push(d, &mut out),
                None => true,
            },
        };
        if !more {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    const SAMPLE: &str = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\nUID:a\r\nSUMMARY:行憲紀念日\\, 聖誕節\r\nDESCRIPTION:國定假日\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART;TZID=Asia/Taipei:20261201T100000\r\nDTEND;TZID=Asia/Taipei:20261201T113000\r\nRRULE:FREQ=WEEKLY;BYDAY=TU,TH;COUNT=4\r\nEXDATE;TZID=Asia/Taipei:20261203T100000\r\nUID:b\r\nSUMMARY:週會\r\nLOCATION:3F 會議\r\n 室\r\nBEGIN:VALARM\r\nDESCRIPTION:不要讀這個\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    #[test]
    fn parses_events() {
        let evs = parse(SAMPLE);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].title, "行憲紀念日, 聖誕節");
        assert!(evs[0].all_day);
        assert_eq!(evs[0].description, "國定假日");
        assert_eq!(evs[1].location, "3F 會議室");
        assert_eq!(evs[1].description, "");
        let r = evs[1].rrule.as_ref().unwrap();
        assert_eq!((r.freq.clone(), r.count, r.by_day.clone()), (Freq::Weekly, Some(4), vec![2, 4]));
        assert_eq!(evs[1].exdates, vec![d("2026-12-03")]);
    }

    #[test]
    fn expands_repeats() {
        let evs = parse(SAMPLE);
        // 整天: 只在 12/25
        assert_eq!(occurrences(&evs[0], d("2026-12-01"), d("2026-12-31")).len(), 1);
        assert!(occurrences(&evs[0], d("2026-12-26"), d("2026-12-31")).is_empty());
        // 每週二、四共 4 次, 12/3 跳過
        let days: Vec<String> =
            occurrences(&evs[1], d("2026-11-01"), d("2027-01-31")).iter().map(|t| t.date().to_string()).collect();
        // (時區: 測試機器的本地時間, 這裡只比日期)
        assert_eq!(days.len(), 3, "{days:?}");
        let r = parse_rrule("FREQ=MONTHLY;INTERVAL=2;UNTIL=20270401").unwrap();
        let e = IcsEvent {
            rrule: Some(r),
            start: d("2026-01-31").and_hms_opt(9, 0, 0).unwrap(),
            end: None,
            ..evs[0].clone()
        };
        let days: Vec<String> =
            occurrences(&e, d("2026-01-01"), d("2027-12-31")).iter().map(|t| t.date().to_string()).collect();
        // 31 號: 沒有 31 號的月份跳過
        assert_eq!(days, ["2026-01-31", "2026-03-31", "2026-05-31", "2026-07-31", "2027-01-31", "2027-03-31"]);
        let y = IcsEvent {
            rrule: parse_rrule("FREQ=YEARLY"),
            start: d("2020-03-05").and_hms_opt(0, 0, 0).unwrap(),
            end: None,
            ..evs[0].clone()
        };
        assert_eq!(occurrences(&y, d("2026-01-01"), d("2026-12-31")).len(), 1);
    }
}
