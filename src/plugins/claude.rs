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
//! 收到別台的就合併(`Shared::adopt`), 所以任何一台有在用 Claude Code, 每台都看得到。
//!
//! 合併不看誰送得晚, 而是看視窗本身(`merge_window`): 用量是整個帳號共用的,
//! 同一個視窗(`resets_at` 相同)裡只會往上加。開著但沒在用的 Claude Code 也會
//! 一直重畫狀態列、送出它手上的舊數字, 這種比較小的就忽略。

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
        let fix = |w: Option<Window>| w.map(|w| if now >= w.resets_at { Window { used: 0.0, ..w } } else { w });
        Usage { five_hour: fix(self.five_hour), seven_day: fix(self.seven_day), updated_at: self.updated_at }
    }
}

fn window(v: &Value) -> Option<Window> {
    let used = v.get("used_percentage")?.as_f64()?;
    let mut resets_at = v.get("resets_at")?.as_f64()?;
    // 文件寫的是秒; 萬一是毫秒也接受
    if resets_at > 1e11 {
        resets_at /= 1000.0;
    }
    Some(Window { used: used.clamp(0.0, 100.0), resets_at: resets_at as i64 })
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
        let usage = std::fs::read_to_string(FILE).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self(Arc::new(RwLock::new(usage)))
    }

    pub fn get(&self) -> Usage {
        self.0.read().unwrap().clone()
    }

    /// 存檔(測試時不寫: FILE 是相對路徑, 會蓋掉專案目錄裡正在用的資料)
    fn save(&self) {
        if cfg!(not(test)) {
            let json = serde_json::to_string(&self.get()).unwrap_or_default();
            let _ = std::fs::write(FILE, json);
        }
    }

    /// 收到 statusLine 的 JSON; 回傳是否有用量資料
    pub fn apply_statusline(&self, v: &Value, now: i64) -> bool {
        let Some((five, seven)) = parse_statusline(v) else {
            return false;
        };
        let changed = {
            let mut u = self.0.write().unwrap();
            let before = (u.five_hour, u.seven_day);
            // 舊數字(沒在用的那台)不算更新
            if merge(&mut u, five, seven) {
                u.updated_at = u.updated_at.max(now);
            }
            before != (u.five_hour, u.seven_day)
        };
        // 數字有變才寫檔(statusLine 很頻繁)
        if changed {
            self.save();
        }
        true
    }
}

impl Shared {
    /// 別台(cluster)送來的用量: 每個視窗各自合併(`merge_window`); 回傳數字是否有變
    pub fn adopt(&self, other: &Usage) -> bool {
        let changed = {
            let mut u = self.0.write().unwrap();
            let before = (u.five_hour, u.seven_day);
            if merge(&mut u, other.five_hour, other.seven_day) {
                u.updated_at = u.updated_at.max(other.updated_at);
            }
            before != (u.five_hour, u.seven_day)
        };
        if changed {
            self.save();
        }
        changed
    }
}

/// 兩份 `resets_at` 差在這個秒數內當成同一個視窗(各台算出來的可能差一點)
const SAME_WINDOW_SECS: i64 = 60;

/// 合併一個視窗; 回傳新的這份是不是「目前的」資料(不是舊數字)
///
/// - 新的視窗(`resets_at` 比較晚): 用新的
/// - 同一個視窗: 用量只會往上加, 取比較大的
/// - 比較早的視窗: 上一輪的舊資料, 不理
fn merge_window(cur: &mut Option<Window>, new: Option<Window>) -> bool {
    let Some(n) = new else { return false };
    match *cur {
        Some(c) if n.resets_at < c.resets_at - SAME_WINDOW_SECS => false,
        Some(c) if n.resets_at <= c.resets_at + SAME_WINDOW_SECS => {
            if n.used > c.used {
                *cur = Some(n);
            }
            n.used >= c.used
        }
        _ => {
            *cur = Some(n);
            true
        }
    }
}

/// 兩個視窗各自合併; 某個視窗沒出現時保留舊的(Claude Code 可能只給其中一個)。
/// 回傳是否有任何一個是目前的資料(用來決定要不要更新 `updated_at`)
fn merge(u: &mut Usage, five: Option<Window>, seven: Option<Window>) -> bool {
    let a = merge_window(&mut u.five_hour, five);
    let b = merge_window(&mut u.seven_day, seven);
    a || b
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
                        Some(w) => {
                            ctx.info(format!("  {name}: {:.0}%, {} 後重置", w.used, fmt_left(w.resets_at - now)));
                        }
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
        merge(&mut u, Some(a), Some(b));
        let a2 = Window { used: 15.0, resets_at: 100 };
        merge(&mut u, Some(a2), None);
        assert_eq!(u.five_hour, Some(a2));
        assert_eq!(u.seven_day, Some(b));
    }

    #[test]
    fn stale_numbers_ignored() {
        // 有在用的那台: 48%; 開著沒在用的那台一直送 30%(同一個視窗)
        let s = Shared(Arc::new(RwLock::new(Usage::default())));
        let w = |used: f64, resets_at: i64| json!({ "used_percentage": used, "resets_at": resets_at });
        let line = |five: Value, seven: Value| json!({ "rate_limits": { "five_hour": five, "seven_day": seven } });
        s.apply_statusline(&line(w(10.0, 5000), w(48.0, 90000)), 100);
        s.apply_statusline(&line(w(2.0, 5000), w(30.0, 90000)), 200);
        let u = s.get();
        assert_eq!(u.seven_day.unwrap().used, 48.0);
        assert_eq!(u.five_hour.unwrap().used, 10.0);
        // 只有舊數字: 更新時間不動
        assert_eq!(u.updated_at, 100);
        // 差幾秒的 resets_at 也算同一個視窗
        s.apply_statusline(&line(w(12.0, 5003), w(49.0, 89998)), 300);
        assert_eq!(s.get().seven_day.unwrap(), Window { used: 49.0, resets_at: 89998 });
        assert_eq!(s.get().updated_at, 300);
        // 重置後的新視窗: 數字變小也採用; 上一輪的舊資料不理
        s.apply_statusline(&line(w(1.0, 23000), w(49.0, 89998)), 400);
        assert_eq!(s.get().five_hour.unwrap(), Window { used: 1.0, resets_at: 23000 });
        s.apply_statusline(&line(w(12.0, 5003), w(49.0, 89998)), 500);
        assert_eq!(s.get().five_hour.unwrap().used, 1.0);
    }

    #[test]
    fn adopt_merges_per_window() {
        let s = Shared(Arc::new(RwLock::new(Usage {
            five_hour: Some(Window { used: 10.0, resets_at: 5000 }),
            seven_day: Some(Window { used: 48.0, resets_at: 90000 }),
            updated_at: 100,
        })));
        // 別台比較晚送、但數字是舊的: 不採用
        let old = Usage {
            five_hour: Some(Window { used: 3.0, resets_at: 5000 }),
            seven_day: Some(Window { used: 30.0, resets_at: 90000 }),
            updated_at: 900,
        };
        assert!(!s.adopt(&old));
        assert_eq!(s.get().updated_at, 100);
        // 別台比較早送、但數字比較大(那台才是在用的): 採用
        let newer = Usage {
            five_hour: Some(Window { used: 20.0, resets_at: 5000 }),
            seven_day: Some(Window { used: 50.0, resets_at: 90000 }),
            updated_at: 50,
        };
        assert!(s.adopt(&newer));
        assert_eq!(s.get().seven_day.unwrap().used, 50.0);
        assert_eq!(s.get().updated_at, 100);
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
