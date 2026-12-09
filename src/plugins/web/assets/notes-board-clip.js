// 選取的東西: 改樣式、換圖層、複製、剪下、貼上、複製一份
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardClip = (ctx, S) => {
  const { CLIP_KEY, boxOf, clipStore, clone, isImg, isTxt, known, newId, round, same, textSize } = NotesBoardModel;
  const { bounds, deleteSel, draw, endEdit, ensureVisible, layerOf, newLayer, notify, record, replaceItem, selected, shifted, view } = ctx;
  /** 選取的筆畫、形狀、文字改成目前的顏色(size: 粗細 / 字的大小) */
  function restyleSel(size = false) {
    const was = [];
    const now = [];
    for (const o of selected()) {
      if (isImg(o) || !known(o)) continue;
      const n = size ? (isTxt(o) ? { ...o, s: textSize(S.width) } : { ...o, w: S.width }) : { ...o, c: S.color };
      if (same(n, o)) continue;
      was.push(o);
      now.push(n);
    }
    if (!now.length) return;
    now.forEach(replaceItem);
    record({ add: now, del: was });
  }
  /** 選取的東西移到圖層 id(null: 新的圖層) */
  function moveSelTo(id) {
    const olds = selected();
    if (!olds.length) return;
    const lb = clone(S.layers);
    if (!id) {
      const L = newLayer();
      S.layers.push(L);
      id = L.id;
    } else if (olds.every((s) => s.l === id)) return;
    delete layerOf(id).hidden;
    const now = olds.map((o) => ({ ...o, l: id }));
    now.forEach(replaceItem);
    S.active = id;
    record({ add: now, del: olds, ...(same(lb, S.layers) ? {} : { lb, la: clone(S.layers) }) });
    draw();
    notify(`移到「${layerOf(id).name}」`);
  }
  function clipGet() {
    try {
      const d = JSON.parse(localStorage.getItem(CLIP_KEY) || "null");
      if (d && Array.isArray(d.items)) return d;
    } catch {}
    return clipStore.mem;
  }
  function clipSet(d) {
    clipStore.mem = d;
    try {
      localStorage.setItem(CLIP_KEY, JSON.stringify(d));
    } catch {}
  }
  /** 複製(cut: 剪下); 系統剪貼簿放文字的內容, 貼上時用來分辨是不是我們複製的 */
  function copySel(cut = false) {
    const list = selected().filter(known);
    if (!list.length) return;
    const sig =
      list
        .filter(isTxt)
        .map((s) => s.text)
        .join("\n") || "(白板上的東西)";
    const d = { items: clone(list), sig };
    clipSet(d);
    const w = navigator.clipboard?.writeText?.(sig);
    if (w) w.catch(() => clipSet({ ...clipGet(), noSys: true }));
    else clipSet({ ...d, noSys: true });
    if (cut) deleteSel();
    notify(cut ? `剪下了 ${list.length} 個東西` : `複製了 ${list.length} 個東西`);
  }
  /**
   * 貼上一批東西(新的 id, 放在目前的頁); 原本的位置在畫面裡就往右下偏一點, 不然放在畫面中間
   * → 貼上的東西
   */
  function pasteItems(list, alwaysOffset = false) {
    list = list.filter(known);
    const b = bounds(list);
    if (!b) return [];
    endEdit();
    const k = 1 / view.s;
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    const inView = cx > -view.x * k && cx < (S.W - view.x) * k && cy > -view.y * k && cy < (S.H - view.y) * k;
    const [dx, dy] = alwaysOffset || inView ? [24 * k, 24 * k] : [(S.W / 2 - view.x) * k - cx, (S.H / 2 - view.y) * k - cy];
    if (list.some((o) => !layerOf(o.l) || layerOf(o.l).hidden)) ensureVisible();
    const added = list.map((o) => ({ ...shifted(o, dx, dy), id: newId(), l: layerOf(o.l) && !layerOf(o.l).hidden ? o.l : S.active, g: S.page }));
    S.items.push(...added);
    S.sel = new Set(added.map((s) => s.id));
    S.tool = "select";
    record({ add: added, del: [] });
    draw();
    return added;
  }
  function duplicateSel() {
    pasteItems(selected(), true);
  }
  function pasteClip() {
    const c = clipGet();
    if (!c || !c.items.length) return notify("沒有複製的東西", false);
    const added = pasteItems(c.items);
    // 下一次貼上: 再往右下偏
    if (added.length) clipSet({ ...c, items: clone(added) });
  }
  /** 貼上一般的文字: 變成文字, 放在畫面中間 */
  function pasteText(t) {
    t = t.replace(/\r\n?/g, "\n").replace(/\s+$/, "").slice(0, 5000);
    if (!t.trim()) return;
    endEdit();
    ensureVisible();
    const it = { id: newId(), t: "txt", l: S.active, g: S.page, x: 0, y: 0, s: textSize(S.width), c: S.color, text: t };
    const b = boxOf(it);
    const n = { ...it, x: round((S.W / 2 - view.x) / view.s - b.w / 2), y: round((S.H / 2 - view.y) / view.s - b.h / 2) };
    S.items.push(n);
    S.sel = new Set([n.id]);
    S.tool = "select";
    record({ add: [n], del: [] });
    draw();
  }
  /** 「更多」選單的貼上(手機沒有 Ctrl+V): 系統剪貼簿是別的文字就貼文字, 不然貼複製的東西 */
  async function pasteFromMenu() {
    const c = clipGet();
    let t = null;
    try {
      t = await navigator.clipboard.readText();
    } catch {}
    if (t && t.trim() && (!c || (t !== c.sig && !c.noSys))) pasteText(t);
    else if (c) pasteClip();
    else notify("沒有可以貼上的東西", false);
  }

  return { clipGet, copySel, duplicateSel, moveSelTo, pasteClip, pasteFromMenu, pasteText, restyleSel };
};
