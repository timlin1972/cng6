// 匯入圖片(按鈕、貼上、拖進來), 存到附件資料夾
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardImages = (ctx, S) => {
  const { IMG_TYPES, newId, round } = NotesBoardModel;
  const { draw, ensureVisible, imgs, notify, record, upload, view } = ctx;
  function naturalSize(file) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ img, w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = URL.createObjectURL(file);
    });
  }
  async function importFiles(files) {
    files = [...files].filter((f) => IMG_TYPES.includes(f.type));
    if (!files.length) return;
    if (!upload) return notify("這裡不能匯入圖片", false);
    ensureVisible();
    const added = [];
    notify(files.length > 1 ? `上傳 ${files.length} 張圖片…` : "上傳圖片…");
    for (const f of files) {
      const nat = await naturalSize(f);
      if (!nat || !nat.w || !nat.h) {
        notify(`看不懂這張圖片: ${f.name}`, false);
        continue;
      }
      let src;
      try {
        src = await upload(f);
      } catch (e) {
        notify(`圖片沒有存: ${e.message}`, false);
        continue;
      }
      // 先用剛讀好的圖, 不用再下載一次
      if (!imgs.has(src)) imgs.set(src, { img: nat.img, ok: true, fail: false });
      // 放在畫面中間, 最大佔畫面的六成
      const k = Math.min(1, (S.W * 0.6) / view.s / nat.w, (S.H * 0.6) / view.s / nat.h);
      const w = round(nat.w * k);
      const hh = round(nat.h * k);
      const off = added.length * 24;
      const cx = (S.W / 2 - view.x) / view.s + off;
      const cy = (S.H / 2 - view.y) / view.s + off;
      added.push({ id: newId(), t: "img", l: S.active, g: S.page, src, x: round(cx - w / 2), y: round(cy - hh / 2), w, h: hh });
    }
    if (!added.length) return;
    S.items.push(...added);
    S.sel = new Set(added.map((s) => s.id));
    S.tool = "select";
    record({ add: added, del: [] });
    draw();
    notify(added.length > 1 ? `匯入了 ${added.length} 張圖片` : "匯入了圖片");
  }

  return { importFiles };
};
