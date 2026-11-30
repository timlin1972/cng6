//! Drop plugin: 互傳, 手機和電腦(瀏覽器)之間傳文字與檔案。
//!
//! - 任何裝置送出的文字或檔案, 其他裝置打開「互傳」就看得到(並推播通知, 送出的那台除外)
//! - 存在 `drop/` 資料夾: index.json 是清單, 檔案用 id 當檔名(原本的檔名記在清單裡)
//! - 超過 keep_days 天(預設 7)的自動刪除; 最多留 MAX_ITEMS 項

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};

use crate::plugin::{Ctx, Plugin, complete_from_help};
use crate::webui::{Card, WebMeta};

const DEFAULT_DIR: &str = "drop";
const INDEX: &str = "index.json";
const DEFAULT_KEEP_DAYS: u64 = 7;
const MAX_ITEMS: usize = 300;
/// 一則文字最多多長(位元組)
pub const MAX_TEXT: usize = 200 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Item {
    pub id: String,
    /// "text" 或 "file"
    pub kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    /// 檔案: 原本的檔名、大小、類型
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub mime: String,
    /// 送出的裝置名稱(例如 iPhone App)
    #[serde(default)]
    pub from: String,
    /// 送出的裝置代號(網頁產生的亂數, 用來分辨是不是自己送的)
    #[serde(default)]
    pub dev: String,
    /// 送出的時間(unix 秒)
    pub ts: i64,
}

struct Inner {
    dir: Mutex<PathBuf>,
    items: Mutex<Vec<Item>>,
    /// 清單改變時加一(網頁用來判斷要不要重畫)
    version: AtomicU64,
    keep_days: AtomicU64,
}

#[derive(Clone)]
pub struct Shared(Arc<Inner>);

impl Default for Shared {
    fn default() -> Self {
        Self::new()
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn new_id() -> String {
    let mut b = [0u8; 9];
    let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// id 只會是 16 進位(用來組檔名, 不能有路徑)
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 檔名清乾淨: 去掉路徑、控制字元, 太長的截掉
pub fn clean_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let s: String = base.chars().filter(|c| !c.is_control()).collect::<String>().trim().trim_start_matches('.').to_string();
    let s: String = s.chars().take(200).collect();
    if s.is_empty() { "檔案".into() } else { s }
}

fn short(s: &str, n: usize) -> String {
    let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() > n { format!("{}…", one.chars().take(n).collect::<String>()) } else { one }
}

impl Shared {
    pub fn new() -> Self {
        let s = Self(Arc::new(Inner {
            dir: Mutex::new(DEFAULT_DIR.into()),
            items: Mutex::new(Vec::new()),
            version: AtomicU64::new(1),
            keep_days: AtomicU64::new(DEFAULT_KEEP_DAYS),
        }));
        s.reload();
        s
    }

    pub fn dir(&self) -> PathBuf {
        self.0.dir.lock().unwrap().clone()
    }

    fn reload(&self) {
        let items = std::fs::read(self.dir().join(INDEX)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        *self.0.items.lock().unwrap() = items;
        self.bump();
    }

    fn bump(&self) {
        self.0.version.fetch_add(1, Ordering::Relaxed);
    }

    pub fn version(&self) -> u64 {
        self.0.version.load(Ordering::Relaxed)
    }

    fn save(&self, items: &[Item]) -> Result<(), String> {
        let dir = self.dir();
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立 {}: {e}", dir.display()))?;
        let tmp = dir.join(".index.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(items).unwrap_or_default())
            .and_then(|_| std::fs::rename(&tmp, dir.join(INDEX)))
            .map_err(|e| format!("無法儲存: {e}"))
    }

    /// 所有項目(舊的在前), 順便清掉過期的
    pub fn list(&self) -> Vec<Item> {
        self.cleanup(now());
        self.0.items.lock().unwrap().clone()
    }

    /// 刪掉過期、太多的項目(連同檔案)
    pub fn cleanup(&self, now: i64) {
        let keep = self.0.keep_days.load(Ordering::Relaxed) as i64 * 86400;
        let mut items = self.0.items.lock().unwrap();
        let n = items.len();
        let mut gone: Vec<Item> = Vec::new();
        items.retain(|i| {
            let ok = now - i.ts < keep;
            if !ok {
                gone.push(i.clone());
            }
            ok
        });
        while items.len() > MAX_ITEMS {
            gone.push(items.remove(0));
        }
        if items.len() != n {
            for g in gone.iter().filter(|g| g.kind == "file") {
                let _ = std::fs::remove_file(self.dir().join(&g.id));
            }
            let _ = self.save(&items);
            self.bump();
        }
    }

    fn push(&self, item: Item) -> Result<Item, String> {
        let mut items = self.0.items.lock().unwrap();
        items.push(item.clone());
        self.save(&items)?;
        drop(items);
        self.bump();
        self.cleanup(now());
        Ok(item)
    }

    pub fn add_text(&self, text: &str, from: &str, dev: &str) -> Result<Item, String> {
        let text = text.trim_end();
        if text.trim().is_empty() {
            return Err("內容是空的".into());
        }
        if text.len() > MAX_TEXT {
            return Err("文字太長了(最多 200 KB), 請改成檔案傳".into());
        }
        self.push(Item {
            id: new_id(),
            kind: "text".into(),
            text: text.to_string(),
            name: String::new(),
            size: text.len() as u64,
            mime: String::new(),
            from: short(from, 40),
            dev: short(dev, 40),
            ts: now(),
        })
    }

    /// 新檔案要寫到哪裡: (id, 暫存檔, 最後的位置)
    pub fn new_file(&self) -> Result<(String, PathBuf, PathBuf), String> {
        let dir = self.dir();
        std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立 {}: {e}", dir.display()))?;
        let id = new_id();
        Ok((id.clone(), dir.join(format!(".{id}.part")), dir.join(&id)))
    }

    /// 檔案寫好了: 加到清單
    pub fn add_file(&self, id: &str, name: &str, size: u64, mime: &str, from: &str, dev: &str) -> Result<Item, String> {
        self.push(Item {
            id: id.to_string(),
            kind: "file".into(),
            text: String::new(),
            name: clean_name(name),
            size,
            mime: short(mime, 100),
            from: short(from, 40),
            dev: short(dev, 40),
            ts: now(),
        })
    }

    pub fn get(&self, id: &str) -> Option<Item> {
        self.0.items.lock().unwrap().iter().find(|i| i.id == id).cloned()
    }

    pub fn file_path(&self, id: &str) -> Option<PathBuf> {
        valid_id(id).then(|| self.dir().join(id))
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut items = self.0.items.lock().unwrap();
        let i = items.iter().position(|x| x.id == id).ok_or("找不到(可能已經刪除)")?;
        let it = items.remove(i);
        self.save(&items)?;
        drop(items);
        if it.kind == "file" && valid_id(&it.id) {
            let _ = std::fs::remove_file(self.dir().join(&it.id));
        }
        self.bump();
        Ok(())
    }

    pub fn clear(&self) -> Result<usize, String> {
        let mut items = self.0.items.lock().unwrap();
        let n = items.len();
        for it in items.iter().filter(|i| i.kind == "file" && valid_id(&i.id)) {
            let _ = std::fs::remove_file(self.dir().join(&it.id));
        }
        items.clear();
        self.save(&items)?;
        drop(items);
        self.bump();
        Ok(n)
    }

    /// 通知的內容: (標題, 內文)
    pub fn notice(item: &Item) -> (String, String) {
        let title = format!("互傳: 來自 {}", if item.from.is_empty() { "其他裝置" } else { &item.from });
        let body = if item.kind == "text" { short(&item.text, 120) } else { format!("檔案: {}", item.name) };
        (title, body)
    }
}

pub struct Drop {
    shared: Shared,
}

impl Drop {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

fn fmt_size(b: u64) -> String {
    match b {
        0..1024 => format!("{b} B"),
        1024..1_048_576 => format!("{:.0} KB", b as f64 / 1024.0),
        _ => format!("{:.1} MB", b as f64 / 1_048_576.0),
    }
}

impl Plugin for Drop {
    fn name(&self) -> &str {
        "drop"
    }

    fn description(&self) -> &str {
        "互傳: 手機和電腦之間傳文字與檔案"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("list", "列出互傳的內容(舊的在前)"), ("send <文字>", "送出一段文字"), ("clear", "清除全部")]
    }

    fn complete(&self, args: &[&str]) -> Vec<(String, String)> {
        complete_from_help(&self.help(), args)
    }

    fn settings(&self) -> Vec<(&str, &str, String)> {
        vec![
            ("dir", "存放的資料夾", DEFAULT_DIR.into()),
            ("keep_days", "保留幾天(超過自動刪除)", DEFAULT_KEEP_DAYS.to_string()),
        ]
    }

    fn apply_setting(&mut self, key: &str, value: &str) -> Result<(), String> {
        match key {
            "dir" if !value.trim().is_empty() => {
                *self.shared.0.dir.lock().unwrap() = PathBuf::from(value.trim());
                self.shared.reload();
                Ok(())
            }
            "keep_days" => {
                let d: u64 = value.trim().parse().ok().filter(|d| (1..=365).contains(d)).ok_or("請輸入 1~365 的天數")?;
                self.shared.0.keep_days.store(d, Ordering::Relaxed);
                Ok(())
            }
            _ => Err(format!("不支援的設定 '{key}'")),
        }
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["list"] => {
                let list = self.shared.list();
                if list.is_empty() {
                    ctx.info("  還沒有內容");
                }
                for it in list {
                    let what = if it.kind == "text" { short(&it.text, 60) } else { format!("[檔案] {} ({})", it.name, fmt_size(it.size)) };
                    ctx.info(format!("  {}  {what}", it.from));
                }
            }
            ["send", rest @ ..] if !rest.is_empty() => match self.shared.add_text(&rest.join(" "), "TUI", "") {
                Ok(_) => ctx.info("drop: 已送出"),
                Err(e) => ctx.error(e),
            },
            ["clear"] => match self.shared.clear() {
                Ok(n) => ctx.info(format!("drop: 已清除 {n} 項")),
                Err(e) => ctx.error(e),
            },
            _ => ctx.error("用法: 輸入 'help drop' 查看"),
        }
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("互傳", "drop", "teal"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("drop")
    }

    fn web_card(&self) -> Option<Card> {
        let list = self.shared.list();
        let mut card = Card::new().summary(if list.is_empty() { "還沒有內容".to_string() } else { format!("{} 項", list.len()) });
        let rows: Vec<(String, String)> = list
            .iter()
            .rev()
            .take(4)
            .map(|i| (i.from.clone(), if i.kind == "text" { short(&i.text, 30) } else { format!("[檔案] {}", short(&i.name, 24)) }))
            .collect();
        if !rows.is_empty() {
            card = card.table(rows);
        }
        Some(card)
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_and_cleanup() {
        let dir = std::env::temp_dir().join(format!("cng6-drop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Shared::new();
        *s.0.dir.lock().unwrap() = dir.clone();
        s.reload();
        let v0 = s.version();
        let t = s.add_text("  你好 https://example.com  ", "iPhone App", "abc").unwrap();
        assert_eq!(t.text, "  你好 https://example.com");
        assert!(s.version() > v0);
        assert!(s.add_text("   ", "x", "").is_err());
        let (id, tmp, dst) = s.new_file().unwrap();
        std::fs::write(&tmp, b"data").unwrap();
        std::fs::rename(&tmp, &dst).unwrap();
        let f = s.add_file(&id, "../../etc/照片.jpg", 4, "image/jpeg", "Windows Chrome", "def").unwrap();
        assert_eq!(f.name, "照片.jpg");
        assert_eq!(s.list().len(), 2);
        // 讀回
        s.reload();
        assert_eq!(s.list().len(), 2);
        // 過期的刪掉(連同檔案)
        s.cleanup(now() + 8 * 86400);
        assert!(s.list().is_empty());
        assert!(!dst.exists());
        assert!(valid_id("ab12") && !valid_id("../x") && !valid_id(""));
        assert_eq!(clean_name(".hidden"), "hidden");
        assert_eq!(clean_name(""), "檔案");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
