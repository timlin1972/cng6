// cng6 影片: 網頁播放(PC 視窗與手機共用)、YouTube 下載、播放清單、記住看到哪裡
//
// - 影片清單用縮圖排成格子, 新加入的在前; 看到一半的顯示進度條, 「繼續觀看」列出沒看完的
// - 播放: 瀏覽器內建的播放器(全螢幕、子母畫面、速度都用它的), 字幕用 <track>;
//   從上次看到的地方繼續, 每 10 秒和暫停、關閉時記下(伺服器存, 換裝置也接得上)
// - 從播放清單播放: 播完自動接下一部(5 秒倒數, 可以取消)
// - 下載最高畫質: 4K 等只有 VP9 / AV1 的影片, 有些裝置(舊 iPhone)播不了, 播放失敗時說明原因
// - 下載、刪除、改名、播放清單都執行 video 指令(和 CLI 相同, TUI 的 Message 會留紀錄)
"use strict";

const VideoApp = (() => {
  const ICON = {
    film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M10 9.2v5.6l4.8-2.8z" fill="currentColor"/></svg>`,
    clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>`,
    list: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h12M3 12h12M3 18h7M17 13v8l5-4z"/></svg>`,
    plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
    more: `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg>`,
    back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    prev: `<svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5.5v13L9.5 12z" fill="currentColor"/></svg>`,
    next: `<svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM4 5.5v13L14.5 12z" fill="currentColor"/></svg>`,
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1" fill="currentColor"/></svg>`,
  };

  const q = (a) => (a !== "" && !/[\s"'\\]/.test(a) ? a : `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
  const enc = encodeURIComponent;
  const fileUrl = (f) => `/video/file/${enc(f)}`;
  const thumbUrl = (v) => (v.thumb ? `/video/thumb/${enc(v.thumb)}` : null);
  const subUrl = (s) => `/video/sub/${enc(s.file)}`;

  function fmt(s) {
    if (!isFinite(s) || s < 0) return "0:00";
    s = Math.floor(s);
    const hh = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, "0");
    return hh ? `${hh}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  }
  function size(b) {
    if (b >= 1 << 30) return `${(b / (1 << 30)).toFixed(1)} GB`;
    return `${Math.max(1, Math.round(b / (1 << 20)))} MB`;
  }
  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分鐘前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小時前`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`;
    return new Date(ts * 1000).toLocaleDateString("zh-TW");
  }
  /** 解析度標示: 依短邊(直式影片也對) */
  function resLabel(v) {
    const p = v.width && v.height ? Math.min(v.width, v.height) : v.height;
    if (!p) return "";
    if (p >= 2160) return "4K";
    if (p >= 1440) return "2K";
    return `${p}p`;
  }
  const CODEC = { h264: "H.264", vp9: "VP9", av1: "AV1", hevc: "HEVC", vp8: "VP8" };
  const codecName = (c) => CODEC[c] || (c || "").toUpperCase();
  function langName(code) {
    if (!code) return "字幕";
    try {
      const n = new Intl.DisplayNames(["zh-TW"], { type: "language" }).of(code);
      if (n && n !== code) return n;
    } catch {}
    return code;
  }
  /** 這個瀏覽器能不能播這種編碼(播放失敗時用來說明原因) */
  function canPlay(codec) {
    const t = { h264: 'video/mp4; codecs="avc1.640028"', vp9: 'video/mp4; codecs="vp09.00.50.08"', av1: 'video/mp4; codecs="av01.0.12M.08"', hevc: 'video/mp4; codecs="hvc1.1.6.L150.B0"' }[codec];
    if (!t) return true;
    const v = document.createElement("video");
    return v.canPlayType(t) !== "";
  }

  function btn(icon, title, cls = "vd-ib") {
    const b = h("button", cls);
    b.innerHTML = ICON[icon];
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  }

  // ---- 選單(PC: 浮動; 手機: 底部選單) ----
  function popMenu(root, anchor, items, mobile) {
    root.querySelector(".vd-menu-wrap")?.remove();
    const wrap = h("div", `vd-menu-wrap ${mobile ? "sheet" : ""}`);
    const menu = h("div", "vd-menu");
    for (const it of items) {
      if (it === "-") {
        menu.appendChild(h("div", "vd-menu-sep"));
        continue;
      }
      if (it.header) {
        menu.appendChild(h("div", "vd-menu-head", it.header));
        continue;
      }
      const b = h("button", `vd-menu-item ${it.danger ? "danger" : ""}`, it.label);
      b.disabled = !!it.disabled;
      b.addEventListener("click", () => {
        wrap.remove();
        it.action();
      });
      menu.appendChild(b);
    }
    if (mobile) menu.appendChild(Object.assign(h("button", "vd-menu-item cancel", "取消"), { onclick: () => wrap.remove() }));
    wrap.appendChild(menu);
    wrap.addEventListener("pointerdown", (e) => e.target === wrap && wrap.remove());
    root.appendChild(wrap);
    if (!mobile) {
      const r = anchor.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      const mw = menu.offsetWidth;
      const mh = menu.offsetHeight;
      let x = Math.min(r.right - rr.left - mw, rr.width - mw - 8);
      let y = r.bottom - rr.top + 4;
      if (y + mh > rr.height - 8) y = r.top - rr.top - mh - 4;
      menu.style.left = `${Math.max(8, x)}px`;
      menu.style.top = `${Math.max(8, y)}px`;
    }
  }

  // ======================================================================
  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    el.classList.add("vd-root", mobile ? "vd-mobile" : "vd-pc");
    el.innerHTML = `
      <aside class="vd-side">
        <div class="vd-search"><input type="search" placeholder="搜尋影片、頻道" spellcheck="false" enterkeyhint="search"></div>
        <nav class="vd-nav"></nav>
      </aside>
      <section class="vd-main">
        <div class="vd-mtabs"></div>
        <header class="vd-head"></header>
        <div class="vd-body"></div>
      </section>
      <div class="vd-toast"></div>`;
    const nav = el.querySelector(".vd-nav");
    const mtabs = el.querySelector(".vd-mtabs");
    const head = el.querySelector(".vd-head");
    const body = el.querySelector(".vd-body");
    const search = el.querySelector(".vd-search input");
    const toastEl = el.querySelector(".vd-toast");
    const toast = (text, ok = true) => flash(toastEl, text, ok);
    // 手機: 搜尋框放在主畫面上方
    if (mobile) head.before(el.querySelector(".vd-search"));

    let lib = { videos: [], playlists: [], downloads: [], progress: {}, version: 0 };
    let byFile = new Map();
    let view = { kind: "all" }; // all | continue | playlists(手機) | playlist(name) | downloads
    let closed = false;
    let player = null; // 播放中的畫面(見 openPlayer)

    async function load() {
      const r = await fetch("/api/video", { cache: "no-store" });
      if (!r.ok) throw new Error(r.statusText);
      lib = await r.json();
      byFile = new Map(lib.videos.map((v) => [v.file, v]));
    }
    async function command(line) {
      const r = await Apps.exec(line);
      await load().catch(() => {});
      render();
      return r;
    }

    const sameView = (v) => v.kind === view.kind && v.name === view.name;
    const inProgress = () =>
      lib.videos
        .filter((v) => (lib.progress[v.file]?.pos || 0) > 0)
        .sort((a, b) => (lib.progress[b.file].at || 0) - (lib.progress[a.file].at || 0));

    // ---------------------------------------------------------- 側欄(PC) / 上方分頁(手機)
    function renderNav() {
      const running = lib.downloads.filter((d) => d.state === "running").length;
      if (mobile) {
        mtabs.replaceChildren();
        for (const [kind, label] of [
          ["all", "影片"],
          ["continue", "繼續看"],
          ["playlists", "清單"],
          ["downloads", running ? `下載 ${running}` : "下載"],
        ]) {
          const on = view.kind === kind || (kind === "playlists" && view.kind === "playlist");
          const b = h("button", on ? "on" : "", label);
          b.addEventListener("click", () => go({ kind }));
          mtabs.append(b);
        }
        return;
      }
      nav.replaceChildren();
      const item = (label, count, v, icon) => {
        const b = h("button", `vd-nav-item ${sameView(v) ? "on" : ""}`);
        if (icon) b.insertAdjacentHTML("beforeend", ICON[icon]);
        b.append(h("span", "vd-nav-label", label));
        if (count) b.append(h("span", "vd-nav-count", String(count)));
        b.addEventListener("click", () => go(v));
        return b;
      };
      nav.append(item("所有影片", lib.videos.length, { kind: "all" }, "film"));
      nav.append(item("繼續觀看", inProgress().length, { kind: "continue" }, "clock"));
      nav.append(item("下載", running, { kind: "downloads" }, "download"));
      const sec = h("div", "vd-nav-sec");
      sec.append(h("span", "", "播放清單"));
      const add = btn("plus", "新增播放清單", "vd-ib small");
      add.addEventListener("click", createPlaylist);
      sec.append(add);
      nav.append(sec);
      for (const p of lib.playlists) nav.append(item(p.name, p.files.length, { kind: "playlist", name: p.name }, "list"));
    }

    function go(v) {
      view = v;
      search.value = "";
      body.scrollTop = 0;
      render();
    }

    async function createPlaylist() {
      const name = prompt("播放清單名稱");
      if (!name || !name.trim()) return null;
      const r = await command(`/video playlist create ${q(name.trim())}`);
      toast(r.ok ? `已建立「${name.trim()}」` : r.text, r.ok);
      return r.ok ? name.trim() : null;
    }

    // ---------------------------------------------------------- 主畫面
    function render() {
      if (closed) return;
      if (view.kind === "playlist" && !lib.playlists.some((p) => p.name === view.name)) view = { kind: mobile ? "playlists" : "all" };
      renderNav();
      head.replaceChildren();
      body.replaceChildren();
      el.dataset.view = view.kind;
      if (view.kind === "downloads") return renderDownloads();
      if (view.kind === "playlists") return renderPlaylists();

      const pl = view.kind === "playlist" ? lib.playlists.find((p) => p.name === view.name) : null;
      let files = pl ? pl.files.filter((f) => byFile.has(f)) : view.kind === "continue" ? inProgress().map((v) => v.file) : lib.videos.map((v) => v.file);
      const match = ZhFold.matcher(search.value.trim());
      const shown = match ? files.filter((f) => match(byFile.get(f).title, byFile.get(f).channel)) : files;

      // 標題列
      const left = h("div", "vd-head-left");
      if (mobile && pl) {
        const b = btn("back", "播放清單");
        b.addEventListener("click", () => go({ kind: "playlists" }));
        left.append(b);
      }
      const title = pl ? pl.name : { continue: "繼續觀看" }[view.kind] || "所有影片";
      const tt = h("div", "vd-head-text");
      tt.append(h("h2", "", title));
      const total = files.reduce((s, f) => s + (byFile.get(f).duration || 0), 0);
      tt.append(h("div", "vd-head-sub", files.length ? `${files.length} 部 · ${fmt(total)}` : ""));
      left.append(tt);
      head.append(left);
      const acts = h("div", "vd-head-acts");
      if (pl && files.length) {
        const p = h("button", "vd-btn primary");
        p.innerHTML = `${ICON.play}<span>播放全部</span>`;
        p.addEventListener("click", () => openPlayer(files[0], files, pl.name));
        acts.append(p);
      }
      if (pl) {
        const m = btn("more", "播放清單選項");
        m.addEventListener("click", () =>
          popMenu(
            el,
            m,
            [
              { label: "重新命名…", action: () => renamePlaylist(pl.name) },
              { label: "刪除播放清單", danger: true, action: () => deletePlaylist(pl.name) },
            ],
            mobile,
          ),
        );
        acts.append(m);
      }
      head.append(acts);

      if (!shown.length) {
        const msg = match
          ? "找不到符合的影片"
          : pl
            ? "這個播放清單還沒有影片, 在影片的「⋯」選單加入"
            : view.kind === "continue"
              ? "沒有看到一半的影片"
              : "還沒有影片, 到「下載」貼上 YouTube 網址";
        body.append(h("div", "vd-empty", msg));
        return;
      }
      const grid = h("div", "vd-grid");
      shown.forEach((f) => grid.append(card(byFile.get(f), files, pl)));
      body.append(grid);
    }

    function card(v, queue, pl) {
      const c = h("div", "vd-card");
      c.dataset.file = v.file;
      const th = h("button", "vd-thumb");
      th.setAttribute("aria-label", `播放 ${v.title}`);
      th.insertAdjacentHTML("beforeend", ICON.film);
      const url = thumbUrl(v);
      if (url) {
        const img = h("img");
        img.loading = "lazy";
        img.decoding = "async";
        img.alt = "";
        img.src = url;
        img.onerror = () => img.remove();
        th.append(img);
      }
      const res = resLabel(v);
      if (res) th.append(h("span", `vd-badge vd-res ${res === "4K" || res === "2K" ? "hi" : ""}`, res));
      if (v.duration) th.append(h("span", "vd-badge vd-dur", fmt(v.duration)));
      const p = lib.progress[v.file];
      if (p && p.pos > 0 && v.duration) {
        const bar = h("span", "vd-prog");
        bar.append(Object.assign(h("i"), { style: `width:${Math.min(100, (p.pos / v.duration) * 100)}%` }));
        th.append(bar);
      } else if (p && p.done) th.append(h("span", "vd-badge vd-seen", "已看完"));
      th.addEventListener("click", () => openPlayer(v.file, queue, pl ? pl.name : null));
      const meta = h("div", "vd-meta");
      const txt = h("div", "vd-meta-text");
      txt.append(h("div", "vd-title", v.title));
      const sub = [v.channel, view.kind === "continue" && p ? `${ago(p.at)}看過` : `${ago(v.mtime)}加入`].filter(Boolean).join(" · ");
      txt.append(h("div", "vd-sub", sub));
      const more = btn("more", "更多");
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        videoMenu(v, more, pl);
      });
      meta.append(txt, more);
      c.append(th, meta);
      return c;
    }

    function videoMenu(v, anchor, pl) {
      const items = [{ header: v.title }];
      items.push({ label: "加入播放清單…", action: () => addToPlaylist(v, anchor) });
      if (pl) {
        const i = pl.files.indexOf(v.file);
        items.push({ label: "往前移", disabled: i <= 0, action: () => command(`/video playlist move ${q(pl.name)} ${i + 1} ${i}`) });
        items.push({ label: "往後移", disabled: i >= pl.files.length - 1, action: () => command(`/video playlist move ${q(pl.name)} ${i + 1} ${i + 2}`) });
        items.push({
          label: `從「${pl.name}」移除`,
          action: async () => {
            const r = await command(`/video playlist remove ${q(pl.name)} ${q(v.file)}`);
            if (!r.ok) toast(r.text, false);
          },
        });
      }
      items.push("-");
      const p = lib.progress[v.file];
      if (p && (p.pos > 0 || p.done)) items.push({ label: "清除觀看紀錄", action: () => command(`/video unwatch ${q(v.file)}`) });
      items.push({ label: "重新命名…", action: () => renameVideo(v) });
      items.push({ label: "下載到這台裝置", action: () => saveAs(v) });
      items.push({ label: "刪除影片", danger: true, action: () => deleteVideo(v) });
      popMenu(el, anchor, items, mobile);
    }

    function addToPlaylist(v, anchor) {
      const items = [{ header: "加入播放清單" }];
      for (const p of lib.playlists) {
        const has = p.files.includes(v.file);
        items.push({
          label: has ? `${p.name}(已在清單裡)` : p.name,
          disabled: has,
          action: async () => {
            const r = await command(`/video playlist add ${q(p.name)} ${q(v.file)}`);
            toast(r.ok ? `已加入「${p.name}」` : r.text, r.ok);
          },
        });
      }
      items.push({
        label: "新的播放清單…",
        action: async () => {
          const name = await createPlaylist();
          if (!name) return;
          const r = await command(`/video playlist add ${q(name)} ${q(v.file)}`);
          toast(r.ok ? `已加入「${name}」` : r.text, r.ok);
        },
      });
      popMenu(el, anchor, items, mobile);
    }

    function saveAs(v) {
      const a = h("a");
      a.href = fileUrl(v.file);
      a.download = v.file.split("/").pop();
      a.click();
    }

    async function renameVideo(v) {
      const base = v.file.split("/").pop().replace(/\.[^.]+$/, "");
      const to = prompt("新的檔名", base);
      if (!to || to.trim() === base) return;
      const r = await command(`/video rename ${q(v.file)} ${q(to.trim())}`);
      toast(r.ok ? "已改名" : r.text, r.ok);
    }

    async function deleteVideo(v) {
      if (!confirm(`刪除「${v.title}」?\n影片檔、縮圖和字幕都會刪除。`)) return;
      if (player && player.file === v.file) closePlayer();
      const r = await command(`/video delete ${q(v.file)}`);
      toast(r.ok ? "已刪除" : r.text, r.ok);
    }

    async function renamePlaylist(name) {
      const to = prompt("新的名稱", name);
      if (!to || to.trim() === name) return;
      const r = await command(`/video playlist rename ${q(name)} ${q(to.trim())}`);
      if (r.ok) view = { kind: "playlist", name: to.trim() };
      toast(r.ok ? "已改名" : r.text, r.ok);
      render();
    }

    async function deletePlaylist(name) {
      if (!confirm(`刪除播放清單「${name}」?\n影片不會被刪除。`)) return;
      const r = await command(`/video playlist delete ${q(name)}`);
      toast(r.ok ? "已刪除播放清單" : r.text, r.ok);
    }

    // ---------------------------------------------------------- 播放清單一覽(手機)
    function renderPlaylists() {
      const tt = h("div", "vd-head-text");
      tt.append(h("h2", "", "播放清單"));
      const left = h("div", "vd-head-left");
      left.append(tt);
      const add = h("button", "vd-btn");
      add.innerHTML = `${ICON.plus}<span>新增</span>`;
      add.addEventListener("click", createPlaylist);
      head.append(left, add);
      if (!lib.playlists.length) {
        body.append(h("div", "vd-empty", "還沒有播放清單"));
        return;
      }
      const list = h("div", "vd-plist");
      for (const p of lib.playlists) {
        const row = h("button", "vd-plist-row");
        const first = p.files.map((f) => byFile.get(f)).find((v) => v && v.thumb);
        const th = h("span", "vd-plist-thumb");
        th.innerHTML = ICON.list;
        if (first) th.append(Object.assign(h("img"), { src: thumbUrl(first), alt: "", loading: "lazy" }));
        const txt = h("span", "vd-plist-text");
        txt.append(h("b", "", p.name), h("span", "", `${p.files.filter((f) => byFile.has(f)).length} 部`));
        row.append(th, txt);
        row.addEventListener("click", () => go({ kind: "playlist", name: p.name }));
        list.append(row);
      }
      body.append(list);
    }

    // ---------------------------------------------------------- 下載
    function renderDownloads() {
      const tt = h("div", "vd-head-text");
      tt.append(h("h2", "", "下載"));
      head.append(tt);
      const form = h("form", "vd-dl-form");
      const inp = h("input");
      inp.type = "url";
      inp.placeholder = "貼上 YouTube 影片網址";
      inp.required = true;
      inp.spellcheck = false;
      const go_ = h("button", "vd-btn primary", "下載");
      go_.type = "submit";
      form.append(inp, go_);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const url = inp.value.trim();
        if (!url) return;
        go_.disabled = true;
        const r = await command(`/video download ${q(url)}`);
        go_.disabled = false;
        if (r.ok) inp.value = "";
        toast(r.ok ? "開始下載" : r.text, r.ok);
      });
      body.append(
        form,
        h(
          "div",
          "vd-note",
          "下載 YouTube 上最高的畫質(有 4K 就抓 4K), 縮圖和字幕一起存。4K、2K 的影片是 VP9 / AV1 格式: 電腦上的 Chrome、Edge 都能播, 舊的 iPhone 可能不行。",
        ),
      );
      const list = h("div", "vd-dl-list");
      const jobs = [...lib.downloads].reverse();
      for (const j of jobs) {
        const row = h("div", `vd-dl vd-dl-${j.state}`);
        const txt = h("div", "vd-dl-text");
        txt.append(h("div", "vd-dl-title", j.title));
        const sub = h("div", "vd-dl-sub");
        txt.append(sub);
        if (j.state === "running") {
          sub.textContent = `${j.phase} ${Math.round(j.percent)}%${j.eta ? ` · 剩 ${j.eta}` : ""}`;
          const bar = h("div", "vd-progress");
          bar.append(Object.assign(h("i"), { style: `width:${j.percent}%` }));
          txt.append(bar);
        } else {
          sub.textContent = { done: `完成 · ${j.file}`, failed: `失敗 · ${j.error}`, canceled: "已取消" }[j.state];
        }
        row.append(txt);
        if (j.state === "running") {
          const c = h("button", "vd-btn", "取消");
          c.addEventListener("click", async () => {
            const r = await command(`/video cancel ${j.id}`);
            toast(r.text, r.ok);
          });
          row.append(c);
        } else if (j.state === "done" && byFile.has(j.file)) {
          const p = h("button", "vd-btn", "播放");
          p.addEventListener("click", () => openPlayer(j.file, [j.file], null));
          row.append(p);
        }
        list.append(row);
      }
      if (!jobs.length) list.append(h("div", "vd-empty", "還沒有下載紀錄"));
      body.append(list);
    }

    // ---------------------------------------------------------- 播放
    // queue: 這次可以接著播的影片(播放清單、或目前的列表); label: 播放清單名稱(播完自動接下一部)
    function openPlayer(file, queue, label) {
      const v = byFile.get(file);
      if (!v) return;
      if (player) closePlayer(true);
      const wrap = h("div", "vd-player");
      wrap.innerHTML = `
        <div class="vd-pl-top"></div>
        <div class="vd-pl-scroll">
          <div class="vd-stage"><video playsinline controls preload="metadata"></video><div class="vd-pl-msg" hidden></div></div>
          <div class="vd-pl-info"></div>
          <div class="vd-pl-queue"></div>
        </div>`;
      const video = wrap.querySelector("video");
      const msg = wrap.querySelector(".vd-pl-msg");
      const top = wrap.querySelector(".vd-pl-top");
      const back = btn("back", "返回");
      back.addEventListener("click", () => closePlayer());
      top.append(back, h("div", "vd-pl-title", v.title));

      // 字幕: 預設打開中文字幕(有的話)
      const zh = v.subs.find((s) => /^zh/.test(s.lang));
      for (const s of v.subs) {
        const t = h("track");
        t.kind = "subtitles";
        t.src = subUrl(s);
        t.label = langName(s.lang);
        if (s.lang) t.srclang = s.lang;
        if (s === zh) t.default = true;
        video.append(t);
      }
      video.src = fileUrl(file);

      const state = { file, queue, label, video, wrap, saved: 0, timer: null, countdown: null };
      player = state;

      // 從上次看到的地方繼續
      const p = lib.progress[file];
      const resume = p && p.pos > 5 ? p.pos : 0;
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (resume && resume < video.duration - 5) {
            video.currentTime = resume;
            toast(`從 ${fmt(resume)} 繼續`);
          }
        },
        { once: true },
      );
      video.addEventListener("timeupdate", () => {
        if (Math.abs(video.currentTime - state.saved) >= 10) save(state);
      });
      video.addEventListener("pause", () => !video.ended && save(state));
      video.addEventListener("seeked", () => save(state));
      video.addEventListener("ended", () => {
        save(state, true);
        playNextAfterEnd(state);
      });
      video.addEventListener("error", () => {
        const c = codecName(v.vcodec);
        msg.hidden = false;
        msg.textContent =
          v.vcodec && !canPlay(v.vcodec)
            ? `這個瀏覽器不能播放 ${c} 格式${resLabel(v) ? `(${resLabel(v)})` : ""}的影片。可以改用電腦上的 Chrome 或 Edge, 或用「⋯ › 下載到這台裝置」用其他播放器看。`
            : "影片無法播放(檔案可能還在處理中或已損壞)";
      });

      renderInfo(state);
      renderQueue(state);
      el.append(wrap);
      el.classList.add("vd-playing");
      wrap.querySelector(".vd-pl-scroll").scrollTop = 0;
      video.play().catch(() => {});
    }

    function renderInfo(state) {
      const v = byFile.get(state.file);
      const info = state.wrap.querySelector(".vd-pl-info");
      info.replaceChildren();
      info.append(h("h3", "", v.title));
      const d = v.date && v.date.length === 8 ? `${v.date.slice(0, 4)}/${v.date.slice(4, 6)}/${v.date.slice(6)}` : "";
      const bits = [v.channel, d, [resLabel(v), codecName(v.vcodec)].filter(Boolean).join(" "), size(v.size)].filter(Boolean);
      info.append(h("div", "vd-pl-sub", bits.join(" · ")));
      const acts = h("div", "vd-pl-acts");
      const i = state.queue.indexOf(state.file);
      if (state.queue.length > 1) {
        const pv = btn("prev", "上一部", "vd-btn icon");
        pv.disabled = i <= 0;
        pv.addEventListener("click", () => openPlayer(state.queue[i - 1], state.queue, state.label));
        const nx = btn("next", "下一部", "vd-btn icon");
        nx.disabled = i < 0 || i >= state.queue.length - 1;
        nx.addEventListener("click", () => openPlayer(state.queue[i + 1], state.queue, state.label));
        acts.append(pv, nx);
      }
      if (document.pictureInPictureEnabled) {
        const pip = btn("pip", "子母畫面", "vd-btn icon");
        pip.addEventListener("click", () => state.video.requestPictureInPicture().catch((e) => toast(e.message, false)));
        acts.append(pip);
      }
      const add = h("button", "vd-btn");
      add.innerHTML = `${ICON.plus}<span>加入清單</span>`;
      add.addEventListener("click", () => addToPlaylist(v, add));
      const more = btn("more", "更多", "vd-btn icon");
      more.addEventListener("click", () => videoMenu(v, more, null));
      acts.append(add, more);
      info.append(acts);
    }

    function renderQueue(state) {
      const box = state.wrap.querySelector(".vd-pl-queue");
      box.replaceChildren();
      if (state.queue.length < 2) return;
      box.append(h("div", "vd-q-head", state.label ? `播放清單 · ${state.label}` : "接下來"));
      const i = state.queue.indexOf(state.file);
      // 播放清單: 整份列出; 一般列表: 只列後面幾部
      const files = state.label ? state.queue : state.queue.slice(i + 1, i + 13);
      for (const f of files) {
        const v = byFile.get(f);
        if (!v) continue;
        const row = h("button", `vd-q-row ${f === state.file ? "on" : ""}`);
        const th = h("span", "vd-q-thumb");
        th.innerHTML = ICON.film;
        if (v.thumb) th.append(Object.assign(h("img"), { src: thumbUrl(v), alt: "", loading: "lazy" }));
        if (v.duration) th.append(h("span", "vd-badge vd-dur", fmt(v.duration)));
        const pr = lib.progress[f];
        if (pr && pr.pos > 0 && v.duration) {
          const bar = h("span", "vd-prog");
          bar.append(Object.assign(h("i"), { style: `width:${Math.min(100, (pr.pos / v.duration) * 100)}%` }));
          th.append(bar);
        }
        const txt = h("span", "vd-q-text");
        txt.append(h("b", "", v.title), h("span", "", v.channel || ""));
        row.append(th, txt);
        row.addEventListener("click", () => f !== state.file && openPlayer(f, state.queue, state.label));
        box.append(row);
      }
    }

    /** 記下看到哪裡; ended: 看完了 */
    function save(state, ended = false) {
      const v = state.video;
      if (!v.duration || !isFinite(v.duration)) return;
      const pos = ended ? v.duration : v.currentTime;
      state.saved = pos;
      fetch("/api/video/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: state.file, pos, duration: v.duration }),
        keepalive: true,
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((p) => {
          if (p) lib.progress[state.file] = p;
        })
        .catch(() => {});
    }

    function playNextAfterEnd(state) {
      const i = state.queue.indexOf(state.file);
      // 只有播放清單才自動接下一部
      if (!state.label || i < 0 || i >= state.queue.length - 1) return;
      const next = byFile.get(state.queue[i + 1]);
      if (!next) return;
      const box = h("div", "vd-next");
      let n = 5;
      const label = h("span", "", "");
      const paint = () => (label.textContent = `${n} 秒後播放: ${next.title}`);
      paint();
      const now = h("button", "vd-btn primary", "立即播放");
      const cancel = h("button", "vd-btn", "取消");
      box.append(label, now, cancel);
      state.wrap.querySelector(".vd-stage").append(box);
      const stop = () => {
        clearInterval(state.countdown);
        state.countdown = null;
        box.remove();
      };
      state.countdown = setInterval(() => {
        n -= 1;
        if (n <= 0) {
          stop();
          if (player === state) openPlayer(next.file, state.queue, state.label);
        } else paint();
      }, 1000);
      now.addEventListener("click", () => {
        stop();
        openPlayer(next.file, state.queue, state.label);
      });
      cancel.addEventListener("click", stop);
      state.video.addEventListener("play", stop, { once: true });
    }

    function closePlayer(replacing = false) {
      const state = player;
      if (!state) return;
      player = null;
      clearInterval(state.countdown);
      if (!state.video.ended) save(state);
      try {
        if (document.pictureInPictureElement === state.video) document.exitPictureInPicture();
      } catch {}
      state.video.pause();
      // 停止下載影片資料
      state.video.removeAttribute("src");
      state.video.load();
      state.wrap.remove();
      if (!replacing) {
        el.classList.remove("vd-playing");
        render();
      }
    }

    // 鍵盤(PC): 空白鍵 播放/暫停, ←/→ 前後 5 秒, F 全螢幕, Esc 返回
    function onKey(e) {
      if (!player || e.target.closest("input, textarea, select") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!el.isConnected || !el.offsetParent) return;
      // 只處理這個視窗在最上層時(桌面上有好幾個視窗)
      const win = el.closest(".window");
      if (win && win.classList.contains("inactive")) return;
      const v = player.video;
      if (e.key === " " && e.target !== v) {
        e.preventDefault();
        v.paused ? v.play().catch(() => {}) : v.pause();
      } else if (e.key === "ArrowLeft" && e.target !== v) {
        v.currentTime = Math.max(0, v.currentTime - 5);
      } else if (e.key === "ArrowRight" && e.target !== v) {
        v.currentTime = Math.min(v.duration || 0, v.currentTime + 5);
      } else if (e.key === "f" || e.key === "F") {
        if (document.fullscreenElement) document.exitFullscreen();
        else (v.requestFullscreen || v.webkitEnterFullscreen)?.call(v);
      } else if (e.key === "Escape" && !document.fullscreenElement) {
        closePlayer();
      }
    }
    if (!mobile) document.addEventListener("keydown", onKey);

    search.addEventListener("input", () => {
      if (view.kind === "downloads" || view.kind === "playlists") view = { kind: "all" };
      render();
    });

    // ---------------------------------------------------------- 資料
    let lastKey = "";
    let timer = null;
    async function poll() {
      try {
        await load();
        const key = JSON.stringify([lib.version, lib.playlists, lib.downloads.map((d) => [d.id, d.state, Math.round(d.percent || 0), d.phase])]);
        // 播放中不重畫列表(看不到); 關掉播放時會重畫
        if (key !== lastKey && !player) render();
        lastKey = key;
      } catch {
        /* 下次再試 */
      }
      const running = lib.downloads.some((d) => d.state === "running");
      clearTimeout(timer);
      if (!closed) timer = setTimeout(poll, document.hidden ? 15000 : running ? 1500 : 8000);
    }
    render();
    poll();

    return () => {
      closePlayer(true);
      closed = true;
      clearTimeout(timer);
      document.removeEventListener("keydown", onKey);
    };
  }

  return { mount, resLabel };
})();

if (typeof Apps !== "undefined") Apps.registerView("video", VideoApp);
