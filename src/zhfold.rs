//! 繁簡不分的搜尋: 比對前把字串「摺疊」成同一種寫法(小寫、繁體字轉成簡體)。
//!
//! 轉成簡體而不是繁體: 繁→簡大多是多對一(發、髮 都是 发), 兩邊轉完一定對得上;
//! 簡→繁是一對多(发 可能是 發 或 髮), 一個字一個字轉會選錯而找不到。
//! 只用在比對, 畫面上顯示的還是原本的文字。
//!
//! 對照表 zhfold.txt 由 OpenCC 的 TSCharacters.txt 產生(Apache-2.0,
//! https://github.com/BYVoid/OpenCC), 只取一個字對一個字: 第一行是繁體字, 第二行是對應的簡體字。
//! 網頁用同一份表(`js()` 產生 `ZhFold.fold()`)。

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

/// 網頁用的 `window.ZhFold.fold(s)`, 規則和 `fold` 一樣
pub fn js() -> &'static str {
    static JS: OnceLock<String> = OnceLock::new();
    JS.get_or_init(|| {
        let (t, s) = pairs();
        let q = |x: &str| serde_json::to_string(x).unwrap_or_else(|_| "\"\"".into());
        format!(
            "window.ZhFold = (() => {{\n  const T = Array.from({}), S = Array.from({});\n  const m = new Map(T.map((c, i) => [c, S[i]]));\n  // 小寫並把繁體字轉成簡體(繁簡不分的搜尋), 只用在比對\n  const fold = (s) => {{\n    let o = \"\";\n    for (const c of String(s).toLowerCase()) o += m.get(c) || c;\n    return o;\n  }};\n  return {{ fold }};\n}})();\n",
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
}
