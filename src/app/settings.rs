//! 設定: 讀取、套用、存檔、重新載入, 以及給網頁的設定列

use super::*;

impl App {
    /// 讀取設定檔並套用(程式啟動時呼叫)
    pub fn load_settings(&mut self) {
        self.process(vec![Action::LoadSettings]);
    }

    /// 所有設定的定義 (key, 說明, 預設值)
    pub(super) fn setting_defs(&self) -> Vec<(String, String, String)> {
        let mut defs = Vec::new();
        for p in self.plugins.iter().filter(|p| p.is_panel()) {
            defs.push((
                format!("panel.{}.rect", p.name()),
                format!("{} panel 的預設位置 (x1 y1 x2 y2, 0~100%)", p.name()),
                p.default_rect().to_string(),
            ));
        }
        for p in &self.plugins {
            for (key, desc, default) in p.settings() {
                defs.push((format!("{}.{key}", p.name()), desc.to_string(), default));
            }
        }
        defs
    }

    /// 驗證並套用一個設定值(不儲存)
    pub(super) fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        if let Some(name) = key.strip_prefix("panel.").and_then(|k| k.strip_suffix(".rect"))
            && self.is_panel(name)
        {
            // panel 位置在 rect_of 時從設定讀取, 這裡只需要驗證
            return PanelRect::parse(&value.split_whitespace().collect::<Vec<_>>()).map(|_| ());
        }
        let (plugin, sub) = key.split_once('.').ok_or_else(|| format!("沒有設定 '{key}'"))?;
        let i = self
            .find(plugin)
            .filter(|&i| self.plugins[i].settings().iter().any(|(k, _, _)| *k == sub))
            .ok_or_else(|| format!("沒有設定 '{key}'"))?;
        self.plugins[i].apply_setting(sub, value)
    }

    /// `settings set` (value 為 Some) 與 `settings reset` (value 為 None)
    pub(super) fn set_setting(&mut self, key: &str, value: Option<&str>, ctx: &mut Ctx) {
        let defs = self.setting_defs();
        let Some((_, _, default)) = defs.iter().find(|(k, _, _)| k == key) else {
            ctx.error(format!("沒有設定 '{key}', 用 'settings list' 查看"));
            return;
        };
        let value = value.unwrap_or(default).to_string();
        if let Err(e) = self.apply_setting(key, &value) {
            ctx.error(format!("{key}: {e}"));
            return;
        }
        self.settings.set(key, &value, default);
        ctx.info(format!("{key} = {value}"));
        self.save_settings(ctx);
    }

    pub(super) fn save_settings(&mut self, ctx: &mut Ctx) {
        match self.settings.save(&self.setting_defs()) {
            Ok(()) => ctx.info(format!("已寫入設定檔 {}", self.settings.path())),
            Err(e) => ctx.error(e),
        }
        self.broadcast_settings();
    }

    /// 讀取設定檔: 每個設定只套用一次 — 設定檔有合法的值就用它, 否則用預設值
    pub(super) fn reload_settings(&mut self, ctx: &mut Ctx) {
        let (values, warnings) = match self.settings.read() {
            Ok(Some(v)) => v,
            Ok(None) => Default::default(),
            Err(e) => {
                ctx.error(e);
                return;
            }
        };
        for w in warnings {
            ctx.warn(format!("{}: {w}", self.settings.path()));
        }
        let defs = self.setting_defs();
        self.settings.clear();
        let mut valid = std::collections::BTreeMap::new();
        for (key, _, default) in &defs {
            if let Some(value) = values.get(key) {
                match self.apply_setting(key, value) {
                    Ok(()) => {
                        valid.insert(key.clone(), value.clone());
                        continue;
                    }
                    Err(e) => ctx.warn(format!("設定 {key} = {value} 無效, 使用預設值: {e}")),
                }
            }
            let _ = self.apply_setting(key, default);
        }
        // 未知的設定保留(存檔時放在檔案最後), 也許是之後才註冊的 plugin
        for (key, value) in values {
            if !defs.iter().any(|(k, _, _)| *k == key) {
                ctx.warn(format!("未知的設定 {key}"));
                valid.insert(key, value);
            }
        }
        if !valid.is_empty() {
            ctx.info(format!("已讀取設定檔 {} ({} 項)", self.settings.path(), valid.len()));
        }
        self.settings.replace(valid);
        self.broadcast_settings();
    }

    pub(super) fn broadcast_settings(&mut self) {
        let rows = self.setting_rows();
        self.broadcast(&Event::SettingsChanged(rows));
    }

    /// 所有設定的目前值
    pub(super) fn setting_rows(&self) -> Vec<SettingRow> {
        self.setting_defs()
            .into_iter()
            .map(|(key, desc, default)| SettingRow {
                value: self.settings.get(&key).unwrap_or(&default).to_string(),
                key,
                default,
                desc,
            })
            .collect()
    }

    // ----------------------------------------------------------------- menu
}
