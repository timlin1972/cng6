//! 台北交通: 只有網頁畫面; 台北捷運、新北捷運、桃園機場捷運的路線圖、路線規劃和票價(都在瀏覽器裡算)。
//! 從機捷的站出發時, 下一班、下下班用官方時刻表(`web/transit_api.rs` 去桃園捷運官網查)。
//!
//! 車站資料 `assets/transit-data.json` 由 `utils/transit-data.py` 產生, 網頁從 `/transit/data.json` 讀。

use ratatui::Frame;
use ratatui::layout::Rect;

use crate::plugin::{Ctx, Plugin};
use crate::webui::{Card, WebMeta};

pub struct Transit;

/// 車站、路線資料(JSON)
pub const DATA: &str = include_str!("web/assets/transit-data.json");

impl Plugin for Transit {
    fn name(&self) -> &str {
        "transit"
    }

    fn description(&self) -> &str {
        "台北交通: 捷運、機捷路線規劃和票價(網頁)"
    }

    fn is_group(&self) -> bool {
        false
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn handle_command(&mut self, _args: &[&str], ctx: &mut Ctx) {
        ctx.info("  台北交通在網頁上使用");
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("台北交通", "transit", "teal"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("transit")
    }

    fn web_card(&self) -> Option<Card> {
        Some(Card::new().summary("捷運、機捷路線"))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}
