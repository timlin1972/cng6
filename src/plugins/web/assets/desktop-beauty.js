// cng6 桌面美化(電腦版; 設定只存在這個瀏覽器, 在 設定 → 外觀 → 美化)
//
// - 動態桌布: 早上、白天、黃昏、夜晚各挑一張桌布(桌布資料夾裡的), 時間到了自動換;
//   「隨時間變色調」在桌布上蓋一層淡淡的顏色(清晨暖粉、黃昏橘紫、夜晚深藍)
// - 天氣效果: 天氣 App 第一個城市正在下雨 / 下雪 / 打雷時, 桌布上有雨滴、雪花、閃電
// - 桌面小工具: 時鐘、天氣、接下來的行程、待辦、自選股, 半透明, 可以拖到喜歡的位置(點一下打開那個 App);
//   游標移上去: 右下角拉改大小、左上角收成只剩標題 / 展開、右上角關閉
// - 主題色取自桌布: 從桌布抽出主色當強調色(選取、按鈕、選單), 換桌布就跟著變; 只用在現代風格
// - 毛玻璃與光影: 視窗標題列、Dock、選單列更細的模糊、邊緣反光、柔和的多層陰影, 開關視窗有彈性的縮放
// - 風格細節: BeOS 點兩下標題標籤把視窗收成只剩黃色標籤; NeXTSTEP 打開時有開機畫面、立體的捲軸
// - 極簡模式: 一段時間沒動滑鼠鍵盤, 選單列、Dock、視窗都淡出, 只剩桌布和中間的大時鐘; 動一下就回來
"use strict";

window.DesktopBeauty = (() => {
  const KEY = "cng6.beauty";
  const DEF = {
    walls: { morning: "", day: "", dusk: "", night: "" },
    tint: false,
    weather: false,
    widgets: { clock: false, weather: false, events: false, todo: false, stocks: false },
    pos: {},
    size: {}, // 小工具自己拉的大小 {w, h}(px)
    mini: {}, // 收成只剩標題的小工具
    accent: false,
    glass: false,
    skinfx: true,
    zen: 0,
  };
  // 主題色、毛玻璃只用在這些風格(復古風格有自己的配色)
  const MODERN = ["default", "macos", "windows", "ubuntu", "android", "ios"];
  const desktop = document.querySelector("#desktop");
  const wallpaper = document.querySelector("#wallpaper");
  if (!desktop || !wallpaper) return null;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  let cfg = load();
  function load() {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) || "{}");
      return { ...DEF, ...v, walls: { ...DEF.walls, ...v.walls }, widgets: { ...DEF.widgets, ...v.widgets }, pos: { ...v.pos }, size: { ...v.size }, mini: { ...v.mini } };
    } catch {
      return structuredClone(DEF);
    }
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(cfg));
    } catch {}
  }
  function set(patch) {
    cfg = { ...cfg, ...patch };
    save();
    apply();
  }
  const skin = () => (window.Desktop ? Desktop.getSkin() : document.documentElement.dataset.skin || "default");
  const modern = () => MODERN.includes(skin());

  // ---------------------------------------------------------------- 時段
  const PERIODS = [
    ["morning", "早上", "05:00–10:00"],
    ["day", "白天", "10:00–17:00"],
    ["dusk", "黃昏", "17:00–19:00"],
    ["night", "夜晚", "19:00–05:00"],
  ];
  function period(d = new Date()) {
    const h = d.getHours();
    if (h >= 5 && h < 10) return "morning";
    if (h >= 10 && h < 17) return "day";
    if (h >= 17 && h < 19) return "dusk";
    return "night";
  }

  /** desktop.js 換桌布時問這裡: 這個時段有指定桌布就用它 */
  function wallpaperOverride(info) {
    const name = cfg.walls[period()];
    if (!name || !info || !info.list) return null;
    const it = info.list.find((w) => w.name === name);
    return it ? it.url : null;
  }

  const tint = document.createElement("div");
  tint.className = "bt-tint";
  wallpaper.appendChild(tint);
  function paintTint() {
    tint.dataset.p = cfg.tint ? period() : "";
  }

  // ---------------------------------------------------------------- 天氣效果
  let weatherData = null;
  async function loadWeather() {
    try {
      weatherData = await (await fetch("/api/weather", { cache: "no-store" })).json();
    } catch {
      return;
    }
    paintWidgets();
    startFx();
  }
  function current() {
    const c = weatherData && weatherData.cities && weatherData.cities[0];
    return c && c.forecast ? { city: c, now: c.forecast.current, today: (c.forecast.daily || [])[0] } : null;
  }
  /** WMO 天氣代碼 → 效果 */
  function fxKind(code) {
    if (code == null) return "";
    if (code >= 95) return "storm";
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return code === 51 || code === 56 ? "drizzle" : "rain";
    return "";
  }

  const canvas = document.createElement("canvas");
  canvas.className = "bt-fx";
  wallpaper.appendChild(canvas);
  const flash = document.createElement("div");
  flash.className = "bt-flash";
  wallpaper.appendChild(flash);
  let fxRaf = 0;
  let fxKindNow = "";
  let drops = [];
  function startFx() {
    const c = current();
    const k = cfg.weather && !reduced && skin() !== "eink" && c ? fxKind(c.now && c.now.code) : "";
    if (k === fxKindNow && (k === "" || fxRaf)) return;
    fxKindNow = k;
    cancelAnimationFrame(fxRaf);
    fxRaf = 0;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.hidden = !k;
    if (!k) return;
    resizeFx();
    const n = { drizzle: 70, rain: 160, storm: 220, snow: 120 }[k];
    drops = Array.from({ length: n }, () => newDrop(true));
    let last = 0;
    let nextFlash = performance.now() + 6000 + Math.random() * 10000;
    const step = (t) => {
      fxRaf = requestAnimationFrame(step);
      if (document.hidden || document.body.classList.contains("bt-zen")) return;
      // 30 fps 就夠了(省電)
      if (t - last < 33) return;
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;
      drawFx(ctx, dt);
      if (k === "storm" && t > nextFlash) {
        flash.classList.remove("on");
        void flash.offsetWidth;
        flash.classList.add("on");
        nextFlash = t + 7000 + Math.random() * 14000;
      }
    };
    fxRaf = requestAnimationFrame(step);
  }
  function newDrop(anywhere) {
    const W = canvas.width;
    const H = canvas.height;
    const snow = fxKindNow === "snow";
    return {
      x: Math.random() * W * 1.2 - W * 0.1,
      y: anywhere ? Math.random() * H : -20,
      v: snow ? 30 + Math.random() * 50 : 700 + Math.random() * 500,
      len: snow ? 1.5 + Math.random() * 2.5 : 10 + Math.random() * 16,
      sway: Math.random() * Math.PI * 2,
      a: 0.25 + Math.random() * 0.45,
    };
  }
  function drawFx(ctx, dt) {
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const snow = fxKindNow === "snow";
    ctx.lineCap = "round";
    for (const d of drops) {
      if (snow) {
        d.sway += dt;
        d.x += Math.sin(d.sway) * 12 * dt;
        d.y += d.v * dt;
        ctx.fillStyle = `rgba(255,255,255,${d.a + 0.2})`;
        ctx.beginPath();
        ctx.arc(d.x, d.y, d.len, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const dx = d.v * 0.12 * dt;
        d.x += dx;
        d.y += d.v * dt;
        ctx.strokeStyle = `rgba(220,230,255,${d.a})`;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(d.x, d.y);
        ctx.lineTo(d.x - d.len * 0.12, d.y - d.len);
        ctx.stroke();
      }
      if (d.y - d.len > H) Object.assign(d, newDrop(false));
    }
  }
  function resizeFx() {
    canvas.width = innerWidth;
    canvas.height = innerHeight;
  }
  addEventListener("resize", () => fxKindNow && resizeFx());

  // ---------------------------------------------------------------- 主題色取自桌布
  let accentFrom = null;
  function pickAccent(url) {
    accentFrom = url;
    const root = document.documentElement;
    if (!cfg.accent || !url || !modern()) {
      root.style.removeProperty("--accent");
      root.style.removeProperty("--bt-accent");
      return;
    }
    const img = new Image();
    img.onload = () => {
      if (accentFrom !== url) return;
      const c = dominant(img);
      if (!c) return;
      root.style.setProperty("--accent", c);
      root.style.setProperty("--bt-accent", c);
      contrast();
    };
    img.src = url;
  }
  /** 縮小成 48×48, 依色相分 18 格, 選「飽和度 × 數量」最高的那格, 平均後調到看得清楚的亮度 */
  function dominant(img) {
    const S = 48;
    const cv = document.createElement("canvas");
    cv.width = cv.height = S;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    try {
      ctx.drawImage(img, 0, 0, S, S);
      const px = ctx.getImageData(0, 0, S, S).data;
      const bins = Array.from({ length: 18 }, () => ({ w: 0, h: 0, s: 0, n: 0 }));
      for (let i = 0; i < px.length; i += 4) {
        const [h, s, l] = hsl(px[i], px[i + 1], px[i + 2]);
        if (s < 0.18 || l < 0.12 || l > 0.9) continue;
        const b = bins[Math.floor(h / 20) % 18];
        const w = s * (1 - Math.abs(l - 0.5));
        b.w += w;
        b.h += h * w;
        b.s += s * w;
        b.n++;
      }
      const best = bins.reduce((a, b) => (b.w > a.w ? b : a));
      if (!best.w) return null;
      const h = best.h / best.w;
      const s = Math.min(0.85, Math.max(0.5, best.s / best.w));
      return `hsl(${Math.round(h)} ${Math.round(s * 100)}% 48%)`;
    } catch {
      return null;
    }
  }
  function hsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h * 60, s, l];
  }
  addEventListener("cng6-wallpaper", (e) => pickAccent(e.detail));

  // ---------------------------------------------------------------- 桌面小工具
  const WIDGETS = [
    ["clock", "時鐘", null],
    ["weather", "天氣", "weather"],
    ["events", "接下來的行程", "calendar"],
    ["todo", "待辦", "todo"],
    ["stocks", "自選股", "stocks"],
  ];
  const layer = document.createElement("div");
  layer.className = "bw-layer";
  desktop.prepend(layer);
  const els = {};
  let events = [];
  let todos = [];
  let stocks = null;
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  const bodies = {};
  const nameOf = (id) => WIDGETS.find((w) => w[0] === id)[1];
  /** 小工具的外框: 收合 / 關閉按鈕、標題(收合時)、內容、改大小的把手 */
  function frame(id) {
    if (els[id]) return els[id];
    const el = document.createElement("div");
    el.className = `bw bw-${id}`;
    el.dataset.id = id;
    const tog = document.createElement("button");
    tog.type = "button";
    tog.className = "bw-btn bw-tog";
    tog.onclick = (e) => {
      e.stopPropagation();
      cfg.mini[id] = !cfg.mini[id];
      if (!cfg.mini[id]) delete cfg.mini[id];
      save();
      sizeOf(id);
      place();
    };
    const close = document.createElement("button");
    close.type = "button";
    close.className = "bw-btn bw-close";
    close.textContent = "×";
    close.title = "關閉這個小工具(可以在 設定 → 外觀 → 美化 再打開)";
    close.setAttribute("aria-label", `關閉「${nameOf(id)}」小工具`);
    close.onclick = (e) => {
      e.stopPropagation();
      cfg.widgets = { ...cfg.widgets, [id]: false };
      save();
      paintWidgets();
      window.dispatchEvent(new CustomEvent("cng6-beauty-changed"));
    };
    const cap = h("div", "bw-cap", nameOf(id));
    const body = h("div", "bw-body");
    const grip = h("div", "bw-resize");
    grip.title = "拉動改變大小(點兩下回到原本大小)";
    el.append(tog, close, cap, body, grip);
    layer.appendChild(el);
    els[id] = el;
    bodies[id] = body;
    drag(el, id);
    resize(el, grip, id);
    sizeOf(id);
    return el;
  }
  /** 內容(各個 paint 畫在這裡) */
  function widget(id) {
    frame(id);
    return bodies[id];
  }
  /** 套用存起來的大小和收合 */
  function sizeOf(id) {
    const el = els[id];
    if (!el) return;
    const mini = !!cfg.mini[id];
    const sz = cfg.size[id];
    el.classList.toggle("mini", mini);
    el.classList.toggle("sized", !!sz);
    const tog = el.querySelector(".bw-tog");
    tog.textContent = mini ? "▸" : "▾";
    tog.title = mini ? "展開" : "收成只剩標題";
    el.style.width = sz ? `${sz.w}px` : "";
    el.style.height = sz && !mini ? `${sz.h}px` : "";
  }

  /** 右下角拉動改大小; 點兩下回到自動大小 */
  function resize(el, grip, id) {
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const r = el.getBoundingClientRect();
      const d = desktop.getBoundingClientRect();
      const sx = e.clientX;
      const sy = e.clientY;
      const mini = !!cfg.mini[id];
      grip.setPointerCapture(e.pointerId);
      el.classList.add("resizing");
      const move = (ev) => {
        const w = Math.round(Math.max(150, Math.min(d.right - r.left, r.width + ev.clientX - sx)));
        const hh = Math.round(Math.max(60, Math.min(d.bottom - r.top, r.height + ev.clientY - sy)));
        cfg.size[id] = { w, h: mini ? cfg.size[id]?.h || r.height : hh };
        el.classList.add("sized");
        el.style.width = `${w}px`;
        if (!mini) el.style.height = `${hh}px`;
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        el.classList.remove("resizing");
        save();
        paintWidgets();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    });
    grip.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      delete cfg.size[id];
      save();
      sizeOf(id);
      paintWidgets();
    });
  }

  /** 拖動(位置存成桌面寬高的比例, 換螢幕大小也大致在同一個地方); 沒有拖動就是點一下 */
  function drag(el, id) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".bw-btn, .bw-resize")) return;
      const r = el.getBoundingClientRect();
      const d = desktop.getBoundingClientRect();
      const ox = e.clientX - r.left;
      const oy = e.clientY - r.top;
      const sx = e.clientX;
      const sy = e.clientY;
      let moved = false;
      el.setPointerCapture(e.pointerId);
      const move = (ev) => {
        if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
        moved = true;
        el.classList.add("dragging");
        const x = Math.max(0, Math.min(d.width - r.width, ev.clientX - d.left - ox));
        const y = Math.max(0, Math.min(d.height - r.height, ev.clientY - d.top - oy));
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
        el.classList.remove("dragging");
        if (moved) {
          cfg.pos[id] = { x: parseFloat(el.style.left) / d.width, y: parseFloat(el.style.top) / d.height };
          save();
          contrast();
        } else {
          const app = WIDGETS.find((w) => w[0] === id)[2];
          if (app && window.DeskNav) DeskNav.openApp(app);
        }
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
  }

  /** 沒拖過的放在右上角一排(避開右邊直的 Dock) */
  function place() {
    const d = desktop.getBoundingClientRect();
    const dock = document.querySelector("#dock");
    let right = 24;
    if (dock) {
      const r = dock.getBoundingClientRect();
      if (r.height > r.width && r.left > innerWidth / 2) right += innerWidth - r.left;
    }
    let y = 20;
    for (const [id] of WIDGETS) {
      const el = els[id];
      if (!el || el.hidden) continue;
      const p = cfg.pos[id];
      if (p) {
        el.style.left = `${Math.min(p.x * d.width, d.width - el.offsetWidth)}px`;
        el.style.top = `${Math.min(p.y * d.height, d.height - el.offsetHeight)}px`;
      } else {
        el.style.left = `${d.width - right - el.offsetWidth}px`;
        el.style.top = `${y}px`;
        y += el.offsetHeight + 14;
      }
    }
    contrast();
  }

  // ---------------------------------------------------------------- 小工具的字一定看得清楚
  // 每個小工具看自己背後那塊桌布(含隨時間變色調那層)的顏色: 背後亮就用淺底深字, 暗就用深底淺字;
  // 底色帶一點主題色。字和底的對比至少 7:1(WCAG AAA), 不夠就把底調得更不透明;
  // 主題色、漲紅跌綠這些有顏色的字也調整亮度到對比 4.5:1 以上。只用在現代風格(復古風格是不透明的方框)
  let wpPixels = null; // {w, h, data}: 桌布照畫面的樣子(cover、置中)縮小 8 倍
  let wpImg = null;
  const SCALE = 8;
  function sampleWallpaper() {
    if (!wpImg) return (wpPixels = null);
    const cw = Math.max(1, Math.ceil(innerWidth / SCALE));
    const ch = Math.max(1, Math.ceil(innerHeight / SCALE));
    const cv = document.createElement("canvas");
    cv.width = cw;
    cv.height = ch;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    const k = Math.max(cw / wpImg.naturalWidth, ch / wpImg.naturalHeight);
    const dw = wpImg.naturalWidth * k;
    const dh = wpImg.naturalHeight * k;
    try {
      ctx.drawImage(wpImg, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
      wpPixels = { w: cw, h: ch, data: ctx.getImageData(0, 0, cw, ch).data };
    } catch {
      wpPixels = null;
    }
  }
  addEventListener("cng6-wallpaper", (e) => {
    const url = e.detail;
    if (!url) {
      wpImg = null;
      wpPixels = null;
      return contrast();
    }
    const img = new Image();
    img.onload = () => {
      wpImg = img;
      sampleWallpaper();
      contrast();
    };
    img.src = url;
  });
  addEventListener("resize", () => {
    sampleWallpaper();
    contrast();
  });

  // 隨時間變色調那層(和 CSS 的 .bt-tint 一樣): 上到下的顏色 [位置, r, g, b, a]
  const TINT = {
    morning: [
      [0, 255, 170, 150, 0.22],
      [0.55, 255, 220, 170, 0.12],
      [1, 255, 220, 170, 0],
    ],
    dusk: [
      [0, 120, 70, 160, 0.28],
      [0.7, 255, 120, 60, 0.22],
      [1, 255, 90, 40, 0.18],
    ],
    night: [
      [0, 5, 15, 50, 0.5],
      [1, 10, 20, 60, 0.35],
    ],
  };
  function tintAt(y) {
    const stops = cfg.tint && TINT[period()];
    if (!stops) return null;
    const f = Math.max(0, Math.min(1, y / innerHeight));
    for (let i = 1; i < stops.length; i++) {
      const [p0, ...a] = stops[i - 1];
      const [p1, ...b] = stops[i];
      if (f <= p1) {
        const t = (f - p0) / (p1 - p0 || 1);
        return a.map((v, j) => v + (b[j] - v) * t);
      }
    }
    return stops.at(-1).slice(1);
  }

  const mixc = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  function lum([r, g, b]) {
    const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
  function ratio(a, b) {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }
  function parseColor(c) {
    c = String(c).trim();
    const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const x = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1];
      return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16));
    }
    const m = c.match(/[\d.]+/g);
    if (!m) return null;
    if (/^hsl/.test(c)) {
      const [hh, ss, ll] = m.map(Number);
      const s1 = ss / 100;
      const l1 = ll / 100;
      const k = (n) => (n + hh / 30) % 12;
      const a = s1 * Math.min(l1, 1 - l1);
      return [0, 8, 4].map((n) => 255 * (l1 - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
    }
    return m.slice(0, 3).map(Number);
  }
  /** 有顏色的字: 往黑或往白調, 直到和底的對比 >= min */
  function readable(color, bg, min = 4.5) {
    if (ratio(color, bg) >= min) return color;
    const target = lum(bg) > 0.4 ? [0, 0, 0] : [255, 255, 255];
    for (let t = 0.1; t <= 1; t += 0.1) {
      const c = mixc(color, target, t);
      if (ratio(c, bg) >= min) return c;
    }
    return target;
  }
  const css = (c, a) => (a == null ? `rgb(${c.map(Math.round).join(" ")})` : `rgb(${c.map(Math.round).join(" ")} / ${a})`);

  /** 背後那塊的平均顏色(桌布 + 色調) */
  function behind(r) {
    if (!wpPixels) return null;
    const { w, h, data } = wpPixels;
    const x0 = Math.max(0, Math.floor(r.left / SCALE));
    const y0 = Math.max(0, Math.floor(r.top / SCALE));
    const x1 = Math.min(w, Math.ceil(r.right / SCALE));
    const y1 = Math.min(h, Math.ceil(r.bottom / SCALE));
    let n = 0;
    const sum = [0, 0, 0];
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        sum[0] += data[i];
        sum[1] += data[i + 1];
        sum[2] += data[i + 2];
        n++;
      }
    if (!n) return null;
    let c = sum.map((v) => v / n);
    const t = tintAt((r.top + r.bottom) / 2);
    if (t) c = mixc(c, t.slice(0, 3), t[3]);
    return c;
  }

  const TONE_VARS = ["--bw-bg", "--bw-fg", "--bw-accent", "--bw-up", "--bw-down", "--bw-border"];
  function contrast() {
    const on = modern();
    const accent = parseColor(getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()) || [10, 132, 255];
    for (const el of Object.values(els)) {
      if (!el || el.hidden) continue;
      const wall = on ? behind(el.getBoundingClientRect()) : null;
      if (!wall) {
        for (const v of TONE_VARS) el.style.removeProperty(v);
        delete el.dataset.tone;
        // 復古風格、沒有桌布圖: 方框照風格本身的樣子, 只把有顏色的字(時間、假日、漲跌)調到看得清楚
        const box = parseColor(getComputedStyle(el).backgroundColor);
        if (!box) continue;
        const col = parseColor(getComputedStyle(document.documentElement).getPropertyValue("--bt-accent").trim()) || accent;
        el.dataset.tone = "flat";
        el.style.setProperty("--bw-accent", css(readable(col, box)));
        el.style.setProperty("--bw-up", css(readable([229, 38, 59], box)));
        el.style.setProperty("--bw-down", css(readable([18, 161, 80], box)));
        continue;
      }
      // 背後亮: 淺底深字; 暗: 深底淺字(底色帶一點主題色)
      const light = lum(wall) > 0.3;
      const panel = light ? mixc([255, 255, 255], accent, 0.06) : mixc([22, 22, 26], accent, 0.12);
      const fg = light ? [20, 20, 24] : [250, 250, 252];
      let a = light ? 0.5 : 0.45;
      let bg = mixc(wall, panel, a);
      while (ratio(fg, bg) < 7 && a < 0.92) {
        a = Math.min(0.92, a + 0.06);
        bg = mixc(wall, panel, a);
      }
      el.dataset.tone = light ? "light" : "dark";
      el.style.setProperty("--bw-bg", css(panel, a.toFixed(2)));
      el.style.setProperty("--bw-fg", css(fg));
      el.style.setProperty("--bw-border", light ? "rgba(255,255,255,0.55)" : "rgba(255,255,255,0.14)");
      el.style.setProperty("--bw-accent", css(readable(accent, bg)));
      el.style.setProperty("--bw-up", css(readable([229, 38, 59], bg)));
      el.style.setProperty("--bw-down", css(readable([18, 161, 80], bg)));
    }
  }

  function paintClock() {
    const now = new Date();
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const date = `${now.getMonth() + 1} 月 ${now.getDate()} 日 星期${WEEK[now.getDay()]}`;
    if (cfg.widgets.clock) {
      const el = widget("clock");
      if (el.dataset.t !== time) {
        el.dataset.t = time;
        el.innerHTML = `<div class="bw-time"></div><div class="bw-date"></div>`;
        el.querySelector(".bw-time").textContent = time;
        el.querySelector(".bw-date").textContent = date;
      }
    }
    if (zenOn) {
      zenEl.querySelector(".bz-time").textContent = time;
      zenEl.querySelector(".bz-date").textContent = date;
    }
  }

  function paintWeather() {
    const el = widget("weather");
    const c = current();
    el.replaceChildren();
    if (!c) {
      el.append(h("div", "bw-title", "天氣"), h("div", "bw-dim", "還沒有天氣資料"));
      return;
    }
    const row = h("div", "bw-wx");
    if (typeof WeatherApp !== "undefined") row.append(WeatherApp.icon(c.now.code, c.now.is_day, "bw-wx-icon"));
    row.append(h("div", "bw-temp", `${Math.round(c.now.temp)}°`));
    const info = h("div", "bw-wx-info");
    info.append(h("div", "bw-title", c.city.name));
    const desc = typeof WeatherApp !== "undefined" ? WeatherApp.desc(c.now.code) : "";
    const hl = c.today ? `${Math.round(c.today.max)}° / ${Math.round(c.today.min)}°` : "";
    info.append(h("div", "bw-dim", [desc, hl].filter(Boolean).join(" · ")));
    if (c.today && c.today.prob >= 30) info.append(h("div", "bw-dim", `降雨機率 ${Math.round(c.today.prob)}%`));
    row.append(info);
    el.append(row);
  }

  function paintEvents() {
    const el = widget("events");
    el.replaceChildren(h("div", "bw-title", "接下來的行程"));
    const now = Date.now();
    const list = events
      .filter((e) => (e.all_day ? new Date(`${e.start.slice(0, 10)}T23:59`).getTime() : new Date(e.start).getTime()) >= now)
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(0, cfg.size.events ? 30 : 4);
    if (!list.length) el.append(h("div", "bw-dim", "兩週內沒有行程"));
    const today = ymd(new Date());
    const tomorrow = ymd(new Date(Date.now() + 86400000));
    for (const e of list) {
      const d = e.start.slice(0, 10);
      const day = d === today ? "今天" : d === tomorrow ? "明天" : `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
      const when = e.all_day ? day : `${day} ${e.start.slice(11, 16)}`;
      const r = h("div", `bw-item ${e.holiday ? "holiday" : ""}`);
      r.append(h("span", "bw-when", when), h("span", "bw-what", e.todo ? `☐ ${e.title}` : e.title));
      el.append(r);
    }
  }

  function paintTodo() {
    const el = widget("todo");
    const open = todos.filter((t) => !t.done);
    el.replaceChildren(h("div", "bw-title", `待辦 ${open.length}`));
    // 優先: 1 高、2 中、3 低
    const list = open.sort((a, b) => (a.priority || 2) - (b.priority || 2) || b.created - a.created).slice(0, cfg.size.todo ? 50 : 5);
    if (!list.length) el.append(h("div", "bw-dim", "都做完了 🎉"));
    for (const t of list) {
      const r = h("div", `bw-item pri-${{ 1: "high", 3: "low" }[t.priority] || "medium"}`);
      r.append(h("span", "bw-dot"), h("span", "bw-what", t.title));
      el.append(r);
    }
  }

  /** 自選股: 跟著自選股 App 選的分頁(全部、持有或某個群組), 漲紅跌綠 */
  function paintStocks() {
    const el = widget("stocks");
    let tab = "all";
    try {
      tab = localStorage.getItem("cng6.stocks.tab") || "all";
    } catch {}
    const group = stocks && (stocks.groups || []).find((g) => g.id === tab);
    let rows = !stocks ? [] : stocks.rows.filter((r) => (tab === "held" ? r.held : group ? r.groups.includes(group.id) : true));
    // 群組有自己的順序(在自選股 App 拖拉排的)
    if (group?.order?.length) {
      const pos = (r) => (group.order.includes(r.code) ? group.order.indexOf(r.code) : 1e6 + rows.indexOf(r));
      rows = [...rows].sort((a, b) => pos(a) - pos(b));
    }
    const head = h("div", "bw-title bw-stocks-head");
    head.append(h("span", "", group ? `自選股 · ${group.name}` : tab === "held" ? "自選股 · 持有" : "自選股"));
    if (stocks) head.append(h("small", "bw-dim", stocks.market_open ? "盤中" : "已收盤"));
    el.replaceChildren(head);
    if (!stocks) return el.append(h("div", "bw-dim", "讀取中…"));
    if (!rows.length) return el.append(h("div", "bw-dim", "還沒有股票"));
    const fmt = (v) => (v == null ? "–" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
    const max = cfg.size.stocks ? 100 : 8;
    for (const r of rows.slice(0, max)) {
      const dir = r.change > 0 ? "up" : r.change < 0 ? "down" : "";
      const it = h("div", "bw-item bw-stock");
      // 成交 / 漲跌 / 幅度: 一樣大, 靠右
      const sg = (v, suf = "") => (v == null ? "" : `${v > 0 ? "+" : ""}${Number(v).toFixed(2)}${suf}`);
      it.append(h("span", "bw-what", r.name || r.code), h("span", `bw-sn ${dir}`, fmt(r.price)), h("span", `bw-sn ${dir}`, sg(r.change)), h("span", `bw-sn ${dir}`, sg(r.pct, "%")));
      el.append(it);
    }
    if (rows.length > max) el.append(h("div", "bw-dim", `還有 ${rows.length - max} 檔`));
  }

  function paintWidgets() {
    for (const [id] of WIDGETS) {
      const on = cfg.widgets[id];
      if (!on) {
        if (els[id]) els[id].hidden = true;
        continue;
      }
      frame(id).hidden = false;
      if (id === "clock") paintClock();
      if (id === "weather") paintWeather();
      if (id === "events") paintEvents();
      if (id === "todo") paintTodo();
      if (id === "stocks") paintStocks();
    }
    place();
  }

  async function loadData() {
    const from = new Date();
    const to = new Date(Date.now() + 14 * 86400000);
    const jobs = [];
    if (cfg.widgets.events)
      jobs.push(
        fetch(`/api/calendar?from=${ymd(from)}&to=${ymd(to)}`)
          .then((r) => r.json())
          // 有到期日的待辦也算(行事曆 App 也會顯示)
          .then((d) => (events = [...(d.items || []), ...(d.todos || []).filter((t) => t.due).map((t) => ({ title: t.title, start: t.due, all_day: t.due.length <= 10, todo: true }))]))
          .catch(() => {}),
      );
    if (cfg.widgets.todo)
      jobs.push(
        fetch("/api/todo")
          .then((r) => r.json())
          .then((d) => (todos = d.items || []))
          .catch(() => {}),
      );
    if (cfg.widgets.stocks)
      jobs.push(
        fetch("/api/assets/watch")
          .then((r) => r.json())
          .then((d) => d.rows && (stocks = d))
          .catch(() => {}),
      );
    await Promise.all(jobs);
    paintWidgets();
  }

  // ---------------------------------------------------------------- 極簡模式
  const zenEl = document.createElement("div");
  zenEl.className = "bt-zen-clock";
  zenEl.innerHTML = `<div class="bz-time"></div><div class="bz-date"></div><div class="bz-wx"></div>`;
  zenEl.hidden = true;
  document.body.appendChild(zenEl);
  let zenOn = false;
  let lastInput = Date.now();
  function wake() {
    lastInput = Date.now();
    if (zenOn) setZen(false);
  }
  for (const ev of ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"]) addEventListener(ev, wake, { passive: true, capture: true });
  function setZen(on) {
    zenOn = on;
    document.body.classList.toggle("bt-zen", on);
    zenEl.hidden = !on;
    if (on) {
      paintClock();
      const c = current();
      zenEl.querySelector(".bz-wx").textContent = c ? `${c.city.name} ${Math.round(c.now.temp)}°${typeof WeatherApp !== "undefined" ? ` ${WeatherApp.desc(c.now.code)}` : ""}` : "";
    }
  }
  function checkZen() {
    if (!cfg.zen || zenOn) return;
    // 在看影片(或任何正在播的影片)時不要進入
    const playing = [...document.querySelectorAll("video")].some((v) => !v.paused && !v.ended);
    if (!playing && Date.now() - lastInput > cfg.zen * 60000) setZen(true);
  }

  // ---------------------------------------------------------------- 風格細節
  /** desktop.js 標題列點兩下時先問這裡; 回傳 true 表示處理掉了 */
  function titleDblclick(w) {
    if (!cfg.skinfx || skin() !== "beos") return false;
    shade(w, !w.el.classList.contains("bt-shaded"));
    return true;
  }
  function shade(w, on) {
    const el = w.el;
    el.classList.add("animating");
    setTimeout(() => el.classList.remove("animating"), 260);
    if (on) {
      el.dataset.btH = el.style.height;
      el.style.height = `${el.querySelector(".titlebar").offsetHeight + 2}px`;
      el.classList.add("bt-shaded");
    } else {
      el.style.height = el.dataset.btH || "";
      el.classList.remove("bt-shaded");
    }
  }
  // 換到別的風格: 收起來的視窗打開
  addEventListener("cng6-skin", () => {
    if (skin() === "beos") return;
    document.querySelectorAll(".window.bt-shaded").forEach((el) => {
      el.style.height = el.dataset.btH || "";
      el.classList.remove("bt-shaded");
    });
  });

  /** NeXTSTEP 開機畫面(每個分頁一次; 點一下跳過) */
  function bootScreen() {
    try {
      if (sessionStorage.getItem("cng6.booted")) return;
      sessionStorage.setItem("cng6.booted", "1");
    } catch {}
    const b = document.createElement("div");
    b.className = "bt-boot";
    b.innerHTML = `<div class="bt-boot-box"><div class="bt-boot-cube"><i></i><i></i><i></i></div><div class="bt-boot-name">cng6</div><div class="bt-boot-msg"></div><div class="bt-boot-bar"><i></i></div></div>`;
    document.body.appendChild(b);
    const msgs = ["正在啟動 Window Server…", "正在掛載磁碟…", "正在連線到網路…", "正在載入 App…", "歡迎"];
    const msg = b.querySelector(".bt-boot-msg");
    const bar = b.querySelector(".bt-boot-bar i");
    let i = 0;
    const tick = setInterval(() => {
      msg.textContent = msgs[Math.min(i, msgs.length - 1)];
      bar.style.width = `${Math.min(100, ((i + 1) / msgs.length) * 100)}%`;
      if (++i > msgs.length) done();
    }, 420);
    function done() {
      clearInterval(tick);
      b.classList.add("out");
      setTimeout(() => b.remove(), 500);
    }
    b.addEventListener("click", done);
  }

  // ---------------------------------------------------------------- 套用
  let lastPeriod = period();
  function apply() {
    const root = document.documentElement;
    root.toggleAttribute("data-glass", !!cfg.glass && modern());
    root.toggleAttribute("data-skinfx", !!cfg.skinfx);
    paintTint();
    if (window.Desktop) Desktop.refreshWallpaper();
    pickAccent(accentFrom);
    startFx();
    loadData();
    if (!cfg.zen && zenOn) setZen(false);
  }
  addEventListener("cng6-skin", () => apply());

  // 每秒: 時鐘、極簡模式; 換時段時換桌布和色調
  setInterval(() => {
    if (document.hidden) return;
    paintClock();
    checkZen();
    const p = period();
    if (p !== lastPeriod) {
      lastPeriod = p;
      paintTint();
      if (window.Desktop) Desktop.refreshWallpaper();
    }
  }, 1000);
  // 天氣每 10 分鐘; 行程、待辦每分鐘(別的設備、Google 行事曆同步改的)
  setInterval(() => {
    if (document.hidden) return;
    if (cfg.weather || cfg.widgets.weather || cfg.zen) loadWeather();
  }, 600000);
  setInterval(() => {
    if (!document.hidden) loadData();
  }, 60000);
  // 在這個瀏覽器改了行程或待辦(行事曆、待辦 App 送出修改): 馬上更新
  let dataTimer = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const p = realFetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url || "";
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" && /\/api\/(calendar|todo|assets\/watch)/.test(url) && (cfg.widgets.events || cfg.widgets.todo || cfg.widgets.stocks)) {
      p.finally(() => {
        clearTimeout(dataTimer);
        dataTimer = setTimeout(loadData, 400);
      }).catch(() => {});
    }
    return p;
  };
  // 自選股 App 換分頁: 小工具跟著換
  addEventListener("cng6-stocks-tab", () => cfg.widgets.stocks && paintWidgets());
  // 回到這個分頁時也更新
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadData();
  });
  addEventListener("resize", place);

  if (skin() === "nextstep" && cfg.skinfx && !reduced) bootScreen();
  apply();
  if (cfg.weather || cfg.widgets.weather || cfg.zen) loadWeather();

  // ---------------------------------------------------------------- 設定畫面(設定 → 外觀)
  function settingsSection() {
    const s = h("section", "set-section");
    const sh = h("div", "set-section-head");
    sh.appendChild(h("h2", null, "美化"));
    s.appendChild(sh);
    const card = h("div", "set-card");
    const row = (title, hint, ctl) => {
      const r = h("div", "set-row");
      const text = h("div", "set-text");
      const sub = h("div", "set-sub");
      sub.append(h("span", "set-hint", hint));
      text.append(h("div", "set-title", title), sub);
      const c = h("div", "set-ctl");
      c.append(ctl);
      r.append(text, c);
      card.append(r);
      return r;
    };
    const toggle = (on, onChange) => {
      const label = h("label", "set-switch");
      const box = h("input");
      box.type = "checkbox";
      box.checked = !!on;
      box.addEventListener("change", () => onChange(box.checked));
      label.append(box, h("span", "track"));
      return label;
    };
    const select = (opts, value, onChange) => {
      const sel = document.createElement("select");
      sel.className = "set-select bt-select";
      for (const [v, l] of opts) sel.append(new Option(l, v, false, String(v) === String(value)));
      sel.addEventListener("change", () => onChange(sel.value));
      return sel;
    };

    // 動態桌布: 每個時段一個下拉選單(選項是桌布資料夾的圖片)
    const walls = h("div", "bt-walls");
    row("動態桌布", "早上、白天、黃昏、夜晚各用一張桌布, 時間到了自動換; 「不換」就用平常的桌布", walls).classList.add("bt-wall-row");
    fetch("/api/wallpaper", { cache: "no-store" })
      .then((r) => r.json())
      .then((info) => {
        const opts = [["", "不換"], ...(info.list || []).map((w) => [w.name, w.name])];
        for (const [k, label, time] of PERIODS) {
          const f = h("label", "bt-wall");
          f.append(h("span", null, label), h("small", null, time));
          f.append(select(opts, cfg.walls[k], (v) => set({ walls: { ...cfg.walls, [k]: v } })));
          walls.append(f);
        }
        if (!info.list || !info.list.length) walls.append(h("span", "set-hint", "桌布資料夾還沒有圖片(在上面「桌布」上傳)"));
      })
      .catch(() => walls.append(h("span", "set-hint", "讀不到桌布清單")));
    row("隨時間變色調", "在桌布上蓋一層淡淡的顏色: 清晨暖粉、黃昏橘紫、夜晚深藍", toggle(cfg.tint, (v) => set({ tint: v })));
    row(
      "天氣效果",
      "天氣 App 第一個城市正在下雨、下雪或打雷時, 桌布上有雨滴、雪花、閃電",
      toggle(cfg.weather, (v) => {
        set({ weather: v });
        if (v) loadWeather();
      }),
    );
    // 小工具
    const ws = h("div", "bt-wchips");
    for (const [id, label] of WIDGETS) {
      const b = h("button", `bt-wchip ${cfg.widgets[id] ? "on" : ""}`, label);
      b.type = "button";
      b.setAttribute("aria-pressed", String(!!cfg.widgets[id]));
      b.onclick = () => {
        const on = !cfg.widgets[id];
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
        set({ widgets: { ...cfg.widgets, [id]: on } });
        if (on && id === "weather") loadWeather();
      };
      b.dataset.id = id;
      ws.append(b);
    }
    // 在桌面上按 × 關掉的: 這裡也跟著變
    const sync = () => {
      if (!ws.isConnected) return removeEventListener("cng6-beauty-changed", sync);
      for (const b of ws.querySelectorAll(".bt-wchip")) {
        b.classList.toggle("on", !!cfg.widgets[b.dataset.id]);
        b.setAttribute("aria-pressed", String(!!cfg.widgets[b.dataset.id]));
      }
    };
    addEventListener("cng6-beauty-changed", sync);
    const reset = h("button", "set-btn bt-reset", "放回原位");
    reset.type = "button";
    reset.title = "把拖過的小工具放回右上角, 大小、收合也回到原本的樣子";
    reset.onclick = () => {
      set({ pos: {}, size: {}, mini: {} });
      for (const id of Object.keys(els)) sizeOf(id);
      paintWidgets();
    };
    ws.append(reset);
    row("桌面小工具", "半透明的小卡片放在桌布上, 可以拖到喜歡的位置, 點一下打開那個 App", ws).classList.add("bt-wall-row");
    row("主題色取自桌布", "從桌布抽出主色當強調色(選取、按鈕、選單), 換桌布就跟著變; 只用在現代風格", toggle(cfg.accent, (v) => set({ accent: v })));
    row("毛玻璃與光影", "標題列、Dock、選單列更細的模糊與邊緣反光, 柔和的陰影, 開關視窗有彈性的動畫; 只用在現代風格", toggle(cfg.glass, (v) => set({ glass: v })));
    row("風格細節", "BeOS: 點兩下標題標籤把視窗收成只剩標籤; NeXTSTEP: 打開時有開機畫面、立體的捲軸", toggle(cfg.skinfx, (v) => set({ skinfx: v })));
    row(
      "極簡模式",
      "一段時間沒有操作, 選單列、Dock、視窗淡出, 只剩桌布和大時鐘(適合平板放著); 動一下就回來",
      select(
        [
          [0, "關閉"],
          [1, "1 分鐘後"],
          [3, "3 分鐘後"],
          [5, "5 分鐘後"],
          [10, "10 分鐘後"],
          [30, "30 分鐘後"],
        ],
        cfg.zen,
        (v) => {
          set({ zen: Number(v) });
          lastInput = Date.now();
          if (Number(v)) loadWeather();
        },
      ),
    );
    card.append(h("div", "set-theme-note", "這些設定只存在這個瀏覽器。"));
    s.append(card);
    return s;
  }

  return { wallpaperOverride, titleDblclick, settingsSection, get: () => cfg, set, zen: setZen, reloadWeather: loadWeather };
})();
