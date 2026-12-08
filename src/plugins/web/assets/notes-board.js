// cng6 筆記的白板(手繪筆記, .board 檔)
//
// - 無限畫布: 筆、螢光筆、橡皮擦(碰到的整筆擦掉)、移動; 復原 / 重做; 存成 PNG
// - 手指、觸控筆、滑鼠都能畫; 用過觸控筆之後, 手指只用來移動與縮放(手掌碰到不會畫)
// - 兩指拖曳移動、捏合縮放; 滑鼠滾輪移動, Ctrl + 滾輪縮放
// - 內容: {"v":1,"strokes":[...]}, 一行一筆; 每筆有 id, 兩邊同時改時以筆畫為單位合併(merge)
"use strict";

const NotesBoard = (() => {
  /** "ink" = 跟著文字顏色(深色模式是白的) */
  const COLORS = ["ink", "#e53935", "#1e88e5", "#43a047", "#fb8c00", "#8e24aa"];
  const WIDTHS = [2, 4, 8];
  const ICON = {
    pen: `<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>`,
    hl: `<path d="M9 15l-4 4h5l2-2"/><path d="M8 14l7-9 4 4-9 7z"/>`,
    eraser: `<path d="M8 20h12"/><path d="M5 15l9-9 5 5-8 8H8z"/>`,
    move: `<path d="M12 3v18M3 12h18"/><path d="M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>`,
    undo: `<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>`,
    redo: `<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>`,
    fit: `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`,
    png: `<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>`,
  };
  const svg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>`;

  function parse(text) {
    try {
      const d = JSON.parse(text);
      if (d && Array.isArray(d.strokes)) return { v: 1, strokes: d.strokes.filter((s) => s && s.id && Array.isArray(s.p)) };
    } catch {}
    return { v: 1, strokes: [] };
  }
  function serialize(strokes) {
    if (!strokes.length) return '{"v":1,"strokes":[]}\n';
    return `{"v":1,"strokes":[\n${strokes.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`;
  }
  /** 三方合併(以筆畫為單位): 兩邊新加的都留下, 任一邊擦掉的就擦掉 */
  function merge(base, mine, theirs) {
    const B = new Set(parse(base).strokes.map((s) => s.id));
    const M = parse(mine).strokes;
    const T = parse(theirs).strokes;
    const mIds = new Set(M.map((s) => s.id));
    const tIds = new Set(T.map((s) => s.id));
    const out = T.filter((s) => !(B.has(s.id) && !mIds.has(s.id)));
    for (const s of M) if (!B.has(s.id) && !tIds.has(s.id)) out.push(s);
    return serialize(out);
  }
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const round = (v) => Math.round(v * 10) / 10;

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  /**
   * 在 host 裡建立白板
   * onChange(text): 內容改了(畫完一筆、擦掉、復原)
   */
  function create(host, { onChange, name = () => "白板" } = {}) {
    host.replaceChildren();
    const bar = h("div", "bd-bar");
    const wrap = h("div", "bd-wrap");
    const canvas = h("canvas", "bd-canvas");
    wrap.append(canvas);
    host.append(bar, wrap);
    host.tabIndex = -1;
    const ctx = canvas.getContext("2d");

    let strokes = [];
    let lastText = null;
    const view = { x: 0, y: 0, s: 1 }; // 螢幕 = 世界 × s + (x, y)
    const undo = [];
    const redo = [];
    let tool = "pen";
    let color = COLORS[0];
    let width = WIDTHS[1];
    try {
      const saved = JSON.parse(localStorage.getItem("cng6.board.tool") || "{}");
      if (COLORS.includes(saved.color)) color = saved.color;
      if (WIDTHS.includes(saved.width)) width = saved.width;
    } catch {}
    /** 用過觸控筆: 手指只用來移動 */
    let penSeen = false;

    // ---- 工具列 ----
    const btn = (k, title, on) => {
      const b = h("button", `bd-btn bd-${k}`);
      b.type = "button";
      b.title = title;
      b.setAttribute("aria-label", title);
      b.innerHTML = svg(k);
      b.onclick = on;
      return b;
    };
    const tools = {};
    for (const [k, t] of [
      ["pen", "筆"],
      ["hl", "螢光筆"],
      ["eraser", "橡皮擦(碰到的整筆擦掉)"],
      ["move", "移動(也可以兩指拖曳)"],
    ]) {
      tools[k] = btn(k, t, () => {
        tool = k;
        paintBar();
      });
      bar.append(tools[k]);
    }
    bar.append(h("span", "bd-sep"));
    const swatches = COLORS.map((c) => {
      const b = h("button", "bd-color");
      b.type = "button";
      b.title = c === "ink" ? "黑(深色模式是白)" : "顏色";
      b.style.setProperty("--c", c === "ink" ? "var(--bd-ink)" : c);
      b.onclick = () => {
        color = c;
        if (tool === "eraser" || tool === "move") tool = "pen";
        remember();
        paintBar();
      };
      bar.append(b);
      return [c, b];
    });
    bar.append(h("span", "bd-sep"));
    const sizes = WIDTHS.map((w) => {
      const b = h("button", "bd-size");
      b.type = "button";
      b.title = `粗細 ${w}`;
      const dot = h("i");
      dot.style.width = dot.style.height = `${w + 3}px`;
      b.append(dot);
      b.onclick = () => {
        width = w;
        if (tool === "eraser" || tool === "move") tool = "pen";
        remember();
        paintBar();
      };
      bar.append(b);
      return [w, b];
    });
    bar.append(h("span", "bd-sep"));
    const undoBtn = btn("undo", "復原(Ctrl+Z)", () => doUndo());
    const redoBtn = btn("redo", "重做(Ctrl+Shift+Z)", () => doRedo());
    bar.append(undoBtn, redoBtn, btn("fit", "顯示全部", () => fit()), btn("png", "存成 PNG", () => exportPng()));

    function remember() {
      try {
        localStorage.setItem("cng6.board.tool", JSON.stringify({ color, width }));
      } catch {}
    }
    function paintBar() {
      for (const [k, b] of Object.entries(tools)) b.classList.toggle("on", k === tool);
      for (const [c, b] of swatches) b.classList.toggle("on", c === color && (tool === "pen" || tool === "hl"));
      for (const [w, b] of sizes) b.classList.toggle("on", w === width && (tool === "pen" || tool === "hl"));
      undoBtn.disabled = !undo.length;
      redoBtn.disabled = !redo.length;
      canvas.style.cursor = tool === "move" ? "grab" : tool === "eraser" ? "cell" : "crosshair";
    }

    // ---- 畫 ----
    let W = 0;
    let H = 0;
    let dpr = 1;
    function resize() {
      const r = wrap.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      W = Math.max(1, r.width);
      H = Math.max(1, r.height);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      draw();
    }
    const ink = () => getComputedStyle(host).getPropertyValue("--bd-ink").trim() || "#1d1d1f";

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
    function draw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // 點狀格線(跟著移動、縮放)
      const gap = 28 * view.s;
      if (gap > 7) {
        ctx.fillStyle = getComputedStyle(host).getPropertyValue("--bd-dot").trim() || "rgba(0,0,0,.12)";
        const ox = ((view.x % gap) + gap) % gap;
        const oy = ((view.y % gap) + gap) % gap;
        const r = Math.max(0.8, Math.min(1.4, view.s)) * dpr;
        for (let x = ox; x < W; x += gap) for (let y = oy; y < H; y += gap) ctx.fillRect(x * dpr - r / 2, y * dpr - r / 2, r, r);
      }
      ctx.setTransform(view.s * dpr, 0, 0, view.s * dpr, view.x * dpr, view.y * dpr);
      const c = ink();
      for (const s of strokes) paintStroke(ctx, s, c);
      if (live) paintStroke(ctx, live, c);
    }
    let raf = 0;
    const redraw = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), draw()));
    };

    // ---- 範圍、顯示全部 ----
    function bounds(list) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const s of list) {
        const pad = (s.t === "hl" ? s.w * 2 : s.w) + 2;
        for (let i = 0; i < s.p.length; i += 3) {
          x0 = Math.min(x0, s.p[i] - pad);
          y0 = Math.min(y0, s.p[i + 1] - pad);
          x1 = Math.max(x1, s.p[i] + pad);
          y1 = Math.max(y1, s.p[i + 1] + pad);
        }
      }
      return x0 === Infinity ? null : { x0, y0, x1, y1 };
    }
    function fit() {
      const b = bounds(strokes);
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
    function changed() {
      lastText = serialize(strokes);
      paintBar();
      onChange && onChange(lastText);
    }
    function apply(act, reverse) {
      const add = reverse ? act.del : act.add;
      const del = reverse ? act.add : act.del;
      if (del.length) {
        const ids = new Set(del.map((s) => s.id));
        strokes = strokes.filter((s) => !ids.has(s.id));
      }
      for (const s of add) if (!strokes.some((x) => x.id === s.id)) strokes.push(s);
    }
    function record(act) {
      undo.push(act);
      if (undo.length > 200) undo.shift();
      redo.length = 0;
      changed();
    }
    function doUndo() {
      const a = undo.pop();
      if (!a) return;
      apply(a, true);
      redo.push(a);
      draw();
      changed();
    }
    function doRedo() {
      const a = redo.pop();
      if (!a) return;
      apply(a, false);
      undo.push(a);
      draw();
      changed();
    }

    // ---- 輸入 ----
    const pts = new Map(); // 螢幕上的手指(移動、縮放用)
    let live = null; // 正在畫的筆
    let liveId = null;
    let erased = null; // 這次擦掉的
    let pan = null; // { id, x, y, vx, vy }
    let pinch = null;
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
      const hit = strokes.filter((s) => {
        const pad = rr + (s.t === "hl" ? s.w * 2 : s.w / 2);
        for (let i = 0; i < s.p.length; i += 3) if (Math.abs(s.p[i] - x) < pad && Math.abs(s.p[i + 1] - y) < pad && Math.hypot(s.p[i] - x, s.p[i + 1] - y) < pad) return true;
        return false;
      });
      if (!hit.length) return;
      const ids = new Set(hit.map((s) => s.id));
      strokes = strokes.filter((s) => !ids.has(s.id));
      erased.push(...hit);
      redraw();
    }
    function endStroke(cancel) {
      if (live && !cancel && live.p.length) {
        live.p = live.p.map(round);
        strokes.push(live);
        record({ add: [live], del: [] });
      }
      live = null;
      liveId = null;
      redraw();
    }
    function startPinch() {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, s: view.s, x: view.x, y: view.y };
    }

    canvas.addEventListener("pointerdown", (e) => {
      host.focus({ preventScroll: true });
      canvas.setPointerCapture(e.pointerId);
      if (e.pointerType === "pen") penSeen = true;
      const fingerPans = e.pointerType === "touch" && penSeen;
      if (e.pointerType === "touch") {
        pts.set(e.pointerId, local(e));
        if (pts.size === 2) {
          // 第二隻手指: 剛開始畫的那筆取消, 改成移動、縮放
          if (live && live.p.length < 24) endStroke(true);
          else endStroke(false);
          pan = null;
          startPinch();
          return;
        }
        if (pts.size > 2) return;
      }
      const eraser = tool === "eraser" || (e.pointerType === "pen" && e.buttons & 32);
      const panning = tool === "move" || fingerPans || e.button === 1 || e.button === 2;
      if (panning) {
        const [x, y] = local(e);
        pan = { id: e.pointerId, x, y, vx: view.x, vy: view.y };
        canvas.style.cursor = "grabbing";
        return;
      }
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (eraser) {
        erased = [];
        liveId = e.pointerId;
        eraseAt(e);
        return;
      }
      const [x, y] = toWorld(e);
      liveId = e.pointerId;
      live = { id: newId(), t: tool === "hl" ? "hl" : "pen", c: color, w: width, p: [x, y, Math.round((e.pointerType === "pen" ? e.pressure || 0.5 : 0.5) * 100)] };
      redraw();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" && pts.has(e.pointerId)) pts.set(e.pointerId, local(e));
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
      if (e.pointerId !== liveId) return;
      if (erased) return eraseAt(e);
      if (!live) return;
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
      }
      if (pan && pan.id === e.pointerId) {
        pan = null;
        paintBar();
      }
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
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) {
        e.preventDefault();
        doUndo();
      } else if ((k === "z" && e.shiftKey) || k === "y") {
        e.preventDefault();
        doRedo();
      }
    });

    // ---- 存成 PNG ----
    function exportPng() {
      const b = bounds(strokes);
      if (!b) return;
      const m = 24;
      const scale = 2;
      const c = document.createElement("canvas");
      c.width = Math.ceil((b.x1 - b.x0 + m * 2) * scale);
      c.height = Math.ceil((b.y1 - b.y0 + m * 2) * scale);
      const g = c.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, c.width, c.height);
      g.setTransform(scale, 0, 0, scale, (m - b.x0) * scale, (m - b.y0) * scale);
      // 白底: 「黑」一定畫成黑色
      for (const s of strokes) paintStroke(g, s, "#1d1d1f");
      c.toBlob((blob) => {
        if (!blob) return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${name()}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      }, "image/png");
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
        strokes = parse(text).strokes;
        lastText = text;
        if (reset) {
          undo.length = 0;
          redo.length = 0;
        }
        paintBar();
        if (first) {
          resize();
          fit();
        } else draw();
      },
      destroy() {
        ro.disconnect();
        mq.removeEventListener?.("change", onScheme);
        cancelAnimationFrame(raf);
        host.replaceChildren();
      },
    };
  }

  const EMPTY = serialize([]);
  return { create, merge, parse, serialize, EMPTY };
})();
