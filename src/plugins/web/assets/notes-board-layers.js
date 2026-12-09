// 圖層面板與頁: 新增、顯示 / 隱藏、上下移、改名、刪除; 換頁、新增頁、刪除頁
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardLayers = (ctx, S) => {
  const { clone, newId } = NotesBoardModel;
  const { btn, draw, endEdit, fit, fixRefs, layerOf, layerPanel, pageIdx, paintBar, record, view, views } = ctx;
  function renderLayers() {
    if (layerPanel.hidden) return;
    const head = h("div", "bd-phead");
    head.append(
      h("span", "", "圖層"),
      btn("plus", "新增圖層", () => addLayer()),
    );
    const rows = [...S.layers].reverse().map((L) => {
      const i = S.layers.indexOf(L);
      const row = h("div", `bd-layer${L.id === S.active ? " on" : ""}${L.hidden ? " off" : ""}`);
      const n = S.items.filter((s) => s.l === L.id).length;
      const nm = h("span", "bd-lname", L.name);
      nm.title = L.id === S.active ? "按一下改名" : "按一下選這個圖層";
      nm.append(h("small", "", ` · ${n}`));
      nm.onclick = () => {
        if (L.id !== S.active) {
          S.active = L.id;
          paintBar();
          draw();
          return;
        }
        const v = prompt("圖層名稱", L.name);
        if (v == null || !v.trim() || v.trim() === L.name) return;
        layerOp(() => (layerOf(L.id).name = v.trim().slice(0, 40)));
      };
      const up = btn("up", "往上", () => moveLayer(L.id, 1));
      const down = btn("down", "往下", () => moveLayer(L.id, -1));
      up.disabled = i === S.layers.length - 1;
      down.disabled = i === 0;
      row.append(
        btn(L.hidden ? "eyeoff" : "eye", L.hidden ? "顯示" : "隱藏", () =>
          layerOp(() => (layerOf(L.id).hidden ? delete layerOf(L.id).hidden : (layerOf(L.id).hidden = true))),
        ),
        nm,
        up,
        down,
        btn("trash", "刪除圖層", () => deleteLayer(L.id)),
      );
      return row;
    });
    layerPanel.replaceChildren(head, ...rows);
  }
  /** 改圖層(可以復原) */
  function layerOp(fn, del = []) {
    const lb = clone(S.layers);
    fn();
    if (!S.layers.length) S.layers = [{ id: newId(), name: "圖層 1" }];
    fixRefs();
    record({ add: [], del, lb, la: clone(S.layers) });
    draw();
  }
  const newLayer = () => ({ id: newId(), name: `圖層 ${Math.max(0, ...S.layers.map((L) => +(/^圖層 (\d+)$/.exec(L.name) || [])[1] || 0)) + 1}` });
  function addLayer() {
    const L = newLayer();
    layerOp(() => {
      // 加在目前圖層的上面
      S.layers.splice(S.layers.indexOf(layerOf(S.active)) + 1, 0, L);
      S.active = L.id;
    });
  }
  function moveLayer(id, d) {
    const i = S.layers.findIndex((L) => L.id === id);
    const j = i + d;
    if (i < 0 || j < 0 || j >= S.layers.length) return;
    layerOp(() => ([S.layers[i], S.layers[j]] = [S.layers[j], S.layers[i]]));
  }
  function deleteLayer(id) {
    const L = layerOf(id);
    if (!L) return;
    const gone = S.items.filter((s) => s.l === id);
    if (gone.length && !confirm(`刪除「${L.name}」和上面的 ${gone.length} 個東西?(可以復原)`)) return;
    layerOp(() => {
      S.layers = S.layers.filter((x) => x.id !== id);
      S.items = S.items.filter((s) => s.l !== id);
    }, gone);
  }
  /** 在隱藏的圖層上畫: 先讓它顯示 */
  function ensureVisible() {
    if (layerOf(S.active)?.hidden) layerOp(() => delete layerOf(S.active).hidden);
  }

  // ---- 頁 ----
  const saveView = () => views.set(S.page, { ...view });
  /** 換到那一頁的位置(沒看過的頁: 顯示全部) */
  function showPage() {
    const v = views.get(S.page);
    if (v) {
      Object.assign(view, v);
      draw();
    } else fit();
  }
  function gotoPage(i) {
    if (i < 0 || i >= S.pages.length || S.pages[i].id === S.page) return;
    endEdit();
    saveView();
    S.sel.clear();
    S.lasso = null;
    S.page = S.pages[i].id;
    showPage();
    paintBar();
  }
  /** 改頁的清單(可以復原) */
  function pageOp(fn, del = []) {
    const pb = clone(S.pages);
    fn();
    if (!S.pages.length) S.pages = [{ id: newId() }];
    fixRefs();
    record({ add: [], del, pb, pa: clone(S.pages) });
  }
  function addPage() {
    endEdit();
    saveView();
    const P = { id: newId() };
    views.set(P.id, { x: 0, y: 0, s: view.s });
    pageOp(() => {
      S.pages.splice(pageIdx() + 1, 0, P);
      S.page = P.id;
      S.sel.clear();
    });
    showPage();
  }
  function deletePage() {
    if (S.pages.length < 2) return;
    const gone = S.items.filter((s) => s.g === S.page);
    if (gone.length && !confirm(`刪除第 ${pageIdx() + 1} 頁和上面的 ${gone.length} 個東西?(可以復原)`)) return;
    endEdit();
    const i = pageIdx();
    const id = S.page;
    pageOp(() => {
      S.pages = S.pages.filter((P) => P.id !== id);
      S.items = S.items.filter((s) => s.g !== id);
      S.page = S.pages[Math.max(0, i - 1)].id;
    }, gone);
    views.delete(id);
    showPage();
  }

  return { addPage, deletePage, ensureVisible, gotoPage, newLayer, renderLayers, showPage };
};
