//! 選單畫面(menu panel): 按鍵、重新整理、執行、項目清單

use super::*;

impl App {
    pub(super) fn menu_key(&mut self, key: KeyEvent) {
        let Some(menu) = self.menu.as_mut() else {
            return;
        };
        let mut ctx = Ctx::new();
        match menu.on_key(key) {
            MenuEvent::None => return,
            MenuEvent::Close => self.menu = None,
            MenuEvent::Help => self.help_view = Some(self.build_help("menu")),
            MenuEvent::Back => {
                if menu.path.pop().is_some() {
                    self.menu_refresh(&mut ctx);
                }
            }
            MenuEvent::Arg(text) => {
                menu.path.push(text);
                self.menu_refresh(&mut ctx);
            }
            MenuEvent::Select(i) => match menu.item(i).cloned() {
                Some(MenuItem { kind: ItemKind::Exec, .. }) => self.menu_exec(&mut ctx),
                Some(item) => {
                    menu.path.push(item.label);
                    self.menu_refresh(&mut ctx);
                }
                None => {}
            },
        }
        self.process(ctx.take());
    }

    /// 依選單目前的路徑重新產生項目; 沒有下一層時直接執行
    pub(super) fn menu_refresh(&mut self, ctx: &mut Ctx) {
        let Some(path) = self.menu.as_ref().map(|m| m.path.clone()) else {
            return;
        };
        let refs: Vec<&str> = path.iter().map(String::as_str).collect();
        let items = self.menu_items(&refs);
        if !path.is_empty() && items.is_empty() {
            self.menu_exec(ctx);
        } else if let Some(m) = self.menu.as_mut() {
            m.set_items(items);
        }
    }

    /// 關閉選單並執行組好的指令(從最上層執行, 不受 CLI 目前層次影響)
    pub(super) fn menu_exec(&mut self, ctx: &mut Ctx) {
        if let Some(m) = self.menu.take() {
            let words: Vec<String> = m.path.iter().map(|a| quote_arg(a)).collect();
            // 以 `/` 開頭, 從歷史叫出來時在任何層次都能執行
            let line = format!("/{}", words.join(" "));
            ctx.push(Action::AddHistory(line.clone()));
            ctx.execute(line);
        }
    }

    pub(super) fn menu_items(&self, path: &[&str]) -> Vec<MenuItem> {
        let mut list: Vec<(String, String)> = match path {
            [] => {
                let mut c = self.children(&[]);
                c.retain(|(n, _)| n != "menu");
                c.push(("echo".into(), "輸出文字".into()));
                c.push(("source".into(), "執行 script 檔".into()));
                c.push(("quit".into(), "離開程式".into()));
                c
            }
            ["echo"] => vec![("<text>".into(), "要輸出的文字".into())],
            ["source"] => {
                let mut c: Vec<(String, String)> =
                    complete_path("").into_iter().filter(|p| !p.ends_with('/')).map(|p| (p, String::new())).collect();
                c.sort();
                c.push(("<file>".into(), "輸入檔名".into()));
                c
            }
            ["echo" | "source", _, ..] | ["quit"] => Vec::new(),
            _ => self.children(path),
        };
        let mut seen = std::collections::HashSet::new();
        list.retain(|(n, _)| seen.insert(n.clone()));

        let mut items = Vec::new();
        if !list.is_empty() && self.executable(path) {
            let line: Vec<String> = path.iter().map(|a| quote_arg(a)).collect();
            items
                .push(MenuItem { label: "↵ 執行".into(), desc: line.join(" "), kind: ItemKind::Exec, more: false });
        }
        for (label, desc) in list {
            let kind = if is_placeholder(&label) { ItemKind::Param } else { ItemKind::Child };
            let more = kind == ItemKind::Child && {
                let mut next = path.to_vec();
                next.push(&label);
                !self.children(&next).is_empty()
            };
            items.push(MenuItem { label, desc, kind, more });
        }
        items
    }

    /// 這個路徑本身是否已經是可以執行的完整指令(依各個 help 表判斷)
    pub(super) fn executable(&self, path: &[&str]) -> bool {
        let Some((&head, args)) = path.split_first() else {
            return false;
        };
        let table: Vec<(&str, &str)> = match head {
            "panel" => PANEL_HELP.to_vec(),
            "plugin" => PLUGIN_HELP.to_vec(),
            "focus" => vec![("[name]", "")],
            name => match self.find(name) {
                Some(i) if !self.plugins[i].is_group() => return args.is_empty(),
                Some(i) => self.plugins[i].help(),
                None => return false,
            },
        };
        table.iter().any(|(usage, _)| {
            let words: Vec<&str> = usage.split_whitespace().filter(|w| *w != "|").collect();
            // `[` 開始之後是可省略的參數群組, 要嘛全給, 要嘛都不給
            let required = words.iter().position(|w| w.starts_with('[')).unwrap_or(words.len());
            (args.len() == required || args.len() == words.len())
                && args.iter().zip(&words).enumerate().all(|(i, (a, w))| i >= required || is_placeholder(w) || a == w)
        })
    }

    // --------------------------------------------------------------- render
}
