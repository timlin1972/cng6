// cng6 筆記(PC 視窗與手機共用): notebook 資料夾裡的 .md / .txt
//
// - 左邊是清單(最近修改的在前)與搜尋(檔名和內容, 繁簡不分), 右邊編輯
// - 打字後自動儲存; 別的地方(其他裝置、檔案管理員)改過時不覆蓋, 讓使用者選要用哪個版本
// - .md 可以切換成預覽(Markdown)
// - 手機: 清單和編輯分成兩頁, 從左邊滑回清單
"use strict";

const NotesApp = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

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
  const extOf = (p) => (p.match(/\.[^./]+$/) || [""])[0];
  const stemOf = (p) => p.slice(0, p.length - extOf(p).length);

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
          <input class="nt-search" type="search" placeholder="搜尋筆記" spellcheck="false" enterkeyhint="search">
          <button class="nt-new" title="新筆記" aria-label="新筆記">＋</button>
        </div>
        <div class="nt-list"></div>
      </aside>
      <section class="nt-main">
        <header class="nt-head">
          <button class="nt-back" data-edge-back aria-label="回到清單">‹</button>
          <input class="nt-title" spellcheck="false" aria-label="檔名">
          <span class="nt-ext"></span>
          <span class="nt-status"></span>
          <div class="nt-mode" role="tablist">
            <button data-mode="edit">編輯</button><button data-mode="view">預覽</button>
          </div>
          <button class="nt-del" title="刪除(移到 .trash)" aria-label="刪除">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
          </button>
        </header>
        <div class="nt-conflict" hidden>
          <span>這個筆記在別的地方被修改過, 你的修改還沒儲存。</span>
          <button class="nt-c-load">載入別處的版本</button>
          <button class="nt-c-keep">用我的版本覆蓋</button>
        </div>
        <textarea class="nt-text" spellcheck="false" placeholder="開始寫…"></textarea>
        <div class="nt-view"></div>
        <div class="nt-empty">選一個筆記, 或按 ＋ 新增</div>
      </section>
      <div class="nt-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const listEl = $(".nt-list");
    const search = $(".nt-search");
    const titleIn = $(".nt-title");
    const text = $(".nt-text");
    const view = $(".nt-view");
    const status = $(".nt-status");
    const conflictBar = $(".nt-conflict");

    let items = [];
    let cur = null; // { path, base(修改時間), saved(上次存的內容) }
    let mode = "edit";
    try {
      mode = localStorage.getItem("cng6.notes.mode") || "edit";
    } catch {}
    let saveTimer = null;
    let saving = null;
    let closed = false;

    let toastTimer = null;
    function toast(msg, ok = true) {
      const t = $(".nt-toast");
      t.textContent = msg;
      t.dataset.ok = ok;
      t.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove("show"), 2400);
    }

    // ---- 清單 ----
    async function loadList() {
      const q = search.value.trim();
      try {
        const d = await req(`/api/notes${q ? `?q=${encodeURIComponent(q)}` : ""}`);
        if (closed || q !== search.value.trim()) return;
        items = d.items;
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
      for (const it of items) {
        const b = h("button", `nt-item ${cur && cur.path === it.path ? "on" : ""}`);
        const top = h("div", "nt-item-top");
        top.append(h("span", "nt-item-title", stemOf(it.path)), h("span", "nt-item-date", when(it.modified)));
        b.append(top, h("div", "nt-item-sub", (q ? it.snippet : it.preview) || "(空白)"));
        b.onclick = () => openPath(it.path);
        listEl.append(b);
      }
      if (!items.length) {
        listEl.append(h("div", "nt-list-empty", q ? `找不到「${q}」` : `${root.dataset.dir || "notebook"} 裡還沒有筆記, 按 ＋ 新增`));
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
    function paintMode() {
      const md = cur && isMd(cur.path);
      const showView = md && mode === "view";
      root.querySelectorAll(".nt-mode button").forEach((b) => b.classList.toggle("on", b.dataset.mode === (showView ? "view" : "edit")));
      $(".nt-mode").hidden = !md;
      text.hidden = !cur || showView;
      view.hidden = !cur || !showView;
      if (showView) {
        view.innerHTML = typeof AiApp !== "undefined" && AiApp.markdown ? AiApp.markdown(text.value) : "";
        if (!view.innerHTML) view.textContent = text.value;
      }
    }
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
        if (pos) {
          text.setSelectionRange(pos[0], pos[1]);
          text.scrollTop = pos[2];
        }
        titleIn.value = stemOf(d.path);
        $(".nt-ext").textContent = extOf(d.path);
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

    async function save({ force = false } = {}) {
      if (!cur || (!dirty() && !force)) return;
      const c = cur;
      const body = text.value;
      status.textContent = "儲存中…";
      saving = (async () => {
        try {
          const d = await send("PUT", "/api/notes/file", { path: c.path, text: body, base: force ? null : c.base });
          c.base = d.modified;
          c.saved = body;
          if (cur === c) {
            status.textContent = dirty() ? "" : "已儲存";
            conflictBar.hidden = true;
          }
          const it = items.find((i) => i.path === c.path);
          if (it) it.modified = d.modified;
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
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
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
      if (!cur || !name || name === stemOf(cur.path)) {
        if (cur) titleIn.value = stemOf(cur.path);
        return;
      }
      await flush();
      try {
        const d = await send("POST", "/api/notes/rename", { from: cur.path, to: name + extOf(cur.path) });
        cur.path = d.path;
        titleIn.value = stemOf(d.path);
        toast("已改名");
        loadList();
      } catch (e) {
        titleIn.value = stemOf(cur.path);
        toast(e.message, false);
      }
    }
    titleIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        titleIn.blur();
      }
      if (e.key === "Escape") {
        titleIn.value = stemOf(cur.path);
        titleIn.blur();
      }
    });
    titleIn.addEventListener("blur", rename);

    $(".nt-new").onclick = async () => {
      try {
        const d = await send("POST", "/api/notes/new", { name: "" });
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
    };
  }

  return { mount, openNote };
})();

if (typeof Apps !== "undefined") Apps.registerView("notes", NotesApp);
