// 匯出 PNG / JPG(白底, 目前這一頁, 只有顯示中的圖層)
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardExport = (ctx, S) => {
  const { bounds, endEdit, name, notify, pageIdx, paintAll, paintBg, visible, waitImages } = ctx;
  async function exportImage(type) {
    endEdit();
    const list = visible();
    const b = bounds(list);
    if (!b) return notify("這一頁是空的(或圖層都隱藏了)", false);
    await waitImages(list);
    const m = 24;
    const w = b.x1 - b.x0 + m * 2;
    const hh = b.y1 - b.y0 + m * 2;
    // 最多 2 倍, 也不超過約 1600 萬像素(瀏覽器的上限)
    const scale = Math.min(2, Math.sqrt(16e6 / (w * hh)));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w * scale));
    c.height = Math.max(1, Math.ceil(hh * scale));
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, c.width, c.height);
    paintBg(g, scale, (m - b.x0) * scale, (m - b.y0) * scale, c.width, c.height, scale, "rgba(0,0,0,.18)", "rgba(0,0,0,.12)");
    g.setTransform(scale, 0, 0, scale, (m - b.x0) * scale, (m - b.y0) * scale);
    // 白底: 「黑」一定畫成黑色
    paintAll(g, "#1d1d1f", false);
    const mime = type === "jpg" ? "image/jpeg" : "image/png";
    c.toBlob(
      (blob) => {
        if (!blob) return notify("匯出失敗", false);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${name()}${S.pages.length > 1 ? ` 第${pageIdx() + 1}頁` : ""}.${type}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      },
      mime,
      0.92,
    );
  }

  return { exportImage };
};
