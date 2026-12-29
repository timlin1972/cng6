// cng6 PC 版桌面: Dock 與視窗管理(開啟、拖曳、改大小、最小化、最大化、關閉)
"use strict";

// 桌面上的程式: CLI 與設定是內建的, 其他來自 plugin(/api/cli 的 "apps", 見 apps.js)
// - plugin 有自訂畫面(view): 開啟對應的前端模組
// - plugin 只有狀態卡片(card): 開啟通用的卡片視窗
// 新 plugin 只要在 Rust 提供 web_meta / web_card / web_view, 這裡不用改。
const CORE = {
  cli: {
    size: [760, 460],
    // 預設位置: 視窗中心在桌面的 (x, y) 比例
    at: [0.5, 0.55],
    content: (el) => CliApp.mount(el),
  },
  settings: {
    size: [860, 560],
    at: [0.55, 0.42],
    content: (el) => SettingsApp.mount(el),
  },
};
// 「關於 cng6」: 按選單列的 cng6 開啟, 不放在 Dock(about.js)
const ABOUT_APP = {
  id: "about",
  title: "關於 cng6",
  icon: "other",
  color: "indigo",
  iconSvg: `<svg viewBox="0 0 64 64"><defs><linearGradient id="ab-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#6d28d9"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#ab-g)"/><path d="M41 10.5C28 11 19.5 22 19.5 38" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round"/><circle cx="32" cy="39" r="12.5" fill="none" stroke="#fff" stroke-width="7"/><circle cx="32" cy="39" r="3.2" fill="#fff"/></svg>`,
  size: [520, 640],
  at: [0.5, 0.45],
  content: (el) => AboutApp.mount(el),
};
// 自訂畫面的預設大小
const VIEW_SIZE = {
  system: [980, 720],
  music: [1040, 700],
  weather: [820, 720],
  worldclock: [820, 620],
  books: [1040, 760],
  files: [1000, 660],
  cluster: [900, 640],
  mail: [1080, 700],
  terminal: [900, 560],
  todo: [560, 680],
  calendar: [1040, 720],
  drop: [620, 720],
  notes: [960, 680],
  photos: [1000, 720],
  video: [1120, 720],
  docs: [1080, 720],
  items: [1080, 720],
  invoice: [860, 680],
  ai: [940, 720],
  oldplace: [1060, 720],
  english: [1000, 740],
  calc: [320, 500],
  transit: [1080, 720],
  docscan: [760, 760],
  assets: [1100, 740],
  subs: [820, 700],
  stocks: [640, 720],
  brief: [620, 800],
};

let APPS = [];

function buildApps(list) {
  const meta = (name, title, icon, color) => {
    const a = list.find((x) => x.name === name);
    return a ? { title: a.title, icon: a.icon, color: a.color } : { title, icon, color };
  };
  const apps = [{ id: "cli", ...meta("cli", "CLI", "cli", "dark"), ...CORE.cli }];
  for (const a of list) {
    if (a.name in CORE) continue;
    const base = { id: a.name, title: a.title, icon: a.icon, color: a.color, at: [0.5, 0.45] };
    if (a.view && Apps.views[a.view]) {
      apps.push({
        ...base,
        size: VIEW_SIZE[a.view] || [900, 640],
        content: (el) => Apps.views[a.view].mount(el, { device: "pc" }),
      });
    } else if (a.card) {
      apps.push({ ...base, size: [420, 460], content: (el) => Apps.mountCard(el, a.name) });
    }
  }
  apps.push({ id: "settings", ...meta("settings", "設定", "settings", "gray"), ...CORE.settings });
  return apps;
}

const BTN = {
  min: `<svg viewBox="0 0 10 10"><path d="M0 5.5h10"/></svg>`,
  max: `<svg viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9"/></svg>`,
  restore: `<svg viewBox="0 0 10 10"><rect x="0.5" y="2.5" width="7" height="7"/><path d="M2.5 2.5v-2h7v7h-2"/></svg>`,
  close: `<svg viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10"/></svg>`,
};

const desktop = document.getElementById("desktop");
const dock = document.getElementById("dock");
const activeLabel = document.querySelector("#menubar .active-app");

// 視窗預設大小改變時換版本號, 讓舊的位置記錄失效
const STORE_KEY = "cng6.windows.v2";
let zTop = 10;
let openCount = 0;
/** id -> { app, el, minimized, maximized, restore: {x,y,w,h} } */
const wins = new Map();

// ---- 視窗位置記憶(只存在這個瀏覽器, 讀寫失敗就用預設) ----
function loadGeom() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveGeom() {
  const all = loadGeom();
  for (const [id, w] of wins) {
    all[id] = w.maximized ? { ...w.restore, maximized: true } : { ...rectOf(w.el), maximized: false };
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    /* 無法儲存就算了 */
  }
}

// ---- 幾何 ----
function area() {
  // 視窗可用範圍: 桌面(選單列以外), 浮在桌面下方的 Dock 也扣掉。
  // Dock 不在桌面裡(Windows 的工作列、Ubuntu 左邊的 Dock)時桌面本身就已經避開了
  const d = desktop.getBoundingClientRect();
  const k = dock.getBoundingClientRect();
  const floating = k.top > d.top + d.height / 2 && k.top < d.bottom && k.left < d.right && k.right > d.left;
  return { w: d.width, h: Math.max(200, floating ? k.top - d.top - 6 : d.height) };
}

function rectOf(el) {
  // BeOS 收成標籤的視窗(美化): 記原本的高度
  const h = el.classList.contains("bt-shaded") && el.dataset.btH ? parseFloat(el.dataset.btH) : el.offsetHeight;
  return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h };
}

function place(el, r) {
  el.style.left = `${r.x}px`;
  el.style.top = `${r.y}px`;
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
}

/** 讓標題列一定留在桌面內, 才拖得回來 */
function clamp(r) {
  const a = area();
  const w = Math.min(r.w, a.w);
  const h = Math.min(r.h, a.h);
  const x = Math.min(Math.max(r.x, 80 - w), a.w - 80);
  const y = Math.min(Math.max(r.y, 0), a.h - 34);
  return { x, y, w, h };
}

function defaultRect(app) {
  const a = area();
  const [w, h] = [Math.min(app.size[0], a.w - 40), Math.min(app.size[1], a.h - 40)];
  // 每多開一個視窗就往右下錯開, 不會完全疊在一起
  const offset = (openCount % 6) * 28;
  if (app.at) {
    const [fx, fy] = app.at;
    return {
      x: Math.max(10, a.w * fx - w / 2 + offset),
      y: Math.min(Math.max(10, a.h * fy - h / 2 + offset), a.h - h - 10),
      w,
      h,
    };
  }
  return { x: Math.max(20, (a.w - w) / 2 - 80 + offset), y: Math.max(20, (a.h - h) / 3 + offset), w, h };
}

// 有動畫的變化(最大化/還原/最小化)
function animate(el) {
  el.classList.add("animating");
  clearTimeout(el._animTimer);
  el._animTimer = setTimeout(() => el.classList.remove("animating"), 260);
}

// ---- focus / z-order ----
function focusWin(id) {
  for (const [wid, w] of wins) {
    w.el.classList.toggle("inactive", wid !== id);
  }
  const w = wins.get(id);
  if (w) {
    w.el.style.zIndex = ++zTop;
    activeLabel.textContent = w.app.title;
  } else {
    activeLabel.textContent = "";
  }
}

function topVisible() {
  let best = null;
  for (const [id, w] of wins) {
    if (!w.minimized && (!best || +w.el.style.zIndex > +best.el.style.zIndex)) best = { id, el: w.el };
  }
  return best && best.id;
}

// ---- 開啟 / 關閉 / 最小化 / 最大化 ----
function openApp(app) {
  const saved = loadGeom()[app.id];
  const el = document.createElement("div");
  el.className = "window opening";
  el.innerHTML = `
    <div class="titlebar">
      <span class="icon-slot"></span>
      <span class="title"></span>
      <div class="buttons">
        <button class="min" title="最小化">${BTN.min}</button>
        <button class="max" title="最大化">${BTN.max}</button>
        <button class="close" title="關閉">${BTN.close}</button>
      </div>
    </div>
    <div class="content"></div>
    ${["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((d) => `<div class="resize ${d}" data-dir="${d}"></div>`).join("")}`;
  const iconEl = Apps.icon(app.icon, app.color, "icon");
  if (app.iconSvg) {
    iconEl.innerHTML = app.iconSvg;
    iconEl.style.background = "none";
    iconEl.classList.add("full");
  }
  el.querySelector(".icon-slot").replaceWith(iconEl);
  el.querySelector(".title").textContent = app.title;
  const unmount = app.content(el.querySelector(".content"));
  desktop.appendChild(el);

  const w = { app, el, minimized: false, maximized: false, unmount };
  wins.set(app.id, w);
  if (!dockItemOf(app.id)) buildDock();
  w.restore = clamp(saved ? saved : defaultRect(app));
  place(el, w.restore);
  openCount++;
  if (saved && saved.maximized) setMaximized(w, true, false);

  dockItemOf(app.id)?.classList.add("running");
  focusWin(app.id);
  requestAnimationFrame(() => el.classList.remove("opening"));

  const tb = el.querySelector(".titlebar");
  el.addEventListener("pointerdown", () => focusWin(app.id));
  tb.querySelector(".min").addEventListener("click", () => minimize(w));
  tb.querySelector(".max").addEventListener("click", () => setMaximized(w, !w.maximized));
  tb.querySelector(".close").addEventListener("click", () => closeApp(w));
  tb.addEventListener("dblclick", (e) => {
    if (e.target.closest("button")) return;
    // 美化的風格細節(BeOS 收成標籤)
    if (window.DesktopBeauty?.titleDblclick(w)) return;
    setMaximized(w, !w.maximized);
  });
  tb.addEventListener("pointerdown", (e) => {
    if (!e.target.closest("button")) startDrag(w, e);
  });
  el.querySelectorAll(".resize").forEach((h) => h.addEventListener("pointerdown", (e) => startResize(w, e, h.dataset.dir)));
}

function closeApp(w) {
  saveGeom();
  if (typeof w.unmount === "function") w.unmount();
  w.el.classList.add("animating", "opening");
  wins.delete(w.app.id);
  buildDock();
  setTimeout(() => w.el.remove(), 200);
  focusWin(topVisible());
}

/** 縮到 Dock 圖示的位置 */
function minimize(w) {
  const r = rectOf(w.el);
  const icon = dockAnchorOf(w.app.id).getBoundingClientRect();
  const d = desktop.getBoundingClientRect();
  const dx = icon.left + icon.width / 2 - d.left - (r.x + r.w / 2);
  const dy = icon.top - d.top - (r.y + r.h / 2);
  animate(w.el);
  w.el.style.transform = `translate(${dx}px, ${dy}px) scale(0.08)`;
  w.el.classList.add("minimized");
  w.minimized = true;
  focusWin(topVisible());
}

function unminimize(w) {
  animate(w.el);
  w.el.style.transform = "";
  w.el.classList.remove("minimized");
  w.minimized = false;
  focusWin(w.app.id);
}

function setMaximized(w, on, withAnim = true) {
  if (withAnim) animate(w.el);
  if (on) {
    if (!w.maximized) w.restore = rectOf(w.el);
    // 收成標籤的(BeOS): 最大化時先展開
    w.el.classList.remove("bt-shaded");
    const a = area();
    place(w.el, { x: 0, y: 0, w: a.w, h: a.h });
  } else {
    place(w.el, clamp(w.restore));
  }
  w.maximized = on;
  w.el.classList.toggle("maximized", on);
  const btn = w.el.querySelector(".max");
  btn.innerHTML = on ? BTN.restore : BTN.max;
  btn.title = on ? "還原" : "最大化";
  saveGeom();
}

// ---- 拖曳 / 改大小 ----
function track(e, onMove, onEnd) {
  e.preventDefault();
  document.body.classList.add("dragging");
  const move = (ev) => onMove(ev);
  const up = () => {
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", up);
    document.body.classList.remove("dragging");
    onEnd && onEnd();
    saveGeom();
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
  // 觸控時瀏覽器接手(捲動、縮放)會送 pointercancel, 不會有 pointerup
  document.addEventListener("pointercancel", up);
}

function startDrag(w, e) {
  const sx = e.clientX;
  const sy = e.clientY;
  let start = rectOf(w.el);
  let moved = false;
  track(e, (ev) => {
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
    moved = true;
    // 拖曳最大化的視窗: 先還原, 讓滑鼠維持在標題列相對位置
    if (w.maximized) {
      const ratio = (sx - w.el.getBoundingClientRect().left) / w.el.offsetWidth;
      w.maximized = false;
      w.el.classList.remove("maximized");
      w.el.querySelector(".max").innerHTML = BTN.max;
      const r = { ...w.restore, x: sx - desktop.getBoundingClientRect().left - w.restore.w * ratio, y: 0 };
      place(w.el, r);
      start = r;
    }
    place(w.el, clamp({ ...start, x: start.x + dx, y: start.y + dy }));
  });
}

function startResize(w, e, dir) {
  e.stopPropagation();
  focusWin(w.app.id);
  const sx = e.clientX;
  const sy = e.clientY;
  const s = rectOf(w.el);
  const minW = 260;
  const minH = 160;
  const a = area();
  track(e, (ev) => {
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy;
    let { x, y, w: width, h } = s;
    if (dir.includes("e")) width = Math.min(Math.max(minW, s.w + dx), a.w - s.x);
    if (dir.includes("s")) h = Math.min(Math.max(minH, s.h + dy), a.h - s.y);
    if (dir.includes("w")) {
      width = Math.max(minW, s.w - dx);
      x = s.x + s.w - width;
    }
    if (dir.includes("n")) {
      h = Math.max(minH, s.h - dy);
      y = Math.max(0, s.y + s.h - h);
      h = s.y + s.h - y;
    }
    place(w.el, { x, y, w: width, h });
  });
}

// ---- 外觀: 系統 / 淺色 / 深色(只存在這個瀏覽器) ----
const THEME_KEY = "cng6.theme";
function getTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}
function setTheme(t) {
  try {
    if (t === "light" || t === "dark") localStorage.setItem(THEME_KEY, t);
    else localStorage.removeItem(THEME_KEY);
  } catch {
    /* 無法儲存時只在這次有效 */
  }
  applyScheme();
  syncThemeMenu();
  window.dispatchEvent(new CustomEvent("cng6-theme", { detail: getTheme() }));
}

// ---- 風格: 預設 / Ubuntu / macOS / Windows / Android / iOS(只存在這個瀏覽器) ----
// 樣式在 desktop-skins.css(<html data-skin="...">), 頁面一開始由 desktop.html 套用
const SKIN_KEY = "cng6.skin";
const SKINS = ["default", "ubuntu", "macos", "windows", "android", "ios", "win95", "winxp", "macos9", "aqua", "nextstep", "beos", "amiga", "synthwave", "eink"];
// 配色固定的風格: 不管外觀(系統 / 淺色 / 深色)設定, 但不改存起來的設定(換回其他風格時恢復)
const SKIN_SCHEME = {
  win95: "light",
  winxp: "light",
  macos9: "light",
  aqua: "light",
  nextstep: "light",
  beos: "light",
  amiga: "light",
  eink: "light",
  synthwave: "dark",
};
/** 實際套用的淺色 / 深色: 風格固定的優先, 否則照外觀設定 */
function applyScheme() {
  const t = SKIN_SCHEME[getSkin()] || getTheme();
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
function getSkin() {
  return SKINS.includes(document.documentElement.dataset.skin) ? document.documentElement.dataset.skin : "default";
}
function setSkin(s) {
  if (!SKINS.includes(s)) s = "default";
  if (s === "default") delete document.documentElement.dataset.skin;
  else document.documentElement.dataset.skin = s;
  try {
    if (s === "default") localStorage.removeItem(SKIN_KEY);
    else localStorage.setItem(SKIN_KEY, s);
  } catch {}
  applyScheme();
  // Dock 的方向、大小和桌面範圍都可能變了
  buildDock();
  refit();
  window.dispatchEvent(new CustomEvent("cng6-skin", { detail: s }));
}

const themeBtn = document.querySelector(".theme-btn");
const themeMenu = document.querySelector(".theme-menu");
function syncThemeMenu() {
  const t = getTheme();
  themeMenu.querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.theme === t)));
}
function toggleThemeMenu(open) {
  themeMenu.hidden = !open;
  themeBtn.setAttribute("aria-expanded", String(open));
}
themeBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleThemeMenu(themeMenu.hidden);
});
themeMenu.querySelectorAll("button").forEach((b) =>
  b.addEventListener("click", () => {
    setTheme(b.dataset.theme);
    toggleThemeMenu(false);
  }),
);
document.addEventListener("pointerdown", (e) => {
  if (!themeMenu.hidden && !e.target.closest(".theme-wrap")) toggleThemeMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !themeMenu.hidden) toggleThemeMenu(false);
});
syncThemeMenu();

// ---- 桌布: 定時檢查, 換桌布時淡入 ----
let wpUrl = null;
let wpFront = 0;
let wpInfo = null; // 最近一次的桌布資訊(刪除按鈕用)
async function refreshWallpaper() {
  let info;
  try {
    info = await (await fetch("/api/wallpaper", { cache: "no-store" })).json();
  } catch {
    return;
  }
  wpInfo = info;
  // 美化的動態桌布: 這個時段有指定的就用它
  const override = window.DesktopBeauty?.wallpaperOverride(info) || null;
  wpInfo.overridden = !!override;
  const url = override || info.url;
  if (url === wpUrl) return;
  wpUrl = url;
  const layers = document.querySelectorAll("#wallpaper .wp-layer");
  if (!url) {
    // 預設漸層: 圖片層全部淡出
    layers.forEach((l) => l.classList.remove("on"));
    window.dispatchEvent(new CustomEvent("cng6-wallpaper", { detail: null }));
    return;
  }
  // 圖片載入完成後再淡入, 不會看到一半的圖
  const img = new Image();
  img.onload = () => {
    if (wpUrl !== url) return;
    const next = layers[1 - wpFront];
    next.style.backgroundImage = `url("${url}")`;
    next.classList.add("on");
    layers[wpFront].classList.remove("on");
    wpFront = 1 - wpFront;
    window.dispatchEvent(new CustomEvent("cng6-wallpaper", { detail: url }));
  };
  img.src = url;
}
refreshWallpaper();
setInterval(() => {
  if (!document.hidden) refreshWallpaper();
}, 5000);

// ---- 桌布右上角的刪除按鈕: 滑鼠停在桌面空白處的右上角時出現 ----
const wpDel = document.createElement("button");
wpDel.className = "wp-delete";
wpDel.title = "刪除這張桌布";
wpDel.setAttribute("aria-label", "刪除這張桌布");
wpDel.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/></svg>`;
desktop.appendChild(wpDel);
const WP_HOT = { w: 160, h: 110 }; // 右上角感應範圍
function wpDeletable() {
  return wpInfo && wpInfo.url && !wpInfo.overridden && wpInfo.showing && wpInfo.showing !== "default";
}
desktop.addEventListener("pointermove", (e) => {
  const r = desktop.getBoundingClientRect();
  const inCorner = e.clientX > r.right - WP_HOT.w && e.clientY < r.top + WP_HOT.h;
  // 只有在桌面空白處(不是視窗上)才出現
  const onDesktop = e.target === desktop || e.target === wpDel || wpDel.contains(e.target);
  wpDel.classList.toggle("show", inCorner && onDesktop && wpDeletable());
});
desktop.addEventListener("pointerleave", () => wpDel.classList.remove("show"));
wpDel.addEventListener("click", async () => {
  if (!wpDeletable()) return;
  const name = wpInfo.showing;
  if (!confirm(`刪除這張桌布?\n\n${name}\n\n檔案會從桌布資料夾移除。`)) return;
  wpDel.classList.remove("show");
  // 先換到下一張(沒有其他圖片時換回預設), 再刪除檔案
  const others = (wpInfo.list || []).filter((w) => w.name !== name);
  await Apps.exec(others.length ? "/wallpaper next" : "/wallpaper set default");
  try {
    const r = await fetch(`/api/wallpaper/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (!r.ok) throw new Error(await r.text());
  } catch (e) {
    alert(`刪除失敗: ${e.message}`);
  }
  refreshWallpaper();
});

// ---- 上一頁: 不離開網站, 改成在最上層的視窗裡回上一步 ----
// 滑鼠的上一頁鍵、Alt+←、觸控板往回滑都會讓瀏覽器回上一頁(整個桌面就不見了)。
// 改成按最上層視窗裡「上一頁」的按鈕(App 用 data-edge-back 標出來, 和手機的邊緣返回一樣),
// 例如檔案 App 回到上一個資料夾、郵件從信回到列表; 沒有可以回的就什麼都不做。
function windowBack() {
  const id = topVisible();
  const w = id && wins.get(id);
  if (!w) return;
  // 最後一個正在顯示、可以按的(例如預覽的關閉鈕在資料夾的上一頁之後)
  const btn = [...w.el.querySelectorAll("[data-edge-back]")].filter((b) => !b.disabled && b.getClientRects().length).pop();
  btn?.click();
}
let lastBack = 0;
function doBack() {
  // 滑鼠側鍵擋不下來的瀏覽器會再來一次 popstate, 不要回兩步
  if (Date.now() - lastBack < 600) return;
  lastBack = Date.now();
  windowBack();
}
// 滑鼠側鍵: 在 mouseup 擋下瀏覽器的上一頁 / 下一頁(Chrome、Edge 可以)
window.addEventListener("mouseup", (e) => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  if (e.button === 3) doBack();
});
// 其他方式(鍵盤、手勢、擋不下來的瀏覽器): 多放一筆歷史紀錄, 回上一頁時只是回到這一筆, 再補回去。
// 要在使用者操作時才放(沒有操作就新增的紀錄, 瀏覽器的上一頁會直接跳過)
let trapped = false;
function trap() {
  if (trapped) return;
  trapped = true;
  history.pushState({ cng6: "trap" }, "");
}
window.addEventListener("pointerdown", trap, true);
window.addEventListener("keydown", trap, true);
window.addEventListener("popstate", () => {
  if (!trapped) return;
  history.pushState({ cng6: "trap" }, "");
  doBack();
});

// ---- 給其他程式用的介面 ----
window.Desktop = {
  refreshWallpaper,
  getTheme,
  setTheme,
  getSkin,
  setSkin,
  /** 開啟(或還原)視窗; focus: false 時不搶走目前視窗的 focus */
  open(id, { focus = true } = {}) {
    const app = id === "about" ? ABOUT_APP : APPS.find((a) => a.id === id);
    if (!app) return;
    const prev = topVisible();
    const w = wins.get(id);
    if (!w) openApp(app);
    else if (w.minimized) unminimize(w);
    else if (focus) focusWin(id);
    if (!focus && prev && prev !== id) focusWin(prev);
  },
};

// ---- Dock(從 plugin 清單產生) ----
// App 太多時: 圖示自動縮小; 縮到最小還放不下, 其餘收進「所有 App」面板。
// 使用者可以在面板裡選哪些 App 放在 Dock(存在伺服器)。
// 群組: 自己取名、挑幾個 App 放進去, 可以選要不要放在 Dock(像資料夾, 點了在上方列出 App);
// 「群組裡的 App 不另外放在 Dock」打開時, 那些 App 只在群組裡(執行中的還是會出現)
// Dock 的設定(群組、順序、不放在 Dock 的 App)存在伺服器上(/api/desktop/dock), 不同的瀏覽器看到的一樣;
// 切回這個分頁時重新讀, 別的瀏覽器改了就更新
// 順序: 在 Dock 上拖曳圖示排的(App id 或 group:<id>); 沒排過的照原本的順序放在後面
let dockOrder = [];
// 圖示大小上下限: 風格可以用 CSS 變數 --dock-max / --dock-min 改(例如 Windows 的工作列比較小)
const cssPx = (name, def) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)) || def;
let dockHidden = new Set();
/** 群組: [{ id, name, apps: [App id], dock: 放在 Dock, solo: 群組裡的 App 不另外放在 Dock, icon }] */
let groups = [];
let dockVersion = 0;
try {
  // 以前存在各個瀏覽器裡的, 不要了
  for (const k of ["cng6.dock.groups", "cng6.dock.order", "cng6.dock.hidden"]) localStorage.removeItem(k);
} catch {}

let dockSaving = Promise.resolve();
function saveDock() {
  const body = JSON.stringify({ groups, order: dockOrder, hidden: [...dockHidden] });
  dockSaving = dockSaving
    .then(() => fetch("/api/desktop/dock", { method: "PUT", headers: { "content-type": "application/json" }, body }))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
    .then((v) => (dockVersion = v.version))
    .catch(() => {});
}

async function loadDock() {
  try {
    await dockSaving;
    const r = await fetch("/api/desktop/dock");
    if (!r.ok) return;
    const v = await r.json();
    if (v.version === dockVersion) return;
    dockVersion = v.version;
    groups = (v.groups || []).filter((g) => g && g.id && Array.isArray(g.apps));
    dockOrder = (v.order || []).filter((x) => typeof x === "string");
    dockHidden = new Set((v.hidden || []).filter((x) => typeof x === "string"));
    if (launcherGroup && !groups.some((g) => g.id === launcherGroup)) launcherGroup = null;
    buildDock();
    if (launcher && !launcher.hidden) paintLauncher();
    iconOldGroups();
  } catch {}
}
document.addEventListener("visibilitychange", () => !document.hidden && loadDock());
window.addEventListener("focus", () => loadDock());

/** 群組裡現在有的 App(plugin 拿掉了就不列) */
const groupApps = (g) => g.apps.map((id) => APPS.find((a) => a.id === id)).filter(Boolean);

function dockItemOf(id) {
  return dock.querySelector(`.dock-item[data-app="${CSS.escape(id)}"]`);
}

/** App 在 Dock 上的位置: 它自己的圖示, 沒有時用放它的群組 */
function dockAnchorOf(id) {
  const g = groups.find((g) => g.dock && g.apps.includes(id));
  return dockItemOf(id) || (g && dockItemOf(`group:${g.id}`)) || dock;
}

function dockClick(app) {
  const w = wins.get(app.id);
  if (!w) openApp(app);
  else if (w.minimized) unminimize(w);
  else if (topVisible() === app.id) minimize(w);
  else focusWin(app.id);
}

function dockButton(id, title, iconEl, onClick) {
  const item = document.createElement("button");
  item.className = "dock-item";
  item.dataset.app = id;
  item.setAttribute("aria-label", title);
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = title;
  const dot = document.createElement("span");
  dot.className = "dot";
  item.append(label, iconEl, dot);
  item.addEventListener("click", onClick);
  return item;
}

/** 決定 Dock 上放哪些 App 與圖示大小 */
function dockLayout() {
  const shownGroups = groups.filter((g) => g.dock && groupApps(g).length);
  const grouped = new Set(shownGroups.filter((g) => g.solo).flatMap((g) => g.apps));
  const want = APPS.filter((a) => wins.has(a.id) || (!dockHidden.has(a.id) && !grouped.has(a.id)));
  const DOCK_MAX = cssPx("--dock-max", 52);
  const DOCK_MIN = cssPx("--dock-min", 38);
  // 直的 Dock(Ubuntu)看高度; --dock-reserve: 同一列上要留給其他東西的空間(Windows 工作列兩邊)
  const vertical = getComputedStyle(dock).flexDirection === "column";
  const avail = (vertical ? window.innerHeight - cssPx("--menubar-h", 28) : window.innerWidth) - 28 - cssPx("--dock-reserve", 0);
  const slot = (size) => size * 1.2; // 圖示 + 間距
  const n = want.length + shownGroups.length + 1; // + 「所有 App」
  const size = Math.max(DOCK_MIN, Math.min(DOCK_MAX, Math.floor(avail / n / 1.2)));
  const cap = Math.max(1, Math.floor(avail / slot(size)) - 1 - shownGroups.length);
  if (want.length <= cap) return { size, items: ordered(want, shownGroups) };
  // 放不下: 執行中的優先, 其餘依原本順序補滿
  const keep = new Set(
    want
      .filter((a) => wins.has(a.id))
      .slice(0, cap)
      .map((a) => a.id),
  );
  for (const a of want) {
    if (keep.size >= cap) break;
    keep.add(a.id);
  }
  return { size, items: ordered(want.filter((a) => keep.has(a.id)), shownGroups) };
}

/** Dock 上的東西照使用者排的順序: [{ key, app } | { key, group }] */
function ordered(apps, gs) {
  const items = [...apps.map((app) => ({ key: app.id, app })), ...gs.map((group) => ({ key: `group:${group.id}`, group }))];
  const rank = (k) => {
    const i = dockOrder.indexOf(k);
    return i < 0 ? Infinity : i;
  };
  return items.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x.key) - rank(b.x.key) || a.i - b.i).map((e) => e.x);
}

/** 群組的圖示: 依名稱挑的圖示(g.icon); 沒有(使用者選「App 小圖」)就是前四個 App 的小圖示排成 2×2 */
function groupIcon(g) {
  if (g.icon && GROUP_ICONS[g.icon.name]) return glyphIcon(g.icon.name, g.icon.color, "app-icon dock-group-glyph");
  const el = document.createElement("span");
  el.className = "app-icon dock-group-icon";
  for (const a of groupApps(g).slice(0, 4)) el.appendChild(Apps.icon(a.icon, a.color, "dg-mini"));
  el.insertAdjacentHTML("beforeend", `<span class="gi-ring"></span>`);
  return el;
}

// ---- 群組圖示: 從內建的圖示庫(desktop-group-icons.js, Lucide)依群組名稱挑 ----
// g.icon = { name, color, auto }: auto = 自動挑的(改名稱會重挑); 自己挑過就不動; null = 用 App 小圖
// 先用中文關鍵字比對(馬上有), 再問 AI(有設定的話)挑更合適的; AI 回 5 個候選, 「換一個」輪流換
const GI_COLORS = Object.keys(Apps.COLORS);

function glyphIcon(name, color, cls) {
  const el = document.createElement("span");
  el.className = cls;
  const [a, b] = Apps.COLORS[color] || Apps.COLORS.gray;
  el.style.background = `linear-gradient(180deg, ${a}, ${b})`;
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${GROUP_ICONS[name]?.[0] || ""}</svg>`;
  if (cls.includes("dock-group-glyph")) el.insertAdjacentHTML("beforeend", `<span class="gi-ring"></span>`);
  return el;
}

/** 名稱(中文或英文)跟圖示關鍵字比對, 分數高的在前 */
function guessIcons(text) {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/[\s,，、/]+/).filter((w) => w.length >= 2);
  const scored = [];
  for (const [name, [, zh, tags]] of Object.entries(GROUP_ICONS)) {
    let score = 0;
    for (const k of zh.split(" ")) {
      if (q.includes(k.toLowerCase())) score += k.length * 3;
      else if (q.length >= 2 && k.includes(q)) score += q.length;
    }
    for (const w of words) {
      if (name === w || name.split("-").includes(w)) score += 6;
      else if (/^[a-z]/.test(w) && ` ${tags} `.includes(` ${w} `)) score += 3;
    }
    if (score) scored.push([score, name]);
  }
  return scored.sort((a, b) => b[0] - a[0]).map((x) => x[1]);
}

/** 沒有 AI 時的底色: 同一個名稱固定同一個顏色 */
function nameColor(text) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.codePointAt(0)) >>> 0;
  const pick = GI_COLORS.filter((c) => c !== "gray" && c !== "dark");
  return pick[h % pick.length];
}

/** 請 AI 從圖示庫挑: { icons: [最合適的在前], color } */
async function aiIcons(name, apps) {
  const prompt = [
    "為桌面 Dock 上的一個 App 群組挑圖示。",
    `群組名稱:「${name}」`,
    apps.length ? `群組裡的 App: ${apps.join("、")}` : "",
    "依名稱的意思(App 只是參考), 從下面的圖示名稱挑 5 個最能代表這個群組的, 最合適的放第一個; 再從底色挑一個適合的。只能用清單裡的名稱。",
    `圖示: ${Object.keys(GROUP_ICONS).join(", ")}`,
    `底色: ${GI_COLORS.join(", ")}`,
    '回傳 JSON: {"icons": ["..."], "color": "..."}',
  ]
    .filter(Boolean)
    .join("\n");
  const r = await fetch("/api/ai/json", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parts: [{ text: prompt }] }),
  });
  if (!r.ok) throw new Error(await r.text());
  const v = await r.json();
  const icons = (Array.isArray(v.icons) ? v.icons : []).filter((n) => typeof n === "string" && GROUP_ICONS[n]);
  if (!icons.length) throw new Error("AI 沒有挑到圖示");
  return { icons: [...new Set(icons)], color: GI_COLORS.includes(v.color) ? v.color : null };
}

/** 依名稱自動挑(先關鍵字, 再 AI); onChange(icon, cands, busy) 每次有結果就呼叫 */
async function autoIcon(name, apps, onChange) {
  const cands = guessIcons(name);
  const color = nameColor(name);
  onChange({ name: cands[0] || "folder", color, auto: true }, cands, true);
  try {
    const ai = await aiIcons(name, apps);
    const all = [...ai.icons, ...cands.filter((c) => !ai.icons.includes(c))];
    onChange({ name: all[0], color: ai.color || color, auto: true }, all, false);
  } catch {
    onChange(null, cands, false);
  }
}

/** 以前建的群組還沒有圖示: 依名稱挑一次(App 清單讀到之後) */
function iconOldGroups() {
  for (const g of groups.filter((g) => g.icon === undefined)) {
    autoIcon(g.name, groupApps(g).map((a) => a.title), (icon) => {
      if (!icon || (g.icon && !g.icon.auto)) return;
      g.icon = icon;
      saveDock();
      buildDock();
    });
  }
}

function buildDock() {
  const { size, items } = dockLayout();
  dock.style.setProperty("--dock-icon", `${size}px`);
  dock.replaceChildren();
  for (const { app, group: g } of items) {
    let item;
    if (app) {
      item = dockButton(app.id, app.title, Apps.icon(app.icon, app.color), () => dockClick(app));
      if (wins.has(app.id)) item.classList.add("running");
    } else {
      item = dockButton(`group:${g.id}`, g.name, groupIcon(g), (e) => {
        e.stopPropagation();
        toggleGroupPop(g, item);
      });
      item.classList.add("dock-group");
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        // 觸控按住是拖曳排順序, 不要打開編輯(會跳出鍵盤); 平板改從「所有 App」的群組編輯
        if (touchHeld) return;
        editGroup(g);
      });
    }
    dockDraggable(item);
    dock.appendChild(item);
  }
  const all = document.createElement("span");
  all.className = "app-icon dock-all-icon";
  all.innerHTML = `<svg viewBox="0 0 24 24" fill="#fff"><circle cx="6" cy="6" r="2"/><circle cx="12" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="18" cy="12" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="12" cy="18" r="2"/><circle cx="18" cy="18" r="2"/></svg>`;
  const allBtn = dockButton("__all", "所有 App", all, (e) => {
    e.stopPropagation();
    toggleLauncher();
  });
  allBtn.classList.add("dock-all");
  dock.appendChild(allBtn);
  if (launcher && !launcher.hidden) paintLauncher();
  if (groupPop && !groupPop.hidden) {
    const g = groups.find((x) => x.id === groupPop.dataset.group);
    const item = g && dockItemOf(`group:${g.id}`);
    if (item) paintGroupPop(g, item);
    else groupPop.hidden = true;
  }
}

// ---- 拖曳 Dock 圖示排順序 ----
let dragKey = null;

function dockDropSide(item, e) {
  const r = item.getBoundingClientRect();
  const vertical = getComputedStyle(dock).flexDirection === "column";
  return vertical ? (e.clientY < r.top + r.height / 2 ? "before" : "after") : e.clientX < r.left + r.width / 2 ? "before" : "after";
}

function clearDropMarks() {
  dock.querySelectorAll(".drop-before, .drop-after").forEach((x) => x.classList.remove("drop-before", "drop-after"));
}

/** 把 key 移到 target 的前面或後面, 記住順序 */
function moveDockItem(key, target, side) {
  // 現在 Dock 上的順序, 把拖的那個移到放下的位置
  const keys = [...dock.querySelectorAll(".dock-item:not(.dock-all)")].map((x) => x.dataset.app).filter((k) => k !== key);
  keys.splice(keys.indexOf(target) + (side === "after" ? 1 : 0), 0, key);
  // 不在 Dock 上的(隱藏的、放不下的)保留原本排的順序, 接在後面
  dockOrder = [...keys, ...dockOrder.filter((k) => !keys.includes(k))];
  saveDock();
  buildDock();
}

// 觸控(平板): HTML5 拖放用不了, 按住 0.4 秒後跟著手指拖; 按住時不要跳出選單或鍵盤
let touchHeld = false;
const HOLD_MS = 400;

function dockTouchDrag(item) {
  let timer = 0;
  let start = null;
  let dragging = false;
  let target = null;
  let side = "before";
  const reset = () => {
    clearTimeout(timer);
    timer = 0;
    start = null;
    item.style.transform = "";
    item.classList.remove("touch-dragging");
    clearDropMarks();
    if (dragging) setTimeout(() => (touchHeld = false), 400);
    else touchHeld = false;
    dragging = false;
    target = null;
  };
  item.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    reset();
    start = [e.clientX, e.clientY];
    touchHeld = true;
    const id = e.pointerId;
    timer = setTimeout(() => {
      timer = 0;
      dragging = true;
      // 鍵盤收起來(例如視窗裡的輸入框剛好有焦點)
      document.activeElement?.blur?.();
      navigator.vibrate?.(15);
      try {
        item.setPointerCapture(id);
      } catch {}
      item.classList.add("touch-dragging");
      if (groupPop) groupPop.hidden = true;
    }, HOLD_MS);
  });
  item.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = e.clientX - start[0];
    const dy = e.clientY - start[1];
    if (!dragging) {
      // 還沒按滿就移動: 不是要拖
      if (Math.hypot(dx, dy) > 10) reset();
      return;
    }
    e.preventDefault();
    item.style.transform = `translate(${dx}px, ${dy}px)`;
    // 手指下面是哪一個(拖的那個不算)
    const under = document
      .elementsFromPoint(e.clientX, e.clientY)
      .map((x) => x.closest?.(".dock-item"))
      .find((x) => x && x !== item && !x.classList.contains("dock-all") && dock.contains(x));
    clearDropMarks();
    target = under || null;
    if (target) {
      side = dockDropSide(target, e);
      target.classList.add(`drop-${side}`);
    }
  });
  item.addEventListener("pointerup", () => {
    if (dragging && target) {
      const [key, to, s] = [item.dataset.app, target.dataset.app, side];
      reset();
      moveDockItem(key, to, s);
      return;
    }
    reset();
  });
  item.addEventListener("pointercancel", reset);
  // 拖完放開後的 click 不算(不要打開 App)
  item.addEventListener(
    "click",
    (e) => {
      if (!touchHeld) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    true,
  );
  item.addEventListener("contextmenu", (e) => touchHeld && e.preventDefault());
}

function dockDraggable(item) {
  dockTouchDrag(item);
  // 滑鼠: HTML5 拖放(平板上按住會變成系統的拖放, 不要)
  item.draggable = matchMedia("(pointer: fine)").matches;
  item.addEventListener("dragstart", (e) => {
    dragKey = item.dataset.app;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragKey);
    item.classList.add("dragging");
    if (groupPop) groupPop.hidden = true;
  });
  item.addEventListener("dragend", () => {
    dragKey = null;
    item.classList.remove("dragging");
    clearDropMarks();
  });
  item.addEventListener("dragover", (e) => {
    if (!dragKey || dragKey === item.dataset.app) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearDropMarks();
    item.classList.add(`drop-${dockDropSide(item, e)}`);
  });
  item.addEventListener("drop", (e) => {
    if (!dragKey || dragKey === item.dataset.app) return;
    e.preventDefault();
    const key = dragKey;
    dragKey = null;
    moveDockItem(key, item.dataset.app, dockDropSide(item, e));
  });
}

// ---- 所有 App 面板 ----
let launcher = null;
let launcherEdit = false;
/** 面板裡打開的群組(只列它的 App) */
let launcherGroup = null;

function toggleLauncher(open) {
  if (!launcher) makeLauncher();
  const show = open ?? launcher.hidden;
  launcher.hidden = !show;
  dockItemOf("__all")?.classList.toggle("running", show);
  if (show) {
    launcherEdit = false;
    launcherGroup = null;
    launcher.querySelector(".lp-search").value = "";
    paintLauncher();
    if (matchMedia("(hover: hover)").matches) launcher.querySelector(".lp-search").focus();
  }
}

function makeLauncher() {
  launcher = document.createElement("div");
  launcher.id = "launcher";
  launcher.hidden = true;
  launcher.innerHTML = `
    <div class="lp-head">
      <input class="lp-search" type="search" placeholder="搜尋 App" autocomplete="off">
      <button class="lp-edit lp-new-group" type="button" title="自己取名、挑幾個 App 放在一起">＋ 群組</button>
      <button class="lp-edit lp-edit-dock" type="button">編輯 Dock</button>
    </div>
    <div class="lp-hint" hidden>點選 App 決定要不要放在 Dock(打勾的會顯示)。執行中的 App 一定會出現在 Dock。</div>
    <div class="lp-grid"></div>`;
  document.body.appendChild(launcher);
  const search = launcher.querySelector(".lp-search");
  search.addEventListener("input", paintLauncher);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter") launcher.querySelector(".lp-tile")?.click();
  });
  launcher.querySelector(".lp-edit-dock").addEventListener("click", () => {
    launcherEdit = !launcherEdit;
    launcherGroup = null;
    paintLauncher();
  });
  launcher.querySelector(".lp-new-group").addEventListener("click", () => editGroup(null));
  document.addEventListener("pointerdown", (e) => {
    if (!launcher.hidden && !launcher.contains(e.target) && !e.target.closest(".dock-all, #dock-group-edit")) toggleLauncher(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !launcher.hidden) toggleLauncher(false);
  });
}

function paintLauncher() {
  const q = launcher.querySelector(".lp-search").value.trim().toLowerCase();
  launcher.classList.toggle("editing", launcherEdit);
  launcher.querySelector(".lp-edit-dock").textContent = launcherEdit ? "完成" : "編輯 Dock";
  launcher.querySelector(".lp-hint").hidden = !launcherEdit;
  const grid = launcher.querySelector(".lp-grid");
  grid.replaceChildren();
  const g0 = launcherGroup && groups.find((g) => g.id === launcherGroup);
  if (g0) {
    // 打開的群組: 返回、群組名稱、編輯
    const head = document.createElement("div");
    head.className = "lp-group-head";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "lp-edit";
    back.textContent = "‹ 所有 App";
    back.onclick = () => {
      launcherGroup = null;
      paintLauncher();
    };
    const name = document.createElement("b");
    name.textContent = g0.name;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "lp-edit";
    edit.textContent = "編輯群組";
    edit.onclick = () => editGroup(g0);
    head.append(back, name, edit);
    grid.appendChild(head);
  } else if (!launcherEdit) {
    // 群組放在最前面
    for (const g of groups) {
      if (q && !g.name.toLowerCase().includes(q)) continue;
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "lp-tile lp-group";
      tile.title = `${groupApps(g).length} 個 App${g.dock ? " · 在 Dock 上" : ""}(右鍵編輯)`;
      const name = document.createElement("span");
      name.className = "lp-name";
      name.textContent = g.name;
      tile.append(groupIcon(g), name);
      tile.onclick = () => {
        launcherGroup = g.id;
        launcher.querySelector(".lp-search").value = "";
        paintLauncher();
      };
      tile.oncontextmenu = (e) => {
        e.preventDefault();
        editGroup(g);
      };
      grid.appendChild(tile);
    }
  }
  for (const app of g0 ? groupApps(g0) : APPS) {
    if (q && !app.title.toLowerCase().includes(q) && !app.id.includes(q)) continue;
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "lp-tile";
    const name = document.createElement("span");
    name.className = "lp-name";
    name.textContent = app.title;
    tile.append(Apps.icon(app.icon, app.color), name);
    if (wins.has(app.id)) tile.classList.add("running");
    if (launcherEdit) {
      const pinned = !dockHidden.has(app.id);
      const mark = document.createElement("span");
      mark.className = "lp-mark" + (pinned ? " on" : "");
      mark.textContent = pinned ? "✓" : "";
      tile.appendChild(mark);
    }
    tile.addEventListener("click", () => {
      if (launcherEdit) {
        if (dockHidden.has(app.id)) dockHidden.delete(app.id);
        else dockHidden.add(app.id);
        saveDock();
        buildDock();
        return;
      }
      toggleLauncher(false);
      window.DeskNav.openApp(app.id);
    });
    grid.appendChild(tile);
  }
  if (!grid.querySelector(".lp-tile")) {
    const empty = document.createElement("div");
    empty.className = "lp-empty";
    empty.textContent = g0 ? "群組裡沒有 App, 按「編輯群組」加進來" : "找不到 App";
    grid.appendChild(empty);
  }
}

// ---- Dock 上的群組: 點了在上方列出 App ----
let groupPop = null;

function toggleGroupPop(g, item) {
  if (!groupPop) {
    groupPop = document.createElement("div");
    groupPop.id = "dock-group-pop";
    groupPop.hidden = true;
    document.body.appendChild(groupPop);
    document.addEventListener("pointerdown", (e) => {
      if (!groupPop.hidden && !groupPop.contains(e.target) && !e.target.closest(".dock-group")) groupPop.hidden = true;
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") groupPop.hidden = true;
    });
  }
  if (!groupPop.hidden && groupPop.dataset.group === g.id) {
    groupPop.hidden = true;
    return;
  }
  if (launcher) toggleLauncher(false);
  paintGroupPop(g, item);
}

function paintGroupPop(g, item) {
  groupPop.dataset.group = g.id;
  groupPop.replaceChildren();
  const head = document.createElement("div");
  head.className = "dgp-head";
  const name = document.createElement("b");
  name.textContent = g.name;
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "lp-edit";
  edit.textContent = "編輯";
  edit.onclick = () => {
    groupPop.hidden = true;
    editGroup(g);
  };
  head.append(name, edit);
  const grid = document.createElement("div");
  grid.className = "dgp-grid";
  for (const app of groupApps(g)) {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "lp-tile";
    if (wins.has(app.id)) tile.classList.add("running");
    const n = document.createElement("span");
    n.className = "lp-name";
    n.textContent = app.title;
    tile.append(Apps.icon(app.icon, app.color), n);
    tile.onclick = () => {
      groupPop.hidden = true;
      window.DeskNav.openApp(app.id);
    };
    grid.appendChild(tile);
  }
  groupPop.append(head, grid);
  const cols = Math.min(4, Math.max(2, Math.ceil(Math.sqrt(groupApps(g).length))));
  groupPop.style.setProperty("--dgp-cols", cols);
  groupPop.hidden = false;
  // 放在群組圖示旁邊: 直的 Dock 放右邊, 橫的放上面
  const r = item.getBoundingClientRect();
  const p = groupPop.getBoundingClientRect();
  const vertical = getComputedStyle(dock).flexDirection === "column";
  const clampX = (x) => Math.max(8, Math.min(window.innerWidth - p.width - 8, x));
  const clampY = (y) => Math.max(cssPx("--menubar-h", 28) + 8, Math.min(window.innerHeight - p.height - 8, y));
  if (vertical) {
    // 直的 Dock: 在左邊(Ubuntu)就放右邊, 在右邊(BeOS、NeXT)就放左邊
    const onRight = r.left + r.width / 2 > window.innerWidth / 2;
    groupPop.style.left = `${clampX(onRight ? r.left - p.width - 10 : r.right + 10)}px`;
    groupPop.style.top = `${clampY(r.top + r.height / 2 - p.height / 2)}px`;
  } else if (r.top > window.innerHeight / 2) {
    groupPop.style.left = `${clampX(r.left + r.width / 2 - p.width / 2)}px`;
    groupPop.style.top = `${clampY(r.top - p.height - 12)}px`;
  } else {
    groupPop.style.left = `${clampX(r.left + r.width / 2 - p.width / 2)}px`;
    groupPop.style.top = `${clampY(r.bottom + 12)}px`;
  }
}

// ---- 新增 / 編輯群組 ----
function editGroup(g) {
  const isNew = !g;
  const draft = g ? { ...g, apps: [...g.apps] } : { id: Math.random().toString(36).slice(2, 10), name: "", apps: [], dock: true, solo: true };
  document.getElementById("dock-group-edit")?.remove();
  const box = document.createElement("div");
  box.id = "dock-group-edit";
  box.innerHTML = `
    <div class="dge-card" role="dialog" aria-label="${isNew ? "新增群組" : "編輯群組"}">
      <h3>${isNew ? "新增群組" : "編輯群組"}</h3>
      <div class="dge-head">
        <button type="button" class="dge-icon" title="換一個圖示"></button>
        <div class="dge-head-main">
          <input class="lp-search dge-name" placeholder="群組名稱, 例如「家裡」「工作」" maxlength="30">
          <div class="dge-icon-bar">
            <span class="dge-icon-note"></span>
            <button type="button" class="dge-ib dge-next">換一個</button>
            <button type="button" class="dge-ib dge-pick">挑圖示…</button>
            <button type="button" class="dge-ib dge-mini">App 小圖</button>
            <button type="button" class="dge-ib dge-auto">依名稱自動</button>
          </div>
        </div>
      </div>
      <div class="dge-picker" hidden>
        <input class="lp-search dge-psearch" placeholder="搜尋圖示(中文或英文)">
        <div class="dge-colors"></div>
        <div class="dge-pgrid"></div>
      </div>
      <label class="dge-check"><input type="checkbox" class="dge-dock"> 放在 Dock 上</label>
      <label class="dge-check"><input type="checkbox" class="dge-solo"> 群組裡的 App 不另外放在 Dock(執行中的還是會出現)</label>
      <div class="dge-sub">點選要放進群組的 App(<span class="dge-n"></span>)</div>
      <div class="lp-grid dge-grid"></div>
      <div class="dge-foot">
        ${isNew ? "" : `<button type="button" class="lp-edit dge-del">刪除群組</button>`}
        <span></span>
        <button type="button" class="lp-edit dge-cancel">取消</button>
        <button type="button" class="lp-edit dge-ok">${isNew ? "建立" : "儲存"}</button>
      </div>
    </div>`;
  document.body.appendChild(box);
  const $ = (sel) => box.querySelector(sel);
  const name = $(".dge-name");
  name.value = draft.name;
  $(".dge-dock").checked = draft.dock;
  $(".dge-solo").checked = draft.solo;
  const syncSolo = () => {
    $(".dge-solo").disabled = !$(".dge-dock").checked;
    $(".dge-solo").parentElement.classList.toggle("off", !$(".dge-dock").checked);
  };
  $(".dge-dock").onchange = syncSolo;
  syncSolo();

  // ---- 圖示 ----
  let cands = []; // 自動挑的候選(「換一個」輪流)
  let busy = false;
  let reqId = 0;
  let saved = false; // 按了建立 / 儲存: 之後 AI 才回來的結果直接存
  let autoFor = draft.icon?.auto ? draft.name : null; // 自動圖示是依哪個名稱挑的
  let nameTimer = 0;
  const appTitles = () => draft.apps.map((id) => APPS.find((a) => a.id === id)?.title).filter(Boolean);
  const paintIcon = () => {
    const ic = draft.icon;
    $(".dge-icon").replaceChildren(groupIcon({ ...draft, icon: ic && GROUP_ICONS[ic.name] ? ic : null }));
    $(".dge-icon-note").textContent =
      ic === null ? "用 App 小圖" : busy ? "AI 挑選中…" : !ic ? "輸入名稱後自動挑選圖示" : ic.auto ? "依名稱自動挑選" : "自己挑的";
    $(".dge-auto").hidden = !!(ic && ic.auto) || (ic === undefined);
    $(".dge-mini").hidden = ic === null;
    $(".dge-next").hidden = ic === null;
    if (!$(".dge-picker").hidden) paintPicker();
  };
  const runAuto = () => {
    const text = name.value.trim();
    const id = ++reqId;
    if (!text) {
      cands = [];
      busy = false;
      draft.icon = undefined;
      paintIcon();
      return;
    }
    autoFor = text;
    autoIcon(text, appTitles(), (icon, list, b) => {
      if (id !== reqId || (draft.icon && !draft.icon.auto) || draft.icon === null) return;
      cands = list;
      busy = b;
      if (icon) draft.icon = icon;
      paintIcon();
      if (saved && icon) {
        saveDock();
        buildDock();
      }
    });
  };
  name.addEventListener("input", () => {
    name.classList.remove("bad");
    if (draft.icon === undefined || draft.icon?.auto) {
      clearTimeout(nameTimer);
      nameTimer = setTimeout(runAuto, 600);
    }
  });
  const next = () => {
    const cur = draft.icon?.name;
    let list = cands.length ? cands : guessIcons(name.value);
    if (list.length < 2) list = [...list, ...Object.keys(GROUP_ICONS).filter((n) => !list.includes(n))];
    const i = list.indexOf(cur);
    draft.icon = { name: list[(i + 1) % list.length], color: draft.icon?.color || nameColor(name.value), auto: false };
    paintIcon();
  };
  $(".dge-icon").onclick = next;
  $(".dge-next").onclick = next;
  $(".dge-mini").onclick = () => {
    reqId++;
    busy = false;
    draft.icon = null;
    paintIcon();
  };
  $(".dge-auto").onclick = () => {
    draft.icon = undefined;
    runAuto();
  };
  $(".dge-pick").onclick = () => {
    const p = $(".dge-picker");
    p.hidden = !p.hidden;
    if (!p.hidden) {
      paintPicker();
      $(".dge-psearch").focus();
    }
  };
  const paintPicker = () => {
    const color = draft.icon?.color || nameColor(name.value);
    const colors = $(".dge-colors");
    colors.replaceChildren();
    for (const c of GI_COLORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dge-color" + (c === color ? " on" : "");
      b.title = c;
      const [x, y] = Apps.COLORS[c];
      b.style.background = `linear-gradient(180deg, ${x}, ${y})`;
      b.onclick = () => {
        draft.icon = { name: draft.icon?.name || cands[0] || "folder", color: c, auto: false };
        paintIcon();
      };
      colors.appendChild(b);
    }
    const q = $(".dge-psearch").value.trim();
    const names = q ? guessIcons(q) : [...new Set([...cands, ...Object.keys(GROUP_ICONS)])];
    const grid = $(".dge-pgrid");
    grid.replaceChildren();
    for (const n of names) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dge-pi" + (draft.icon?.name === n ? " on" : "");
      b.title = `${n}: ${GROUP_ICONS[n][1]}`;
      b.appendChild(glyphIcon(n, color, "dge-pglyph"));
      b.onclick = () => {
        reqId++;
        busy = false;
        draft.icon = { name: n, color, auto: false };
        paintIcon();
      };
      grid.appendChild(b);
    }
    if (!names.length) grid.innerHTML = `<div class="lp-empty">找不到, 換個說法試試(例如「錢」「旅行」「music」)</div>`;
  };
  $(".dge-psearch").addEventListener("input", paintPicker);
  paintIcon();
  const paint = () => {
    const grid = $(".dge-grid");
    grid.replaceChildren();
    for (const app of APPS) {
      const on = draft.apps.includes(app.id);
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "lp-tile";
      const n = document.createElement("span");
      n.className = "lp-name";
      n.textContent = app.title;
      const mark = document.createElement("span");
      mark.className = "lp-mark" + (on ? " on" : "");
      mark.textContent = on ? "✓" : "";
      tile.append(Apps.icon(app.icon, app.color), n, mark);
      tile.onclick = () => {
        if (on) draft.apps = draft.apps.filter((id) => id !== app.id);
        else draft.apps.push(app.id);
        paint();
      };
      grid.appendChild(tile);
    }
    $(".dge-n").textContent = draft.apps.length ? `已選 ${draft.apps.length} 個` : "還沒選";
  };
  paint();
  const close = () => {
    clearTimeout(nameTimer);
    if (!saved) reqId++; // 取消了: 還在問的 AI 結果不要了
    box.remove();
  };
  $(".dge-cancel").onclick = close;
  box.addEventListener("pointerdown", (e) => {
    if (e.target === box) close();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  });
  $(".dge-ok").onclick = () => {
    draft.name = name.value.trim();
    if (!draft.name) {
      name.focus();
      name.classList.add("bad");
      return;
    }
    draft.dock = $(".dge-dock").checked;
    draft.solo = $(".dge-solo").checked;
    saved = true;
    // 名稱剛打完就按建立(還沒挑): 先用關鍵字的, AI 的結果回來再換(runAuto 會存)
    if (draft.icon === undefined || (draft.icon.auto && autoFor !== draft.name)) runAuto();
    const i = groups.findIndex((x) => x.id === draft.id);
    if (i >= 0) groups[i] = draft;
    else groups.push(draft);
    saveDock();
    close();
    buildDock();
  };
  $(".dge-del")?.addEventListener("click", () => {
    if (!confirm(`刪除群組「${draft.name}」? (App 本身不會刪掉)`)) return;
    groups = groups.filter((x) => x.id !== draft.id);
    if (launcherGroup === draft.id) launcherGroup = null;
    saveDock();
    close();
    if (groupPop) groupPop.hidden = true;
    buildDock();
  });
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") $(".dge-ok").click();
  });
  name.focus();
}

let dockResizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(dockResizeTimer);
  dockResizeTimer = setTimeout(buildDock, 120);
});

APPS = buildApps([]);
buildDock();

// 讓其他模組(例如新郵件通知)打開某個 App
window.DeskNav = {
  openApp(id) {
    const app = APPS.find((a) => a.id === id);
    if (!app) return;
    const w = wins.get(id);
    if (!w) openApp(app);
    else if (w.minimized) unminimize(w);
    else focusWin(id);
  },
};
Apps.load()
  .then((list) => {
    APPS = buildApps(list);
    buildDock();
    loadDock();
  })
  .catch(() => {
    /* 讀不到 plugin 清單時只有 CLI 與設定 */
    loadDock();
  });

// 點桌面空白處: 沒有作用中的視窗
desktop.addEventListener("pointerdown", (e) => {
  if (e.target === desktop) focusWin(null);
});

// 瀏覽器大小改變(或換風格): 最大化的視窗跟著調整, 其他視窗保持在可見範圍
function refit() {
  const a = area();
  for (const w of wins.values()) {
    if (w.maximized) place(w.el, { x: 0, y: 0, w: a.w, h: a.h });
    else if (!w.minimized) place(w.el, clamp(rectOf(w.el)));
  }
}
window.addEventListener("resize", refit);

// ---- 選單列時鐘 ----
const clock = document.querySelector("#menubar .clock");
function tick() {
  const now = new Date();
  const wd = ["日", "一", "二", "三", "四", "五", "六"][now.getDay()];
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  clock.textContent = `${now.getMonth() + 1}月${now.getDate()}日 (${wd}) ${hh}:${mm}`;
}
tick();
setInterval(tick, 1000);

// ---- 時鐘彈出: 月曆 + 世界時鐘的城市 ----
const clockPop = document.querySelector(".clock-pop");
const calTitle = clockPop.querySelector(".cal-title");
const calGrid = clockPop.querySelector(".cal-grid");
const wcList = clockPop.querySelector(".wc-list");
let calMonth = null; // 顯示中的月份(該月 1 日)
let wcZones = [];

function renderCal() {
  const today = new Date();
  const y = calMonth.getFullYear();
  const m = calMonth.getMonth();
  calTitle.textContent = `${y} 年 ${m + 1} 月`;
  const first = new Date(y, m, 1).getDay();
  const start = new Date(y, m, 1 - first);
  // 固定 6 週, 換月時高度不會跳
  let html = ["日", "一", "二", "三", "四", "五", "六"].map((w) => `<span class="wd">${w}</span>`).join("");
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const cls = ["d"];
    if (d.getMonth() !== m) cls.push("other");
    if (d.getDay() === 0 || d.getDay() === 6) cls.push("we");
    if (d.toDateString() === today.toDateString()) cls.push("today");
    html += `<span class="${cls.join(" ")}">${d.getDate()}</span>`;
  }
  calGrid.innerHTML = html;
}

// 某時區相對本機的分鐘差
function tzOffsetMin(tz, now) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const there = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const here = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
  return Math.round((there - here) / 60000);
}

function renderWc() {
  const now = new Date();
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  wcList.innerHTML = wcZones
    .map((z) => {
      let tm = "--:--";
      let sub = "";
      try {
        tm = new Intl.DateTimeFormat("zh-TW", { timeZone: z.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
        const off = tzOffsetMin(z.tz, now);
        const there = new Date(now.getTime() + off * 60000);
        const dayDiff = Math.round((new Date(there.toDateString()) - new Date(now.toDateString())) / 86400000);
        const day = dayDiff === 0 ? "今天" : dayDiff === 1 ? "明天" : dayDiff === -1 ? "昨天" : `${dayDiff > 0 ? "+" : ""}${dayDiff} 天`;
        const h = off / 60;
        const hs = off === 0 ? "同時區" : `${off > 0 ? "+" : "−"}${Math.abs(Number.isInteger(h) ? h : h.toFixed(1))} 小時`;
        sub = `${day}, ${hs}`;
      } catch {}
      return `<div class="wc-row"><span class="nm">${esc(z.name)}<span class="sub">${sub}</span></span><span class="tm">${tm}</span></div>`;
    })
    .join("");
}

async function loadWc() {
  try {
    const r = await fetch("/api/worldclock");
    if (r.ok) wcZones = (await r.json()).zones || [];
  } catch {}
  if (!clockPop.hidden) renderWc();
}

let wcTimer = null;
function toggleClockPop(open) {
  clockPop.hidden = !open;
  clock.setAttribute("aria-expanded", String(open));
  clearInterval(wcTimer);
  if (open) {
    const now = new Date();
    calMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    renderCal();
    renderWc();
    loadWc(); // 每次打開都重新讀, 世界時鐘的設定可能改過
    wcTimer = setInterval(() => {
      renderWc();
      // 過了午夜, 今天的標記跟著移動
      if (!calGrid.querySelector(".today") || new Date().getHours() === 0) renderCal();
    }, 10000);
  }
}
clock.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleClockPop(clockPop.hidden);
});
clockPop.querySelectorAll(".cal-nav").forEach((b) =>
  b.addEventListener("click", () => {
    calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + Number(b.dataset.d), 1);
    renderCal();
  }),
);
calTitle.addEventListener("click", () => {
  const now = new Date();
  calMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  renderCal();
});
document.addEventListener("pointerdown", (e) => {
  if (!clockPop.hidden && !e.target.closest(".clock-wrap")) toggleClockPop(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !clockPop.hidden) toggleClockPop(false);
});

// ---- 選單列: 登出(只有從外部用密碼登入時才出現) ----
const mbLogout = document.querySelector(".mb-logout");
authLogin().then((login) => (mbLogout.hidden = !login));
mbLogout.addEventListener("click", () => {
  if (confirm("要登出這個瀏覽器嗎?")) location.href = "/logout";
});

// ---- 選單列: Claude Code 額度(5 小時 / 每週, 來自 statusLine; cluster 裡每台同步) ----
// ---- 新郵件: 有未讀時顯示「N 封新郵件」, 點一下打開郵件 ----
const mbMail = document.querySelector(".mb-mail");
async function mbMailLoad() {
  if (document.hidden) return;
  try {
    const r = await fetch("/api/mail", { cache: "no-store" });
    if (!r.ok) return;
    const n = ((await r.json()).accounts || []).reduce((sum, a) => sum + (a.unread || 0), 0);
    mbMail.hidden = !n;
    mbMail.textContent = `${n > 99 ? "99+" : n} 封新郵件`;
  } catch {}
}
mbMail.addEventListener("click", () => Desktop.open("mail"));
mbMailLoad();
setInterval(mbMailLoad, 30000);
// 回到這個分頁時馬上更新(在別的地方讀過信)
document.addEventListener("visibilitychange", mbMailLoad);

const ccWrap = document.querySelector(".cc-wrap");
const ccBtn = ccWrap.querySelector(".cc-btn");
const ccPop = ccWrap.querySelector(".cc-pop");
let ccData = null;
// 顏色依用掉的比例: 剩 30% 以下橘色, 剩 10% 以下紅色
const ccLevel = (p) => (p >= 90 ? "bad" : p >= 70 ? "warn" : "");
const CC_WEEK = 7 * 86400;
/** 每週額度照時間等比例: 到現在「應該」用掉幾 %(重置時間是 Claude Code 給的, 每週四 22:00) */
const ccPace = (w, now) => Math.min(100, Math.max(0, ((now - (w.resets_at - CC_WEEK)) / CC_WEEK) * 100));
/** 剩下的時間: 45 分、2 小時 10 分、3 天 4 小時 */
function ccLeft(secs) {
  const m = Math.max(0, Math.ceil(secs / 60));
  if (m < 60) return `${m} 分`;
  if (m < 1440) return `${Math.floor(m / 60)} 小時 ${m % 60} 分`;
  return `${Math.floor(m / 1440)} 天 ${Math.floor((m % 1440) / 60)} 小時`;
}
function ccWhen(ts) {
  const d = new Date(ts * 1000);
  const wd = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} (${wd}) ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function ccRender() {
  const u = ccData;
  const wins = u
    ? [
        ["5h", "5 小時", u.five_hour],
        ["7d", "每週", u.seven_day],
      ].filter((x) => x[2])
    : [];
  ccWrap.hidden = !wins.length;
  if (!wins.length) return;
  // 經過的時間用瀏覽器時鐘補上(資料是一分鐘讀一次)
  const now = u.now + (Date.now() - u.got) / 1000;
  ccBtn.replaceChildren();
  for (const [short, , w] of wins) {
    const used = now >= w.resets_at ? 0 : w.used;
    const it = document.createElement("span");
    // 每週的: 用得比時間快(超過等比例的量)就把外框換成橘色
    const over = short === "7d" && used > ccPace(w, now);
    it.className = `cc-item ${ccLevel(used)}${over ? " over" : ""}`;
    // 數字疊兩層: 下層一般顏色, 上層反色且只露出填色的範圍(壓在填色上也看得清楚)
    it.innerHTML = `<span class="cc-k"></span><span class="cc-bar"><i></i><b></b><b class="on"></b></span>`;
    it.querySelector(".cc-k").textContent = short;
    // 顯示剩下的用量(像電池: 越滿剩越多)
    const left = Math.min(100, Math.max(0, 100 - used));
    it.querySelector(".cc-bar").style.setProperty("--p", `${left}%`);
    for (const n of it.querySelectorAll(".cc-bar b")) {
      const t = document.createElement("span");
      t.textContent = `${Math.round(left)}%`;
      n.replaceChildren(t);
    }
    it.title = `${short === "5h" ? "5 小時" : "每週"}: 剩 ${Math.round(left)}%`;
    if (short === "7d") it.title += `; 照時間比例到現在可以用 ${Math.round(ccPace(w, now))}%, 已用 ${Math.round(used)}%${over ? "(超過了)" : ""}`;
    ccBtn.append(it);
  }
  if (ccPop.hidden) return;
  ccPop.replaceChildren();
  const title = document.createElement("div");
  title.className = "cc-title";
  title.textContent = "Claude Code 用量";
  ccPop.append(title);
  for (const [, name, w] of wins) {
    const reset = now >= w.resets_at;
    const used = reset ? 0 : w.used;
    const row = document.createElement("div");
    row.className = "cc-row " + ccLevel(used);
    row.innerHTML = `<div class="cc-row-head"><b></b><span class="cc-pct"></span></div><div class="cc-bigbar"><i></i></div><small></small>`;
    row.querySelector("b").textContent = name;
    const left = Math.min(100, Math.max(0, 100 - used));
    row.querySelector(".cc-pct").textContent = `剩 ${left.toFixed(0)}%`;
    row.querySelector("i").style.width = `${left}%`;
    row.querySelector("small").textContent = reset ? "已經重置" : `${ccLeft(w.resets_at - now)}後重置 · ${ccWhen(w.resets_at)}`;
    if (w === u.seven_day && !reset) {
      const pace = ccPace(w, now);
      const p = document.createElement("small");
      p.className = `cc-pace${used > pace ? " over" : ""}`;
      p.textContent = `照時間比例到現在可以用 ${pace.toFixed(0)}%, 已用 ${used.toFixed(0)}%${used > pace ? ", 用得比較快" : ""}`;
      row.append(p);
    }
    ccPop.append(row);
  }
  const foot = document.createElement("div");
  foot.className = "cc-foot";
  foot.textContent = `${ccLeft(now - u.updated_at)}前更新 · 有在用 Claude Code 時才會更新`;
  ccPop.append(foot);
}
async function ccLoad() {
  try {
    const r = await fetch("/api/claude/usage", { cache: "no-store" });
    if (!r.ok) return;
    const j = await r.json();
    ccData = j.updated_at ? { ...j, got: Date.now() } : null;
  } catch {
    return;
  }
  ccRender();
}
function toggleCcPop(open) {
  ccPop.hidden = !open;
  ccBtn.setAttribute("aria-expanded", String(open));
  if (open) {
    ccRender();
    ccLoad();
  }
}
ccBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleCcPop(ccPop.hidden);
});
document.addEventListener("pointerdown", (e) => {
  if (!ccPop.hidden && !e.target.closest(".cc-wrap")) toggleCcPop(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !ccPop.hidden) toggleCcPop(false);
});
ccLoad();
setInterval(ccLoad, 60000);
setInterval(ccRender, 30000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) ccLoad();
});

// 選單列左上角的 cng6: 開啟「關於 cng6」
document.querySelector("#menubar .brand")?.addEventListener("click", () => Desktop.open("about"));
