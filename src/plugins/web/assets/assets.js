// cng6 資產(PC 視窗與手機共用): 銀行帳戶的餘額與交易
//
// - 新增帳戶: 名稱、銀行、幣別(可以多個, 外幣綜合帳戶), 每個幣別給起始日與當天結束時的餘額
// - 「匯入明細」: 選手機網銀的截圖或對帳單 PDF(可以多個), AI 讀出交易; 確認、修改後匯入。截圖不保留
//   可能重複的、起始日之前的預設不匯入; 下面即時顯示匯入後的餘額與對帳結果
// - 對帳: 截圖上每筆的餘額、頁首的目前餘額都拿來比對, 對不上會標紅色
// - 點一筆交易可以修改分類、金額…; 改過的分類會記住, 下次同樣的摘要自動套用
// - 交易清單可以切換「新 → 舊」或「舊 → 新」
// - 「轉帳」: 自己的帳戶之間(或同一帳戶換匯), 兩邊一起記; 點轉帳的任一邊可以修改、刪除整筆
//   兩邊各自從截圖匯入的, 可以在交易裡按「配對成轉帳」
// - 信用卡: 欠款記成負的(總資產自動扣掉); 顯示上期帳單、已繳、剩下應繳、離繳款截止日幾天;
//   「繳卡費」用轉帳從銀行帳戶付
// - 外幣用每天的匯率換成台幣, 算總資產
// - 「收支統計」: 總資產走勢、每月收入與支出、分類排行(點分類看是哪些交易)
"use strict";

const AssetsApp = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    // 粗體的金額(餘額、總計): 幣別用小字靠上
    if (text != null && (tag === "b" || cls === "at-acc-bal")) fillMoney(el, String(text));
    else if (text != null) el.textContent = text;
    return el;
  }
  // 金額裡的幣別: NT 或 USD、JPY 這種大寫代號後面接數字
  const CUR_RE = /\b(NT|[A-Z]{3})(?= [-\d])( ?)/g;
  function fillMoney(el, text) {
    el.replaceChildren();
    let last = 0;
    for (const m of text.matchAll(CUR_RE)) {
      if (m.index > last) el.append(text.slice(last, m.index));
      const c = document.createElement("small");
      c.className = "at-cur";
      c.textContent = m[1];
      el.append(c);
      last = m.index + m[0].length;
    }
    el.append(text.slice(last));
    return el;
  }
  const CURS = ["TWD", "USD", "JPY", "EUR", "CNY", "HKD", "AUD", "GBP", "CAD", "SGD", "CHF", "NZD", "ZAR", "SEK", "THB", "KRW"];
  const KIND_NAME = { in: "收入", out: "支出", move: "不算收支" };

  function money(x, cur, opts = {}) {
    if (x == null || !isFinite(x)) return "—";
    const n = new Intl.NumberFormat("zh-TW", { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Math.abs(x));
    const sign = x < 0 ? "-" : opts.plus && x > 0 ? "+" : "";
    // 台幣寫 NT(不加 $), 和 USD、JPY 一樣只寫代號
    return cur ? `${sign}${cur === "TWD" ? "NT" : cur} ${n}` : `${sign}${n}`;
  }
  // 台股習慣: 漲紅跌綠
  const upDown = (x) => (x > 0.004 ? "at-rise" : x < -0.004 ? "at-fall" : "at-flat");
  const int = (x) => (x == null ? x : Math.round(x));
  const pct = (x) => `${x > 0 ? "+" : ""}${(x || 0).toFixed(2)}%`;
  const shares = (n) => `${new Intl.NumberFormat("zh-TW").format(n)} 股`;
  const SIDE_NAME = { buy: "買進", sell: "賣出", init: "初始持股", stock_div: "配股", cash_div: "現金股利", rebate: "手續費退款" };
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const md = (d) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "");
  /** 信用卡欠款(正數, 不加「欠」字); 繳太多時標溢繳 */
  const owedText = (owed, cur) => (owed < -0.004 ? `溢繳 ${money(-owed, cur)}` : money(owed, cur));

  async function api(method, url, body, raw, headers) {
    const opt = { method, cache: "no-store", headers: { ...headers } };
    if (raw) {
      opt.body = raw;
      opt.headers["content-type"] = raw.type || "image/png";
    } else if (body !== undefined) {
      opt.body = JSON.stringify(body);
      opt.headers["content-type"] = "application/json";
    }
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `錯誤 ${r.status}`), { data: j });
    return j;
  }

  // 帳戶圖示: 認得的銀行用簡稱和代表色, 其他用名稱第一個字和固定的顏色
  const BANKS = [
    [/臺灣銀行|台灣銀行|台銀|臺銀/, "台銀", "#00704a"],
    [/土地銀行|土銀/, "土銀", "#3a7d2c"],
    [/合作金庫|合庫/, "合庫", "#0b6e4f"],
    [/第一銀行|第一商業|一銀/, "一銀", "#0071bc"],
    [/華南/, "華南", "#c8102e"],
    [/彰化銀行|彰銀/, "彰銀", "#d71920"],
    [/兆豐/, "兆豐", "#9e1b32"],
    [/國泰|cathay/i, "國泰", "#00a651"],
    [/中國信託|中信|ctbc/i, "中信", "#00845a"],
    [/台新|taishin/i, "台新", "#d6001c"],
    [/玉山|e\.?sun/i, "玉山", "#00837a"],
    [/富邦|fubon/i, "富邦", "#0067b1"],
    [/永豐|sinopac/i, "永豐", "#cf2e2e"],
    [/聯邦/, "聯邦", "#003f87"],
    [/星展|dbs/i, "星展", "#e3141c"],
    [/渣打/, "渣打", "#0072aa"],
    [/滙豐|匯豐|hsbc/i, "匯豐", "#db0011"],
    [/遠東|遠銀/, "遠銀", "#b2002d"],
    [/元大/, "元大", "#004a98"],
    [/凱基|kgi/i, "凱基", "#003b6f"],
    [/新光/, "新光", "#e60012"],
    [/上海商/, "上海", "#9c1c25"],
    [/臺灣企銀|台灣企銀|台企|臺企/, "台企", "#004ea2"],
    [/郵局|郵政/, "郵局", "#0d7a3e"],
    [/將來/, "將來", "#4b2bc2"],
    [/line\s*bank/i, "LINE", "#06a94d"],
    [/樂天/, "樂天", "#bf0000"],
    [/王道/, "王道", "#a2161a"],
    [/安泰/, "安泰", "#004f9f"],
    [/陽信/, "陽信", "#e17000"],
    [/京城/, "京城", "#1c5aa6"],
    [/統一證券|統一綜合|統一/, "統一", "#e5004f"],
    [/群益/, "群益", "#c8102e"],
    [/兆豐證/, "兆豐", "#9e1b32"],
  ];
  const ICON_COLORS = ["#5b6ee1", "#2f9e8f", "#c2577a", "#b7791f", "#6b7f2a", "#7a5bc7", "#3b82a6", "#a0522d"];
  function bankIcon(a) {
    const text = `${a.bank || ""} ${a.name || ""}`;
    const hit = BANKS.find(([re]) => re.test(text));
    const el = document.createElement("span");
    el.className = "at-acc-ico" + (a.kind === "card" ? " card" : "");
    el.setAttribute("aria-hidden", "true");
    if (a.iconUrl || a.icon) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = a.iconUrl || `/api/assets/icons/${a.id}?v=${a.icon}`;
      el.append(img);
      el.classList.add("img");
      return el;
    }
    if (hit) {
      el.textContent = hit[1];
      el.style.background = hit[2];
    } else {
      const key = (a.bank || a.name || "?").trim();
      let n = 0;
      for (const ch of key) n = (n * 31 + ch.codePointAt(0)) >>> 0;
      el.textContent = [...key][0] || "?";
      el.style.background = ICON_COLORS[n % ICON_COLORS.length];
    }
    if ([...el.textContent].length > 1) el.classList.add("two");
    return el;
  }

  function mount(el, { device: kind = "pc" } = {}) {
    const mobile = kind === "mobile";
    const root = h("div", `at-root ${mobile ? "at-mobile" : "at-pc"}`);
    root.innerHTML = `
      <aside class="at-side">
        <div class="at-total">
          <span>總資產</span>
          <b class="at-total-num">—</b>
          <small class="at-debt" hidden></small>
          <small class="at-fx"></small>
        </div>
        <button class="at-btn ghost at-stats-btn" type="button">收支統計</button>
        <div class="at-accs"></div>
        <div class="at-add-row">
          <button class="at-btn ghost at-add-acc" type="button">+ 銀行帳戶</button>
          <button class="at-btn ghost at-add-card" type="button">+ 信用卡</button>
          <button class="at-btn ghost at-add-stock" type="button">+ 證券</button>
        </div>
        <button class="at-link at-cats-btn" type="button">分類設定</button>
      </aside>
      <main class="at-main">
        <div class="at-empty">還沒有帳戶。按「+ 銀行帳戶」、「+ 信用卡」或「+ 證券」開始, 給一個某天的餘額(或欠款)當起點, 之後把網銀、信用卡 App 的截圖匯入就好。</div>
        <div class="at-report" hidden>
          <header class="at-head">
            <button class="at-back at-rback at-link" type="button" data-edge-back>‹ 帳戶</button>
            <div class="at-head-text"><h2>收支統計</h2></div>
          </header>
          <div class="at-scope" role="tablist">
            <button type="button" role="tab" data-scope="" class="on">總資產</button>
            <button type="button" role="tab" data-scope="life">生活資產</button>
            <button type="button" role="tab" data-scope="stock">證券資產</button>
          </div>
          <div class="at-filter">
            <select class="at-rrange">
              <option value="6">近 6 個月</option>
              <option value="12" selected>近 12 個月</option>
              <option value="24">近 24 個月</option>
              <option value="0">全部</option>
            </select>
            <select class="at-racc"></select>
          </div>
          <section class="at-card">
            <div class="at-card-head"><h3 class="at-trend-title">總資產</h3><span class="at-hero"></span><span class="at-delta"></span></div>
            <div class="at-chart at-trend"></div>
          </section>
          <section class="at-card">
            <div class="at-card-head">
              <h3>每月收支</h3>
              <span class="at-legend"><span><i class="kc-in"></i>收入</span><span><i class="kc-out"></i>支出</span></span>
              <button class="at-link at-rtable-btn" type="button">表格</button>
            </div>
            <div class="at-chart at-bars"></div>
            <div class="at-rtable" hidden></div>
          </section>
          <section class="at-card">
            <div class="at-card-head">
              <h3 class="at-cat-title">分類</h3>
              <div class="at-seg"><button type="button" data-k="out" class="on">支出</button><button type="button" data-k="in">收入</button></div>
            </div>
            <div class="at-cats"></div>
            <div class="at-crows-list"></div>
          </section>
          <div class="at-note"></div>
        </div>
        <div class="at-detail" hidden>
          <header class="at-head">
            <button class="at-back at-link" type="button" data-edge-back>‹ 帳戶</button>
            <div class="at-head-text"><h2></h2><span class="at-sub"></span></div>
            <button class="at-link at-edit-acc" type="button">設定</button>
          </header>
          <div class="at-stockd" hidden></div>
          <div class="at-wallets"></div>
          <div class="at-cardsum" hidden></div>
          <div class="at-actions">
            <button class="at-btn at-import" type="button">匯入明細</button>
            <button class="at-btn ghost at-pay" type="button" hidden>繳卡費</button>
            <button class="at-btn ghost at-xfer" type="button">轉帳</button>
            <button class="at-btn ghost at-add-txn" type="button">新增一筆</button>
            <button class="at-btn ghost at-add-cp" type="button">輸入目前餘額</button>
          </div>
          <div class="at-filter">
            <input class="at-search" type="search" placeholder="搜尋摘要、備註">
            <select class="at-fcat"><option value="">全部分類</option></select>
            <select class="at-fcur" hidden></select>
            <button class="at-btn ghost at-sort" type="button" title="切換排序"></button>
          </div>
          <div class="at-list"></div>
        </div>
      </main>
      <div class="at-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    // 手機: 對話框和匯入畫面放在整個網頁的最上層(放在 App 頁面裡會被捲動、外框影響, 按鈕可能跑到畫面外)
    let layer = null;
    const host = () => {
      if (!mobile) return root;
      if (!layer || !layer.isConnected) {
        layer = h("div", "at-root at-mobile at-layer");
        document.body.append(layer);
      }
      return layer;
    };
    let data = null;
    let sel = "";
    let txns = [];
    let cps = [];
    // 證券帳戶的買賣, 與持股清單點選的代號(只看那一檔)
    let trades = [];
    let stockCode = "";
    let refreshTimer = 0;
    let closed = false;
    let toastTimer = null;
    /** "account" 或 "report" */
    let view = "account";
    // 交易清單的排序(記在這台瀏覽器)
    const SORT_KEY = "cng6.assets.sort";
    let sortAsc = false;
    try {
      sortAsc = localStorage.getItem(SORT_KEY) === "asc";
    } catch {}
    let rep = null;
    let repMonth = "";
    let repKind = "out";
    /** 統計範圍: ""(總資產)、"life"(生活資產: 證券以外)、"stock"(證券資產: 證券帳戶與對應的銀行帳戶) */
    let repScope = "";
    const SCOPE_NAME = { "": "總資產", life: "生活資產", stock: "證券資產" };
    let repCat = "";

    function toast(msg, ok = true) {
      const t = $(".at-toast");
      t.textContent = msg;
      t.dataset.ok = ok;
      t.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
    }
    const acc = () => data && data.accounts.find((a) => a.id === sel);
    const cats = () => (data ? data.categories : []);
    const catKind = (name) => (cats().find((c) => c.name === name) || {}).kind || "";

    // ---- 對話框 ----
    function modal(title, body, buttons) {
      const bg = h("div", "at-modal");
      const box = h("div", "at-dialog");
      box.append(h("h3", null, title), body);
      const foot = h("div", "at-dialog-foot");
      const close = () => bg.remove();
      for (const b of buttons) {
        const btn = h("button", `at-btn ${b.cls || ""}`, b.text);
        btn.type = "button";
        btn.onclick = async () => {
          if (!b.run) return close();
          btn.disabled = true;
          try {
            if ((await b.run()) !== false) close();
          } catch (e) {
            toast(e.message, false);
          } finally {
            btn.disabled = false;
          }
        };
        foot.append(btn);
      }
      box.append(foot);
      bg.append(box);
      bg.addEventListener("pointerdown", (e) => {
        if (e.target === bg) close();
      });
      host().append(bg);
      return { bg, close };
    }
    function field(label, input) {
      const f = h("label", "at-field");
      f.append(h("span", null, label), input);
      return f;
    }
    function inp(type, value, attrs = {}) {
      const i = h("input");
      i.type = type;
      if (value != null) i.value = value;
      Object.assign(i, attrs);
      return i;
    }
    function catSelect(value, withEmpty = true) {
      const s = h("select");
      if (withEmpty) s.append(new Option("(未分類)", ""));
      for (const k of ["in", "out", "move"]) {
        const g = document.createElement("optgroup");
        g.label = KIND_NAME[k];
        for (const c of cats().filter((c) => c.kind === k)) g.append(new Option(c.name, c.name));
        s.append(g);
      }
      s.value = value || "";
      return s;
    }
    function curSelect(value, list = CURS) {
      const s = h("select");
      for (const c of list) s.append(new Option(c, c));
      if (value && !list.includes(value)) s.append(new Option(value, value));
      s.value = value || list[0];
      return s;
    }

    // ---- 圖示裁切: 拖動移位, 兩指/滾輪/拉桿縮放, 框外變暗, 下面有實際大小的預覽 ----
    const ICON_OUT = 256;
    function cropIcon(file, card) {
      return new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onerror = () => {
          URL.revokeObjectURL(url);
          toast("讀不到這張圖片", false);
          resolve(null);
        };
        img.onload = () => open();
        img.src = url;
        let done = false;
        const finish = (v) => {
          if (done) return;
          done = true;
          URL.revokeObjectURL(url);
          resolve(v);
        };
        function open() {
          const iw = img.naturalWidth, ih = img.naturalHeight;
          const body = h("div", "at-crop");
          const stage = h("div", "at-crop-stage");
          const pic = img;
          pic.className = "at-crop-img";
          pic.draggable = false;
          const frame = h("div", "at-crop-frame" + (card ? " card" : ""));
          stage.append(pic, frame);
          const zoom = inp("range", "", { min: "0", max: "1000", step: "1" });
          const zrow = h("div", "at-crop-zoom");
          zrow.append(h("span", null, "−"), zoom, h("span", null, "+"));
          // 背景: 圖片沒蓋到的地方(透明的 PNG 或縮小時)
          let bg = "#ffffff";
          const bgs = h("div", "at-crop-bgs");
          bgs.append(h("span", null, "背景"));
          for (const [c, label] of [["#ffffff", "白"], ["#000000", "黑"], ["", "透明"]]) {
            const b = h("button", "at-crop-bg" + (c === bg ? " on" : ""), label);
            b.type = "button";
            b.onclick = () => {
              bg = c;
              bgs.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
              draw();
            };
            bgs.append(b);
          }
          const prev = h("div", "at-crop-prev");
          const big = h("canvas", "at-crop-big" + (card ? " card" : ""));
          const row = h("div", "at-crop-row");
          const small = h("canvas", "at-acc-ico img" + (card ? " card" : ""));
          const rowText = h("div", "at-crop-rowtext");
          rowText.append(h("b", null, "實際大小"), h("small", null, "帳戶清單裡看起來的樣子"));
          row.append(small, rowText);
          prev.append(big, row);
          body.append(stage, zrow, bgs, prev);
          const m = modal("調整圖示", body, [
            { text: "取消", cls: "ghost", run: () => finish(null) },
            { text: "重設", cls: "ghost", run: () => (reset(), false) },
            {
              text: "使用",
              run: async () => {
                const c = document.createElement("canvas");
                c.width = c.height = ICON_OUT;
                paint(c);
                const blob = await new Promise((r) => c.toBlob(r, "image/png"));
                if (!blob) throw new Error("無法產生圖示");
                finish(blob);
              },
            },
          ]);
          m.bg.classList.add("at-crop-modal");
          // 點到外面關掉也算取消
          const obs = new MutationObserver(() => !m.bg.isConnected && (obs.disconnect(), finish(null)));
          obs.observe(m.bg.parentNode, { childList: true });

          // 狀態: s = 圖片 1px 在畫面上幾 px; x, y = 圖片左上角相對裁切框左上角(畫面 px)
          let F = 0, P = 0, s = 1, x = 0, y = 0, sMin = 0.1, sMax = 10;
          function layout() {
            const W = stage.clientWidth;
            P = Math.round(W * 0.1);
            F = W - 2 * P;
          }
          function reset() {
            layout();
            // 一開始整張圖放得進框裡
            s = Math.min(F / iw, F / ih);
            const cover = Math.max(F / iw, F / ih);
            sMin = s * 0.5;
            sMax = Math.max(cover * 8, s * 8);
            x = (F - iw * s) / 2;
            y = (F - ih * s) / 2;
            apply();
          }
          // 拉桿用對數刻度, 放大縮小的手感比較平均
          const toSlider = (v) => Math.round((Math.log(v / sMin) / Math.log(sMax / sMin)) * 1000);
          const fromSlider = (t) => sMin * Math.pow(sMax / sMin, t / 1000);
          function zoomAt(ns, px, py) {
            ns = Math.min(sMax, Math.max(sMin, ns));
            x = px - ((px - x) * ns) / s;
            y = py - ((py - y) * ns) / s;
            s = ns;
          }
          // 圖片至少要有一部分留在框裡
          function clamp() {
            const w = iw * s, hh = ih * s, keep = Math.min(F * 0.25, w, hh);
            x = Math.min(F - keep, Math.max(keep - w, x));
            y = Math.min(F - keep, Math.max(keep - hh, y));
          }
          let raf = 0;
          function apply() {
            clamp();
            pic.style.transform = `translate(${P + x}px, ${P + y}px) scale(${s})`;
            zoom.value = toSlider(s);
            if (!raf) raf = requestAnimationFrame(() => ((raf = 0), draw()));
          }
          function paint(c) {
            const ctx = c.getContext("2d");
            const k = c.width / F;
            ctx.clearRect(0, 0, c.width, c.height);
            if (bg) {
              ctx.fillStyle = bg;
              ctx.fillRect(0, 0, c.width, c.height);
            }
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(img, x * k, y * k, iw * s * k, ih * s * k);
          }
          function draw() {
            const dpr = window.devicePixelRatio || 1;
            for (const [c, size] of [[big, 88], [small, 38]]) {
              c.width = c.height = Math.round(size * dpr);
              paint(c);
            }
          }
          zoom.oninput = () => {
            zoomAt(fromSlider(Number(zoom.value)), F / 2, F / 2);
            apply();
          };
          // 拖動與兩指縮放
          const pts = new Map();
          let last = null;
          const local = (e) => {
            const r = stage.getBoundingClientRect();
            return { x: e.clientX - r.left - P, y: e.clientY - r.top - P };
          };
          const gesture = () => {
            const v = [...pts.values()];
            if (v.length === 1) return { x: v[0].x, y: v[0].y, d: 0 };
            return { x: (v[0].x + v[1].x) / 2, y: (v[0].y + v[1].y) / 2, d: Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y) };
          };
          stage.addEventListener("pointerdown", (e) => {
            stage.setPointerCapture(e.pointerId);
            pts.set(e.pointerId, local(e));
            last = gesture();
          });
          stage.addEventListener("pointermove", (e) => {
            if (!pts.has(e.pointerId)) return;
            pts.set(e.pointerId, local(e));
            const g = gesture();
            if (last && pts.size <= 2) {
              if (g.d && last.d) zoomAt((s * g.d) / last.d, g.x, g.y);
              x += g.x - last.x;
              y += g.y - last.y;
              apply();
            }
            last = g;
          });
          const up = (e) => {
            pts.delete(e.pointerId);
            last = pts.size ? gesture() : null;
          };
          stage.addEventListener("pointerup", up);
          stage.addEventListener("pointercancel", up);
          stage.addEventListener(
            "wheel",
            (e) => {
              e.preventDefault();
              const p = local(e);
              zoomAt(s * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
              apply();
            },
            { passive: false },
          );
          requestAnimationFrame(reset);
        }
      });
    }
    function pickImage() {
      return new Promise((resolve) => {
        const f = h("input");
        f.type = "file";
        f.accept = "image/*";
        f.onchange = () => resolve(f.files[0] || null);
        f.click();
      });
    }

    // ---- 帳戶設定 ----
    function editAccount(a, kind0) {
      const body = h("div", "at-form");
      let kind = a ? a.kind : kind0 || "bank";
      const seg = h("div", "at-seg at-kind");
      for (const [k, label] of [["bank", "銀行帳戶"], ["card", "信用卡"], ["stock", "證券"]]) {
        const b = h("button", k === kind ? "on" : "", label);
        b.type = "button";
        b.dataset.k = k;
        b.onclick = () => {
          kind = k;
          seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
          paintKind();
        };
        seg.append(b);
      }
      const name = inp("text", a ? a.name : "", { maxLength: 40 });
      const bank = inp("text", a ? a.bank : "", { maxLength: 40 });
      const last4 = inp("text", a ? a.last4 : "", { placeholder: "選填", maxLength: 8 });
      const note = inp("text", a ? a.note : "", { placeholder: "選填", maxLength: 200 });
      const ci = (a && a.card) || { statement_day: "", due_day: "", limit: "" };
      const sday = inp("number", ci.statement_day, { min: "1", max: "31", placeholder: "例如 25" });
      const dday = inp("number", ci.due_day, { min: "1", max: "31", placeholder: "例如 10" });
      const limit = inp("number", ci.limit || "", { step: "any", min: "0", placeholder: "選填" });
      const days = h("div", "at-inline");
      days.append(field("每月結帳日", sday), field("繳款截止日", dday));
      const cardBox = h("div", "at-form");
      cardBox.append(days, field("信用額度", limit));
      // 證券帳戶: 對應的銀行帳戶與手續費
      const si = (a && a.stock) || { settle: "", discount: 1, min_fee: 20, min_fee_odd: 1 };
      const settle = h("select");
      settle.append(new Option("(不設定)", ""));
      for (const x of data ? data.accounts : []) if (x.kind === "bank" && x.wallets.some((w) => w.cur === "TWD")) settle.append(new Option(x.bank ? `${x.name}(${x.bank})` : x.name, x.id));
      settle.value = [...settle.options].some((o) => o.value === si.settle) ? si.settle : "";
      const disc = inp("number", +(si.discount * 10).toFixed(2), { step: "any", min: "0.1", max: "10", placeholder: "10 = 不打折" });
      const minFee = inp("number", si.min_fee, { step: "any", min: "0" });
      const minOdd = inp("number", si.min_fee_odd, { step: "any", min: "0" });
      const stockBox = h("div", "at-form");
      const fees = h("div", "at-inline");
      fees.append(field("手續費折數", disc), field("整股最低", minFee), field("零股最低", minOdd));
      stockBox.append(field("對應的銀行帳戶", settle), h("div", "at-hint", "只用來在收支統計把它算進「證券資產」。證券帳戶只管股票, 買賣、股利不會記到這個銀行帳戶; 銀行帳戶的進出照樣匯入銀行的明細。"), fees, h("div", "at-hint", "手續費 = 成交金額 × 0.1425% × 折數 / 10(例如 2.8 折填 2.8), 新增交易時用來預填; 截圖上有就用截圖的。月退(下單時收原價、之後每月退)的券商填 10, 每月的退款用「手續費退款」記。"));
      const bankField = field("銀行", bank);
      const last4Field = field("帳號末幾碼", last4);
      if (!a) body.append(seg);
      if (a && a.kind === "stock") seg.hidden = true;
      // 圖示: 自己選一張圖裁切; 沒設就用銀行簡稱
      let iconBlob = null;
      let iconUrl = "";
      let iconGone = false;
      const iconRow = h("div", "at-icon-row");
      const iconBox = h("div", "at-icon-box");
      const iconPick = h("button", "at-btn ghost", "選擇圖片");
      iconPick.type = "button";
      const iconDel = h("button", "at-link", "拿掉圖示");
      iconDel.type = "button";
      const paintIcon = () => {
        const now = { id: a ? a.id : "", kind, name: name.value, bank: bank.value, icon: iconGone || !a ? 0 : a.icon, iconUrl };
        iconBox.replaceChildren(bankIcon(now));
        iconDel.hidden = !(now.icon || iconUrl);
      };
      iconPick.onclick = async () => {
        const file = await pickImage();
        if (!file) return;
        const blob = await cropIcon(file, kind === "card");
        if (!blob) return;
        if (iconUrl) URL.revokeObjectURL(iconUrl);
        iconBlob = blob;
        iconUrl = URL.createObjectURL(blob);
        iconGone = false;
        paintIcon();
      };
      iconDel.onclick = () => {
        if (iconUrl) URL.revokeObjectURL(iconUrl);
        iconBlob = null;
        iconUrl = "";
        iconGone = true;
        paintIcon();
      };
      name.addEventListener("input", paintIcon);
      bank.addEventListener("input", paintIcon);
      const iconSide = h("div", "at-icon-side");
      iconSide.append(iconPick, iconDel);
      iconRow.append(iconBox, iconSide);
      const iconField = h("div", "at-field");
      iconField.append(h("span", null, "圖示"), iconRow);
      body.append(iconField, field("名稱", name), bankField, last4Field, cardBox, stockBox, field("備註", note));
      const wTitle = h("div", "at-form-title");
      const wHint = h("div", "at-hint");
      body.append(wTitle, wHint);
      const rows = h("div", "at-wrows");
      const isCard = () => kind === "card";
      const addRow = (w) => {
        const r = h("div", "at-wrow");
        const cur = curSelect(w.cur);
        const date = inp("date", w.start_date);
        // 信用卡: 輸入欠款(正數), 存成負的餘額
        const shown = w.start_balance === "" ? "" : isCard() ? -w.start_balance || "" : w.start_balance;
        const bal = inp("number", shown, { step: "any" });
        r.card = isCard();
        const del = h("button", "at-x", "×");
        del.type = "button";
        del.title = "拿掉這個幣別";
        del.onclick = () => r.remove();
        r.append(cur, date, bal, del);
        r.bal = bal;
        r.read = () => ({ cur: cur.value, start_date: date.value, start_balance: isCard() ? -Math.abs(Number(bal.value || 0)) : Number(bal.value || 0) });
        rows.append(r);
      };
      (a ? a.wallets : [{ cur: "TWD", start_date: todayStr(), start_balance: "" }]).forEach(addRow);
      const more = h("button", "at-link", "+ 加一個幣別");
      more.type = "button";
      more.onclick = () => addRow({ cur: "USD", start_date: todayStr(), start_balance: "" });
      body.append(rows, more);
      function paintKind() {
        const c = isCard();
        const sk = kind === "stock";
        name.placeholder = c ? "例如 國泰 CUBE 卡" : sk ? "例如 統一證券" : "例如 薪轉戶、外幣帳戶";
        bank.placeholder = c ? "例如 國泰世華(選填)" : sk ? "例如 統一證券" : "例如 國泰世華";
        bankField.firstChild.textContent = c ? "發卡銀行" : sk ? "券商" : "銀行";
        last4Field.firstChild.textContent = c ? "卡號末四碼" : "帳號末幾碼";
        cardBox.hidden = !c;
        stockBox.hidden = !sk;
        for (const x of [wTitle, wHint, rows, more]) x.hidden = sk;
        paintIcon();
        wTitle.textContent = c ? "起始欠款" : "幣別";
        wHint.textContent = c
          ? "給一個起始日, 和那天結束時總共欠多少(含還沒出帳的, 沒有欠就填 0)。起始日當天與之前的消費不會算進去。"
          : "每個幣別給一個起始日, 和那天「結束時」的餘額。起始日當天與之前的交易不會算進去。";
        for (const r of rows.children) r.bal.placeholder = c ? "欠款" : "起始餘額";
      }
      paintKind();
      const buttons = [];
      if (a) {
        buttons.push({
          text: "刪除帳戶",
          cls: "danger",
          run: async () => {
            if (!confirm(`刪除「${a.name}」和它全部的交易紀錄? 刪除後不能復原。`)) return false;
            await api("DELETE", `/api/assets/accounts/${a.id}`);
            sel = "";
            await load();
          },
        });
      }
      buttons.push({ text: "取消", cls: "ghost" });
      buttons.push({
        text: a ? "儲存" : "新增",
        run: async () => {
          const wallets = kind === "stock" ? [] : [...rows.children].map((r) => r.read());
          const body = { kind, name: name.value, bank: bank.value, last4: last4.value, note: note.value, wallets };
          if (kind === "stock") {
            const d = Number(disc.value || 10);
            if (!(d > 0 && d <= 10)) throw new Error("手續費折數要在 0~10 之間");
            body.stock = { settle: settle.value, discount: d / 10, min_fee: Number(minFee.value || 0), min_fee_odd: Number(minOdd.value || 0) };
          }
          if (isCard()) {
            if (!sday.value || !dday.value) throw new Error("請填結帳日和繳款截止日");
            body.card = { statement_day: Number(sday.value), due_day: Number(dday.value), limit: Number(limit.value || 0) };
          }
          const r = a ? await api("PUT", `/api/assets/accounts/${a.id}`, body) : await api("POST", "/api/assets/accounts", body);
          sel = r.id;
          try {
            if (iconBlob) await api("PUT", `/api/assets/accounts/${r.id}/icon`, undefined, new File([iconBlob], "icon.png", { type: "image/png" }));
            else if (iconGone && a && a.icon) await api("DELETE", `/api/assets/accounts/${r.id}/icon`);
          } catch (e) {
            toast(`圖示沒存到: ${e.message}`, false);
          }
          if (iconUrl) URL.revokeObjectURL(iconUrl);
          await load();
          toast(a ? "已儲存" : "已新增帳戶");
        },
      });
      modal(a ? (a.kind === "card" ? "信用卡設定" : a.kind === "stock" ? "證券帳戶設定" : "帳戶設定") : "新增帳戶", body, buttons);
      if (!a) setTimeout(() => name.focus(), 50);
    }

    // ---- 交易 ----
    function editTxn(t) {
      const a = acc();
      if (!a) return;
      const body = h("div", "at-form");
      const date = inp("date", t ? t.date : todayStr());
      const dir = h("select");
      if (a.kind === "card") dir.append(new Option("消費", "out"), new Option("退款/繳款", "in"));
      else dir.append(new Option("支出", "out"), new Option("存入", "in"));
      dir.value = t && t.amount > 0 ? "in" : "out";
      const amt = inp("number", t ? Math.abs(t.amount) : "", { step: "any", min: "0", placeholder: "金額" });
      const cur = curSelect(t ? t.cur : a.wallets[0].cur, a.wallets.map((w) => w.cur));
      const desc = inp("text", t ? t.desc : "", { maxLength: 100, placeholder: "摘要" });
      const cat = catSelect(t ? t.category : "");
      const note = inp("text", t ? t.note : "", { maxLength: 200, placeholder: "選填" });
      const amtRow = h("div", "at-inline");
      amtRow.append(dir, amt, cur);
      const signed = () => (dir.value === "in" ? 1 : -1) * Number(amt.value || 0);
      const peer = peerPicker(() => ({ account: a.id, cur: cur.value, amount: signed() }));
      const peerField = field("轉帳的另一邊", peer);
      peerField.append(h("div", "at-hint", "那個帳戶已經有這筆就合成一筆轉帳; 還沒有就先幫那邊記一筆, 等那邊的截圖匯入時再合成。"));
      const showPeer = () => {
        peerField.hidden = !(catKind(cat.value) === "move" && (!t || !t.link));
        peer.refresh();
      };
      cat.addEventListener("change", showPeer);
      cur.addEventListener("change", showPeer);
      dir.addEventListener("change", showPeer);
      amt.addEventListener("input", showPeer);
      body.append(field("日期", date), field("金額", amtRow), field("摘要", desc), field("分類", cat), peerField, field("備註", note));
      showPeer();
      if (t && t.balance != null) body.append(h("div", "at-hint", `截圖上的餘額: ${money(t.balance, t.cur)}`));
      const buttons = [];
      if (t && !t.link && data.accounts.reduce((n, x) => n + x.wallets.length, 0) > 1) {
        const pb = h("button", "at-link", "這是自己帳戶之間的轉帳? 配對另一邊");
        pb.type = "button";
        pb.onclick = () => pairDialog(t);
        body.append(pb);
      }
      if (t) {
        buttons.push({
          text: "刪除",
          cls: "danger",
          run: async () => {
            if (!confirm("刪除這筆交易?")) return false;
            await api("DELETE", `/api/assets/txns/${t.id}`);
            await load();
          },
        });
      }
      buttons.push({ text: "取消", cls: "ghost" });
      buttons.push({
        text: t ? "儲存" : "新增",
        run: async () => {
          const n = Number(amt.value);
          if (!(n > 0)) throw new Error("請輸入金額");
          const b = { date: date.value, cur: cur.value, amount: dir.value === "in" ? n : -n, desc: desc.value, category: cat.value, note: note.value, balance: t ? t.balance : null };
          if (!peerField.hidden) Object.assign(b, peer.read());
          if (b.peer && b.peer_amount === 0) throw new Error("請填另一邊的金額");
          if (t) await api("PUT", `/api/assets/txns/${t.id}`, b);
          else await api("POST", `/api/assets/accounts/${a.id}/txns`, b);
          await load();
        },
      });
      modal(t ? "修改交易" : "新增一筆", body, buttons);
    }

    // ---- 轉帳 ----
    const rateOf = (cur) => (cur === "TWD" ? 1 : data && data.fx.rates[cur]);
    /**
     * 「另一邊帳戶」選單(分類是轉帳、換匯時): 那邊有對應的交易就配對, 沒有就先幫那邊建一筆
     * get() 回傳這筆的 {account, cur, amount}; 幣別不同時多一個那邊金額的欄位
     */
    function peerPicker(get, init = {}) {
      const box = h("div", "at-peer");
      const sel = h("select");
      const amt = inp("number", init.peer_amount || "", { step: "any", min: "0" });
      let touched = !!init.peer_amount;
      const fill = () => {
        const me = get();
        const keep = sel.value || (init.peer ? `${init.peer.account}|${init.peer.cur}` : "");
        sel.replaceChildren(new Option("另一邊帳戶: 之後再說", ""));
        for (const x of data.accounts) for (const w of x.wallets) if (!(x.id === me.account && w.cur === me.cur)) sel.append(new Option(`另一邊: ${x.name} · ${w.cur}`, `${x.id}|${w.cur}`));
        sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
        const oc = sel.value.split("|")[1];
        amt.hidden = !oc || oc === me.cur;
        amt.placeholder = oc ? `${oc} 金額` : "";
        if (!amt.hidden && !touched && me.amount) {
          const rf = rateOf(me.cur);
          const rt = rateOf(oc);
          if (rf && rt) amt.value = String(Math.round((Math.abs(me.amount) * rf) / rt * 100) / 100);
        }
      };
      sel.onchange = fill;
      amt.oninput = () => (touched = true);
      box.append(sel, amt);
      box.refresh = fill;
      box.read = () => {
        if (!sel.value) return { peer: null, peer_amount: null };
        const [account, cur] = sel.value.split("|");
        return { peer: { account, cur }, peer_amount: amt.hidden ? null : Number(amt.value || 0) || null };
      };
      fill();
      return box;
    }
    function walletOptions(sel, value) {
      for (const x of data.accounts) for (const w of x.wallets) sel.append(new Option(`${x.name} · ${w.cur}`, `${x.id}|${w.cur}`));
      if (value) sel.value = value;
      return sel;
    }
    async function openTransfer(link, preset = null) {
      const a = acc();
      let old = null;
      if (link) {
        try {
          old = await api("GET", `/api/assets/transfers/${link}`);
        } catch (e) {
          return toast(e.message, false);
        }
      }
      const all = data.accounts.flatMap((x) => x.wallets.map((w) => `${x.id}|${w.cur}`));
      if (all.length < 2) return toast("要有兩個帳戶(或一個帳戶有兩種幣別)才能轉帳", false);
      const body = h("div", "at-form");
      const firstBank = data.accounts.find((x) => x.kind !== "card");
      const fromDef = old ? `${old.from.account}|${old.from.cur}` : preset && firstBank ? `${firstBank.id}|TWD` : a ? `${a.id}|${a.wallets[0].cur}` : all[0];
      const from = walletOptions(h("select"), all.includes(fromDef) ? fromDef : all[0]);
      const to = walletOptions(h("select"), old ? `${old.to.account}|${old.to.cur}` : preset ? preset.to : all.find((x) => x !== fromDef));
      const date = inp("date", old ? old.date : todayStr());
      const out = inp("number", old ? old.out_amount : preset && preset.amount ? preset.amount : "", { step: "any", min: "0", placeholder: "轉出金額" });
      const inn = inp("number", old ? old.in_amount : "", { step: "any", min: "0", placeholder: "轉入金額" });
      const fee = inp("number", old && old.fee ? old.fee : "", { step: "any", min: "0", placeholder: "選填" });
      const note = inp("text", old ? old.note : "", { maxLength: 200, placeholder: "選填" });
      const rateHint = h("div", "at-hint");
      // 兩邊已經有的交易(例如先匯入了銀行截圖): 直接用, 不另外新增
      const matchBox = h("div", "at-matches");
      let found = {};
      let matchTimer = null;
      const inField = field("轉入金額", inn);
      const outField = field("轉出金額", out);
      const feeField = field("手續費(從轉出帳戶扣)", fee);
      let inTouched = !!old;
      const curOf = (v) => v.split("|")[1];
      const sync = () => {
        const fc = curOf(from.value);
        const tc = curOf(to.value);
        const same = fc === tc;
        outField.firstChild.textContent = `轉出金額(${fc})`;
        inField.firstChild.textContent = `轉入金額(${tc})`;
        feeField.firstChild.textContent = `手續費(${fc}, 從轉出帳戶扣)`;
        inField.hidden = same;
        if (same) inn.value = out.value;
        const rf = rateOf(fc);
        const rt = rateOf(tc);
        if (!same && rf && rt) {
          if (!inTouched && out.value) inn.value = String(Math.round((Number(out.value) * rf) / rt * 100) / 100);
          rateHint.textContent = `參考匯率 1 ${tc} ≈ ${Math.round((rt / rf) * 10000) / 10000} ${fc}; 轉入金額請以銀行實際的為準`;
        } else rateHint.textContent = "";
        if (!same && out.value && inn.value && Number(inn.value) > 0) rateHint.textContent += `(這筆是 1 ${tc} = ${Math.round((Number(out.value) / Number(inn.value)) * 10000) / 10000} ${fc})`;
        if (!old) {
          clearTimeout(matchTimer);
          matchTimer = setTimeout(findMatches, 250);
        }
      };
      const formBody = () => {
        const [fa, fc] = from.value.split("|");
        const [ta, tc] = to.value.split("|");
        const o = Number(out.value);
        const i = fc === tc ? o : Number(inn.value);
        return { from: { account: fa, cur: fc }, to: { account: ta, cur: tc }, date: date.value, out_amount: o, in_amount: i, fee: Number(fee.value || 0), note: note.value };
      };
      async function findMatches() {
        const b = formBody();
        if (!(b.out_amount > 0) || !(b.in_amount > 0) || from.value === to.value) {
          found = {};
          matchBox.replaceChildren();
          return;
        }
        let m;
        try {
          m = await api("POST", "/api/assets/transfers/matches", b);
        } catch {
          m = {};
        }
        // 同一筆的話保留使用者的勾選
        const prev = found;
        found = {};
        matchBox.replaceChildren();
        for (const [k, label] of [["out", "轉出"], ["in", "轉入"]]) {
          const p = m[k];
          if (!p) continue;
          found[k] = { id: p.id, use: prev[k] && prev[k].id === p.id ? prev[k].use : true };
          const row = h("label", "at-match");
          const chk = inp("checkbox");
          chk.checked = found[k].use;
          chk.onchange = () => (found[k].use = chk.checked);
          const txt = h("span");
          txt.append(h("b", null, `${p.name} 已經有 ${md(p.date)} 的 ${money(p.amount, p.cur, { plus: true })}`), document.createTextNode(`, ${label}那邊直接用這筆(不另外新增)`));
          row.append(chk, txt);
          matchBox.append(row);
        }
      }
      from.onchange = sync;
      to.onchange = sync;
      out.oninput = sync;
      inn.oninput = () => {
        inTouched = true;
        sync();
      };
      body.append(field("從", from), field("到", to), field("日期", date), outField, inField, rateHint, matchBox, feeField, field("備註", note));
      date.addEventListener("change", sync);
      if (old && old.in_date !== old.date) body.append(h("div", "at-hint", `轉入那邊的入帳日期是 ${md(old.in_date)}(會跟著日期一起移動)`));
      sync();
      const buttons = [];
      if (old) {
        buttons.push({
          text: "刪除",
          cls: "danger",
          run: async () => {
            if (!confirm("刪除這筆轉帳? 兩邊的交易都會刪除。")) return false;
            await api("DELETE", `/api/assets/transfers/${link}`);
            await load();
            toast("已刪除轉帳");
          },
        });
        buttons.push({
          text: "取消配對",
          cls: "ghost",
          run: async () => {
            if (!confirm("取消配對? 兩邊的交易都會留著, 變回一般交易。")) return false;
            await api("POST", `/api/assets/transfers/${link}/unlink`);
            await load();
          },
        });
      }
      buttons.push({ text: "取消", cls: "ghost" });
      buttons.push({
        text: old ? "儲存" : preset ? "繳款" : "轉帳",
        run: async () => {
          const b = formBody();
          const fc = b.from.cur;
          const tc = b.to.cur;
          if (!(b.out_amount > 0)) throw new Error("請輸入轉出金額");
          if (!(b.in_amount > 0)) throw new Error("請輸入轉入金額");
          if (!old) {
            if (found.out && found.out.use) b.use_out = found.out.id;
            if (found.in && found.in.use) b.use_in = found.in.id;
          }
          if (old) await api("PUT", `/api/assets/transfers/${link}`, b);
          else await api("POST", "/api/assets/transfers", b);
          await load();
          const merged = b.use_out || b.use_in ? "(用了已經有的交易)" : "";
          toast((old ? "已儲存" : preset ? "已記錄繳卡費" : fc === tc ? "已記錄轉帳" : "已記錄換匯") + merged);
        },
      });
      modal(old ? "修改轉帳" : preset ? "繳卡費" : "轉帳", body, buttons);
      if (!old) setTimeout(() => out.focus(), 50);
    }

    async function pairDialog(t) {
      let list;
      try {
        list = await api("GET", `/api/assets/txns/${t.id}/candidates`);
      } catch (e) {
        return toast(e.message, false);
      }
      const body = h("div", "at-form");
      body.append(h("div", "at-hint", `${md(t.date)} ${t.desc} ${money(t.amount, t.cur, { plus: true })}。選另一邊(其他帳戶、日期前後 5 天內、一進一出; 同幣別金額要一樣):`));
      let pick = null;
      const box = h("div", "at-pairs");
      if (!list.length) box.append(h("div", "at-none", "找不到可以配對的交易。另一邊還沒記的話, 刪掉這筆改用「轉帳」記。"));
      for (const p of list) {
        const r = h("label", "at-pair");
        const radio = inp("radio");
        radio.name = "at-pair";
        radio.onchange = () => (pick = p.id);
        r.append(radio, h("span", null, `${p.name} · ${md(p.date)}`), h("b", p.amount < 0 ? "neg" : "pos", money(Math.abs(p.amount), p.cur)));
        box.append(r);
      }
      body.append(box);
      modal("配對成轉帳", body, [
        { text: "取消", cls: "ghost" },
        {
          text: "配對",
          run: async () => {
            if (!pick) throw new Error("請選一筆");
            await api("POST", "/api/assets/pair", { a: t.id, b: pick });
            root.querySelectorAll(".at-modal").forEach((m) => m.remove());
            if (layer) layer.querySelectorAll(".at-modal").forEach((m) => m.remove());
            await load();
            toast("已配對成轉帳");
          },
        },
      ]);
    }

    function addCheckpoint() {
      const a = acc();
      if (!a) return;
      const body = h("div", "at-form");
      const card = a.kind === "card";
      body.append(h("div", "at-hint", card ? "輸入信用卡 App 上的目前總欠款(已使用額度, 不是本期應繳), 用來檢查消費有沒有漏掉或讀錯。" : "輸入網銀上看到的目前餘額, 用來檢查交易有沒有漏掉或讀錯。"));
      const cur = curSelect(a.wallets[0].cur, a.wallets.map((w) => w.cur));
      const date = inp("date", todayStr());
      const bal = inp("number", "", { step: "any", placeholder: "餘額" });
      body.append(field("幣別", cur), field("日期(那天結束時)", date), field(card ? "欠款" : "餘額", bal));
      modal(card ? "輸入目前欠款" : "輸入目前餘額", body, [
        { text: "取消", cls: "ghost" },
        {
          text: "新增",
          run: async () => {
            if (bal.value === "") throw new Error("請輸入餘額");
            const v = Number(bal.value);
            await api("POST", `/api/assets/accounts/${a.id}/checkpoints`, { cur: cur.value, date: date.value, balance: card ? -Math.abs(v) : v });
            await load();
          },
        },
      ]);
      setTimeout(() => bal.focus(), 50);
    }

    // ---- 分類設定 ----
    function editCategories() {
      const body = h("div", "at-form");
      body.append(h("div", "at-hint", "「不算收支」用在自己帳戶之間的轉帳、換匯。刪掉的分類, 用到它的交易會變成未分類。"));
      const rows = h("div", "at-crows");
      const addRow = (c) => {
        const r = h("div", "at-crow");
        const name = inp("text", c.name, { maxLength: 20, placeholder: "名稱" });
        const kind = h("select");
        for (const k of ["in", "out", "move"]) kind.append(new Option(KIND_NAME[k], k));
        kind.value = c.kind;
        const del = h("button", "at-x", "×");
        del.type = "button";
        del.onclick = () => r.remove();
        r.append(name, kind, del);
        r.read = () => ({ name: name.value.trim(), kind: kind.value });
        rows.append(r);
      };
      cats().forEach(addRow);
      const more = h("button", "at-link", "+ 新增分類");
      more.type = "button";
      more.onclick = () => {
        addRow({ name: "", kind: "out" });
        rows.lastChild.querySelector("input").focus();
      };
      body.append(rows, more);
      modal("分類設定", body, [
        { text: "取消", cls: "ghost" },
        {
          text: "儲存",
          run: async () => {
            await api("PUT", "/api/assets/categories", [...rows.children].map((r) => r.read()).filter((c) => c.name));
            await load();
            toast("已儲存分類");
          },
        },
      ]);
    }

    // ---- 匯入明細 ----
    function openImport() {
      const a = acc();
      if (!a) return;
      const ov = h("div", "at-imp");
      ov.innerHTML = `
        <header class="at-imp-head">
          <button class="at-link at-imp-close" type="button">取消</button>
          <b>匯入明細 · <span class="at-imp-acc"></span></b>
          ${mobile ? `<button class="at-btn at-imp-go" type="button" disabled>匯入</button>` : ""}
        </header>
        <div class="at-imp-body">
          <div class="at-imp-shots">
            <label class="at-pick">
              <input type="file" accept="image/*,application/pdf,.pdf" multiple hidden>
              <span>選擇截圖或 PDF</span>
              <small>${mobile ? "可以一次選多張" : "可以多選, 也可以拖進來或 Ctrl+V 貼上"}</small>
            </label>
            <div class="at-thumbs"></div>
          </div>
          <div class="at-imp-review">
            <div class="at-imp-msg">選擇網銀交易明細的截圖, 或銀行寄來的對帳單 PDF, AI 會讀出每一筆交易。檔案只用來讀取, 不會保留。</div>
            <div class="at-newcur"></div>
            <div class="at-rows"></div>
            <div class="at-cps"></div>
          </div>
        </div>
        <footer class="at-imp-foot">
          <div class="at-preview"></div>
          <button class="at-btn at-imp-go" type="button" disabled>匯入</button>
        </footer>`;
      ov.querySelector(".at-imp-acc").textContent = a.name;
      host().append(ov);
      const q = (s) => ov.querySelector(s);
      const gos = () => ov.querySelectorAll(".at-imp-go");
      /** 讀到的: {hash, file, url, status, result} */
      const shots = [];
      /** 合併後的交易列 {item, keep, why} */
      let rows = [];
      let cpRows = [];
      let newCur = {};
      let queue = Promise.resolve();
      /** 上一個解開的 PDF 密碼(同一家銀行通常一樣), 只留在這次匯入 */
      let lastPw = "";
      let previewTimer = null;
      let done = false;
      const close = () => {
        done = true;
        shots.forEach((s) => URL.revokeObjectURL(s.url));
        ov.remove();
      };
      q(".at-imp-close").onclick = () => {
        if (rows.length && !confirm("放棄這次匯入?")) return;
        close();
      };

      function addFiles(files) {
        for (let f of files) {
          // 有些系統給 PDF 的 type 是空的
          if (!f.type && /\.pdf$/i.test(f.name)) f = new File([f], f.name, { type: "application/pdf" });
          const pdf = f.type === "application/pdf";
          if (!pdf && !/^image\//.test(f.type)) continue;
          const s = { file: f, pdf, url: URL.createObjectURL(f), status: "等待中", result: null };
          shots.push(s);
          queue = queue.then(() => readShot(s));
        }
        paintThumbs();
      }
      async function readShot(s) {
        if (done) return;
        s.status = "讀取中…";
        paintThumbs();
        try {
          // 密碼放 header, 不放網址
          const hd = s.password ? { "x-pdf-password": encodeURIComponent(s.password) } : undefined;
          s.result = await api("PUT", `/api/assets/scan?account=${encodeURIComponent(a.id)}`, undefined, s.file, hd);
          s.status = s.result.already ? (s.pdf ? "這個檔案匯入過了" : "這張匯入過了") : s.result.note || `${s.result.items.length} 筆`;
          s.warn = !!(s.result.already || s.result.note);
          s.locked = false;
          gotPassword(s);
        } catch (e) {
          if (!(e.data && e.data.need_password)) gotPassword(s);
          if (e.data && e.data.need_password) {
            // 先自動試上一個解開的密碼
            if (!s.password && lastPw) {
              s.password = lastPw;
              s.auto = true;
              return readShot(s);
            }
            s.locked = true;
            s.status = s.password && !s.auto ? "密碼不對, 再試一次" : "這個 PDF 有密碼";
            s.password = "";
            s.auto = false;
          } else {
            s.status = e.message;
          }
          s.warn = true;
        }
        if (done) return;
        paintThumbs();
        merge();
      }
      function paintThumbs() {
        const box = q(".at-thumbs");
        // 正在輸入密碼時重畫, 游標要留在原本那格
        const typing = document.activeElement && document.activeElement.closest && document.activeElement.closest(".at-pw") ? [...box.children].indexOf(document.activeElement.closest(".at-thumb")) : -1;
        box.replaceChildren();
        for (const s of shots) {
          const t = h("button", "at-thumb" + (s.warn ? " warn" : ""));
          t.type = "button";
          if (s.pdf) {
            box.append(pdfThumb(s));
            continue;
          }
          const img = h("img");
          img.src = s.url;
          img.alt = "";
          t.append(img, h("span", null, s.status));
          t.onclick = () => {
            const big = h("div", "at-big");
            const im = h("img");
            im.src = s.url;
            big.append(im);
            big.onclick = () => big.remove();
            ov.append(big);
          };
          box.append(t);
        }
        if (typing >= 0) {
          const el = box.children[typing] && box.children[typing].querySelector(".at-pw input");
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        }
        const reading = shots.some((s) => s.status === "讀取中…" || s.status === "等待中");
        q(".at-imp-msg").textContent = reading ? "AI 讀取中, 每張大約 5~20 秒, PDF 會久一點…" : shots.length ? "檢查一下讀到的交易, 可以直接修改; 打勾的才會匯入。" : q(".at-imp-msg").textContent;
      }

      /** 密碼對了(後面就算 AI 出錯也是): 記下來, 其他還鎖著的 PDF 也用它試 */
      function gotPassword(s) {
        if (!s.password || s.password === lastPw) return;
        lastPw = s.password;
        for (const o of shots) {
          if (!o.locked || o.draft) continue;
          o.locked = false;
          o.warn = false;
          o.status = "等待中";
          queue = queue.then(() => readShot(o));
        }
      }

      /** PDF 的縮圖: 點了在新分頁打開; 有密碼時下面有密碼欄 */
      function pdfThumb(s) {
        const t = h("div", "at-thumb at-pdfthumb" + (s.warn ? " warn" : "") + (s.locked ? " at-locked" : ""));
        const doc = h("button", "at-pdf");
        doc.type = "button";
        doc.title = "打開 PDF";
        doc.append(h("b", null, "PDF"), h("small", null, s.file.name));
        doc.onclick = () => window.open(s.url, "_blank");
        t.append(doc, h("span", null, s.status));
        if (s.locked) {
          const f = h("form", "at-pw");
          const pw = inp("password", s.draft || "", { placeholder: "PDF 密碼", autocomplete: "off" });
          pw.oninput = () => (s.draft = pw.value);
          const go = h("button", "at-btn", "解開");
          go.type = "submit";
          f.append(pw, go, h("small", null, "銀行對帳單通常是身分證字號(英文字母大寫)或生日"));
          f.onsubmit = (e) => {
            e.preventDefault();
            if (!pw.value) return pw.focus();
            s.password = pw.value;
            s.draft = "";
            s.locked = false;
            s.warn = false;
            s.status = "等待中";
            queue = queue.then(() => readShot(s));
            paintThumbs();
          };
          t.append(f);
        }
        return t;
      }

      /** 合併每張截圖的交易: 依日期排, 同一批裡重複的(截圖重疊)只留一個 */
      function merge() {
        const old = new Map(rows.map((r) => [r.key, r]));
        const seen = new Set();
        const next = [];
        const keyOf = (it) => [it.cur, it.date, it.amount.toFixed(2), it.balance != null ? it.balance.toFixed(2) : it.desc].join("|");
        shots.forEach((s, si) => {
          if (!s.result || s.result.already) return;
          for (const it of s.result.items) {
            const key = keyOf(it);
            if (seen.has(key)) continue;
            seen.add(key);
            const prev = old.get(key);
            next.push(prev || { key, item: { ...it }, shot: si, keep: !it.dup && !it.before_start, why: it.dup ? it.dup_note || "可能重複" : it.before_start ? "起始日前" : "" });
          }
        });
        // 依日期(穩定排序: 同一天保持截圖裡的順序)
        next.sort((x, y) => (x.item.date < y.item.date ? -1 : x.item.date > y.item.date ? 1 : 0));
        rows = next;
        // 頁首餘額 → 對帳點(同幣別取最後一張的)
        const cpMap = new Map();
        for (const s of shots) if (s.result && !s.result.already) for (const b of s.result.balances) cpMap.set(b.cur, b);
        const oldCp = new Map(cpRows.map((c) => [c.cp.cur, c]));
        cpRows = [...cpMap.values()].map((b) => oldCp.get(b.cur) || { cp: { ...b }, keep: true });
        // 帳戶還沒有的幣別
        const have = new Set(a.wallets.map((w) => w.cur));
        const curs = new Set([...rows.map((r) => r.item.cur), ...cpRows.map((c) => c.cp.cur)].filter((c) => !have.has(c)));
        for (const c of curs) {
          if (newCur[c]) continue;
          const first = rows.find((r) => r.item.cur === c);
          const start = first && first.item.balance != null ? first.item.balance - first.item.amount : 0;
          newCur[c] = { add: true, start: Math.round(start * 100) / 100 };
        }
        paintRows();
      }

      function paintRows() {
        const box = q(".at-rows");
        box.replaceChildren();
        const have = new Set(a.wallets.map((w) => w.cur));
        // 新幣別
        const nc = q(".at-newcur");
        nc.replaceChildren();
        for (const [c, v] of Object.entries(newCur)) {
          const r = h("label", "at-nc");
          const chk = inp("checkbox");
          chk.checked = v.add;
          chk.onchange = () => {
            v.add = chk.checked;
            paintRows();
          };
          const st = inp("number", v.start, { step: "any" });
          st.oninput = () => {
            v.start = Number(st.value || 0);
            schedulePreview();
          };
          r.append(chk, h("span", null, `截圖裡有 ${c}, 帳戶還沒有這個幣別。加入, 起始餘額`), st);
          nc.append(r);
        }
        if (rows.length) {
          const head = h("div", "at-row at-row-head");
          head.append(h("span"), h("span", null, "日期"), h("span", null, "摘要"), h("span", null, "分類"), h("span", null, "金額"), h("span", null, "截圖餘額"));
          box.append(head);
        }
        for (const r of rows) {
          const it = r.item;
          const usable = have.has(it.cur) || (newCur[it.cur] && newCur[it.cur].add);
          const row = h("div", "at-row" + (r.keep && usable ? "" : " off"));
          const chk = inp("checkbox");
          chk.checked = r.keep && usable;
          chk.disabled = !usable;
          chk.onchange = () => {
            r.keep = chk.checked;
            row.classList.toggle("off", !r.keep);
            schedulePreview();
          };
          const date = inp("date", it.date);
          date.onchange = () => {
            it.date = date.value;
            schedulePreview();
          };
          const descWrap = h("div", "at-desc");
          const desc = inp("text", it.desc, { maxLength: 100 });
          desc.oninput = () => (it.desc = desc.value);
          descWrap.append(desc);
          if (r.why) descWrap.append(h("em", null, r.why));
          const cat = catSelect(it.category);
          let picker = null;
          const showPicker = () => {
            const move = catKind(it.category) === "move" && !r.why;
            if (move && !picker) {
              picker = peerPicker(() => ({ account: a.id, cur: it.cur, amount: it.amount }), it);
              const sync = () => Object.assign(it, picker.read());
              picker.addEventListener("change", sync);
              picker.addEventListener("input", sync);
              descWrap.append(picker);
              sync();
            } else if (!move && picker) {
              picker.remove();
              picker = null;
              it.peer = null;
              it.peer_amount = null;
            }
          };
          cat.onchange = () => {
            it.category = cat.value;
            showPicker();
          };
          const amt = inp("number", it.amount, { step: "any" });
          amt.className = it.amount < 0 ? "neg" : "pos";
          amt.oninput = () => {
            it.amount = Number(amt.value || 0);
            amt.className = it.amount < 0 ? "neg" : "pos";
            schedulePreview();
          };
          const bal = h("span", "at-bal", it.balance != null ? money(it.balance, "") : "—");
          if (it.cur !== a.wallets[0].cur || a.wallets.length > 1) bal.textContent += ` ${it.cur}`;
          row.append(chk, date, descWrap, cat, amt, bal);
          box.append(row);
          showPicker();
        }
        // 對帳點
        const cpBox = q(".at-cps");
        cpBox.replaceChildren();
        for (const c of cpRows) {
          const r = h("label", "at-cprow");
          const chk = inp("checkbox");
          chk.checked = c.keep;
          chk.onchange = () => {
            c.keep = chk.checked;
            schedulePreview();
          };
          const d = inp("date", c.cp.date);
          d.onchange = () => {
            c.cp.date = d.value;
            schedulePreview();
          };
          r.append(chk, h("span", null, a.kind === "card" ? `截圖上的目前欠款 ${money(-c.cp.balance, c.cp.cur)}, 用來對帳(日期):` : `截圖頁首的餘額 ${money(c.cp.balance, c.cp.cur)}, 當作這天結束時的餘額來對帳:`), d);
          cpBox.append(r);
        }
        const hasBal = rows.some((r) => r.item.balance != null) || cpRows.length;
        if (rows.length && !hasBal) cpBox.append(h("div", "at-hint", "截圖上沒有餘額, 沒辦法自動對帳。匯入後可以按「輸入目前餘額」檢查。"));
        schedulePreview();
      }

      function request() {
        const have = new Set(a.wallets.map((w) => w.cur));
        const ok = (c) => have.has(c) || (newCur[c] && newCur[c].add);
        const txns = rows.filter((r) => r.keep && ok(r.item.cur)).map((r) => ({ date: r.item.date, cur: r.item.cur, amount: r.item.amount, desc: r.item.desc, category: r.item.category, balance: r.item.balance, peer: r.item.peer || null, peer_amount: r.item.peer_amount || null }));
        return {
          account: a.id,
          hashes: shots.filter((s) => s.result && !s.result.already).map((s) => s.result.hash),
          txns,
          checkpoints: cpRows.filter((c) => c.keep && ok(c.cp.cur)).map((c) => c.cp),
          // 重複的不匯入, 但截圖上的餘額補到原本那筆(轉帳的那筆也改成銀行的入帳日期)
          updates: rows.filter((r) => !r.keep && r.item.match_id).map((r) => ({ id: r.item.match_id, balance: r.item.balance, date: r.item.date })),
          new_wallets: Object.entries(newCur)
            .filter(([, v]) => v.add)
            .map(([c, v]) => ({ cur: c, start_date: "", start_balance: v.start })),
        };
      }
      function schedulePreview() {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(runPreview, 300);
      }
      async function runPreview() {
        const req = request();
        // 要合併的: 已經有的那筆(例如先幫這邊記的轉帳)補上截圖的餘額、入帳日期
        const merges = rows.filter((r) => !r.keep && r.item.match_id && (r.item.balance != null || r.item.dup_note === "已經用轉帳記過")).length;
        const nothing = !req.txns.length && !req.checkpoints.length && !merges;
        for (const go of gos()) {
          go.disabled = nothing;
          go.textContent = req.txns.length ? `匯入 ${req.txns.length} 筆` : merges ? `合併 ${merges} 筆` : "匯入";
        }
        const box = q(".at-preview");
        if (nothing) {
          box.replaceChildren();
          return;
        }
        try {
          const r = await api("POST", "/api/assets/preview", req);
          if (done) return;
          box.replaceChildren();
          for (const w of r.wallets) {
            const line = h("div", "at-pv" + (w.issue ? " bad" : ""));
            const card = a.kind === "card";
            const sg = card ? -1 : 1;
            line.append(h("b", null, card ? `匯入後${owedText(-w.balance, w.cur)}` : `匯入後 ${money(w.balance, w.cur)}`));
            if (w.issue) {
              const i = w.issue;
              line.append(h("span", null, `對帳不符: ${md(i.date)} 截圖顯示${card ? "欠" : ""} ${money(sg * i.shown, "")}, 算出來是 ${money(sg * i.expected, "")}(差 ${money(sg * (i.shown - i.expected), "", { plus: true })})。可能讀錯數字, 或中間漏了交易。`));
            } else if (w.checked) {
              line.append(h("span", null, `${w.checked} 個餘額都對得上`));
            }
            box.append(line);
          }
        } catch (e) {
          box.replaceChildren(h("div", "at-pv bad", e.message));
        }
      }
      const doImport = async () => {
        const req = request();
        gos().forEach((g) => (g.disabled = true));
        try {
          const r = await api("POST", "/api/assets/import", req);
          close();
          await load();
          toast(r.added ? `已匯入 ${r.added} 筆` : "已合併");
        } catch (e) {
          toast(e.message, false);
          gos().forEach((g) => (g.disabled = false));
        }
      };
      gos().forEach((g) => (g.onclick = doImport));
      const fileIn = q(".at-pick input");
      fileIn.onchange = () => {
        addFiles([...fileIn.files]);
        fileIn.value = "";
      };
      ov.addEventListener("dragover", (e) => e.preventDefault());
      ov.addEventListener("drop", (e) => {
        e.preventDefault();
        addFiles([...e.dataTransfer.files]);
      });
      ov.addEventListener("paste", (e) => {
        const fs = [...(e.clipboardData?.files || [])];
        if (fs.length) addFiles(fs);
      });
      ov.tabIndex = -1;
      ov.focus();
      if (mobile) fileIn.click();
    }

    // ---- 證券帳戶 ----
    const estFee = (info, n, p) => Math.max(Math.floor(n * p * 0.001425 * (info.discount || 1)), n < 1000 || n % 1000 ? info.min_fee_odd ?? 1 : info.min_fee ?? 20);
    const estTax = (code, n, p) => Math.floor(n * p * (String(code).startsWith("00") ? 0.001 : 0.003));
    const lotsText = (n) => (!n ? "" : n % 1000 === 0 ? `= ${n / 1000} 張` : n > 1000 ? `= ${Math.floor(n / 1000)} 張 ${n % 1000} 股` : "零股");
    function quoteNote(sv) {
      if (data.quote_error && sv.missing && sv.missing.length) return "抓不到報價";
      if (sv.missing && sv.missing.length) return data.quotes_pending ? "報價讀取中…" : `${sv.missing.join("、")} 沒有報價`;
      if (!sv.quote_time) return "";
      const [d, t] = sv.quote_time.split(" ");
      return data.market_open && d === todayStr() ? `盤中 ${t}` : `收盤 ${md(d)}`;
    }

    function paintStock(a) {
      const box = $(".at-stockd");
      box.replaceChildren();
      const sv = a.stock_view || { value: 0, cost: 0, pnl: 0, pnl_pct: 0, day: 0, realized: 0, dividends: 0, holdings: [], missing: [] };
      const sum = h("div", "at-cardsum at-ssum");
      const item = (label, value, sub, cls = "") => {
        const d = h("div", "at-cs");
        d.append(h("span", null, label), h("b", cls, value));
        if (sub) d.append(h("small", null, sub));
        sum.append(d);
      };
      item("市值", money(int(sv.value), "TWD"), `成本 ${money(int(sv.cost), "")}`);
      item("未實現損益", money(int(sv.pnl), "", { plus: true }), pct(sv.pnl_pct), upDown(sv.pnl));
      item("今日損益", money(int(sv.day), "", { plus: true }), quoteNote(sv), upDown(sv.day));
      item("已實現損益", money(int(sv.realized), "", { plus: true }), sv.rebates > 0 ? `含手續費退款 ${money(int(sv.rebates), "")}` : "扣掉手續費、稅", upDown(sv.realized));
      item("現金股利", money(int(sv.dividends), ""), "全部合計");
      box.append(sum);
      const act = h("div", "at-sactions");
      const imp = h("button", "at-btn", "匯入明細");
      imp.type = "button";
      imp.onclick = () => openStockImport(a);
      const add = h("button", "at-btn ghost", "新增交易");
      add.type = "button";
      add.onclick = () => editTrade(null, stockCode ? { code: stockCode } : {});
      act.append(imp, add);
      box.append(act);

      // 持股
      box.append(h("h3", "at-sec", "持股"));
      const hl = h("div", "at-hlist");
      for (const x of sv.holdings) {
        const r = h("button", "at-h" + (stockCode === x.code ? " on" : ""));
        r.type = "button";
        const l = h("div", "at-h-l");
        const nm = h("div", "at-h-name");
        nm.append(h("b", null, x.name || x.code), h("span", null, x.code));
        l.append(nm, h("small", null, `${shares(x.shares)} · 均價 ${money(x.avg, "")}`));
        const rt = h("div", "at-h-r");
        rt.append(h("b", null, money(int(x.value), "")), h("small", upDown(x.pnl), `${money(int(x.pnl), "", { plus: true })} (${pct(x.pnl_pct)})`));
        if (x.price != null) {
          const ch = x.prev != null ? x.price - x.prev : 0;
          rt.append(h("small", upDown(ch), `${money(x.price, "")} ${ch > 0 ? "▲" : ch < 0 ? "▼" : ""}${ch ? money(Math.abs(ch), "") : ""}`));
        }
        r.append(l, rt);
        r.onclick = () => {
          stockCode = stockCode === x.code ? "" : x.code;
          paintStock(a);
        };
        hl.append(r);
      }
      if (!sv.holdings.length) hl.append(h("div", "at-none", trades.length ? "目前沒有持股" : "還沒有記錄。可以匯入券商 App 的「庫存」截圖當起點, 或匯入「成交回報、對帳單」截圖。"));
      box.append(hl);

      // 交易紀錄
      const head = h("div", "at-sec-row");
      head.append(h("h3", "at-sec", "交易紀錄"));
      if (stockCode) {
        const chip = h("button", "at-chip", `${stockCode} ×`);
        chip.type = "button";
        chip.title = "看全部";
        chip.onclick = () => {
          stockCode = "";
          paintStock(a);
        };
        head.append(chip);
      }
      box.append(head);
      const list = h("div", "at-slist");
      const shown = trades.filter((t) => !stockCode || t.code === stockCode);
      if (sortAsc) shown.reverse();
      for (const t of shown) {
        const r = h("button", "at-t");
        r.type = "button";
        const mid = h("div", "at-tmid");
        mid.append(h("span", "at-tdesc", `${SIDE_NAME[t.side] || t.side} ${t.name || t.code}`.trim()));
        const tags = h("div", "at-ttags");
        if (t.code) tags.append(h("span", `at-tag side-${t.side}`, t.code));
        if (t.side === "buy" || t.side === "sell") tags.append(h("span", "at-tnote", `${shares(t.shares)} @ ${money(t.price, "")}`));
        else if (t.side === "init") tags.append(h("span", "at-tnote", `${shares(t.shares)} · 均價 ${money(t.price, "")}`));
        else if (t.side === "stock_div") tags.append(h("span", "at-tnote", `+${shares(t.shares)}`));
        if (t.fee || t.tax) tags.append(h("span", "at-tnote", `手續費 ${money(t.fee, "")}${t.tax ? ` · 稅 ${money(t.tax, "")}` : ""}`));
        if (t.note) tags.append(h("span", "at-tnote", t.note));
        mid.append(tags);
        const right = h("div", "at-tright");
        if (t.side === "init") right.append(h("b", null, money(t.cost, "")));
        else if (t.side === "stock_div") right.append(h("b", null, "—"));
        else right.append(h("b", null, money(t.amount, "", { plus: true })));
        if (t.realized != null) right.append(h("small", upDown(t.realized), `損益 ${money(t.realized, "", { plus: true })}`));
        r.append(h("span", "at-tdate", md(t.date)), mid, right);
        r.onclick = () => editTrade(t);
        list.append(r);
      }
      if (!shown.length) list.append(h("div", "at-none", "還沒有交易"));
      box.append(list);
    }

    function editTrade(t, preset = {}) {
      const a = acc();
      if (!a) return;
      const info = a.stock || { discount: 1, min_fee: 20, min_fee_odd: 1 };
      let side = t ? t.side : preset.side || "buy";
      const body = h("div", "at-form");
      const seg = h("div", "at-seg at-kind at-sides");
      for (const k of ["buy", "sell", "cash_div", "stock_div", "rebate", "init"]) {
        const b = h("button", k === side ? "on" : "", { buy: "買進", sell: "賣出", cash_div: "股利", stock_div: "配股", rebate: "手續費退款", init: "初始持股" }[k]);
        b.type = "button";
        b.onclick = () => {
          side = k;
          seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
          paintSideFields();
        };
        seg.append(b);
      }
      const date = inp("date", t ? t.date : todayStr());
      const code = inp("text", t ? t.code : preset.code || "", { placeholder: "例如 2330、0050", maxLength: 8 });
      code.autocapitalize = "characters";
      let nameVal = t ? t.name : "";
      const nameEl = h("small", "at-hint", nameVal);
      const sh = inp("number", t && t.shares ? t.shares : "", { min: "1", step: "1", inputMode: "numeric", placeholder: "股數(1 張 = 1000 股)" });
      const lots = h("small", "at-hint");
      const price = inp("number", t && t.price ? t.price : "", { step: "any", min: "0", inputMode: "decimal" });
      const fee = inp("number", t ? t.fee : "", { step: "any", min: "0", inputMode: "decimal" });
      const tax = inp("number", t ? t.tax : "", { step: "any", min: "0", inputMode: "decimal" });
      const amount = inp("number", t && (t.side === "cash_div" || t.side === "rebate") ? t.amount : "", { step: "any", min: "0", inputMode: "decimal", placeholder: "實際入帳金額" });
      const cost = inp("number", t && t.side === "init" ? t.cost : "", { step: "any", min: "0", inputMode: "decimal", placeholder: "沒填就用 股數 × 均價" });
      const note = inp("text", t ? t.note : "", { placeholder: "選填", maxLength: 200 });
      const total = h("div", "at-ttotal");
      let feeTouched = !!t;
      let taxTouched = !!t;
      fee.addEventListener("input", () => (feeTouched = true));
      tax.addEventListener("input", () => (taxTouched = true));
      const fDate = field("成交日", date);
      const fCode = field("股票代號", code);
      fCode.append(nameEl);
      const fSh = field("股數", sh);
      fSh.append(lots);
      const fPrice = field("成交價", price);
      const fFees = h("div", "at-inline");
      const fFee = field("手續費", fee);
      const fTax = field("交易稅", tax);
      fFees.append(fFee, fTax);
      const fAmount = field("股利金額", amount);
      const rebHint = h("div", "at-hint", "月退: 下單時照原價收手續費, 之後每月退回。記在這裡會算進已實現損益(銀行帳戶那筆入帳照樣從銀行明細匯入)。備註可以寫是哪個月的。");
      const fCost = field("總成本", cost);
      if (!t) body.append(seg);
      body.append(fDate, fCode, fSh, fPrice, fFees, fAmount, rebHint, fCost, field("備註", note), total);
      function recalc() {
        const n = Number(sh.value) || 0;
        const p = Number(price.value) || 0;
        const v = Math.round(n * p);
        lots.textContent = lotsText(n);
        if (side === "buy" || side === "sell") {
          if (!feeTouched) fee.value = n && p ? estFee(info, n, p) : "";
          if (!taxTouched) tax.value = side === "sell" && n && p ? estTax(code.value.trim(), n, p) : "";
          const f = Number(fee.value) || 0;
          const x = Number(tax.value) || 0;
          total.textContent = n && p ? (side === "buy" ? `應付 ${money(v + f, "TWD")}` : `應收 ${money(v - f - x, "TWD")}`) + `(成交金額 ${money(v, "")})` : "";
        } else if (side === "init") {
          const c = Number(cost.value) || v;
          total.textContent = n && c ? `成本 ${money(c, "TWD")} · 均價 ${money(c / n, "")}` : "";
        } else total.textContent = "";
      }
      function paintSideFields() {
        const trade = side === "buy" || side === "sell";
        const reb = side === "rebate";
        fDate.firstChild.textContent = side === "cash_div" ? "發放日" : reb ? "入帳日" : side === "init" ? "開始記錄的日期" : side === "stock_div" ? "配股日" : "成交日";
        fCode.hidden = reb;
        rebHint.hidden = !reb;
        fSh.hidden = side === "cash_div" || reb;
        fPrice.hidden = !(trade || side === "init");
        fPrice.firstChild.textContent = side === "init" ? "成本均價" : "成交價";
        fFees.hidden = !trade;
        fTax.hidden = side !== "sell";
        fAmount.hidden = side !== "cash_div" && !reb;
        fAmount.firstChild.textContent = reb ? "退款金額" : "股利金額";
        fCost.hidden = side !== "init";
        recalc();
      }
      for (const x of [sh, price, fee, tax, cost]) x.addEventListener("input", recalc);
      // 代號: 查名稱與現價
      let lookTimer = 0;
      let lookSeq = 0;
      const look = async () => {
        const c = code.value.trim().toUpperCase();
        if (c.length < 4) return;
        const my = ++lookSeq;
        nameEl.textContent = "查詢中…";
        try {
          const j = await api("GET", `/api/assets/stock/${a.id}/lookup?${new URLSearchParams({ code: c })}`);
          if (my !== lookSeq) return;
          nameVal = j.quote.name;
          nameEl.textContent = `${j.quote.name} · ${j.quote.market === "otc" ? "上櫃" : "上市"} · 現價 ${money(j.quote.price, "")}`;
          if (!price.value && (side === "buy" || side === "sell" || side === "init")) price.value = j.quote.price;
          recalc();
        } catch (e) {
          if (my !== lookSeq) return;
          nameVal = "";
          nameEl.textContent = e.message;
        }
      };
      code.addEventListener("input", () => {
        clearTimeout(lookTimer);
        nameVal = "";
        lookTimer = setTimeout(look, 500);
      });
      paintSideFields();
      const buttons = [];
      if (t) {
        buttons.push({
          text: "刪除",
          cls: "danger",
          run: async () => {
            if (!confirm("刪除這筆交易?")) return false;
            await api("DELETE", `/api/assets/trades/${t.id}`);
            await load();
            toast("已刪除");
          },
        });
      }
      buttons.push({ text: "取消", cls: "ghost" });
      buttons.push({
        text: t ? "儲存" : "新增",
        run: async () => {
          const b = { date: date.value, code: code.value.trim().toUpperCase(), name: nameVal, side, note: note.value };
          if (side === "rebate") b.code = "";
          else if (!b.code) throw new Error("請輸入股票代號");
          if (side !== "cash_div") b.shares = Number(sh.value) || 0;
          if (side === "buy" || side === "sell" || side === "init") b.price = Number(price.value) || 0;
          if (side === "buy" || side === "sell") {
            b.fee = Number(fee.value) || 0;
            b.tax = side === "sell" ? Number(tax.value) || 0 : 0;
          }
          if (side === "cash_div" || side === "rebate") b.amount = Number(amount.value) || 0;
          if (side === "init" && cost.value) b.cost = Number(cost.value);
          if (t) await api("PUT", `/api/assets/trades/${t.id}`, b);
          else await api("POST", `/api/assets/stock/${a.id}/trades`, { trades: [b] });
          await load();
          toast(t ? "已儲存" : "已新增");
        },
      });
      modal(t ? [SIDE_NAME[t.side], t.name || t.code].filter(Boolean).join(" · ") : "新增交易", body, buttons);
      if (!t && !code.value) code.focus();
      if (code.value && !nameVal) look();
    }

    // 券商截圖: 成交、股利、庫存
    function openStockImport(a) {
      const f = h("input");
      f.type = "file";
      f.accept = "image/*";
      f.multiple = true;
      f.onchange = () => f.files.length && runStockImport(a, [...f.files]);
      f.click();
    }
    async function runStockImport(a, files) {
      const body = h("div", "at-form at-simp");
      const status = h("div", "at-hint", "AI 讀取中…");
      body.append(status);
      let ready = false;
      const items = [];
      const holds = [];
      const hashes = [];
      const m = modal("匯入券商截圖", body, [
        { text: "取消", cls: "ghost" },
        {
          text: "匯入",
          run: async () => {
            if (!ready) return false;
            const list = items.filter((x) => x.chk.checked).map((x) => x.t);
            if (initChk && initChk.checked) for (const x of holds) list.push({ date: initDate.value, code: x.code, name: x.name, side: "init", shares: x.shares, price: x.avg, cost: x.cost || undefined });
            if (!list.length) throw new Error("沒有勾選要匯入的");
            const r = await api("POST", `/api/assets/stock/${a.id}/trades`, { trades: list, hashes, src: "scan" });
            await load();
            toast(`已匯入 ${r.length} 筆`);
          },
        },
      ]);
      const go = m.bg.querySelector(".at-dialog-foot .at-btn:last-child");
      go.disabled = true;
      let initChk = null;
      let initDate = null;
      const notes = [];
      for (let i = 0; i < files.length; i++) {
        status.textContent = `AI 讀取中… ${i + 1}/${files.length}`;
        try {
          const r = await api("PUT", `/api/assets/stock/${a.id}/scan`, undefined, files[i]);
          if (r.already) notes.push(`第 ${i + 1} 張匯入過了`);
          if (r.note) notes.push(`第 ${i + 1} 張: ${r.note}`);
          hashes.push(r.hash);
          for (const t of r.trades) {
            // 多張截圖重疊: 一樣的只留一筆
            const k = JSON.stringify([t.date, t.code, t.side, t.shares, t.price, t.amount]);
            if (items.some((x) => x.k === k)) continue;
            items.push({ k, t: { date: t.date, code: t.code, name: t.name, side: t.side, shares: t.shares, price: t.price, fee: t.fee, tax: t.tax, amount: t.amount, cost: t.cost, note: t.note }, dup: t.dup, est: t.estimated });
          }
          for (const x of r.holdings) if (!holds.some((y) => y.code === x.code)) holds.push(x);
        } catch (e) {
          notes.push(`第 ${i + 1} 張: ${e.message}`);
        }
        if (!m.bg.isConnected) return;
      }
      status.textContent = notes.join("\n");
      status.hidden = !notes.length;
      items.sort((x, y) => (x.t.date < y.t.date ? -1 : x.t.date > y.t.date ? 1 : 0));
      if (items.length) {
        body.append(h("div", "at-form-title", `交易 ${items.length} 筆`));
        const box = h("div", "at-simp-list");
        for (const x of items) {
          const t = x.t;
          const row = h("label", "at-simp-row" + (x.dup ? " dup" : ""));
          x.chk = h("input");
          x.chk.type = "checkbox";
          x.chk.checked = !x.dup;
          const mid = h("div", "at-tmid");
          mid.append(h("span", "at-tdesc", `${md(t.date)} ${SIDE_NAME[t.side]} ${t.name || t.code}`.trim()));
          const tags = h("div", "at-ttags");
          if (t.code) tags.append(h("span", "at-tag", t.code));
          if (t.note) tags.append(h("span", "at-tnote", t.note));
          if (t.side === "buy" || t.side === "sell") tags.append(h("span", "at-tnote", `${shares(t.shares)} @ ${money(t.price, "")} · 手續費 ${money(t.fee, "")}${t.tax ? ` · 稅 ${money(t.tax, "")}` : ""}`));
          if (t.side === "stock_div") tags.append(h("span", "at-tnote", `+${shares(t.shares)}`));
          if (x.est) tags.append(h("span", "at-tag wait", "手續費、稅是估的"));
          if (x.dup) tags.append(h("span", "at-tag", "已經有了"));
          mid.append(tags);
          const amt = t.amount != null ? (t.side === "buy" ? -t.amount : t.amount) : t.side === "buy" ? -(Math.round(t.shares * t.price) + t.fee) : t.side === "sell" ? Math.round(t.shares * t.price) - t.fee - t.tax : null;
          row.append(x.chk, mid, h("b", amt == null ? null : amt < 0 ? "neg" : "pos", amt == null ? "" : money(Math.abs(amt), "")));
          box.append(row);
        }
        body.append(box);
      }
      if (holds.length) {
        body.append(h("div", "at-form-title", "庫存"));
        const box = h("div", "at-simp-list");
        for (const x of holds) {
          const ok = Math.abs(x.have - x.shares) < 1e-9;
          const row = h("div", "at-simp-row");
          const mid = h("div", "at-tmid");
          mid.append(h("span", "at-tdesc", `${x.name || x.code} ${x.code}`));
          mid.append(h("small", "at-tnote", `截圖 ${shares(x.shares)} · 均價 ${money(x.avg, "")}${trades.length ? ` · 記錄 ${shares(x.have)}` : ""}`));
          row.append(mid);
          if (trades.length) row.append(h("b", ok ? "at-ok" : "neg", ok ? "✓ 相符" : "不符"));
          box.append(row);
        }
        body.append(box);
        if (!trades.length) {
          const r = h("label", "at-check");
          initChk = h("input");
          initChk.type = "checkbox";
          initChk.checked = !items.length;
          initDate = inp("date", todayStr());
          r.append(initChk, h("span", null, "用這些庫存當起點(初始持股), 日期:"), initDate);
          body.append(r, h("div", "at-hint", "之前的買賣不用補; 之後的成交再匯入成交回報或對帳單。"));
        } else if (holds.some((x) => Math.abs(x.have - x.shares) > 1e-9)) {
          body.append(h("div", "at-hint", "記錄和庫存不符: 可能有成交還沒匯入, 或是配股、減資沒記到。"));
        }
      }
      if (!items.length && !holds.length && !notes.length) {
        status.hidden = false;
        status.textContent = "沒有讀到東西";
      }
      ready = true;
      go.disabled = false;
    }

    // ---- 畫面 ----
    // ---- 帳戶清單拖拉排序(同一組內): 手機長按後拖, 滑鼠直接拖 ----
    let drag = null;
    let dragDone = false;
    function dragStart(e, b) {
      if (e.button !== 0 || drag) return;
      const touch = e.pointerType !== "mouse";
      const d = { b, id: e.pointerId, x: e.clientX, y: e.clientY, active: false, timer: 0, touch };
      drag = d;
      dragDone = false;
      if (touch) d.timer = setTimeout(() => drag === d && activate(d), 380);
      window.addEventListener("pointermove", dragMove);
      window.addEventListener("pointerup", dragEnd);
      window.addEventListener("pointercancel", dragEnd);
    }
    function scroller() {
      return mobile ? root : $(".at-side");
    }
    function activate(d) {
      d.active = true;
      d.sc = scroller();
      d.scroll0 = d.sc.scrollTop;
      d.top0 = d.b.offsetTop;
      d.y0 = d.y;
      d.b.classList.add("at-dragging");
      root.classList.add("at-sorting");
      try {
        d.b.setPointerCapture(d.id);
      } catch {}
      if (navigator.vibrate) navigator.vibrate(12);
      const tick = () => {
        if (drag !== d) return;
        const r = d.sc.getBoundingClientRect();
        const edge = 48;
        const v = d.y < r.top + edge ? -Math.ceil((r.top + edge - d.y) / 6) : d.y > r.bottom - edge ? Math.ceil((d.y - r.bottom + edge) / 6) : 0;
        if (v) {
          d.sc.scrollTop += v;
          place(d);
        }
        d.raf = requestAnimationFrame(tick);
      };
      d.raf = requestAnimationFrame(tick);
    }
    // 跟著手指移動; 越過鄰居的中線就跟它交換
    function place(d) {
      const b = d.b;
      const top = d.top0 + d.y - d.y0 + (d.sc.scrollTop - d.scroll0);
      const mid = top + b.offsetHeight / 2;
      const sameGroup = (x) => x && x.classList.contains("at-acc") && x.dataset.group === b.dataset.group;
      for (;;) {
        const prev = b.previousElementSibling;
        const next = b.nextElementSibling;
        if (sameGroup(prev) && mid < prev.offsetTop + prev.offsetHeight / 2) b.parentNode.insertBefore(b, prev);
        else if (sameGroup(next) && mid > next.offsetTop + next.offsetHeight / 2) b.parentNode.insertBefore(next, b);
        else break;
      }
      b.style.transform = `translateY(${top - b.offsetTop}px)`;
    }
    function dragMove(e) {
      const d = drag;
      if (!d || e.pointerId !== d.id) return;
      if (!d.active) {
        const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
        if (d.touch) {
          // 長按前就移動 = 捲動, 不排序
          if (moved > 8) dragEnd(e);
          return;
        }
        if (Math.abs(e.clientY - d.y) < 6) return;
        activate(d);
      }
      d.y = e.clientY;
      place(d);
    }
    async function dragEnd(e) {
      const d = drag;
      if (!d || (e && e.pointerId !== d.id)) return;
      drag = null;
      clearTimeout(d.timer);
      cancelAnimationFrame(d.raf);
      window.removeEventListener("pointermove", dragMove);
      window.removeEventListener("pointerup", dragEnd);
      window.removeEventListener("pointercancel", dragEnd);
      if (!d.active) return;
      dragDone = true;
      setTimeout(() => (dragDone = false), 0);
      d.b.classList.remove("at-dragging");
      d.b.style.transform = "";
      root.classList.remove("at-sorting");
      const ids = [...$(".at-accs").querySelectorAll(".at-acc")].map((x) => x.dataset.id);
      const before = data.accounts.map((a) => a.id).join();
      if (ids.join() === before) return;
      data.accounts.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
      try {
        await api("PUT", "/api/assets/accounts/order", ids);
      } catch (err) {
        toast(err.message, false);
        load().catch(() => {});
      }
    }
    // 長按時不要跳出選單或選字; 拖的時候不要捲動頁面
    $(".at-accs").addEventListener("contextmenu", (e) => drag && e.preventDefault());
    $(".at-accs").addEventListener("touchmove", (e) => drag && drag.active && e.cancelable && e.preventDefault(), { passive: false });

    function paintSide() {
      if (drag && drag.active) return;
      fillMoney($(".at-total-num"), data ? money(data.total_twd, "TWD") : "—");
      const fx = data ? data.fx : null;
      $(".at-fx").textContent = fx && fx.date ? `匯率 ${fx.date}${data.missing_rate ? " · 有幣別沒有匯率" : ""}` : data && data.accounts.some((a) => a.views.some((v) => v.cur !== "TWD")) ? "匯率更新中…" : "";
      const debt = $(".at-debt");
      debt.hidden = !(data && data.debt_twd > 0);
      if (data) debt.textContent = `負債 ${money(data.debt_twd, "TWD")}(已扣掉)`;
      const box = $(".at-accs");
      box.replaceChildren();
      const list = data ? data.accounts : [];
      const groupOf = (a) => (a.kind === "card" || a.kind === "stock" ? a.kind : "bank");
      const groups = new Set(list.map(groupOf));
      for (const [kind, title] of [["bank", "銀行帳戶"], ["card", "信用卡"], ["stock", "證券"]]) {
        const group = list.filter((a) => groupOf(a) === kind);
        if (!group.length) continue;
        if (groups.size > 1) box.append(h("div", "at-group", title));
        for (const a of group) {
          const b = h("button", "at-acc" + (a.id === sel && view === "account" ? " on" : ""));
          b.type = "button";
          const top = h("div", "at-acc-top");
          top.append(h("b", null, a.name));
          if (a.views.some((v) => v.issue)) top.append(h("span", "at-badge", "對帳不符"));
          const cv = a.card_view;
          if (cv && cv.remaining > 0 && cv.days_left <= 7) top.append(h("span", "at-badge", cv.days_left < 0 ? "逾期" : "快到期"));
          // 左邊: 名稱與銀行; 右邊: 餘額(電腦上排成一欄, 手機上左右兩邊)
          const left = h("div", "at-acc-l");
          const right = h("div", "at-acc-r");
          left.append(top);
          const sub = [a.bank, a.last4 ? `末 ${a.last4}` : ""].filter(Boolean).join(" · ");
          if (sub) left.append(h("small", null, sub));
          const sv = a.stock_view;
          if (sv) {
            right.append(h("div", "at-acc-bal", money(int(sv.value), "TWD")));
            if (sv.cost > 0) right.append(h("small", upDown(sv.pnl), `${money(int(sv.pnl), "", { plus: true })} (${pct(sv.pnl_pct)})`));
          } else if (cv) {
            right.append(h("div", "at-acc-bal", owedText(cv.owed, cv.cur)));
            right.append(h("small", null, cv.remaining > 0 ? `${md(cv.due_date)} 前繳 ${money(cv.remaining, "")}` : cv.statement_owed > 0 ? "上期已繳清" : "沒有待繳"));
          } else {
            for (const v of a.views) right.append(h("div", "at-acc-bal", money(v.balance, v.cur)));
            if (a.views.length > 1 || (a.views[0] && a.views[0].cur !== "TWD")) right.append(h("small", "at-acc-twd", `≈ ${money(a.twd, "TWD")}`));
          }
          b.append(bankIcon(a), left, right);
          b.dataset.id = a.id;
          b.dataset.group = kind;
          b.onclick = () => {
            if (dragDone) return;
            select(a.id);
          };
          b.addEventListener("pointerdown", (e) => dragStart(e, b));
          box.append(b);
        }
      }
    }

    function paintDetail() {
      // 換畫面(回帳戶清單、打開帳戶): 統計圖的提示框收起來
      root.querySelectorAll(".at-tip").forEach((t) => (t.hidden = true));
      const a = view === "account" ? acc() : null;
      const reporting = view === "report";
      $(".at-empty").hidden = !!a || reporting || (mobile && data && data.accounts.length > 0);
      if (data && !data.accounts.length) $(".at-empty").hidden = false;
      $(".at-detail").hidden = !a;
      $(".at-report").hidden = !reporting;
      $(".at-stats-btn").classList.toggle("on", reporting);
      root.classList.toggle("at-has-sel", !!a || reporting);
      if (!a) return;
      $(".at-detail .at-head h2").textContent = a.name;
      $(".at-detail .at-sub").textContent = [a.bank, a.last4 ? `末 ${a.last4}` : ""].filter(Boolean).join(" · ");
      // 證券帳戶: 自己的畫面(持股、交易)
      const isStock = a.kind === "stock";
      $(".at-stockd").hidden = !isStock;
      for (const x of [".at-wallets", ".at-actions", ".at-filter", ".at-list"]) $(x).hidden = isStock;
      if (isStock) {
        $(".at-cardsum").hidden = true;
        paintStock(a);
        return;
      }
      const ws = $(".at-wallets");
      ws.replaceChildren();
      const card = a.kind === "card";
      for (const v of a.views) {
        const c = h("div", "at-wallet" + (v.issue ? " bad" : ""));
        // 金額前面已經有幣別(小字), 銀行帳戶不用再標; 信用卡標是欠款還是溢繳
        if (card) c.append(h("span", "at-wcur", v.balance > 0.004 ? "溢繳" : "目前欠款"));
        c.append(h("b", null, money(card ? Math.abs(v.balance) : v.balance, v.cur)));
        if (v.cur !== "TWD" && v.twd != null) c.append(h("small", null, `≈ ${money(v.twd, "TWD")}`));
        const st = v.issue
          ? card
            ? `對帳不符: ${md(v.issue.date)} 顯示欠 ${money(-v.issue.shown, "")}, 算出來欠 ${money(-v.issue.expected, "")}`
            : `對帳不符: ${md(v.issue.date)} ${v.issue.txn ? "那筆" : "的餘額"}顯示 ${money(v.issue.shown, "")}, 算出來 ${money(v.issue.expected, "")}`
          : v.checked
            ? `已對帳 ${v.checked} 次`
            : `起始 ${md(v.start_date)} ${money(card ? -v.start_balance : v.start_balance, "")}`;
        const s = h("small", "at-wstate", st);
        if (v.issue && v.issue.txn) {
          s.classList.add("click");
          s.onclick = () => {
            const row = root.querySelector(`.at-t[data-id="${v.issue.txn}"]`);
            if (row) {
              row.scrollIntoView({ block: "center", behavior: "smooth" });
              row.classList.add("flash");
              setTimeout(() => row.classList.remove("flash"), 1500);
            }
          };
        }
        c.append(s);
        ws.append(c);
      }
      // 信用卡: 帳單與繳款
      const sumBox = $(".at-cardsum");
      const cv = a.card_view;
      sumBox.hidden = !cv;
      $(".at-pay").hidden = !card;
      $(".at-add-cp").textContent = card ? "輸入目前欠款" : "輸入目前餘額";
      if (cv) {
        sumBox.replaceChildren();
        const item = (label, value, sub, cls = "") => {
          const d = h("div", `at-cs ${cls}`);
          d.append(h("span", null, label), h("b", null, value));
          if (sub) d.append(h("small", null, sub));
          sumBox.append(d);
        };
        const due = cv.remaining > 0 ? (cv.days_left < 0 ? `已經逾期 ${-cv.days_left} 天` : cv.days_left === 0 ? "今天到期" : `還有 ${cv.days_left} 天`) : cv.statement_owed > 0 ? "已繳清" : "沒有待繳";
        item("上期帳單", money(cv.statement_owed, cv.cur), `${md(cv.statement_date)} 結帳 · 已繳 ${money(cv.paid, "")}`);
        item("剩下應繳", money(cv.remaining, cv.cur), `${md(cv.due_date)} 前 · ${due}`, cv.remaining > 0 && cv.days_left <= 3 ? "warn" : "");
        item("本期消費", money(cv.cycle_spend, cv.cur), `${md(cv.statement_date)} 之後`);
        if (cv.available != null) item("可用額度", money(cv.available, cv.cur), `額度 ${money(a.card.limit, "")}`);
      }
      // 篩選
      const fcat = $(".at-fcat");
      const keepCat = fcat.value;
      fcat.replaceChildren(new Option("全部分類", ""), new Option("(未分類)", "-"));
      for (const c of cats()) fcat.append(new Option(c.name, c.name));
      fcat.value = [...fcat.options].some((o) => o.value === keepCat) ? keepCat : "";
      const fcur = $(".at-fcur");
      fcur.hidden = a.wallets.length < 2;
      const keepCur = fcur.value;
      fcur.replaceChildren(new Option("全部幣別", ""), ...a.wallets.map((w) => new Option(w.cur, w.cur)));
      fcur.value = a.wallets.some((w) => w.cur === keepCur) ? keepCur : "";
      paintList();
    }

    function paintList() {
      const a = acc();
      const box = $(".at-list");
      box.replaceChildren();
      if (!a) return;
      const qs = $(".at-search").value.trim().toLowerCase();
      const fc = $(".at-fcat").value;
      const fu = $(".at-fcur").value;
      const multi = a.wallets.length > 1;
      // 新的在上: 交易與對帳點混在一起, 依日期
      const items = [];
      txns.forEach((t, i) => items.push({ t, d: t.date, o: i }));
      for (const c of cps) items.push({ c, d: c.date, o: 1e9 });
      // 新的在上(預設)或舊的在上; 同一天照記錄的先後
      const dir = sortAsc ? -1 : 1;
      items.sort((x, y) => dir * (x.d < y.d ? 1 : x.d > y.d ? -1 : y.o - x.o));
      let month = "";
      let shown = 0;
      for (const it of items) {
        if (it.t) {
          const t = it.t;
          if (fu && t.cur !== fu) continue;
          if (fc === "-" ? t.category : fc && t.category !== fc) continue;
          if (qs && !`${t.desc} ${t.note}`.toLowerCase().includes(qs)) continue;
        } else {
          if (fc || qs || (fu && it.c.cur !== fu)) continue;
        }
        const m = it.d.slice(0, 7);
        if (m !== month) {
          month = m;
          box.append(h("div", "at-month", `${Number(m.slice(0, 4))} 年 ${Number(m.slice(5, 7))} 月`));
        }
        shown++;
        if (it.c) {
          const c = it.c;
          const r = h("div", "at-cp");
          r.append(h("span", "at-tdate", md(c.date)), h("span", null, a.kind === "card" ? `對帳點 ${money(-c.balance, multi ? c.cur : "")}` : `對帳點 ${money(c.balance, multi ? c.cur : "")}`));
          const del = h("button", "at-x", "×");
          del.type = "button";
          del.title = "刪除對帳點";
          del.onclick = async () => {
            if (!confirm("刪除這個對帳點?")) return;
            try {
              await api("DELETE", `/api/assets/checkpoints/${c.id}`);
              await load();
            } catch (e) {
              toast(e.message, false);
            }
          };
          r.append(del);
          box.append(r);
          continue;
        }
        const t = it.t;
        const r = h("button", "at-t" + (t.running == null ? " before" : "") + (t.bad ? " bad" : ""));
        r.type = "button";
        r.dataset.id = t.id;
        const mid = h("div", "at-tmid");
        mid.append(h("span", "at-tdesc", t.desc || "(沒有摘要)"));
        const tags = h("div", "at-ttags");
        if (t.peer) tags.append(h("span", "at-tag xfer", t.xfer === "in" ? `← ${t.peer.account === t.account ? t.peer.cur : t.peer.name}` : `→ ${t.peer.account === t.account ? t.peer.cur : t.peer.name}`));
        if (t.category) tags.append(h("span", `at-cat k-${catKind(t.category)}`, t.category));
        else tags.append(h("span", "at-cat none", "未分類"));
        if (t.running == null) tags.append(h("span", "at-tag", "起始日前"));
        if (t.src === "auto") tags.append(h("span", "at-tag wait", "等對方入帳"));
        if (t.src === "trade") tags.append(h("span", "at-tag wait", "等銀行入帳"));
        if (t.bad) tags.append(h("span", "at-tag bad", `截圖餘額 ${money(t.balance, "")}`));
        if (t.note) tags.append(h("span", "at-tnote", t.note));
        mid.append(tags);
        const right = h("div", "at-tright");
        // 顏色已經表示存入或支出, 不加正負號
        right.append(h("b", t.amount < 0 ? "neg" : "pos", money(Math.abs(t.amount), multi ? t.cur : "")));
        if (t.running != null) right.append(h("small", null, a.kind === "card" ? owedText(-t.running, "") : money(t.running, "")));
        r.append(h("span", "at-tdate", md(t.date)), mid, right);
        r.onclick = () => (t.link ? openTransfer(t.link) : editTxn(t));
        box.append(r);
      }
      if (!shown) box.append(h("div", "at-none", txns.length || cps.length ? "沒有符合的交易" : "還沒有交易。按「匯入明細」把網銀的交易明細截圖或對帳單 PDF 傳上來。"));
    }

    // ---- 收支統計 ----
    const SVGNS = "http://www.w3.org/2000/svg";
    function sv(tag, attrs = {}, parent) {
      const e = document.createElementNS(SVGNS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      if (parent) parent.append(e);
      return e;
    }
    /** 座標軸用的短格式: 1.2萬、3億 */
    function compact(x) {
      const a = Math.abs(x);
      const sign = x < 0 ? "-" : "";
      if (a >= 1e8) return `${sign}${+(a / 1e8).toFixed(a >= 1e9 ? 0 : 1)}億`;
      if (a >= 1e4) return `${sign}${+(a / 1e4).toFixed(a >= 1e5 ? 0 : 1)}萬`;
      return `${sign}${Math.round(a)}`;
    }
    /** 好看的刻度: 0 開始(或含負數), 約 4 格 */
    function ticks(lo, hi, n = 4) {
      if (hi === lo) hi = lo + 1;
      const raw = (hi - lo) / n;
      const mag = Math.pow(10, Math.floor(Math.log10(raw)));
      const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
      const out = [];
      for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.001; v += step) out.push(Math.round(v * 1e6) / 1e6);
      if (out[out.length - 1] < hi) out.push(out[out.length - 1] + step);
      return out;
    }
    const tip = h("div", "at-tip");
    tip.hidden = true;
    root.append(tip);
    function showTip(x, y, rows) {
      tip.replaceChildren();
      for (const [label, value, k] of rows) {
        const r = h("div", "at-tip-row");
        if (k) r.append(h("i", `kc-${k}`));
        r.append(h("b", null, value), h("span", null, label));
        tip.append(r);
      }
      tip.hidden = false;
      const box = root.getBoundingClientRect();
      const tw = tip.offsetWidth;
      const th = tip.offsetHeight;
      let left = x - box.left + 14;
      if (left + tw > box.width - 8) left = x - box.left - tw - 14;
      tip.style.left = `${Math.max(8, left)}px`;
      tip.style.top = `${Math.max(8, y - box.top - th - 10)}px`;
    }
    const hideTip = () => (tip.hidden = true);
    // 手機點了月份後不會有 pointerleave: 點到圖表以外的地方就收起來
    root.addEventListener("pointerdown", (e) => !e.target.closest(".at-chart") && hideTip());

    function openReport() {
      view = "report";
      sel = mobile ? "" : sel;
      paintSide();
      paintDetail();
      loadReport().catch((e) => toast(e.message, false));
      if (mobile) root.scrollTop = 0;
    }

    let repTimer = 0;
    async function loadReport() {
      const ra = $(".at-racc");
      const q = new URLSearchParams({ scope: repScope, months: $(".at-rrange").value, account: ra.value });
      rep = await api("GET", `/api/assets/report?${q}`);
      if (closed) return;
      // 帳戶選單只列這個範圍的帳戶(選了單一帳戶時保留原本的選單)
      if (!ra.value) {
        ra.replaceChildren(new Option("全部帳戶", ""), ...rep.accounts.map((a) => new Option(a.name, a.id)));
        ra.value = "";
      }
      $(".at-trend-title").textContent = SCOPE_NAME[repScope];
      if (repMonth && !rep.months.some((m) => m.month === repMonth)) repMonth = "";
      repCat = "";
      paintTrend();
      paintBars();
      paintTable();
      paintCats();
      const notes = [];
      if (rep.missing.length) notes.push(`${rep.missing.join("、")} 沒有匯率, 沒算進去。`);
      if (rep.accounts.some((x) => data && data.accounts.some((a) => a.id === x.id && a.kind === "stock"))) {
        notes.push(rep.stock_pending ? "正在抓歷史股價, 股票暫時用成本算, 等一下會自動更新。" : "股票用每天的收盤價算市值。");
      }
      if (rep.stock_pending) {
        clearTimeout(repTimer);
        repTimer = setTimeout(() => !closed && view === "report" && loadReport().catch(() => {}), 5000);
      }
      notes.push("外幣用交易當天的匯率換成台幣(開始記錄匯率之前的日子用最早的匯率)。轉帳、換匯不算收支。");
      $(".at-note").textContent = notes.join(" ");
    }

    function paintTrend() {
      const box = $(".at-trend");
      box.replaceChildren();
      const pts = rep.trend;
      if (!pts.length) return;
      const last = pts[pts.length - 1];
      const first = pts[0];
      fillMoney($(".at-hero"), money(last.v, "TWD"));
      const diff = last.v - first.v;
      const pct = first.v ? (diff / Math.abs(first.v)) * 100 : 0;
      const delta = $(".at-delta");
      delta.textContent = `${diff >= 0 ? "▲" : "▼"} ${money(diff, "", { plus: true })}${first.v ? `(${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)` : ""} 自 ${md(first.d)}`;
      delta.className = `at-delta ${diff >= 0 ? "up" : "down"}`;
      const W = Math.max(280, box.clientWidth);
      const H = mobile ? 180 : 220;
      const pad = { l: 46, r: 12, t: 10, b: 24 };
      const vals = pts.map((p) => p.v);
      let lo = Math.min(...vals);
      let hi = Math.max(...vals);
      const span = hi - lo || Math.abs(hi) || 1;
      lo = Math.max(lo >= 0 ? 0 : -Infinity, lo - span * 0.15);
      hi = hi + span * 0.08;
      const tk = ticks(lo, hi);
      lo = tk[0];
      hi = tk[tk.length - 1];
      const x = (i) => pad.l + (pts.length < 2 ? 0 : (i / (pts.length - 1)) * (W - pad.l - pad.r));
      const y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
      const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "at-svg", role: "img", "aria-label": `${SCOPE_NAME[repScope]}走勢, 最新 ${money(last.v, "TWD")}` });
      for (const v of tk) {
        sv("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid" }, svg);
        sv("text", { x: pad.l - 6, y: y(v) + 4, class: "ytick" }, svg).textContent = compact(v);
      }
      // X 軸: 每個月初
      let lastLabelX = -1e9;
      pts.forEach((p, i) => {
        const isMonth = i === 0 || p.d.slice(0, 7) !== pts[i - 1].d.slice(0, 7);
        if (!isMonth) return;
        const px = x(i);
        if (px - lastLabelX < 46) return;
        lastLabelX = px;
        const m = Number(p.d.slice(5, 7));
        sv("text", { x: px, y: H - 6, class: "xtick" }, svg).textContent = m === 1 || i === 0 ? `${p.d.slice(2, 4)}/${m}` : `${m}月`;
      });
      const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
      const base = y(Math.max(lo, Math.min(0, hi)));
      sv("path", { d: `${line}L${x(pts.length - 1).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`, class: "area" }, svg);
      sv("path", { d: line, class: "line" }, svg);
      const end = sv("circle", { cx: x(pts.length - 1), cy: y(last.v), r: 4, class: "dot" }, svg);
      end.setAttribute("aria-hidden", "true");
      // 十字線
      const cross = sv("line", { y1: pad.t, y2: H - pad.b, class: "cross", visibility: "hidden" }, svg);
      const hot = sv("circle", { r: 4.5, class: "dot", visibility: "hidden" }, svg);
      const hit = sv("rect", { x: pad.l, y: 0, width: W - pad.l - pad.r, height: H, fill: "transparent" }, svg);
      const move = (ev) => {
        const r = svg.getBoundingClientRect();
        const px = ((ev.clientX - r.left) / r.width) * W;
        const i = Math.max(0, Math.min(pts.length - 1, Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (pts.length - 1))));
        const p = pts[i];
        cross.setAttribute("x1", x(i));
        cross.setAttribute("x2", x(i));
        cross.setAttribute("visibility", "visible");
        hot.setAttribute("cx", x(i));
        hot.setAttribute("cy", y(p.v));
        hot.setAttribute("visibility", "visible");
        const rows = [[`${SCOPE_NAME[repScope]} · ${p.d}`, money(p.v, "TWD")]];
        if (rep.accounts.length > 1) rep.accounts.forEach((a, k) => rows.push([a.name, money(p.acc[k], "TWD")]));
        showTip(ev.clientX, ev.clientY, rows);
      };
      hit.addEventListener("pointermove", move);
      hit.addEventListener("pointerdown", move);
      hit.addEventListener("pointerleave", () => {
        cross.setAttribute("visibility", "hidden");
        hot.setAttribute("visibility", "hidden");
        hideTip();
      });
      box.append(svg);
    }

    function paintBars() {
      const box = $(".at-bars");
      box.replaceChildren();
      const ms = rep.months;
      if (!ms.length) return;
      const W = Math.max(280, box.clientWidth);
      const H = mobile ? 190 : 220;
      const pad = { l: 46, r: 8, t: 10, b: 24 };
      const hi0 = Math.max(1, ...ms.map((m) => Math.max(m.income, m.expense)));
      const tk = ticks(0, hi0);
      const hi = tk[tk.length - 1];
      const y = (v) => pad.t + (1 - Math.max(0, v) / hi) * (H - pad.t - pad.b);
      const slot = (W - pad.l - pad.r) / ms.length;
      const bw = Math.max(3, Math.min(22, (slot - 8) / 2 - 1));
      const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "at-svg", role: "img", "aria-label": "每月收入與支出" });
      for (const v of tk) {
        sv("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid" }, svg);
        sv("text", { x: pad.l - 6, y: y(v) + 4, class: "ytick" }, svg).textContent = compact(v);
      }
      const every = Math.ceil(ms.length / Math.max(1, Math.floor((W - pad.l) / 42)));
      // 上方圓角、底部貼齊基準線的長條
      const bar = (parent, x0, v, k) => {
        const top = y(v);
        const bot = y(0);
        const hgt = bot - top;
        if (hgt < 0.5) return;
        const r = Math.min(4, bw / 2, hgt);
        sv("path", { d: `M${x0},${bot}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${bot}Z`, class: `bar kc-${k}` }, parent);
      };
      ms.forEach((m, i) => {
        const cx = pad.l + slot * i + slot / 2;
        const g = sv("g", { class: "mgrp" + (m.month === repMonth ? " on" : "") }, svg);
        sv("rect", { x: pad.l + slot * i + 1, y: pad.t, width: slot - 2, height: H - pad.t - pad.b, class: "mhit" }, g);
        // 收入在左、支出在右, 中間留 2px
        bar(g, cx - bw - 1, m.income, "in");
        bar(g, cx + 1, m.expense, "out");
        if (i % every === 0 || m.month === repMonth) {
          const mm = Number(m.month.slice(5, 7));
          sv("text", { x: cx, y: H - 6, class: "xtick" + (m.month === repMonth ? " on" : "") }, svg).textContent = mm === 1 || i === 0 ? `${m.month.slice(2, 4)}/${mm}` : `${mm}月`;
        }
        const show = (ev) =>
          showTip(ev.clientX, ev.clientY, [
            [`收入 · ${m.month.replace("-", " 年 ")} 月`, money(m.income, "TWD"), "in"],
            ["支出", money(m.expense, "TWD"), "out"],
            ["結餘", money(m.income - m.expense, "TWD", { plus: true })],
          ]);
        g.addEventListener("pointermove", show);
        g.addEventListener("pointerleave", hideTip);
        g.addEventListener("click", (ev) => {
          repMonth = repMonth === m.month ? "" : m.month;
          repCat = "";
          paintBars();
          paintCats();
          show(ev);
        });
      });
      box.append(svg);
      box.append(h("div", "at-hint", "點一個月份看那個月的分類; 再點一次看整段期間。"));
    }

    function paintTable() {
      const t = $(".at-rtable");
      t.replaceChildren();
      const table = h("table");
      const head = h("tr");
      for (const c of ["月份", "收入", "支出", "結餘"]) head.append(h("th", null, c));
      table.append(head);
      let ti = 0;
      let te = 0;
      for (const m of [...rep.months].reverse()) {
        ti += m.income;
        te += m.expense;
        const r = h("tr");
        r.append(h("td", null, m.month), h("td", null, money(m.income, "")), h("td", null, money(m.expense, "")), h("td", m.income - m.expense < 0 ? "neg" : "", money(m.income - m.expense, "", { plus: true })));
        table.append(r);
      }
      const f = h("tr", "sum");
      f.append(h("td", null, "合計"), h("td", null, money(ti, "")), h("td", null, money(te, "")), h("td", ti - te < 0 ? "neg" : "", money(ti - te, "", { plus: true })));
      table.append(f);
      t.append(table);
    }

    function paintCats() {
      const box = $(".at-cats");
      box.replaceChildren();
      $(".at-crows-list").replaceChildren();
      const ms = repMonth ? rep.months.filter((m) => m.month === repMonth) : rep.months;
      const sum = {};
      for (const m of ms) for (const [k, v] of Object.entries(repKind === "in" ? m.inc : m.exp)) sum[k] = (sum[k] || 0) + v;
      const list = Object.entries(sum)
        .filter(([, v]) => Math.abs(v) >= 0.005)
        .sort((a, b) => b[1] - a[1]);
      const total = list.reduce((s, [, v]) => s + v, 0);
      const when = repMonth ? `${Number(repMonth.slice(0, 4))} 年 ${Number(repMonth.slice(5, 7))} 月` : "整段期間";
      $(".at-cat-title").textContent = `分類 · ${when}`;
      if (!list.length) {
        box.append(h("div", "at-none", repKind === "in" ? "這段期間沒有收入" : "這段期間沒有支出"));
        return;
      }
      box.append(h("div", "at-cat-total", `合計 ${money(total, "TWD")}`));
      const max = Math.max(...list.map(([, v]) => v), 1);
      for (const [name, v] of list) {
        const row = h("button", "at-crow2" + (name === repCat ? " on" : ""));
        row.type = "button";
        const label = h("div", "at-crow2-top");
        label.append(h("span", null, name), h("b", null, money(v, "TWD")), h("small", null, total ? `${Math.round((v / total) * 100)}%` : ""));
        const track = h("div", "at-track");
        const fill = h("i", `kc-${repKind}`);
        fill.style.width = `${Math.max(0.5, (Math.max(0, v) / max) * 100)}%`;
        track.append(fill);
        row.append(label, track);
        row.onclick = () => {
          repCat = repCat === name ? "" : name;
          paintCats();
          if (repCat) loadCatRows();
        };
        box.append(row);
      }
      if (repCat) loadCatRows();
    }

    async function loadCatRows() {
      const out = $(".at-crows-list");
      out.replaceChildren(h("div", "at-hint", "載入中…"));
      const q = new URLSearchParams({ scope: repScope, account: $(".at-racc").value, month: repMonth, from: rep.from, cat: repCat, kind: repKind });
      let list;
      try {
        list = await api("GET", `/api/assets/report/rows?${q}`);
      } catch (e) {
        out.replaceChildren(h("div", "at-err", e.message));
        return;
      }
      out.replaceChildren(h("div", "at-crows-head", `${repCat} · ${list.length} 筆(金額大的在前)`));
      for (const r of list) {
        const row = h("button", "at-t");
        row.type = "button";
        const mid = h("div", "at-tmid");
        mid.append(h("span", "at-tdesc", r.desc || "(沒有摘要)"));
        const tags = h("div", "at-ttags");
        tags.append(h("span", "at-tag", r.name));
        mid.append(tags);
        const right = h("div", "at-tright");
        right.append(h("b", r.amount < 0 ? "neg" : "pos", money(Math.abs(r.amount), r.cur)));
        if (r.cur !== "TWD") right.append(h("small", null, `≈ ${money(r.twd, "TWD")}`));
        row.append(h("span", "at-tdate", md(r.date)), mid, right);
        row.onclick = async () => {
          await select(r.account);
          const t = txns.find((x) => x.id === r.id);
          if (t) editTxn(t);
        };
        out.append(row);
      }
    }

    async function loadTxns() {
      if (!sel) {
        txns = [];
        cps = [];
        return;
      }
      const a = acc();
      if (a && a.kind === "stock") {
        trades = await api("GET", `/api/assets/stock/${sel}/trades`);
        txns = [];
        cps = [];
        return;
      }
      trades = [];
      const j = await api("GET", `/api/assets/accounts/${sel}/txns`);
      txns = j.txns || [];
      cps = j.checkpoints || [];
    }

    async function load() {
      data = await api("GET", "/api/assets");
      if (closed) return;
      if (sel && !acc()) sel = "";
      if (!sel && !mobile && data.accounts.length) sel = data.accounts[0].id;
      await loadTxns();
      if (closed) return;
      paintSide();
      paintDetail();
      if (view === "report") loadReport().catch(() => {});
      // 匯率還在抓: 等一下再更新一次
      if (!data.fx.date && data.accounts.some((a) => a.views.some((v) => v.cur !== "TWD"))) setTimeout(() => !closed && load().catch(() => {}), 4000);
      // 股票報價: 還在抓就等一下再讀; 盤中每分鐘更新
      clearTimeout(refreshTimer);
      if (data.accounts.some((a) => a.kind === "stock") && (data.quotes_pending || data.market_open)) {
        refreshTimer = setTimeout(() => !closed && !document.hidden && load().catch(() => {}), data.quotes_pending ? 3000 : 60000);
      }
    }

    async function select(id) {
      sel = id;
      view = "account";
      try {
        await loadTxns();
      } catch (e) {
        toast(e.message, false);
      }
      paintSide();
      paintDetail();
      if (mobile) root.scrollTop = 0;
    }

    $(".at-add-acc").onclick = () => editAccount(null, "bank");
    $(".at-add-card").onclick = () => editAccount(null, "card");
    $(".at-add-stock").onclick = () => editAccount(null, "stock");
    $(".at-pay").onclick = () => {
      const a = acc();
      if (!a) return;
      const cv = a.card_view;
      openTransfer(null, { to: `${a.id}|${cv ? cv.cur : a.wallets[0].cur}`, amount: cv && cv.remaining > 0 ? cv.remaining : "" });
    };
    $(".at-edit-acc").onclick = () => acc() && editAccount(acc());
    $(".at-cats-btn").onclick = editCategories;
    $(".at-import").onclick = openImport;
    $(".at-add-txn").onclick = () => editTxn(null);
    $(".at-xfer").onclick = () => openTransfer(null);
    $(".at-add-cp").onclick = addCheckpoint;
    root.querySelectorAll(".at-back").forEach(
      (b) =>
        (b.onclick = () => {
          sel = "";
          view = "account";
          paintSide();
          paintDetail();
        }),
    );
    $(".at-stats-btn").onclick = () => openReport();
    $(".at-rrange").onchange = () => loadReport();
    $(".at-racc").onchange = () => loadReport();
    $(".at-rtable-btn").onclick = () => {
      const t = $(".at-rtable");
      t.hidden = !t.hidden;
      $(".at-rtable-btn").textContent = t.hidden ? "表格" : "隱藏表格";
    };
    root.querySelectorAll(".at-scope button").forEach(
      (b) =>
        (b.onclick = () => {
          if (repScope === b.dataset.scope) return;
          repScope = b.dataset.scope;
          root.querySelectorAll(".at-scope button").forEach((x) => x.classList.toggle("on", x === b));
          $(".at-racc").value = "";
          repMonth = "";
          loadReport().catch((e) => toast(e.message, false));
        }),
    );
    root.querySelectorAll(".at-seg button").forEach(
      (b) =>
        (b.onclick = () => {
          repKind = b.dataset.k;
          repCat = "";
          root.querySelectorAll(".at-seg button").forEach((x) => x.classList.toggle("on", x === b));
          paintCats();
        }),
    );
    new ResizeObserver(() => {
      if (view === "report" && rep) {
        paintTrend();
        paintBars();
      }
    }).observe($(".at-main"));
    $(".at-search").oninput = paintList;
    $(".at-fcat").onchange = paintList;
    $(".at-fcur").onchange = paintList;
    const paintSort = () => ($(".at-sort").textContent = sortAsc ? "舊 → 新" : "新 → 舊");
    paintSort();
    $(".at-sort").onclick = () => {
      sortAsc = !sortAsc;
      try {
        localStorage.setItem(SORT_KEY, sortAsc ? "asc" : "desc");
      } catch {}
      paintSort();
      paintList();
    };

    load().catch((e) => toast(e.message, false));
    return () => {
      closed = true;
      if (layer) layer.remove();
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("assets", AssetsApp);
