// cng6 筆記的白板(手繪筆記, .board 檔)
//
// - 無限畫布: 筆、螢光筆、文字、形狀(直線、箭頭、方框、圓)、橡皮擦(碰到的整筆擦掉)、選取、移動; 復原 / 重做
// - 畫完停住不放(約半秒): 自動拉直成直線; 畫一圈停住: 變成方框或圓
// - 顏色、粗細是下拉選單; 文字的大小跟著粗細
// - 文字: 用文字工具點一下開始打字(點既有的文字可以改), 點旁邊或 Esc / Ctrl+Enter 結束; 選取工具連點兩下也可以改;
//   貼上一般的文字也會變成文字
// - 選取: 在空白處圈起來, 拖曳框裡面整批移動; Delete / 垃圾桶刪除, 選顏色、粗細可以改選取的東西,
//   複製 / 剪下 / 貼上(Ctrl+C / X / V, 可以貼到別的白板)、複製一份(Ctrl+D)、移到別的圖層;
//   點一下線條、形狀、圖片、文字就只選那一個(方框、圓要點在線上), Shift + 點 / 圈: 加選、取消選; 點圖片 / 文字可以拉右下角縮放
// - 圖層: 新增、顯示 / 隱藏、上下移、改名、刪除; 畫的、擦的都在目前的圖層
// - 多頁: 右下角換頁、新增、刪除(PageUp / PageDown 也可以換頁); 圖層是所有頁共用的
// - 「更多」選單: 匯入圖片(按鈕、貼上、拖進來; 存到筆記的附件資料夾, 共用白板就在 共用/附件/, 一起同步)、貼上、
//   頁面底圖(空白、橫線、點、方格)、匯出 PNG / JPG(目前這一頁, 只有顯示中的圖層)
// - 手指、觸控筆、滑鼠都能畫; 用過觸控筆之後, 手指只用來移動與縮放(手掌碰到不會畫)
// - 兩指拖曳移動、捏合縮放; 兩指點一下 = 復原, 三指點一下 = 重做; 滑鼠滾輪移動, Ctrl + 滾輪縮放
// - 內容: {"v":2,"bg":"dots","layers":[...],"pages":[...],"strokes":[...]}, 一行一個東西; 每個都有 id、圖層 l、頁 g,
//   兩邊同時改時以「東西」為單位合併(merge). 舊的 v1(沒有圖層)讀進來放在第一個圖層, 沒有頁的放在第一頁
//   筆畫: {id, t:"pen"|"hl", l, g, c, w, p:[x, y, 壓力, ...]}
//   圖片: {id, t:"img", l, g, src, x, y, w, h}
//   文字: {id, t:"txt", l, g, x, y(左上角), s(字的大小), c, text}
//   形狀: {id, t:"shape", k:"line"|"arrow"|"rect"|"ellipse", l, g, c, w, a:[x1, y1, x2, y2]}
//   看不懂的(新版才有的)東西照樣留著, 存檔時不會弄丟
"use strict";

const NotesBoard = (() => {
  const {
    COLORS,
    COLOR_NAMES,
    WIDTHS,
    textSize,
    FONT,
    LINE,
    svg,
    FIRST_LAYER,
    FIRST_PAGE,
    SHAPES,
    BGS,
    DEFAULT_BG,
    isImg,
    isTxt,
    isShape,
    isBox,
    known,
    ptsOf,
    halfW,
    segDist,
    boxOf,
    parse,
    serialize,
    merge,
    newId,
    round,
    clone,
    imgUrl,
    IMG_TYPES,
  } = NotesBoardModel;

  /**
   * 在 host 裡建立白板
   * onChange(text): 內容改了(畫完一筆、擦掉、復原、圖層、圖片)
   * upload(file) → Promise<附件路徑>: 匯入圖片時存檔
   * notify(msg, ok): 顯示訊息
   */
  function create(host, { onChange, name = () => "白板", upload, notify = () => {} } = {}) {
    host.replaceChildren();
    const bar = h("div", "bd-bar");
    const wrap = h("div", "bd-wrap");
    const canvas = h("canvas", "bd-canvas");
    const layerPanel = h("div", "bd-panel bd-layerpanel");
    const moreMenu = h("div", "bd-panel bd-menu bd-moremenu");
    const colorMenu = h("div", "bd-panel bd-drop bd-colors");
    const sizeMenu = h("div", "bd-panel bd-drop bd-sizes");
    const shapeMenu = h("div", "bd-panel bd-drop bd-menu");
    const toLayerMenu = h("div", "bd-panel bd-drop bd-menu");
    const pageMenu = h("div", "bd-panel bd-menu bd-pagemenu");
    const panels = [layerPanel, moreMenu, colorMenu, sizeMenu, shapeMenu, toLayerMenu, pageMenu];
    for (const x of panels) x.hidden = true;
    const editor = h("textarea", "bd-editor");
    editor.hidden = true;
    editor.spellcheck = false;
    editor.setAttribute("aria-label", "文字");
    // 右下角: 換頁
    const pager = h("div", "bd-pager");
    const fileInput = h("input");
    fileInput.type = "file";
    fileInput.accept = IMG_TYPES.join(",");
    fileInput.multiple = true;
    fileInput.hidden = true;
    wrap.append(canvas, editor, pager, ...panels);
    host.append(bar, wrap, fileInput);
    host.tabIndex = -1;
    const ctx = canvas.getContext("2d");

    let layers = [{ ...FIRST_LAYER }];
    let pages = [{ id: FIRST_PAGE }];
    let items = [];
    let bg = DEFAULT_BG;
    let active = FIRST_LAYER.id; // 目前的圖層
    let page = FIRST_PAGE; // 目前的頁
    let sel = new Set(); // 選取的東西 id(圈選、點圖片)
    let lasso = null; // 正在圈: { id, p: [x, y, ...] }
    let editing = null; // 正在打字: { item(新的或改的), isNew }
    let lastText = null;
    const view = { x: 0, y: 0, s: 1 }; // 螢幕 = 世界 × s + (x, y)
    const views = new Map(); // 每一頁看到的位置
    const undo = [];
    const redo = [];
    let tool = "pen";
    let shape = "line";
    let color = COLORS[0];
    let width = WIDTHS[2];
    try {
      const saved = JSON.parse(localStorage.getItem("cng6.board.tool") || "{}");
      if (COLORS.includes(saved.color)) color = saved.color;
      if (WIDTHS.includes(saved.width)) width = saved.width;
      if (SHAPES.some(([k]) => k === saved.shape)) shape = saved.shape;
    } catch {}
    /** 拆出去的檔案(notes-board-*.js)讀寫這些狀態用 */
    function state() {
      return (state.s ??= {
        get layers() {
          return layers;
        },
        set layers(v) {
          layers = v;
        },
        get pages() {
          return pages;
        },
        set pages(v) {
          pages = v;
        },
        get items() {
          return items;
        },
        set items(v) {
          items = v;
        },
        get active() {
          return active;
        },
        set active(v) {
          active = v;
        },
        get page() {
          return page;
        },
        set page(v) {
          page = v;
        },
        get sel() {
          return sel;
        },
        set sel(v) {
          sel = v;
        },
        get lasso() {
          return lasso;
        },
        set lasso(v) {
          lasso = v;
        },
        get editing() {
          return editing;
        },
        set editing(v) {
          editing = v;
        },
        get tool() {
          return tool;
        },
        set tool(v) {
          tool = v;
        },
        get live() {
          return live;
        },
        set live(v) {
          live = v;
        },
        get color() {
          return color;
        },
        get width() {
          return width;
        },
        get W() {
          return W;
        },
        get H() {
          return H;
        },
      });
    }
    /** 用過觸控筆: 手指只用來移動 */
    let penSeen = false;

    const layerOf = (id) => layers.find((L) => L.id === id);
    const pageIdx = () => pages.findIndex((P) => P.id === page);
    /** 目前這一頁、顯示中的圖層、看得懂的東西 */
    const shown = (s) => s.g === page && known(s) && !layerOf(s.l)?.hidden;
    const visible = () => items.filter(shown);
    const selected = () => items.filter((s) => sel.has(s.id));
    /** 只選了一張圖片或一段文字: 可以縮放 */
    const selItem = () => {
      if (sel.size !== 1) return null;
      const it = items.find((s) => sel.has(s.id));
      return it && isBox(it) ? it : null;
    };
    function fixRefs() {
      if (!layerOf(active)) active = layers[layers.length - 1].id;
      if (pageIdx() < 0) page = pages[0].id;
      sel = new Set(items.filter((s) => sel.has(s.id) && shown(s)).map((s) => s.id));
    }

    // ---- 工具列 ----
    const btn = (k, title, on, cls = "") => {
      const b = h("button", `bd-btn bd-${k} ${cls}`.trim());
      b.type = "button";
      b.title = title;
      b.setAttribute("aria-label", title);
      b.innerHTML = svg(k);
      b.onclick = on;
      return b;
    };
    const mitem = (label, on, icon) => {
      const b = h("button", "bd-mitem");
      b.type = "button";
      if (icon) b.innerHTML = svg(icon);
      b.append(h("span", "", label));
      b.onclick = on;
      return b;
    };
    const tools = {};
    for (const [k, t] of [
      ["pen", "筆(畫完停住不放: 拉直成直線; 畫一圈停住: 變成方框或圓)"],
      ["hl", "螢光筆"],
      ["text", "文字(點一下開始打字, 點既有的文字可以改)"],
      ["shape", "形狀(再按一下選直線、箭頭、方框、圓; 按住 Shift 畫正的)"],
      ["eraser", "橡皮擦(碰到的整筆擦掉, 只擦目前的圖層)"],
      ["select", "選取(點一下選那一個, 或圈起來; Shift 加選; 可以移動、刪除、複製; 點圖片 / 文字可以拉右下角縮放)"],
      ["move", "移動(也可以兩指拖曳)"],
    ]) {
      tools[k] = btn(k, t, () => {
        endEdit();
        // 形狀已經選了: 再按一下打開形狀選單
        if (k === "shape" && tool === "shape") return togglePanel(shapeMenu, tools.shape);
        tool = k;
        if (k !== "select") sel.clear();
        togglePanel(null);
        draw();
      });
      bar.append(tools[k]);
    }
    tools.shape.classList.add("bd-hascaret");
    const shapeItems = SHAPES.map(([k, label]) => {
      const b = mitem(
        label,
        () => {
          shape = k;
          tool = "shape";
          sel.clear();
          remember();
          togglePanel(null);
          draw();
        },
        k,
      );
      shapeMenu.append(b);
      return [k, b];
    });
    bar.append(h("span", "bd-sep"));
    // 顏色、粗細: 下拉選單(按的時候不要讓正在打的文字失去焦點)
    const keepFocus = (el) => el.addEventListener("pointerdown", (e) => editing && e.preventDefault());
    const colorBtn = h("button", "bd-btn bd-drop-btn bd-colorbtn");
    colorBtn.type = "button";
    colorBtn.title = "顏色";
    colorBtn.setAttribute("aria-label", "顏色");
    colorBtn.append(h("i", "bd-swatch"), h("b", "bd-caret"));
    colorBtn.onclick = () => togglePanel(colorMenu, colorBtn);
    keepFocus(colorBtn);
    const sizeBtn = h("button", "bd-btn bd-drop-btn bd-sizebtn");
    sizeBtn.type = "button";
    sizeBtn.title = "粗細(文字的大小)";
    sizeBtn.setAttribute("aria-label", "粗細");
    sizeBtn.append(h("i", "bd-dot"), h("b", "bd-caret"));
    sizeBtn.onclick = () => togglePanel(sizeMenu, sizeBtn);
    keepFocus(sizeBtn);
    bar.append(colorBtn, sizeBtn);
    /** 會用到顏色、粗細的工具; 其他工具(選取除外)選顏色、粗細時換成筆 */
    const penish = () => tool === "pen" || tool === "hl" || tool === "text" || tool === "shape";
    const swatches = COLORS.map((c) => {
      const b = h("button", "bd-color");
      b.type = "button";
      b.title = COLOR_NAMES[c] || c;
      b.setAttribute("aria-label", b.title);
      b.style.setProperty("--c", c === "ink" ? "var(--bd-ink)" : c);
      keepFocus(b);
      b.onclick = () => {
        color = c;
        togglePanel(null);
        remember();
        if (editing) {
          paintEditor();
          editor.focus();
        } else if (tool === "select" && sel.size) restyleSel();
        else if (!penish()) tool = "pen";
        paintBar();
        draw();
      };
      colorMenu.append(b);
      return [c, b];
    });
    const sizes = WIDTHS.map((w) => {
      const b = h("button", "bd-mitem bd-size");
      b.type = "button";
      const dot = h("i");
      dot.style.width = dot.style.height = `${Math.min(18, w + 3)}px`;
      b.append(h("span", "bd-sizedot"), h("span", "", `${w}`));
      b.firstChild.append(dot);
      keepFocus(b);
      b.onclick = () => {
        width = w;
        togglePanel(null);
        remember();
        if (editing) {
          paintEditor();
          editor.focus();
        } else if (tool === "select" && sel.size) restyleSel(true);
        else if (!penish()) tool = "pen";
        paintBar();
        draw();
      };
      sizeMenu.append(b);
      return [w, b];
    });
    bar.append(h("span", "bd-sep"));
    const undoBtn = btn("undo", "復原(Ctrl+Z; 兩指點一下)", () => doUndo());
    const redoBtn = btn("redo", "重做(Ctrl+Shift+Z; 三指點一下)", () => doRedo());
    // 有選取東西時才出現
    const selBtns = [
      btn("dup", "複製一份(Ctrl+D)", () => duplicateSel()),
      btn("copy", "複製(Ctrl+C), 可以貼到別的白板", () => copySel()),
      btn("tolayer", "移到別的圖層", function () {
        togglePanel(toLayerMenu, this);
      }),
      btn("trash", "刪除選取的東西(Delete)", () => deleteSel(), "bd-delsel"),
    ];
    /** 打開 / 關掉一個浮動面板(同時只開一個); anchor: 下拉選單對齊這個按鈕 */
    function togglePanel(p, anchor) {
      const open = p && p.hidden;
      for (const x of panels) x.hidden = !(open && x === p);
      if (open) paintBar(); // 先把內容畫好, 才量得到寬度
      if (open && anchor) {
        const wr = wrap.getBoundingClientRect();
        const left = anchor.getBoundingClientRect().left - wr.left;
        p.style.right = "auto";
        p.style.left = `${Math.max(8, Math.min(left, wr.width - p.offsetWidth - 8))}px`;
      }
      paintBar();
    }
    // 工具列左右捲動(手機): 選單會跟按鈕對不上, 先關掉
    bar.addEventListener("scroll", () => panels.some((x) => !x.hidden && x !== pageMenu) && togglePanel(null), { passive: true });
    const layersBtn = btn("layers", "圖層", () => togglePanel(layerPanel, layersBtn));
    const moreBtn = btn("more", "更多: 匯入圖片、貼上、頁面底圖、匯出", () => togglePanel(moreMenu, moreBtn));
    bar.append(
      undoBtn,
      redoBtn,
      ...selBtns,
      h("span", "bd-sep"),
      layersBtn,
      btn("fit", "顯示全部", () => fit()),
      moreBtn,
    );

    // 「更多」選單
    const closeThen = (fn) => () => {
      togglePanel(null);
      fn();
    };
    moreMenu.append(
      mitem(
        "匯入圖片",
        closeThen(() => fileInput.click()),
        "image",
      ),
      mitem(
        "貼上",
        closeThen(() => pasteFromMenu()),
        "paste",
      ),
      h("div", "bd-msep"),
      h("div", "bd-mlabel", "頁面底圖"),
    );
    const bgRow = h("div", "bd-bgrow");
    const bgItems = BGS.map(([k, label]) => {
      const b = h("button", "bd-chip", label);
      b.type = "button";
      b.onclick = () => {
        if (k === bg) return;
        const old = bg;
        bg = k;
        record({ add: [], del: [], bb: old, ba: k });
        draw();
      };
      bgRow.append(b);
      return [k, b];
    });
    moreMenu.append(
      bgRow,
      h("div", "bd-msep"),
      mitem(
        "存成 PNG(這一頁)",
        closeThen(() => exportImage("png")),
        "export",
      ),
      mitem(
        "存成 JPG(這一頁)",
        closeThen(() => exportImage("jpg")),
        "export",
      ),
    );

    // 換頁
    const prevBtn = btn("left", "上一頁(PageUp)", () => gotoPage(pageIdx() - 1));
    const nextBtn = btn("right", "下一頁(PageDown)", () => gotoPage(pageIdx() + 1));
    const pageLabel = h("button", "bd-pagelabel");
    pageLabel.type = "button";
    pageLabel.title = "頁: 跳到別頁、刪除這一頁";
    pageLabel.onclick = () => togglePanel(pageMenu);
    pager.append(
      prevBtn,
      pageLabel,
      nextBtn,
      btn("plus", "新增一頁(加在這一頁後面)", () => addPage()),
    );

    function remember() {
      try {
        localStorage.setItem("cng6.board.tool", JSON.stringify({ color, width, shape }));
      } catch {}
    }
    function paintBar() {
      for (const [k, b] of Object.entries(tools)) b.classList.toggle("on", k === tool);
      tools.shape.innerHTML = svg(shape) + "<b class='bd-caret'></b>";
      for (const [k, b] of shapeItems) b.classList.toggle("on", k === shape);
      for (const [c, b] of swatches) b.classList.toggle("on", c === color);
      for (const [w, b] of sizes) b.classList.toggle("on", w === width);
      colorBtn.style.setProperty("--c", color === "ink" ? "var(--bd-ink)" : color);
      colorBtn.title = `顏色: ${COLOR_NAMES[color] || color}`;
      const dot = sizeBtn.firstChild;
      dot.style.width = dot.style.height = `${Math.min(18, width + 3)}px`;
      sizeBtn.title = `粗細 ${width}(文字的大小 ${textSize(width)})`;
      colorBtn.classList.toggle("on", !colorMenu.hidden);
      sizeBtn.classList.toggle("on", !sizeMenu.hidden);
      undoBtn.disabled = !undo.length;
      redoBtn.disabled = !redo.length;
      for (const b of selBtns) b.hidden = !sel.size;
      selBtns[2].classList.toggle("on", !toLayerMenu.hidden);
      layersBtn.classList.toggle("on", !layerPanel.hidden);
      moreBtn.classList.toggle("on", !moreMenu.hidden);
      for (const [k, b] of bgItems) b.classList.toggle("on", k === bg);
      canvas.style.cursor = tool === "move" ? "grab" : tool === "eraser" ? "cell" : tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
      // 頁
      const i = pageIdx();
      pageLabel.textContent = `${i + 1} / ${pages.length}`;
      prevBtn.disabled = i <= 0;
      nextBtn.disabled = i >= pages.length - 1;
      renderLayers();
      renderToLayer();
      renderPages();
    }
    function renderToLayer() {
      if (toLayerMenu.hidden) return;
      const here = new Set(selected().map((s) => s.l));
      toLayerMenu.replaceChildren(
        h("div", "bd-mlabel", "移到圖層"),
        ...[...layers].reverse().map((L) => {
          const b = mitem(L.name + (L.hidden ? "(隱藏中)" : ""), () => {
            togglePanel(null);
            moveSelTo(L.id);
          });
          b.classList.toggle("on", here.size === 1 && here.has(L.id));
          return b;
        }),
        mitem(
          "新的圖層",
          () => {
            togglePanel(null);
            moveSelTo(null);
          },
          "plus",
        ),
      );
    }
    function renderPages() {
      if (pageMenu.hidden) return;
      const count = new Map(pages.map((P) => [P.id, 0]));
      for (const s of items) count.set(s.g, (count.get(s.g) || 0) + 1);
      const del = mitem(
        "刪除這一頁",
        () => {
          togglePanel(null);
          deletePage();
        },
        "trash",
      );
      del.disabled = pages.length < 2;
      pageMenu.replaceChildren(
        ...pages.map((P, i) => {
          const b = mitem(`第 ${i + 1} 頁 · ${count.get(P.id)}`, () => {
            togglePanel(null);
            gotoPage(i);
          });
          b.classList.toggle("on", P.id === page);
          return b;
        }),
        h("div", "bd-msep"),
        del,
      );
    }

    // ---- 圖層面板與頁: 新增、顯示 / 隱藏、上下移、改名、刪除; 換頁、新增頁、刪除頁(notes-board-layers.js) ----
    function boardLayers() {
      return (boardLayers.m ??= BoardLayers({ btn, draw, endEdit, fit, fixRefs, layerOf, layerPanel, pageIdx, paintBar, record, view, views }, state()));
    }
    function addPage(...a) {
      return boardLayers().addPage(...a);
    }
    function deletePage(...a) {
      return boardLayers().deletePage(...a);
    }
    function ensureVisible(...a) {
      return boardLayers().ensureVisible(...a);
    }
    function gotoPage(...a) {
      return boardLayers().gotoPage(...a);
    }
    function newLayer(...a) {
      return boardLayers().newLayer(...a);
    }
    function renderLayers(...a) {
      return boardLayers().renderLayers(...a);
    }
    function showPage(...a) {
      return boardLayers().showPage(...a);
    }
    // ---- 選取的東西: 改樣式、換圖層、複製、剪下、貼上、複製一份(notes-board-clip.js) ----
    function boardClip() {
      return (boardClip.m ??= BoardClip(
        { bounds, deleteSel, draw, endEdit, ensureVisible, layerOf, newLayer, notify, record, replaceItem, selected, shifted, view },
        state(),
      ));
    }
    function clipGet(...a) {
      return boardClip().clipGet(...a);
    }
    function copySel(...a) {
      return boardClip().copySel(...a);
    }
    function duplicateSel(...a) {
      return boardClip().duplicateSel(...a);
    }
    function moveSelTo(...a) {
      return boardClip().moveSelTo(...a);
    }
    function pasteClip(...a) {
      return boardClip().pasteClip(...a);
    }
    function pasteFromMenu(...a) {
      return boardClip().pasteFromMenu(...a);
    }
    function pasteText(...a) {
      return boardClip().pasteText(...a);
    }
    function restyleSel(...a) {
      return boardClip().restyleSel(...a);
    }
    // ---- 圖片快取 ----
    const imgs = new Map(); // src → { img, ok, fail }
    function imgOf(src) {
      let e = imgs.get(src);
      if (!e) {
        e = { img: new Image(), ok: false, fail: false };
        e.img.onload = () => ((e.ok = true), redraw());
        e.img.onerror = () => ((e.fail = true), redraw());
        e.img.src = imgUrl(src);
        imgs.set(src, e);
      }
      return e;
    }
    function waitImages(list) {
      return Promise.all(
        list.filter(isImg).map((s) => {
          const e = imgOf(s.src);
          if (e.ok || e.fail) return null;
          return new Promise((r) => {
            const t = setTimeout(r, 8000);
            e.img.addEventListener("load", () => (clearTimeout(t), r()), { once: true });
            e.img.addEventListener("error", () => (clearTimeout(t), r()), { once: true });
          });
        }),
      );
    }

    // ---- 畫 ----
    let W = 0;
    let H = 0;
    let dpr = 1;
    let needFit = false;
    function resize() {
      const r = wrap.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      W = Math.max(1, r.width);
      H = Math.max(1, r.height);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      // 剛打開時畫布可能還沒有大小(手機換頁中): 等有大小了再「顯示全部」
      if (needFit && W > 20 && H > 20) {
        needFit = false;
        fit();
        return;
      }
      draw();
    }
    const cssVar = (k, d) => getComputedStyle(host).getPropertyValue(k).trim() || d;
    const ink = () => cssVar("--bd-ink", "#1d1d1f");

    /** 一筆: 經過中點的二次曲線, 筆的粗細跟著壓力 */
    function paintStroke(g, s, inkColor) {
      const p = s.p;
      const n = p.length / 3;
      if (!n) return;
      const col = s.c === "ink" ? inkColor : s.c;
      g.strokeStyle = col;
      g.fillStyle = col;
      g.lineCap = "round";
      g.lineJoin = "round";
      if (s.t === "hl") {
        g.globalAlpha = 0.35;
        g.lineWidth = s.w * 4;
        g.beginPath();
        g.moveTo(p[0], p[1]);
        for (let i = 1; i < n; i++) g.lineTo(p[i * 3], p[i * 3 + 1]);
        if (n === 1) g.lineTo(p[0] + 0.01, p[1]);
        g.stroke();
        g.globalAlpha = 1;
        return;
      }
      const wAt = (i) => s.w * (0.35 + (p[i * 3 + 2] / 100) * 1.1);
      if (n === 1) {
        g.beginPath();
        g.arc(p[0], p[1], wAt(0) / 2, 0, Math.PI * 2);
        g.fill();
        return;
      }
      let px = p[0];
      let py = p[1];
      for (let i = 1; i < n; i++) {
        const x = p[i * 3];
        const y = p[i * 3 + 1];
        const mx = i < n - 1 ? (x + p[i * 3 + 3]) / 2 : x;
        const my = i < n - 1 ? (y + p[i * 3 + 4]) / 2 : y;
        g.lineWidth = wAt(i);
        g.beginPath();
        g.moveTo(px, py);
        g.quadraticCurveTo(x, y, mx, my);
        g.stroke();
        px = mx;
        py = my;
      }
    }
    function paintImage(g, s, placeholder) {
      const e = imgOf(s.src);
      if (e.ok) {
        g.drawImage(e.img, s.x, s.y, s.w, s.h);
        return;
      }
      if (!placeholder) return;
      g.save();
      g.fillStyle = "rgba(128,128,128,.12)";
      g.fillRect(s.x, s.y, s.w, s.h);
      g.strokeStyle = "rgba(128,128,128,.6)";
      g.lineWidth = 1 / view.s;
      g.setLineDash([6 / view.s, 4 / view.s]);
      g.strokeRect(s.x, s.y, s.w, s.h);
      g.setLineDash([]);
      g.fillStyle = "rgba(128,128,128,.9)";
      g.font = `${13 / view.s}px sans-serif`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(e.fail ? "找不到圖片(可能還在同步)" : "圖片載入中…", s.x + s.w / 2, s.y + s.h / 2);
      g.restore();
    }
    function paintText(g, s, inkColor) {
      if (editing && editing.item.id === s.id) return; // 正在改: 由輸入框顯示
      g.fillStyle = s.c === "ink" ? inkColor : s.c;
      g.font = `${s.s}px ${FONT}`;
      g.textBaseline = "top";
      g.textAlign = "left";
      const lines = s.text.split("\n");
      // 行高多出來的分一半在上面(和輸入框一樣)
      const pad = (s.s * (LINE - 1)) / 2;
      lines.forEach((t, i) => g.fillText(t, s.x, s.y + pad + i * s.s * LINE));
    }
    function paintShape(g, s, inkColor) {
      const col = s.c === "ink" ? inkColor : s.c;
      g.strokeStyle = col;
      g.lineWidth = s.w;
      g.lineCap = "round";
      g.lineJoin = "round";
      const [x1, y1, x2, y2] = s.a;
      g.beginPath();
      if (s.k === "rect") g.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      else if (s.k === "ellipse") g.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2 || 0.01, Math.abs(y2 - y1) / 2 || 0.01, 0, 0, Math.PI * 2);
      else {
        g.moveTo(x1, y1);
        g.lineTo(x2, y2);
        if (s.k === "arrow") {
          const len = Math.hypot(x2 - x1, y2 - y1);
          const head = Math.min(len * 0.45, Math.max(10, s.w * 3.5));
          const ang = Math.atan2(y2 - y1, x2 - x1);
          for (const d of [-0.45, 0.45]) {
            g.moveTo(x2, y2);
            g.lineTo(x2 - head * Math.cos(ang + d), y2 - head * Math.sin(ang + d));
          }
        }
      }
      g.stroke();
    }
    function paintItem(g, s, inkColor, placeholder) {
      if (isImg(s)) paintImage(g, s, placeholder);
      else if (isTxt(s)) paintText(g, s, inkColor);
      else if (isShape(s)) paintShape(g, s, inkColor);
      else paintStroke(g, s, inkColor);
    }
    /** 依圖層由下往上畫這一頁顯示中的東西 */
    function paintAll(g, inkColor, placeholder) {
      const by = new Map(layers.map((L) => [L.id, []]));
      for (const s of items) if (s.g === page && known(s)) by.get(s.l)?.push(s);
      for (const L of layers) {
        if (L.hidden) continue;
        for (const s of by.get(L.id)) paintItem(g, s, inkColor, placeholder);
        if (live && live.l === L.id) paintItem(g, live, inkColor, placeholder);
      }
    }
    /**
     * 底圖, 用裝置像素畫(不受 transform 影響, 線條才會清楚)
     * k: 世界 → 像素的倍數; (ox, oy): 世界原點在哪個像素; px: 1 個 CSS 像素是幾個裝置像素
     */
    const BG_GAP = { lines: 32, dots: 28, grid: 28 };
    function paintBg(g, k, ox, oy, w, hh, px, dot, rule) {
      if (bg === "none") return;
      const gap = BG_GAP[bg] * k;
      if (gap < 7 * px) return; // 縮太小就不畫(太密)
      const sx = ((ox % gap) + gap) % gap;
      const sy = ((oy % gap) + gap) % gap;
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      if (bg === "dots") {
        g.fillStyle = dot;
        const r = Math.max(0.8, Math.min(1.4, gap / (28 * px))) * px;
        for (let x = sx; x < w; x += gap) for (let y = sy; y < hh; y += gap) g.fillRect(x - r / 2, y - r / 2, r, r);
      } else {
        g.fillStyle = rule;
        const lw = Math.max(1, Math.round(px));
        for (let y = sy; y < hh; y += gap) g.fillRect(0, Math.round(y), w, lw);
        if (bg === "grid") for (let x = sx; x < w; x += gap) g.fillRect(Math.round(x), 0, lw, hh);
      }
      g.restore();
    }
    const HANDLE = 12;
    function draw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // 底圖(跟著移動、縮放)
      paintBg(
        ctx,
        view.s * dpr,
        view.x * dpr,
        view.y * dpr,
        canvas.width,
        canvas.height,
        dpr,
        cssVar("--bd-dot", "rgba(0,0,0,.13)"),
        cssVar("--bd-rule", "rgba(0,0,0,.09)"),
      );
      ctx.setTransform(view.s * dpr, 0, 0, view.s * dpr, view.x * dpr, view.y * dpr);
      paintAll(ctx, ink(), true);
      const k = 1 / view.s;
      const accent = cssVar("--nt-accent", "#d99a00");
      // 正在圈的範圍
      if (lasso && lasso.p.length >= 4) {
        ctx.strokeStyle = accent;
        ctx.fillStyle = "rgba(217,154,0,.08)";
        ctx.lineWidth = 1.5 * k;
        ctx.setLineDash([6 * k, 4 * k]);
        ctx.beginPath();
        ctx.moveTo(lasso.p[0], lasso.p[1]);
        for (let i = 2; i < lasso.p.length; i += 2) ctx.lineTo(lasso.p[i], lasso.p[i + 1]);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // 選取的東西: 每一個各自的虛線框(多選時不會變成一個大框)
      if (!selItem()) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5 * k;
        ctx.setLineDash([6 * k, 4 * k]);
        for (const box of selBoxes()) ctx.strokeRect(box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
        ctx.setLineDash([]);
      }
      // 選取的圖片 / 文字: 外框 + 右下角的把手
      const it = selItem();
      if (it && !(editing && editing.item.id === it.id)) {
        const b = boxOf(it);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2 * k;
        ctx.strokeRect(b.x, b.y, b.w, b.h);
        ctx.fillStyle = cssVar("--nt-bg", "#fff");
        ctx.fillRect(b.x + b.w - (HANDLE / 2) * k, b.y + b.h - (HANDLE / 2) * k, HANDLE * k, HANDLE * k);
        ctx.strokeRect(b.x + b.w - (HANDLE / 2) * k, b.y + b.h - (HANDLE / 2) * k, HANDLE * k, HANDLE * k);
      }
      placeEditor();
    }
    let raf = 0;
    const redraw = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), draw()));
    };

    // ---- 範圍、顯示全部 ----
    /** 每一個選取的東西的範圍(多留一點邊) */
    function selBoxes() {
      const m = 6 / view.s;
      const out = [];
      for (const s of selected()) {
        const b = bounds([s]);
        if (b) out.push({ x0: b.x0 - m, y0: b.y0 - m, x1: b.x1 + m, y1: b.y1 + m });
      }
      return out;
    }
    /** 在某一個選取的東西的框裡(可以拖曳整批) */
    const inSelBox = (x, y) => selBoxes().some((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
    function bounds(list) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const s of list) {
        if (isBox(s)) {
          const b = boxOf(s);
          x0 = Math.min(x0, b.x);
          y0 = Math.min(y0, b.y);
          x1 = Math.max(x1, b.x + b.w);
          y1 = Math.max(y1, b.y + b.h);
          continue;
        }
        if (!known(s)) continue;
        const pad = halfW(s) + 2;
        const p = ptsOf(s);
        for (let i = 0; i < p.length; i += 2) {
          x0 = Math.min(x0, p[i] - pad);
          y0 = Math.min(y0, p[i + 1] - pad);
          x1 = Math.max(x1, p[i] + pad);
          y1 = Math.max(y1, p[i + 1] + pad);
        }
      }
      return x0 === Infinity ? null : { x0, y0, x1, y1 };
    }
    function fit() {
      const b = bounds(visible());
      if (!b) {
        view.x = 0;
        view.y = 0;
        view.s = 1;
      } else {
        const m = 24;
        view.s = Math.min(2, Math.max(0.1, Math.min((W - m * 2) / (b.x1 - b.x0 || 1), (H - m * 2) / (b.y1 - b.y0 || 1))));
        view.x = (W - (b.x0 + b.x1) * view.s) / 2;
        view.y = (H - (b.y0 + b.y1) * view.s) / 2;
      }
      draw();
    }
    function zoomAt(sx, sy, factor) {
      const s = Math.min(8, Math.max(0.1, view.s * factor));
      view.x = sx - ((sx - view.x) * s) / view.s;
      view.y = sy - ((sy - view.y) * s) / view.s;
      view.s = s;
      redraw();
    }

    // ---- 修改、復原 ----
    // 動作: { add, del, lb?, la? }; add 和 del 同一個 id = 改了(原地換掉, 前後順序不變)
    function changed() {
      lastText = serialize({ bg, layers, pages, items });
      paintBar();
      onChange && onChange(lastText);
    }
    function apply(act, reverse) {
      const add = new Map((reverse ? act.del : act.add).map((s) => [s.id, s]));
      const del = new Set((reverse ? act.add : act.del).map((s) => s.id));
      const lay = reverse ? act.lb : act.la;
      if (lay) layers = clone(lay);
      const pg = reverse ? act.pb : act.pa;
      const before = pages;
      if (pg) pages = clone(pg);
      const b = reverse ? act.bb : act.ba;
      if (b) bg = b;
      const next = [];
      for (const s of items) {
        if (add.has(s.id)) {
          next.push(add.get(s.id));
          add.delete(s.id);
        } else if (!del.has(s.id)) next.push(s);
      }
      for (const s of add.values()) next.push(s);
      const ids = new Set(layers.map((L) => L.id));
      const pids = new Set(pages.map((P) => P.id));
      items = next.filter((s) => ids.has(s.l) && pids.has(s.g));
      // 換頁: 加回來的頁、被刪掉的頁的旁邊、或復原的東西所在的頁
      const old = page;
      const back = (reverse ? act.del : act.add).filter((x) => pids.has(x.g));
      const added = pages.find((P) => !before.some((Q) => Q.id === P.id));
      if (added) page = added.id;
      else if (!pids.has(page)) page = pages[Math.min(pages.length - 1, Math.max(0, before.findIndex((P) => P.id === old) - 1))].id;
      else if (back.length && !back.some((x) => x.g === page)) page = back[0].g;
      if (page !== old) views.set(old, { ...view });
      fixRefs();
    }
    function record(act) {
      undo.push(act);
      if (undo.length > 200) undo.shift();
      redo.length = 0;
      changed();
    }
    function doUndo() {
      endEdit();
      const a = undo.pop();
      if (!a) return;
      const old = page;
      apply(a, true);
      redo.push(a);
      page !== old ? showPage() : draw();
      changed();
    }
    function doRedo() {
      endEdit();
      const a = redo.pop();
      if (!a) return;
      const old = page;
      apply(a, false);
      undo.push(a);
      page !== old ? showPage() : draw();
      changed();
    }
    function deleteSel() {
      const gone = selected();
      if (!gone.length) return;
      items = items.filter((s) => !sel.has(s.id));
      sel.clear();
      record({ add: [], del: gone });
      draw();
    }

    // ---- 文字: 開始打字、編輯框的位置、結束時存成文字(notes-board-text.js) ----
    function boardText() {
      return (boardText.m ??= BoardText({ draw, editor, ensureVisible, hitBox, host, ink, paintBar, record, replaceItem, view }, state()));
    }
    function endEdit(...a) {
      return boardText().endEdit(...a);
    }
    function openText(...a) {
      return boardText().openText(...a);
    }
    function paintEditor(...a) {
      return boardText().paintEditor(...a);
    }
    function placeEditor(...a) {
      return boardText().placeEditor(...a);
    }
    function startEdit(...a) {
      return boardText().startEdit(...a);
    }
    editor.addEventListener("input", () => placeEditor());
    editor.addEventListener("blur", () => endEdit());
    editor.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        endEdit();
      }
    });

    // ---- 匯入圖片(按鈕、貼上、拖進來), 存到附件資料夾(notes-board-images.js) ----
    function boardImages() {
      return (boardImages.m ??= BoardImages({ draw, ensureVisible, imgs, notify, record, upload, view }, state()));
    }
    function importFiles(...a) {
      return boardImages().importFiles(...a);
    }
    fileInput.onchange = () => {
      importFiles(fileInput.files);
      fileInput.value = "";
    };
    // 貼上: 圖片 → 匯入; 我們複製的東西 → 貼上; 別的文字 → 變成文字
    let pasteSeen = false;
    host.addEventListener("paste", (e) => {
      if (e.target.closest && e.target.closest("input, textarea")) return;
      pasteSeen = true;
      const files = [...(e.clipboardData ? e.clipboardData.files : [])];
      e.preventDefault();
      if (files.some((f) => IMG_TYPES.includes(f.type))) return importFiles(files);
      const t = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
      const c = clipGet();
      if (c && (!t || t === c.sig || c.noSys)) pasteClip();
      else if (t.trim()) pasteText(t);
    });
    wrap.addEventListener("dragover", (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault();
    });
    wrap.addEventListener("drop", (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      importFiles(e.dataTransfer.files);
    });

    // ---- 輸入 ----
    const pts = new Map(); // 螢幕上的手指(移動、縮放用)
    let live = null; // 正在畫的筆
    let liveId = null;
    let erased = null; // 這次擦掉的
    let pan = null; // { id, x, y, vx, vy }
    let pinch = null;
    let drag = null; // 拖曳選取的東西: { id, mode: move|size, origs, x, y, moved }
    let textTap = null; // 文字工具按下去: { id, x, y }, 放開時開始打字
    let tap = null; // 手指點一下(兩指復原、三指重做): { t, max, moved, start }
    const toWorld = (e) => {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left - view.x) / view.s, (e.clientY - r.top - view.y) / view.s];
    };
    const local = (e) => {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    function eraseAt(e) {
      const [x, y] = toWorld(e);
      const rr = 10 / view.s;
      const hit = items.filter((s) => {
        if (isImg(s) || s.l !== active || !shown(s)) return false;
        if (isTxt(s)) {
          const b = boxOf(s);
          return x >= b.x - rr && x <= b.x + b.w + rr && y >= b.y - rr && y <= b.y + b.h + rr;
        }
        const pad = rr + halfW(s);
        const p = ptsOf(s);
        if (p.length === 2) return Math.hypot(p[0] - x, p[1] - y) < pad;
        for (let i = 2; i < p.length; i += 2) if (segDist(x, y, p[i - 2], p[i - 1], p[i], p[i + 1]) < pad) return true;
        return false;
      });
      if (!hit.length) return;
      const ids = new Set(hit.map((s) => s.id));
      items = items.filter((s) => !ids.has(s.id));
      erased.push(...hit);
      redraw();
    }
    /** 最上面的圖片 / 文字(只看顯示中的圖層); only: 只找這一種 */
    function hitBox(x, y, only = isBox) {
      for (let li = layers.length - 1; li >= 0; li--) {
        const L = layers[li];
        if (L.hidden) continue;
        for (let i = items.length - 1; i >= 0; i--) {
          const s = items[i];
          if (s.l !== L.id || s.g !== page || !only(s) || !known(s)) continue;
          const b = boxOf(s);
          if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return s;
        }
      }
      return null;
    }
    /**
     * 點到的東西(最上面的): 圖片、文字看範圍; 筆畫、形狀要點在線上(方框、圓的裡面不算, 才點得到裡面的字)
     * touch: 手指、觸控筆, 範圍大一點
     */
    function hitAny(x, y, touch) {
      const tol = (touch ? 12 : 6) / view.s;
      for (let li = layers.length - 1; li >= 0; li--) {
        const L = layers[li];
        if (L.hidden) continue;
        for (let i = items.length - 1; i >= 0; i--) {
          const s = items[i];
          if (s.l !== L.id || !shown(s)) continue;
          if (isBox(s)) {
            const b = boxOf(s);
            if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return s;
            continue;
          }
          const pad = halfW(s) + tol;
          const p = ptsOf(s);
          if (p.length === 2) {
            if (Math.hypot(p[0] - x, p[1] - y) < pad) return s;
            continue;
          }
          for (let k = 2; k < p.length; k += 2) if (segDist(x, y, p[k - 2], p[k - 1], p[k], p[k + 1]) < pad) return s;
        }
      }
      return null;
    }
    function onHandle(s, x, y, touch) {
      const r = (touch ? 22 : 12) / view.s;
      const b = boxOf(s);
      return Math.abs(x - (b.x + b.w)) < r && Math.abs(y - (b.y + b.h)) < r;
    }
    function replaceItem(n) {
      const i = items.findIndex((s) => s.id === n.id);
      if (i >= 0) items[i] = n;
    }
    function endDrag() {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (!d.moved) return;
      const now = d.origs.map((o) => items.find((s) => s.id === o.id)).filter(Boolean);
      if (now.length) record({ add: now, del: d.origs });
    }
    /** 移動一個東西(回傳新的) */
    function shifted(o, dx, dy) {
      if (isBox(o)) return { ...o, x: round(o.x + dx), y: round(o.y + dy) };
      if (isShape(o)) return { ...o, a: o.a.map((v, i) => round(v + (i % 2 ? dy : dx))) };
      return { ...o, p: o.p.map((v, i) => (i % 3 === 0 ? round(v + dx) : i % 3 === 1 ? round(v + dy) : v)) };
    }
    /** 圈完: 筆畫有一半以上的點在圈裡、圖片中心在圈裡就選起來(只看顯示中的圖層) */
    function endLasso() {
      const poly = lasso.p;
      const add = lasso.add;
      lasso = null;
      const n = poly.length;
      if (n >= 6) {
        const inside = (x, y) => {
          let c = false;
          for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
            const xi = poly[i];
            const yi = poly[i + 1];
            const xj = poly[j];
            const yj = poly[j + 1];
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
          }
          return c;
        };
        const hit = visible().filter((s) => {
          if (isBox(s)) {
            const b = boxOf(s);
            return inside(b.x + b.w / 2, b.y + b.h / 2);
          }
          const p = ptsOf(s);
          let k = 0;
          for (let i = 0; i < p.length; i += 2) if (inside(p[i], p[i + 1])) k++;
          return k > 0 && k * 2 >= p.length / 2;
        });
        if (add) for (const s of hit) sel.add(s.id);
        else sel = new Set(hit.map((s) => s.id));
      }
      paintBar();
      draw();
    }
    function endStroke(cancel) {
      stopSnap();
      if (live && !cancel) {
        if (isShape(live)) {
          const [x1, y1, x2, y2] = live.a;
          if (Math.hypot(x2 - x1, y2 - y1) * view.s < 4)
            cancel = true; // 只點一下
          else live.a = live.a.map(round);
        } else if (!live.p.length) cancel = true;
        else live.p = live.p.map(round);
        delete live.snap;
        if (!cancel) {
          items.push(live);
          record({ add: [live], del: [] });
        }
      }
      live = null;
      liveId = null;
      redraw();
    }
    /** 形狀的終點; Shift: 直線轉 45 度、方框 / 圓變成正的 */
    function shapeEnd(x1, y1, x, y, square) {
      if (!square) return [x, y];
      const dx = x - x1;
      const dy = y - y1;
      if (live.k === "line" || live.k === "arrow") {
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(dx, dy);
        return [x1 + len * Math.cos(ang), y1 + len * Math.sin(ang)];
      }
      const m = Math.max(Math.abs(dx), Math.abs(dy));
      return [x1 + Math.sign(dx || 1) * m, y1 + Math.sign(dy || 1) * m];
    }

    // ---- 畫完停住: 拉直成直線, 畫一圈停住變成方框或圓(notes-board-snap.js) ----
    function boardSnap() {
      return (boardSnap.m ??= BoardSnap({ local, redraw, view }, state()));
    }
    function armSnap(...a) {
      return boardSnap().armSnap(...a);
    }
    function stopSnap(...a) {
      return boardSnap().stopSnap(...a);
    }
    function startPinch() {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, s: view.s, x: view.x, y: view.y };
    }
    function startPan(e) {
      const [x, y] = local(e);
      pan = { id: e.pointerId, x, y, vx: view.x, vy: view.y };
      canvas.style.cursor = "grabbing";
    }

    canvas.addEventListener("pointerdown", (e) => {
      const wasEditing = !!editing;
      host.focus({ preventScroll: true }); // 正在打字: 會先存起來
      endEdit();
      const menus = panels.filter((x) => x !== layerPanel);
      if (menus.some((x) => !x.hidden)) {
        for (const x of menus) x.hidden = true;
        paintBar();
      }
      canvas.setPointerCapture(e.pointerId);
      if (e.pointerType === "pen") penSeen = true;
      if (e.pointerType === "touch") {
        pts.set(e.pointerId, local(e));
        // 兩指 / 三指點一下: 復原 / 重做
        if (pts.size === 1) tap = { t: performance.now(), max: 1, moved: false, start: new Map() };
        if (tap) {
          tap.start.set(e.pointerId, local(e));
          tap.max = Math.max(tap.max, pts.size);
        }
        if (pts.size === 2) {
          // 第二隻手指: 剛開始畫的那筆取消, 改成移動、縮放
          if (live && live.p.length < 24) endStroke(true);
          else endStroke(false);
          endDrag();
          lasso = null;
          pan = null;
          textTap = null;
          startPinch();
          return;
        }
        if (pts.size > 2) return;
      }
      const fingerPans = e.pointerType === "touch" && penSeen && tool !== "select" && tool !== "text";
      const eraser = tool === "eraser" || (e.pointerType === "pen" && e.buttons & 32);
      const panning = tool === "move" || fingerPans || e.button === 1 || e.button === 2;
      if (panning) return startPan(e);
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (tool === "text") {
        // 不要讓滑鼠事件把焦點搶走; 放開時才開始打(手機要在放開時才能叫出鍵盤)
        e.preventDefault();
        if (wasEditing) return; // 這一下只是結束打字
        const [x, y] = toWorld(e);
        textTap = { id: e.pointerId, x, y };
        return;
      }
      if (tool === "select") {
        const [x, y] = toWorld(e);
        const one = selItem();
        // 拉圖片右下角: 縮放
        if (one && onHandle(one, x, y, e.pointerType !== "mouse")) {
          drag = { id: e.pointerId, mode: "size", origs: [one], x, y, moved: false };
          return;
        }
        const it = hitAny(x, y, e.pointerType !== "mouse");
        // Shift + 點: 加選 / 取消選這一個; Shift + 空白: 圈起來加選
        if (e.shiftKey) {
          if (it) {
            if (sel.has(it.id)) sel.delete(it.id);
            else sel.add(it.id);
          } else lasso = { id: e.pointerId, p: [x, y], add: true };
          paintBar();
          draw();
          return;
        }
        // 點到選取的東西, 或選取框裡的空白: 整批移動
        if ((it && sel.has(it.id)) || (!it && inSelBox(x, y))) {
          drag = { id: e.pointerId, mode: "move", origs: selected(), x, y, moved: false };
          return;
        }
        // 點到東西(線條、形狀、圖片、文字): 只選這一個
        if (it) {
          sel = new Set([it.id]);
          active = it.l;
          drag = { id: e.pointerId, mode: "move", origs: [it], x, y, moved: false };
          paintBar();
          draw();
          return;
        }
        // 空白: 開始圈
        sel.clear();
        lasso = { id: e.pointerId, p: [x, y] };
        paintBar();
        draw();
        return;
      }
      ensureVisible();
      if (eraser) {
        erased = [];
        liveId = e.pointerId;
        eraseAt(e);
        return;
      }
      const [x, y] = toWorld(e);
      liveId = e.pointerId;
      if (tool === "shape") live = { id: newId(), t: "shape", k: shape, l: active, g: page, c: color, w: width, a: [x, y, x, y] };
      else {
        live = {
          id: newId(),
          t: tool === "hl" ? "hl" : "pen",
          l: active,
          g: page,
          c: color,
          w: width,
          p: [x, y, Math.round((e.pointerType === "pen" ? e.pressure || 0.5 : 0.5) * 100)],
        };
        armSnap(e);
      }
      redraw();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" && pts.has(e.pointerId)) {
        pts.set(e.pointerId, local(e));
        const st = tap && tap.start.get(e.pointerId);
        if (st && Math.hypot(local(e)[0] - st[0], local(e)[1] - st[1]) > 12) tap.moved = true;
      }
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
        const cx = (a[0] + b[0]) / 2;
        const cy = (a[1] + b[1]) / 2;
        const s = Math.min(8, Math.max(0.1, (pinch.s * d) / pinch.d));
        view.s = s;
        view.x = cx - ((pinch.cx - pinch.x) * s) / pinch.s;
        view.y = cy - ((pinch.cy - pinch.y) * s) / pinch.s;
        redraw();
        return;
      }
      if (pan && pan.id === e.pointerId) {
        const [x, y] = local(e);
        view.x = pan.vx + x - pan.x;
        view.y = pan.vy + y - pan.y;
        redraw();
        return;
      }
      if (drag && drag.id === e.pointerId) {
        const [x, y] = toWorld(e);
        const dx = x - drag.x;
        const dy = y - drag.y;
        if (drag.mode === "move") for (const o of drag.origs) replaceItem(shifted(o, dx, dy));
        else {
          const o = drag.origs[0];
          const ow = boxOf(o).w;
          const w = Math.max(16, ow + dx);
          if (isTxt(o)) replaceItem({ ...o, s: round(Math.min(400, Math.max(6, (o.s * w) / ow))) });
          else replaceItem({ ...o, w: round(w), h: round((w * o.h) / o.w) });
        }
        drag.moved = true;
        redraw();
        return;
      }
      if (lasso && lasso.id === e.pointerId) {
        const [x, y] = toWorld(e);
        const n = lasso.p.length;
        if (Math.hypot(x - lasso.p[n - 2], y - lasso.p[n - 1]) * view.s >= 3) lasso.p.push(x, y);
        redraw();
        return;
      }
      if (tool === "select" && e.pointerType === "mouse" && !e.buttons) {
        const it = selItem();
        const [x, y] = toWorld(e);
        canvas.style.cursor = it && onHandle(it, x, y, false) ? "nwse-resize" : hitAny(x, y, false) || inSelBox(x, y) ? "move" : "crosshair";
      }
      if (e.pointerId !== liveId) return;
      if (erased) return eraseAt(e);
      if (!live) return;
      if (isShape(live)) {
        if (live.snap) return; // 自動變成的方框 / 圓: 不再跟著動
        const [x, y] = toWorld(e);
        const [x2, y2] = shapeEnd(live.a[0], live.a[1], x, y, e.shiftKey);
        live.a[2] = x2;
        live.a[3] = y2;
        redraw();
        return;
      }
      if (live.snap === "line") {
        // 拉直之後: 終點跟著手
        const [x, y] = toWorld(e);
        live.p[3] = x;
        live.p[4] = y;
        redraw();
        return;
      }
      armSnap(e);
      // 一次事件裡可能有好幾個點(畫得快時比較平滑)
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of evs.length ? evs : [e]) {
        const [x, y] = toWorld(ev);
        const n = live.p.length;
        if (Math.hypot(x - live.p[n - 3], y - live.p[n - 2]) * view.s < 1.2) continue;
        live.p.push(x, y, Math.round((ev.pointerType === "pen" ? ev.pressure || 0.5 : 0.5) * 100));
      }
      redraw();
    });
    const up = (e) => {
      if (e.pointerType === "touch") {
        pts.delete(e.pointerId);
        if (pinch && pts.size < 2) pinch = null;
        if (tap && !pts.size) {
          const t = tap;
          tap = null;
          if (e.type === "pointerup" && !t.moved && t.max >= 2 && performance.now() - t.t < 400) {
            if (t.max === 2) doUndo();
            else doRedo();
            notify(t.max === 2 ? "復原" : "重做");
          }
        }
      }
      if (pan && pan.id === e.pointerId) {
        pan = null;
        paintBar();
      }
      if (textTap && textTap.id === e.pointerId) {
        const t = textTap;
        textTap = null;
        if (e.type === "pointerup") openText(t.x, t.y);
        return;
      }
      if (drag && drag.id === e.pointerId) return endDrag();
      if (lasso && lasso.id === e.pointerId) return endLasso();
      if (e.pointerId !== liveId) return;
      if (erased) {
        if (erased.length) record({ add: [], del: erased });
        erased = null;
        liveId = null;
        return;
      }
      endStroke(e.type === "pointercancel" && live && live.p.length < 24);
    };
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    // 選取工具連點兩下文字: 改字
    canvas.addEventListener("dblclick", (e) => {
      if (tool !== "select") return;
      const [x, y] = toWorld(e);
      const t = hitBox(x, y, isTxt);
      if (t) startEdit(t);
    });
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const [x, y] = local(e);
        if (e.ctrlKey || e.metaKey) zoomAt(x, y, Math.exp(-e.deltaY * 0.01));
        else {
          view.x -= e.deltaX;
          view.y -= e.deltaY;
          redraw();
        }
      },
      { passive: false },
    );
    host.addEventListener("keydown", (e) => {
      if (e.target.closest && e.target.closest("input, textarea")) return;
      if ((e.key === "Delete" || e.key === "Backspace") && sel.size) {
        e.preventDefault();
        deleteSel();
        return;
      }
      if (e.key === "Escape") {
        sel.clear();
        for (const x of panels) x.hidden = true;
        paintBar();
        draw();
        return;
      }
      if (e.key === "PageUp" || e.key === "PageDown") {
        e.preventDefault();
        gotoPage(pageIdx() + (e.key === "PageUp" ? -1 : 1));
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      const act = {
        z: () => (e.shiftKey ? doRedo() : doUndo()),
        y: () => doRedo(),
        c: () => sel.size && copySel(),
        x: () => sel.size && copySel(true),
        d: () => sel.size && duplicateSel(),
        // 全選(這一頁顯示中的)
        a: () => {
          tool = "select";
          sel = new Set(visible().map((s) => s.id));
          paintBar();
          draw();
        },
      }[k];
      if (act) {
        e.preventDefault();
        act();
      } else if (k === "v") {
        // 通常會有 paste 事件; 沒有的話(有些瀏覽器)貼上複製的東西
        pasteSeen = false;
        setTimeout(() => !pasteSeen && clipGet() && pasteClip(), 0);
      }
    });

    // ---- 匯出 PNG / JPG(白底, 目前這一頁, 只有顯示中的圖層)(notes-board-export.js) ----
    function boardExport() {
      return (boardExport.m ??= BoardExport({ bounds, endEdit, name, notify, pageIdx, paintAll, paintBg, visible, waitImages }, state()));
    }
    function exportImage(...a) {
      return boardExport().exportImage(...a);
    }

    const ro = new ResizeObserver(() => resize());
    ro.observe(wrap);
    // 深色 / 淺色模式切換: 「黑」跟著換
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => draw();
    mq.addEventListener?.("change", onScheme);
    paintBar();

    return {
      /** 載入內容(第一次會顯示全部); 和目前一樣就不動 */
      load(text, { reset = false } = {}) {
        if (text === lastText && !reset) return;
        const first = lastText === null || reset;
        const old = page;
        ({ bg, layers, pages, items } = parse(text));
        lastText = text;
        // 之前找不到的圖片再試一次(可能剛同步過來)
        for (const [k, e] of imgs) if (e.fail) imgs.delete(k);
        if (reset) {
          editing = null;
          editor.hidden = true;
          undo.length = 0;
          redo.length = 0;
          sel.clear();
          active = layers[layers.length - 1].id;
          page = pages[0].id;
          views.clear();
          for (const x of panels) x.hidden = true;
        }
        fixRefs();
        paintBar();
        if (first) {
          needFit = true;
          resize();
        } else if (page !== old) showPage();
        else draw();
      },
      destroy() {
        ro.disconnect();
        mq.removeEventListener?.("change", onScheme);
        cancelAnimationFrame(raf);
        host.replaceChildren();
      },
    };
  }

  const EMPTY = serialize({ layers: [{ ...FIRST_LAYER }], pages: [{ id: FIRST_PAGE }], items: [] });
  return { create, merge, parse, serialize, EMPTY };
})();
