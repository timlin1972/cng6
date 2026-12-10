//! 網頁送來的請求(遠端 CLI): 執行指令、補完、App 清單

use super::*;

impl App {
    /// 處理網頁 CLI 送來的請求, 有處理任何請求時回傳 true(需要重繪)
    pub fn handle_remote(&mut self) -> bool {
        let mut any = false;
        while let Ok(req) = self.remote_rx.try_recv() {
            any = true;
            self.run_remote(req);
        }
        any
    }

    pub(super) fn run_remote(&mut self, req: Request) {
        let session_path = self.sessions.get(&req.session).cloned().unwrap_or_default();
        if req.op == Op::Exec && !req.line.trim().is_empty() {
            // TUI 的 Message 記一行, 知道有人從網頁下了指令
            let prompt = format!("{}>", session_path.join(" "));
            let line = crate::plugin::redact_secret(&req.line).unwrap_or_else(|| req.line.trim().to_string());
            self.broadcast(&Event::Output(
                Level::Info,
                // 來源: 網頁(IP) 或 cluster 的另一台機器
                if req.peer.starts_with("cluster:") {
                    format!("{}: {prompt} {line}", req.peer)
                } else {
                    format!("web {}: {prompt} {line}", req.peer)
                },
            ));
        }

        let query = req.line.clone();
        // 換成這個連線的層次執行, 結束後換回 TUI 的層次
        let tui_path = std::mem::replace(&mut self.path, session_path);
        self.capture = Some(Reply::default());
        let action = match req.op {
            // 空的 exec 只用來查詢目前層次, 不執行
            Op::Exec if req.line.trim().is_empty() => None,
            Op::Exec => Some(Action::Execute(req.line)),
            Op::Complete => Some(Action::Complete(req.line)),
            Op::Describe => Some(Action::Describe(req.line)),
            // 不執行指令, 下面直接附上結果
            Op::Settings | Op::Apps | Op::Candidates => None,
        };
        if let Some(action) = action {
            self.process(vec![action]);
        }
        // 候選要在這個連線的層次下計算(網頁不列出 TUI 專用指令)
        let candidates = (req.op == Op::Candidates).then(|| self.web_candidates(&query));
        let mut reply = self.capture.take().unwrap_or_default();
        reply.candidates = candidates;
        reply.path = std::mem::replace(&mut self.path, tui_path);
        match req.op {
            Op::Settings => reply.settings = Some(self.setting_rows()),
            Op::Apps => reply.apps = Some(self.web_apps()),
            _ => {}
        }

        if self.sessions.len() >= MAX_SESSIONS && !self.sessions.contains_key(&req.session) {
            self.sessions.clear();
        }
        self.sessions.insert(req.session, reply.path.clone());
        // 網頁可能已經關閉, 送不到也沒關係
        let _ = req.reply.send(reply);
    }

    /// 游標前的文字之後可以接的字, 並標出選了之後還有沒有下一層
    pub(super) fn web_candidates(&self, before: &str) -> Vec<Candidate> {
        let (current, list) = self.candidates(before);
        let head = &before[..before.len() - current.len()];
        list.into_iter()
            .map(|(name, desc)| {
                let placeholder = is_placeholder(&name);
                let more = !placeholder
                    && !matches!(name.as_str(), ".." | "exit" | "quit" | "q")
                    && !self.candidates(&format!("{head}{name} ")).1.is_empty();
                Candidate { name, desc, more, placeholder }
            })
            .collect()
    }

    /// 所有 plugin 給網頁的描述與狀態卡片(依註冊順序)
    pub(super) fn web_apps(&self) -> Vec<AppInfo> {
        let mut apps: Vec<AppInfo> = self
            .plugins
            .iter()
            .map(|p| AppInfo {
                name: p.name().to_string(),
                description: p.description().to_string(),
                meta: p.web_meta().unwrap_or_else(|| WebMeta::new(p.name(), "other", "gray")),
                has_settings: !p.settings().is_empty(),
                view: p.web_view().map(str::to_string),
                card: p.web_card(),
            })
            .collect();
        // panel 位置不屬於任何 plugin, 是 App 自己的設定
        apps.push(AppInfo {
            name: "panel".into(),
            description: "TUI panel 的預設位置".into(),
            meta: WebMeta::new("Panel 位置", "panel", "orange"),
            has_settings: true,
            view: None,
            card: None,
        });
        apps
    }
}
