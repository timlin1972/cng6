//! Tab 補完與 `?` 說明: 候選清單、群組底下的指令、檔名補完

use super::*;

impl App {
    /// 計算游標位置的候選。回傳 (正在輸入的字, 候選與描述), 候選已依前綴過濾。
    pub(super) fn candidates<'a>(&self, before: &'a str) -> (&'a str, Vec<(String, String)>) {
        let (absolute, rest) = match before.trim_start().strip_prefix('/') {
            Some(r) => (true, r),
            None => (false, before.trim_start()),
        };
        let mut words: Vec<&str> = rest.split_whitespace().collect();
        let current =
            if rest.is_empty() || rest.ends_with(char::is_whitespace) { "" } else { words.pop().unwrap_or("") };

        let base = if absolute { Vec::new() } else { self.path.clone() };
        let mut full: Vec<&str> = base.iter().map(String::as_str).collect();

        let mut list = match words.split_first() {
            // 第一個字: 全域指令 + 這一層的子指令
            None => {
                let mut c = self.children(&full);
                let remote = self.capture.is_some();
                c.extend(
                    GLOBAL_CMDS
                        .iter()
                        // 網頁 CLI 不能離開程式
                        .filter(|(n, _)| !(remote && matches!(*n, "quit" | "q")))
                        .map(|(n, d)| (n.to_string(), d.to_string())),
                );
                c
            }
            Some((&("help" | "?"), args)) => {
                full.extend_from_slice(args);
                self.children(&full)
            }
            Some((&"source", [])) => {
                let mut c: Vec<(String, String)> =
                    complete_path(current).into_iter().map(|p| (p, String::new())).collect();
                c.push(("<file>".into(), "script 檔".into()));
                c
            }
            Some((&"echo", _)) => vec![("<text>".into(), "要輸出的文字".into())],
            Some((&("quit" | "q" | "exit" | ".." | "source" | "restart"), _)) => Vec::new(),
            Some(_) => {
                full.extend_from_slice(&words);
                self.children(&full)
            }
        };
        list.retain(|(name, _)| is_placeholder(name) || name.starts_with(current));
        // 排序: 這一層的指令 → 全域指令 → 參數佔位
        let first_word = words.is_empty();
        let rank = |name: &str| {
            if is_placeholder(name) { 2 } else { i32::from(first_word && GLOBAL_CMDS.iter().any(|(g, _)| *g == name)) }
        };
        list.sort_by(|a, b| rank(&a.0).cmp(&rank(&b.0)).then(a.0.cmp(&b.0)));
        list.dedup_by(|a, b| a.0 == b.0);
        (current, list)
    }

    /// Tab 補完: 補上共同前綴, 若無法再補且有多個候選, 就把候選列到 Message
    pub(super) fn complete(&mut self, before: &str, ctx: &mut Ctx) {
        let (current, list) = self.candidates(before);
        let names: Vec<String> = list.into_iter().map(|(n, _)| n).filter(|n| !is_placeholder(n)).collect();

        let head = &before[..before.len() - current.len()];
        let replacement = match names.as_slice() {
            [] => return,
            // 目錄補完後不加空白, 方便繼續往下補
            [only] if only.ends_with('/') => format!("{head}{only}"),
            [only] => format!("{head}{only} "),
            many => {
                let common = common_prefix(many);
                if common.len() > current.len() {
                    format!("{head}{common}")
                } else {
                    ctx.info(format!("  {}", many.join("  ")));
                    return;
                }
            }
        };
        let ev = Event::Completed { before: before.to_string(), replacement };
        self.broadcast(&ev);
    }

    /// `?`: 列出游標位置可用的指令與說明
    pub(super) fn describe(&self, before: &str, ctx: &mut Ctx) {
        let (_, list) = self.candidates(before);
        ctx.push(Action::Output(Level::Command, format!("{} {before}?", self.prompt())));
        if list.is_empty() {
            ctx.info("  (沒有其他選項, 按 Enter 執行)");
            return;
        }
        let width = list.iter().map(|(n, _)| n.width()).max().unwrap_or(0).max(12);
        for (name, desc) in list {
            let pad = " ".repeat(width - name.width());
            ctx.info(format!("  {name}{pad}  {desc}"));
        }
    }

    /// 某個完整路徑下一個字的候選與描述
    pub(super) fn children(&self, path: &[&str]) -> Vec<(String, String)> {
        let pair = |n: &str, d: &str| (n.to_string(), d.to_string());
        match path {
            [] => {
                let mut c: Vec<_> = CORE_GROUPS.iter().map(|(g, d)| pair(g, d)).collect();
                c.push(pair("focus", "查看/切換 focus"));
                c.extend(self.plugins.iter().map(|p| pair(p.name(), p.description())));
                // 網頁 CLI 不列出 TUI 專用的指令
                if self.capture.is_some() {
                    c.retain(|(name, _)| !TUI_ONLY.contains(&name.as_str()));
                }
                c
            }
            ["panel", "show" | "toggle" | "rect", _name, rest @ ..] => {
                RECT_PARAMS.get(rest.len()).map(|(n, d)| vec![pair(n, d)]).unwrap_or_default()
            }
            ["panel", "help"] => self.plugins.iter().map(|p| pair(p.name(), p.description())).collect(),
            ["panel", "show" | "hide" | "toggle" | "rect" | "reset"] => {
                self.plugins.iter().filter(|p| p.is_panel()).map(|p| pair(p.name(), p.description())).collect()
            }
            ["panel", args @ ..] => complete_from_help(PANEL_HELP, args),
            ["focus"] => {
                let mut c = vec![pair(CLI, "回到 CLI")];
                c.extend(self.visible.iter().map(|v| pair(v, "panel")));
                c
            }
            ["plugin", args @ ..] => complete_from_help(PLUGIN_HELP, args),
            [name, args @ ..] => match self.find(name) {
                Some(i) => self.plugins[i].complete(args),
                None => Vec::new(),
            },
        }
    }

    // ------------------------------------------------------------- commands
}

/// 多個字串的共同前綴(以 char 為單位, 避免切到多位元組字元)
fn common_prefix(items: &[String]) -> String {
    let Some(first) = items.first() else {
        return String::new();
    };
    let mut prefix: Vec<char> = first.chars().collect();
    for s in &items[1..] {
        let n = prefix.iter().zip(s.chars()).take_while(|(a, b)| **a == *b).count();
        prefix.truncate(n);
    }
    prefix.into_iter().collect()
}

/// 檔名補完, 目錄會加上 `/`
pub(super) fn complete_path(current: &str) -> Vec<String> {
    let (dir, prefix) = match current.rfind('/') {
        Some(i) => (&current[..=i], &current[i + 1..]),
        None => ("", current),
    };
    let read_dir = if dir.is_empty() { "." } else { dir };
    let Ok(entries) = std::fs::read_dir(read_dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            if !name.starts_with(prefix) || (name.starts_with('.') && !prefix.starts_with('.')) {
                return None;
            }
            let slash = if e.path().is_dir() { "/" } else { "" };
            Some(format!("{dir}{name}{slash}"))
        })
        .collect()
}
