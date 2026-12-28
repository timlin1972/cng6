// cng6 筆記(PC 視窗與手機共用): notebook 資料夾裡的 .md / .txt
//
// - 左邊是清單(最近修改的在前)與搜尋(檔名和內容, 繁簡不分), 右邊編輯
// - 打字後自動儲存; 別的地方(其他裝置、檔案管理員)改過時不覆蓋, 讓使用者選要用哪個版本
// - .md 可以切換成預覽(Markdown)
// - 手機: 清單和編輯分成兩頁, 從左邊滑回清單
// - 圖片: 直接貼上(或拖進來、按圖片按鈕)就存到 附件/, 在游標處插入 ![](附件/…)
// - 白板(.board): 手繪筆記, 編輯器在 notes-board.js; 內容一樣放在 textarea 裡, 存檔、合併、衝突都走同一套
// - 共用: 「共用/」底下的筆記放在共用資料夾, 會同步到 cluster 的其他機器; 清單上方可以只看共用的
// - 連結: [[筆記名稱]] 或 [[筆記名稱|顯示文字]]; 打 [[ 會列出筆記可以選; 預覽時點連結打開(還沒有就新增),
//   預覽最下面列出連到這個筆記的其他筆記; 改名時伺服器會一起更新其他筆記裡的連結
// - 釘選: 按圖釘, 釘選的筆記排在最上面
// - PC: 左邊的清單可以收起來(Ctrl+\ 也可以), 記在這台裝置上; 沒有開筆記時清單一定顯示
"use strict";

const NotesApp = (() => {
  async function req(url, opts) {
    const r = await fetch(url, { cache: "no-store", ...opts });
    let d = null;
    try {
      d = await r.json();
    } catch {}
    if (!r.ok) {
      const e = new Error((d && d.error) || `${r.status} ${r.statusText}`);
      e.status = r.status;
      throw e;
    }
    return d;
  }
  const send = (method, url, body) => req(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  function when(ms) {
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }
  const isMd = (p) => /\.(md|markdown)$/i.test(p);
  const isBoard = (p) => /\.board$/i.test(p);
  const BOARD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/></svg>`;
  const extOf = (p) => (p.match(/\.[^./]+$/) || [""])[0];
  const stemOf = (p) => p.slice(0, p.length - extOf(p).length);
  const titleOf = (p) => stemOf(p).split("/").pop();
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const PIN = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 6 4 4H6l4-4z"/><path d="M12 14v7"/></svg>`;
  const SIDEBAR = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>`;
  const IMG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/></svg>`;

  /** 筆記裡的相對路徑(相對於筆記所在的資料夾) → 筆記資料夾裡的路徑; 跑出資料夾時是 null */
  function resolve(notePath, rel) {
    const parts = notePath.split("/").slice(0, -1);
    for (const seg of rel.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(seg);
    }
    return parts.join("/");
  }
  /** 從筆記連到筆記資料夾裡某個檔案的相對路徑 */
  function relFrom(notePath, target) {
    const from = notePath.split("/").slice(0, -1);
    const to = target.split("/");
    let i = 0;
    while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
    return "../".repeat(from.length - i) + to.slice(i).join("/");
  }
  /** 兩組文字行的差異: [{s, e, lines}] = 把 a[s..e) 換成 lines */
  function diffLines(a, b) {
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let q = 0;
    while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    const A = a.slice(p, a.length - q);
    const B = b.slice(p, b.length - q);
    const n = A.length;
    const m = B.length;
    if (!n && !m) return [];
    // 中間改太多: 當成一整段
    if (n * m > 4e6) return [{ s: p, e: p + n, lines: B }];
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = [];
    let cur = null;
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) {
        if (cur) out.push(cur);
        cur = null;
        i++;
        j++;
      } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
        cur = cur || { s: p + i, e: p + i, lines: [] };
        cur.lines.push(B[j++]);
      } else {
        cur = cur || { s: p + i, e: p + i, lines: [] };
        cur.e = p + ++i;
      }
    }
    if (cur) out.push(cur);
    return out;
  }
  /** 三方合併(以行為單位): 兩邊改到不同的地方就合在一起; 改到同一段回傳 null */
  function merge3(base, mine, theirs) {
    if (mine === theirs || base === theirs) return mine;
    if (base === mine) return theirs;
    const B = base.split("\n");
    const hunks = [...diffLines(B, mine.split("\n")).map((h) => ({ ...h, w: 0 })), ...diffLines(B, theirs.split("\n")).map((h) => ({ ...h, w: 1 }))];
    hunks.sort((x, y) => x.s - y.s || x.e - y.e);
    const out = [];
    let pos = 0;
    for (let k = 0; k < hunks.length;) {
      const g = [hunks[k++]];
      let s = g[0].s;
      let e = g[0].e;
      while (k < hunks.length) {
        const h = hunks[k];
        // 範圍重疊, 或在同一個位置插入: 算同一段
        if (h.s < e || (h.s === e && (h.s === h.e || s === e))) {
          g.push(h);
          e = Math.max(e, h.e);
          k++;
        } else break;
      }
      const sides = new Set(g.map((h) => h.w));
      if (sides.size > 1) {
        // 兩邊改得一模一樣才算沒衝突
        const [x, y] = [g.filter((h) => h.w === 0), g.filter((h) => h.w === 1)];
        const same = x.length === y.length && x.every((h, i) => h.s === y[i].s && h.e === y[i].e && h.lines.join("\n") === y[i].lines.join("\n"));
        if (!same) return null;
        g.splice(0, g.length, ...x);
      }
      for (const h of g) {
        out.push(...B.slice(pos, h.s), ...h.lines);
        pos = h.e;
      }
    }
    out.push(...B.slice(pos));
    return out.join("\n");
  }

  const SHARED = "共用/";
  const isShared = (p) => p.startsWith(SHARED);
  /** 檔名框顯示的名稱: 共用筆記不顯示「共用/」(前面有標籤), 改名時才不會被蓋掉 */
  const nameOf = (p) => (isShared(p) ? stemOf(p).slice(SHARED.length) : stemOf(p));

  /** 打開某個筆記(全域搜尋、AI 用): 視窗開著就直接切過去 */
  const openers = new Set();
  let pending = null;
  function openNote(path) {
    if (openers.size) openers.forEach((f) => f(path));
    else pending = path;
  }

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const root = h("div", `nt-root ${mobile ? "nt-mobile" : "nt-pc"}`);
    root.innerHTML = `
      <aside class="nt-side">
        <div class="nt-side-head">
          <button class="nt-ib nt-collapse" title="收起清單(Ctrl+\\)" aria-label="收起清單">${SIDEBAR}</button>
          <input class="nt-search" type="search" placeholder="搜尋筆記" spellcheck="false" enterkeyhint="search">
          <button class="nt-new-board" title="新白板(手繪)" aria-label="新白板">${BOARD_ICON}</button>
          <button class="nt-new" title="新筆記" aria-label="新筆記">＋</button>
        </div>
        <div class="nt-scope" role="tablist">
          <button data-scope="all">全部</button><button data-scope="shared" title="共用資料夾的筆記, 會同步到 cluster 的其他機器">共用</button>
        </div>
        <div class="nt-list"></div>
      </aside>
      <section class="nt-main">
        <header class="nt-head">
          <button class="nt-back" data-edge-back aria-label="回到清單">‹</button>
          <button class="nt-ib nt-expand" title="打開清單(Ctrl+\\)" aria-label="打開清單">${SIDEBAR}</button>
          <span class="nt-shared-tag" title="共用資料夾的筆記, 會同步到 cluster 的其他機器" hidden>共用</span>
          <input class="nt-title" spellcheck="false" aria-label="檔名">
          <span class="nt-ext"></span>
          <span class="nt-status"></span>
          <button class="nt-ib nt-img" title="插入圖片(也可以直接貼上)" aria-label="插入圖片">${IMG}</button>
          <button class="nt-ib nt-pin" title="釘選" aria-label="釘選">${PIN}</button>
          <div class="nt-mode" role="tablist">
            <button data-mode="edit">編輯</button><button data-mode="view">預覽</button>
          </div>
          <button class="nt-del" title="刪除(移到 .trash)" aria-label="刪除">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
          </button>
        </header>
        <div class="nt-conflict" hidden>
          <span>這個筆記在別的地方也改了同一段, 你的修改還沒儲存。</span>
          <button class="nt-c-load">載入別處的版本</button>
          <button class="nt-c-keep">用我的版本覆蓋</button>
        </div>
        <div class="nt-suggest" hidden></div>
        <textarea class="nt-text" spellcheck="false" placeholder="開始寫…(可以直接貼上圖片; 打 [[ 連到其他筆記)"></textarea>
        <div class="nt-view"></div>
        <div class="nt-board" hidden></div>
        <input class="nt-file" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
        <div class="nt-empty">選一個筆記, 或按 ＋ 新增</div>
      </section>
      <div class="nt-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    // ---- 清單收合(PC) ----
    const SIDE_KEY = "cng6.notes.side";
    function setCollapsed(on) {
      root.classList.toggle("nt-collapsed", on);
      try {
        if (on) localStorage.setItem(SIDE_KEY, "collapsed");
        else localStorage.removeItem(SIDE_KEY);
      } catch {}
    }
    if (!mobile) {
      try {
        if (localStorage.getItem(SIDE_KEY) === "collapsed") root.classList.add("nt-collapsed");
      } catch {}
      $(".nt-collapse").onclick = () => setCollapsed(true);
      $(".nt-expand").onclick = () => setCollapsed(false);
      root.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
          e.preventDefault();
          setCollapsed(!root.classList.contains("nt-collapsed"));
        }
      });
    }
    const listEl = $(".nt-list");
    const search = $(".nt-search");
    const titleIn = $(".nt-title");
    const text = $(".nt-text");
    const view = $(".nt-view");
    const status = $(".nt-status");
    const conflictBar = $(".nt-conflict");

    let items = [];
    /** 所有筆記(連結、[[ 選單用; 搜尋時 items 只有結果) */
    let all = [];
    let cur = null; // { path, base(修改時間), saved(上次存的內容) }
    let mode = "edit";
    try {
      mode = localStorage.getItem("cng6.notes.mode") || "edit";
    } catch {}
    /** 清單範圍: "all" 或 "shared"(只看共用的; 新筆記也建在共用) */
    let scope = "all";
    try {
      scope = localStorage.getItem("cng6.notes.scope") === "shared" ? "shared" : "all";
    } catch {}
    let saveTimer = null;
    let saving = null;
    let closed = false;

    function toast(msg, ok = true) {
      flash($(".nt-toast"), msg, ok, 2400);
    }

    // ---- 清單 ----
    async function loadList() {
      const q = search.value.trim();
      try {
        const d = await req(`/api/notes${q ? `?q=${encodeURIComponent(q)}` : ""}`);
        if (closed || q !== search.value.trim()) return;
        items = d.items;
        if (!q) all = d.items;
        root.dataset.dir = d.dir;
        renderList();
        // 開著的筆記在別處被改了, 而且這裡沒有改到一半: 直接載入新的
        const it = cur && items.find((i) => i.path === cur.path);
        if (it && it.modified !== cur.base && !dirty() && !saving) openPath(cur.path, { keepMode: true });
      } catch (e) {
        listEl.replaceChildren(h("div", "nt-list-empty", `讀取失敗: ${e.message}`));
      }
    }

    function renderList() {
      listEl.replaceChildren();
      const q = search.value.trim();
      const shown = scope === "shared" ? items.filter((it) => isShared(it.path)) : items;
      root.querySelectorAll(".nt-scope button").forEach((b) => b.classList.toggle("on", b.dataset.scope === scope));
      for (const it of shown) {
        const b = h("button", `nt-item ${cur && cur.path === it.path ? "on" : ""} ${it.pinned ? "pinned" : ""}`);
        const top = h("div", "nt-item-top");
        const t = h("span", "nt-item-title", scope === "shared" ? stemOf(it.path).slice(SHARED.length) : stemOf(it.path));
        if (isBoard(it.path)) t.insertAdjacentHTML("afterbegin", `<i class="nt-boardmark" title="白板">${BOARD_ICON}</i>`);
        if (it.pinned) t.insertAdjacentHTML("afterbegin", `<i class="nt-pinmark" title="已釘選">${PIN}</i>`);
        top.append(t, h("span", "nt-item-date", when(it.modified)));
        b.append(top, h("div", "nt-item-sub", (q ? it.snippet : it.preview) || "(空白)"));
        b.onclick = () => openPath(it.path);
        listEl.append(b);
      }
      if (!shown.length) {
        const none =
          scope === "shared" ? "還沒有共用的筆記, 按 ＋ 新增(會同步到 cluster 的其他機器)" : `${root.dataset.dir || "notebook"} 裡還沒有筆記, 按 ＋ 新增`;
        listEl.append(h("div", "nt-list-empty", q ? `找不到「${q}」` : none));
      }
    }

    let searchTimer = null;
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadList, 250);
    });

    // ---- 編輯 ----
    const dirty = () => !!cur && text.value !== cur.saved;

    function setMode(m) {
      mode = m;
      try {
        localStorage.setItem("cng6.notes.mode", m);
      } catch {}
      paintMode();
    }
    // ---- 白板 ----
    const boardEl = $(".nt-board");
    let board = null;
    function showBoard(on) {
      boardEl.hidden = !on;
      if (!on) return;
      if (!board) {
        board = NotesBoard.create(boardEl, {
          name: () => (cur ? nameOf(cur.path) : "白板"),
          notify: (msg, ok = true) => toast(msg, ok),
          // 匯入的圖片跟一般筆記一樣存到附件(共用白板 → 共用/附件/)
          upload: async (f) => {
            if (!cur) throw new Error("沒有開啟白板");
            const r = await fetch(`/api/notes/image?ext=${EXT[f.type]}&note=${encodeURIComponent(cur.path)}`, { method: "PUT", body: f });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
            return d.path;
          },
          onChange: (t) => {
            if (!cur || !isBoard(cur.path)) return;
            text.value = t;
            status.textContent = "";
            clearTimeout(saveTimer);
            if (conflictBar.hidden) saveTimer = setTimeout(save, 800);
          },
        });
      }
    }

    function paintMode() {
      const bd = !!cur && isBoard(cur.path);
      const md = cur && isMd(cur.path);
      const showView = md && mode === "view";
      root.querySelectorAll(".nt-mode button").forEach((b) => b.classList.toggle("on", b.dataset.mode === (showView ? "view" : "edit")));
      $(".nt-mode").hidden = !md;
      $(".nt-img").hidden = bd;
      text.hidden = !cur || showView || bd;
      view.hidden = !cur || !showView;
      showBoard(bd);
      if (showView) renderView();
      paintPin();
    }

    // ---- 預覽: Markdown + 圖片 + [[連結]] ----
    function renderView() {
      // 圖片與連結先換成記號(Markdown 會跳脫 HTML), 轉完再換回來; 程式碼區塊裡的不動
      const tokens = [];
      const mark = (html) => `\u0001${tokens.push(html) - 1}\u0001`;
      let fence = false;
      const src = text.value
        .split("\n")
        .map((l) => {
          if (/^\s*```/.test(l)) fence = !fence;
          if (fence || /^\s*```/.test(l)) return l;
          return l
            .replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (all_, alt, u) => {
              const p = /^[a-z]+:/i.test(u) ? null : resolve(cur.path, decodeURI(u));
              return p == null ? all_ : mark(`<img class="nt-pic" src="/notes/image?path=${encodeURIComponent(p)}" alt="${esc(alt)}" loading="lazy">`);
            })
            .replace(/\[\[([^\]\n]+)\]\](?!\()/g, (_, inner) => {
              const [target, label] = inner.split("|");
              const name = target.split("#")[0].trim();
              const found = findNote(name);
              return mark(
                `<a href="#" class="nt-wiki ${found ? "" : "missing"}" data-note="${esc(name)}" title="${found ? esc(stemOf(found.path)) : "還沒有這個筆記, 點一下新增"}">${esc((label || target).trim())}</a>`,
              );
            });
        })
        .join("\n");
      let html = typeof AiApp !== "undefined" && AiApp.markdown ? AiApp.markdown(src) : `<p>${esc(src).replace(/\n/g, "<br>")}</p>`;
      html = html.replace(/\u0001(\d+)\u0001/g, (_, i) => tokens[+i]);
      view.innerHTML = html;
      view.querySelectorAll(".nt-pic").forEach((im) => (im.onerror = () => im.classList.add("broken")));
      // 任務清單的方塊: 點了直接改筆記(第幾個方塊 = 原文第幾個 - [ ] / - [x], 程式碼區塊裡的不算)
      view.querySelectorAll("input.md-task").forEach((box, n) => {
        box.disabled = false;
        box.onchange = () => toggleTask(n, box.checked);
      });
      loadBacklinks();
    }

    function toggleTask(n, on) {
      const lines = text.value.split("\n");
      let fence = false;
      let k = 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*```/.test(lines[i])) fence = !fence;
        if (fence) continue;
        const m = lines[i].match(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](?=\s|$)/);
        if (!m) continue;
        if (k++ !== n) continue;
        lines[i] = m[1] + (on ? "[x]" : "[ ]") + lines[i].slice(m[0].length);
        text.value = lines.join("\n");
        status.textContent = "";
        clearTimeout(saveTimer);
        if (conflictBar.hidden) saveTimer = setTimeout(save, 400);
        return;
      }
    }

    /** 依名稱找筆記: 檔名(不分大小寫)或含資料夾的路徑 */
    function findNote(name) {
      const n = name.toLowerCase();
      return all.find((x) => stemOf(x.path).toLowerCase() === n) || all.find((x) => titleOf(x.path).toLowerCase() === n) || null;
    }

    view.addEventListener("click", async (e) => {
      const a = e.target.closest(".nt-wiki");
      if (!a) return;
      e.preventDefault();
      const name = a.dataset.note;
      const found = findNote(name);
      if (found) return openPath(found.path, { keepMode: true });
      try {
        // 共用筆記裡連到還沒有的筆記: 也建在共用
        const d = await send("POST", "/api/notes/new", { name: cur && isShared(cur.path) && !name.includes("/") ? SHARED + name : name });
        await loadList();
        await openPath(d.path);
        setMode("edit");
        text.focus();
      } catch (err) {
        toast(err.message, false);
      }
    });

    let backSeq = 0;
    async function loadBacklinks() {
      const my = ++backSeq;
      const c = cur;
      try {
        const d = await req(`/api/notes/backlinks?path=${encodeURIComponent(c.path)}`);
        if (my !== backSeq || cur !== c || view.hidden || !d.items.length) return;
        const box = h("div", "nt-backlinks");
        box.append(h("div", "nt-backlinks-head", `連到這裡的筆記(${d.items.length})`));
        for (const it of d.items) {
          const b = h("button", "nt-backlink");
          b.append(h("b", null, stemOf(it.path)), h("span", null, it.preview || ""));
          b.onclick = () => openPath(it.path, { keepMode: true });
          box.append(b);
        }
        view.append(box);
      } catch {}
    }

    // ---- 釘選 ----
    function paintPin() {
      const it = cur && all.find((x) => x.path === cur.path);
      const on = !!(it && it.pinned);
      const b = $(".nt-pin");
      b.classList.toggle("on", on);
      b.title = on ? "取消釘選" : "釘選(排在最上面)";
    }
    $(".nt-pin").onclick = async () => {
      if (!cur) return;
      const it = all.find((x) => x.path === cur.path);
      const on = !(it && it.pinned);
      try {
        await send("POST", "/api/notes/pin", { path: cur.path, pinned: on });
        if (it) it.pinned = on;
        paintPin();
        toast(on ? "已釘選" : "已取消釘選");
        await loadList();
        paintPin();
      } catch (e) {
        toast(e.message, false);
      }
    };

    // ---- 圖片: 貼上、拖進來、按按鈕 ----
    const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
    async function insertImages(files) {
      files = files.filter((f) => EXT[f.type]);
      if (!cur || !files.length) return false;
      if (isMd(cur.path) && mode === "view") setMode("edit");
      const c = cur;
      status.textContent = "上傳圖片…";
      const links = [];
      for (const f of files) {
        try {
          const r = await fetch(`/api/notes/image?ext=${EXT[f.type]}&note=${encodeURIComponent(c.path)}`, { method: "PUT", body: f });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
          // 中文照原樣寫(看得懂), 只把會弄壞 Markdown 的字元編碼
          links.push(`![](${relFrom(c.path, d.path).replace(/[ ()]/g, encodeURIComponent)})`);
        } catch (e) {
          toast(`圖片沒有存: ${e.message}`, false);
        }
      }
      status.textContent = "";
      if (cur !== c || !links.length) return true;
      text.focus();
      const before = text.value.slice(0, text.selectionStart);
      const pre = before && !before.endsWith("\n") ? "\n" : "";
      document.execCommand("insertText", false, `${pre}${links.join("\n")}\n`);
      return true;
    }
    text.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData ? e.clipboardData.files : [])];
      if (files.some((f) => EXT[f.type])) {
        e.preventDefault();
        insertImages(files);
      }
    });
    text.addEventListener("dragover", (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault();
    });
    text.addEventListener("drop", (e) => {
      const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
      if (files.some((f) => EXT[f.type])) {
        e.preventDefault();
        insertImages(files);
      }
    });
    const fileIn = $(".nt-file");
    $(".nt-img").onclick = () => fileIn.click();
    fileIn.onchange = () => {
      const files = [...fileIn.files];
      fileIn.value = "";
      insertImages(files);
    };

    // ---- 打 [[ 時列出筆記 ----
    const sug = $(".nt-suggest");
    let sugList = [];
    let sugIdx = 0;
    function suggestQuery() {
      const before = text.value.slice(0, text.selectionStart);
      const m = before.match(/\[\[([^\]\n|#]*)$/);
      return m ? m[1] : null;
    }
    function updateSuggest() {
      const q = suggestQuery();
      if (q == null || !cur) return hideSuggest();
      const lq = q.toLowerCase();
      sugList = all
        .filter((x) => x.path !== cur.path)
        .map((x) => stemOf(x.path))
        .filter((n) => n.toLowerCase().includes(lq) || titleOf(n).toLowerCase().includes(lq))
        .sort((a, b) => a.toLowerCase().indexOf(lq) - b.toLowerCase().indexOf(lq))
        .slice(0, 8);
      // 找不到時可以新增(連到還沒有的筆記, 預覽時點一下就建立)
      if (q.trim() && !sugList.length) sugList.push({ create: q.trim() });
      if (!sugList.length) return hideSuggest();
      sugIdx = Math.min(sugIdx, sugList.length - 1);
      sug.replaceChildren(
        ...sugList.map((n, i) => {
          const b = h("button", `nt-sug ${i === sugIdx ? "on" : ""}`, typeof n === "string" ? n : `新增「${n.create}」`);
          b.onmousedown = (e) => {
            e.preventDefault();
            sugIdx = i;
            acceptSuggest();
          };
          return b;
        }),
      );
      sug.hidden = false;
    }
    function hideSuggest() {
      sug.hidden = true;
      sugIdx = 0;
    }
    function acceptSuggest() {
      const q = suggestQuery();
      const n = sugList[sugIdx];
      if (q == null || n == null) return hideSuggest();
      // 檔名不重複時只寫檔名(不含資料夾)
      const t = typeof n === "string" ? titleOf(n) : null;
      const name = typeof n !== "string" ? n.create : all.filter((x) => titleOf(x.path) === t).length === 1 ? t : n;
      // 把打到一半的名稱換掉, 補上 ]]
      text.setSelectionRange(text.selectionStart - q.length, text.selectionStart);
      const after = text.value.slice(text.selectionEnd);
      document.execCommand("insertText", false, after.startsWith("]]") ? name : `${name}]]`);
      if (after.startsWith("]]")) text.setSelectionRange(text.selectionStart + 2, text.selectionStart + 2);
      hideSuggest();
    }
    text.addEventListener("keydown", (e) => {
      if (sug.hidden) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sugIdx = (sugIdx + (e.key === "ArrowDown" ? 1 : -1) + sugList.length) % sugList.length;
        updateSuggest();
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopImmediatePropagation();
        acceptSuggest();
      } else if (e.key === "Escape") {
        e.preventDefault();
        hideSuggest();
      }
    });
    text.addEventListener("input", updateSuggest);
    text.addEventListener("click", updateSuggest);
    text.addEventListener("blur", () => setTimeout(hideSuggest, 150));
    root.querySelectorAll(".nt-mode button").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
    // 預覽裡雙擊: 回到編輯
    view.addEventListener("dblclick", () => setMode("edit"));

    function showEditor(on) {
      root.classList.toggle("nt-open", on);
      $(".nt-empty").hidden = on;
      $(".nt-head").hidden = !on;
      if (!on) {
        text.hidden = true;
        view.hidden = true;
        conflictBar.hidden = true;
      }
    }

    async function openPath(path, { keepMode = false, focus = false } = {}) {
      if (cur && cur.path !== path) await flush();
      try {
        const d = await req(`/api/notes/file?path=${encodeURIComponent(path)}`);
        if (closed) return;
        const same = cur && cur.path === path;
        const pos = same ? [text.selectionStart, text.selectionEnd, text.scrollTop] : null;
        cur = { path: d.path, base: d.modified, saved: d.text };
        text.value = d.text;
        if (isBoard(d.path)) {
          showBoard(true);
          // 換到另一個白板: 重新顯示全部、清掉復原紀錄; 同一個(別處改了)只更新內容
          board.load(d.text, { reset: !same });
        }
        if (pos) {
          text.setSelectionRange(pos[0], pos[1]);
          text.scrollTop = pos[2];
        }
        titleIn.value = nameOf(d.path);
        $(".nt-ext").textContent = isBoard(d.path) ? "" : extOf(d.path);
        $(".nt-shared-tag").hidden = !isShared(d.path);
        status.textContent = "";
        conflictBar.hidden = true;
        showEditor(true);
        if (!keepMode && !d.text.trim()) mode = "edit";
        paintMode();
        renderList();
        if (focus) text.focus();
      } catch (e) {
        toast(e.message, false);
      }
    }

    /** 換掉編輯中的文字, 游標盡量留在原本的地方 */
    function replaceText(next) {
      const old = text.value;
      if (old === next) return;
      let p = 0;
      while (p < old.length && p < next.length && old[p] === next[p]) p++;
      const shift = (x) => (x <= p ? x : Math.max(p, x + next.length - old.length));
      const [a, b, top] = [shift(text.selectionStart), shift(text.selectionEnd), text.scrollTop];
      text.value = next;
      text.setSelectionRange(a, b);
      text.scrollTop = top;
    }

    async function save({ force = false } = {}) {
      if (saving) await saving;
      if (!cur || (!dirty() && !force)) return;
      const c = cur;
      const typed = text.value;
      let body = typed;
      status.textContent = "儲存中…";
      saving = (async () => {
        let merged = false;
        try {
          for (let tries = 0; ; tries++) {
            try {
              const d = await send("PUT", "/api/notes/file", { path: c.path, text: body, base: force ? null : c.base });
              c.base = d.modified;
              c.saved = body;
              const it = items.find((i) => i.path === c.path);
              if (it) it.modified = d.modified;
              break;
            } catch (e) {
              if (e.status !== 409 || tries >= 3) throw e;
              // 別的地方(另一個視窗、其他機器同步過來)改過: 兩邊改的地方不同就自動合併
              const disk = await req(`/api/notes/file?path=${encodeURIComponent(c.path)}`);
              const m = isBoard(c.path) ? NotesBoard.merge(c.saved, body, disk.text) : merge3(c.saved, body, disk.text);
              if (m == null) throw e;
              if (m !== body) merged = true;
              c.base = disk.modified;
              body = m;
            }
          }
          if (cur === c) {
            // 合併的時候又打了字: 把剛打的也合進來
            if (merged) {
              if (isBoard(c.path)) {
                text.value = NotesBoard.merge(typed, text.value, c.saved);
                board && board.load(text.value);
              } else replaceText(merge3(typed, text.value, c.saved) ?? text.value);
            }
            status.textContent = dirty() ? "" : "已儲存";
            conflictBar.hidden = true;
            if (merged) toast("已合併別處的修改");
          }
        } catch (e) {
          if (cur !== c) return toast(`${stemOf(c.path)}: ${e.message}`, false);
          status.textContent = "";
          if (e.status === 409) conflictBar.hidden = false;
          else toast(`沒有儲存: ${e.message}`, false);
        }
      })();
      await saving;
      saving = null;
    }
    async function flush() {
      clearTimeout(saveTimer);
      if (saving) await saving;
      if (conflictBar.hidden) await save();
    }

    text.addEventListener("input", () => {
      status.textContent = "";
      clearTimeout(saveTimer);
      if (conflictBar.hidden) saveTimer = setTimeout(save, 800);
    });
    text.addEventListener("blur", () => flush());
    // Tab 縮排(不跳出文字框)
    text.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && sug.hidden) {
        e.preventDefault();
        document.execCommand("insertText", false, "  ");
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        flush();
      }
    });

    $(".nt-c-load").onclick = () => {
      conflictBar.hidden = true;
      cur.saved = text.value; // 放棄這邊的修改
      openPath(cur.path, { keepMode: true });
    };
    $(".nt-c-keep").onclick = () => save({ force: true });

    // 改檔名(按 Enter 或離開輸入框)
    async function rename() {
      const name = titleIn.value.trim();
      if (!cur || !name || name === nameOf(cur.path)) {
        if (cur) titleIn.value = nameOf(cur.path);
        return;
      }
      await flush();
      try {
        const to = (isShared(cur.path) ? SHARED : "") + name + extOf(cur.path);
        const d = await send("POST", "/api/notes/rename", { from: cur.path, to });
        cur.path = d.path;
        titleIn.value = nameOf(d.path);
        toast("已改名(其他筆記裡的 [[連結]] 也一起更新)");
        loadList();
      } catch (e) {
        titleIn.value = nameOf(cur.path);
        toast(e.message, false);
      }
    }
    titleIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        titleIn.blur();
      }
      if (e.key === "Escape") {
        titleIn.value = nameOf(cur.path);
        titleIn.blur();
      }
    });
    titleIn.addEventListener("blur", rename);

    root.querySelectorAll(".nt-scope button").forEach(
      (b) =>
        (b.onclick = () => {
          scope = b.dataset.scope;
          try {
            localStorage.setItem("cng6.notes.scope", scope);
          } catch {}
          renderList();
        }),
    );

    $(".nt-new-board").onclick = async () => {
      try {
        const d = await send("POST", "/api/notes/new", { name: `${scope === "shared" ? SHARED : ""}新白板.board`, text: NotesBoard.EMPTY });
        search.value = "";
        await loadList();
        await openPath(d.path);
      } catch (e) {
        toast(e.message, false);
      }
    };

    $(".nt-new").onclick = async () => {
      try {
        const d = await send("POST", "/api/notes/new", { name: scope === "shared" ? `${SHARED}新筆記` : "" });
        search.value = "";
        await loadList();
        await openPath(d.path);
        setMode("edit");
        titleIn.focus();
        titleIn.select();
      } catch (e) {
        toast(e.message, false);
      }
    };

    $(".nt-del").onclick = async () => {
      if (!cur || !confirm(`刪除「${stemOf(cur.path)}」?\n會移到筆記資料夾的 .trash/, 需要時可以從那裡找回來。`)) return;
      clearTimeout(saveTimer);
      try {
        await send("POST", "/api/notes/delete", { path: cur.path });
        cur = null;
        showEditor(false);
        toast("已刪除");
        loadList();
      } catch (e) {
        toast(e.message, false);
      }
    };

    $(".nt-back").onclick = async () => {
      await flush();
      cur = null;
      showEditor(false);
      renderList();
    };

    // 別處叫我們打開某個筆記(全域搜尋、AI)
    const opener = (path) => {
      search.value = "";
      loadList().then(() => openPath(path));
    };
    openers.add(opener);

    // 別台或檔案管理員改的: 定時更新清單(打字中不更新)
    const timer = setInterval(() => {
      if (document.hidden || saving || dirty()) return;
      loadList();
    }, 15000);
    const onHide = () => document.hidden && flush();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);

    showEditor(false);
    loadList().then(() => {
      if (pending) {
        const p = pending;
        pending = null;
        openPath(p);
      }
    });
    if (!mobile) search.focus();

    return () => {
      closed = true;
      flush();
      clearInterval(timer);
      openers.delete(opener);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
      if (board) board.destroy();
    };
  }

  return { mount, openNote };
})();

if (typeof Apps !== "undefined") Apps.registerView("notes", NotesApp);
