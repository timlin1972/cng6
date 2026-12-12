// cng6 相簿(PC 視窗與手機共用): photos 資料夾的照片
//
// - 三個分頁: 照片(依拍攝時間, 每個月一段)、相簿(自己建的、依地點、依年份)、地圖(有 GPS 的照片)
// - 那年今日: 往年今天拍的照片, 顯示在照片分頁最上面(伺服器每天早上也會推播)
// - 電腦的格子下面寫拍攝地點(有 GPS 的照片)
// - 「收合已加入相簿的照片」: 照片分頁裡, 已經在自己建的相簿裡的照片每個月每本相簿收成一格, 點開才展開(記在這個瀏覽器);
//   在好幾本相簿的照片每本都算
// - 點照片全螢幕檢視: ← → 鍵或左右滑動換張, 空白鍵或 ▶ 幻燈片, Esc 關閉
// - 選取好幾張: 加入相簿、移出相簿、刪除(丟到資源回收桶, 可以在檔案管理員還原)
//   每個月的標題有「全選」; 電腦按住 Shift 點選一整段; 手機長按縮圖開始選, 不放開滑過去連續選
// - 上傳: 按「上傳」或把檔案拖進來(電腦); 手機可以從相簿 App 的分享選單選這個網站(要先安裝成 App)
//   放到 photos/上傳/YYYY-MM/, 已經有的(同名同大小)會略過
// - HEIC(iPhone)也可以看: 伺服器轉成 JPEG
// - 影片(.mov .mp4): 格子上有播放符號與長度; 播放時伺服器先轉成網頁通用的 MP4(HEVC 要等轉檔)
// - iPhone 原況照片(同名的照片 + .mov): 一張, 標 LIVE, 檢視時按 LIVE 播放動態
// - 重複: 看起來很像的照片(同一張存了兩份、縮小過的、連拍)一組一組列出, 每組選要留下哪幾張, 其他的刪除;
//   預設留下解析度最高(一樣就檔案最大)的一張; 按「不是重複」之後這組不再出現
// - 搜尋: 用 AI 描述(AI 看過照片寫的一句話與關鍵字)、地點、檔名找照片; 「相簿」分頁可以開始讓 AI 描述
"use strict";

const PhotosApp = (() => {
  const enc = encodeURIComponent;
  const thumbUrl = (p, size) => `/photos/thumb?path=${enc(p.path)}&size=${size}&v=${p.mtime}`;
  const fileUrl = (p) => `/photos/file?path=${enc(p.path)}`;
  const videoUrl = (path, mtime) => `/photos/video?path=${enc(path)}&v=${mtime}`;
  const fmtDur = (s) => {
    s = Math.round(s || 0);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const baseName = (p) => p.split("/").pop();
  const yearOf = (p) => new Date(p.taken * 1000).getFullYear();
  const SLIDE_MS = 4000;
  const ACCEPT = "image/*,video/*,.heic,.heif,.mov,.mp4,.m4v";
  const UPLOAD_EXT = /\.(jpe?g|png|webp|gif|heic|heif|mov|mp4|m4v)$/i;

  const ICON = {
    prev: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    next: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>`,
    close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>`,
    album: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="14" height="14" rx="2"/><path d="M7 3h12a2 2 0 0 1 2 2v12"/><path d="M10 10v6M7 13h6"/></svg>`,
    upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg>`,
    back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
  };

  function dateText(ts, withTime = true) {
    const d = new Date(ts * 1000);
    const s = `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    return withTime ? `${s} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : s;
  }

  /** 往年今天拍的照片 */
  function memoriesOf(items, now = new Date()) {
    return items.filter((p) => {
      const d = new Date(p.taken * 1000);
      return d.getMonth() === now.getMonth() && d.getDate() === now.getDate() && d.getFullYear() < now.getFullYear();
    });
  }

  // ---- 地圖程式庫(Leaflet, 第一次打開地圖時才載入) ----
  let leafletP = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletP) {
      leafletP = new Promise((ok, fail) => {
        const css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = "/photos/leaflet/leaflet.css";
        document.head.append(css);
        const s = document.createElement("script");
        s.src = "/photos/leaflet/leaflet.js";
        s.onload = () => ok(window.L);
        s.onerror = () => {
          leafletP = null;
          fail(new Error("無法載入地圖"));
        };
        document.head.append(s);
      });
    }
    return leafletP;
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
        <div class="ph-actions ph-main-actions">
          <button class="ph-btn ghost ph-upload" title="上傳照片或影片">${ICON.upload}<span>上傳</span></button>
          <button class="ph-btn ghost ph-select" title="選取(按住 Shift 點可以選一整段; 手機長按縮圖)">選取</button>
          <button class="ph-btn ph-slides">幻燈片</button>
        </div>
        <div class="ph-actions ph-sel-actions" hidden>
          <button class="ph-btn ghost ph-add-sel" disabled>加入相簿</button>
          <button class="ph-btn ghost ph-rm-sel" disabled hidden>移出相簿</button>
          <button class="ph-btn danger ph-del-sel" disabled>刪除</button>
          <button class="ph-btn ghost ph-sel-cancel">取消</button>
        </div></header>
      <nav class="ph-tabs">
        <button data-tab="photos" class="on">照片</button><button data-tab="albums">相簿</button><button data-tab="map">地圖</button><button data-tab="dups">重複</button>
        <input class="ph-search" type="search" placeholder="搜尋: 海邊、貓、台北…" enterkeyhint="search" spellcheck="false">
      </nav>
      <div class="ph-body"></div>
      <div class="ph-mapwrap" hidden><div class="ph-map"></div><div class="ph-map-note" hidden></div></div>
      <input class="ph-file" type="file" multiple accept="${ACCEPT}" hidden>
      <div class="ph-upbar" hidden><div class="ph-upbar-text"></div><div class="ph-upbar-track"><i></i></div><button class="ph-btn ghost ph-up-cancel">取消</button></div>
      <div class="ph-drop" hidden><div>放開就上傳到相簿</div></div>
      <div class="ph-toast" role="status"></div>
      <div class="ph-modal" hidden><div class="ph-dialog" role="dialog" aria-modal="true"></div></div>
      <div class="ph-viewer" hidden>
        <img class="ph-img" alt="">
        <video class="ph-video" controls playsinline preload="auto" hidden></video>
        <div class="ph-vstate" hidden></div>
        <button class="ph-live" hidden title="播放原況照片的動態">LIVE</button>
        <div class="ph-bar">
          <button class="ph-ib ph-close" data-edge-back aria-label="關閉">${ICON.close}</button>
          <div class="ph-info"><b class="ph-date"></b><span class="ph-caption"></span><span class="ph-name"></span></div>
          <button class="ph-ib ph-play" aria-label="幻燈片">${ICON.play}</button>
          <button class="ph-ib ph-addone" aria-label="加入相簿" title="加入相簿">${ICON.album}</button>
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
    const mapWrap = $(".ph-mapwrap");
    const searchEl = $(".ph-search");
    const modal = $(".ph-modal");
    const dlg = $(".ph-dialog");

    let items = [];
    let albums = [];
    /** 目前的分頁 photos | albums | map */
    let tab = "photos";
    /** 打開的相簿 {kind: user|place|year|memories, key, title} */
    let open = null;
    /** 正在看的這組照片(格子與檢視共用) */
    let list = [];
    let index = -1;
    let slide = null;
    let closed = false;
    let lastKey = "";
    let lastAlbums = "";
    let selecting = false;
    const selected = new Set();
    /** Shift 點選的起點(上一次點的那張) */
    let anchor = null;
    /** 收合已加入相簿的照片; expanded: 點開的那幾格(相簿 id|月份) */
    let foldOn = false;
    try {
      foldOn = localStorage.getItem("ph-fold") === "1";
    } catch {}
    const expanded = new Set();
    /** 重複分頁: 伺服器回傳的資料; keep: 使用者改過的「留下 / 刪除」(路徑 → true 留下) */
    let dupData = null;
    const dupKeep = new Map();
    let dupTimer = null;

    function toast(msg, ok = true) {
      flash($(".ph-toast"), msg, ok, 3000);
    }

    async function load(force = false) {
      try {
        const [r, ra] = await Promise.all([fetch("/api/photos", { cache: "no-store" }), fetch("/api/photos/albums", { cache: "no-store" })]);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        const da = ra.ok ? await ra.json() : { albums: [] };
        if (closed) return;
        const key = JSON.stringify(d.items.map((p) => [p.path, p.mtime]));
        const akey = JSON.stringify(da.albums);
        root.dataset.dir = d.dir;
        if (!force && key === lastKey && akey === lastAlbums) return;
        lastKey = key;
        lastAlbums = akey;
        items = d.items;
        albums = da.albums;
        render();
      } catch (e) {
        body.replaceChildren(h("div", "ph-empty", `讀取失敗: ${e.message}`));
      }
    }

    // ---- 目前要顯示哪些照片 ----
    function photosOf(o) {
      if (!o) return items;
      if (o.kind === "user") {
        const a = albums.find((x) => x.id === o.key);
        if (!a) return [];
        const set = new Set(a.paths);
        return items.filter((p) => set.has(p.path));
      }
      if (o.kind === "place") return items.filter((p) => p.place === o.key);
      if (o.kind === "year") return items.filter((p) => yearOf(p) === o.key);
      if (o.kind === "memories") return memoriesOf(items);
      return [];
    }

    function setCount() {
      const n = tab === "map" ? items.filter((p) => p.gps).length : list.length;
      $(".ph-count").textContent = selecting ? `已選 ${selected.size} 張` : n ? `${n} 張` : "";
    }

    function render() {
      root.querySelectorAll(".ph-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
      const grid = tab === "photos" || !!open;
      $(".ph-select").hidden = !grid;
      $(".ph-slides").hidden = !grid;
      body.hidden = tab === "map";
      mapWrap.hidden = tab !== "map";
      if (tab === "map") {
        list = items.filter((p) => p.gps);
        setCount();
        renderMap();
        return;
      }
      if (tab === "dups") {
        // 正在檢視某一組的照片: 不要動到 list
        if (viewer.hidden) list = [];
        $(".ph-count").textContent = dupData ? `${dupGroups().length} 組` : "";
        const top = body.scrollTop;
        body.replaceChildren();
        renderDups();
        body.scrollTop = top;
        return;
      }
      if (open && open.kind === "user" && !albums.some((a) => a.id === open.key)) open = null;
      list = grid ? photosOf(open) : [];
      // 搜尋(照片分頁與打開的相簿裡): AI 描述、關鍵字、地點、檔名
      const q = searchEl.value.trim();
      const match = q && typeof ZhFold !== "undefined" ? ZhFold.matcher(q) : null;
      if (grid && match) list = list.filter((p) => match(p.caption || "", (p.tags || []).join(" "), p.place || "", p.path));
      if (index >= list.length) index = list.length - 1;
      $(".ph-select").disabled = !list.length;
      $(".ph-slides").disabled = !list.length;
      $(".ph-rm-sel").hidden = !(open && open.kind === "user");
      setCount();
      const top = body.scrollTop;
      body.replaceChildren();
      if (!grid) renderAlbums();
      else {
        if (open) renderAlbumHead();
        else if (!selecting && !q) renderMemoriesBanner();
        if (!open && !q) renderFoldBar();
        if (q) renderSearchHead(q);
        renderGrid(list, !open && !q && foldOn);
      }
      body.scrollTop = top;
    }

    /** 搜尋結果的說明: 找到幾張; 有照片還沒 AI 描述時提醒 */
    function renderSearchHead(q) {
      const head = h("div", "ph-search-head");
      const missing = items.filter((p) => !p.caption).length;
      head.append(h("span", null, `「${q}」找到 ${list.length} 張`));
      if (missing) {
        const b = h("button", "ph-link", `還有 ${missing} 張沒有 AI 描述, 找不到它們`);
        b.onclick = () => {
          searchEl.value = "";
          tab = "albums";
          open = null;
          render();
          setTimeout(() => body.querySelector(".ph-ai")?.scrollIntoView({ block: "center" }), 50);
        };
        head.append(b);
      }
      body.append(head);
    }

    // ---- AI 描述 ----
    let aiTimer = null;
    async function renderAiBox() {
      const box = h("div", "ph-ai");
      box.append(h("h3", "ph-month", "AI 描述"));
      const txt = h("div", "ph-ai-text", "讀取中…");
      const btns = h("div", "ph-ai-btns");
      box.append(txt, btns);
      body.append(box);
      clearTimeout(aiTimer);
      let d;
      try {
        const r = await fetch("/api/ai/photos", { cache: "no-store" });
        d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      } catch (e) {
        txt.textContent = `AI 不能用: ${e.message}`;
        return;
      }
      if (!box.isConnected) return;
      const j = d.job || {};
      const lines = [`已描述 ${d.described} / ${d.photos} 張。AI 看過的照片可以用文字搜尋(例如「海邊」「生日蛋糕」)。`];
      if (j.running) lines.push(`描述中… 這次完成 ${j.done} 張, 還剩 ${j.left} 張${j.failed ? `, ${j.failed} 張失敗` : ""}`);
      else if (d.auto) lines.push("新的照片會自動描述。");
      if (j.error && !j.running) lines.push(`上次的問題: ${j.error}`);
      if (!d.configured) lines.push("要先在 AI 設定 Gemini API key。");
      txt.replaceChildren(...lines.map((l) => h("div", null, l)));
      const note = h("div", "ph-ai-note", "會把照片的小縮圖送給 Google Gemini 看, 一張約 1~2 秒。");
      if (j.running || d.auto) {
        const stop = h("button", "ph-btn ghost", "停止(新照片也不自動描述)");
        stop.onclick = async () => {
          await fetch("/api/ai/photos/stop", { method: "POST" }).catch(() => {});
          renderAlbumsKeep();
        };
        btns.append(stop);
      }
      if (!j.running && d.configured && d.described < d.photos) {
        const go = h("button", "ph-btn", `描述 ${d.photos - d.described} 張照片`);
        go.onclick = async () => {
          go.disabled = true;
          const r = await fetch("/api/ai/photos/start", { method: "POST" });
          const x = await r.json().catch(() => ({}));
          if (!r.ok) toast(x.error || `HTTP ${r.status}`, false);
          renderAlbumsKeep();
        };
        btns.append(go);
      }
      btns.append(note);
      // 描述中: 每 3 秒更新進度
      if (j.running) aiTimer = setTimeout(() => tab === "albums" && !open && renderAlbumsKeep(), 3000);
    }
    /** 重畫相簿分頁, 留在原本捲到的地方(順便讀新的描述) */
    async function renderAlbumsKeep() {
      lastKey = "";
      await load(true);
    }

    /** 照片分頁上面的開關: 收合已加入相簿的照片(有相簿裡有照片才出現) */
    function renderFoldBar() {
      if (!albums.some((a) => a.paths.length)) return;
      const l = h("label", "ph-fold");
      const c = h("input");
      c.type = "checkbox";
      c.checked = foldOn;
      c.onchange = () => {
        foldOn = c.checked;
        try {
          localStorage.setItem("ph-fold", foldOn ? "1" : "");
        } catch {}
        expanded.clear();
        render();
      };
      l.append(c, h("span", null, "收合已加入相簿的照片"));
      body.append(l);
    }

    /** 收合的一格: 相簿名稱與張數, 點了展開; 展開後這格變成「收合」 */
    function stackCell(a, key, cover, n) {
      const isOpen = expanded.has(key);
      const b = h("button", `ph-stack${isOpen ? " open" : ""}`);
      b.title = isOpen ? `收合「${a.name}」` : `相簿「${a.name}」的 ${n} 張照片, 點了展開`;
      const th = h("span", "ph-thumb");
      const t = h("img");
      t.loading = "lazy";
      t.decoding = "async";
      t.alt = "";
      t.draggable = false;
      t.src = thumbUrl(cover, "s");
      t.onerror = () => (t.style.visibility = "hidden");
      const lab = h("span", "ph-stack-label");
      lab.append(h("b", null, a.name), h("span", null, isOpen ? "收合 ▲" : `${n} 張`));
      th.append(t, lab);
      b.append(th);
      if (!mobile) b.append(h("span", "ph-place", ""));
      b.onclick = () => {
        if (isOpen) expanded.delete(key);
        else expanded.add(key);
        render();
      };
      return b;
    }

    function renderGrid(arr, fold = false) {
      if (!arr.length) {
        const msg = searchEl.value.trim()
          ? "找不到符合的照片"
          : open
            ? open.kind === "user"
              ? "這個相簿還沒有照片。到「照片」按「選取」, 選好後按「加入相簿」"
              : "沒有照片"
            : `${root.dataset.dir || "photos"} 資料夾裡還沒有照片(支援 JPG、PNG、WebP、GIF、HEIC 與 MOV、MP4 影片)。按「上傳」加入照片`;
        body.append(h("div", "ph-empty", msg));
        return;
      }
      const now = new Date().getFullYear();
      const monthOf = (p) => {
        const d = new Date(p.taken * 1000);
        return open && open.kind === "memories" ? `${now - d.getFullYear()} 年前 · ${d.getFullYear()}` : `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
      };
      // 收合: 照片 → 它所在的每一本相簿(在好幾本就每本都算); 每個月每本相簿幾張
      const albumOf = new Map();
      const counts = new Map();
      if (fold) {
        for (const a of albums) for (const x of new Set(a.paths)) albumOf.set(x, [...(albumOf.get(x) || []), a]);
        for (const p of arr) {
          for (const a of albumOf.get(p.path) || []) {
            const key = `${a.id}|${monthOf(p)}`;
            counts.set(key, (counts.get(key) || 0) + 1);
          }
        }
      }
      const placed = new Set();
      let month = null;
      let grid = null;
      arr.forEach((p, i) => {
        const m = monthOf(p);
        if (m !== month) {
          month = m;
          const head = h("h3", "ph-month");
          const all = h("button", "ph-msel", "全選");
          head.append(h("span", null, m), all);
          grid = h("div", "ph-grid");
          body.append(head, grid);
          const g = grid;
          all.onclick = () => selectGroup(g);
        }
        const as = albumOf.get(p.path);
        if (as) {
          let show1 = false;
          for (const a of as) {
            const key = `${a.id}|${m}`;
            if (!placed.has(key)) {
              placed.add(key);
              grid.append(stackCell(a, key, p, counts.get(key)));
            }
            if (expanded.has(key)) show1 = true;
          }
          // 有任何一本展開就顯示(只顯示一次)
          if (!show1) return;
        }
        grid.append(cell(p, () => show(i)));
      });
    }

    function cell(p, onOpen) {
      const b = h("button", `ph-cell ${selected.has(p.path) ? "sel" : ""}`);
      b.dataset.path = p.path;
      b.title = `${p.path}\n${dateText(p.taken)}${p.place ? ` · ${p.place}` : ""}`;
      const t = h("img");
      t.loading = "lazy";
      t.decoding = "async";
      t.alt = p.path;
      t.src = thumbUrl(p, "s");
      t.draggable = false;
      t.onerror = () => b.classList.add("broken");
      const th = h("span", "ph-thumb");
      th.append(t);
      if (p.video) th.append(h("span", "ph-badge", `▶ ${fmtDur(p.duration)}`));
      else if (p.live) th.append(h("span", "ph-badge live", "LIVE"));
      b.append(th);
      // 電腦: 縮圖下面寫拍攝地點(手機格子小, 不放)
      if (!mobile) b.append(h("span", "ph-place", p.place || ""));
      b.onclick = (e) => {
        if (eatClick) return;
        // Shift: 從上一次點的那張選到這張(還沒開始選取就直接開始)
        if (e.shiftKey && !selecting) startSelecting();
        if (!selecting) return onOpen();
        const cs = e.shiftKey && anchor ? cellList() : null;
        const a = cs ? cs.findIndex((c) => c.dataset.path === anchor) : -1;
        if (a >= 0) {
          const i = cs.indexOf(b);
          for (let k = Math.min(a, i); k <= Math.max(a, i); k++) setSel(cs[k], true);
        } else setSel(b, !selected.has(p.path));
        anchor = p.path;
        paintSelect();
      };
      return b;
    }

    // ---- 那年今日 ----
    function renderMemoriesBanner() {
      const mem = memoriesOf(items);
      if (!mem.length) return;
      const now = new Date().getFullYear();
      const years = [...new Set(mem.map((p) => now - yearOf(p)))].sort((a, b) => a - b);
      const b = h("button", "ph-memories");
      const thumbs = h("div", "ph-mem-thumbs");
      for (const p of mem.slice(0, 4)) {
        const t = h("img");
        t.loading = "lazy";
        t.alt = "";
        t.src = thumbUrl(p, "s");
        thumbs.append(t);
      }
      const txt = h("div", "ph-mem-text");
      txt.append(h("b", null, "那年今日"), h("span", null, `${years.map((y) => `${y} 年前`).join("、")}的今天 · ${mem.length} 張`));
      b.append(thumbs, txt);
      b.onclick = () => openAlbum({ kind: "memories", key: "", title: "那年今日" });
      body.append(b);
    }

    // ---- 相簿 ----
    function albumCard(title, sub, cover, onClick, cls = "") {
      const b = h("button", `ph-acard ${cls}`);
      const c = h("div", "ph-acover");
      if (cover) {
        const t = h("img");
        t.loading = "lazy";
        t.alt = "";
        t.src = thumbUrl(cover, "s");
        t.onerror = () => t.remove();
        c.append(t);
      }
      b.append(c, h("b", "ph-atitle", title), h("span", "ph-asub", sub));
      b.onclick = onClick;
      return b;
    }

    function renderAlbums() {
      const section = (title) => {
        body.append(h("h3", "ph-month", title));
        const g = h("div", "ph-agrid");
        body.append(g);
        return g;
      };
      // 自己建的
      const mine = section("我的相簿");
      const mem = memoriesOf(items);
      if (mem.length) mine.append(albumCard("那年今日", `${mem.length} 張`, mem[0], () => openAlbum({ kind: "memories", key: "", title: "那年今日" })));
      for (const a of albums) {
        const ps = photosOf({ kind: "user", key: a.id });
        mine.append(albumCard(a.name, `${ps.length} 張`, ps[0], () => openAlbum({ kind: "user", key: a.id, title: a.name })));
      }
      const add = albumCard("新增相簿", "", null, () => newAlbum([]), "ph-anew");
      add.querySelector(".ph-acover").textContent = "+";
      mine.append(add);
      // 依地點
      const byPlace = new Map();
      for (const p of items) if (p.place) byPlace.set(p.place, [...(byPlace.get(p.place) || []), p]);
      if (byPlace.size) {
        const g = section("地點");
        [...byPlace.entries()]
          .sort((a, b) => b[1].length - a[1].length || b[1][0].taken - a[1][0].taken)
          .forEach(([name, ps]) => {
            const [y1, y2] = [yearOf(ps[ps.length - 1]), yearOf(ps[0])];
            g.append(albumCard(name, `${ps.length} 張 · ${y1 === y2 ? y1 : `${y1}–${y2}`}`, ps[0], () => openAlbum({ kind: "place", key: name, title: name })));
          });
      }
      // 依年份
      const byYear = new Map();
      for (const p of items) byYear.set(yearOf(p), [...(byYear.get(yearOf(p)) || []), p]);
      if (byYear.size) {
        const g = section("年份");
        [...byYear.entries()]
          .sort((a, b) => b[0] - a[0])
          .forEach(([y, ps]) => g.append(albumCard(`${y} 年`, `${ps.length} 張`, ps[0], () => openAlbum({ kind: "year", key: y, title: `${y} 年` }))));
      }
      renderAiBox();
      if (byPlace.size) body.append(h("div", "ph-credit", "地名資料: GeoNames (CC BY 4.0)"));
    }

    // ---- 重複的照片 ----
    const fmtSize = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    /** 這組裡建議留下的: 解析度最高 → 檔案最大 → 有 EXIF 時間 → 在相簿裡 → 拍攝時間早的 */
    function dupBest(g) {
      const inAlbum = (p) => albums.some((a) => a.paths.includes(p.path));
      const px = (x) => (x.dim ? x.dim[0] * x.dim[1] : 0);
      const score = (x) => [px(x), x.p.size, x.p.exif ? 1 : 0, inAlbum(x.p) ? 1 : 0, -x.p.taken];
      let best = g[0];
      for (const x of g.slice(1)) {
        const a = score(x);
        const b = score(best);
        const i = a.findIndex((v, k) => v !== b[k]);
        if (i >= 0 && a[i] > b[i]) best = x;
      }
      return best;
    }
    /** 伺服器的組 → [{p, dim, sha}](已經不在的照片拿掉; 剩不到兩張的組不算) */
    function dupGroups() {
      if (!dupData) return [];
      const byPath = new Map(items.map((p) => [p.path, p]));
      return dupData.groups
        .map((g) => g.items.map((x) => ({ ...x, p: byPath.get(x.path) })).filter((x) => x.p))
        .filter((g) => g.length > 1);
    }
    const keepOf = (x, best) => (dupKeep.has(x.path) ? dupKeep.get(x.path) : x === best);

    async function loadDups() {
      clearTimeout(dupTimer);
      try {
        const r = await fetch("/api/photos/dups", { cache: "no-store" });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      } catch (e) {
        return { error: e.message };
      }
    }

    async function renderDups() {
      const box = h("div", "ph-dups");
      body.append(box);
      if (!dupData) box.append(h("div", "ph-empty", "比對中…"));
      else drawDups(box);
      const d = await loadDups();
      if (!box.isConnected || tab !== "dups") return;
      if (d.error) {
        box.replaceChildren(h("div", "ph-empty", `讀取失敗: ${d.error}`));
        return;
      }
      const changed = !dupData || JSON.stringify(dupData.groups) !== JSON.stringify(d.groups);
      dupData = d;
      // 組沒變: 只更新進度(不要整個重畫, 正在按的按鈕不會不見)
      if (changed) drawDups(box);
      else drawDupProgress(box);
      $(".ph-count").textContent = `${dupGroups().length} 組`;
      // 還在算: 3 秒後再問一次
      if (d.job.running || d.missing) dupTimer = setTimeout(() => tab === "dups" && viewer.hidden && box.isConnected && renderDupsKeep(), 3000);
    }
    /** 重畫重複分頁(留在原本捲到的地方) */
    function renderDupsKeep() {
      const top = body.scrollTop;
      body.replaceChildren();
      renderDups();
      body.scrollTop = top;
    }

    function drawDupProgress(box) {
      const old = box.querySelector(".ph-dup-progress");
      const j = dupData.job || {};
      let el = null;
      if (j.running || dupData.missing) {
        el = h("div", "ph-dup-progress");
        const left = j.running ? Math.max(0, j.total - j.done) : dupData.missing;
        el.append(h("span", null, `還有 ${left} 張照片在比對(第一次會比較久), 找到的會陸續出現…`));
        if (j.total) {
          const bar = h("div", "ph-upbar-track");
          const i = h("i");
          i.style.width = `${Math.round((100 * j.done) / j.total)}%`;
          bar.append(i);
          el.append(bar);
        }
      }
      if (old && el) old.replaceWith(el);
      else if (old) old.remove();
      else if (el) box.prepend(el);
    }

    function drawDups(box) {
      box.replaceChildren();
      const groups = dupGroups();
      drawDupProgress(box);
      if (!groups.length) {
        if (!(dupData.job.running || dupData.missing)) box.append(h("div", "ph-empty", "沒有看起來重複的照片 🎉"));
        return;
      }
      const head = h("div", "ph-dup-head");
      head.append(
        h("div", "ph-dup-note", "這些照片看起來很像(同一張存了兩份、縮小過的、連拍)。每組勾選要留下的, 其他的刪除; 預設留下解析度最高的一張。刪除會丟到資源回收桶, 可以還原。"),
      );
      const all = h("button", "ph-btn danger");
      const toDelete = () => groups.flatMap((g) => g.filter((x) => !keepOf(x, dupBest(g)) && g.some((y) => keepOf(y, dupBest(g)))).map((x) => x.path));
      const paintAll = () => {
        const n = toDelete().length;
        all.textContent = `全部照勾選的刪除(${n} 張)`;
        all.disabled = !n;
      };
      all.onclick = () => dupDelete(toDelete());
      head.append(all);
      box.append(head);
      groups.forEach((g) => {
        const best = dupBest(g);
        const card = h("section", "ph-dup");
        const top = h("div", "ph-dup-top");
        const title = h("b", null, `${dateText(g[0].p.taken, false)} · ${g.length} 張`);
        const del = h("button", "ph-btn danger");
        const skip = h("button", "ph-btn ghost", "不是重複");
        skip.title = "這幾張之後不再列出";
        skip.onclick = () => dupIgnore(g.map((x) => x.path));
        top.append(title, h("span", "ph-dup-gap"), skip, del);
        const row = h("div", "ph-dup-row");
        const paint = () => {
          const keep = g.filter((x) => keepOf(x, best));
          const n = g.length - keep.length;
          del.textContent = keep.length ? `刪除 ${n} 張` : "至少要留一張";
          del.disabled = !keep.length || !n;
          row.querySelectorAll(".ph-dup-item").forEach((el, i) => {
            const k = keepOf(g[i], best);
            el.classList.toggle("keep", k);
            el.querySelector(".ph-dup-keep").textContent = k ? "✓ 留下" : "刪除";
          });
          paintAll();
        };
        del.onclick = () => dupDelete(g.filter((x) => !keepOf(x, best)).map((x) => x.path));
        g.forEach((x, i) => {
          const p = x.p;
          const it = h("div", "ph-dup-item");
          const th = h("button", "ph-dup-thumb");
          th.title = "看大圖";
          const im = h("img");
          im.loading = "lazy";
          im.decoding = "async";
          im.alt = p.path;
          im.src = thumbUrl(p, "s");
          th.append(im);
          if (x.sha) th.append(h("span", "ph-badge", "完全相同"));
          else if (p.live) th.append(h("span", "ph-badge live", "LIVE"));
          th.onclick = () => {
            list = g.map((y) => y.p);
            show(i);
          };
          const info = h("div", "ph-dup-info");
          const line = (t, cls) => t && info.append(h("div", cls || null, t));
          line(dateText(p.taken) + (p.exif ? "" : "(檔案時間)"));
          line([x.dim ? `${x.dim[0]}×${x.dim[1]}` : "", fmtSize(p.size)].filter(Boolean).join(" · "));
          line(p.path, "ph-dup-path");
          const inA = albums.filter((a) => a.paths.includes(p.path)).map((a) => a.name);
          if (inA.length) line(`相簿: ${inA.join("、")}`);
          if (x === best) line("建議留下", "ph-dup-best");
          const kb = h("button", "ph-dup-keep");
          kb.onclick = () => {
            dupKeep.set(x.path, !keepOf(x, best));
            paint();
          };
          it.append(th, info, kb);
          row.append(it);
        });
        card.append(top, row);
        box.append(card);
        paint();
      });
    }

    async function dupDelete(paths) {
      if (!paths.length) return;
      if (await remove(paths)) {
        for (const p of paths) dupKeep.delete(p);
        if (dupData) {
          const gone = new Set(paths);
          for (const g of dupData.groups) g.items = g.items.filter((x) => !gone.has(x.path));
        }
        render();
      }
    }

    async function dupIgnore(paths) {
      try {
        const r = await fetch("/api/photos/dups", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paths }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        if (dupData) {
          const set = new Set(paths);
          dupData.groups = dupData.groups.filter((g) => !g.items.every((x) => set.has(x.path)));
        }
        toast("這組不會再出現");
        render();
      } catch (e) {
        toast(`無法儲存: ${e.message}`, false);
      }
    }

    function openAlbum(o) {
      open = o;
      setSelecting(false);
      render();
      body.scrollTop = 0;
    }
    function closeAlbum() {
      open = null;
      setSelecting(false);
      render();
    }

    function renderAlbumHead() {
      const head = h("div", "ph-ahead");
      const back = h("button", "ph-aback");
      back.innerHTML = `${ICON.back}<span>${tab === "photos" ? "照片" : "相簿"}</span>`;
      back.setAttribute("data-edge-back", "");
      back.onclick = closeAlbum;
      head.append(back, h("h3", null, open.title));
      if (open.kind === "user") {
        const ren = h("button", "ph-btn ghost", "重新命名");
        ren.onclick = () => renameAlbum(open.key);
        const del = h("button", "ph-btn ghost", "刪除相簿");
        del.onclick = () => deleteAlbum(open.key);
        const acts = h("div", "ph-aacts");
        acts.append(ren, del);
        head.append(acts);
      }
      body.append(head);
    }

    async function albumOp(req) {
      const r = await fetch("/api/photos/albums", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      });
      if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
      return r.json();
    }

    function showModal(onClose) {
      modal.hidden = false;
      // 只在點到遮罩時關閉; 不能寫成 e.target === modal && …: onclick 回傳 false 會取消點擊(表單送不出去、勾選框勾不起來)
      modal.onclick = (e) => {
        if (e.target === modal) onClose();
      };
      dlg.onkeydown = (e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      };
    }

    /** 輸入名稱的對話框; 取消時是 null */
    function ask(title, value, okText) {
      return new Promise((done) => {
        dlg.replaceChildren();
        const f = h("form", "ph-form");
        const inp = h("input", "ph-input");
        inp.value = value || "";
        inp.maxLength = 100;
        inp.placeholder = "相簿名稱";
        const row = h("div", "ph-dlg-btns");
        const cancel = h("button", "ph-btn ghost", "取消");
        cancel.type = "button";
        const ok = h("button", "ph-btn", okText);
        row.append(cancel, ok);
        f.append(h("h3", null, title), inp, row);
        dlg.append(f);
        const finish = (v) => {
          modal.hidden = true;
          done(v);
        };
        cancel.onclick = () => finish(null);
        f.onsubmit = (e) => {
          e.preventDefault();
          if (inp.value.trim()) finish(inp.value.trim());
        };
        showModal(() => finish(null));
        setTimeout(() => (inp.focus(), inp.select()), 30);
      });
    }

    async function newAlbum(paths) {
      const name = await ask(paths.length ? `新相簿(${paths.length} 張)` : "新增相簿", "", "建立");
      if (!name) return null;
      try {
        const d = await albumOp({ op: "create", name, paths });
        await load(true);
        toast(paths.length ? `已建立「${name}」, 加入 ${paths.length} 張` : `已建立「${name}」`);
        return d.album;
      } catch (e) {
        toast(`無法建立相簿: ${e.message}`, false);
        return null;
      }
    }
    async function renameAlbum(id) {
      const a = albums.find((x) => x.id === id);
      const name = a && (await ask("重新命名相簿", a.name, "儲存"));
      if (!name || name === a.name) return;
      try {
        await albumOp({ op: "rename", id, name });
        if (open && open.key === id) open.title = name;
        await load(true);
      } catch (e) {
        toast(`無法重新命名: ${e.message}`, false);
      }
    }
    async function deleteAlbum(id) {
      const a = albums.find((x) => x.id === id);
      if (!a || !confirm(`刪除相簿「${a.name}」?\n\n只刪相簿, 照片本身不會刪除。`)) return;
      try {
        await albumOp({ op: "delete", id });
        open = null;
        await load(true);
        toast(`已刪除相簿「${a.name}」`);
      } catch (e) {
        toast(`無法刪除相簿: ${e.message}`, false);
      }
    }

    /** 選一個相簿把照片加進去(或建新的); 回傳有沒有加 */
    function pickAlbum(paths) {
      return new Promise((done) => {
        dlg.replaceChildren(h("h3", null, `加入相簿(${paths.length} 張)`));
        const ul = h("div", "ph-pick");
        const finish = (v) => {
          modal.hidden = true;
          done(v);
        };
        for (const a of albums) {
          const b = h("button", "ph-pick-row");
          const cover = photosOf({ kind: "user", key: a.id })[0];
          const c = h("span", "ph-pick-cover");
          if (cover) {
            const t = h("img");
            t.src = thumbUrl(cover, "s");
            t.alt = "";
            c.append(t);
          }
          b.append(c, h("b", null, a.name), h("span", "ph-asub", `${a.paths.length} 張`));
          b.onclick = async () => {
            finish(true);
            try {
              const d = await albumOp({ op: "add", id: a.id, paths });
              await load(true);
              toast(d.count ? `已加入「${a.name}」${d.count} 張` : `都已經在「${a.name}」裡了`);
            } catch (e) {
              toast(`無法加入: ${e.message}`, false);
            }
          };
          ul.append(b);
        }
        const nb = h("button", "ph-pick-row ph-pick-new");
        nb.append(h("span", "ph-pick-cover", "+"), h("b", null, "新相簿…"));
        nb.onclick = async () => done(!!(await newAlbum(paths)));
        ul.append(nb);
        const cancel = h("button", "ph-btn ghost", "取消");
        cancel.onclick = () => finish(false);
        const row = h("div", "ph-dlg-btns");
        row.append(cancel);
        dlg.append(ul, row);
        showModal(() => finish(false));
        (albums.length ? ul.firstChild : nb).focus();
      });
    }

    // ---- 地圖 ----
    let map = null;
    let layer = null;
    let mapKey = "";
    async function renderMap() {
      const gps = items.filter((p) => p.gps);
      const note = $(".ph-map-note");
      note.textContent = "沒有含拍攝地點的照片(手機拍照時要開啟定位)";
      note.hidden = !!gps.length;
      let L;
      try {
        L = await loadLeaflet();
      } catch (e) {
        note.hidden = false;
        note.textContent = e.message;
        return;
      }
      if (closed || tab !== "map") return;
      if (!map) {
        map = L.map($(".ph-map"), { zoomControl: !mobile, worldCopyJump: true });
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        }).addTo(map);
        layer = L.layerGroup().addTo(map);
        map.on("zoomend", drawPins);
        map.setView([23.7, 121], 7);
      }
      map.invalidateSize();
      const key = JSON.stringify(gps.map((p) => [p.path, p.gps]));
      if (key !== mapKey) {
        const first = !mapKey;
        mapKey = key;
        if (first && gps.length) map.fitBounds(L.latLngBounds(gps.map((p) => p.gps)), { padding: [40, 40], maxZoom: 15 });
        drawPins();
      }
    }

    /** 依目前縮放, 把靠近的照片合成一個圖釘(顯示最新一張與張數) */
    function drawPins() {
      if (!map) return;
      const L = window.L;
      const z = map.getZoom();
      const CELL = mobile ? 64 : 80;
      const groups = new Map();
      for (const p of items) {
        if (!p.gps) continue;
        const pt = map.project(p.gps, z);
        const k = `${Math.floor(pt.x / CELL)},${Math.floor(pt.y / CELL)}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(p);
      }
      layer.clearLayers();
      for (const ps of groups.values()) {
        const lat = ps.reduce((s, p) => s + p.gps[0], 0) / ps.length;
        const lng = ps.reduce((s, p) => s + p.gps[1], 0) / ps.length;
        const icon = L.divIcon({
          className: "ph-pin",
          html: `<img src="${thumbUrl(ps[0], "s")}" alt="">${ps.length > 1 ? `<span>${ps.length}</span>` : ""}`,
          iconSize: [52, 52],
          iconAnchor: [26, 26],
        });
        const m = L.marker([lat, lng], { icon, title: `${ps[0].place || ""} ${ps.length} 張`.trim() });
        m.on("click", () => {
          const b = L.latLngBounds(ps.map((p) => p.gps));
          // 還可以放大分開的就放大, 不然打開這幾張
          if (ps.length > 1 && map.getZoom() < 17 && map.distance(b.getSouthWest(), b.getNorthEast()) > 30) {
            map.fitBounds(b, { padding: [60, 60], maxZoom: 18 });
          } else {
            list = ps;
            show(0);
          }
        });
        layer.addLayer(m);
      }
    }

    // ---- 選取、刪除 ----
    function paintSelect() {
      root.classList.toggle("ph-selecting", selecting);
      $(".ph-main-actions").hidden = selecting;
      $(".ph-sel-actions").hidden = !selecting;
      const n = selected.size;
      const del = $(".ph-del-sel");
      del.disabled = !n;
      del.textContent = n ? `刪除 ${n} 張` : "刪除";
      $(".ph-add-sel").disabled = !n;
      $(".ph-rm-sel").disabled = !n;
      setCount();
      // 每個月的「全選」: 整個月都選了就變「取消全選」
      body.querySelectorAll(".ph-msel").forEach((btn) => {
        const g = btn.parentElement.nextElementSibling;
        const cs = g ? [...g.querySelectorAll(".ph-cell")] : [];
        btn.textContent = cs.length && cs.every((c) => selected.has(c.dataset.path)) ? "取消全選" : "全選";
      });
    }
    function setSelecting(on) {
      selecting = on;
      anchor = null;
      selected.clear();
      body.querySelectorAll(".ph-cell.sel").forEach((c) => c.classList.remove("sel"));
      paintSelect();
    }
    const cellList = () => [...body.querySelectorAll(".ph-cell")];
    function setSel(c, on) {
      const p = c.dataset.path;
      if (on) selected.add(p);
      else selected.delete(p);
      c.classList.toggle("sel", on);
    }
    /** 開始選取但不重畫(長按、Shift 點的時候格子要留著); 那年今日的橫幅拿掉 */
    function startSelecting() {
      setSelecting(true);
      body.querySelector(".ph-memories")?.remove();
    }
    /** 一個月全選; 已經全選了就全部取消 */
    function selectGroup(g) {
      if (!selecting) startSelecting();
      const cs = [...g.querySelectorAll(".ph-cell")];
      const on = !cs.every((c) => selected.has(c.dataset.path));
      cs.forEach((c) => setSel(c, on));
      anchor = null;
      paintSelect();
    }

    // 手機: 長按縮圖開始選取, 不放開滑過去把一整段選起來(拉到上下邊緣會自動捲動)
    let press = null;
    let drag = null;
    let eatClick = false;
    function dragTo(x, y) {
      const c = document.elementFromPoint(x, y)?.closest(".ph-cell");
      const i = c ? drag.cells.indexOf(c) : -1;
      if (i < 0 || i === drag.last) return;
      drag.last = i;
      const lo = Math.min(drag.start, i);
      const hi = Math.max(drag.start, i);
      drag.cells.forEach((cc, k) => setSel(cc, k >= lo && k <= hi ? drag.on : drag.before.has(cc.dataset.path)));
      paintSelect();
    }
    function dragScroll() {
      if (!drag) return;
      const r = body.getBoundingClientRect();
      const edge = 56;
      const v = drag.y < r.top + edge ? -Math.ceil((r.top + edge - drag.y) / 4) : drag.y > r.bottom - edge ? Math.ceil((drag.y - r.bottom + edge) / 4) : 0;
      if (v) {
        body.scrollTop += v;
        dragTo(drag.x, drag.y);
      }
      requestAnimationFrame(dragScroll);
    }
    function endPress() {
      if (press) clearTimeout(press.timer);
      press = null;
      if (drag) {
        drag = null;
        // 長按放開後瀏覽器可能還會送一個 click, 不要讓它又切換一次
        eatClick = true;
        setTimeout(() => (eatClick = false), 400);
      }
    }
    body.addEventListener(
      "touchstart",
      (e) => {
        endPress();
        const c = e.touches.length === 1 && e.target.closest(".ph-cell");
        if (!c) return;
        const t = e.touches[0];
        press = {
          x: t.clientX,
          y: t.clientY,
          timer: setTimeout(() => {
            press = null;
            if (!c.isConnected) return;
            if (!selecting) startSelecting();
            navigator.vibrate?.(15);
            const cells = cellList();
            const p = c.dataset.path;
            drag = { cells, start: cells.indexOf(c), last: -1, on: !selected.has(p), before: new Set(selected), x: t.clientX, y: t.clientY };
            anchor = p;
            dragTo(t.clientX, t.clientY);
            requestAnimationFrame(dragScroll);
          }, 450),
        };
      },
      { passive: true },
    );
    body.addEventListener(
      "touchmove",
      (e) => {
        const t = e.touches[0];
        if (press && Math.hypot(t.clientX - press.x, t.clientY - press.y) > 10) endPress();
        if (!drag) return;
        e.preventDefault();
        drag.x = t.clientX;
        drag.y = t.clientY;
        dragTo(t.clientX, t.clientY);
      },
      { passive: false },
    );
    body.addEventListener("touchend", endPress);
    body.addEventListener("touchcancel", endPress);
    // 長按不要跳出圖片的選單
    body.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".ph-cell") && (press || drag || selecting)) e.preventDefault();
    });

    // 那年今日的橫幅在選取時不顯示
    $(".ph-select").onclick = () => {
      setSelecting(true);
      if (!open) render();
    };
    $(".ph-sel-cancel").onclick = () => {
      setSelecting(false);
      if (!open) render();
    };
    $(".ph-add-sel").onclick = async () => {
      if (selected.size && (await pickAlbum([...selected]))) {
        setSelecting(false);
        render();
      }
    };
    $(".ph-rm-sel").onclick = async () => {
      if (!selected.size || !open || open.kind !== "user") return;
      try {
        const d = await albumOp({ op: "remove", id: open.key, paths: [...selected] });
        setSelecting(false);
        await load(true);
        toast(`已從相簿移出 ${d.count} 張(照片本身還在)`);
      } catch (e) {
        toast(`無法移出: ${e.message}`, false);
      }
    };

    /** 丟到資源回收桶; 回傳有沒有刪掉 */
    async function remove(paths) {
      const msg = paths.length === 1 ? `刪除「${baseName(paths[0])}」?` : `刪除這 ${paths.length} 張照片?`;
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
          // 重新讀一次(失敗的還會在; 相簿裡的也拿掉了)
          const [r2, ra] = await Promise.all([
            fetch("/api/photos", { cache: "no-store" })
              .then((x) => x.json())
              .catch(() => null),
            fetch("/api/photos/albums", { cache: "no-store" })
              .then((x) => x.json())
              .catch(() => null),
          ]);
          items = r2 ? r2.items : items.filter((p) => !paths.includes(p.path));
          lastKey = JSON.stringify(items.map((p) => [p.path, p.mtime]));
          if (ra) {
            albums = ra.albums;
            lastAlbums = JSON.stringify(albums);
          }
          const still = new Set(items.map((p) => p.path));
          for (const p of paths) if (!still.has(p)) selected.delete(p);
          mapKey = "-";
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
      const p = list[index];
      if (!p) return;
      const i = index;
      const fromMap = tab === "map";
      const before = list;
      if (!(await remove([p.path]))) return;
      render();
      // 地圖上點開的那幾張: 拿掉刪除的繼續看
      if (fromMap) list = before.filter((x) => x.path !== p.path);
      if (!list.length) hide();
      else show(Math.min(i, list.length - 1));
    }

    // ---- 上傳 ----
    let upload = null;
    const fileInput = $(".ph-file");
    $(".ph-upload").onclick = () => fileInput.click();
    fileInput.onchange = () => {
      const files = [...fileInput.files];
      fileInput.value = "";
      uploadFiles(files);
    };

    function putFile(f, onProgress) {
      return new Promise((ok, fail) => {
        const x = new XMLHttpRequest();
        upload.xhr = x;
        x.open("PUT", `/api/photos/upload?name=${enc(f.name)}&mtime=${f.lastModified || 0}`);
        x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
        x.onload = () => {
          if (x.status >= 200 && x.status < 300) {
            try {
              ok(JSON.parse(x.responseText));
            } catch {
              ok({});
            }
          } else fail(new Error(x.responseText || `HTTP ${x.status}`));
        };
        x.onerror = () => fail(new Error("連線中斷"));
        x.onabort = () => fail(new Error("已取消"));
        x.send(f);
      });
    }

    /** 依序上傳(一次一個), 顯示進度; 已經有的(同名同大小)不傳 */
    async function uploadFiles(files) {
      files = files.filter((f) => f && f.name);
      if (!files.length) return;
      if (upload) {
        upload.queue.push(...files);
        upload.total += files.length;
        return;
      }
      const have = new Set(items.map((p) => `${baseName(p.path).toLowerCase()}|${p.size}`));
      upload = { queue: [...files], total: files.length, done: 0, ok: 0, dup: 0, bad: [], xhr: null, cancel: false };
      const bar = $(".ph-upbar");
      const text = $(".ph-upbar-text");
      const fill = $(".ph-upbar-track i");
      bar.hidden = false;
      const paint = (name, frac) => {
        text.textContent = `上傳中 ${upload.done + 1}/${upload.total} · ${name}`;
        fill.style.width = `${(((upload.done + frac) / upload.total) * 100).toFixed(1)}%`;
      };
      while (upload.queue.length && !upload.cancel) {
        const f = upload.queue.shift();
        const key = `${f.name.toLowerCase()}|${f.size}`;
        if (!UPLOAD_EXT.test(f.name)) {
          upload.bad.push(`${f.name}: 不是照片或影片`);
        } else if (have.has(key)) {
          upload.dup++;
        } else {
          paint(f.name, 0);
          try {
            const d = await putFile(f, (n) => paint(f.name, f.size ? n / f.size : 0));
            if (d.dup) upload.dup++;
            else upload.ok++;
            have.add(key);
          } catch (e) {
            if (upload.cancel) break;
            upload.bad.push(`${f.name}: ${e.message}`);
          }
        }
        upload.done++;
      }
      const u = upload;
      upload = null;
      bar.hidden = true;
      fill.style.width = "0";
      const parts = [];
      if (u.ok) parts.push(`已上傳 ${u.ok} 個`);
      if (u.dup) parts.push(`${u.dup} 個已經有了`);
      if (u.cancel) parts.push("已取消");
      if (u.bad.length) parts.push(`${u.bad.length} 個失敗(${u.bad[0]})`);
      if (u.ok) {
        tab = "photos";
        open = null;
        setSelecting(false);
        await load(true);
        body.scrollTop = 0;
      }
      toast(parts.join(", ") || "沒有上傳", !u.bad.length);
    }
    $(".ph-up-cancel").onclick = () => {
      if (!upload) return;
      upload.cancel = true;
      upload.queue = [];
      if (upload.xhr) upload.xhr.abort();
    };

    // 電腦: 拖檔案進來上傳
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    root.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      $(".ph-drop").hidden = false;
    });
    root.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    root.addEventListener("dragleave", () => {
      if (--dragDepth <= 0) {
        dragDepth = 0;
        $(".ph-drop").hidden = true;
      }
    });
    root.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $(".ph-drop").hidden = true;
      uploadFiles([...e.dataTransfer.files]);
    });

    // 手機: 從分享選單進來的照片(service worker 先存在 cache)
    async function takeShared() {
      if (!window.CNG6Share || !window.caches) return;
      window.CNG6Share = false;
      try {
        const cache = await caches.open("cng6-share");
        const files = [];
        for (const req of await cache.keys()) {
          // 分享的文字是互傳的
          if (req.url.endsWith("/share/text")) continue;
          const r = await cache.match(req);
          if (r) {
            const blob = await r.blob();
            const name = decodeURIComponent(r.headers.get("x-name") || "") || `shared-${Date.now()}.jpg`;
            files.push(new File([blob], name, { type: blob.type, lastModified: Number(r.headers.get("x-mtime")) || Date.now() }));
          }
          await cache.delete(req);
        }
        if (files.length) uploadFiles(files);
      } catch (e) {
        toast(`無法讀取分享的照片: ${e.message}`, false);
      }
    }

    // ---- 分頁 ----
    // 搜尋: 打字後稍等再找; 在相簿列表或地圖時切到照片
    let searchTimer = null;
    searchEl.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (searchEl.value.trim() && (tab === "map" || tab === "dups" || (tab === "albums" && !open))) {
          tab = "photos";
          open = null;
        }
        setSelecting(false);
        render();
        body.scrollTop = 0;
      }, 250);
    });

    root.querySelectorAll(".ph-tabs button").forEach((b) => {
      b.onclick = () => {
        if (tab === b.dataset.tab && !open) return;
        tab = b.dataset.tab;
        open = null;
        setSelecting(false);
        render();
        body.scrollTop = 0;
      };
    });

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
      const p = list[index];
      if (p && p.live) playVideo(p.live, p.mtime, { live: true });
    };

    // ---- 檢視 ----
    function show(i) {
      if (!list.length) return;
      index = (i + list.length) % list.length;
      const p = list[index];
      // 手機: 一打開只看照片(上面的按鈕列、日期、AI 摘要都先藏起來), 點照片中間才出現
      if (mobile && viewer.hidden) viewer.classList.add("ph-chrome-off");
      // 手機: 藏起 App 的標題列(總覽 / 相片)和底部分頁。iOS 上捲動區裡的 fixed 蓋不住它們, 直接藏掉最可靠
      if (mobile) document.documentElement.classList.add("m-immersive");
      viewer.hidden = false;
      root.classList.add("ph-viewing");
      stopVideo();
      liveBtn.hidden = !p.live;
      img.classList.add("loading");
      img.onload = () => img.classList.remove("loading");
      img.src = thumbUrl(p, "l");
      if (p.video) playVideo(p.path, p.mtime);
      $(".ph-date").textContent = `${dateText(p.taken)}${p.exif ? "" : "(檔案時間)"}${p.place ? ` · ${p.place}` : ""}`;
      $(".ph-name").textContent = `${p.path} · ${index + 1}/${list.length}`;
      $(".ph-caption").textContent = p.caption || "";
      $(".ph-caption").hidden = !p.caption;
      const dl = $(".ph-dl");
      dl.href = fileUrl(p);
      dl.setAttribute("download", baseName(p.path));
      // 先載入下一張
      const n = list[(index + 1) % list.length];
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
      document.documentElement.classList.remove("m-immersive");
      root.classList.remove("ph-viewing");
      img.removeAttribute("src");
      if (tab === "map") list = items.filter((p) => p.gps);
      else {
        const cell = body.querySelectorAll(".ph-cell")[index];
        if (cell) cell.scrollIntoView({ block: "nearest" });
      }
    }
    const step = (d) => show(index + d);

    function startSlide() {
      clearInterval(slide);
      slide = list[index] && list[index].video ? -1 : setInterval(() => step(1), SLIDE_MS);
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
    $(".ph-addone").onclick = () => {
      const p = list[index];
      if (!p) return;
      stopSlide();
      pickAlbum([p.path]);
    };
    $(".ph-slides").onclick = () => {
      show(index >= 0 && index < list.length ? index : 0);
      startSlide();
    };
    viewer.tabIndex = -1;
    viewer.addEventListener("keydown", (e) => {
      if (!modal.hidden) return;
      if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === " " && list[index] && list[index].video) video.paused ? video.play() : video.pause();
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
        if (tab !== "photos" || open) {
          tab = "photos";
          open = null;
          render();
        }
        list = items;
        const i = items.findIndex((p) => p.path === path);
        if (i >= 0) show(i);
      };
      if (items.length) go();
      else load().then(go);
    };
    openers.add(opener);

    const timer = setInterval(() => !document.hidden && viewer.hidden && modal.hidden && !upload && load(), 30000);
    load().then(() => {
      if (pending) {
        const p = pending;
        pending = null;
        opener(p);
      }
      takeShared();
    });

    return () => {
      closed = true;
      document.documentElement.classList.remove("m-immersive");
      stopSlide();
      stopVideo();
      clearInterval(timer);
      openers.delete(opener);
      document.removeEventListener("fullscreenchange", onFs);
      if (upload) $(".ph-up-cancel").click();
      if (map) map.remove();
    };
  }

  return { mount, openPhoto, thumbUrl };
})();

if (typeof Apps !== "undefined") Apps.registerView("photos", PhotosApp);
