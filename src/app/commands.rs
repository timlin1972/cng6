//! 內建指令: help、panel、focus、plugin、source 與說明畫面

use super::*;

impl App {
    pub(super) fn help_rows(ctx: &mut Ctx, title: &str, rows: &[(&str, &str)]) {
        ctx.info(title);
        for (c, d) in rows {
            ctx.info(format!("  {c:<22} {d}"));
        }
    }

    /// `target` 是要查詢說明的完整路徑, 空的表示最上層
    pub(super) fn cmd_help(&self, target: &[&str], ctx: &mut Ctx) {
        let Some(&group) = target.first() else {
            let mut groups: Vec<(&str, &str)> = CORE_GROUPS.to_vec();
            groups.extend(self.plugins.iter().map(|p| (p.name(), p.description())));
            Self::help_rows(ctx, "群組(輸入名稱進入該層):", &groups);
            Self::help_rows(ctx, "指令:", TOP_CMDS);
            Self::help_rows(ctx, "全域指令(任何層次皆可用):", GLOBAL_HELP);
            Self::help_rows(ctx, "按鍵:", KEY_HELP);
            return;
        };

        let rows: Vec<(&str, &str)> = match group {
            "panel" => PANEL_HELP.to_vec(),
            "plugin" => PLUGIN_HELP.to_vec(),
            name => match self.find(name) {
                Some(i) => self.plugins[i].help(),
                None => {
                    ctx.error(format!("沒有 '{name}' 的說明"));
                    return;
                }
            },
        };
        if rows.is_empty() {
            ctx.info(format!("{group}: 沒有子指令"));
        } else {
            Self::help_rows(ctx, &format!("{group} 的指令:"), &rows);
        }
        if self.path.first().map(String::as_str) == Some(group) {
            ctx.info("('..' 回上一層, '/help' 查看全部指令)");
        }
    }

    pub(super) fn cmd_panel(&mut self, args: &[&str], ctx: &mut Ctx) {
        let (op, name, rect_args) = match args {
            ["list"] => {
                for p in self.plugins.iter().filter(|p| p.is_panel()) {
                    let name = p.name();
                    let mark = if self.visible.iter().any(|v| v == name) { "[顯示]" } else { "[隱藏]" };
                    let custom = if self.rects.contains_key(name) { "" } else { " (預設)" };
                    ctx.info(format!("  {mark} {name:<12} {}{custom}", self.rect_of(name)));
                }
                return;
            }
            [op @ ("show" | "toggle" | "rect"), name, rest @ ..] => (*op, *name, rest),
            ["help", name] => {
                if self.find(name).is_some() {
                    self.help_view = Some(self.build_help(name));
                } else {
                    ctx.error(format!("沒有名為 '{name}' 的 panel"));
                }
                return;
            }
            [op @ ("hide" | "reset"), name] => (*op, *name, &[][..]),
            _ => {
                ctx.error("用法: 輸入 'help panel' 查看");
                return;
            }
        };

        if name == CLI {
            ctx.warn("cli 固定顯示在最下方, 無法變更");
            return;
        }
        if !self.is_panel(name) {
            ctx.error(format!("沒有名為 '{name}' 的 panel"));
            return;
        }

        // 有給位置就先設定位置
        if !rect_args.is_empty() {
            match PanelRect::parse(rect_args) {
                Ok(r) => {
                    self.rects.insert(name.to_string(), r);
                }
                Err(e) => {
                    ctx.error(format!("panel {op}: {e}"));
                    return;
                }
            }
        }

        let shown = self.visible.iter().any(|v| v == name);
        let show = match op {
            "show" => true,
            "hide" => false,
            "toggle" => !shown,
            "reset" => {
                self.rects.remove(name);
                ctx.info(format!("panel '{name}' 位置: {} (預設)", self.rect_of(name)));
                return;
            }
            _ => {
                // rect
                ctx.info(format!("panel '{name}' 位置: {}", self.rect_of(name)));
                return;
            }
        };
        // 顯示時移到最上層(重疊時蓋在其他 panel 上面)
        self.visible.retain(|v| v != name);
        if show {
            self.visible.push(name.to_string());
        } else if self.focus.as_deref() == Some(name) {
            // 隱藏有 focus 的 panel 時, focus 回到 CLI
            self.focus = None;
        }
        if show {
            ctx.info(format!("panel '{name}' 顯示, 位置: {}", self.rect_of(name)));
        } else {
            ctx.info(format!("panel '{name}' 隱藏"));
        }
    }

    pub(super) fn cmd_focus(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] => ctx.info(format!("focus: {}", self.focus.as_deref().unwrap_or(CLI))),
            [name] if *name == CLI => self.focus = None,
            [name] if self.visible.iter().any(|v| v == name) => {
                self.focus = Some(name.to_string());
            }
            [name] if self.is_panel(name) => {
                ctx.error(format!("panel '{name}' 沒有顯示, 先用 'panel show {name}' 顯示"));
            }
            [name] => ctx.error(format!("沒有名為 '{name}' 的 panel")),
            _ => ctx.error("用法: focus [name]"),
        }
    }

    pub(super) fn cmd_plugin(&self, args: &[&str], ctx: &mut Ctx) {
        match args {
            ["list"] => {
                for p in &self.plugins {
                    ctx.info(format!("  {:<12} {}", p.name(), p.description()));
                }
            }
            _ => ctx.error("用法: plugin list"),
        }
    }

    /// 讀取 script 檔, 逐行執行。空行與 `#` 開頭的行會被略過。
    pub(super) fn cmd_source(args: &[&str], ctx: &mut Ctx) {
        let [path] = args else {
            ctx.error("用法: source <file>");
            return;
        };
        match std::fs::read_to_string(path) {
            Ok(content) => {
                for line in content.lines().map(str::trim) {
                    if !line.is_empty() && !line.starts_with('#') {
                        ctx.execute(line);
                    }
                }
            }
            Err(e) => ctx.error(format!("source: 無法讀取 '{path}': {e}")),
        }
    }

    /// 組出某個 panel 的說明視窗內容
    pub(super) fn build_help(&self, name: &str) -> HelpView {
        let rows = |v: &[(&str, &str)]| -> Vec<(String, String)> {
            v.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
        };
        let mut h = HelpView::new(name);
        let Some(i) = self.find(name) else {
            h.text(format!("沒有名為 '{name}' 的 panel"));
            return h;
        };
        let p = &self.plugins[i];
        let is_cli = name == CLI;

        h.heading(format!("{name} — {}", p.description()));
        h.blank();

        h.heading(if is_cli { "按鍵 (CLI 有 focus 時):" } else { "按鍵 (這個 panel 有 focus 時):" });
        h.table(&rows(&p.keys()));
        h.blank();

        h.heading("共用按鍵:");
        if !is_cli && !p.is_panel() {
            h.table(&rows(&[("Ctrl-C", "離開程式")]));
        } else if is_cli {
            h.table(&rows(&[("Ctrl-N / Ctrl-P", "切換 focus 到 panel"), ("F10", "開啟選單"), ("Ctrl-C", "離開程式")]));
        } else {
            h.table(&rows(&[
                ("?", "顯示這個說明"),
                ("Esc", "回到 CLI"),
                ("Ctrl-N / Ctrl-P", "切換 focus 到下一個/上一個 panel"),
                ("F10", "開啟選單"),
                ("Ctrl-C", "離開程式"),
            ]));
        }
        h.blank();

        h.heading(format!("CLI 指令 (也可以先輸入 '{name}' 進入該層再輸入子指令):"));
        let cmds: Vec<(String, String)> =
            p.help().iter().map(|(c, d)| (format!("{name} {c}"), d.to_string())).collect();
        h.table(&cmds);
        h.blank();

        if p.is_panel() {
            h.heading("panel 控制:");
            h.table(&[
                (format!("panel show {name} [x1 y1 x2 y2]"), "顯示, 可同時指定位置".into()),
                (format!("panel hide {name}"), "隱藏".into()),
                (format!("panel rect {name} [x1 y1 x2 y2]"), "查看/設定位置".into()),
                (format!("panel reset {name}"), "位置恢復預設".into()),
                (format!("focus {name}"), "切換 focus 到這個 panel".into()),
                (format!("panel help {name}"), "顯示這個說明".into()),
            ]);
            h.blank();

            let shown = self.visible.iter().any(|v| v == name);
            h.heading("狀態:");
            h.table(&[
                ("顯示".into(), if shown { "是" } else { "否" }.into()),
                ("目前位置".into(), self.rect_of(name).to_string()),
                ("預設位置".into(), self.default_rect_of(name).to_string()),
            ]);
            h.text("  位置是 x1 y1 x2 y2: 左上角到右下角, 以 CLI 上方區域的百分比 (0~100) 表示");
        }
        h
    }

    // ------------------------------------------------------------- settings
}
