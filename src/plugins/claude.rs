//! Claude: Claude Code 訂閱額度(5 小時 / 每週)的用量。
//!
//! 資料來自 Claude Code 的 statusLine: 它每次更新狀態列時會把一份 JSON 傳給
//! statusLine 指令, 裡面的 `rate_limits.five_hour` / `seven_day` 有
//! `used_percentage`(0~100)和 `resets_at`(epoch 秒)。`utils/claude-statusline.sh`
//! 把這份 JSON POST 到 `/api/claude/statusline`, 這裡只留下用量, 其餘(路徑、
//! session 等)不保存。`GET /api/claude/usage` 給 Ulanzi 按鍵(`utils/ulanzi/`)讀。
//!
//! 沒在用 Claude Code 時不會有新資料; 過了 `resets_at` 的視窗當成 0%。
//!
//! Cluster: 每台把自己手上最新的用量放在狀態(`cluster::node::Info::claude`)裡送出,
//! 收到別台比較新的(`updated_at` 較大)就採用(`Shared::adopt`), 所以任何一台有在用
//! Claude Code, 每台都看得到。

use std::sync::{Arc, RwLock};

use ratatui::Frame;
use ratatui::layout::Rect;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::plugin::{Ctx, Plugin};

const FILE: &str = crate::data_path!("claude_usage.json");

/// 一個額度視窗
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Window {
    /// 已用百分比 0~100
    pub used: f64,
    /// 重置時間(epoch 秒)
    pub resets_at: i64,
}

/// 最新的用量
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Usage {
    pub five_hour: Option<Window>,
    pub seven_day: Option<Window>,
    /// 最後一次收到資料的時間(epoch 秒), 0 表示還沒有
    pub updated_at: i64,
}

impl Usage {
    /// 給外部看的版本: 已經重置的視窗當成 0%
    pub fn view(&self, now: i64) -> Usage {
        let fix = |w: Option<Window>| {
            w.map(|w| {
                if now >= w.resets_at {
                    Window { used: 0.0, ..w }
                } else {
                    w
                }
            })
        };
        Usage {
            five_hour: fix(self.five_hour),
            seven_day: fix(self.seven_day),
            updated_at: self.updated_at,
        }
    }
}

fn window(v: &Value) -> Option<Window> {
    let used = v.get("used_percentage")?.as_f64()?;
    let mut resets_at = v.get("resets_at")?.as_f64()?;
    // 文件寫的是秒; 萬一是毫秒也接受
    if resets_at > 1e11 {
        resets_at /= 1000.0;
    }
    Some(Window {
        used: used.clamp(0.0, 100.0),
        resets_at: resets_at as i64,
    })
}

/// 從 statusLine 的 JSON 取出兩個視窗; 都沒有時回傳 None
pub fn parse_statusline(v: &Value) -> Option<(Option<Window>, Option<Window>)> {
    let rl = v.get("rate_limits")?;
    let five = rl.get("five_hour").and_then(window);
    let seven = rl.get("seven_day").and_then(window);
    if five.is_none() && seven.is_none() {
        return None;
    }
    Some((five, seven))
}

/// 和網頁伺服器共用的狀態
#[derive(Clone)]
pub struct Shared(Arc<RwLock<Usage>>);

impl Shared {
    /// 讀取上次存的用量(重新啟動後按鍵不會空白)
    pub fn new() -> Self {
        let usage = std::fs::read_to_string(FILE)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self(Arc::new(RwLock::new(usage)))
    }

    pub fn get(&self) -> Usage {
        self.0.read().unwrap().clone()
    }

    /// 收到 statusLine 的 JSON; 回傳是否有用量資料
    pub fn apply_statusline(&self, v: &Value, now: i64) -> bool {
        let Some((five, seven)) = parse_statusline(v) else {
            return false;
        };
        let changed = {
            let mut u = self.0.write().unwrap();
            let before = (u.five_hour, u.seven_day);
            merge(&mut u, five, seven, now);
            before != (u.five_hour, u.seven_day)
        };
        // 數字有變才寫檔(statusLine 很頻繁)
        if changed {
            let json = serde_json::to_string(&self.get()).unwrap_or_default();
            let _ = std::fs::write(FILE, json);
        }
        true
    }
}

impl Shared {
    /// 別台(cluster)送來的用量: 比本機的新才採用; 回傳是否採用
    pub fn adopt(&self, other: &Usage) -> bool {
        let changed = {
            let mut u = self.0.write().unwrap();
            if other.updated_at <= u.updated_at {
                return false;
            }
            let changed = (u.five_hour, u.seven_day) != (other.five_hour, other.seven_day);
            *u = other.clone();
            changed
        };
        // 數字有變才寫檔(和 apply_statusline 一樣)
        if changed {
            let json = serde_json::to_string(&self.get()).unwrap_or_default();
            let _ = std::fs::write(FILE, json);
        }
        true
    }
}

/// 某個視窗沒出現時保留舊的(Claude Code 可能只給其中一個)
fn merge(u: &mut Usage, five: Option<Window>, seven: Option<Window>, now: i64) {
    if five.is_some() {
        u.five_hour = five;
    }
    if seven.is_some() {
        u.seven_day = seven;
    }
    u.updated_at = now;
}

/// 剩下的時間, 例如 `45m`、`2h10m`、`3d04h`
pub fn fmt_left(secs: i64) -> String {
    let m = (secs.max(0) + 59) / 60;
    if m < 60 {
        format!("{m}m")
    } else if m < 24 * 60 {
        format!("{}h{:02}m", m / 60, m % 60)
    } else {
        format!("{}d{:02}h", m / 1440, m % 1440 / 60)
    }
}

pub struct Claude {
    shared: Shared,
}

impl Claude {
    pub fn new(shared: Shared) -> Self {
        Self { shared }
    }
}

impl Plugin for Claude {
    fn name(&self) -> &str {
        "claude"
    }

    fn description(&self) -> &str {
        "Claude Code 額度: 5 小時與每週用量(來自 statusLine)"
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn is_group(&self) -> bool {
        false
    }

    fn help(&self) -> Vec<(&str, &str)> {
        vec![("usage", "目前 5 小時與每週的用量")]
    }

    fn handle_command(&mut self, args: &[&str], ctx: &mut Ctx) {
        match args {
            [] | ["usage"] => {
                let now = chrono::Utc::now().timestamp();
                let u = self.shared.get().view(now);
                if u.updated_at == 0 {
                    ctx.info("還沒有資料: 在 ~/.claude/settings.json 設定 statusLine 執行 utils/claude-statusline.sh");
                    return;
                }
                for (name, w) in [("5 小時", u.five_hour), ("每週", u.seven_day)] {
                    match w {
                        Some(w) => ctx.info(format!(
                            "  {name}: {:.0}%, {} 後重置",
                            w.used,
                            fmt_left(w.resets_at - now)
                        )),
                        None => ctx.info(format!("  {name}: 沒有資料")),
                    }
                }
                ctx.info(format!("  更新於 {} 前", fmt_left(now - u.updated_at)));
            }
            _ => ctx.error("用法: claude usage"),
        }
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_both_windows() {
        let v = json!({
            "session_id": "x",
            "rate_limits": {
                "five_hour": { "used_percentage": 23.5, "resets_at": 1738425600 },
                "seven_day": { "used_percentage": 41.2, "resets_at": 1738857600 }
            }
        });
        let (five, seven) = parse_statusline(&v).unwrap();
        assert_eq!(five, Some(Window { used: 23.5, resets_at: 1738425600 }));
        assert_eq!(seven, Some(Window { used: 41.2, resets_at: 1738857600 }));
    }

    #[test]
    fn missing_rate_limits_is_none() {
        assert!(parse_statusline(&json!({ "model": {} })).is_none());
        assert!(parse_statusline(&json!({ "rate_limits": {} })).is_none());
    }

    #[test]
    fn millis_and_clamp() {
        let v = json!({ "rate_limits": { "seven_day": { "used_percentage": 120, "resets_at": 1738857600000u64 } } });
        let (five, seven) = parse_statusline(&v).unwrap();
        assert_eq!(five, None);
        assert_eq!(seven, Some(Window { used: 100.0, resets_at: 1738857600 }));
    }

    #[test]
    fn merge_keeps_missing_window() {
        let mut u = Usage::default();
        let a = Window { used: 10.0, resets_at: 100 };
        let b = Window { used: 20.0, resets_at: 200 };
        merge(&mut u, Some(a), Some(b), 1);
        let a2 = Window { used: 15.0, resets_at: 100 };
        merge(&mut u, Some(a2), None, 2);
        assert_eq!(u.five_hour, Some(a2));
        assert_eq!(u.seven_day, Some(b));
        assert_eq!(u.updated_at, 2);
    }

    #[test]
    fn view_zeroes_expired_window() {
        let u = Usage {
            five_hour: Some(Window { used: 80.0, resets_at: 100 }),
            seven_day: Some(Window { used: 40.0, resets_at: 300 }),
            updated_at: 50,
        };
        let v = u.view(200);
        assert_eq!(v.five_hour.unwrap().used, 0.0);
        assert_eq!(v.seven_day.unwrap().used, 40.0);
    }

    #[test]
    fn left_format() {
        assert_eq!(fmt_left(45 * 60), "45m");
        assert_eq!(fmt_left(2 * 3600 + 10 * 60), "2h10m");
        assert_eq!(fmt_left(3 * 86400 + 4 * 3600), "3d04h");
        assert_eq!(fmt_left(-5), "0m");
    }
}
