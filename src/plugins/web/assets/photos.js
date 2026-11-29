// cng6 相簿(PC 視窗與手機共用): photos 資料夾的照片
//
// - 依拍攝時間(EXIF)排列, 每個月一段; 縮圖由伺服器用 ffmpeg 產生並快取
// - 點照片全螢幕檢視: ← → 鍵或左右滑動換張, 空白鍵或 ▶ 幻燈片, Esc 關閉
// - 刪除: 檢視時按垃圾桶(或 Delete 鍵), 或按「選取」一次選好幾張; 丟到資源回收桶, 可以在檔案管理員還原
// - HEIC(iPhone)也可以看: 伺服器轉成 JPEG
// - 影片(.mov .mp4): 格子上有播放符號與長度; 播放時伺服器先轉成網頁通用的 MP4(HEVC 要等轉檔)
// - iPhone 原況照片(同名的照片 + .mov): 一張, 標 LIVE, 檢視時按 LIVE 播放動態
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
  const videoUrl = (path, mtime) => `/photos/video?path=${enc(path)}&v=${mtime}`;
  const fmtDur = (s) => {
    s = Math.round(s || 0);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const SLIDE_MS = 4000;

  const ICON = {
    prev: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    next: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>`,
    close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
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
        <div class="ph-actions">
          <button class="ph-btn ghost ph-select">選取</button>
          <button class="ph-btn ph-slides">幻燈片</button>
        </div>
        <div class="ph-actions ph-sel-actions" hidden>
          <button class="ph-btn danger ph-del-sel" disabled>刪除</button>
          <button class="ph-btn ghost ph-sel-cancel">取消</button>
        </div></header>
      <div class="ph-body"></div>
      <div class="ph-toast" role="status"></div>
      <div class="ph-viewer" hidden>
        <img class="ph-img" alt="">
        <video class="ph-video" controls playsinline preload="auto" hidden></video>
        <div class="ph-vstate" hidden></div>
        <button class="ph-live" hidden title="播放原況照片的動態">LIVE</button>
        <div class="ph-bar">
          <button class="ph-ib ph-close" data-edge-back aria-label="關閉">${ICON.close}</button>
          <div class="ph-info"><b class="ph-date"></b><span class="ph-name"></span></div>
          <button class="ph-ib ph-play" aria-label="幻燈片">${ICON.play}</button>
          <a class="ph-ib ph-dl" aria-label="下載原始檔" title="下載原始檔" download>${ICON.download}</a>
          <button class="ph-ib ph-del" aria-label="刪除" title="刪除(丟到資源回收桶)">${ICON.trash}</button>
        </div>
        <button class="ph-ib ph-nav prev" aria-label="上一張">${ICON.prev}</button>
        <button class="ph-ib ph-nav next" aria-label="下一張">${ICON.next}</button>
      </div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const body = $(".ph-body");
    const viewer = $(".ph-viewer");
    const img = $(".ph-img");
    const video = $(".ph-video");
    const vstate = $(".ph-vstate");
    const liveBtn = $(".ph-live");

    let items = [];
    let index = -1;
    let slide = null;
    let closed = false;
    let lastKey = "";
    let selecting = false;
    const selected = new Set();

    let toastTimer = null;
    function toast(msg, ok = true) {
      const t = $(".ph-toast");
      t.textContent = msg;
      t.dataset.ok = ok;
      t.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
    }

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
      $(".ph-count").textContent = selecting ? `已選 ${selected.size} 張` : items.length ? `${items.length} 張` : "";
      $(".ph-select").disabled = !items.length;
      $(".ph-slides").disabled = !items.length;
      body.replaceChildren();
      if (!items.length) {
        body.append(h("div", "ph-empty", `${root.dataset.dir || "photos"} 資料夾裡還沒有照片(支援 JPG、PNG、WebP、GIF、HEIC 與 MOV、MP4 影片)`));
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
        const b = h("button", `ph-cell ${selected.has(p.path) ? "sel" : ""}`);
        b.title = `${p.path}\n${dateText(p.taken)}`;
        const t = h("img");
        t.loading = "lazy";
        t.decoding = "async";
        t.alt = p.path;
        t.src = thumbUrl(p, "s");
        t.onerror = () => b.classList.add("broken");
        b.append(t);
        if (p.video) b.append(h("span", "ph-badge", `▶ ${fmtDur(p.duration)}`));
        else if (p.live) b.append(h("span", "ph-badge live", "LIVE"));
        b.onclick = () => {
          if (!selecting) return show(i);
          if (selected.has(p.path)) selected.delete(p.path);
          else selected.add(p.path);
          b.classList.toggle("sel", selected.has(p.path));
          paintSelect();
        };
        grid.append(b);
      });
    }

    // ---- 選取、刪除 ----
    function paintSelect() {
      root.classList.toggle("ph-selecting", selecting);
      $(".ph-actions").hidden = selecting;
      $(".ph-sel-actions").hidden = !selecting;
      const del = $(".ph-del-sel");
      del.disabled = !selected.size;
      del.textContent = selected.size ? `刪除 ${selected.size} 張` : "刪除";
      $(".ph-count").textContent = selecting ? `已選 ${selected.size} 張` : items.length ? `${items.length} 張` : "";
    }
    function setSelecting(on) {
      selecting = on;
      selected.clear();
      body.querySelectorAll(".ph-cell.sel").forEach((c) => c.classList.remove("sel"));
      paintSelect();
    }
    $(".ph-select").onclick = () => setSelecting(true);
    $(".ph-sel-cancel").onclick = () => setSelecting(false);

    /** 丟到資源回收桶; 回傳成功的路徑 */
    async function remove(paths) {
      const msg =
        paths.length === 1
          ? `刪除「${paths[0].split("/").pop()}」?`
          : `刪除這 ${paths.length} 張照片?`;
      const live = paths.some((x) => items.find((p) => p.path === x)?.live);
      if (!confirm(`${msg}${live ? "\n原況照片的動態影片會一起刪除。" : ""}\n\n會丟到資源回收桶, 可以在「檔案」的資源回收桶還原。`)) return false;
      try {
        const r = await fetch("/api/photos/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paths }),
        });
        const d = await r.json().catch(() => ({}));
        if (d.deleted) {
          // 成功的從清單拿掉(失敗的下次讀取時還會在)
          const r2 = await fetch("/api/photos", { cache: "no-store" }).then((x) => x.json()).catch(() => null);
          const still = new Set(r2 ? r2.items.map((p) => p.path) : []);
          items = r2 ? r2.items : items.filter((p) => !paths.includes(p.path));
          lastKey = JSON.stringify(items.map((p) => [p.path, p.mtime]));
          for (const p of paths) if (!still.has(p)) selected.delete(p);
        }
        if (d.error) toast(d.deleted ? `已刪除 ${d.deleted} 張; ${d.error}` : d.error, false);
        else toast(`已刪除 ${d.deleted} 張, 可以在「檔案」的資源回收桶還原`);
        return d.deleted > 0;
      } catch (e) {
        toast(`無法刪除: ${e.message}`, false);
        return false;
      }
    }
    $(".ph-del-sel").onclick = async () => {
      if (!selected.size) return;
      if (await remove([...selected])) {
        selecting = false;
        selected.clear();
        render();
        paintSelect();
      }
    };
    async function deleteCurrent() {
      const p = items[index];
      if (!p) return;
      const i = index;
      if (!(await remove([p.path]))) return;
      render();
      if (!items.length) hide();
      else show(Math.min(i, items.length - 1));
    }

    // ---- 影片 ----
    let videoSeq = 0;
    function stopVideo() {
      videoSeq++;
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.hidden = true;
      vstate.hidden = true;
      viewer.classList.remove("ph-live-playing");
    }
    /** 準備好網頁播放用的影片(轉檔時顯示進度)再播放 */
    async function playVideo(path, mtime, { live = false } = {}) {
      const my = ++videoSeq;
      vstate.hidden = false;
      vstate.textContent = "準備影片…";
      for (;;) {
        let d;
        try {
          d = await (await fetch(`/api/photos/video?path=${enc(path)}`, { cache: "no-store" })).json();
        } catch (e) {
          d = { state: "error", error: e.message };
        }
        if (my !== videoSeq || closed) return;
        if (d.state === "ready") break;
        if (d.state === "error") {
          vstate.textContent = `無法播放: ${d.error}`;
          if (slide) setTimeout(() => my === videoSeq && slide && step(1), SLIDE_MS);
          return;
        }
        vstate.textContent = d.state === "queued" ? "等其他影片轉檔完成…" : `轉檔中 ${d.percent || 0}%(第一次播放要等一下)`;
        await new Promise((r) => setTimeout(r, 1500));
        if (my !== videoSeq) return;
      }
      vstate.hidden = true;
      video.hidden = false;
      video.loop = false;
      video.controls = !live;
      video.src = videoUrl(path, mtime);
      if (live) viewer.classList.add("ph-live-playing");
      video.play().catch(() => {});
    }
    video.addEventListener("ended", () => {
      // 原況照片: 播完回到照片; 幻燈片: 播完換下一張
      if (viewer.classList.contains("ph-live-playing")) stopVideo();
      if (slide) step(1);
    });
    liveBtn.onclick = () => {
      const p = items[index];
      if (p && p.live) playVideo(p.live, p.mtime, { live: true });
    };

    // ---- 檢視 ----
    function show(i) {
      if (!items.length) return;
      index = (i + items.length) % items.length;
      const p = items[index];
      viewer.hidden = false;
      root.classList.add("ph-viewing");
      stopVideo();
      liveBtn.hidden = !p.live;
      img.classList.add("loading");
      img.onload = () => img.classList.remove("loading");
      img.src = thumbUrl(p, "l");
      if (p.video) playVideo(p.path, p.mtime);
      $(".ph-date").textContent = `${dateText(p.taken)}${p.exif ? "" : "(檔案時間)"}`;
      $(".ph-name").textContent = `${p.path} · ${index + 1}/${items.length}`;
      const dl = $(".ph-dl");
      dl.href = fileUrl(p);
      dl.setAttribute("download", p.path.split("/").pop());
      // 先載入下一張
      const n = items[(index + 1) % items.length];
      if (n) new Image().src = thumbUrl(n, "l");
      // 幻燈片: 影片播完才換下一張
      if (slide) {
        clearInterval(slide);
        slide = p.video ? -1 : setInterval(() => step(1), SLIDE_MS);
      }
      viewer.focus();
    }
    function hide() {
      stopSlide();
      stopVideo();
      viewer.hidden = true;
      root.classList.remove("ph-viewing");
      img.removeAttribute("src");
      const cell = body.querySelectorAll(".ph-cell")[index];
      if (cell) cell.scrollIntoView({ block: "nearest" });
    }
    const step = (d) => show(index + d);

    function restartSlide() {
      clearInterval(slide);
      slide = items[index] && items[index].video ? -1 : setInterval(() => step(1), SLIDE_MS);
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
    $(".ph-del").onclick = deleteCurrent;
    $(".ph-slides").onclick = () => {
      show(index >= 0 ? index : 0);
      startSlide();
    };
    viewer.tabIndex = -1;
    viewer.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === " " && items[index] && items[index].video) video.paused ? video.play() : video.pause();
      else if (e.key === " ") toggleSlide();
      else if (e.key === "Escape") hide();
      else if (e.key === "Delete") deleteCurrent();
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
      stopVideo();
      clearInterval(timer);
      openers.delete(opener);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }

  return { mount, openPhoto, thumbUrl };
})();

if (typeof Apps !== "undefined") Apps.registerView("photos", PhotosApp);
