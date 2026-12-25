// cng6 文件歸檔: 帳單、合約、收據… (PC 視窗與手機共用)
//
// - 加入: 「加入文件」選檔(可以多選)、拖放到視窗上(PC); 文件掃描、郵件附件也能直接存進來(DocsApp.save)
// - 伺服器在背景讀文字(PDF 文字層 / Tesseract OCR), 讀完可以全文搜尋(繁簡、大小寫不分)
// - 左邊(手機是上面的標籤列)依類別、標籤、狀態篩選; 點文件看頁面、改標題日期來源類別標籤(改完自動存)
// - 「從郵件匯入」(信封按鈕): 用 Gmail 搜尋條件把郵件附件存進來(在背景, 不會重複; AI app 也能叫它做)
// - 「AI 整理全部」: 還沒整理過的文件在伺服器背景一份一份送(整個資料夾放進來時用), 顯示進度, 可以停止
// - 「AI 整理」: 送給 AI 取標題、日期、來源、類別、標籤、摘要(設定 docs.ai_auto = true 時新文件會自動送)
"use strict";

const DocsApp = (() => {
  const svg = (p, w = 2) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const ICON = {
    all: svg(`<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>`),
    recent: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
    todo: svg(`<path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4z"/><path d="M19 15l.8 1.9L22 18l-2.2.9L19 21l-.8-2.1L16 18l2.2-1.1z"/>`),
    warn: svg(`<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>`),
    folder: svg(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`),
    tag: svg(`<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="7.5" cy="7.5" r="1.3" fill="currentColor"/>`),
    plus: svg(`<path d="M12 5v14M5 12h14"/>`, 2.2),
    back: svg(`<path d="M15 5l-7 7 7 7"/>`, 2.4),
    ai: svg(`<path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4z"/><path d="M19 15l.8 1.9L22 18l-2.2.9L19 21l-.8-2.1L16 18l2.2-1.1z"/>`),
    download: svg(`<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>`),
    open: svg(`<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>`),
    redo: svg(`<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>`),
    trash: svg(`<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>`),
    x: svg(`<path d="M6 6l12 12M18 6L6 18"/>`, 2.4),
    file: svg(`<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M8 13h8M8 17h5"/>`),
    search: svg(`<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>`, 2.2),
    mail: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>`),
  };
  const ACCEPT = ".pdf,.jpg,.jpeg,.png,.webp,.gif,.tif,.tiff,.bmp,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.txt,.md,.csv";
  const enc = encodeURIComponent;
  const pageUrl = (d, n, w) => `/docs/page/${enc(d.id)}/${n}?w=${w}`;
  const fileUrl = (d, dl) => `/docs/file/${enc(d.id)}${dl ? "?dl=1" : ""}`;
  const hasPages = (d) => d.kind !== "text";

  function size(b) {
    if (b >= 1 << 20) return `${(b / (1 << 20)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(b / 1024))} KB`;
  }
  async function api(path, opts = {}) {
    const r = await fetch(path, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
    return j;
  }

  /** 存一個檔案進文件歸檔(文件掃描、郵件附件也用); 回傳新的文件 */
  async function save(blob, name, source = "", origin = "") {
    const q = new URLSearchParams({ name, source, origin });
    return api(`/api/docs/upload?${q}`, { method: "PUT", body: blob });
  }

  /** 打開某份文件(全域搜尋用): 視窗開著就直接開, 還沒開就等 mount */
  const openers = new Set();
  let pendingId = null;
  function openDoc(id) {
    if (openers.size) openers.forEach((f) => f(id));
    else pendingId = id;
  }

  // ======================================================================
  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    el.classList.add("dc-root", mobile ? "dc-mobile" : "dc-pc");
    el.innerHTML = `
      <aside class="dc-side">
        <label class="dc-search">${ICON.search}<input type="search" placeholder="搜尋文件(全文)" spellcheck="false" enterkeyhint="search"></label>
        <nav class="dc-nav"></nav>
      </aside>
      <section class="dc-main">
        <header class="dc-head">
          <div class="dc-title"></div>
          <button class="dc-btn dc-icon dc-mailbtn" type="button" title="從郵件匯入附件" hidden>${ICON.mail}</button>
          <button class="dc-btn dc-aiall" type="button" hidden>${ICON.ai}<span></span></button>
          <button class="dc-btn dc-add" type="button">${ICON.plus}<span>加入文件</span></button>
          <input class="dc-file" type="file" multiple accept="${ACCEPT}" hidden>
        </header>
        <div class="dc-batch" hidden>
          <div class="dc-batch-t"></div>
          <button class="dc-btn dc-batch-stop" type="button">停止</button>
          <div class="dc-batch-bar"><i></i></div>
        </div>
        <div class="dc-batch dc-mail" hidden>
          <div class="dc-batch-t"></div>
          <button class="dc-btn dc-batch-stop" type="button">停止</button>
          <div class="dc-batch-bar"><i></i></div>
        </div>
        <div class="dc-chips"></div>
        <div class="dc-notice" hidden></div>
        <div class="dc-list"></div>
      </section>
      <div class="dc-dropzone"><div>放開就加入文件歸檔</div></div>
      <div class="dc-toast"></div>`;
    const $ = (s) => el.querySelector(s);
    const nav = $(".dc-nav");
    const chips = $(".dc-chips");
    const list = $(".dc-list");
    const titleEl = $(".dc-title");
    const notice = $(".dc-notice");
    const search = $(".dc-search input");
    const fileInput = $(".dc-file");
    const toastEl = $(".dc-toast");
    const toast = (text, ok = true, ms) => flash(toastEl, text, ok, ms);
    // 手機: 搜尋放在主畫面最上面
    if (mobile) $(".dc-main").prepend($(".dc-search"));

    let data = { docs: [], categories: [], tags: [], busy: [], version: 0, ocr: true, ai: false, ai_auto: false };
    let filter = { kind: "all", value: "" };
    let query = "";
    let closed = false;
    let detail = null;

    // ---- 篩選 ----
    const FIXED = [
      { kind: "all", label: "全部", icon: ICON.all },
      { kind: "recent", label: "最近加入", icon: ICON.recent },
      { kind: "todo", label: "還沒整理", icon: ICON.todo },
      { kind: "warn", label: "需要注意", icon: ICON.warn },
    ];
    const WEEK = 7 * 86400;
    function pass(d) {
      switch (filter.kind) {
        case "recent":
          return Date.now() / 1000 - d.added < WEEK;
        case "todo":
          return !d.ai_at && !d.category;
        case "warn":
          return d.state === "need_ocr" || d.state === "error";
        case "cat":
          return d.category === filter.value;
        case "tag":
          return d.tags.includes(filter.value);
        default:
          return true;
      }
    }
    const count = (kind, value) => {
      const prev = filter;
      filter = { kind, value };
      const n = data.docs.filter(pass).length;
      filter = prev;
      return n;
    };
    const same = (a, b) => a.kind === b.kind && a.value === b.value;
    function choose(f) {
      filter = f;
      renderNav();
      renderList();
      list.scrollTop = 0;
    }

    function renderNav() {
      const items = [
        ...FIXED.map((f) => ({ ...f, value: "" })).filter((f) => f.kind === "all" || count(f.kind, "") > 0 || same(f, filter)),
        ...data.categories.map(([c]) => ({ kind: "cat", value: c, label: c, icon: ICON.folder })),
        ...data.tags.map(([t]) => ({ kind: "tag", value: t, label: `#${t}`, icon: ICON.tag })),
      ];
      if (mobile) {
        chips.replaceChildren(
          ...items.map((f) => {
            const b = h("button", `dc-chip${same(f, filter) ? " on" : ""}`, f.label);
            b.onclick = () => choose(f);
            return b;
          }),
        );
        chips.querySelector(".on")?.scrollIntoView({ inline: "nearest", block: "nearest" });
        return;
      }
      const out = [];
      let section = "";
      for (const f of items) {
        const sec = f.kind === "cat" ? "類別" : f.kind === "tag" ? "標籤" : "";
        if (sec && sec !== section) out.push(h("div", "dc-nav-h", sec));
        section = sec;
        const b = h("button", `dc-nav-i${same(f, filter) ? " on" : ""}`);
        b.innerHTML = f.icon;
        b.append(h("span", "dc-nav-l", f.kind === "tag" ? f.value : f.label), h("span", "dc-nav-n", String(count(f.kind, f.value))));
        b.onclick = () => choose(f);
        out.push(b);
      }
      nav.replaceChildren(...out);
    }

    function filterLabel() {
      if (filter.kind === "cat") return filter.value;
      if (filter.kind === "tag") return `#${filter.value}`;
      return FIXED.find((f) => f.kind === filter.kind).label;
    }

    // ---- 清單 ----
    function stateBadge(d) {
      if (data.busy.includes(d.id)) return h("span", "dc-badge busy", d.state === "pending" ? "讀取中…" : "AI 整理中…");
      if (d.state === "pending") return h("span", "dc-badge busy", "等待讀取");
      if (d.state === "need_ocr") return h("span", "dc-badge warn", "需要 OCR");
      if (d.state === "error") return h("span", "dc-badge warn", "錯誤");
      return null;
    }

    function thumb(d, w = 160) {
      const box = h("div", "dc-thumb");
      if (hasPages(d) && d.state !== "error") {
        const img = h("img");
        img.loading = "lazy";
        img.alt = "";
        img.src = pageUrl(d, 1, w);
        img.onerror = () => {
          img.remove();
          box.innerHTML = ICON.file;
        };
        box.append(img);
      } else box.innerHTML = ICON.file;
      return box;
    }

    // ---- AI 整理全部 ----
    const aiAll = $(".dc-aiall");
    const batchEl = $(".dc-batch:not(.dc-mail)");
    const mailEl = $(".dc-mail");
    const mailBtn = $(".dc-mailbtn");
    function renderMail() {
      const m = data.mail_import || {};
      mailBtn.hidden = !!m.running;
      mailEl.hidden = !m.running;
      if (!m.running) return;
      const t = mailEl.querySelector(".dc-batch-t");
      t.textContent = m.searching
        ? "從郵件匯入附件: 搜尋信件中…"
        : `${m.stopping ? "停止中… " : "從郵件匯入附件 "}${m.done}/${m.total} 封 · 存了 ${m.saved} 份${m.dup ? ` · 已有 ${m.dup}` : ""}${m.failed ? ` · 失敗 ${m.failed}` : ""}`;
      t.title = m.error || m.query;
      mailEl.querySelector(".dc-batch-stop").disabled = m.stopping;
      mailEl.querySelector("i").style.width = `${m.total ? (100 * m.done) / m.total : 0}%`;
    }
    mailBtn.onclick = async () => {
      const q = prompt("從郵件匯入附件(PDF、Office、圖片; 略過簽名檔等小圖片, 已經存過的不會重複)\n\nGmail 搜尋條件:", "has:attachment newer_than:1y");
      if (!q || !q.trim()) return;
      try {
        await api("/api/docs/mail-import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: q.includes("has:attachment") ? q : `has:attachment ${q}` }) });
        toast("開始從郵件匯入附件");
      } catch (ex) {
        toast(ex.message, false, 5000);
      }
      poll();
    };
    mailEl.querySelector(".dc-batch-stop").onclick = async () => {
      try {
        await api("/api/docs/mail-import/stop", { method: "POST" });
      } catch (ex) {
        toast(ex.message, false);
      }
      poll();
    };
    function renderBatch() {
      const b = data.batch || {};
      const n = data.unorganized || 0;
      aiAll.hidden = !data.ai || b.running || n === 0;
      aiAll.querySelector("span").textContent = mobile ? `整理全部 ${n}` : `AI 整理全部(${n})`;
      aiAll.title = `把還沒整理過的 ${n} 份文件依序送給 AI 整理(在背景, 可以關掉視窗)`;
      const t = batchEl.querySelector(".dc-batch-t");
      const btn = batchEl.querySelector(".dc-batch-stop");
      // 結束了: 留著這次的結果(失敗幾份、為什麼), 按「知道了」才收起來
      const result = !b.running && b.ended && localStorage.getItem("dc-batch-seen") !== String(b.ended);
      batchEl.hidden = !b.running && !result;
      batchEl.classList.toggle("done", !!result);
      if (result) {
        t.textContent = `AI 整理全部結束: 整理好 ${b.done} 份` + (b.failed ? `, 失敗 ${b.failed} 份` : "") + (b.error ? ` · ${b.error}` : "");
        t.title = b.error || "";
        btn.textContent = "知道了";
        btn.disabled = false;
        batchEl.querySelector("i").style.width = "100%";
        return;
      }
      if (!b.running) return;
      btn.textContent = "停止";
      const did = b.done + b.failed;
      if (b.stopping) t.textContent = `停止中… (${did}/${b.total})`;
      else if (b.retry_at) {
        const sec = Math.max(0, b.retry_at - Math.floor(Date.now() / 1000));
        t.textContent = `AI 暫時不能用, ${sec} 秒後再試 (${did}/${b.total}) · ${b.error}`;
      } else t.textContent = `AI 整理中 ${did}/${b.total}${b.current ? `: ${b.current}` : ""}`;
      if (b.failed && !b.retry_at) t.textContent += ` · 失敗 ${b.failed}`;
      t.title = b.error || "";
      btn.disabled = b.stopping;
      batchEl.querySelector("i").style.width = `${b.total ? (100 * did) / b.total : 0}%`;
    }
    aiAll.onclick = async () => {
      if (!confirm(`把還沒整理過的 ${data.unorganized} 份文件送給 AI 整理?\n會改掉這些文件的標題、日期、來源、類別、標籤和摘要。\n在背景一份一份做, 可以關掉視窗。`)) return;
      aiAll.disabled = true;
      try {
        await api("/api/docs/ai-all", { method: "POST" });
        toast("開始 AI 整理全部");
      } catch (ex) {
        toast(ex.message, false, 5000);
      }
      aiAll.disabled = false;
      poll();
    };
    batchEl.querySelector(".dc-batch-stop").onclick = async () => {
      if (batchEl.classList.contains("done")) {
        localStorage.setItem("dc-batch-seen", String(data.batch.ended));
        renderBatch();
        return;
      }
      try {
        await api("/api/docs/ai-all/stop", { method: "POST" });
      } catch (ex) {
        toast(ex.message, false);
      }
      poll();
    };

    function renderList() {
      const docs = data.docs.filter(pass);
      titleEl.replaceChildren(h("span", "", query ? `搜尋「${query}」` : filterLabel()), h("span", "dc-count", `${docs.length} 份`));
      const warnOcr = !data.ocr && data.docs.some((d) => d.state === "need_ocr");
      notice.hidden = !warnOcr;
      if (warnOcr) notice.textContent = `有掃描檔還沒辦法讀文字。${data.ocr_hint}, 裝好後在文件上按「重新讀取」。也可以按「AI 整理」讓 AI 看圖片讀。`;
      if (!docs.length) {
        const empty = h("div", "dc-empty");
        empty.innerHTML = ICON.all;
        empty.append(
          h(
            "div",
            "",
            query ? "找不到符合的文件" : data.docs.length ? "這裡沒有文件" : mobile ? "按「加入文件」選檔案, 或從文件掃描存進來" : "按「加入文件」或把檔案拖進來",
          ),
        );
        list.replaceChildren(empty);
        return;
      }
      const keep = list.scrollTop;
      list.replaceChildren(
        ...docs.map((d) => {
          const row = h("button", "dc-row");
          row.dataset.id = d.id;
          const info = h("div", "dc-info");
          const t = h("div", "dc-row-t", d.title);
          const badge = stateBadge(d);
          if (badge) t.append(badge);
          const sub = h("div", "dc-row-s", [d.date, d.correspondent, d.category].filter(Boolean).join(" · "));
          info.append(t, sub);
          if (d.snippet) info.append(h("div", "dc-row-snip", d.snippet));
          else if (d.summary) info.append(h("div", "dc-row-snip", d.summary));
          if (d.tags.length) {
            const tg = h("div", "dc-tags");
            for (const x of d.tags) tg.append(h("span", "dc-tag", x));
            info.append(tg);
          }
          row.append(thumb(d), info);
          row.onclick = () => openDetail(d.id);
          return row;
        }),
      );
      list.scrollTop = keep;
    }

    // ---- 讀資料 ----
    let lastKey = "";
    async function load() {
      const j = await api(`/api/docs?q=${enc(query)}`);
      data = j;
      const key = JSON.stringify([j.version, j.busy, query]);
      if (key !== lastKey) {
        lastKey = key;
        // 篩選的類別或標籤沒有了: 回到全部
        if (filter.kind === "cat" && !j.categories.some(([c]) => c === filter.value)) filter = { kind: "all", value: "" };
        if (filter.kind === "tag" && !j.tags.some(([t]) => t === filter.value)) filter = { kind: "all", value: "" };
        renderNav();
        renderList();
        renderBatch();
        renderMail();
        if (detail) detail.refresh();
      }
    }
    let timer = null;
    async function poll() {
      try {
        await load();
      } catch {
        /* 下次再試 */
      }
      clearTimeout(timer);
      const working = data.busy.length || data.batch?.running || data.mail_import?.running || data.docs.some((d) => d.state === "pending");
      if (!closed) timer = setTimeout(poll, document.hidden ? 30000 : working ? 2000 : 12000);
    }
    let searchTimer = null;
    search.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = search.value.trim();
        poll();
      }, 250);
    };

    // ---- 加入 ----
    async function addFiles(files) {
      files = [...files];
      if (!files.length) return;
      let ok = 0;
      for (const [i, f] of files.entries()) {
        toast(files.length > 1 ? `上傳中 ${i + 1}/${files.length}: ${f.name}` : `上傳中: ${f.name}`, true, 60000);
        try {
          await save(f, f.name, mobile ? "手機上傳" : "上傳");
          ok++;
        } catch (ex) {
          toast(`${f.name}: ${ex.message}`, false, 5000);
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (ok) toast(`已加入 ${ok} 份文件, 正在讀取文字`);
      filter = { kind: "all", value: "" };
      poll();
    }
    $(".dc-add").onclick = () => fileInput.click();
    fileInput.onchange = () => {
      addFiles(fileInput.files);
      fileInput.value = "";
    };
    // PC: 拖放
    let dragDepth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    el.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      el.classList.add("dragging");
    });
    el.addEventListener("dragover", (e) => {
      if (hasFiles(e)) e.preventDefault();
    });
    el.addEventListener("dragleave", () => {
      if (--dragDepth <= 0) {
        dragDepth = 0;
        el.classList.remove("dragging");
      }
    });
    el.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      el.classList.remove("dragging");
      addFiles(e.dataTransfer.files);
    });

    // ---- 文件內容 ----
    function openDetail(id) {
      closeDetail();
      const pane = h("div", "dc-detail");
      el.append(pane);
      el.classList.add("detail-open");
      let doc = null;
      let pagesShown = 0;
      let textShown = "";
      const bar = h("div", "dc-dbar");
      const back = h("button", "dc-btn dc-back");
      back.innerHTML = `${ICON.back}<span>${mobile ? "返回" : "關閉"}</span>`;
      back.dataset.edgeBack = "";
      back.dataset.edgeEl = ".dc-detail";
      back.onclick = closeDetail;
      const aiBtn = h("button", "dc-btn dc-ai");
      aiBtn.innerHTML = `${ICON.ai}<span>AI 整理</span>`;
      const dl = h("a", "dc-btn dc-icon");
      dl.innerHTML = ICON.download;
      dl.title = "下載";
      const open = h("a", "dc-btn dc-icon");
      open.innerHTML = ICON.open;
      open.title = "開啟原檔";
      open.target = "_blank";
      open.rel = "noopener";
      const redo = h("button", "dc-btn dc-icon");
      redo.innerHTML = ICON.redo;
      redo.title = "重新讀取文字";
      const del = h("button", "dc-btn dc-icon dc-danger");
      del.innerHTML = ICON.trash;
      del.title = "刪除";
      bar.append(back, h("div", "dc-grow"), aiBtn, open, dl, redo, del);

      const body = h("div", "dc-dbody");
      const pages = h("div", "dc-pages");
      const side = h("div", "dc-form");
      body.append(pages, side);
      pane.append(bar, body);

      const field = (label, input) => {
        const f = h("label", "dc-field");
        f.append(h("span", "dc-flabel", label), input);
        return f;
      };
      const inp = (type = "text", ph = "") => {
        const i = h("input", "dc-input");
        i.type = type;
        i.placeholder = ph;
        i.spellcheck = false;
        return i;
      };
      const title = inp("text", "標題");
      title.classList.add("dc-big");
      const date = inp("date");
      const corr = inp("text", "開立或寄來的公司、機關、人");
      const cat = inp("text", "例如 帳單、合約、收據");
      const listId = `dc-cats-${Math.random().toString(36).slice(2, 8)}`;
      cat.setAttribute("list", listId);
      const catList = h("datalist");
      catList.id = listId;
      const tagBox = h("div", "dc-tagedit");
      const tagIn = inp("text", "加標籤…");
      tagIn.classList.add("dc-tagin");
      tagIn.enterKeyHint = "done";
      const summary = h("textarea", "dc-input dc-area");
      summary.placeholder = "摘要(AI 整理會寫)";
      summary.rows = 3;
      const note = h("textarea", "dc-input dc-area");
      note.placeholder = "備註";
      note.rows = 2;
      const meta = h("div", "dc-meta");
      const aiNote = h("div", "dc-ainote");
      const textBox = h("details", "dc-text");
      const textSum = h("summary");
      const pre = h("pre");
      textBox.append(textSum, pre);
      side.append(
        title,
        aiNote,
        field("日期", date),
        field("來源", corr),
        field("類別", cat),
        catList,
        field("標籤", tagBox),
        field("摘要", summary),
        field("備註", note),
        meta,
        textBox,
      );

      let tags = [];
      function renderTags() {
        tagBox.replaceChildren(
          ...tags.map((t, i) => {
            const c = h("span", "dc-tag dc-tag-x", t);
            const x = h("button", "dc-tag-del");
            x.innerHTML = ICON.x;
            x.title = "移除";
            x.onclick = (e) => {
              e.preventDefault();
              tags.splice(i, 1);
              renderTags();
              patch({ tags });
            };
            c.append(x);
            return c;
          }),
          tagIn,
        );
      }
      const addTag = () => {
        const v = tagIn.value.replace(/^#/, "").trim();
        tagIn.value = "";
        if (v && !tags.includes(v)) {
          tags.push(v);
          renderTags();
          patch({ tags });
          tagIn.focus();
        }
      };
      tagIn.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === "," || e.key === "，") {
          e.preventDefault();
          if (!e.isComposing) addTag();
        } else if (e.key === "Backspace" && !tagIn.value && tags.length) {
          tags.pop();
          renderTags();
          patch({ tags });
        }
      };
      tagIn.onblur = addTag;

      async function patch(fields) {
        try {
          doc = await api(`/api/docs/${enc(id)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(fields),
          });
          toast("已儲存", true, 1200);
          poll();
        } catch (ex) {
          toast(ex.message, false);
          fill(true);
        }
      }
      const bind = (input, key, map = (v) => v) => {
        input.onchange = () => {
          if (input.value === (doc[key] || "")) return;
          patch({ [key]: map(input.value) });
        };
      };
      bind(title, "title");
      bind(date, "date");
      bind(corr, "correspondent");
      bind(cat, "category");
      bind(summary, "summary");
      bind(note, "note");

      function renderPages() {
        const n = doc.kind === "image" ? 1 : doc.pages;
        if (!hasPages(doc)) {
          if (textShown !== doc.text) {
            textShown = doc.text;
            pages.replaceChildren(h("pre", "dc-plain", doc.text || "(空的)"));
          }
          return;
        }
        if (n === pagesShown) return;
        pagesShown = n;
        const w = Math.min(1600, Math.round((mobile ? 900 : 1000) * Math.min(2, devicePixelRatio || 1)));
        const imgs = [];
        for (let i = 1; i <= Math.max(1, n); i++) {
          const a = h("a", "dc-page");
          a.href = fileUrl(doc);
          a.target = "_blank";
          a.rel = "noopener";
          const img = h("img");
          img.loading = "lazy";
          img.alt = `第 ${i} 頁`;
          img.src = pageUrl(doc, i, w);
          a.append(img);
          if (n > 1) a.append(h("span", "dc-pno", `${i} / ${n}`));
          imgs.push(a);
        }
        pages.replaceChildren(...imgs);
      }

      /** 把資料放進表單; 正在編輯的欄位不動(除非 force) */
      function fill(force = false) {
        const set = (input, v) => {
          if (force || document.activeElement !== input) input.value = v || "";
        };
        set(title, doc.title);
        set(date, doc.date);
        set(corr, doc.correspondent);
        set(cat, doc.category);
        set(summary, doc.summary);
        set(note, doc.note);
        if (force || document.activeElement !== tagIn) {
          tags = [...doc.tags];
          renderTags();
        }
        catList.replaceChildren(...data.categories.map(([c]) => Object.assign(h("option"), { value: c })));
        dl.href = fileUrl(doc, true);
        dl.download = doc.file.split("/").pop();
        open.href = fileUrl(doc);
        const busy = data.busy.includes(doc.id);
        aiBtn.disabled = busy || doc.state === "pending" || !data.ai;
        aiBtn.querySelector("span").textContent = busy && doc.state !== "pending" ? "整理中…" : "AI 整理";
        aiBtn.title = data.ai ? "送給 AI 整理標題、日期、來源、類別、標籤、摘要" : "還沒有設定 AI(到 AI app 設定)";
        redo.disabled = busy || doc.state === "pending";
        let st = "";
        if (doc.state === "pending") st = busy ? "正在讀取文字…" : "等待讀取文字…";
        else if (doc.state === "need_ocr") st = data.ocr ? "掃描檔, 按「重新讀取」用 OCR 讀文字" : "掃描檔還沒有文字: 安裝 Tesseract 後按「重新讀取」, 或按「AI 整理」讓 AI 看圖片";
        else if (doc.state === "error") st = `讀取失敗: ${doc.error}`;
        else if (doc.ai_at) st = `AI 整理過 · ${new Date(doc.ai_at * 1000).toLocaleString("zh-TW", { dateStyle: "short", timeStyle: "short" })}`;
        else if (data.ai) st = data.ai_auto ? "等 AI 整理…" : "還沒整理, 可以按「AI 整理」";
        aiNote.textContent = st;
        aiNote.dataset.warn = doc.state === "error" || doc.state === "need_ocr";
        meta.replaceChildren(
          ...[
            ["檔案", doc.file],
            ["大小", `${size(doc.size)}${doc.pages > 1 ? ` · ${doc.pages} 頁` : ""}`],
            ["加入", `${new Date(doc.added * 1000).toLocaleDateString("zh-TW")}${doc.source ? ` · ${doc.source}` : ""}`],
          ].map(([k, v]) => {
            const r = h("div", "dc-meta-r");
            r.append(h("span", "", k), h("span", "", v));
            return r;
          }),
        );
        // 從郵件來的: 打開原本那封信
        if (doc.origin.startsWith("mail:")) {
          const r = h("div", "dc-meta-r");
          const a = h("button", "dc-link", "打開原本的郵件");
          a.type = "button";
          a.onclick = async () => {
            a.disabled = true;
            try {
              const m = await api(`/api/docs/${enc(doc.id)}/mail`);
              openMail(m.account, m.id);
            } catch (ex) {
              toast(ex.message, false, 4000);
            }
            a.disabled = false;
          };
          r.append(h("span", "", "來源"), a);
          meta.appendChild(r);
        }
        const chars = doc.text.trim().length;
        textSum.textContent = chars ? `讀出來的文字(${chars.toLocaleString()} 字${doc.ocr ? " · OCR" : ""})` : "沒有讀到文字";
        textBox.hidden = !hasPages(doc);
        if (pre.textContent !== doc.text) pre.textContent = doc.text;
        renderPages();
      }

      async function refresh() {
        try {
          doc = await api(`/api/docs/${enc(id)}`);
          fill();
        } catch (ex) {
          toast(ex.message, false);
          closeDetail();
        }
      }

      aiBtn.onclick = async () => {
        aiBtn.disabled = true;
        aiBtn.querySelector("span").textContent = "整理中…";
        try {
          doc = await api(`/api/docs/${enc(id)}/ai`, { method: "POST" });
          fill(true);
          toast("AI 整理好了");
        } catch (ex) {
          toast(ex.message, false, 5000);
        }
        poll();
      };
      redo.onclick = async () => {
        try {
          await api(`/api/docs/${enc(id)}/reprocess`, { method: "POST" });
          pagesShown = -1;
          toast("重新讀取文字中");
          poll();
        } catch (ex) {
          toast(ex.message, false);
        }
      };
      del.onclick = async () => {
        if (!confirm(`刪除「${doc.title}」?\n檔案 ${doc.file} 也會刪除。`)) return;
        try {
          await api(`/api/docs/${enc(id)}`, { method: "DELETE" });
          toast("已刪除");
          closeDetail();
          poll();
        } catch (ex) {
          toast(ex.message, false);
        }
      };

      detail = { id, pane, refresh };
      refresh();
    }

    function closeDetail() {
      if (!detail) return;
      detail.pane.remove();
      detail = null;
      el.classList.remove("detail-open");
    }

    const onKey = (e) => {
      if (e.key === "Escape" && detail && el.isConnected && !e.target.closest?.("input, textarea")) closeDetail();
    };
    document.addEventListener("keydown", onKey);

    const opener = (id) => {
      search.value = "";
      query = "";
      filter = { kind: "all", value: "" };
      openDetail(id);
      poll();
    };
    openers.add(opener);
    if (pendingId) {
      opener(pendingId);
      pendingId = null;
    }

    renderNav();
    poll();

    return () => {
      closed = true;
      clearTimeout(timer);
      openers.delete(opener);
      document.removeEventListener("keydown", onKey);
    };
  }

  return { mount, save, openDoc };
})();

if (typeof Apps !== "undefined") Apps.registerView("docs", DocsApp);
