//! 文件掃描: 只有網頁畫面; 用手機相機拍文件或證件, 自動找出四邊, 拉正成完整的文件照片(像 Microsoft Lens)。
//!
//! 偵測、拉正、濾鏡、PDF 都在瀏覽器裡做(`web/assets/docscan.js`), 照片不會送到伺服器(除非使用者按「傳到互傳」)。

use ratatui::Frame;
use ratatui::layout::Rect;

use crate::plugin::{Ctx, Plugin};
use crate::webui::{Card, WebMeta};

pub struct DocScan;

impl Plugin for DocScan {
    fn name(&self) -> &str {
        "docscan"
    }

    fn description(&self) -> &str {
        "文件掃描: 拍文件或證件, 自動找四邊並拉正(網頁)"
    }

    fn is_group(&self) -> bool {
        false
    }

    fn is_panel(&self) -> bool {
        false
    }

    fn handle_command(&mut self, _args: &[&str], ctx: &mut Ctx) {
        ctx.info("  文件掃描在網頁上使用");
    }

    fn web_meta(&self) -> Option<WebMeta> {
        Some(WebMeta::new("文件掃描", "docscan", "pink"))
    }

    fn web_view(&self) -> Option<&str> {
        Some("docscan")
    }

    fn web_card(&self) -> Option<Card> {
        Some(Card::new().summary("拍文件、證件"))
    }

    fn render(&mut self, _frame: &mut Frame, _area: Rect, _focused: bool) {}
}
