//! 繁簡不分的搜尋: 比對前把字串「摺疊」成同一種寫法(小寫、繁體字轉成簡體)。
//!
//! 轉成簡體而不是繁體: 繁→簡大多是多對一(發、髮 都是 发), 兩邊轉完一定對得上;
//! 簡→繁是一對多(发 可能是 發 或 髮), 一個字一個字轉會選錯而找不到。
//! 只用在比對, 畫面上顯示的還是原本的文字。
//!
//! 對照表 zhfold.txt 由 OpenCC 的 TSCharacters.txt 產生(Apache-2.0,
//! https://github.com/BYVoid/OpenCC), 只取一個字對一個字: 第一行是繁體字, 第二行是對應的簡體字。
//! 網頁用同一份表(`js()` 產生 `ZhFold.fold()`、`ZhFold.matcher()`)。
//!
//! Gmail 的搜尋不分繁簡做不到摺疊(搜尋在 Gmail 伺服器上), 改成把每個中文詞展開成幾種寫法,
//! 用 `{A B}`(任一個符合)送出, 見 `gmail_query`。簡→繁的候選字在 zhvariants.txt:
//! 由 OpenCC 的 STCharacters.txt 加上 TWVariants.txt(台灣用字)產生, 常用的在前。

use std::collections::HashMap;
use std::sync::OnceLock;

const DATA: &str = include_str!("zhfold.txt");

fn pairs() -> (&'static str, &'static str) {
    let mut lines = DATA.lines();
    (lines.next().unwrap_or(""), lines.next().unwrap_or(""))
}

fn table() -> &'static HashMap<char, char> {
    static T: OnceLock<HashMap<char, char>> = OnceLock::new();
    T.get_or_init(|| {
        let (t, s) = pairs();
        t.chars().zip(s.chars()).collect()
    })
}

/// 小寫並把繁體字轉成簡體, 用來比對
pub fn fold(s: &str) -> String {
    let t = table();
    s.to_lowercase().chars().map(|c| *t.get(&c).unwrap_or(&c)).collect()
}

/// 只把繁體字轉成簡體(不改大小寫)
fn to_simplified(s: &str) -> String {
    let t = table();
    s.chars().map(|c| *t.get(&c).unwrap_or(&c)).collect()
}

/// 簡體字 → 可能的繁體字(台灣用字, 常用的在前)
fn trad_candidates() -> &'static HashMap<char, Vec<char>> {
    static T: OnceLock<HashMap<char, Vec<char>>> = OnceLock::new();
    T.get_or_init(|| {
        include_str!("zhvariants.txt")
            .lines()
            .filter_map(|l| {
                let (k, v) = l.split_once('\t')?;
                Some((k.chars().next()?, v.chars().collect()))
            })
            .collect()
    })
}

/// 一個詞最多展開成幾種寫法
const MAX_VARIANTS: usize = 8;

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x3134f)
}

/// 一個詞的幾種繁簡寫法(第一個是原本的): 原本的、簡體、每個字用最常用的繁體字,
/// 再來是只換一個字的(例如 头发 → 頭發, 再換一個字 → 頭髮)
pub fn variants(word: &str) -> Vec<String> {
    let mut out = vec![word.to_string()];
    if !word.chars().any(is_cjk) {
        return out;
    }
    let mut add = |w: String| {
        if out.len() < MAX_VARIANTS && !out.contains(&w) {
            out.push(w);
        }
    };
    let simp: Vec<char> = to_simplified(word).chars().collect();
    add(simp.iter().collect());
    let cands = trad_candidates();
    let options: Vec<Vec<char>> = simp.iter().map(|c| cands.get(c).cloned().unwrap_or_else(|| vec![*c])).collect();
    let first: Vec<char> = options.iter().map(|o| o[0]).collect();
    add(first.iter().collect());
    for (i, o) in options.iter().enumerate() {
        for alt in &o[1..] {
            let mut w = first.clone();
            w[i] = *alt;
            add(w.into_iter().collect());
        }
    }
    out
}

/// 把 Gmail 搜尋條件裡的中文詞展開成繁簡幾種寫法: `台湾 from:陳` → `{台湾 台灣 臺灣 …} {from:陳 from:陈}`。
/// 引號裡的片語整段一起展開; `-排除`、已經有 `{}` `()` 的保持原樣
pub fn gmail_query(q: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for tok in tokens(q) {
        let keep = tok.starts_with('-') || tok.contains(['{', '}', '(', ')']) || !tok.chars().any(is_cjk);
        if keep {
            out.push(tok);
            continue;
        }
        // op:值 → 只展開值
        let (op, val) = match tok.split_once(':') {
            Some((op, v)) if !op.is_empty() && op.chars().all(|c| c.is_ascii_alphabetic() || c == '_') => {
                (format!("{op}:"), v.to_string())
            }
            _ => (String::new(), tok.clone()),
        };
        let quoted = val.len() >= 2 && val.starts_with('"') && val.ends_with('"');
        let inner = if quoted { &val[1..val.len() - 1] } else { val.as_str() };
        let vs = variants(inner);
        if vs.len() == 1 {
            out.push(tok);
            continue;
        }
        let alts: Vec<String> =
            vs.iter().map(|v| if quoted { format!("{op}\"{v}\"") } else { format!("{op}{v}") }).collect();
        out.push(format!("{{{}}}", alts.join(" ")));
    }
    out.join(" ")
}

/// 用空白分開, 引號裡的空白不算
fn tokens(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    for c in q.chars() {
        if c == '"' {
            in_quote = !in_quote;
        }
        if c.is_whitespace() && !in_quote {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 網頁用的 `window.ZhFold`: `fold(s)` 規則和 `fold` 一樣;
/// `matcher(q)` 回傳比對函式(空白分開的每個詞都要出現在任一個欄位), q 是空的時回傳 null
pub fn js() -> &'static str {
    static JS: OnceLock<String> = OnceLock::new();
    JS.get_or_init(|| {
        let (t, s) = pairs();
        let q = |x: &str| serde_json::to_string(x).unwrap_or_else(|_| "\"\"".into());
        format!(
            "window.ZhFold = (() => {{\n  const T = Array.from({}), S = Array.from({});\n  const m = new Map(T.map((c, i) => [c, S[i]]));\n  // 小寫並把繁體字轉成簡體(繁簡不分的搜尋), 只用在比對\n  const fold = (s) => {{\n    let o = \"\";\n    for (const c of String(s).toLowerCase()) o += m.get(c) || c;\n    return o;\n  }};\n  // 空白分開的每個詞都要出現在任一個欄位; 沒有詞時回傳 null\n  const matcher = (q) => {{\n    const words = fold(q).split(/\\s+/).filter(Boolean);\n    if (!words.length) return null;\n    return (...fields) => {{\n      const hay = fields.map((f) => fold(f || \"\")).join(\"\\n\");\n      return words.every((w) => hay.includes(w));\n    }};\n  }};\n  return {{ fold, matcher }};\n}})();\n",
            q(t),
            q(s)
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_is_aligned() {
        let (t, s) = pairs();
        assert_eq!(t.chars().count(), s.chars().count());
        assert!(t.chars().count() > 3000);
    }

    #[test]
    fn folds_traditional_and_simplified_together() {
        assert_eq!(fold("周杰倫"), fold("周杰伦"));
        assert_eq!(fold("頭髮"), fold("头发"));
        assert_eq!(fold("後來"), fold("后来"));
        assert_eq!(fold("ABC 愛"), "abc 爱");
        assert!(fold("我的歌聲裡").contains(&fold("歌声里")));
    }

    #[test]
    fn spells_words_both_ways() {
        let v = variants("台湾");
        assert_eq!(v[0], "台湾");
        assert!(v.contains(&"台灣".to_string()) && v.contains(&"臺灣".to_string()), "{v:?}");
        let v = variants("头发");
        assert!(v.contains(&"頭發".to_string()) && v.contains(&"頭髮".to_string()), "{v:?}");
        let v = variants("電子發票");
        assert!(v.contains(&"电子发票".to_string()), "{v:?}");
        assert!(variants("一个很长的句子里面有很多字会有很多种写法").len() <= MAX_VARIANTS);
        assert_eq!(variants("hello"), ["hello"]);
    }

    #[test]
    fn rewrites_gmail_query() {
        assert_eq!(gmail_query("from:a@b.com has:attachment"), "from:a@b.com has:attachment");
        assert_eq!(gmail_query("发票"), "{发票 發票 髮票}");
        let q = gmail_query("in:inbox 发票 -广告 subject:\"电子 发票\"");
        assert!(q.starts_with("in:inbox {发票 發票 髮票} -广告 {subject:\"电子 发票\" subject:\"電子 發票\""), "{q}");
        assert_eq!(gmail_query("{发票 x}"), "{发票 x}");
    }
}
