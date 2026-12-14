// cng6 音樂: 網頁播放器(PC 視窗與手機共用), 下載與播放清單
//
// - 播放器只有一個(MusicPlayer), 關掉視窗或離開頁面也會繼續播
//   PC: 選單列顯示正在播放; 手機: 分頁列上方浮出迷你播放列
// - 歌詞: <名稱>.<語言>.srt|lrc|vtt, 依播放時間同步捲動; 沒有歌詞的歌播放時自動從網路(LRCLIB)找
// - 依歌手、專輯瀏覽(歌手沒有標籤時從歌名「歌手 - 歌名」判斷); 依資料夾瀏覽(music 裡的子資料夾)
// - 下載、刪除、播放清單都執行 music 指令(和 CLI 相同, TUI 的 Message 會留紀錄)
// - PC: 側欄和中間的分隔線可以左右拉(記住寬度, 點兩下回到原來的)
// - 收音機: 公開的電台目錄(Radio Browser), 預設列出台灣的電台; 我的最愛存在伺服器(每台裝置共用)
"use strict";

// ==========================================================================
// 畫面
// ==========================================================================
const MusicApp = (() => {
  const ICON = {
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    prev: `<svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5.5v13L9.5 12z" fill="currentColor"/></svg>`,
    next: `<svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM4 5.5v13L14.5 12z" fill="currentColor"/></svg>`,
    shuffle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>`,
    repeat: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/></svg>`,
    lyrics: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.4A8 8 0 1 1 21 12z"/><path d="M8 10h8M8 14h5"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
    more: `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg>`,
    note: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
    mute: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>`,
    volume: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>`,
    down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>`,
    mic: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>`,
    disc: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>`,
    back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
    edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`,
    clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
    star: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1.1 6.2L12 17.4l-5.6 2.9 1.1-6.2L3 9.7l6.2-.9z"/></svg>`,
    moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>`,
    radio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12" rx="2"/><path d="M7 8l10-5"/><circle cx="15.5" cy="14" r="2.5"/><path d="M6.5 12.5h4M6.5 15.5h4"/></svg>`,
    starOn: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1.1 6.2L12 17.4l-5.6 2.9 1.1-6.2L3 9.7l6.2-.9z"/></svg>`,
    listAdd: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h12M3 12h12M3 18h7M18 14v7M14.5 17.5h7"/></svg>`,
  };

  function btn(icon, title, cls = "mu-ib") {
    const b = h("button", cls);
    b.innerHTML = ICON[icon];
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  }
  const fmt = (s) => {
    if (!isFinite(s) || s < 0) return "0:00";
    s = Math.floor(s);
    const h_ = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, "0");
    return h_ ? `${h_}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  };

  /** 多久以前(最近播放) */
  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分鐘前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小時前`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`;
    return new Date(ts * 1000).toLocaleDateString();
  }

  function coverEl(t, cls) {
    const c = h("span", cls);
    // 電台: 用電台的圖示(沒有就是收音機)
    const url = t && t.radio ? t.station.favicon || null : MusicPlayer.coverUrl(t);
    if (url) {
      const img = h("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = "";
      img.src = url;
      img.onerror = () => img.remove();
      c.appendChild(img);
    }
    c.insertAdjacentHTML("afterbegin", t && t.radio ? ICON.radio : ICON.note);
    return c;
  }

  // ---- 提示 ----
  function toast(root, text, ok = true) {
    let t = root.querySelector(".mu-toast");
    if (!t) {
      t = h("div", "mu-toast");
      root.appendChild(t);
    }
    t.textContent = text;
    t.dataset.ok = ok;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), 2600);
  }

  // ---- 選單(PC: 浮動; 手機: 底部選單) ----
  function popMenu(root, anchor, items, mobile) {
    root.querySelector(".mu-menu-wrap")?.remove();
    const wrap = h("div", `mu-menu-wrap ${mobile ? "sheet" : ""}`);
    const menu = h("div", "mu-menu");
    for (const it of items) {
      if (it === "-") {
        menu.appendChild(h("div", "mu-menu-sep"));
        continue;
      }
      if (it.header) {
        menu.appendChild(h("div", "mu-menu-head", it.header));
        continue;
      }
      const b = h("button", `mu-menu-item ${it.danger ? "danger" : ""}`, it.label);
      b.disabled = !!it.disabled;
      b.addEventListener("click", () => {
        wrap.remove();
        it.action();
      });
      menu.appendChild(b);
    }
    if (mobile) menu.appendChild(Object.assign(h("button", "mu-menu-item cancel", "取消"), { onclick: () => wrap.remove() }));
    wrap.appendChild(menu);
    wrap.addEventListener("pointerdown", (e) => e.target === wrap && wrap.remove());
    root.appendChild(wrap);
    if (!mobile) {
      const r = anchor.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      const mw = menu.offsetWidth;
      const mh = menu.offsetHeight;
      let x = r.right - rr.left - mw;
      let y = r.bottom - rr.top + 4;
      if (y + mh > rr.height - 8) y = r.top - rr.top - mh - 4;
      menu.style.left = `${Math.max(8, x)}px`;
      menu.style.top = `${Math.max(8, y)}px`;
    }
  }

  // ======================================================================
  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    el.classList.add("mu-root", mobile ? "mu-mobile" : "mu-pc");
    el.innerHTML = `
      <aside class="mu-side">
        <div class="mu-search"><input type="search" placeholder="搜尋歌曲、歌手" spellcheck="false" enterkeyhint="search"></div>
        <nav class="mu-nav"></nav>
      </aside>
      <section class="mu-main">
        <header class="mu-head"></header>
        <div class="mu-body"></div>
      </section>
      <aside class="mu-lyrics-panel" hidden>
        <div class="mu-lyrics-head"><b>歌詞</b><select class="mu-lang" aria-label="歌詞語言"></select></div>
        <div class="mu-lyrics-box"></div>
      </aside>
      <footer class="mu-bar"></footer>
      <div class="mu-split" title="拖曳調整寬度; 點兩下回到原來的寬度"></div>`;
    const nav = el.querySelector(".mu-nav");
    const head = el.querySelector(".mu-head");
    const body = el.querySelector(".mu-body");
    const bar = el.querySelector(".mu-bar");
    const search = el.querySelector(".mu-search input");
    const lyPanel = el.querySelector(".mu-lyrics-panel");
    const langSel = el.querySelector(".mu-lang");
    let view = { kind: "all" }; // all | playlist(name) | downloads | playlists(手機)
    let closed = false;

    // ---------------------------------------------------------- 分隔線(PC): 拉左右改變側欄寬度
    const SIDE_KEY = "cng6.music.side";
    const split = el.querySelector(".mu-split");
    const setSide = (w) => {
      // 中間至少留 360(開著歌詞時再扣掉歌詞的寬度)
      const lyW = lyPanel.hidden ? 0 : lyPanel.offsetWidth;
      const max = Math.max(160, Math.min(480, el.clientWidth - lyW - 360));
      el.style.setProperty("--mu-side-w", `${Math.round(Math.min(max, Math.max(160, w)))}px`);
    };
    if (!mobile) {
      try {
        const w = Number(localStorage.getItem(SIDE_KEY));
        if (w) setSide(w);
      } catch {}
      split.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        try {
          split.setPointerCapture(e.pointerId);
        } catch {}
        el.classList.add("mu-resizing");
        const left = el.getBoundingClientRect().left;
        const move = (ev) => setSide(ev.clientX - left);
        const up = () => {
          split.removeEventListener("pointermove", move);
          split.removeEventListener("pointerup", up);
          split.removeEventListener("pointercancel", up);
          el.classList.remove("mu-resizing");
          try {
            localStorage.setItem(SIDE_KEY, String(el.querySelector(".mu-side").offsetWidth));
          } catch {}
        };
        split.addEventListener("pointermove", move);
        split.addEventListener("pointerup", up);
        split.addEventListener("pointercancel", up);
      });
      split.addEventListener("dblclick", () => {
        el.style.removeProperty("--mu-side-w");
        try {
          localStorage.removeItem(SIDE_KEY);
        } catch {}
      });
    }

    // ---------------------------------------------------------- 側欄
    function renderNav() {
      const lib = MusicPlayer.lib;
      nav.replaceChildren();
      const item = (label, count, v, icon) => {
        const b = h("button", `mu-nav-item ${sameView(v) ? "on" : ""}`);
        if (icon) b.insertAdjacentHTML("beforeend", ICON[icon]);
        b.append(h("span", "mu-nav-label", label));
        if (count != null) b.append(h("span", "mu-nav-count", String(count)));
        b.addEventListener("click", () => {
          view = v;
          search.value = "";
          render();
        });
        return b;
      };
      const running = lib.downloads.filter((d) => d.state === "running").length;
      nav.append(item("所有歌曲", lib.tracks.length, { kind: "all" }, "note"));
      nav.append(item("歌手", null, { kind: "artists" }, "mic"));
      nav.append(item("專輯", null, { kind: "albums" }, "disc"));
      if (hasFolders()) nav.append(item("資料夾", null, { kind: "folders", name: "" }, "folder"));
      nav.append(item("最近播放", null, { kind: "recent" }, "clock"));
      nav.append(item("最常聽", null, { kind: "top" }, "star"));
      nav.append(item("收音機", null, { kind: "radio" }, "radio"));
      nav.append(item("下載", running || null, { kind: "downloads" }, "download"));
      const ph = h("div", "mu-nav-head");
      ph.append(h("span", null, "播放清單"));
      const add = h("button", "mu-nav-add", "+");
      add.title = "新增播放清單";
      add.addEventListener("click", createPlaylist);
      ph.append(add);
      nav.append(ph);
      for (const p of lib.playlists) nav.append(item(p.name, p.files.length, { kind: "playlist", name: p.name }));
      if (!lib.playlists.length) nav.append(h("div", "mu-nav-empty", "按 + 建立播放清單"));
    }
    // 歌手、專輯的清單與單一歌手/專輯都算同一個側欄項目
    const parentKind = (k) => ({ artist: "artists", album: "albums" })[k] || k;
    const sameView = (v) =>
      (v.kind === view.kind && (v.name === view.name || v.kind === "folders")) || (v.kind !== view.kind && v.kind === parentKind(view.kind));

    async function createPlaylist({ stay = false } = {}) {
      const name = prompt("播放清單名稱");
      if (!name || !name.trim()) return null;
      const r = await MusicPlayer.command(`/music playlist create ${MusicPlayer.quoteArg(name.trim())}`);
      toast(el, r.text || "已建立", r.ok);
      if (!r.ok) return null;
      if (!stay) {
        view = { kind: "playlist", name: name.trim() };
        render();
      }
      return name.trim();
    }

    // ---------------------------------------------------------- 列表
    /** 有播放紀錄的歌: 最近播放(依時間)或最常聽(依次數), 各 50 首 */
    function playedFiles(kind) {
      const plays = MusicPlayer.lib.plays || {};
      const key = kind === "top" ? (f) => [plays[f].count, plays[f].last] : (f) => [plays[f].last, 0];
      return Object.keys(plays)
        .filter((f) => MusicPlayer.track(f) && plays[f].count > 0)
        .sort((a, b) => {
          const [x1, x2] = key(a);
          const [y1, y2] = key(b);
          return y1 - x1 || y2 - x2;
        })
        .slice(0, 50);
    }

    function filesOfView() {
      const lib = MusicPlayer.lib;
      if (view.kind === "recent" || view.kind === "top") return playedFiles(view.kind);
      if (view.kind === "playlist") {
        const p = lib.playlists.find((p) => p.name === view.name);
        return p ? p.files.filter((f) => MusicPlayer.track(f)) : [];
      }
      if (view.kind === "artist") return lib.tracks.filter((t) => artistOf(t) === view.name).map((t) => t.file);
      if (view.kind === "folders") return lib.tracks.filter((t) => folderOf(t.file) === view.name).map((t) => t.file);
      if (view.kind === "album") return lib.tracks.filter((t) => t.album === view.name).map((t) => t.file);
      return lib.tracks.map((t) => t.file);
    }

    // ---------------------------------------------------------- 資料夾
    /** 歌曲所在的資料夾(相對於 music 資料夾; 最上層是 "") */
    const folderOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
    const hasFolders = () => MusicPlayer.lib.tracks.some((t) => t.file.includes("/"));
    /** dir 底下(含子資料夾)的歌 */
    const filesUnder = (dir) => MusicPlayer.lib.tracks.map((t) => t.file).filter((f) => !dir || f.startsWith(`${dir}/`));
    /** dir 裡的子資料夾: [{name, path, count}] */
    function subFolders(dir) {
      const m = new Map();
      for (const t of MusicPlayer.lib.tracks) {
        const rest = dir ? (t.file.startsWith(`${dir}/`) ? t.file.slice(dir.length + 1) : null) : t.file;
        if (rest == null || !rest.includes("/")) continue;
        const name = rest.slice(0, rest.indexOf("/"));
        m.set(name, (m.get(name) || 0) + 1);
      }
      return [...m.entries()]
        .map(([name, count]) => ({ name, path: dir ? `${dir}/${name}` : name, count }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant", { numeric: true }));
    }
    function folderRows(list) {
      const match = ZhFold.matcher(search.value.trim());
      for (const d of subFolders(view.name)) {
        if (match && !match(d.name)) continue;
        const row = h("button", "mu-row mu-pl-row mu-folder");
        const ic = h("span", "mu-cover mu-folder-ic");
        ic.innerHTML = ICON.folder;
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", d.name), h("div", "mu-row-sub", `${d.count} 首`));
        row.append(ic, txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: "folders", name: d.path };
          search.value = "";
          render();
        });
        list.append(row);
      }
    }

    // ---------------------------------------------------------- 歌手、專輯
    const UNKNOWN = "(不明的歌手)";
    /** 歌手: 標籤; 沒有時從歌名或檔名「歌手 - 歌名」取前面 */
    function artistOf(t) {
      if (t.artist) return t.artist.trim();
      const name = t.title.includes(" - ") ? t.title : t.file.replace(/\.[^.]+$/, "");
      const i = name.indexOf(" - ");
      return i > 0 ? name.slice(0, i).trim() : UNKNOWN;
    }
    /** 歌手或專輯的清單: [{name, tracks}], 歌曲多的在前 */
    function groups(kind) {
      const m = new Map();
      for (const t of MusicPlayer.lib.tracks) {
        const k = kind === "artists" ? artistOf(t) : t.album;
        if (!k) continue;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(t);
      }
      return [...m.entries()]
        .map(([name, tracks]) => ({ name, tracks }))
        .sort((a, b) => (a.name === UNKNOWN) - (b.name === UNKNOWN) || b.tracks.length - a.tracks.length || a.name.localeCompare(b.name, "zh-Hant"));
    }
    function renderGroups(kind) {
      const label = kind === "artists" ? "歌手" : "專輯";
      const all = groups(kind);
      const match = ZhFold.matcher(search.value.trim());
      const shown = match ? all.filter((g) => match(g.name, ...g.tracks.map((t) => t.title))) : all;
      const ht = h("div", "mu-head-text");
      ht.append(h("h2", null, label), h("span", "mu-head-sub", `${all.length} 個${match ? ` · 找到 ${shown.length} 個` : ""}`));
      head.append(ht);
      const list = h("div", "mu-list");
      for (const g of shown) {
        const row = h("button", `mu-row mu-pl-row mu-group ${kind === "artists" ? "artist" : ""}`);
        row.append(coverEl(g.tracks.find((t) => t.cover) || g.tracks[0], "mu-cover"));
        const txt = h("div", "mu-row-text");
        const sub =
          kind === "artists"
            ? (() => {
                const albums = new Set(g.tracks.map((t) => t.album).filter(Boolean)).size;
                return `${g.tracks.length} 首${albums ? ` · ${albums} 張專輯` : ""}`;
              })()
            : `${artistOf(g.tracks[0])} · ${g.tracks.length} 首`;
        txt.append(h("div", "mu-row-title", g.name), h("div", "mu-row-sub", sub));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: kind === "artists" ? "artist" : "album", name: g.name };
          search.value = "";
          render();
        });
        list.append(row);
      }
      if (!shown.length) {
        list.append(
          h("div", "mu-empty", match ? `找不到「${search.value}」` : kind === "artists" ? "還沒有歌曲" : "歌曲都沒有專輯資訊(可以在歌曲的 ⋯ → 編輯資訊 填寫)"),
        );
      }
      body.append(list);
    }

    let renderedView = null; // 上一次畫的是哪個畫面(用來決定要不要保留捲動位置)
    function render() {
      if (closed) return;
      const viewKey = JSON.stringify([view, search.value]);
      const sameView = viewKey === renderedView;
      const keepScroll = body.scrollTop;
      renderedView = viewKey;
      renderNav();
      head.replaceChildren();
      body.replaceChildren();
      if (mobile) renderMobileTabs();
      if (view.kind === "downloads") return renderDownloads();
      if (view.kind === "radio") return renderRadio(sameView, keepScroll);
      if (view.kind === "playlists") return renderPlaylistIndex();
      if (view.kind === "artists" || view.kind === "albums") {
        renderGroups(view.kind);
        body.scrollTop = sameView ? keepScroll : 0;
        return;
      }
      const lib = MusicPlayer.lib;
      if (view.kind === "playlist" && !lib.playlists.some((p) => p.name === view.name)) view = { kind: "all" };

      const files = filesOfView();
      // 繁簡不分、大小寫不分(ZhFold 把繁體字轉成簡體再比對, 顯示不變);
      // 空白分開的每個詞都要出現(在歌名、歌手或檔名裡), 例如「周杰倫 晴天」
      const q = search.value.trim();
      const match = ZhFold.matcher(q);
      const shown = files.filter((f) => {
        if (!match) return true;
        const t = MusicPlayer.track(f);
        return match(t.title, t.artist, f);
      });
      const folderTitle = view.kind === "folders" ? (view.name ? view.name.split("/").pop() : "資料夾") : null;
      const title = folderTitle || { playlist: view.name, artist: view.name, album: view.name, recent: "最近播放", top: "最常聽" }[view.kind] || "所有歌曲";

      // 標題列(單一歌手、專輯、子資料夾: 有回上一層的按鈕)
      if (view.kind === "artist" || view.kind === "album" || (view.kind === "folders" && view.name)) {
        const back = h("button", "mu-back");
        const up = view.kind === "folders" ? folderOf(view.name) : null;
        back.innerHTML = `${ICON.back}<span>${view.kind === "artist" ? "歌手" : view.kind === "album" ? "專輯" : up ? up.split("/").pop() : "資料夾"}</span>`;
        back.setAttribute("data-edge-back", "");
        back.addEventListener("click", () => {
          view = view.kind === "folders" ? { kind: "folders", name: up } : { kind: parentKind(view.kind) };
          render();
        });
        head.append(back);
      }
      const ht = h("div", "mu-head-text");
      // 資料夾: 播放這個資料夾裡(含子資料夾)的歌
      const under = view.kind === "folders" ? filesUnder(view.name) : null;
      ht.append(h("h2", null, title), h("span", "mu-head-sub", `${under ? under.length : files.length} 首${q ? ` · 找到 ${shown.length} 首` : ""}`));
      head.append(ht);
      const actions = h("div", "mu-head-actions");
      // 搜尋時只播找到的歌(點單首歌則是整個清單)
      const toPlay = under && !q ? under : shown;
      const playAll = h("button", "mu-btn primary", q ? `播放找到的 ${shown.length} 首` : "播放");
      playAll.disabled = !toPlay.length;
      playAll.addEventListener("click", () => MusicPlayer.playList(toPlay, null, q ? `${title} · 搜尋「${q}」` : title));
      actions.append(playAll);
      if (view.kind === "playlist") {
        const more = btn("more", "播放清單選項");
        more.addEventListener("click", () =>
          popMenu(
            el,
            more,
            [
              { label: "重新命名…", action: renamePlaylist },
              { label: "刪除播放清單", danger: true, action: deletePlaylist },
            ],
            mobile,
          ),
        );
        actions.append(more);
      }
      head.append(actions);

      // 歌曲(資料夾: 先列子資料夾)
      const list = h("div", "mu-list");
      if (view.kind === "folders") folderRows(list);
      const cur = MusicPlayer.current();
      shown.forEach((f, i) => {
        const t = MusicPlayer.track(f);
        const row = h("div", `mu-row ${cur && cur.file === f ? "playing" : ""}`);
        row.dataset.file = f;
        row.tabIndex = 0;
        row.append(coverEl(t, "mu-cover"));
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", t.title));
        const sub = h("div", "mu-row-sub");
        if (t.artist) sub.append(document.createTextNode(t.artist));
        // 子資料夾裡的歌: 標上資料夾(資料夾畫面裡不用)
        if (view.kind !== "folders" && f.includes("/")) sub.append(h("span", "mu-tag mu-tag-folder", folderOf(f)));
        if (t.lyrics.length) sub.append(h("span", "mu-tag", "歌詞"));
        const pl = (MusicPlayer.lib.plays || {})[f];
        if (pl && (view.kind === "recent" || view.kind === "top")) {
          sub.append(h("span", "mu-tag", view.kind === "top" ? `${pl.count} 次` : ago(pl.last)));
        }
        txt.append(sub);
        row.append(txt, h("span", "mu-row-dur", fmt(t.duration)));
        const more = btn("more", "更多");
        more.addEventListener("click", (e) => {
          e.stopPropagation();
          trackMenu(t, more, i);
        });
        row.append(more);
        const play = () => {
          // 佇列是整個清單(所有歌曲或這個播放清單), 從點的這首開始;
          // 搜尋只是用來找歌, 不限制接下來播什麼(要只播找到的歌用上面的「播放」)
          MusicPlayer.playList(files, f, title);
          // 手機: 直接進入單曲播放頁
          if (mobile) el.classList.add("mu-full");
        };
        row.addEventListener("click", play);
        row.addEventListener("keydown", (e) => {
          if (e.key === "Enter") play();
        });
        list.appendChild(row);
      });
      if (!shown.length && !(view.kind === "folders" && list.children.length)) {
        list.appendChild(
          h(
            "div",
            "mu-empty",
            q
              ? `找不到「${search.value}」`
              : view.kind === "recent" || view.kind === "top"
                ? "還沒有播放紀錄(一首歌聽超過 30 秒才會記錄)"
                : view.kind === "playlist"
                  ? "這個播放清單是空的, 在歌曲的 ⋯ 選單選「加入播放清單」"
                  : "music 資料夾裡還沒有歌曲",
          ),
        );
      }
      body.appendChild(list);
      // 同一個畫面重畫(下載進度、清單變動): 留在原本捲到的地方; 換了畫面: 捲到正在播放的歌
      if (sameView) body.scrollTop = keepScroll;
      else revealPlaying();
    }

    /** 加入播放清單的選單項目; skip: 不列出的清單(例如目前正在看的) */
    function playlistItems(t, skip) {
      const items = [{ header: `加入播放清單 · ${t.title}` }];
      for (const p of MusicPlayer.lib.playlists) {
        if (p.name === skip) continue;
        const has = p.files.includes(t.file);
        items.push({
          label: has ? `已在「${p.name}」` : `加入「${p.name}」`,
          disabled: has,
          action: () => addTo(p.name, t.file),
        });
      }
      items.push({
        label: "加入新的播放清單…",
        action: async () => {
          const name = await createPlaylist({ stay: true });
          if (name) addTo(name, t.file);
        },
      });
      return items;
    }

    function trackMenu(t, anchor) {
      const items = playlistItems(t, view.kind === "playlist" ? view.name : null);
      items.push("-");
      if (view.kind === "playlist") {
        items.push({ label: `從「${view.name}」移除`, action: () => removeFrom(view.name, t.file) });
      }
      items.push({ label: "編輯資訊…", action: () => editTrack(t) });
      items.push({ label: "刪除歌曲…", danger: true, action: () => confirmDelete(t) });
      popMenu(el, anchor, items, mobile);
    }

    async function addTo(name, file) {
      const r = await MusicPlayer.command(`/music playlist add ${MusicPlayer.quoteArg(name)} ${MusicPlayer.quoteArg(file)}`);
      toast(el, r.ok ? `已加入「${name}」` : r.text, r.ok);
    }
    async function removeFrom(name, file) {
      const r = await MusicPlayer.command(`/music playlist remove ${MusicPlayer.quoteArg(name)} ${MusicPlayer.quoteArg(file)}`);
      toast(el, r.ok ? `已從「${name}」移除` : r.text, r.ok);
    }
    async function renamePlaylist() {
      const name = prompt("新的名稱", view.name);
      if (!name || !name.trim() || name.trim() === view.name) return;
      const r = await MusicPlayer.command(`/music playlist rename ${MusicPlayer.quoteArg(view.name)} ${MusicPlayer.quoteArg(name.trim())}`);
      toast(el, r.text, r.ok);
      if (r.ok) {
        view = { kind: "playlist", name: name.trim() };
        render();
      }
    }
    async function deletePlaylist() {
      if (!confirm(`刪除播放清單「${view.name}」?\n歌曲不會被刪除。`)) return;
      const r = await MusicPlayer.command(`/music playlist delete ${MusicPlayer.quoteArg(view.name)}`);
      toast(el, r.text, r.ok);
      view = mobile ? { kind: "playlists" } : { kind: "all" };
      render();
    }
    /** 編輯歌名 / 歌手 / 專輯(寫入音樂檔的標籤) */
    function editTrack(t) {
      el.querySelector(".mu-edit-wrap")?.remove();
      const wrap = h("div", "mu-edit-wrap");
      const form = h("form", "mu-edit");
      const head = h("div", "mu-edit-head");
      const txt = h("div", "mu-edit-file");
      txt.append(h("b", null, "編輯資訊"), h("div", null, t.file));
      head.append(coverEl(t, "mu-cover"), txt);
      form.append(head);
      const fields = [
        // 一律填入目前顯示的歌名(檔案沒有歌名標籤時是檔名), 沒有修改就不會寫入
        ["title", "歌名", t.title],
        ["artist", "歌手", t.artist],
        ["album", "專輯", t.album],
      ];
      const ext = t.file.includes(".") ? t.file.slice(t.file.lastIndexOf(".")) : "";
      // 子資料夾裡的歌: 只改檔名, 留在原本的資料夾
      const dirPrefix = t.file.includes("/") ? t.file.slice(0, t.file.lastIndexOf("/") + 1) : "";
      fields.push(["file", "檔名", t.file.slice(dirPrefix.length, t.file.length - ext.length)]);
      const inputs = {};
      for (const [key, label, value] of fields) {
        const row = h("label", "mu-edit-row");
        const inp = h("input", "mu-edit-input");
        inp.value = value || "";
        inp.placeholder = key === "title" ? "" : "(沒有)";
        inp.dataset.orig = inp.value;
        inp.spellcheck = false;
        row.append(h("span", null, label), inp);
        if (key === "file") {
          inp.required = true;
          row.append(h("span", "mu-edit-ext", ext));
          form.append(h("div", "mu-edit-note", "歌名、歌手、專輯會寫入音樂檔本身, 其他播放器也看得到; 留空表示清除"));
        }
        form.append(row);
        inputs[key] = inp;
      }
      form.append(h("div", "mu-edit-note", "改檔名時封面、歌詞檔一起改, 播放清單也會跟著更新"));
      const btns = h("div", "mu-edit-btns");
      const cancel = h("button", "mu-btn", "取消");
      cancel.type = "button";
      cancel.addEventListener("click", () => wrap.remove());
      const save = h("button", "mu-btn primary", "儲存");
      save.type = "submit";
      btns.append(cancel, save);
      form.append(btns);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const changed = Object.entries(inputs).filter(([, inp]) => inp.value.trim() !== inp.dataset.orig.trim());
        if (!changed.length) return wrap.remove();
        save.disabled = true;
        const q = MusicPlayer.quoteArg;
        let err = null;
        // 先改標籤(用原本的檔名), 最後才改檔名
        for (const [key, inp] of changed.filter(([k]) => k !== "file")) {
          const v = inp.value.trim();
          const r = await MusicPlayer.command(`/music tag ${q(t.file)} ${key}${v ? ` ${q(v)}` : ""}`);
          if (!r.ok) err = r.text;
        }
        const fileInp = inputs.file;
        if (!err && fileInp.value.trim() !== fileInp.dataset.orig.trim()) {
          const to = fileInp.value.trim() + ext;
          const r = await Apps.exec(`/music rename ${q(t.file)} ${q(to)}`);
          if (r.ok) MusicPlayer.renamed(t.file, dirPrefix + to);
          else err = r.text;
          await MusicPlayer.load().catch(() => {});
        }
        save.disabled = false;
        if (err) return toast(el, err, false);
        wrap.remove();
        toast(el, "已更新歌曲資訊");
      });
      form.addEventListener("keydown", (e) => e.key === "Escape" && wrap.remove());
      wrap.addEventListener("pointerdown", (e) => e.target === wrap && wrap.remove());
      wrap.append(form);
      el.append(wrap);
      setTimeout(() => inputs.artist.focus(), 50);
    }

    async function confirmDelete(t) {
      const playing = MusicPlayer.current()?.file === t.file;
      const msg = `刪除「${t.title}」?\n\n檔案(含封面與歌詞)會從 music 資料夾刪除, 也會從所有播放清單移除。${playing ? "\n正在播放, 會先跳到下一首。" : ""}`;
      if (!confirm(msg)) return;
      const r = await MusicPlayer.deleteTrack(t.file);
      toast(el, r.ok ? `已刪除 ${t.title}` : r.text, r.ok);
    }

    // ---------------------------------------------------------- 下載
    function renderDownloads() {
      head.append(h("h2", null, "下載"));
      const form = h("form", "mu-dl-form");
      const inp = h("input", "mu-dl-input");
      inp.type = "url";
      inp.placeholder = "貼上 YouTube 網址";
      inp.enterKeyHint = "go";
      inp.required = true;
      const go = h("button", "mu-btn primary", "下載");
      go.type = "submit";
      form.append(inp, go);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const url = inp.value.trim();
        if (!url) return;
        go.disabled = true;
        const r = await MusicPlayer.command(`/music download ${MusicPlayer.quoteArg(url)}`);
        go.disabled = false;
        if (r.ok) inp.value = "";
        toast(el, r.ok ? "開始下載" : r.text, r.ok);
      });
      body.append(form, h("div", "mu-note", "下載最高音質的音訊(保留原始格式), 封面存成 .jpg, 字幕存成歌詞 .srt"));
      const list = h("div", "mu-list");
      const jobs = [...MusicPlayer.lib.downloads].reverse();
      for (const j of jobs) {
        const row = h("div", `mu-dl mu-dl-${j.state}`);
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", j.title));
        const sub = h("div", "mu-row-sub");
        if (j.state === "running") {
          sub.textContent = `${j.phase} ${Math.round(j.percent)}%${j.eta ? ` · 剩 ${j.eta}` : ""}`;
          const bar_ = h("div", "mu-progress");
          const fill = h("div", "mu-progress-fill");
          fill.style.width = `${j.percent}%`;
          bar_.appendChild(fill);
          txt.append(sub, bar_);
        } else {
          sub.textContent = { done: `完成 · ${j.file}`, failed: `失敗 · ${j.error}`, canceled: "已取消" }[j.state];
          txt.append(sub);
        }
        row.append(txt);
        if (j.state === "running") {
          const c = h("button", "mu-btn", "取消");
          c.addEventListener("click", async () => {
            const r = await MusicPlayer.command(`/music cancel ${j.id}`);
            toast(el, r.text, r.ok);
          });
          row.append(c);
        } else if (j.state === "done" && MusicPlayer.track(j.file)) {
          const p = h("button", "mu-btn", "播放");
          p.addEventListener("click", () =>
            MusicPlayer.playList(
              MusicPlayer.lib.tracks.map((t) => t.file),
              j.file,
              "所有歌曲",
            ),
          );
          row.append(p);
        }
        list.append(row);
      }
      if (!jobs.length) list.append(h("div", "mu-empty", "還沒有下載紀錄"));
      body.append(list);
    }

    // ---------------------------------------------------------- 收音機
    // 我的最愛(伺服器存一份, 每台裝置共用)與探索(公開的電台目錄, 預設台灣最熱門的)
    const COUNTRIES = [
      ["TW", "台灣"],
      ["HK", "香港"],
      ["JP", "日本"],
      ["KR", "韓國"],
      ["US", "美國"],
      ["GB", "英國"],
      ["FR", "法國"],
      ["DE", "德國"],
      ["", "全世界"],
    ];
    // Radio Browser 的分類大多是英文
    const GENRES = [
      ["", "全部"],
      ["pop", "流行"],
      ["news", "新聞"],
      ["talk", "談話"],
      ["jazz", "爵士"],
      ["classical", "古典"],
      ["rock", "搖滾"],
      ["lounge", "輕音樂"],
      ["anime", "動漫"],
    ];
    // 國家用中文名稱(目錄裡是英文, 例如 "Taiwan, Republic Of China")
    let regionNames = null;
    try {
      regionNames = new Intl.DisplayNames(["zh-TW"], { type: "region" });
    } catch {
      /* 舊瀏覽器: 用目錄的名稱 */
    }
    const countryOf = (st) => {
      try {
        if (regionNames && st.countrycode) return regionNames.of(st.countrycode);
      } catch {
        /* 不認得的代碼 */
      }
      return st.country;
    };
    const radio = { tab: "fav", favs: null, q: "", country: "TW", tag: "", results: null, loading: false, error: "", seq: 0 };
    async function loadFavs() {
      try {
        const r = await fetch("/api/music/radio/favorites", { cache: "no-store" });
        radio.favs = r.ok ? await r.json() : [];
      } catch {
        radio.favs = [];
      }
      // 第一次開: 沒有最愛就直接到探索
      if (!radio.favs.length && radio.results === null) radio.tab = "browse";
      if (view.kind === "radio") render();
    }
    const isFav = (st) => (radio.favs || []).some((f) => f.id === st.id);
    async function toggleFav(st) {
      const list = isFav(st) ? radio.favs.filter((f) => f.id !== st.id) : [...(radio.favs || []), st];
      try {
        const r = await fetch("/api/music/radio/favorites", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(list),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        radio.favs = d;
        toast(el, isFav(st) ? `已加入我的最愛: ${st.name}` : `已從我的最愛移除: ${st.name}`);
      } catch (e) {
        toast(el, `無法儲存: ${e.message}`, false);
      }
      render();
    }
    async function searchRadio() {
      const seq = ++radio.seq;
      radio.loading = true;
      radio.error = "";
      render();
      try {
        const p = new URLSearchParams({ q: radio.q, country: radio.country, tag: radio.tag });
        const r = await fetch(`/api/music/radio/search?${p}`, { cache: "no-store" });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        if (seq !== radio.seq) return;
        radio.results = d;
      } catch (e) {
        if (seq !== radio.seq) return;
        radio.results = [];
        radio.error = e.message;
      }
      radio.loading = false;
      render();
    }
    function stationRow(st, list) {
      const cur = MusicPlayer.current();
      const row = h("div", `mu-row mu-radio-row ${cur && cur.radio && cur.station.id === st.id ? "playing" : ""}`);
      row.dataset.file = `radio:${st.id}`;
      row.tabIndex = 0;
      row.append(coverEl({ radio: true, station: st }, "mu-cover"));
      const txt = h("div", "mu-row-text");
      txt.append(h("div", "mu-row-title", st.name));
      const sub = h("div", "mu-row-sub");
      const tags = st.tags
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3);
      // 正在看的就是這個國家時不用再寫
      const bits = [radio.tab === "browse" && radio.country && st.countrycode === radio.country ? "" : countryOf(st), ...tags].filter(Boolean);
      if (bits.length) sub.append(document.createTextNode(bits.join(" · ")));
      if (st.bitrate) sub.append(h("span", "mu-tag", `${st.bitrate} kbps`));
      else if (st.hls) sub.append(h("span", "mu-tag", "HLS"));
      txt.append(sub);
      row.append(txt);
      const fav = isFav(st);
      const star = btn(fav ? "starOn" : "star", fav ? "從我的最愛移除" : "加入我的最愛", `mu-ib mu-fav ${fav ? "on" : ""}`);
      star.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleFav(st);
      });
      row.append(star);
      const play = () => {
        MusicPlayer.playStation(st, list);
        if (mobile) el.classList.add("mu-full");
      };
      row.addEventListener("click", play);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter") play();
      });
      return row;
    }
    function renderRadio(sameView, keepScroll) {
      if (radio.favs === null) {
        radio.favs = [];
        loadFavs();
      }
      if (radio.tab === "browse" && radio.results === null && !radio.loading) searchRadio();
      const ht = h("div", "mu-head-text");
      ht.append(h("h2", null, "收音機"));
      // 手機的寬度不夠放副標題
      if (!mobile) ht.append(h("span", "mu-head-sub", "網路廣播電台, 直播中"));
      head.append(ht);
      const tabs = h("div", "mu-seg");
      for (const [k, label] of [
        ["fav", `我的最愛${radio.favs.length ? ` ${radio.favs.length}` : ""}`],
        ["browse", "探索電台"],
      ]) {
        const b = h("button", radio.tab === k ? "on" : "", label);
        b.addEventListener("click", () => {
          radio.tab = k;
          render();
        });
        tabs.append(b);
      }
      head.append(tabs);

      if (radio.tab === "browse") {
        const bar = h("div", "mu-radio-filters");
        const input = h("input");
        input.type = "search";
        input.placeholder = "電台名稱, 例如 飛碟、ICRT、BBC";
        input.value = radio.q;
        input.spellcheck = false;
        input.enterKeyHint = "search";
        input.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          radio.q = input.value.trim();
          searchRadio();
        });
        const sel = h("select");
        sel.setAttribute("aria-label", "國家");
        for (const [code, name] of COUNTRIES) {
          const o = h("option", null, name);
          o.value = code;
          o.selected = code === radio.country;
          sel.append(o);
        }
        sel.addEventListener("change", () => {
          radio.country = sel.value;
          radio.q = input.value.trim();
          searchRadio();
        });
        bar.append(input, sel);
        body.append(bar);
        const chips = h("div", "mu-chips");
        for (const [tag, label] of GENRES) {
          const c = h("button", `mu-chip ${radio.tag === tag ? "on" : ""}`, label);
          c.addEventListener("click", () => {
            radio.tag = tag;
            radio.q = input.value.trim();
            searchRadio();
          });
          chips.append(c);
        }
        body.append(chips);
      }

      // 左邊的搜尋框: 在目前的清單裡再篩選(電台名稱、分類)
      const match = ZhFold.matcher(search.value.trim());
      const all = radio.tab === "fav" ? radio.favs : radio.results || [];
      const shown = match ? all.filter((s) => match(s.name, s.tags, s.country)) : all;
      const list = h("div", "mu-list");
      for (const st of shown) list.append(stationRow(st, shown));
      if (!shown.length) {
        let msg;
        if (radio.tab === "fav") msg = match ? `我的最愛裡找不到「${search.value}」` : "還沒有我的最愛: 到「探索電台」按電台右邊的 ☆ 加入";
        else if (radio.loading) msg = "載入中…";
        else if (radio.error) msg = radio.error;
        else msg = "找不到電台, 換個名稱或分類試試";
        list.append(h("div", "mu-empty", msg));
      } else if (radio.tab === "browse" && radio.loading) list.prepend(h("div", "mu-radio-loading", "更新中…"));
      body.append(list);
      body.scrollTop = sameView ? keepScroll : 0;
    }

    // ---------------------------------------------------------- 手機
    function renderMobileTabs() {
      let tabs = el.querySelector(".mu-mtabs");
      if (!tabs) {
        tabs = h("div", "mu-mtabs");
        el.querySelector(".mu-main").prepend(tabs);
      }
      tabs.replaceChildren();
      const kinds = [
        ["all", "歌曲"],
        ["artists", "歌手"],
        ["albums", "專輯"],
        ...(hasFolders() ? [["folders", "資料夾"]] : []),
        ["playlists", "清單"],
        ["radio", "收音機"],
        ["downloads", "下載"],
      ];
      for (const [k, label] of kinds) {
        const on = view.kind === k || parentKind(view.kind) === k || (k === "playlists" && ["playlist", "recent", "top"].includes(view.kind));
        const b = h("button", on ? "on" : "", label);
        b.addEventListener("click", () => {
          view = k === "folders" ? { kind: k, name: "" } : { kind: k };
          render();
        });
        tabs.appendChild(b);
      }
    }

    function renderPlaylistIndex() {
      head.append(h("h2", null, "播放清單"));
      const add = h("button", "mu-btn", "新增");
      add.addEventListener("click", createPlaylist);
      head.append(add);
      const list = h("div", "mu-list");
      for (const [kind, label] of [
        ["recent", "最近播放"],
        ["top", "最常聽"],
      ]) {
        const row = h("button", "mu-row mu-pl-row");
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", label), h("div", "mu-row-sub", "依播放紀錄"));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind };
          render();
        });
        list.append(row);
      }
      for (const p of MusicPlayer.lib.playlists) {
        const row = h("button", "mu-row mu-pl-row");
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", p.name), h("div", "mu-row-sub", `${p.files.length} 首`));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: "playlist", name: p.name };
          render();
        });
        list.append(row);
      }
      if (!MusicPlayer.lib.playlists.length) list.append(h("div", "mu-empty", "還沒有播放清單"));
      body.append(list);
    }

    // ---------------------------------------------------------- 播放列
    bar.innerHTML = `
      <div class="mu-now"><span class="mu-now-cover"></span><div class="mu-now-text"><div class="mu-now-title">還沒有播放</div><div class="mu-now-sub"></div></div></div>
      <div class="mu-ctl">
        <div class="mu-buttons"></div>
        <div class="mu-seek"><span class="mu-time cur">0:00</span><input type="range" class="mu-range" min="0" max="1000" value="0" aria-label="進度"><span class="mu-time dur">0:00</span></div>
      </div>
      <div class="mu-extra"></div>`;
    const btns = bar.querySelector(".mu-buttons");
    const bShuffle = btn("shuffle", "隨機播放", "mu-ib toggle");
    const bPrev = btn("prev", "上一首");
    const bPlay = btn("play", "播放", "mu-ib play");
    const bNext = btn("next", "下一首");
    const bRepeat = btn("repeat", "重複", "mu-ib toggle");
    btns.append(bShuffle, bPrev, bPlay, bNext, bRepeat);
    bShuffle.addEventListener("click", () => MusicPlayer.setShuffle(!MusicPlayer.shuffle));
    bPrev.addEventListener("click", MusicPlayer.prev);
    bPlay.addEventListener("click", MusicPlayer.toggle);
    bNext.addEventListener("click", () => MusicPlayer.next());
    bRepeat.addEventListener("click", MusicPlayer.cycleRepeat);
    const extra = bar.querySelector(".mu-extra");
    const bLyrics = btn("lyrics", "歌詞", "mu-ib toggle");
    const bEdit = btn("edit", "編輯歌曲資訊");
    const bAdd = btn("listAdd", "加入播放清單");
    const bDelete = btn("trash", "刪除正在播放的歌", "mu-ib danger");
    const bSleep = btn("moon", "睡眠定時", "mu-ib toggle mu-sleep");
    const sleepLeft = h("span", "mu-sleep-left");
    bSleep.append(sleepLeft);
    extra.append(bLyrics, bSleep, bEdit, bAdd, bDelete);
    bSleep.addEventListener("click", () => {
      const items = [{ header: "睡眠定時: 時間到慢慢調小聲後暫停" }];
      for (const m of [15, 30, 45, 60, 90]) items.push({ label: `${m} 分鐘`, action: () => MusicPlayer.setSleep(m) });
      // 電台沒有「這首播完」
      if (!MusicPlayer.current()?.radio) items.push({ label: "這首播完", action: () => MusicPlayer.setSleep("track") });
      if (MusicPlayer.sleep) items.push("-", { label: "取消定時", action: () => MusicPlayer.setSleep(null) });
      popMenu(el, bSleep, items, mobile);
    });
    function paintSleep() {
      const sl = MusicPlayer.sleep;
      bSleep.classList.toggle("on", !!sl);
      let txt = "";
      if (sl && sl.track) txt = "本首";
      else if (sl) txt = fmt(Math.max(0, Math.round((sl.until - Date.now()) / 1000)));
      sleepLeft.textContent = txt;
      bSleep.title = sl ? `睡眠定時: ${sl.track ? "這首播完後暫停" : `剩 ${txt}`}` : "睡眠定時";
    }
    const sleepTick = setInterval(paintSleep, 1000);
    bEdit.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) editTrack(t);
    });
    bAdd.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) popMenu(el, bAdd, playlistItems(t), mobile);
    });
    let volCleanup = null;
    if (!mobile) {
      // 音量: 平常只有一個喇叭按鈕, 按一下才在上面跳出垂直的調整條
      const vb = btn("volume", "音量", "mu-ib mu-vol-btn");
      const pop = h("div", "mu-volpop");
      pop.hidden = true;
      const pct = h("span", "mu-vol-pct");
      const track = h("div", "mu-vtrack");
      track.tabIndex = 0;
      track.setAttribute("role", "slider");
      track.setAttribute("aria-label", "音量");
      track.setAttribute("aria-orientation", "vertical");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.append(h("i", "mu-vfill"), h("b", "mu-vknob"));
      pop.append(pct, track);
      const wrap = h("div", "mu-volwrap");
      wrap.append(pop, vb);
      extra.append(wrap);
      const paintVol = () => {
        const v = MusicPlayer.audio.volume;
        const p = Math.round(v * 100);
        track.style.setProperty("--p", `${p}%`);
        track.setAttribute("aria-valuenow", String(p));
        pct.textContent = String(p);
        vb.innerHTML = p === 0 ? ICON.mute : ICON.volume;
        vb.title = `音量 ${p}%`;
      };
      const setVol = (v) => {
        MusicPlayer.setVolume(Math.min(1, Math.max(0, Math.round(v * 100) / 100)));
        paintVol();
      };
      // 從滑鼠的高度算音量: 最下面 0, 最上面 100
      const fromY = (y) => {
        const r = track.getBoundingClientRect();
        return 1 - (y - r.top) / r.height;
      };
      track.addEventListener("pointerdown", (e) => {
        track.setPointerCapture(e.pointerId);
        setVol(fromY(e.clientY));
        e.preventDefault();
      });
      track.addEventListener("pointermove", (e) => track.hasPointerCapture(e.pointerId) && setVol(fromY(e.clientY)));
      track.addEventListener("keydown", (e) => {
        const d = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05, PageUp: 0.2, PageDown: -0.2 }[e.key];
        if (e.key === "Escape") close();
        else if (d) setVol(MusicPlayer.audio.volume + d);
        else return;
        e.preventDefault();
      });
      // 滾輪也可以調(按鈕上或調整條上)
      const wheel = (e) => {
        e.preventDefault();
        setVol(MusicPlayer.audio.volume + (e.deltaY < 0 ? 0.05 : -0.05));
      };
      wrap.addEventListener("wheel", wheel, { passive: false });
      const onOutside = (e) => !wrap.contains(e.target) && close();
      function open() {
        paintVol();
        pop.hidden = false;
        vb.classList.add("on");
        document.addEventListener("pointerdown", onOutside, true);
        track.focus();
      }
      function close() {
        pop.hidden = true;
        vb.classList.remove("on");
        document.removeEventListener("pointerdown", onOutside, true);
      }
      vb.addEventListener("click", () => (pop.hidden ? open() : close()));
      // 別的地方改了音量(例如淡出)也跟著更新
      MusicPlayer.audio.addEventListener("volumechange", paintVol);
      volCleanup = () => {
        close();
        MusicPlayer.audio.removeEventListener("volumechange", paintVol);
      };
      paintVol();
    }
    bDelete.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) confirmDelete(t);
    });
    // 手機: 點播放列展開全螢幕播放器
    if (mobile) {
      bar.querySelector(".mu-now").addEventListener("click", () => el.classList.toggle("mu-full"));
      const collapse = btn("down", "收起", "mu-ib mu-collapse");
      // 邊緣往右滑: 收起播放器回到曲目列表(而不是回總覽)
      collapse.setAttribute("data-edge-back", "");
      collapse.addEventListener("click", () => el.classList.remove("mu-full"));
      bar.prepend(collapse);
    }

    const range = bar.querySelector(".mu-range");
    const tCur = bar.querySelector(".mu-time.cur");
    const tDur = bar.querySelector(".mu-time.dur");
    let seeking = false;
    range.addEventListener("input", () => {
      seeking = true;
      const a = MusicPlayer.audio;
      tCur.textContent = fmt((range.value / 1000) * (a.duration || 0));
    });
    range.addEventListener("change", () => {
      const a = MusicPlayer.audio;
      if (a.duration) a.currentTime = (range.value / 1000) * a.duration;
      seeking = false;
    });
    function onTime() {
      const a = MusicPlayer.audio;
      if (!seeking) {
        range.value = a.duration ? Math.round((a.currentTime / a.duration) * 1000) : 0;
        tCur.textContent = fmt(a.currentTime);
      }
      tDur.textContent = fmt(a.duration || MusicPlayer.current()?.duration || 0);
      range.style.setProperty("--p", `${range.value / 10}%`);
    }
    MusicPlayer.audio.addEventListener("timeupdate", onTime);

    function renderBar() {
      const t = MusicPlayer.current();
      const a = MusicPlayer.audio;
      const now = bar.querySelector(".mu-now");
      // 只有換歌(或封面改變)時才換圖片, 否則每次更新都會重新載入, 畫面會跳一下
      const coverKey = t ? `${t.file}|${t.cover}` : "";
      if (now.dataset.cover !== coverKey) {
        now.dataset.cover = coverKey;
        now.querySelector(".mu-now-cover").replaceWith(coverEl(t, "mu-now-cover"));
      }
      now.querySelector(".mu-now-title").textContent = t ? t.title : "還沒有播放";
      const radioOn = !!(t && t.radio);
      const err = radioOn ? MusicPlayer.radioError : "";
      const nowSub = now.querySelector(".mu-now-sub");
      nowSub.classList.toggle("err", !!err);
      if (radioOn) nowSub.textContent = err || t.artist || [countryOf(t.station), "網路收音機"].filter(Boolean).join(" · ");
      else nowSub.textContent = t ? [t.artist, MusicPlayer.source].filter(Boolean).join(" · ") : "點一首歌開始播放";
      // 電台: 直播沒有進度, 不能隨機、重複、編輯、加入清單、刪除、歌詞
      el.classList.toggle("mu-radio-on", radioOn);
      bShuffle.disabled = radioOn;
      bRepeat.disabled = radioOn;
      bLyrics.disabled = radioOn;
      bPlay.innerHTML = a.paused ? ICON.play : ICON.pause;
      bPlay.title = a.paused ? "播放" : "暫停";
      bShuffle.classList.toggle("on", MusicPlayer.shuffle);
      bRepeat.classList.toggle("on", MusicPlayer.repeat !== "off");
      bRepeat.dataset.one = MusicPlayer.repeat === "one";
      bRepeat.title = { off: "不重複", all: "重複全部", one: "重複一首" }[MusicPlayer.repeat];
      bDelete.disabled = !t || radioOn;
      bAdd.disabled = !t || radioOn;
      bEdit.disabled = !t || radioOn;
      bPrev.title = radioOn ? "上一台" : "上一首";
      bNext.title = radioOn ? "下一台" : "下一首";
      bLyrics.classList.toggle("has", !!(t && t.lyrics.length));
      paintSleep();
      el.classList.toggle("mu-has-track", !!t);
      onTime();
    }

    // ---------------------------------------------------------- 歌詞
    const ly = Lyrics.mount(el.querySelector(".mu-lyrics-box"), {
      onLang(t, lang) {
        langSel.replaceChildren();
        langSel.hidden = !t || t.lyrics.length < 2;
        if (!t) return;
        for (const l of t.lyrics) {
          const o = h("option", null, l.lang || "預設");
          o.value = l.lang;
          o.selected = l.lang === lang;
          langSel.appendChild(o);
        }
      },
    });
    langSel.addEventListener("change", () => {
      try {
        localStorage.setItem("cng6.music.lang", langSel.value);
      } catch {
        /* 略過 */
      }
      ly.refresh();
    });
    let showLyrics = false;
    try {
      showLyrics = localStorage.getItem("cng6.music.showLyrics") === "1";
    } catch {
      /* 略過 */
    }
    function applyLyrics() {
      const on = showLyrics && !MusicPlayer.current()?.radio;
      lyPanel.hidden = !on;
      bLyrics.classList.toggle("on", on);
      el.classList.toggle("mu-show-lyrics", on);
    }
    bLyrics.addEventListener("click", () => {
      showLyrics = !showLyrics;
      try {
        localStorage.setItem("cng6.music.showLyrics", showLyrics ? "1" : "0");
      } catch {
        /* 略過 */
      }
      applyLyrics();
    });
    applyLyrics();

    // ---------------------------------------------------------- 資料
    let lastKey = "";
    let lastFile = MusicPlayer.current()?.file || null;
    const off = MusicPlayer.on(() => {
      // 曲目或清單有變才重畫列表, 播放狀態只更新播放列與標示
      const lib = MusicPlayer.lib;
      const plays = view.kind === "recent" || view.kind === "top" ? lib.plays : null;
      const key = JSON.stringify([lib.version, lib.playlists, lib.downloads.map((d) => [d.id, d.state, Math.round(d.percent || 0)]), plays]);
      if (key !== lastKey) {
        lastKey = key;
        render();
      } else {
        const cur = MusicPlayer.current();
        body.querySelectorAll(".mu-row[data-file]").forEach((r) => r.classList.toggle("playing", !!cur && r.dataset.file === cur.file));
        applyLyrics();
      }
      // 換歌時把列表捲到正在播放的那首(只在換歌時, 不會在使用者自己捲動時拉回來)
      const curFile = MusicPlayer.current()?.file || null;
      if (curFile !== lastFile) {
        lastFile = curFile;
        revealPlaying();
      }
      renderBar();
    });

    /** 正在播放的那首不在畫面上時, 平滑捲到列表中間 */
    function revealPlaying() {
      const row = body.querySelector(".mu-row.playing");
      if (!row) return;
      const b = body.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      if (r.top >= b.top && r.bottom <= b.bottom) return;
      row.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    search.addEventListener("input", render);

    let timer = null;
    async function poll() {
      try {
        await MusicPlayer.load();
      } catch {
        /* 下次再試 */
      }
      const running = MusicPlayer.lib.downloads.some((d) => d.state === "running");
      clearTimeout(timer);
      if (!closed) timer = setTimeout(poll, document.hidden ? 15000 : running ? 1500 : 8000);
    }
    poll();
    renderBar();

    return () => {
      el.style.removeProperty("--mu-side-w");
      if (volCleanup) volCleanup();
      closed = true;
      clearTimeout(timer);
      clearInterval(sleepTick);
      off();
      ly.stop();
      MusicPlayer.audio.removeEventListener("timeupdate", onTime);
    };
  }

  return { mount, ICON, coverEl, fmt };
})();

if (typeof Apps !== "undefined") Apps.registerView("music", MusicApp);

// ==========================================================================
// 關掉視窗後也看得到正在播放: PC 在選單列, 手機在分頁列上方
// ==========================================================================
(() => {
  const menubar = document.querySelector("#menubar");
  const mobileApp = document.querySelector("#app .m-tabs");
  if (!menubar && !mobileApp) return;
  const el = document.createElement("div");
  el.className = menubar ? "mu-mini-pc" : "mu-mini-m";
  el.hidden = true;
  el.innerHTML = `<button class="mu-mini-open"><span class="mu-mini-cover"></span><span class="mu-mini-title"></span></button><button class="mu-mini-play" aria-label="播放/暫停"></button><button class="mu-mini-next" aria-label="下一首">${MusicApp.ICON.next}</button>`;
  // 放在新郵件、Claude Code 用量的左邊: 播放器不是一直都在, 放左邊才不會讓右邊的東西跟著移動
  if (menubar) menubar.insertBefore(el, menubar.querySelector(".mb-mail") || menubar.querySelector(".cc-wrap") || menubar.querySelector(".theme-wrap"));
  else mobileApp.parentElement.insertBefore(el, mobileApp);
  el.querySelector(".mu-mini-play").addEventListener("click", MusicPlayer.toggle);
  el.querySelector(".mu-mini-next").addEventListener("click", () => MusicPlayer.next());
  el.querySelector(".mu-mini-open").addEventListener("click", () => {
    if (window.Desktop) Desktop.open("music");
    else if (window.MobileNav) MobileNav.openApp("music");
  });
  function update() {
    const t = MusicPlayer.current();
    // 音樂畫面開著時不重複顯示(手機)
    const inView = !menubar && document.querySelector(".mu-root:not([hidden])")?.offsetParent;
    el.hidden = !t || !!inView;
    if (!t) return;
    const coverKey = `${t.file}|${t.cover}`;
    if (el.dataset.cover !== coverKey) {
      el.dataset.cover = coverKey;
      el.querySelector(".mu-mini-cover").replaceWith(MusicApp.coverEl(t, "mu-mini-cover"));
    }
    el.querySelector(".mu-mini-title").textContent = t.radio && t.artist ? `${t.title} · ${t.artist}` : t.title;
    el.querySelector(".mu-mini-next").title = t.radio ? "下一台" : "下一首";
    el.querySelector(".mu-mini-play").innerHTML = MusicPlayer.audio.paused ? MusicApp.ICON.play : MusicApp.ICON.pause;
    document.body.classList.toggle("mu-mini-on", !el.hidden);
  }
  MusicPlayer.on(update);
  // 手機切換頁面時重新判斷
  setInterval(update, 1000);
})();
