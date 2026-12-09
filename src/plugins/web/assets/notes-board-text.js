// 文字: 開始打字、編輯框的位置、結束時存成文字
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardText = (ctx, S) => {
  const { FONT, LINE, boxOf, isTxt, newId, round, same, textSize } = NotesBoardModel;
  const { draw, editor, ensureVisible, hitBox, host, ink, paintBar, record, replaceItem, view } = ctx;
  /** 開始打字: item 是新的(isNew)或既有的文字 */
  function startEdit(item, isNew = false) {
    endEdit();
    S.editing = { item: { ...item }, isNew };
    S.active = item.l;
    S.sel.clear();
    editor.value = item.text;
    editor.hidden = false;
    paintBar();
    draw();
    editor.focus({ preventScroll: true });
    if (!isNew) editor.select();
  }
  /** 正在打的字換成目前的顏色、大小 */
  function paintEditor() {
    if (!S.editing) return;
    S.editing.item.c = S.color;
    S.editing.item.s = textSize(S.width);
    placeEditor();
  }
  /** 輸入框對齊文字的位置(跟著移動、縮放) */
  function placeEditor() {
    if (!S.editing) return;
    const it = S.editing.item;
    const b = boxOf({ ...it, text: editor.value || " " });
    const st = editor.style;
    st.left = `${view.x + it.x * view.s}px`;
    st.top = `${view.y + it.y * view.s}px`;
    st.font = `${it.s * view.s}px/${LINE} ${FONT}`;
    st.width = `${(b.w + it.s) * view.s}px`;
    st.height = `${b.h * view.s}px`;
    st.color = it.c === "ink" ? ink() : it.c;
  }
  /** 打完字: 存起來(空的就不加 / 刪掉) */
  function endEdit() {
    if (!S.editing) return;
    const { item, isNew } = S.editing;
    S.editing = null;
    editor.hidden = true;
    if (document.activeElement === editor) host.focus({ preventScroll: true });
    const text = editor.value.replace(/\s+$/, "");
    const cur = S.items.find((s) => s.id === item.id);
    if (!text) {
      if (cur && !isNew) {
        S.items = S.items.filter((s) => s !== cur);
        record({ add: [], del: [cur] });
      }
    } else {
      const n = { ...item, text };
      if (!cur) {
        S.items.push(n);
        record({ add: [n], del: [] });
      } else if (!same(n, cur)) {
        replaceItem(n);
        record({ add: [n], del: [cur] });
      }
    }
    paintBar();
    draw();
  }
  /** 文字工具點一下: 點到文字就改, 不然在這裡開始打 */
  function openText(x, y) {
    const hit = hitBox(x, y, isTxt);
    if (hit) return startEdit(hit);
    ensureVisible();
    const sz = textSize(S.width);
    startEdit({ id: newId(), t: "txt", l: S.active, g: S.page, x: round(x), y: round(y - (sz * LINE) / 2), s: sz, c: S.color, text: "" }, true);
  }

  return { endEdit, openText, paintEditor, placeEditor, startEdit };
};
