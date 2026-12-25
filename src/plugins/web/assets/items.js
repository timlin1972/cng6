// cng6 物品與保固(PC 視窗與手機共用)
//
// - 清單: 照片、名稱、位置、保固狀態; 左邊(手機是上面的標籤列)依保固、位置、類別、標籤篩選; 搜尋也找連結文件的文字
// - 物品內容: 照片(手機可以直接拍, 上傳前縮小)、各欄位(改完自動存)、保固到期日可以從購買日期快速算
// - 收據、保固卡、說明書: 上傳到文件歸檔並連結, 或連結文件歸檔裡已經有的; 點了在文件歸檔打開
// - 「AI 辨識」: AI 看照片和連結的收據, 只填還空著的欄位
// - 「從郵件找購物紀錄」(信封按鈕): AI 在背景讀訂單、收據等信, 買的東西加進來(#郵件匯入), AI app 也能叫它做
// - 「處理掉」: 賣掉、丟掉、送人的記下日期, 平常不顯示(「已處理」裡看得到)
"use strict";

const ItemsApp = (() => {
  const svg = (p, w = 2) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const ICON = {
    box: svg(`<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>`),
    shield: svg(`<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/>`),
    soon: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>`),
    expired: svg(`<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M9 9l6 6M15 9l-6 6"/>`),
    gone: svg(`<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>`),
    pin: svg(`<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>`),
    folder: svg(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`),
    tag: svg(`<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="7.5" cy="7.5" r="1.3" fill="currentColor"/>`),
    plus: svg(`<path d="M12 5v14M5 12h14"/>`, 2.2),
    back: svg(`<path d="M15 5l-7 7 7 7"/>`, 2.4),
    ai: svg(`<path d="M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4z"/><path d="M19 15l.8 1.9L22 18l-2.2.9L19 21l-.8-2.1L16 18l2.2-1.1z"/>`),
    trash: svg(`<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>`),
    x: svg(`<path d="M6 6l12 12M18 6L6 18"/>`, 2.4),
    camera: svg(`<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>`),
    file: svg(`<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M8 13h8M8 17h5"/>`),
    link: svg(`<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>`),
    upload: svg(`<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>`),
    csv: svg(`<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>`),
    search: svg(`<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>`, 2.2),
    mail: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>`),
  };
  const DOC_ACCEPT = ".pdf,.jpg,.jpeg,.png,.webp,.heic,.doc,.docx,.xls,.xlsx,.txt";
  const enc = encodeURIComponent;
  const photoUrl = (p) => `/items/photo/${enc(p)}`;
  const money = (v) => Math.round(v).toLocaleString("zh-TW");

  async function api(path, opts = {}) {
    if (opts.json !== undefined) {
      opts = { ...opts, headers: { "content-type": "application/json" }, body: JSON.stringify(opts.json) };
      delete opts.json;
    }
    const r = await fetch(path, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
    return j;
  }

  /** 照片縮小成長邊 1600 的 JPEG(手機照片很大); 讀不了的格式原樣送 */
  async function shrink(file) {
    try {
      const bmp = await createImageBitmap(file);
      const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * k);
      c.height = Math.round(bmp.height * k);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      return await new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.85));
    } catch {
      return file;
    }
  }

  /** 打開某件物品(全域搜尋用) */
  const openers = new Set();
  let pendingId = null;
  function openItem(id) {
    if (openers.size) openers.forEach((f) => f(id));
    else pendingId = id;
  }

  /** 保固狀態(和伺服器算法一樣): {warranty, warranty_days} */
  function warrantyOf(until, today) {
    if (!until || !today) return { warranty: "none", warranty_days: null };
    const days = Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
    return { warranty: days < 0 ? "expired" : days <= 30 ? "soon" : "ok", warranty_days: days };
  }

  function warrantyBadge(it) {
    if (it.disposed) return h("span", "hb-badge gone", "已處理");
    switch (it.warranty) {
      case "soon":
        return h("span", "hb-badge soon", it.warranty_days === 0 ? "保固今天到期" : `保固剩 ${it.warranty_days} 天`);
      case "expired":
        return h("span", "hb-badge expired", "已過保");
      case "ok":
        return h("span", "hb-badge ok", `保固到 ${it.warranty_until}`);
      default:
        return null;
    }
  }

  // ======================================================================
  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    el.classList.add("hb-root", mobile ? "hb-mobile" : "hb-pc");
    el.innerHTML = `
      <aside class="hb-side">
        <label class="hb-search">${ICON.search}<input type="search" placeholder="搜尋物品、序號、收據" spellcheck="false" enterkeyhint="search"></label>
        <nav class="hb-nav"></nav>
      </aside>
      <section class="hb-main">
        <header class="hb-head">
          <div class="hb-title"></div>
          <button class="hb-btn hb-icon hb-mailbtn" type="button" title="從郵件找購物紀錄(AI 讀信)" hidden>${ICON.mail}</button>
          <a class="hb-btn hb-icon hb-csv" href="/api/items/export.csv" download title="匯出 CSV(Excel)">${ICON.csv}</a>
          <button class="hb-btn hb-add" type="button">${ICON.plus}<span>新增物品</span></button>
        </header>
        <div class="hb-batch" hidden>
          <div class="hb-batch-t"></div>
          <button class="hb-btn hb-batch-stop" type="button">停止</button>
          <div class="hb-batch-bar"><i></i></div>
        </div>
        <div class="hb-chips"></div>
        <div class="hb-list"></div>
      </section>
      <div class="hb-toast"></div>`;
    const $ = (s) => el.querySelector(s);
    const nav = $(".hb-nav");
    const chips = $(".hb-chips");
    const list = $(".hb-list");
    const titleEl = $(".hb-title");
    const search = $(".hb-search input");
    const toastEl = $(".hb-toast");
    const toast = (text, ok = true, ms) => flash(toastEl, text, ok, ms);
    if (mobile) $(".hb-main").prepend($(".hb-search"));

    let data = { items: [], locations: [], categories: [], tags: [], stats: { count: 0, value: 0, soon: 0 }, ai: false };
    let filter = { kind: "all", value: "" };
    let query = "";
    let closed = false;
    let detail = null;

    // ---- 篩選 ----
    const FIXED = [
      { kind: "all", label: "全部", icon: ICON.box },
      { kind: "soon", label: "保固快到期", icon: ICON.soon },
      { kind: "warranty", label: "保固中", icon: ICON.shield },
      { kind: "expired", label: "已過保", icon: ICON.expired },
      { kind: "gone", label: "已處理", icon: ICON.gone },
    ];
    function pass(it, f = filter) {
      if (f.kind === "gone") return !!it.disposed;
      if (it.disposed) return false;
      switch (f.kind) {
        case "soon":
          return it.warranty === "soon";
        case "warranty":
          return it.warranty === "ok" || it.warranty === "soon";
        case "expired":
          return it.warranty === "expired";
        case "loc":
          return it.location === f.value || it.location.startsWith(`${f.value}/`);
        case "cat":
          return it.category === f.value;
        case "tag":
          return it.tags.includes(f.value);
        default:
          return true;
      }
    }
    const count = (f) => data.items.filter((it) => pass(it, f)).length;
    const same = (a, b) => a.kind === b.kind && a.value === b.value;
    function choose(f) {
      filter = f;
      renderNav();
      renderList();
      list.scrollTop = 0;
    }

    function renderNav() {
      const items = [
        ...FIXED.map((f) => ({ ...f, value: "" })).filter((f) => f.kind === "all" || count(f) > 0 || same(f, filter)),
        ...data.locations.map(([l]) => ({ kind: "loc", value: l, label: l.split("/").pop(), depth: l.split("/").length - 1, icon: ICON.pin })),
        ...data.categories.map(([c]) => ({ kind: "cat", value: c, label: c, icon: ICON.folder })),
        ...data.tags.map(([t]) => ({ kind: "tag", value: t, label: t, icon: ICON.tag })),
      ];
      if (mobile) {
        chips.replaceChildren(
          ...items.map((f) => {
            const b = h("button", `hb-chip${same(f, filter) ? " on" : ""}`, f.kind === "loc" ? f.value : f.kind === "tag" ? `#${f.label}` : f.label);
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
        const sec = { loc: "位置", cat: "類別", tag: "標籤" }[f.kind] || "";
        if (sec && sec !== section) out.push(h("div", "hb-nav-h", sec));
        section = sec;
        const b = h("button", `hb-nav-i${same(f, filter) ? " on" : ""}`);
        if (f.depth) b.style.paddingLeft = `${9 + f.depth * 16}px`;
        b.innerHTML = f.icon;
        b.append(h("span", "hb-nav-l", f.label), h("span", "hb-nav-n", String(count(f))));
        b.onclick = () => choose(f);
        out.push(b);
      }
      nav.replaceChildren(...out);
    }

    function filterLabel() {
      if (filter.kind === "loc") return filter.value.replace(/\//g, " › ");
      if (filter.kind === "cat") return filter.value;
      if (filter.kind === "tag") return `#${filter.value}`;
      return FIXED.find((f) => f.kind === filter.kind).label;
    }

    function thumb(it) {
      const box = h("div", "hb-thumb");
      if (it.photos.length) {
        const img = h("img");
        img.loading = "lazy";
        img.alt = "";
        img.src = photoUrl(it.photos[0]);
        box.append(img);
      } else box.innerHTML = ICON.box;
      return box;
    }

    function renderList() {
      const items = data.items.filter((it) => (query ? !it.disposed || filter.kind === "gone" : true) && pass(it));
      if (filter.kind === "soon") items.sort((a, b) => a.warranty_days - b.warranty_days);
      const value = items.reduce((s, it) => s + (it.price || 0) * Math.max(1, it.quantity), 0);
      titleEl.replaceChildren(
        h("span", "", query ? `搜尋「${query}」` : filterLabel()),
        h("span", "hb-count", `${items.length} 件${value ? ` · ${money(value)} 元` : ""}`),
      );
      if (!items.length) {
        const empty = h("div", "hb-empty");
        empty.innerHTML = ICON.box;
        empty.append(h("div", "", query ? "找不到符合的物品" : data.items.length ? "這裡沒有物品" : "按「新增物品」開始記錄家裡的東西"));
        list.replaceChildren(empty);
        return;
      }
      const keep = list.scrollTop;
      list.replaceChildren(
        ...items.map((it) => {
          const row = h("button", "hb-row");
          const info = h("div", "hb-info");
          const t = h("div", "hb-row-t", it.name);
          if (it.quantity > 1) t.append(h("span", "hb-qty", `×${it.quantity}`));
          const sub = h("div", "hb-row-s", [it.location.replace(/\//g, " › "), [it.brand, it.model].filter(Boolean).join(" ")].filter(Boolean).join(" · "));
          info.append(t, sub);
          const meta = h("div", "hb-row-m");
          const b = warrantyBadge(it);
          if (b) meta.append(b);
          if (it.category) meta.append(h("span", "hb-tag", it.category));
          for (const x of it.tags) meta.append(h("span", "hb-tag", `#${x}`));
          if (it.docs.length) meta.append(h("span", "hb-doccount", `${it.docs.length} 份文件`));
          if (meta.childNodes.length) info.append(meta);
          row.append(thumb(it), info);
          row.onclick = () => openDetail(it.id);
          return row;
        }),
      );
      list.scrollTop = keep;
    }

    // ---- 從郵件找購物紀錄 ----
    const scanEl = $(".hb-batch");
    const mailBtn = $(".hb-mailbtn");
    function renderScan() {
      const m = data.mail_scan || {};
      mailBtn.hidden = !data.ai || !!m.running;
      scanEl.hidden = !m.running;
      if (!m.running) return;
      const t = scanEl.querySelector(".hb-batch-t");
      t.textContent = m.searching
        ? "從郵件找購物紀錄: 搜尋信件中…"
        : `${m.stopping ? "停止中… " : "AI 讀信找購物紀錄 "}${m.done}/${m.total} 封 · 加了 ${m.found} 件${m.failed ? ` · ${m.failed} 封失敗` : ""}`;
      t.title = m.error || m.query;
      scanEl.querySelector(".hb-batch-stop").disabled = m.stopping;
      scanEl.querySelector("i").style.width = `${m.total ? (100 * m.done) / m.total : 0}%`;
    }
    mailBtn.onclick = async () => {
      if (!confirm("從郵件找購物紀錄?\n\nAI 會讀近三年的訂單、出貨、收據等信, 把買的家電、3C、家具、工具等加進來(標籤 #郵件匯入, 方便檢查), 收據附件存進文件歸檔。\n在背景進行, 讀過的信不會再讀。")) return;
      try {
        await api("/api/items/mail-scan", { method: "POST", json: {} });
        toast("開始從郵件找購物紀錄");
      } catch (ex) {
        toast(ex.message, false, 5000);
      }
      poll();
    };
    scanEl.querySelector(".hb-batch-stop").onclick = async () => {
      try {
        await api("/api/items/mail-scan/stop", { method: "POST" });
      } catch (ex) {
        toast(ex.message, false);
      }
      poll();
    };

    // ---- 讀資料 ----
    let lastKey = "";
    async function load() {
      const j = await api(`/api/items?q=${enc(query)}`);
      data = j;
      const key = JSON.stringify([j.version, query, j.today]);
      if (key === lastKey) return;
      lastKey = key;
      const gone = (k, arr) => filter.kind === k && !arr.some(([x]) => x === filter.value);
      if (gone("loc", j.locations) || gone("cat", j.categories) || gone("tag", j.tags)) filter = { kind: "all", value: "" };
      renderNav();
      renderList();
      renderScan();
    }
    let timer = null;
    async function poll() {
      try {
        await load();
      } catch {
        /* 下次再試 */
      }
      clearTimeout(timer);
      if (!closed) timer = setTimeout(poll, document.hidden ? 60000 : data.mail_scan?.running ? 3000 : 15000);
    }
    let searchTimer = null;
    search.oninput = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = search.value.trim();
        poll();
      }, 250);
    };

    $(".hb-add").onclick = async () => {
      try {
        const it = await api("/api/items", {
          method: "POST",
          json: { name: "新物品", location: filter.kind === "loc" ? filter.value : "", category: filter.kind === "cat" ? filter.value : "" },
        });
        await poll();
        openDetail(it.id, true);
      } catch (ex) {
        toast(ex.message, false);
      }
    };
    if (mobile) $(".hb-csv").remove();

    // ---- 物品內容 ----
    function openDetail(id, fresh = false) {
      closeDetail();
      const pane = h("div", "hb-detail");
      el.append(pane);
      let it = null;
      let docs = [];

      const bar = h("div", "hb-dbar");
      const back = h("button", "hb-btn hb-back");
      back.innerHTML = `${ICON.back}<span>${mobile ? "返回" : "關閉"}</span>`;
      back.dataset.edgeBack = "";
      back.dataset.edgeEl = ".hb-detail";
      back.onclick = closeDetail;
      const aiBtn = h("button", "hb-btn hb-ai");
      aiBtn.innerHTML = `${ICON.ai}<span>AI 辨識</span>`;
      const goneBtn = h("button", "hb-btn");
      const del = h("button", "hb-btn hb-icon hb-danger");
      del.innerHTML = ICON.trash;
      del.title = "刪除";
      bar.append(back, h("div", "hb-grow"), aiBtn, goneBtn, del);

      const body = h("div", "hb-dbody");
      const left = h("div", "hb-dleft");
      const form = h("div", "hb-form");
      body.append(left, form);
      pane.append(bar, body);

      // 照片
      const photos = h("div", "hb-photos");
      const big = h("div", "hb-big");
      const strip = h("div", "hb-strip");
      const photoIn = h("input");
      photoIn.type = "file";
      photoIn.accept = "image/*";
      photoIn.multiple = true;
      photoIn.hidden = true;
      photos.append(big, strip, photoIn);
      let shown = 0;
      // 文件
      const docBox = h("div", "hb-docs");
      const docIn = h("input");
      docIn.type = "file";
      docIn.accept = DOC_ACCEPT;
      docIn.hidden = true;
      left.append(photos, docBox, docIn);

      const inp = (type = "text", ph = "") => {
        const i = h("input", "hb-input");
        i.type = type;
        i.placeholder = ph;
        i.spellcheck = false;
        return i;
      };
      const field = (label, ...els) => {
        const f = h("label", "hb-field");
        const box = h("div", "hb-fbox");
        box.append(...els);
        f.append(h("span", "hb-flabel", label), box);
        return f;
      };
      const datalist = () => {
        const d = h("datalist");
        d.id = `hb-dl-${Math.random().toString(36).slice(2, 8)}`;
        return d;
      };
      const name = inp("text", "名稱");
      name.classList.add("hb-big-in");
      const badge = h("div", "hb-wnote");
      const loc = inp("text", "例如 客廳/電視櫃(用 / 分層)");
      const locList = datalist();
      loc.setAttribute("list", locList.id);
      const cat = inp("text", "例如 家電、3C、家具");
      const catList = datalist();
      cat.setAttribute("list", catList.id);
      const tagBox = h("div", "hb-tagedit");
      const tagIn = inp("text", "加標籤…");
      tagIn.classList.add("hb-tagin");
      const qty = inp("number");
      qty.min = 1;
      qty.inputMode = "numeric";
      qty.classList.add("hb-short");
      const brand = inp("text", "品牌");
      const model = inp("text", "型號");
      const serial = inp("text", "S/N");
      const bought = inp("date");
      const price = inp("number", "單價");
      price.min = 0;
      price.inputMode = "decimal";
      const store = inp("text", "在哪裡買的");
      const until = inp("date");
      const quick = h("div", "hb-quick");
      for (const y of [1, 2, 3]) {
        const b = h("button", "hb-mini", `${y} 年`);
        b.type = "button";
        b.title = `購買日期加 ${y} 年`;
        b.onclick = (e) => {
          e.preventDefault();
          if (!it.purchase_date) return toast("先填購買日期", false);
          const d = new Date(`${it.purchase_date}T00:00:00`);
          d.setFullYear(d.getFullYear() + y);
          const z = (n) => String(n).padStart(2, "0");
          patch({ warranty_until: `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}` });
        };
        quick.append(b);
      }
      const wnote = inp("text", "例如 原廠兩年、延長保固、送修電話");
      const notes = h("textarea", "hb-input hb-area");
      notes.placeholder = "備註";
      notes.rows = 3;
      const goneDate = inp("date");
      form.append(
        name,
        badge,
        field("位置", loc),
        locList,
        field("類別", cat),
        catList,
        field("標籤", tagBox),
        field("數量", qty),
        h("div", "hb-sec", "購買"),
        field("品牌", brand),
        field("型號", model),
        field("序號", serial),
        field("日期", bought),
        field("單價", price),
        field("店家", store),
        h("div", "hb-sec", "保固"),
        field("到期", until, quick),
        field("說明", wnote),
        h("div", "hb-sec", "其他"),
        field("備註", notes),
      );
      const goneField = field("處理日期", goneDate);
      form.append(goneField);
      const meta = h("div", "hb-meta");
      form.append(meta);

      async function patch(fields) {
        try {
          const j = await api(`/api/items/${enc(id)}`, { method: "PATCH", json: fields });
          it = j.item;
          docs = j.docs;
          fill(true);
          toast("已儲存", true, 1200);
          poll();
        } catch (ex) {
          toast(ex.message, false);
          fill(true);
        }
      }
      const bind = (input, key, map = (v) => v) => {
        input.onchange = () => {
          const cur = it[key] == null ? "" : String(it[key]);
          if (input.value === cur) return;
          patch({ [key]: map(input.value) });
        };
      };
      bind(name, "name");
      bind(loc, "location");
      bind(cat, "category");
      bind(qty, "quantity", (v) => Math.max(1, parseInt(v, 10) || 1));
      bind(brand, "brand");
      bind(model, "model");
      bind(serial, "serial");
      bind(bought, "purchase_date");
      bind(price, "price", (v) => parseFloat(v) || 0);
      bind(store, "store");
      bind(until, "warranty_until");
      bind(wnote, "warranty_note");
      bind(notes, "notes");
      bind(goneDate, "disposed");

      // 標籤
      let tags = [];
      function renderTags() {
        tagBox.replaceChildren(
          ...tags.map((t, i) => {
            const c = h("span", "hb-tag hb-tag-x", t);
            const x = h("button", "hb-tag-del");
            x.innerHTML = ICON.x;
            x.onclick = (e) => {
              e.preventDefault();
              tags.splice(i, 1);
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
          patch({ tags }).then(() => tagIn.focus());
        }
      };
      tagIn.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === "," || e.key === "，") {
          e.preventDefault();
          if (!e.isComposing) addTag();
        } else if (e.key === "Backspace" && !tagIn.value && tags.length) {
          tags.pop();
          patch({ tags });
        }
      };
      tagIn.onblur = addTag;

      function renderPhotos() {
        shown = Math.min(shown, Math.max(0, it.photos.length - 1));
        big.replaceChildren();
        if (it.photos.length) {
          const img = h("img");
          img.src = photoUrl(it.photos[shown]);
          img.alt = it.name;
          const rm = h("button", "hb-photo-del");
          rm.innerHTML = ICON.trash;
          rm.title = "刪除這張照片";
          rm.onclick = async () => {
            if (!confirm("刪除這張照片?")) return;
            try {
              it = await api(`/api/items/${enc(id)}/photos/${enc(it.photos[shown])}`, { method: "DELETE" });
              renderPhotos();
              poll();
            } catch (ex) {
              toast(ex.message, false);
            }
          };
          big.append(img, rm);
        } else {
          const add = h("button", "hb-photo-empty");
          add.innerHTML = `${ICON.camera}<span>${mobile ? "拍照或選照片" : "加照片"}</span>`;
          add.onclick = () => photoIn.click();
          big.append(add);
        }
        strip.replaceChildren(
          ...it.photos.map((p, i) => {
            const b = h("button", `hb-sthumb${i === shown ? " on" : ""}`);
            const img = h("img");
            img.src = photoUrl(p);
            img.loading = "lazy";
            b.append(img);
            b.onclick = () => {
              shown = i;
              renderPhotos();
            };
            return b;
          }),
        );
        if (it.photos.length) {
          const add = h("button", "hb-sthumb hb-sadd");
          add.innerHTML = ICON.plus;
          add.title = "加照片";
          add.onclick = () => photoIn.click();
          strip.append(add);
        }
      }
      photoIn.onchange = async () => {
        const files = [...photoIn.files];
        photoIn.value = "";
        for (const [i, f] of files.entries()) {
          toast(files.length > 1 ? `上傳照片 ${i + 1}/${files.length}…` : "上傳照片…", true, 30000);
          try {
            it = await api(`/api/items/${enc(id)}/photos`, { method: "PUT", body: await shrink(f) });
            shown = it.photos.length - 1;
            renderPhotos();
          } catch (ex) {
            toast(ex.message, false, 4000);
            return;
          }
        }
        toast("照片已加入", true, 1200);
        poll();
      };

      function renderDocs() {
        const head = h("div", "hb-docs-h");
        head.append(h("span", "", "收據、保固卡、說明書"));
        const up = h("button", "hb-mini");
        up.innerHTML = `${ICON.upload}<span>上傳</span>`;
        up.title = "上傳到文件歸檔並連結";
        up.onclick = () => docIn.click();
        const ln = h("button", "hb-mini");
        ln.innerHTML = `${ICON.link}<span>連結</span>`;
        ln.title = "連結文件歸檔裡已經有的文件";
        ln.onclick = pickDoc;
        head.append(up, ln);
        const rows = docs.map((d) => {
          const r = h("div", "hb-doc");
          const open = h("button", "hb-doc-open");
          open.innerHTML = ICON.file;
          open.append(h("span", "hb-doc-t", d.title), h("span", "hb-doc-c", d.category || ""));
          open.onclick = () => {
            DocsApp.openDoc(d.id);
            (window.DeskNav || window.MobileNav)?.openApp("docs");
          };
          const un = h("button", "hb-tag-del");
          un.innerHTML = ICON.x;
          un.title = "取消連結(文件留在文件歸檔)";
          un.onclick = () => patch({ docs: it.docs.filter((x) => x !== d.id) });
          r.append(open, un);
          return r;
        });
        if (!rows.length) rows.push(h("div", "hb-doc-none", "還沒有連結文件"));
        docBox.replaceChildren(head, ...rows);
      }
      docIn.onchange = async () => {
        const f = docIn.files[0];
        docIn.value = "";
        if (!f) return;
        toast("上傳到文件歸檔…", true, 30000);
        try {
          const d = await DocsApp.save(f, f.name, `物品: ${it.name}`);
          await patch({ docs: [...it.docs, d.id] });
          toast("已存到文件歸檔並連結(正在讀取文字)");
        } catch (ex) {
          toast(ex.message, false, 4000);
        }
      };

      /** 從文件歸檔挑一份連結 */
      function pickDoc() {
        const wrap = h("div", "hb-pick");
        const box = h("div", "hb-pick-box");
        const top = h("div", "hb-pick-top");
        const q = inp("search", "搜尋文件歸檔");
        const cancel = h("button", "hb-btn", "取消");
        cancel.onclick = () => wrap.remove();
        top.append(q, cancel);
        const res = h("div", "hb-pick-list");
        box.append(top, res);
        wrap.append(box);
        wrap.onclick = (e) => e.target === wrap && wrap.remove();
        pane.append(wrap);
        let seq = 0;
        const run = async () => {
          const my = ++seq;
          try {
            const j = await api(`/api/docs?q=${enc(q.value.trim())}`);
            if (my !== seq) return;
            const ds = j.docs.filter((d) => !it.docs.includes(d.id)).slice(0, 60);
            res.replaceChildren(
              ...(ds.length
                ? ds.map((d) => {
                    const b = h("button", "hb-pick-i");
                    b.append(h("span", "hb-doc-t", d.title), h("span", "hb-doc-c", [d.date, d.category].filter(Boolean).join(" · ")));
                    b.onclick = () => {
                      wrap.remove();
                      patch({ docs: [...it.docs, d.id] });
                    };
                    return b;
                  })
                : [h("div", "hb-doc-none", "找不到文件")]),
            );
          } catch (ex) {
            res.replaceChildren(h("div", "hb-doc-none", ex.message));
          }
        };
        let t = null;
        q.oninput = () => {
          clearTimeout(t);
          t = setTimeout(run, 250);
        };
        // 預設用物品名稱找(例如收據上有品名)
        q.value = it.name === "新物品" ? "" : it.name;
        run();
        if (!mobile) q.focus();
      }

      function fill(force = false) {
        const set = (input, v) => {
          if (force || document.activeElement !== input) input.value = v == null ? "" : v;
        };
        set(name, it.name);
        set(loc, it.location);
        set(cat, it.category);
        set(qty, it.quantity || 1);
        set(brand, it.brand);
        set(model, it.model);
        set(serial, it.serial);
        set(bought, it.purchase_date);
        set(price, it.price ?? "");
        set(store, it.store);
        set(until, it.warranty_until);
        set(wnote, it.warranty_note);
        set(notes, it.notes);
        set(goneDate, it.disposed);
        tags = [...it.tags];
        renderTags();
        locList.replaceChildren(...data.locations.map(([l]) => Object.assign(h("option"), { value: l })));
        catList.replaceChildren(...data.categories.map(([c]) => Object.assign(h("option"), { value: c })));
        badge.replaceChildren();
        const b = warrantyBadge({ ...it, ...warrantyOf(it.warranty_until, data.today) });
        if (b) badge.append(b);
        goneBtn.textContent = it.disposed ? "還在" : "處理掉";
        goneBtn.title = it.disposed ? "標成還在(清除處理日期)" : "賣掉、丟掉、送人: 記下今天的日期, 平常不顯示";
        goneField.hidden = !it.disposed;
        aiBtn.disabled = !data.ai;
        aiBtn.title = data.ai ? "AI 看照片和連結的收據, 只填還空著的欄位" : "還沒有設定 AI(到 AI app 設定)";
        meta.textContent = `新增於 ${new Date(it.created * 1000).toLocaleDateString("zh-TW")} · 最後修改 ${new Date(it.updated * 1000).toLocaleString("zh-TW", { dateStyle: "short", timeStyle: "short" })}`;
        renderPhotos();
        renderDocs();
      }

      aiBtn.onclick = async () => {
        aiBtn.disabled = true;
        aiBtn.querySelector("span").textContent = "辨識中…";
        try {
          const j = await api(`/api/items/${enc(id)}/ai`, { method: "POST" });
          it = j.item;
          docs = j.docs;
          fill(true);
          toast(j.filled.length ? `AI 填了: ${j.filled.join("、")}` : "AI 沒有新的資料可以填(已經填的欄位不會改)", true, 4000);
          poll();
        } catch (ex) {
          toast(ex.message, false, 5000);
        }
        aiBtn.querySelector("span").textContent = "AI 辨識";
        aiBtn.disabled = !data.ai;
      };
      goneBtn.onclick = () => {
        if (it.disposed) return patch({ disposed: "" });
        patch({ disposed: data.today });
      };
      del.onclick = async () => {
        if (!confirm(`刪除「${it.name}」?\n照片也會刪除; 連結的文件會留在文件歸檔。\n(賣掉或丟掉的可以按「處理掉」保留紀錄)`)) return;
        try {
          await api(`/api/items/${enc(id)}`, { method: "DELETE" });
          toast("已刪除");
          closeDetail();
          poll();
        } catch (ex) {
          toast(ex.message, false);
        }
      };

      detail = { id, pane };
      api(`/api/items/${enc(id)}`)
        .then((j) => {
          it = j.item;
          docs = j.docs;
          fill(true);
          if (fresh) {
            name.focus();
            name.select();
          }
        })
        .catch((ex) => {
          toast(ex.message, false);
          closeDetail();
        });
    }

    function closeDetail() {
      if (!detail) return;
      // 正在打的欄位先存(change 事件在失去焦點時送)
      document.activeElement?.blur?.();
      detail.pane.remove();
      detail = null;
    }

    const onKey = (e) => {
      if (e.key !== "Escape" || !detail || !el.isConnected) return;
      const pick = detail.pane.querySelector(".hb-pick");
      if (pick) pick.remove();
      else if (!e.target.closest?.("input, textarea")) closeDetail();
    };
    document.addEventListener("keydown", onKey);

    const opener = (id) => {
      search.value = "";
      query = "";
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

  return { mount, openItem };
})();

if (typeof Apps !== "undefined") Apps.registerView("items", ItemsApp);
