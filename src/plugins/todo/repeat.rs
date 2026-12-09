//! 重複的待辦: 規則與下一次的日期。
//!
//! 規則(存檔用的寫法):
//! - `daily`         每天
//! - `weekdays`      平日(週一到週五)
//! - `weekly:1,3`    每週幾(1 = 週一 … 7 = 週日, 可以好幾天)
//! - `monthly:5`     每月幾號(那個月沒有這一天時用最後一天, 例如 31 號在 2 月是 28/29 號)
//! - `yearly:03-05`  每年幾月幾號(2/29 在平年是 2/28)
//!
//! 輸入時也可以用中文: 每天、平日、每週一、每週一三五、每月5號、每月底、每年3/5

use chrono::{Datelike, Duration, NaiveDate};

const WEEK: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];

/// 解析規則(英文或中文); 空字串、「不重複」是 None
pub fn parse(s: &str) -> Result<Option<String>, String> {
    let s = s.trim().replace([' ', '　'], "");
    let bad = || format!("看不懂重複規則「{s}」(例如: 每天、平日、每週一、每月5號、每年3/5)");
    if s.is_empty() || matches!(s.as_str(), "none" | "不重複" | "無" | "no") {
        return Ok(None);
    }
    let lower = s.to_lowercase();
    if matches!(lower.as_str(), "daily" | "每天" | "每日" | "天天") {
        return Ok(Some("daily".into()));
    }
    if matches!(lower.as_str(), "weekdays" | "平日" | "工作日" | "週一到週五" | "每週一到五") {
        return Ok(Some("weekdays".into()));
    }
    // 英文寫法
    if let Some(v) = lower.strip_prefix("weekly:") {
        let days: Vec<u32> =
            v.split(',').map(|d| d.trim().parse::<u32>().map_err(|_| bad())).collect::<Result<_, _>>()?;
        return weekly(days).ok_or_else(bad).map(Some);
    }
    if let Some(v) = lower.strip_prefix("monthly:") {
        let d: u32 = v.parse().map_err(|_| bad())?;
        return (1..=31).contains(&d).then(|| Some(format!("monthly:{d}"))).ok_or_else(bad);
    }
    if let Some(v) = lower.strip_prefix("yearly:") {
        return yearly(v, '-').ok_or_else(bad).map(Some);
    }
    // 中文: 每週一三五、每星期一、每禮拜一
    for p in ["每週", "每周", "每星期", "每禮拜", "每个星期", "每個星期"] {
        if let Some(v) = s.strip_prefix(p) {
            let v = v.replace(['、', ',', '，'], "");
            let mut days = Vec::new();
            for c in v.chars() {
                match WEEK.iter().position(|w| w.starts_with(c)).or((c == '天').then_some(6)) {
                    Some(i) => days.push(i as u32 + 1),
                    None => return Err(bad()),
                }
            }
            return weekly(days).ok_or_else(bad).map(Some);
        }
    }
    // 每月5號、每月 5 日、每月底
    if let Some(v) = s.strip_prefix("每月").or_else(|| s.strip_prefix("每個月")) {
        if matches!(v, "底" | "最後一天") {
            return Ok(Some("monthly:31".into()));
        }
        let d: u32 = v.trim_end_matches(['號', '号', '日']).parse().map_err(|_| bad())?;
        return (1..=31).contains(&d).then(|| Some(format!("monthly:{d}"))).ok_or_else(bad);
    }
    // 每年3/5、每年3月5日
    if let Some(v) = s.strip_prefix("每年") {
        let v = v.replace('月', "/").replace(['日', '號', '号'], "");
        return yearly(&v, '/').ok_or_else(bad).map(Some);
    }
    Err(bad())
}

fn weekly(mut days: Vec<u32>) -> Option<String> {
    days.sort_unstable();
    days.dedup();
    if days.is_empty() || days.iter().any(|d| !(1..=7).contains(d)) {
        return None;
    }
    Some(format!("weekly:{}", days.iter().map(u32::to_string).collect::<Vec<_>>().join(",")))
}

fn yearly(v: &str, sep: char) -> Option<String> {
    let (m, d) = v.split_once(sep)?;
    let (m, d): (u32, u32) = (m.trim().parse().ok()?, d.trim().parse().ok()?);
    // 用閏年檢查, 2/29 也可以
    NaiveDate::from_ymd_opt(2024, m, d)?;
    Some(format!("yearly:{m:02}-{d:02}"))
}

/// 給人看的說明
pub fn label(rule: &str) -> String {
    let (kind, v) = rule.split_once(':').unwrap_or((rule, ""));
    match kind {
        "daily" => "每天".into(),
        "weekdays" => "平日".into(),
        "weekly" => {
            let days: String = v
                .split(',')
                .filter_map(|d| d.parse::<usize>().ok())
                .filter_map(|d| WEEK.get(d.wrapping_sub(1)))
                .copied()
                .collect();
            format!("每週{days}")
        }
        "monthly" if v == "31" => "每月最後一天".into(),
        "monthly" => format!("每月 {v} 號"),
        "yearly" => {
            let (m, d) = v.split_once('-').unwrap_or(("", ""));
            format!("每年 {}/{}", m.trim_start_matches('0'), d.trim_start_matches('0'))
        }
        _ => rule.into(),
    }
}

fn last_day(y: i32, m: u32) -> u32 {
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    NaiveDate::from_ymd_opt(ny, nm, 1).and_then(|d| d.pred_opt()).map_or(28, |d| d.day())
}

/// 某年某月的第 day 號(超過那個月的天數時用最後一天)
fn clamp_day(y: i32, m: u32, day: u32) -> Option<NaiveDate> {
    NaiveDate::from_ymd_opt(y, m, day.min(last_day(y, m)))
}

/// `date` 之後(不含)的下一次
pub fn next_after(rule: &str, date: NaiveDate) -> Option<NaiveDate> {
    let (kind, v) = rule.split_once(':').unwrap_or((rule, ""));
    match kind {
        "daily" => date.succ_opt(),
        "weekdays" | "weekly" => {
            let days: Vec<u32> = if kind == "weekdays" {
                vec![1, 2, 3, 4, 5]
            } else {
                v.split(',').filter_map(|d| d.parse().ok()).collect()
            };
            (1..=7).map(|k| date + Duration::days(k)).find(|d| days.contains(&d.weekday().number_from_monday()))
        }
        "monthly" => {
            let day: u32 = v.parse().ok().filter(|d| (1..=31).contains(d))?;
            let this = clamp_day(date.year(), date.month(), day)?;
            if this > date {
                return Some(this);
            }
            let (y, m) = if date.month() == 12 { (date.year() + 1, 1) } else { (date.year(), date.month() + 1) };
            clamp_day(y, m, day)
        }
        "yearly" => {
            let (m, d) = v.split_once('-')?;
            let (m, d): (u32, u32) = (m.parse().ok()?, d.parse().ok()?);
            (date.year()..=date.year() + 1).filter_map(|y| clamp_day(y, m, d)).find(|x| *x > date)
        }
        _ => None,
    }
}

/// `date` 當天或之後的第一次(設定重複但還沒有到期日時用)
pub fn first_from(rule: &str, date: NaiveDate) -> Option<NaiveDate> {
    next_after(rule, date.pred_opt()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    #[test]
    fn parses_rules() {
        let p = |s: &str| parse(s).unwrap();
        assert_eq!(p("每天"), Some("daily".into()));
        assert_eq!(p("平日"), Some("weekdays".into()));
        assert_eq!(p("每週一"), Some("weekly:1".into()));
        assert_eq!(p("每週五三一"), Some("weekly:1,3,5".into()));
        assert_eq!(p("每星期日"), Some("weekly:7".into()));
        assert_eq!(p("每月5號"), Some("monthly:5".into()));
        assert_eq!(p("每月 15 日"), Some("monthly:15".into()));
        assert_eq!(p("每月底"), Some("monthly:31".into()));
        assert_eq!(p("每年3/5"), Some("yearly:03-05".into()));
        assert_eq!(p("每年12月25日"), Some("yearly:12-25".into()));
        assert_eq!(p("weekly:5,1"), Some("weekly:1,5".into()));
        assert_eq!(p("yearly:02-29"), Some("yearly:02-29".into()));
        assert_eq!(p(""), None);
        assert_eq!(p("不重複"), None);
        for bad in ["每週八", "每月32號", "每年2/30", "weekly:0", "隨便", "每週"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        assert_eq!(label("weekly:1,3,5"), "每週一三五");
        assert_eq!(label("monthly:5"), "每月 5 號");
        assert_eq!(label("monthly:31"), "每月最後一天");
        assert_eq!(label("yearly:03-05"), "每年 3/5");
    }

    #[test]
    fn next_dates() {
        let n = |r: &str, s: &str| next_after(r, d(s)).unwrap().to_string();
        assert_eq!(n("daily", "2026-12-31"), "2027-01-01");
        // 2026-12-04 是週五
        assert_eq!(n("weekdays", "2026-12-04"), "2026-12-07");
        assert_eq!(n("weekdays", "2026-12-01"), "2026-12-02");
        assert_eq!(n("weekly:1", "2026-12-07"), "2026-12-14");
        assert_eq!(n("weekly:1,3", "2026-12-07"), "2026-12-09");
        assert_eq!(n("monthly:5", "2026-12-01"), "2026-12-05");
        assert_eq!(n("monthly:5", "2026-12-05"), "2027-01-05");
        assert_eq!(n("monthly:31", "2027-01-31"), "2027-02-28");
        assert_eq!(n("monthly:31", "2027-02-28"), "2027-03-31");
        assert_eq!(n("yearly:03-05", "2026-03-05"), "2027-03-05");
        assert_eq!(n("yearly:02-29", "2027-03-01"), "2028-02-29");
        assert_eq!(first_from("weekly:1", d("2026-12-07")).unwrap().to_string(), "2026-12-07");
        assert_eq!(first_from("monthly:5", d("2026-12-06")).unwrap().to_string(), "2027-01-05");
    }
}
