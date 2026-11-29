// cng6 相簿(PC 視窗與手機共用): photos 資料夾的照片
//
// - 依拍攝時間(EXIF)排列, 每個月一段; 縮圖由伺服器用 ffmpeg 產生並快取
// - 點照片全螢幕檢視: ← → 鍵或左右滑動換張, 空白鍵或 ▶ 幻燈片, Esc 關閉
// - 只讀: 刪除、搬移用檔案管理員
"use strict";

const PhotosApp = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const enc = encodeURIComponent;
  const thumbUrl = (p, size) => `/photos/thumb?path=${enc(p.path)}&size=${size}&v=${p.mtime}`;
  const fileUrl = (p) => `/photos/file?path=${enc(p.path)}`;
  const SLIDE_MS = 4000;

  const ICON = {
    prev: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    next: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>`,
    close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>`,
  };

  function dateText(ts, withTime = true) {
    const d = new Date(ts * 1000);
    const s = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    return withTime ? `${s} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : s;
  }

  /** 打開某張照片(全域搜尋用) */
  const openers = new Set();
  let pending = null;
  function openPhoto(path) {
    if (openers.size) openers.forEach((f) => f(path));
    else pending = path;
  }

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const root = h("div", `ph-root ${mobile ? "ph-mobile" : "ph-pc"}`);
    root.innerHTML = `
      <header class="ph-head"><div class="ph-head-text"><h2>相簿</h2><span class="ph-count"></span></div>
        <button class="ph-btn ph-slides">幻燈片</button></header>
      <div class="ph-body"></div>
      <div class="ph-viewer" hidden>
        <img class="ph-img" alt="">
        <div class="ph-bar">
          <button class="ph-ib ph-close" data-edge-back aria-label="關閉">${ICON.close}</button>
          <div class="ph-info"><b class="ph-date"></b><span class="ph-name"></span></div>
          <button class="ph-ib ph-play" aria-label="幻燈片">${ICON.play}</button>
          <a class="ph-ib ph-dl" aria-label="下載原始檔" title="下載原始檔" download>${ICON.download}</a>
        </div>
        <button class="ph-ib ph-nav prev" aria-label="上一張">${ICON.prev}</button>
        <button class="ph-ib ph-nav next" aria-label="下一張">${ICON.next}</button>
      </div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const body = $(".ph-body");
    const viewer = $(".ph-viewer");
    const img = $(".ph-img");

    let items = [];
    let index = -1;
    let slide = null;
    let closed = false;
    let lastKey = "";

    async function load() {
      try {
        const r = await fetch("/api/photos", { cache: "no-store" });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        if (closed) return;
        const key = JSON.stringify(d.items.map((p) => [p.path, p.mtime]));
        root.dataset.dir = d.dir;
        if (key === lastKey) return;
        lastKey = key;
        const cur = items[index];
        items = d.items;
        if (cur) index = items.findIndex((p) => p.path === cur.path);
        render();
      } catch (e) {
        body.replaceChildren(h("div", "ph-empty", `讀取失敗: ${e.message}`));
      }
    }

    function render() {
      $(".ph-count").textContent = items.length ? `${items.length} 張` : "";
      $(".ph-slides").disabled = !items.length;
      body.replaceChildren();
      if (!items.length) {
        body.append(h("div", "ph-empty", `${root.dataset.dir || "photos"} 資料夾裡還沒有照片(支援 JPG、PNG、WebP、GIF)`));
        return;
      }
      let month = null;
      let grid = null;
      items.forEach((p, i) => {
        const d = new Date(p.taken * 1000);
        const m = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
        if (m !== month) {
          month = m;
          body.append(h("h3", "ph-month", m));
          grid = h("div", "ph-grid");
          body.append(grid);
        }
        const b = h("button", "ph-cell");
        b.title = `${p.path}\n${dateText(p.taken)}`;
        const t = h("img");
        t.loading = "lazy";
        t.decoding = "async";
        t.alt = p.path;
        t.src = thumbUrl(p, "s");
        t.onerror = () => b.classList.add("broken");
        b.append(t);
        b.onclick = () => show(i);
        grid.append(b);
      });
    }

    // ---- 檢視 ----
    function show(i) {
      if (!items.length) return;
      index = (i + items.length) % items.length;
      const p = items[index];
      viewer.hidden = false;
      root.classList.add("ph-viewing");
      img.classList.add("loading");
      img.onload = () => img.classList.remove("loading");
      img.src = thumbUrl(p, "l");
      $(".ph-date").textContent = `${dateText(p.taken)}${p.exif ? "" : "(檔案時間)"}`;
      $(".ph-name").textContent = `${p.path} · ${index + 1}/${items.length}`;
      const dl = $(".ph-dl");
      dl.href = fileUrl(p);
      dl.setAttribute("download", p.path.split("/").pop());
      // 先載入下一張
      const n = items[(index + 1) % items.length];
      if (n) new Image().src = thumbUrl(n, "l");
      if (slide) restartSlide();
      viewer.focus();
    }
    function hide() {
      stopSlide();
      viewer.hidden = true;
      root.classList.remove("ph-viewing");
      img.removeAttribute("src");
      const cell = body.querySelectorAll(".ph-cell")[index];
      if (cell) cell.scrollIntoView({ block: "nearest" });
    }
    const step = (d) => show(index + d);

    function restartSlide() {
      clearInterval(slide);
      slide = setInterval(() => step(1), SLIDE_MS);
    }
    function startSlide() {
      restartSlide();
      $(".ph-play").innerHTML = ICON.pause;
      viewer.classList.add("ph-sliding");
      // 全螢幕(支援的話)
      if (!mobile && viewer.requestFullscreen && !document.fullscreenElement) viewer.requestFullscreen().catch(() => {});
    }
    function stopSlide() {
      clearInterval(slide);
      slide = null;
      $(".ph-play").innerHTML = ICON.play;
      viewer.classList.remove("ph-sliding");
      if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    }
    const toggleSlide = () => (slide ? stopSlide() : startSlide());

    $(".ph-close").onclick = hide;
    $(".ph-nav.prev").onclick = () => step(-1);
    $(".ph-nav.next").onclick = () => step(1);
    $(".ph-play").onclick = toggleSlide;
    $(".ph-slides").onclick = () => {
      show(index >= 0 ? index : 0);
      startSlide();
    };
    viewer.tabIndex = -1;
    viewer.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === " ") toggleSlide();
      else if (e.key === "Escape") hide();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    // 離開全螢幕(按 Esc)時也停止幻燈片
    const onFs = () => !document.fullscreenElement && slide && stopSlide();
    document.addEventListener("fullscreenchange", onFs);

    // 左右滑動換張; 點一下顯示/隱藏按鈕
    let sx = null;
    let sy = 0;
    img.addEventListener("pointerdown", (e) => {
      sx = e.clientX;
      sy = e.clientY;
    });
    img.addEventListener("pointerup", (e) => {
      if (sx == null) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      sx = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
      else if (Math.abs(dx) < 8 && Math.abs(dy) < 8) viewer.classList.toggle("ph-chrome-off");
    });
    img.addEventListener("pointercancel", () => (sx = null));
    img.draggable = false;

    const opener = (path) => {
      const go = () => {
        const i = items.findIndex((p) => p.path === path);
        if (i >= 0) show(i);
      };
      if (items.length) go();
      else load().then(go);
    };
    openers.add(opener);

    const timer = setInterval(() => !document.hidden && viewer.hidden && load(), 30000);
    load().then(() => {
      if (pending) {
        const p = pending;
        pending = null;
        opener(p);
      }
    });

    return () => {
      closed = true;
      stopSlide();
      clearInterval(timer);
      openers.delete(opener);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }

  return { mount, openPhoto, thumbUrl };
})();

if (typeof Apps !== "undefined") Apps.registerView("photos", PhotosApp);
