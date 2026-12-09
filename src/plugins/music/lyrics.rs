//! 從網路找歌詞: LRCLIB(https://lrclib.net, 免費、不用帳號), 只用有時間軸的歌詞(會跟著歌捲動)。
//!
//! 用歌名、歌手搜尋(沒有歌手標籤時從檔名「歌手 - 歌名」猜, 兩種順序都試), 都找不到再用整個名稱搜尋。
//! 挑選: 長度和這首歌差最少的(差太多就不要, 可能是別首歌或別的版本); 一樣好時優先用繁體字的。
//! 找到的存成 `<名稱>.lrc`(和其他歌詞檔一樣在 music 資料夾)。

use std::time::Duration;

use serde::Deserialize;

const API: &str = "https://lrclib.net/api/search";
const UA: &str = "cng6 (https://lrclib.net client)";
/// 長度最多差幾秒(MV 常有前奏或片尾, 放寬一點)
const MAX_DIFF: f64 = 20.0;

#[derive(Debug, Clone, Deserialize)]
pub struct Hit {
    #[serde(rename = "trackName", default)]
    pub track: String,
    #[serde(default)]
    pub duration: f64,
    #[serde(rename = "syncedLyrics", default)]
    pub synced: Option<String>,
}

/// 檔名或標題裡常見、不是歌名的字: (Official MV)、【歌詞版】、[HD]…
fn clean(s: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in s.chars() {
        match c {
            '(' | '（' | '[' | '【' | '「' | '『' | '《' => {
                depth += 1;
                out.push(' ');
            }
            ')' | '）' | ']' | '】' | '」' | '』' | '》' if depth > 0 => {
                depth -= 1;
                out.push(' ');
            }
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    // 去掉雜字(只比對整個詞, 不分大小寫)
    const NOISE: &[&str] = &[
        "official",
        "music",
        "video",
        "lyric",
        "lyrics",
        "mv",
        "hd",
        "4k",
        "audio",
        "官方完整版",
        "官方",
        "完整版",
        "動態歌詞",
        "歌詞版",
        "高音質",
    ];
    out.split_whitespace()
        .filter(|w| !NOISE.iter().any(|n| w.eq_ignore_ascii_case(n)))
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(['-', '|', '/', ' '])
        .to_string()
}

/// 括號裡的字(YouTube 標題常把歌名放在【】裡)
fn bracketed(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur: Option<String> = None;
    for c in s.chars() {
        match c {
            '【' | '「' | '『' | '《' => cur = Some(String::new()),
            '】' | '」' | '』' | '》' => {
                if let Some(x) = cur.take() {
                    let x = clean(&x);
                    if !x.is_empty() {
                        out.push(x);
                    }
                }
            }
            _ => {
                if let Some(x) = cur.as_mut() {
                    x.push(c);
                }
            }
        }
    }
    out
}

/// 要試的 (歌手, 歌名), 最多 6 組
pub fn candidates(title: &str, artist: &str, file_stem: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut push = |a: String, t: String| {
        if !t.is_empty() && !out.contains(&(a.clone(), t.clone())) {
            out.push((a, t));
        }
    };
    let title_c = clean(title);
    if !artist.trim().is_empty() {
        push(clean(artist), title_c.clone());
    }
    // 「歌手 - 歌名」(也可能反過來)
    for name in [title, file_stem] {
        for sep in [" - ", " – ", " — ", "-", "｜", "|"] {
            if let Some((a, b)) = name.split_once(sep) {
                let (a, b) = (clean(a), clean(b));
                if !a.is_empty() && !b.is_empty() {
                    push(a.clone(), b.clone());
                    push(b, a);
                }
                break;
            }
        }
    }
    // 「歌手【歌名 英文名】」: 括號外是歌手, 括號裡(第一個詞)是歌名
    for name in [title, file_stem] {
        let outside = clean(name);
        for b in bracketed(name) {
            let first = b.split_whitespace().next().unwrap_or("").to_string();
            let who = if artist.trim().is_empty() {
                outside.split_whitespace().next().unwrap_or("").to_string()
            } else {
                clean(artist)
            };
            push(who.clone(), first);
            push(who, b);
        }
    }
    out.truncate(6);
    out
}

/// 有沒有簡體才有的字(繁體版優先)
fn is_simplified(s: &str) -> bool {
    // 繁體轉成簡體後不變, 而且裡面有常見的簡體字形 → 大概是簡體
    let folded = crate::zhfold::fold(s);
    folded == s.to_lowercase()
        && s.chars().any(|c| "们这说时会来为对还过后个国们爱让听见么东车马门问间头脸声边从无风长书电话里谁".contains(c))
}

/// 從結果裡挑最好的(有時間軸、長度相近、歌名對得上)
pub fn pick(hits: &[Hit], title: &str, duration: f64, need_title: bool) -> Option<Hit> {
    let fold = |s: &str| crate::zhfold::fold(s).replace(' ', "");
    let want = fold(&clean(title));
    hits.iter()
        .filter(|h| h.synced.as_deref().is_some_and(|s| s.contains('[') && s.lines().count() > 3))
        .filter(|h| duration <= 0.0 || (h.duration - duration).abs() <= MAX_DIFF)
        .filter(|h| {
            if !need_title {
                return true;
            }
            let got = fold(&h.track);
            !got.is_empty() && (want.contains(&got) || got.contains(&want))
        })
        .min_by(|a, b| {
            let score = |h: &Hit| {
                let diff = if duration > 0.0 { (h.duration - duration).abs() } else { 0.0 };
                diff + if is_simplified(h.synced.as_deref().unwrap_or("")) { 3.0 } else { 0.0 }
            };
            score(a).total_cmp(&score(b))
        })
        .cloned()
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(15))).user_agent(UA).build().new_agent()
}

fn search(agent: &ureq::Agent, query: &[(&str, &str)]) -> Result<Vec<Hit>, String> {
    let mut req = agent.get(API);
    for (k, v) in query {
        req = req.query(*k, *v);
    }
    req.call()
        .map_err(|e| format!("無法連到 LRCLIB: {e}"))?
        .body_mut()
        .with_config()
        .limit(8 * 1024 * 1024)
        .read_json()
        .map_err(|e| format!("LRCLIB 回傳的資料看不懂: {e}"))
}

/// 找歌詞; 找到回傳 LRC 內容, 找不到是 None(連線錯誤是 Err)
pub fn find(title: &str, artist: &str, file_stem: &str, duration: f64) -> Result<Option<String>, String> {
    let agent = agent();
    for (a, t) in candidates(title, artist, file_stem) {
        let hits = search(&agent, &[("track_name", &t), ("artist_name", &a)])?;
        if let Some(h) = pick(&hits, &t, duration, false) {
            return Ok(h.synced);
        }
    }
    // 用整個名稱搜尋: 結果的歌名要對得上
    let name = clean(if title.trim().is_empty() { file_stem } else { title });
    let q = if artist.trim().is_empty() { name.clone() } else { format!("{} {name}", clean(artist)) };
    if q.is_empty() {
        return Ok(None);
    }
    let hits = search(&agent, &[("q", &q)])?;
    // 歌名可能是「歌手 - 歌名」: 兩邊都試
    let parts: Vec<String> = name.split(" - ").map(String::from).collect();
    for t in std::iter::once(name.clone()).chain(parts) {
        if let Some(h) = pick(&hits, &t, duration, true) {
            return Ok(h.synced);
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_names() {
        assert_eq!(clean("周杰倫 Jay Chou【稻香 Rice Field】Official MV"), "周杰倫 Jay Chou");
        assert_eq!(clean("晴天 (Official Music Video)"), "晴天");
        assert_eq!(clean("告白氣球 - 周杰倫 [HD]"), "告白氣球 - 周杰倫");
        assert_eq!(
            candidates("周杰倫 - 稻香", "", "周杰倫 - 稻香"),
            vec![("周杰倫".into(), "稻香".into()), ("稻香".into(), "周杰倫".into())]
        );
        assert_eq!(candidates("稻香", "周杰倫", "稻香"), vec![("周杰倫".to_string(), "稻香".to_string())]);
        let c = candidates("周杰倫 Jay Chou【稻香 Rice Field】Official MV", "", "x");
        assert_eq!(c[0], ("周杰倫".to_string(), "稻香".to_string()));
    }

    #[test]
    fn picks_best() {
        let hit = |t: &str, d: f64, ly: &str| Hit { track: t.into(), duration: d, synced: Some(ly.into()) };
        let trad = "[00:01.00]還記得你說家是唯一的城堡\n[00:02.00]a\n[00:03.00]b\n[00:04.00]c";
        let simp = "[00:01.00]还记得你说家是唯一的城堡\n[00:02.00]a\n[00:03.00]b\n[00:04.00]c";
        let hits = vec![hit("稻香", 300.0, trad), hit("稻香", 224.0, simp), hit("稻香", 225.0, trad)];
        // 長度差太多的不要; 繁體優先
        assert_eq!(pick(&hits, "稻香", 223.0, true).unwrap().duration, 225.0);
        // 歌名對不上
        assert!(pick(&hits, "晴天", 223.0, true).is_none());
        // 沒有時間軸的不要
        let plain = vec![Hit { track: "稻香".into(), duration: 223.0, synced: None }];
        assert!(pick(&plain, "稻香", 223.0, false).is_none());
        assert!(is_simplified(simp) && !is_simplified(trad));
    }
}
