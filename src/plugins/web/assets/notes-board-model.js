// 白板的資料: 常數、圖示、每種東西的判斷與幾何、讀寫(parse / serialize)與合併(merge)
"use strict";

const NotesBoardModel = (() => {
  /** "ink" = 跟著文字顏色(深色模式是白的) */
  const COLORS = ["ink", "#e53935", "#1e88e5", "#43a047", "#fb8c00", "#8e24aa", "#fdd835", "#00897b", "#6d4c41", "#9e9e9e"];
  const COLOR_NAMES = {
    ink: "黑(深色模式是白)",
    "#e53935": "紅",
    "#1e88e5": "藍",
    "#43a047": "綠",
    "#fb8c00": "橘",
    "#8e24aa": "紫",
    "#fdd835": "黃",
    "#00897b": "藍綠",
    "#6d4c41": "咖啡",
    "#9e9e9e": "灰",
  };
  const WIDTHS = [1, 2, 4, 8, 12];
  /** 文字的大小(世界座標的 px)跟著粗細 */
  const textSize = (w) => 12 + w * 3;
  const FONT = `system-ui, -apple-system, "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif`;
  const LINE = 1.3;
  const ICON = {
    pen: `<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>`,
    hl: `<path d="M9 15l-4 4h5l2-2"/><path d="M8 14l7-9 4 4-9 7z"/>`,
    eraser: `<path d="M8 20h12"/><path d="M5 15l9-9 5 5-8 8H8z"/>`,
    text: `<path d="M5 6V4h14v2"/><path d="M12 4v16"/><path d="M9 20h6"/>`,
    select: `<path d="M9 3H7M13 3h2M19 3h2v2M3 9V7M3 13v2M3 3h1v1M3 19v2h2M9 21h2M21 9v2"/><path d="M13 13l8 3-3.4 1.2L16 21z"/>`,
    move: `<path d="M12 3v18M3 12h18"/><path d="M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>`,
    undo: `<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>`,
    redo: `<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>`,
    fit: `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`,
    image: `<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-9 8"/>`,
    layers: `<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>`,
    bg: `<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>`,
    export: `<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>`,
    eye: `<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`,
    eyeoff: `<path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>`,
    trash: `<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>`,
    plus: `<path d="M12 5v14M5 12h14"/>`,
    up: `<path d="M6 15l6-6 6 6"/>`,
    down: `<path d="M6 9l6 6 6-6"/>`,
    line: `<path d="M5 19L19 5"/>`,
    arrow: `<path d="M5 19L19 5"/><path d="M10 5h9v9"/>`,
    rect: `<rect x="4" y="6" width="16" height="12" rx="1"/>`,
    ellipse: `<ellipse cx="12" cy="12" rx="9" ry="7"/>`,
    copy: `<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>`,
    dup: `<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V5a1 1 0 0 1 1-1h11"/><path d="M14 11v6M11 14h6"/>`,
    paste: `<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1"/><path d="M9 11h6M9 15h4"/>`,
    tolayer: `<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l4 2.2"/><path d="M15 17h6M18 14l3 3-3 3"/>`,
    more: `<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>`,
    left: `<path d="M15 6l-6 6 6 6"/>`,
    right: `<path d="M9 6l6 6-6 6"/>`,
  };
  const svg = (k) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>`;

  const FIRST_LAYER = { id: "L1", name: "圖層 1" };
  const FIRST_PAGE = "P1";
  const SHAPES = [
    ["line", "直線"],
    ["arrow", "箭頭"],
    ["rect", "方框"],
    ["ellipse", "圓"],
  ];
  /** 頁面底圖; 沒寫的(舊檔)是點 */
  const BGS = [
    ["none", "空白"],
    ["lines", "橫線"],
    ["dots", "點"],
    ["grid", "方格"],
  ];
  const DEFAULT_BG = "dots";
  const okBg = (v) => BGS.some(([k]) => k === v);
  const isImg = (s) => s.t === "img";
  const isTxt = (s) => s.t === "txt";
  const isShape = (s) => s.t === "shape";
  const isStroke = (s) => (s.t === "pen" || s.t === "hl" || s.t == null) && Array.isArray(s.p);
  /** 有外框的東西(圖片、文字): 可以點選、縮放 */
  const isBox = (s) => isImg(s) || isTxt(s);
  const KNOWN = ["pen", "hl", "img", "txt", "shape"];
  /** 這版看得懂、可以畫的東西 */
  const known = (s) =>
    isImg(s)
      ? typeof s.src === "string" && s.w > 0 && s.h > 0
      : isTxt(s)
        ? typeof s.text === "string" && s.s > 0 && isFinite(s.x) && isFinite(s.y)
        : isShape(s)
          ? SHAPES.some(([k]) => k === s.k) && Array.isArray(s.a) && s.a.length === 4 && s.a.every(isFinite) && s.w > 0
          : isStroke(s);
  /** 看得懂的要格式正確; 看不懂的(新版的東西)照樣留著 */
  const okItem = (s) => s && typeof s.id === "string" && (known(s) || (typeof s.t === "string" && !KNOWN.includes(s.t)));
  /** 形狀的折線 [x, y, ...](圓用 48 個點) */
  function shapePts(s) {
    const [x1, y1, x2, y2] = s.a;
    if (s.k === "rect") return [x1, y1, x2, y1, x2, y2, x1, y2, x1, y1];
    if (s.k === "ellipse") {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = Math.abs(x2 - x1) / 2;
      const ry = Math.abs(y2 - y1) / 2;
      const out = [];
      for (let i = 0; i <= 48; i++) out.push(cx + rx * Math.cos((i / 48) * Math.PI * 2), cy + ry * Math.sin((i / 48) * Math.PI * 2));
      return out;
    }
    return [x1, y1, x2, y2];
  }
  const ptsCache = new WeakMap();
  /** 筆畫、形狀的點 [x, y, ...] */
  function ptsOf(s) {
    let p = ptsCache.get(s);
    if (!p) {
      if (isShape(s)) p = shapePts(s);
      else {
        p = [];
        for (let i = 0; i < s.p.length; i += 3) p.push(s.p[i], s.p[i + 1]);
      }
      ptsCache.set(s, p);
    }
    return p;
  }
  /** 線的半寬(算範圍、碰撞用) */
  const halfW = (s) => (s.t === "hl" ? s.w * 2 : s.w / 2);
  /** 點到線段的距離 */
  function segDist(x, y, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l)) : 0;
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
  }
  /** 量文字用的(不畫) */
  let measurer = null;
  const boxCache = new WeakMap();
  /** 圖片、文字的範圍 {x, y, w, h} */
  function boxOf(s) {
    if (isImg(s)) return s;
    let b = boxCache.get(s);
    if (!b) {
      measurer = measurer || document.createElement("canvas").getContext("2d");
      measurer.font = `${s.s}px ${FONT}`;
      const lines = s.text.split("\n");
      const w = Math.max(s.s * 0.5, ...lines.map((t) => measurer.measureText(t).width));
      b = { x: s.x, y: s.y, w, h: lines.length * s.s * LINE };
      boxCache.set(s, b);
    }
    return b;
  }

  /** → { bg, layers: [下 → 上], pages, items }; 每個東西的 l 一定是存在的圖層, g 一定是存在的頁 */
  function parse(text) {
    let layers = [];
    let pages = [];
    let items = [];
    let bg = DEFAULT_BG;
    try {
      const d = JSON.parse(text);
      if (d && okBg(d.bg)) bg = d.bg;
      if (d && Array.isArray(d.layers))
        layers = d.layers
          .filter((L) => L && typeof L.id === "string")
          .map((L) => ({ id: L.id, name: String(L.name || "圖層"), ...(L.hidden ? { hidden: true } : {}) }));
      if (d && Array.isArray(d.pages)) pages = d.pages.filter((P) => P && typeof P.id === "string").map((P) => ({ id: P.id }));
      if (d && Array.isArray(d.strokes)) items = d.strokes.filter(okItem);
    } catch {}
    if (!layers.length) layers = [{ ...FIRST_LAYER }];
    if (!pages.length) pages = [{ id: FIRST_PAGE }];
    const ids = new Set(layers.map((L) => L.id));
    const pids = new Set(pages.map((P) => P.id));
    for (const s of items) {
      if (!ids.has(s.l)) s.l = layers[0].id;
      if (typeof s.g !== "string") s.g = pages[0].id;
      // 舊版存檔時沒有留頁的清單: 補回來, 不要把東西擠到同一頁
      else if (!pids.has(s.g)) {
        pids.add(s.g);
        pages.push({ id: s.g });
      }
    }
    return { bg, layers, pages, items };
  }
  function serialize({ bg = DEFAULT_BG, layers, pages = [{ id: FIRST_PAGE }], items }) {
    const head = `{"v":2,"bg":${JSON.stringify(bg)},"layers":${JSON.stringify(layers)},"pages":${JSON.stringify(pages)},"strokes":[`;
    if (!items.length) return `${head}]}\n`;
    return `${head}\n${items.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** 以 id 三方合併: 兩邊新加的都留下, 任一邊刪掉的就刪掉, 只有一邊改的用改過的 */
  function mergeById(B, M, T) {
    const bm = new Map(B.map((x) => [x.id, x]));
    const mm = new Map(M.map((x) => [x.id, x]));
    const tIds = new Set(T.map((x) => x.id));
    const out = [];
    for (const t of T) {
      const b = bm.get(t.id);
      const m = mm.get(t.id);
      if (b && !m) continue;
      out.push(m && b && !same(m, b) && same(t, b) ? m : t);
    }
    for (const m of M) if (!tIds.has(m.id) && !bm.has(m.id)) out.push(m);
    return out;
  }
  /** 圖層、頁: 合併之外, 只有我調過順序就照我的順序 */
  function mergeList(B, M, T) {
    let out = mergeById(B, M, T);
    const old = new Set(B.map((L) => L.id));
    const order = (x) =>
      x
        .filter((L) => old.has(L.id))
        .map((L) => L.id)
        .join();
    if (order(M) !== order(B) && order(T) === order(B)) {
      const idx = new Map(M.map((L, i) => [L.id, i]));
      out = out
        .map((L, i) => [idx.has(L.id) ? idx.get(L.id) : 1e6 + i, L])
        .sort((x, y) => x[0] - y[0])
        .map((x) => x[1]);
    }
    return out;
  }
  function merge(base, mine, theirs) {
    const b = parse(base);
    const m = parse(mine);
    const t = parse(theirs);
    let layers = mergeList(b.layers, m.layers, t.layers);
    if (!layers.length) layers = [{ ...FIRST_LAYER }];
    let pages = mergeList(b.pages, m.pages, t.pages);
    if (!pages.length) pages = [{ id: FIRST_PAGE }];
    const ids = new Set(layers.map((L) => L.id));
    const pids = new Set(pages.map((P) => P.id));
    const items = mergeById(b.items, m.items, t.items).filter((s) => ids.has(s.l) && pids.has(s.g));
    const bg = m.bg !== b.bg && t.bg === b.bg ? m.bg : t.bg;
    return serialize({ bg, layers, pages, items });
  }
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const round = (v) => Math.round(v * 10) / 10;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const imgUrl = (src) => `/notes/image?path=${encodeURIComponent(src)}`;
  const IMG_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  /** 複製的東西(同一個網頁裡的白板之間共用; 也存在 localStorage, 別的分頁也能貼) */
  const CLIP_KEY = "cng6.board.clip";
  const clipStore = { mem: null };

  return {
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
    same,
    merge,
    newId,
    round,
    clone,
    imgUrl,
    IMG_TYPES,
    CLIP_KEY,
    clipStore,
  };
})();
