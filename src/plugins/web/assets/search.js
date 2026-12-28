// cng6 全域搜尋(PC 與手機共用)
//
// - PC: 選單列的放大鏡或 Ctrl/⌘+K; 手機: 上方的放大鏡
// - 一次找 App、音樂、書、筆記、待辦、照片(/api/search), 郵件比較慢, 另外查(/api/search/mail)
// - 繁簡、大小寫不分, 空白分開的每個詞都要出現
// - ↑ ↓ 選, Enter 打開, Esc 關閉
"use strict";

const GlobalSearch = (() => {
  const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>`;
  const KIND = {
    app: { icon: "other", color: "gray" },
    music: { icon: "music", color: "pink", app: "music" },
    books: { icon: "book", color: "orange", app: "books" },
    notes: { icon: "note", color: "yellow", app: "notes" },
    todo: { icon: "todo", color: "orange", app: "todo" },
    photos: { icon: "photo", color: "purple", app: "photos" },
    mail: { icon: "mail", color: "red", app: "mail" },
    docs: { icon: "archive", color: "teal", app: "docs" },
    items: { icon: "box", color: "orange", app: "items" },
  };

  const mobile = () => !!window.MobileNav;

  const CORE_APPS = ["settings", "cli"];
  function openApp(name) {
    if (window.DeskNav) window.DeskNav.openApp(name);
    else if (window.MobileNav) window.MobileNav.openApp(name);
  }

  /** 打開一筆結果 */
  function activate(kind, it) {
    switch (kind) {
      case "app":
        return openApp(it.key);
      case "music": {
        // 從這首開始播整個「所有歌曲」
        const all = MusicPlayer.lib.tracks.map((t) => t.file);
        if (all.includes(it.key)) MusicPlayer.playList(all, it.key, "所有歌曲");
        else
          MusicPlayer.load().then(() =>
            MusicPlayer.playList(
              MusicPlayer.lib.tracks.map((t) => t.file),
              it.key,
              "所有歌曲",
            ),
          );
        return openApp("music");
      }
      case "books":
        BooksApp.openFile(it.key);
        return openApp("books");
      case "notes":
        NotesApp.openNote(it.key);
        return openApp("notes");
      case "photos":
        PhotosApp.openPhoto(it.key);
        return openApp("photos");
      case "items":
        ItemsApp.openItem(it.key);
        return openApp("items");
      case "docs":
        DocsApp.openDoc(it.key);
        return openApp("docs");
      case "mail":
        return openMail(it.account, it.key);
      default:
        return openApp(KIND[kind] ? KIND[kind].app : kind);
    }
  }

  let wrap = null;
  let seq = 0;

  function open(initial = "") {
    if (wrap) {
      wrap.querySelector("input").focus();
      return;
    }
    wrap = h("div", `gs-wrap ${mobile() ? "gs-mobile" : ""}`);
    wrap.innerHTML = `
      <div class="gs-box" role="dialog" aria-label="搜尋">
        <div class="gs-input">${ICON}<input type="search" placeholder="搜尋 App、音樂、書、筆記、待辦、照片、文件、物品、郵件" spellcheck="false" enterkeyhint="search" autocomplete="off"><button class="gs-close">取消</button></div>
        <div class="gs-results"><div class="gs-hint">繁簡不分; 空白分開的每個詞都要出現</div></div>
      </div>`;
    document.body.append(wrap);
    const input = wrap.querySelector("input");
    const results = wrap.querySelector(".gs-results");
    input.value = initial;
    let groups = { local: [], mail: [] };
    let sel = 0;
    let timer = null;

    const close = () => {
      clearTimeout(timer);
      wrap.remove();
      wrap = null;
    };
    wrap.querySelector(".gs-close").onclick = close;
    wrap.addEventListener("pointerdown", (e) => e.target === wrap && close());

    function rows() {
      return [...results.querySelectorAll(".gs-row")];
    }
    function paintSel() {
      rows().forEach((r, i) => r.classList.toggle("on", i === sel));
      const r = rows()[sel];
      if (r) r.scrollIntoView({ block: "nearest" });
    }

    function render(q, mailPending) {
      results.replaceChildren();
      const all = [...groups.local, ...groups.mail];
      for (const g of all) {
        const sec = h("section", "gs-group");
        const head = h("div", "gs-group-head");
        head.append(h("span", null, g.label));
        if (g.total > g.items.length) {
          const more = h("button", "gs-more", `全部 ${g.total} 筆 ›`);
          more.onclick = () => {
            close();
            openApp(KIND[g.kind] ? KIND[g.kind].app : g.kind);
          };
          head.append(more);
        }
        sec.append(head);
        for (const it of g.items) {
          const r = h("button", "gs-row");
          const k = KIND[g.kind] || KIND.app;
          r.append(Apps.icon(it.icon || k.icon, it.color || k.color, "gs-icon"));
          const txt = h("div", "gs-text");
          txt.append(h("div", "gs-title", it.title || "(沒有標題)"));
          if (it.sub) txt.append(h("div", "gs-sub", it.sub));
          r.append(txt);
          if (g.kind === "error") r.disabled = true;
          r.onclick = () => {
            close();
            activate(g.kind, it);
          };
          r.onpointermove = () => {
            const i = rows().indexOf(r);
            if (i !== sel) {
              sel = i;
              paintSel();
            }
          };
          sec.append(r);
        }
        results.append(sec);
      }
      if (mailPending) results.append(h("div", "gs-hint", "郵件搜尋中…"));
      if (!all.length && !mailPending) results.append(h("div", "gs-hint", q ? `找不到「${q}」` : "繁簡不分; 空白分開的每個詞都要出現"));
      sel = Math.min(sel, Math.max(0, rows().length - 1));
      paintSel();
    }

    function appGroup(q) {
      const match = ZhFold.matcher(q);
      if (!match) return [];
      const items = Apps.list
        // 設定、CLI 是內建的頁面(沒有 view / card), 也要找得到
        .filter((a) => a.title && (a.view || a.card || CORE_APPS.includes(a.name)) && match(a.title, a.name))
        .map((a) => ({ title: a.title, sub: "App", key: a.name, icon: a.icon, color: a.color }));
      return items.length ? [{ kind: "app", label: "App", total: items.length, items }] : [];
    }

    async function run() {
      const q = input.value.trim();
      const my = ++seq;
      sel = 0;
      groups = { local: appGroup(q), mail: [] };
      if (!q) return render(q, false);
      render(q, true);
      const get = async (url) => {
        try {
          const r = await fetch(url, { cache: "no-store" });
          return r.ok ? (await r.json()).groups : [];
        } catch {
          return [];
        }
      };
      const enc = encodeURIComponent(q);
      let mailDone = false;
      const local = get(`/api/search?q=${enc}`).then((g) => {
        if (my !== seq || !wrap) return;
        groups.local = [...appGroup(q), ...g];
        render(q, !mailDone);
      });
      // 郵件: 停止打字一陣子才查(Gmail 比較慢)
      await new Promise((r) => setTimeout(r, 400));
      if (my !== seq || !wrap) return;
      const g = await get(`/api/search/mail?q=${enc}`);
      mailDone = true;
      await local;
      if (my !== seq || !wrap) return;
      groups.mail = g;
      render(q, false);
    }

    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(run, 200);
    });
    input.addEventListener("keydown", (e) => {
      const n = rows().length;
      if (e.key === "ArrowDown" && n) {
        sel = (sel + 1) % n;
        paintSel();
      } else if (e.key === "ArrowUp" && n) {
        sel = (sel - 1 + n) % n;
        paintSel();
      } else if (e.key === "Enter") {
        const r = rows()[sel];
        if (r && !r.disabled) r.click();
      } else if (e.key === "Escape") close();
      else return;
      e.preventDefault();
    });
    input.focus();
    if (initial) run();
  }

  // ---- 入口 ----
  document.addEventListener("keydown", (e) => {
    // 終端機裡的 Ctrl+K 是 shell 的刪到行尾, 不攔
    if (e.target.closest && e.target.closest(".xterm")) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      open();
    }
  });
  function button(cls) {
    const b = h("button", cls);
    b.innerHTML = ICON;
    b.title = "搜尋 (Ctrl+K)";
    b.setAttribute("aria-label", "搜尋");
    b.onclick = () => open();
    return b;
  }
  const menubar = document.querySelector("#menubar .theme-wrap");
  if (menubar) menubar.before(button("gs-menubtn"));
  const head = document.querySelector(".m-head .m-live");
  if (head) {
    const right = h("div", "gs-mright");
    head.before(right);
    right.append(button("gs-headbtn"), head);
  }

  return { open };
})();
