//! 計算機: 只有網頁畫面(四則運算、百分比、正負號), 計算都在瀏覽器裡做。

use ratatui::Frame;
use ratatui::layout::Rect;

use crate::plugin::{Ctx, Plugin};
use crate::webui::{Card, WebMeta};

pub struct Calc;

impl Plugin for Calc {
    fn name(&self) -> &str {
        "calc"
    }

    fn description(&self) -> &str {
        "計算機(網頁)"
    }

    fn is_group(&self) -> bool {
        false
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn handle_command(&mut self, _args: &[&str], ctx: &mut Ctx) {
        ctx.info("  計算機在網頁上使用");
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("計算機", "calc", "orange"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("calc")
    }

    fn web_card(&self) -> Option<Card> {
        Some(Card::new().summary("加減乘除"))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}
