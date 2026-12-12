// cng6 檔案管理員(PC 視窗與手機共用)
//
// - 根目錄在設定 files.roots, 只能在根目錄裡面操作(伺服器檢查)
// - 刪除 = 移到資源回收桶, 可以還原
// - PC: 右鍵選單、拖放上傳、拖到資料夾搬移(按住 Ctrl 複製)、快速鍵
// - 手機: 點一下開啟, 長按進入選取, 每列的「⋯」有完整選單
// - 雙欄(電腦): 工具列的按鈕切換; 兩邊各自瀏覽, F5 複製到另一邊、F6 搬到另一邊, 也可以直接拖過去
//   左邊的位置欄兩邊共用: 顯示目前操作的那一邊; 位置欄和檔案清單中間可以左右拉(記在這個瀏覽器)
// - 其他機器: 側邊欄「機器」切到 cluster 裡的另一台(透過 cluster 的加密 MQTT 轉送);
//   不同機器之間的複製 / 搬移由瀏覽器下載再上傳(一個檔案最多 100 MB)
// - Word / Excel / PowerPoint: 只能看; 伺服器用 LibreOffice 轉成 PDF(轉過的會快取),
//   電腦用瀏覽器的 PDF 檢視器(可以縮放、搜尋、列印); 手機、平板等不能在頁面裡顯示 PDF 的瀏覽器
//   用 pdf.js 畫(PDF 也一樣), 都不會離開網站
// - 上傳: 拖檔案或資料夾進來(資料夾連裡面的子資料夾一起, 同名資料夾合併), 或 ⋯ 選單的「上傳檔案…」「上傳資料夾…」;
//   上傳中換資料夾、關掉視窗都會繼續, 進度條在底下
// - 網路磁碟: 側邊欄「連線網路磁碟」掛上 Samba(Windows 共用資料夾), 連上後就是一個根目錄;
//   只填主機(\\192.168.68.58)= 整台主機, 點進去列出它的分享, 再點分享就掛上進去
"use strict";

const FilesApp = (() => {
  const qs = (o) => new URLSearchParams(o).toString();
  const join = (dir, name) => (dir ? `${dir}/${name}` : name);
  const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const extOf = (name) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

  const svg = (d, extra = "") =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
  const ICON = {
    back: svg(`<path d="M15 5l-7 7 7 7"/>`),
    fwd: svg(`<path d="M9 5l7 7-7 7"/>`),
    up: svg(`<path d="M12 19V5M5 12l7-7 7 7"/>`),
    newdir: svg(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>`),
    newfile: svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 11v6M9 14h6"/>`),
    upload: svg(`<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>`),
    paste: svg(`<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1"/>`),
    more: `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg>`,
    trash: svg(`<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>`),
    home: svg(`<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>`),
    drive: svg(`<rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 12h.01M11 12h6"/>`),
    close: svg(`<path d="M6 6l12 12M18 6L6 18"/>`),
    check: svg(`<path d="M5 12l5 5 9-10"/>`),
    net: svg(`<rect x="3" y="4" width="18" height="8" rx="2"/><path d="M7 8h.01M12 12v4M5 20h14M12 16v4"/>`),
    plus: svg(`<path d="M12 5v14M5 12h14"/>`),
    machine: svg(`<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>`),
    dual: svg(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>`),
  };
  let pdfjsLib = null; // pdf.js(瀏覽器不能在頁面裡顯示 PDF 時才載入)
  /** 瀏覽器能不能在網頁裡(iframe)直接顯示 PDF: 電腦的 Chrome / Edge / Firefox / Safari 可以;
   *  手機、平板(只顯示第一頁或直接下載)和設定成「下載 PDF」的瀏覽器不行, 改用 pdf.js 畫 */
  const inlinePdf = () => navigator.pdfViewerEnabled === true && !matchMedia("(pointer: coarse)").matches;
  const nodeBase = (name) => `/api/cluster/node/${encodeURIComponent(name)}`;
  /** 跨機器時一個檔案的上限(cluster 轉送的限制) */
  const CROSS_LIMIT = 100 * 1024 * 1024;
  // 檔案類型圖示
  const TYPE_ICON = {
    dir: { color: "#5ac8fa", d: `<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" fill="currentColor" stroke="none"/>` },
    image: { color: "#34c759", d: `<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 9"/>` },
    video: { color: "#ff6961", d: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z" fill="currentColor"/>` },
    audio: { color: "#ff2d92", d: `<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>` },
    pdf: { color: "#e5484d", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8.5 16h7M8.5 12.5h7"/>` },
    text: { color: "#8e8e93", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>` },
    code: { color: "#0a84ff", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M10 12l-2 2 2 2M14 12l2 2-2 2"/>` },
    archive: {
      color: "#ff9f0a",
      d: `<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 3v2M12 7v2M12 11v2"/><rect x="10.5" y="14" width="3" height="4" rx="1"/>`,
    },
    book: { color: "#e07800", d: `<path d="M4 4.5A2.5 2.5 0 0 1 6.5 2H20v17H6.5A2.5 2.5 0 0 0 4 21.5z"/><path d="M4 21.5A2.5 2.5 0 0 1 6.5 19H20v3H6.5"/>` },
    word: { color: "#2b579a", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8 11.5l1.3 5 1.7-4 1.7 4 1.3-5"/>` },
    sheet: { color: "#217346", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8 12h8M8 15.5h8M11.5 12v7"/>` },
    slides: { color: "#d24726", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><rect x="8" y="11.5" width="8" height="5.5" rx="0.8"/>` },
    file: { color: "#a1a1a6", d: `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>` },
  };
  const EXT = {
    image: "jpg jpeg png gif webp avif bmp ico heic",
    video: "mp4 m4v webm mov mkv avi ogv",
    audio: "mp3 m4a aac flac ogg oga opus wav",
    pdf: "pdf",
    word: "doc docx odt rtf",
    sheet: "xls xlsx ods",
    slides: "ppt pptx pps ppsx odp",
    code: "rs js mjs ts tsx jsx py sh bash zsh c h cpp hpp cc go java kt rb php lua pl swift css scss html htm xml svg json toml yaml yml ini conf cfg service sql mk cmake gradle vue",
    text: "txt md markdown log csv tsv srt lrc vtt nfo diff patch env gitignore dockerfile makefile cng",
    archive: "zip gz tgz xz bz2 zst 7z rar tar",
    book: "epub mobi azw azw3 cbz",
  };
  const KIND_OF = {};
  for (const [k, list] of Object.entries(EXT)) for (const e of list.split(" ")) KIND_OF[e] = k;
  function kindOf(e) {
    if (e.dir) return "dir";
    const lower = e.name.toLowerCase();
    if (["makefile", "dockerfile", "readme", "license", "cargo.lock"].includes(lower)) return "text";
    if (lower.startsWith(".") && !lower.slice(1).includes(".")) return "text"; // .bashrc、.gitignore…
    return KIND_OF[extOf(e.name)] || "file";
  }
  const typeIcon = (kind) => {
    const t = TYPE_ICON[kind] || TYPE_ICON.file;
    return `<span class="fm-ti" style="color:${t.color}">${svg(t.d)}</span>`;
  };
  const KIND_LABEL = {
    dir: "資料夾",
    image: "圖片",
    video: "影片",
    audio: "音訊",
    pdf: "PDF",
    word: "Word 文件",
    sheet: "Excel 試算表",
    slides: "PowerPoint 簡報",
    code: "程式碼",
    text: "文字",
    archive: "壓縮檔",
    book: "電子書",
    file: "檔案",
  };

  function size(n) {
    if (n < 1024) return `${n} B`;
    const u = ["KB", "MB", "GB", "TB"];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
  }
  function when(sec) {
    if (!sec) return "";
    const d = new Date(sec * 1000);
    const now = new Date();
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
    const md = `${d.getMonth() + 1}/${d.getDate()}`;
    return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md}`;
  }

  async function req(url, opts = {}) {
    const r = await fetch(url, { cache: "no-store", ...opts });
    if (!r.ok) {
      const e = new Error((await r.text().catch(() => "")) || `${r.status} ${r.statusText}`);
      e.status = r.status;
      throw e;
    }
    return (r.headers.get("content-type") || "").includes("json") ? r.json() : r.text();
  }
  const post = (url, body, method = "POST") => req(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const PREF_KEY = "cng6.files";
  function loadPref(key = PREF_KEY) {
    try {
      return JSON.parse(localStorage.getItem(key)) || {};
    } catch {
      return {};
    }
  }
  function savePref(p, key = PREF_KEY) {
    try {
      localStorage.setItem(key, JSON.stringify(p));
    } catch {
      /* 略過 */
    }
  }

  // 進行中的工作(上傳、複製、搬移): 離開資料夾、關掉視窗都會繼續, 進度條顯示在開始這個工作的面板底下
  // (不跟著資料夾; 那個面板關掉了就換到還開著的第一個面板); 只有關掉 / 重新整理網頁會中斷, 所以那時先問一下
  const jobs = new Set(); // {text, pct, owner}
  const jobViews = new Set(); // 每個面板的「重畫進度條」
  const jobsChanged = () => jobViews.forEach((f) => f());
  /** 這個面板要顯示的工作 */
  const jobsFor = (view) => [...jobs].filter((j) => (jobViews.has(j.owner) ? j.owner === view : view === jobViews.values().next().value));
  async function keepGoing(owner, text, fn) {
    const j = { text, pct: null, owner };
    jobs.add(j);
    jobsChanged();
    const job = {
      set(t, pct = null) {
        j.text = t;
        j.pct = pct;
        jobsChanged();
      },
    };
    try {
      return await fn(job);
    } finally {
      jobs.delete(j);
      jobsChanged();
    }
  }
  window.addEventListener("beforeunload", (e) => {
    if (jobs.size > 0) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // 上傳的項目: {file, dir}(dir: 放在目標底下的哪個子資料夾, "" = 直接放)或 {mkdir: "子/資料夾"}
  /** 拖進來的東西(檔案、資料夾)→ 上傳項目; 一定要在 drop 事件裡馬上呼叫(之後就讀不到了) */
  function dropItems(dt) {
    const ents = [...(dt.items || [])].filter((i) => i.kind === "file").map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (!ents.length || ents.some((e) => !e)) return Promise.resolve([...dt.files].map((file) => ({ file, dir: "" })));
    return walkEntries(ents, "", []);
  }
  async function walkEntries(ents, dir, out) {
    for (const en of ents) {
      if (en.isFile) {
        out.push({ file: await new Promise((ok, no) => en.file(ok, no)), dir });
      } else if (en.isDirectory) {
        const sub = dir ? `${dir}/${en.name}` : en.name;
        out.push({ mkdir: sub });
        const reader = en.createReader();
        const kids = [];
        // 一次最多給 100 個, 要一直讀到沒有
        for (;;) {
          const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
          if (!batch.length) break;
          kids.push(...batch);
        }
        await walkEntries(kids, sub, out);
      }
    }
    return out;
  }
  /** 選資料夾(webkitdirectory)選到的檔案 → 上傳項目 */
  function folderItems(files) {
    const out = [];
    const seen = new Set();
    for (const file of files) {
      const rel = file.webkitRelativePath || file.name;
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      const parts = dir ? dir.split("/") : [];
      for (let i = 1; i <= parts.length; i++) {
        const d = parts.slice(0, i).join("/");
        if (!seen.has(d)) {
          seen.add(d);
          out.push({ mkdir: d });
        }
      }
      out.push({ file, dir });
    }
    return out;
  }

  // 複製 / 剪下的內容, 同一個頁面裡的視窗共用
  let clipboard = null; // { mode: "copy" | "cut", root, dir, names }

  // 從外面(桌面圖示)要求打開某個資料夾 / 檔案: 已經開著的視窗馬上處理, 否則等視窗開起來
  let pendingOpen = null; // { root, path, name } 或 { trash: true }
  const openers = new Set();
  function request(p) {
    pendingOpen = p;
    if (window.Desktop) Desktop.open("files");
    const f = openers.values().next().value;
    if (f) f();
  }
  /** 打開檔案 App, 切到 root/path; 有 name 時打開那個檔案 */
  const openAt = (root, path, name = null) => request({ root, path, name });
  /** 打開檔案 App 的資源回收桶 */
  const openTrash = () => request({ trash: true });
  /** 改了檔案: 通知其他開著的視窗和桌面重新整理(src: 自己, 不用再整理一次) */
  // b: 哪一台(API 前綴, 本機是 ""), 只有看同一台的視窗要重新整理
  const changed = (src = null, b = "") => window.dispatchEvent(new CustomEvent("cng6-files-changed", { detail: { src, base: b } }));

  // ======================================================================
  // base: 操作別台時的 API 前綴(例如 /api/cluster/node/pi4), node: 那台的名稱
  // ctl: 檔案 App 自己的視窗才有(雙欄、切換機器), cluster 裡看別台時沒有
  function mountPane(el, { device = "pc", base = "", node = null, prefKey: pk = null, ctl = null } = {}) {
    const mobile = device === "mobile";
    el.classList.add("fm-root", mobile ? "fm-mobile" : "fm-pc");
    el.tabIndex = -1;
    const prefKey = pk || (node ? `${PREF_KEY}:${node}` : PREF_KEY);
    const pref = loadPref(prefKey);
    let roots = [];
    let root = pref.root || 0;
    let path = pref.path || "";
    let entries = [];
    let mode = "files"; // files | trash
    let trashItems = [];
    let sort = pref.sort || { key: "name", asc: true };
    let showHidden = !!pref.hidden;
    let filter = "";
    const selected = new Set();
    let anchor = null; // shift 選取的起點
    let selecting = false; // 手機: 選取模式
    const history = [];
    let future = [];
    let closed = false;
    let overlay = null; // 目前開著的預覽 / 編輯器(關閉函式)
    let hosts = []; // 整台主機(網路磁碟只填主機的)
    let dragging = false; // 正在拖這個視窗的檔案(定時檢查先不要重畫)
    let hostId = null; // mode === "host": 正在看哪一台主機的分享
    let hostShares = null; // [{name, id}] 或 {error}

    el.innerHTML = `
      <div class="fm">
        <aside class="fm-side"></aside>
        <section class="fm-main">
          <header class="fm-bar">
            <div class="fm-nav">
              <button class="fm-ib" data-act="back" data-edge-back title="上一頁">${ICON.back}</button>
              <button class="fm-ib" data-act="fwd" title="下一頁">${ICON.fwd}</button>
              <button class="fm-ib" data-act="up" title="上一層">${ICON.up}</button>
            </div>
            <nav class="fm-crumbs"></nav>
            <div class="fm-tools">
              <input type="search" class="fm-filter" placeholder="篩選" spellcheck="false">
              <button class="fm-ib" data-act="paste" title="貼上" hidden>${ICON.paste}</button>
              <button class="fm-ib" data-act="mkdir" title="新增資料夾">${ICON.newdir}</button>
              <button class="fm-ib" data-act="newfile" title="新增檔案">${ICON.newfile}</button>
              <label class="fm-ib" title="上傳">${ICON.upload}<input type="file" multiple hidden></label>
              <button class="fm-ib" data-act="del" title="刪除選取的項目(移到回收桶)" disabled>${ICON.trash}</button>
              <button class="fm-ib" data-act="more" title="更多">${ICON.more}</button>
              ${ctl && !mobile ? `<button class="fm-ib fm-dual-btn ${ctl.dual() ? "on" : ""}" data-act="dual" title="雙欄(兩個面板)">${ICON.dual}</button>` : ""}
            </div>
          </header>
          <div class="fm-selbar" hidden></div>
          <div class="fm-list" tabindex="-1"></div>
          <footer class="fm-status"></footer>
        </section>
        <div class="fm-drop" hidden>放開以上傳到這個資料夾</div>
        <div class="fm-progress" hidden><span></span><i><b></b></i></div>
      </div>`;
    const side = el.querySelector(".fm-side");
    const crumbs = el.querySelector(".fm-crumbs");
    const list = el.querySelector(".fm-list");
    const status = el.querySelector(".fm-status");
    const selbar = el.querySelector(".fm-selbar");
    const filterEl = el.querySelector(".fm-filter");
    const fileInput = el.querySelector('input[type="file"]');
    // 選資料夾上傳(瀏覽器支援才有)
    const dirInput = h("input");
    dirInput.type = "file";
    dirInput.hidden = true;
    dirInput.webkitdirectory = true;
    el.append(dirInput);
    const pasteBtn = el.querySelector('[data-act="paste"]');
    const dropEl = el.querySelector(".fm-drop");
    const progEl = el.querySelector(".fm-progress");
    function paintJobs() {
      const mine = jobsFor(paintJobs);
      progEl.hidden = !mine.length;
      el.classList.toggle("fm-busy", mine.length > 0);
      if (!mine.length) return;
      const [j] = mine;
      progEl.querySelector("span").textContent = `${j.text}${mine.length > 1 ? `(還有 ${mine.length - 1} 個工作)` : ""}`;
      const bar = progEl.querySelector("b");
      progEl.classList.toggle("busy", j.pct == null);
      bar.style.width = j.pct == null ? "" : `${Math.round(j.pct * 100)}%`;
    }
    jobViews.add(paintJobs);
    paintJobs();

    // ---------------------------------------------------------------- 提示
    function toast(text, ok = true) {
      let t = el.querySelector(".fm-toast");
      if (!t) {
        t = h("div", "fm-toast");
        el.appendChild(t);
      }
      flash(t, text, ok, ok ? 2400 : 4200);
    }
    function report(res) {
      if (res.errors?.length) toast(`${res.message}; 失敗: ${res.errors.join("; ")}`, false);
      else toast(res.message);
    }

    // ---------------------------------------------------------------- 對話框
    function dialog({ title, text, input, okText = "確定", danger = false, select }) {
      return new Promise((resolve) => {
        const wrap = h("div", "fm-modal");
        const box = h("div", "fm-dialog");
        box.append(h("h3", null, title));
        if (text) box.append(h("p", null, text));
        let inp = null;
        if (input != null) {
          inp = h("input", "fm-input");
          inp.value = input;
          inp.spellcheck = false;
          box.append(inp);
        }
        const btns = h("div", "fm-dialog-btns");
        const cancel = h("button", "fm-btn", "取消");
        const ok = h("button", `fm-btn primary ${danger ? "danger" : ""}`, okText);
        btns.append(cancel, ok);
        box.append(btns);
        wrap.append(box);
        el.append(wrap);
        const done = (v) => {
          wrap.remove();
          el.focus();
          resolve(v);
        };
        cancel.addEventListener("click", () => done(null));
        wrap.addEventListener("click", (e) => e.target === wrap && done(null));
        ok.addEventListener("click", () => done(inp ? inp.value.trim() : true));
        box.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.isComposing) ok.click();
          else if (e.key === "Escape") done(null);
        });
        setTimeout(() => {
          if (inp) {
            inp.focus();
            // 改名時先選檔名(不含副檔名)
            const end = select ?? inp.value.length;
            inp.setSelectionRange(0, end);
          } else ok.focus();
        }, 30);
      });
    }

    // ---------------------------------------------------------------- 選單
    function menu(items, x, y) {
      closeMenu();
      const m = h("div", mobile ? "fm-sheet" : "fm-menu");
      const wrap = h("div", "fm-menu-wrap");
      for (const it of items) {
        if (it === "-") {
          m.append(h("div", "fm-menu-sep"));
          continue;
        }
        if (!it) continue;
        const b = h("button", `fm-menu-item ${it.danger ? "danger" : ""}`, it.label);
        if (it.hint && !mobile) b.append(h("span", "fm-menu-hint", it.hint));
        b.disabled = !!it.disabled;
        b.addEventListener("click", () => {
          closeMenu();
          it.run();
        });
        m.append(b);
      }
      if (mobile) m.append(Object.assign(h("button", "fm-menu-item cancel", "取消"), { onclick: closeMenu }));
      wrap.append(m);
      wrap.addEventListener("click", (e) => e.target === wrap && closeMenu());
      wrap.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        closeMenu();
      });
      el.append(wrap);
      if (!mobile) {
        const r = el.getBoundingClientRect();
        const mw = m.offsetWidth;
        const mh = m.offsetHeight;
        m.style.left = `${Math.max(4, Math.min(x - r.left, r.width - mw - 4))}px`;
        m.style.top = `${Math.max(4, Math.min(y - r.top, r.height - mh - 4))}px`;
      }
    }
    function closeMenu() {
      el.querySelector(".fm-menu-wrap")?.remove();
    }

    // ---------------------------------------------------------------- 載入
    function remember() {
      savePref({ root, path, sort, hidden: showHidden }, prefKey);
    }

    async function loadRoots() {
      try {
        roots = await req(`${base}/api/files/roots`);
      } catch (e) {
        list.replaceChildren(h("div", "fm-empty", `無法讀取根目錄: ${e.message}`));
        return;
      }
      if (root >= roots.length) {
        root = 0;
        path = "";
      }
      try {
        hosts = ((await req(`${base}/api/files/smb`)).conns || []).filter((c) => c.host_only);
      } catch {
        hosts = [];
      }
      renderSide();
    }

    function renderSide() {
      side.replaceChildren();
      if (!mobile) side.append(h("div", "fm-side-title", node ? `位置(${node})` : "位置"));
      const rootItem = (r, i) => {
        const b = h("button", `fm-side-item ${mode === "files" && i === root ? "on" : ""}`);
        b.innerHTML = r.net ? ICON.net : i === 0 ? ICON.home : ICON.drive;
        b.append(h("span", null, r.name));
        b.title = r.net ? `${r.name}${r.ok ? "" : "(沒有連上, 點一下連線)"}` : r.path;
        if (!r.ok) b.classList.add("off");
        b.addEventListener("click", async () => {
          // 沒連上的網路磁碟: 先連線
          if (r.net && !r.ok && !(await smbOp({ op: "connect", id: r.net }))) return;
          go(i, "");
        });
        if (r.net) {
          b.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            netMenu(r, e.clientX, e.clientY);
          });
        }
        dropTarget(b, () => ({ root: i, path: "" }));
        return b;
      };
      roots.forEach((r, i) => !r.net && side.append(rootItem(r, i)));
      const nets = roots.map((r, i) => [r, i]).filter(([r]) => r.net);
      if (!mobile) side.append(h("div", "fm-side-title", "網路磁碟"));
      for (const c of hosts) {
        const b = h("button", `fm-side-item ${mode === "host" && hostId === c.id ? "on" : ""}`);
        b.innerHTML = ICON.net;
        b.append(h("span", null, c.name));
        b.title = `\\\\${c.host}(整台主機: 點一下列出分享)`;
        b.addEventListener("click", () => showHost(c.id));
        b.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          hostMenu(c, e.clientX, e.clientY);
        });
        side.append(b);
      }
      for (const [r, i] of nets) side.append(rootItem(r, i));
      const add = h("button", "fm-side-item fm-side-add");
      add.innerHTML = ICON.plus;
      add.append(h("span", null, mobile ? "網路磁碟" : "連線網路磁碟…"));
      add.addEventListener("click", () => smbDialog());
      side.append(add);
      const t = h("button", `fm-side-item fm-side-trash ${mode === "trash" ? "on" : ""}`);
      t.innerHTML = ICON.trash;
      t.append(h("span", null, "資源回收桶"));
      t.addEventListener("click", showTrash);
      // 拖到回收桶 = 刪除
      t.addEventListener("dragover", (e) => {
        if (e.dataTransfer.types.includes("application/x-cng6-files")) {
          e.preventDefault();
          t.classList.add("drop");
        }
      });
      t.addEventListener("dragleave", () => t.classList.remove("drop"));
      t.addEventListener("drop", (e) => {
        t.classList.remove("drop");
        const d = dragData(e);
        if (!d) return;
        e.preventDefault();
        if ((d.base || "") !== base) return toast("請到那台機器的資源回收桶刪除", false);
        trashPaths(
          d.root,
          d.names.map((n) => join(d.dir, n)),
        );
      });
      side.append(t);
      // 機器: 這台與 cluster 裡上線的其他台
      if (ctl && machines.length) {
        if (!mobile) side.append(h("div", "fm-side-title", "機器"));
        for (const m of [{ name: null, label: "這台" }, ...machines.map((n) => ({ name: n, label: n }))]) {
          const b = h("button", `fm-side-item fm-side-machine ${(m.name || null) === (node || null) ? "on" : ""}`);
          b.innerHTML = ICON.machine;
          b.append(h("span", null, m.label));
          b.title = m.name ? `看 ${m.name} 的檔案(透過 cluster)` : "這台的檔案";
          b.addEventListener("click", () => (m.name || null) !== (node || null) && ctl.setNode(m.name));
          side.append(b);
        }
      }
    }

    // ---------------------------------------------------------------- 其他機器
    /** cluster 裡上線的其他機器(名稱) */
    let machines = [];
    async function loadMachines() {
      if (!ctl) return;
      try {
        const s = await req("/api/cluster");
        const names = s.connected ? (s.nodes || []).filter((n) => !n.me && n.online && !n.stale).map((n) => n.name) : [];
        // 現在看的那台離線了也留著(才切得回來)
        if (node && !names.includes(node)) names.push(node);
        machines = names;
      } catch {
        machines = node ? [node] : [];
      }
      if (!closed) renderSide();
    }

    // ---------------------------------------------------------------- 網路磁碟
    async function smbOp(body, quiet = false) {
      try {
        if (body.op === "connect") toast("連線中…");
        const r = await post(`${base}/api/files/smb`, body);
        if (!quiet && r.message) toast(r.message);
        await loadRoots();
        return r;
      } catch (e) {
        toast(e.message, false);
        await loadRoots();
        return null;
      }
    }
    function netMenu(r, x, y) {
      menu(
        [
          r.ok ? { label: "中斷連線", run: () => smbOp({ op: "disconnect", id: r.net }) } : { label: "連線", run: () => smbOp({ op: "connect", id: r.net }) },
          { label: "編輯…", run: () => smbDialog(r.net) },
          "-",
          {
            label: "移除這個網路磁碟",
            danger: true,
            run: async () => {
              if (await dialog({ title: `移除「${r.name}」?`, text: "只是中斷連線、刪掉設定, 網路上的檔案不會動。", okText: "移除", danger: true })) {
                if (root === roots.indexOf(r)) await go(0, "");
                smbOp({ op: "remove", id: r.net });
              }
            },
          },
        ],
        x,
        y,
      );
    }
    function hostMenu(c, x, y) {
      menu(
        [
          { label: "列出分享", run: () => showHost(c.id) },
          { label: "編輯…", run: () => smbDialog(c.id) },
          "-",
          {
            label: "移除這台主機",
            danger: true,
            run: async () => {
              if (await dialog({ title: `移除「${c.name}」?`, text: "已經打開過的分享會留在左邊, 要的話另外移除。", okText: "移除", danger: true })) {
                if (mode === "host" && hostId === c.id) await go(0, "");
                smbOp({ op: "remove", id: c.id });
              }
            },
          },
        ],
        x,
        y,
      );
    }

    /** 整台主機: 在清單裡列出它的分享 */
    async function showHost(id, { push = true } = {}) {
      if (push && !(mode === "host" && hostId === id)) {
        history.push({ root, path, mode, host: hostId });
        future = [];
      }
      mode = "host";
      hostId = id;
      selected.clear();
      renderSide();
      await loadHost();
    }
    async function loadHost() {
      hostShares = null;
      render();
      const my = hostId;
      try {
        const r = await post(`${base}/api/files/smb`, { op: "host_shares", id: my });
        if (hostId !== my || mode !== "host") return;
        hostShares = r.shares;
      } catch (e) {
        if (hostId !== my || mode !== "host") return;
        hostShares = { error: e.message };
      }
      render();
    }
    function renderHost() {
      selbar.hidden = true;
      list.replaceChildren();
      const c = hosts.find((x) => x.id === hostId);
      if (!hostShares) {
        list.append(h("div", "fm-empty", "讀取分享中…"));
        status.textContent = "";
        return;
      }
      if (hostShares.error) {
        list.append(h("div", "fm-empty", hostShares.error));
        status.textContent = "";
        return;
      }
      if (!hostShares.length) list.append(h("div", "fm-empty", "這台主機沒有可以看的分享(可能要在「編輯」填帳號密碼)"));
      for (const sh of hostShares) {
        const r = h("button", "fm-row fm-hostshare");
        const name = h("span", "fm-name");
        name.innerHTML = typeIcon("dir");
        name.append(h("span", null, sh.name));
        r.append(name, h("span", "fm-hostshare-hint", sh.id != null && roots.some((x) => x.net === sh.id && x.ok) ? "已連上" : ""));
        r.title = `\\\\${c?.host || ""}\\${sh.name}`;
        r.addEventListener("click", () => openShare(sh.name));
        list.append(r);
      }
      status.textContent = `${hostShares.length} 個分享`;
    }
    async function openShare(name) {
      toast(`連線 ${name}…`);
      try {
        const r = await post(`${base}/api/files/smb`, { op: "open_share", id: hostId, share: name });
        await loadRoots();
        const i = roots.findIndex((x) => x.net === r.id);
        if (i >= 0) go(i, "");
      } catch (e) {
        toast(e.message, false);
      }
    }

    /** 新增 / 編輯網路磁碟的視窗 */
    async function smbDialog(id = null) {
      let cur = {};
      if (id != null) {
        try {
          cur = ((await req(`${base}/api/files/smb`)).conns || []).find((c) => c.id === id) || {};
        } catch (e) {
          return toast(e.message, false);
        }
      }
      const wrap = h("div", "fm-modal");
      const box = h("div", "fm-dialog fm-smb");
      box.append(h("h3", null, id != null ? "編輯網路磁碟" : "連線網路磁碟"));
      box.append(h("p", null, "Samba / Windows 共用資料夾 / NAS。連上之後在左邊多一個位置, 可以直接複製、搬移、預覽。"));
      const field = (label, value = "", attrs = {}) => {
        const l = h("label", "fm-field");
        l.append(h("span", null, label));
        const inp = h("input", "fm-input");
        inp.value = value;
        inp.spellcheck = false;
        inp.autocapitalize = "off";
        Object.assign(inp, attrs);
        l.append(inp);
        box.append(l);
        return inp;
      };
      const host = field("主機", cur.host, { placeholder: "nas.local、192.168.1.10 或 \\\\nas\\分享" });
      const share = field("分享名稱", cur.share, { placeholder: "空白 = 整台主機, 點進去再選分享" });
      const listBtn = h("button", "fm-btn", "列出分享");
      listBtn.type = "button";
      share.parentElement.append(listBtn);
      const shares = h("div", "fm-smb-list");
      box.append(shares);
      const user = field("帳號", cur.user, { placeholder: "空白 = 訪客", autocomplete: "off" });
      const pass = field("密碼", "", { type: "password", autocomplete: "new-password", placeholder: cur.has_password ? "不變(留空)" : "" });
      const domain = field("網域(通常不用填)", cur.domain, { placeholder: "WORKGROUP" });
      const name = field("顯示名稱(可以不填)", cur.name);
      const msg = h("p", "fm-smb-msg");
      box.append(msg);
      const btns = h("div", "fm-dialog-btns");
      const cancel = h("button", "fm-btn", "取消");
      const ok = h("button", "fm-btn primary", id != null ? "儲存並重新連線" : "連線");
      btns.append(cancel, ok);
      box.append(btns);
      wrap.append(box);
      el.append(wrap);
      const done = () => {
        wrap.remove();
        el.focus();
      };
      const body = () => ({ host: host.value, share: share.value, user: user.value, password: pass.value, domain: domain.value, name: name.value });
      cancel.addEventListener("click", done);
      wrap.addEventListener("click", (e) => e.target === wrap && done());
      box.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") done();
        else if (e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT") ok.click();
      });
      listBtn.addEventListener("click", async () => {
        listBtn.disabled = true;
        shares.textContent = "讀取中…";
        try {
          const r = await post(`${base}/api/files/smb`, { op: "shares", ...body() });
          shares.replaceChildren();
          if (!r.shares.length) shares.textContent = "沒有看到分享(可能要先填帳號密碼)";
          for (const n of r.shares) {
            const b = h("button", "fm-chip", n);
            b.type = "button";
            b.addEventListener("click", () => (share.value = n));
            shares.append(b);
          }
        } catch (e) {
          shares.textContent = e.message;
        }
        listBtn.disabled = false;
      });
      ok.addEventListener("click", async () => {
        ok.disabled = true;
        msg.textContent = "連線中…(主機沒回應最多等 25 秒)";
        msg.classList.remove("err");
        try {
          const r = await post(`${base}/api/files/smb`, { op: id != null ? "update" : "add", id: id ?? 0, ...body() });
          done();
          toast(r.message);
          await loadRoots();
          const nid = id ?? r.id;
          if (hosts.some((x) => x.id === nid)) return showHost(nid);
          const i = roots.findIndex((x) => x.net === nid);
          if (i >= 0) go(i, "");
        } catch (e) {
          msg.textContent = e.message;
          msg.classList.add("err");
          ok.disabled = false;
        }
      });
      setTimeout(() => host.focus(), 30);
    }

    async function go(r, p, { push = true } = {}) {
      if (push && (r !== root || p !== path || mode !== "files")) {
        history.push({ root, path, mode, host: hostId });
        future = [];
      }
      mode = "files";
      root = r;
      path = p;
      selected.clear();
      anchor = null;
      selecting = false;
      filter = "";
      filterEl.value = "";
      remember();
      renderSide();
      await refresh();
    }

    // quiet: 定時檢查用, 內容沒變就不重畫(選取、捲動都不動), 讀不到也不顯示錯誤
    async function refresh(keepScroll = false, quiet = false) {
      if (mode === "trash") return quiet ? undefined : loadTrash(keepScroll);
      if (mode === "host") return quiet ? undefined : loadHost();
      const top = list.scrollTop;
      const at = `${root}|${path}`;
      try {
        const res = await req(`${base}/api/files/list?${qs({ root, path })}`);
        // 等待中換了資料夾: 這份已經過時
        if (at !== `${root}|${path}` || mode !== "files" || closed) return;
        if (quiet && JSON.stringify(res.entries) === JSON.stringify(entries)) return;
        entries = res.entries;
      } catch (e) {
        if (quiet) return;
        entries = [];
        renderCrumbs();
        list.replaceChildren(h("div", "fm-empty", e.message));
        status.textContent = "";
        // 資料夾不見了(被刪除、改名): 回到上一層
        if (e.status === 404 && path) {
          toast(`${e.message}: ${path}`, false);
          return go(root, parentOf(path), { push: false });
        }
        return;
      }
      // 不在列表裡的選取拿掉
      for (const n of [...selected]) if (!entries.some((e) => e.name === n)) selected.delete(n);
      render();
      if (keepScroll) list.scrollTop = top;
    }

    // ---------------------------------------------------------------- 畫面
    function visible() {
      const f = filter.toLowerCase();
      const out = entries.filter((e) => (showHidden || !e.name.startsWith(".")) && (!f || e.name.toLowerCase().includes(f)));
      const dir = sort.asc ? 1 : -1;
      const cmpName = (a, b) => a.name.localeCompare(b.name, "zh-Hant", { numeric: true, sensitivity: "base" });
      out.sort((a, b) => {
        if (a.dir !== b.dir) return a.dir ? -1 : 1; // 資料夾在前
        let c = 0;
        if (sort.key === "size") c = a.size - b.size;
        else if (sort.key === "mtime") c = a.mtime - b.mtime;
        else if (sort.key === "kind") c = kindOf(a).localeCompare(kindOf(b)) || extOf(a.name).localeCompare(extOf(b.name));
        return (c || cmpName(a, b)) * dir;
      });
      return out;
    }

    function renderCrumbs() {
      crumbs.replaceChildren();
      const navBtns = el.querySelector(".fm-nav");
      navBtns.querySelector('[data-act="back"]').disabled = !history.length;
      navBtns.querySelector('[data-act="fwd"]').disabled = !future.length;
      navBtns.querySelector('[data-act="up"]').disabled = mode !== "files" || !path;
      if (mode === "host") {
        crumbs.append(h("span", "fm-crumb cur", `\\\\${hosts.find((x) => x.id === hostId)?.host || ""}`));
        return;
      }
      if (mode === "trash") {
        crumbs.append(h("span", "fm-crumb cur", "資源回收桶"));
        return;
      }
      const parts = path ? path.split("/") : [];
      const rootBtn = h("button", `fm-crumb ${parts.length ? "" : "cur"}`, roots[root]?.name || "");
      rootBtn.addEventListener("click", () => go(root, ""));
      dropTarget(rootBtn, () => ({ root, path: "" }));
      crumbs.append(rootBtn);
      parts.forEach((p, i) => {
        crumbs.append(h("span", "fm-crumb-sep", "›"));
        const sub = parts.slice(0, i + 1).join("/");
        const b = h("button", `fm-crumb ${i === parts.length - 1 ? "cur" : ""}`, p);
        b.addEventListener("click", () => go(root, sub));
        dropTarget(b, () => ({ root, path: sub }));
        crumbs.append(b);
      });
      // 手機: 捲到最後一層
      crumbs.scrollLeft = crumbs.scrollWidth;
    }

    function render() {
      renderCrumbs();
      pasteBtn.hidden = !myClip() || mode !== "files";
      el.querySelectorAll('[data-act="mkdir"], [data-act="newfile"], [data-act="del"], .fm-tools label').forEach((b) => (b.hidden = mode !== "files"));
      filterEl.hidden = mode !== "files";
      if (mode === "trash") return renderTrash();
      if (mode === "host") return renderHost();
      const items = visible();
      list.replaceChildren();
      list.classList.toggle("selecting", selecting || selected.size > 0);
      if (!mobile) {
        const head = h("div", "fm-row fm-head");
        for (const [key, label] of [
          ["name", "名稱"],
          ["mtime", "修改日期"],
          ["size", "大小"],
          ["kind", "類型"],
        ]) {
          const c = h("button", `fm-col fm-c-${key}`, label);
          if (sort.key === key) c.append(h("span", "fm-sort", sort.asc ? "▲" : "▼"));
          c.addEventListener("click", () => {
            sort = sort.key === key ? { key, asc: !sort.asc } : { key, asc: key === "name" || key === "kind" };
            remember();
            render();
          });
          head.append(c);
        }
        list.append(head);
      }
      if (!items.length) {
        list.append(h("div", "fm-empty", filter ? "沒有符合的項目" : "這個資料夾是空的"));
      }
      for (const e of items) list.append(row(e));
      const hidden = entries.length - entries.filter((e) => showHidden || !e.name.startsWith(".")).length;
      const total = items.filter((e) => !e.dir).reduce((s, e) => s + e.size, 0);
      status.textContent =
        `${items.length} 個項目` +
        (total ? ` · ${size(total)}` : "") +
        (hidden ? ` · ${hidden} 個隱藏` : "") +
        (clipboard ? ` · 剪貼簿 ${clipboard.names.length} 項(${clipboard.mode === "cut" ? "剪下" : "複製"})` : "");
      renderSelbar();
    }

    function row(e) {
      const kind = kindOf(e);
      const r = h("div", `fm-row ${selected.has(e.name) ? "sel" : ""} ${e.name.startsWith(".") ? "hidden-file" : ""}`);
      r.dataset.name = e.name;
      if (myClip()?.mode === "cut" && clipboard.root === root && clipboard.dir === path && clipboard.names.includes(e.name)) r.classList.add("cut");
      const name = h("div", "fm-col fm-c-name");
      const check = h("span", "fm-check");
      check.innerHTML = ICON.check;
      name.innerHTML = typeIcon(kind);
      name.prepend(check);
      const label = h("span", "fm-name", e.name);
      if (e.link) label.append(h("span", "fm-link", "↪"));
      name.append(label);
      if (mobile) {
        const sub = h("span", "fm-sub", e.dir ? when(e.mtime) : `${size(e.size)} · ${when(e.mtime)}`);
        name.append(sub);
        const more = h("button", "fm-ib fm-row-more");
        more.innerHTML = ICON.more;
        more.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (!selected.has(e.name)) {
            selected.clear();
            selected.add(e.name);
          }
          itemMenu(e, 0, 0);
        });
        r.append(name, more);
      } else {
        r.append(
          name,
          h("div", "fm-col fm-c-mtime", when(e.mtime)),
          h("div", "fm-col fm-c-size", e.dir ? "—" : size(e.size)),
          h("div", "fm-col fm-c-kind", KIND_LABEL[kind]),
        );
      }

      // 點選
      r.addEventListener("click", (ev) => {
        if (mobile) {
          if (selecting || ev.target.closest(".fm-check")) {
            toggle(e.name);
            if (!selected.size) selecting = false;
            return render();
          }
          return open(e);
        }
        if (ev.shiftKey && anchor != null) {
          const names = visible().map((x) => x.name);
          const a = names.indexOf(anchor);
          const b = names.indexOf(e.name);
          if (!(ev.ctrlKey || ev.metaKey)) selected.clear();
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(names[i]);
        } else if (ev.ctrlKey || ev.metaKey) {
          toggle(e.name);
          anchor = e.name;
        } else {
          selected.clear();
          selected.add(e.name);
          anchor = e.name;
        }
        updateSelection();
      });
      if (!mobile) r.addEventListener("dblclick", () => open(e));
      r.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        if (!selected.has(e.name)) {
          selected.clear();
          selected.add(e.name);
          anchor = e.name;
          updateSelection();
        }
        itemMenu(e, ev.clientX, ev.clientY);
      });
      // 手機: 長按進入選取模式
      if (mobile) {
        let timer = null;
        let moved = false;
        r.addEventListener(
          "touchstart",
          () => {
            moved = false;
            timer = setTimeout(() => {
              if (moved) return;
              selecting = true;
              selected.add(e.name);
              navigator.vibrate?.(15);
              render();
              r.dataset.longpress = "1";
            }, 500);
          },
          { passive: true },
        );
        r.addEventListener(
          "touchmove",
          () => {
            moved = true;
            clearTimeout(timer);
          },
          { passive: true },
        );
        r.addEventListener("touchend", (ev) => {
          clearTimeout(timer);
          if (r.dataset.longpress) {
            delete r.dataset.longpress;
            ev.preventDefault(); // 長按後不要觸發 click
          }
        });
      }

      // 拖放: 拖出去搬移, 資料夾可以接收
      if (!mobile) {
        r.draggable = true;
        r.addEventListener("dragstart", (ev) => {
          if (!selected.has(e.name)) {
            selected.clear();
            selected.add(e.name);
            updateSelection();
          }
          ev.dataTransfer.effectAllowed = "copyMove";
          ev.dataTransfer.setData("application/x-cng6-files", JSON.stringify({ base, root, dir: path, names: [...selected] }));
          dragging = true;
        });
        r.addEventListener("dragend", () => (dragging = false));
        if (e.dir) dropTarget(r, () => ({ root, path: join(path, e.name) }), e.name);
      }
      return r;
    }

    function toggle(name) {
      if (selected.has(name)) selected.delete(name);
      else selected.add(name);
    }

    /** 只更新選取狀態(不重畫整個列表) */
    function updateSelection() {
      for (const r of list.querySelectorAll(".fm-row[data-name]")) r.classList.toggle("sel", selected.has(r.dataset.name));
      list.classList.toggle("selecting", selecting || selected.size > 0);
      if (mode === "trash") renderTrashSelbar();
      else renderSelbar();
    }

    function selectedEntries() {
      return entries.filter((e) => selected.has(e.name));
    }

    function renderSelbar() {
      const sel = selectedEntries();
      el.querySelector('[data-act="del"]').disabled = !sel.length;
      selbar.hidden = !sel.length || (!mobile && sel.length < 2 && !selecting);
      if (selbar.hidden) return;
      selbar.replaceChildren(h("span", "fm-selcount", `已選 ${sel.length} 項`));
      const add = (label, fn, cls = "") => {
        const b = h("button", `fm-btn small ${cls}`, label);
        b.addEventListener("click", fn);
        selbar.append(b);
      };
      add("下載", () => download(sel));
      add("移動到…", () => moveTo("move"));
      add("複製", () => setClipboard("copy"));
      add("剪下", () => setClipboard("cut"));
      if (sel.length === 1) add("改名", () => rename(sel[0]));
      add("刪除", () => trashSelected(), "danger");
      add(mobile ? "取消" : "取消選取", () => {
        selected.clear();
        selecting = false;
        render();
      });
      if (mobile) {
        const all = h("button", "fm-btn small", "全選");
        all.addEventListener("click", () => {
          for (const e of visible()) selected.add(e.name);
          render();
        });
        selbar.insertBefore(all, selbar.children[1]);
      }
    }

    // ---------------------------------------------------------------- 拖放
    function dragData(e) {
      let d = null;
      try {
        d = JSON.parse(e.dataTransfer.getData("application/x-cng6-files"));
      } catch {
        return null;
      }
      return d;
    }
    /** 可以放東西進去的地方(資料夾、路徑、側邊欄) */
    function dropTarget(node, where, selfName) {
      if (mobile) return;
      node.addEventListener("dragover", (e) => {
        const internal = e.dataTransfer.types.includes("application/x-cng6-files");
        const files = e.dataTransfer.types.includes("Files");
        if (!internal && !files) return;
        // 不能拖到自己身上
        if (internal && selfName && selected.has(selfName)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = internal && !(e.ctrlKey || e.altKey) ? "move" : "copy";
        node.classList.add("drop");
      });
      node.addEventListener("dragleave", () => node.classList.remove("drop"));
      node.addEventListener("drop", (e) => {
        node.classList.remove("drop");
        const to = where();
        if (e.dataTransfer.files.length && !e.dataTransfer.types.includes("application/x-cng6-files")) {
          e.preventDefault();
          e.stopPropagation();
          dropEl.hidden = true;
          return uploadFiles(dropItems(e.dataTransfer), to.root, to.path);
        }
        const d = dragData(e);
        if (!d) return;
        e.preventDefault();
        e.stopPropagation();
        transfer(e.ctrlKey || e.altKey ? "copy" : "move", d, to);
      });
    }

    // 拖檔案進來上傳(放在目前的資料夾)
    if (!mobile) {
      let depth = 0;
      el.addEventListener("dragenter", (e) => {
        if (mode !== "files" || !e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes("application/x-cng6-files")) return;
        depth++;
        dropEl.hidden = false;
      });
      el.addEventListener("dragleave", () => {
        if (--depth <= 0) {
          depth = 0;
          dropEl.hidden = true;
        }
      });
      el.addEventListener("dragover", (e) => {
        if (mode !== "files") return;
        // 內部拖放(例如從桌面拖過來): 放在清單空白處 = 搬到目前的資料夾
        if (e.dataTransfer.types.includes("application/x-cng6-files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = e.ctrlKey || e.altKey ? "copy" : "move";
        } else if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      });
      el.addEventListener("drop", (e) => {
        depth = 0;
        dropEl.hidden = true;
        if (mode !== "files") return;
        if (e.dataTransfer.types.includes("application/x-cng6-files")) {
          if (e.defaultPrevented) return; // 已經被資料夾、側邊欄處理
          const d = dragData(e);
          if (!d) return;
          e.preventDefault();
          // 同一個資料夾裡拖來拖去: 不用做什麼
          if (d.root === root && d.dir === path) return;
          transfer(e.ctrlKey || e.altKey ? "copy" : "move", d, { root, path });
          return;
        }
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        uploadFiles(dropItems(e.dataTransfer), root, path);
      });
    }

    // ---------------------------------------------------------------- 操作
    async function op(body) {
      try {
        const res = await post(`${base}/api/files/op`, body);
        report(res);
        changed(el, base);
        return res;
      } catch (e) {
        toast(e.message, false);
        return null;
      }
    }

    async function mkdir() {
      const name = await dialog({ title: "新增資料夾", input: "新資料夾", okText: "建立" });
      if (!name) return;
      const res = await op({ op: "mkdir", root, path, name });
      if (res) {
        await refresh(true);
        selectOnly(res.name);
      }
    }

    async function newFile() {
      const name = await dialog({ title: "新增檔案", input: "新檔案.txt", okText: "建立", select: 3 });
      if (!name) return;
      const res = await op({ op: "newfile", root, path, name });
      if (res) {
        await refresh(true);
        selectOnly(res.name);
        const e = entries.find((x) => x.name === res.name);
        if (e) editText(e);
      }
    }

    function selectOnly(name) {
      if (!name) return;
      selected.clear();
      selected.add(name);
      anchor = name;
      updateSelection();
      list.querySelector(`.fm-row[data-name="${CSS.escape(name)}"]`)?.scrollIntoView({ block: "nearest" });
    }

    async function rename(e) {
      const dot = e.dir ? -1 : e.name.lastIndexOf(".");
      const name = await dialog({ title: "重新命名", input: e.name, okText: "改名", select: dot > 0 ? dot : e.name.length });
      if (!name || name === e.name) return;
      const res = await op({ op: "rename", root, path: join(path, e.name), name });
      if (res) {
        await refresh(true);
        selectOnly(res.name);
      }
    }

    async function trashPaths(r, paths) {
      if (!paths.length) return;
      const what = paths.length === 1 ? `「${paths[0].split("/").pop()}」` : `${paths.length} 個項目`;
      const ok = await dialog({ title: "移到資源回收桶", text: `要把${what}移到資源回收桶嗎? 之後可以從回收桶還原。`, okText: "移到回收桶", danger: true });
      if (!ok) return;
      const res = await op({ op: "trash", root: r, paths });
      if (res) {
        selected.clear();
        refresh(true);
      }
    }
    const trashSelected = () =>
      trashPaths(
        root,
        selectedEntries().map((e) => join(path, e.name)),
      );

    function setClipboard(m) {
      const names = selectedEntries().map((e) => e.name);
      if (!names.length) return;
      clipboard = { mode: m, root, dir: path, names, base };
      toast(`已${m === "cut" ? "剪下" : "複製"} ${names.length} 項, 到目的地按「貼上」`);
      if (mobile) {
        selected.clear();
        selecting = false;
      }
      render();
    }

    // 別台的也可以貼上(由瀏覽器下載再上傳)
    const myClip = () => clipboard;

    async function paste() {
      if (!myClip()) return;
      const c = clipboard;
      // 剪下再貼回同一個資料夾: 什麼都不用做
      if (c.mode === "cut" && (c.base || "") === base && c.root === root && c.dir === path) {
        clipboard = null;
        return render();
      }
      const res = await transfer(c.mode === "cut" ? "move" : "copy", c, { root, path });
      if (res && c.mode === "cut") clipboard = null;
      render();
    }

    /** 選目的地資料夾的視窗(移動到…、複製到…); 回傳 {root, path} 或 null */
    function pickFolder({ title, okText, names }) {
      return new Promise((resolve) => {
        let pr = root;
        let pp = path;
        const wrap = h("div", "fm-modal");
        const box = h("div", "fm-dialog fm-picker");
        const head = h("h3", null, title);
        const where = h("div", "fm-pick-where");
        const rootSel = h("select", "fm-pick-root");
        roots.forEach((r, i) => {
          const o = h("option", null, r.name);
          o.value = i;
          o.disabled = !r.ok;
          rootSel.append(o);
        });
        const up = h("button", "fm-ib fm-pick-up");
        up.innerHTML = ICON.up;
        up.title = "上一層";
        const crumb = h("div", "fm-pick-path");
        where.append(rootSel, up, crumb);
        const listEl = h("div", "fm-pick-list");
        const note = h("div", "fm-pick-note");
        const btns = h("div", "fm-dialog-btns");
        const mk = h("button", "fm-btn fm-pick-mkdir", "新增資料夾");
        const cancel = h("button", "fm-btn", "取消");
        const ok = h("button", "fm-btn primary", okText);
        btns.append(mk, cancel, ok);
        box.append(head, where, listEl, note, btns);
        wrap.append(box);
        el.append(wrap);
        // 搬移的項目裡的資料夾: 不能放到自己裡面
        const movingDirs = names.filter((n) => entries.some((e) => e.name === n && e.dir)).map((n) => join(path, n));
        const blocked = (r, p) => r === root && movingDirs.some((d) => p === d || p.startsWith(`${d}/`));
        let seq = 0;
        async function show() {
          const my = ++seq;
          rootSel.value = pr;
          up.disabled = !pp;
          crumb.textContent = `/${pp}`;
          crumb.title = `${roots[pr]?.path || ""}/${pp}`;
          listEl.replaceChildren(h("div", "fm-pick-empty", "讀取中…"));
          let dirs = [];
          try {
            const res = await req(`${base}/api/files/list?${qs({ root: pr, path: pp })}`);
            dirs = res.entries
              .filter((e) => e.dir && (showHidden || !e.name.startsWith(".")))
              .sort((a, b) => a.name.localeCompare(b.name, "zh-Hant", { numeric: true }));
          } catch (e) {
            if (my === seq) listEl.replaceChildren(h("div", "fm-pick-empty", e.message));
            return;
          }
          if (my !== seq) return;
          listEl.replaceChildren();
          for (const d of dirs) {
            const sub = join(pp, d.name);
            const b = h("button", "fm-pick-item");
            b.innerHTML = typeIcon("dir");
            b.append(h("span", null, d.name));
            if (blocked(pr, sub)) {
              b.disabled = true;
              b.title = "不能放到自己裡面";
            }
            b.addEventListener("click", () => {
              pp = sub;
              show();
            });
            listEl.append(b);
          }
          if (!dirs.length) listEl.append(h("div", "fm-pick-empty", "沒有子資料夾"));
          const same = pr === root && pp === path;
          const bad = blocked(pr, pp);
          ok.disabled = (same && okText.startsWith("移")) || bad;
          note.textContent = bad ? "不能放到自己裡面" : same ? (okText.startsWith("移") ? "已經在這個資料夾" : "複製到同一個資料夾(會自動改名)") : "";
        }
        const done = (v) => {
          wrap.remove();
          el.focus();
          resolve(v);
        };
        rootSel.addEventListener("change", () => {
          pr = Number(rootSel.value);
          pp = "";
          show();
        });
        up.addEventListener("click", () => {
          pp = parentOf(pp);
          show();
        });
        mk.addEventListener("click", async () => {
          const name = prompt("新資料夾名稱", "新資料夾");
          if (!name || !name.trim()) return;
          try {
            await post(`${base}/api/files/op`, { op: "mkdir", root: pr, path: pp, name: name.trim() });
            pp = join(pp, name.trim());
            show();
          } catch (e) {
            note.textContent = e.message;
          }
        });
        cancel.addEventListener("click", () => done(null));
        wrap.addEventListener("click", (e) => e.target === wrap && done(null));
        ok.addEventListener("click", () => done({ root: pr, path: pp }));
        box.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Escape") done(null);
          else if (e.key === "Backspace" && pp && e.target.tagName !== "SELECT") {
            e.preventDefault();
            up.click();
          }
        });
        show();
        setTimeout(() => ok.focus(), 30);
      });
    }

    /** 選取的項目移動到(或複製到)另一個資料夾 */
    async function moveTo(kind = "move") {
      const sel = selectedEntries();
      if (!sel.length) return;
      const names = sel.map((e) => e.name);
      const what = names.length === 1 ? `「${names[0]}」` : `${names.length} 項`;
      const to = await pickFolder({ title: `${kind === "move" ? "移動" : "複製"} ${what} 到…`, okText: kind === "move" ? "移到這裡" : "複製到這裡", names });
      if (!to) return;
      const res = await transfer(kind, { root, dir: path, names }, to);
      if (res && kind === "move" && !res.errors?.length) {
        selected.clear();
        selecting = false;
        render();
      }
    }

    async function transfer(kind, src, to) {
      const sb = src.base || "";
      const tb = to.base ?? base;
      if (sb !== tb) return crossTransfer(kind, src, { ...to, base: tb });
      if (tb !== base) {
        // 目的地是另一個面板(同一台但不是這個視窗的機器)
        const res = await keepGoing(paintJobs, jobText(kind, src.names), () =>
          opAt(tb, { op: kind, root: src.root, paths: src.names.map((n) => join(src.dir, n)), to_root: to.root, to: to.path }),
        );
        if (res && !closed) refresh(true);
        return res;
      }
      if (src.root === to.root && src.dir === to.path && kind === "move") return null;
      const res = await keepGoing(paintJobs, jobText(kind, src.names), () =>
        op({ op: kind, root: src.root, paths: src.names.map((n) => join(src.dir, n)), to_root: to.root, to: to.path }),
      );
      if (res && !closed) refresh(true);
      return res;
    }

    const jobText = (kind, names) => `${kind === "move" ? "搬移" : "複製"}中… ${names.length === 1 ? names[0] : `${names.length} 項`}`;

    async function opAt(b, body) {
      try {
        const res = await post(`${b}/api/files/op`, body);
        report(res);
        changed(el, b);
        ctl?.other()?.refresh();
        return res;
      } catch (e) {
        toast(e.message, false);
        return null;
      }
    }

    /** 不同機器之間: 瀏覽器從來源下載, 再上傳到目的地(資料夾一層一層建); 搬移 = 全部成功後刪掉來源 */
    const crossTransfer = (kind, src, to) => keepGoing(paintJobs, `${kind === "move" ? "搬移" : "複製"}中…`, (job) => crossTransferNow(kind, src, to, job));
    async function crossTransferNow(kind, src, to, job) {
      const sb = src.base || "";
      const tb = to.base || "";
      const list = async (b, r, p) => (await req(`${b}/api/files/list?${qs({ root: r, path: p })}`)).entries;
      const errors = [];
      let files = 0;
      let bytes = 0;
      const uniqueIn = (names, n) => {
        if (!names.has(n)) return n;
        const dot = n.lastIndexOf(".");
        const [stem, ext] = dot > 0 ? [n.slice(0, dot), n.slice(dot)] : [n, ""];
        for (let i = 2; ; i++) if (!names.has(`${stem} (${i})${ext}`)) return `${stem} (${i})${ext}`;
      };
      async function copyFile(e, from, toDir) {
        if (e.size > CROSS_LIMIT) throw new Error(`${e.name}: 超過 100 MB, 不同機器之間不能直接傳`);
        job.set(`${kind === "move" ? "搬移" : "複製"}到另一台中… 第 ${files + 1} 個: ${e.name}`);
        const r = await fetch(`${sb}/files/raw?${qs({ root: src.root, path: from })}`);
        if (!r.ok) throw new Error(`${e.name}: 無法讀取(${r.status})`);
        const blob = await r.blob();
        const u = await fetch(`${tb}/api/files/upload?${qs({ root: to.root, path: toDir, name: e.name })}`, { method: "PUT", body: blob });
        if (!u.ok) throw new Error(`${e.name}: ${(await u.text()) || u.status}`);
        files++;
        bytes += blob.size;
      }
      async function copyDir(name, from, toDir, taken) {
        const n = uniqueIn(taken, name);
        await post(`${tb}/api/files/op`, { op: "mkdir", root: to.root, path: toDir, name: n });
        const dst = join(toDir, n);
        for (const e of await list(sb, src.root, from)) {
          if (e.dir) await copyDir(e.name, join(from, e.name), dst, new Set());
          else await copyFile(e, join(from, e.name), dst);
        }
      }
      let srcEntries;
      let dstNames;
      try {
        srcEntries = await list(sb, src.root, src.dir);
        dstNames = new Set((await list(tb, to.root, to.path)).map((e) => e.name));
      } catch (e) {
        toast(e.message, false);
        return null;
      }
      const done = [];
      for (const name of src.names) {
        const e = srcEntries.find((x) => x.name === name);
        if (!e) {
          errors.push(`${name}: 找不到`);
          continue;
        }
        try {
          if (e.dir) await copyDir(name, join(src.dir, name), to.path, dstNames);
          else await copyFile(e, join(src.dir, name), to.path);
          done.push(name);
        } catch (err) {
          errors.push(err.message);
        }
      }
      // 搬移: 成功的才刪掉來源(移到那台的回收桶)
      if (kind === "move" && done.length) {
        try {
          await post(`${sb}/api/files/op`, { op: "trash", root: src.root, paths: done.map((n) => join(src.dir, n)) });
        } catch (err) {
          errors.push(`無法刪除來源: ${err.message}`);
        }
      }
      const mb = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
      report({ message: `已${kind === "move" ? "搬移" : "複製"} ${done.length} 項(${files} 個檔案, ${mb})`, errors });
      changed(el, base);
      refresh(true);
      ctl?.other()?.refresh();
      return done.length ? { ok: true } : null;
    }

    /** 雙欄: 選取的項目複製 / 搬到另一邊目前的資料夾 */
    function toOther(kind) {
      const o = ctl?.other();
      if (!o) return;
      const names = selectedEntries().map((e) => e.name);
      if (!names.length) return toast("先選取要" + (kind === "move" ? "搬移" : "複製") + "的項目", false);
      const loc = o.loc();
      if (loc.mode !== "files") return toast("另一邊在看資源回收桶", false);
      if (loc.base === base && loc.root === root && loc.path === path) return toast("兩邊是同一個資料夾", false);
      transfer(kind, { base, root, dir: path, names }, { base: loc.base, root: loc.root, path: loc.path });
    }

    function rawUrl(e, dl = false) {
      return `${base}/files/raw?${qs({ root, path: join(path, e.name), ...(dl ? { dl: 1 } : {}) })}`;
    }

    function download(sel) {
      if (!sel.length) return;
      const a = h("a");
      if (sel.length === 1 && !sel[0].dir) a.href = rawUrl(sel[0], true);
      else {
        a.href = `${base}/files/zip?${qs({ root, path, names: JSON.stringify(sel.map((e) => e.name)) })}`;
        toast("壓縮中, 下載馬上開始…");
      }
      a.download = "";
      document.body.append(a);
      a.click();
      a.remove();
    }

    async function unzip(e) {
      toast("解壓縮中…");
      const res = await op({ op: "unzip", root, path: join(path, e.name) });
      if (res) {
        await refresh(true);
        selectOnly(res.name);
      }
    }

    async function info(e) {
      const rows = [
        ["名稱", e.name],
        ["類型", KIND_LABEL[kindOf(e)] + (e.link ? "(捷徑)" : "")],
        ["位置", `${roots[root]?.path || ""}/${path}`.replace(/\/$/, "")],
        ["修改時間", e.mtime ? new Date(e.mtime * 1000).toLocaleString("zh-TW", { hour12: false }) : ""],
      ];
      if (!e.dir) rows.push(["大小", `${size(e.size)}${e.size >= 1024 ? `(${e.size.toLocaleString()} 位元組)` : ""}`]);
      const wrap = h("div", "fm-modal");
      const box = h("div", "fm-dialog fm-info");
      box.innerHTML = typeIcon(kindOf(e));
      box.append(h("h3", null, e.name));
      const tbl = h("dl");
      const usageEl = h("dd", null, "計算中…");
      for (const [k, v] of rows) tbl.append(h("dt", null, k), h("dd", null, v));
      if (e.dir) tbl.append(h("dt", null, "內容"), usageEl);
      box.append(tbl);
      const btns = h("div", "fm-dialog-btns");
      const ok = h("button", "fm-btn primary", "關閉");
      btns.append(ok);
      box.append(btns);
      wrap.append(box);
      el.append(wrap);
      const close = () => wrap.remove();
      ok.addEventListener("click", close);
      wrap.addEventListener("click", (ev) => ev.target === wrap && close());
      ok.focus();
      if (e.dir) {
        try {
          const u = await req(`${base}/api/files/usage?${qs({ root, path: join(path, e.name) })}`);
          usageEl.textContent = `${u.files.toLocaleString()} 個檔案, ${size(u.bytes)}${u.partial ? "(項目太多, 只算了一部分)" : ""}`;
        } catch (err) {
          usageEl.textContent = err.message;
        }
      }
    }

    function itemMenu(e, x, y) {
      const sel = selectedEntries();
      const many = sel.length > 1;
      const kind = kindOf(e);
      menu(
        [
          !many && { label: e.dir ? "開啟" : "開啟 / 預覽", run: () => open(e), hint: "Enter" },
          !many && kind === "file" && { label: "以文字編輯", run: () => editText(e) },
          { label: many || e.dir ? "壓縮下載" : "下載", run: () => download(sel.length ? sel : [e]) },
          !many && !e.dir && kind !== "archive" && { label: "壓縮下載", run: () => download([e]) },
          !many && extOf(e.name) === "zip" && { label: "解壓縮到這裡", run: () => unzip(e) },
          "-",
          ctl?.other() && { label: "複製到另一邊", run: () => toOther("copy"), hint: "F5" },
          ctl?.other() && { label: "搬到另一邊", run: () => toOther("move"), hint: "F6" },
          { label: "移動到…", run: () => moveTo("move"), hint: "Ctrl+M" },
          { label: "複製到…", run: () => moveTo("copy") },
          { label: "複製", run: () => setClipboard("copy"), hint: "Ctrl+C" },
          { label: "剪下", run: () => setClipboard("cut"), hint: "Ctrl+X" },
          myClip() &&
            e.dir &&
            !many && {
              label: `貼上到「${e.name}」`,
              run: () =>
                transfer(clipboard.mode === "cut" ? "move" : "copy", clipboard, { root, path: join(path, e.name) }).then(
                  (r) => r && clipboard?.mode === "cut" && (clipboard = null),
                ),
            },
          !many && { label: "重新命名", run: () => rename(e), hint: "F2" },
          !many && { label: "內容", run: () => info(e) },
          !(sel.length ? sel : [e]).some((x) => x.dir) && { label: "傳送到其他機器…", run: () => sendTo(sel.length ? sel : [e]) },
          "-",
          { label: many ? `刪除 ${sel.length} 項` : "刪除", run: trashSelected, danger: true, hint: "Del" },
        ],
        x,
        y,
      );
    }

    function folderMenu(x, y) {
      menu(
        [
          { label: "新增資料夾", run: mkdir },
          { label: "新增檔案", run: newFile },
          { label: "上傳檔案…", run: () => fileInput.click() },
          dirInput.webkitdirectory !== undefined && { label: "上傳資料夾…", run: () => dirInput.click() },
          myClip() && { label: `貼上 ${clipboard.names.length} 項`, run: paste, hint: "Ctrl+V" },
          "-",
          { label: "全選", run: selectAll, hint: "Ctrl+A" },
          { label: showHidden ? "不顯示隱藏檔" : "顯示隱藏檔", run: toggleHidden, hint: "Ctrl+H" },
          { label: "重新整理", run: () => refresh(true) },
          ctl && !mobile && { label: ctl.dual() ? "只顯示一個面板" : "顯示兩個面板(雙欄)", run: () => ctl.toggleDual() },
          path && { label: "壓縮下載這個資料夾", run: () => downloadFolder() },
        ],
        x,
        y,
      );
    }

    /** 傳到 cluster 裡的另一台(放在對方的「收到的檔案」) */
    async function sendTo(sel) {
      let s;
      try {
        s = await req("/api/cluster");
      } catch {
        return toast("無法讀取 cluster", false);
      }
      // 看別台的檔案時: 由那台傳送, 可以傳到這台或其他台
      const nodes = (s.nodes || []).filter((n) => (base ? n.name !== node : !n.me) && (n.me || (n.online && !n.stale)));
      if (!s.connected || !nodes.length) return toast("cluster 沒有其他上線的機器", false);
      menu(
        nodes.map((n) => ({
          label: `傳到 ${n.name}${n.me ? "(這台)" : ""}`,
          run: async () => {
            toast(`傳送中… ${sel.length} 個檔案到 ${n.name}`);
            try {
              const r = await post(`${base}/api/cluster/send`, { node: n.name, root, paths: sel.map((x) => join(path, x.name)) });
              report(r);
            } catch (err) {
              toast(err.message, false);
            }
          },
        })),
        innerWidth / 2,
        innerHeight / 3,
      );
    }

    function selectAll() {
      for (const e of visible()) selected.add(e.name);
      updateSelection();
    }
    function toggleHidden() {
      showHidden = !showHidden;
      remember();
      render();
      toast(showHidden ? "顯示隱藏檔" : "不顯示隱藏檔");
    }
    function downloadFolder() {
      const a = h("a");
      a.href = `${base}/files/zip?${qs({ root, path: parentOf(path), names: JSON.stringify([path.split("/").pop()]) })}`;
      a.download = "";
      document.body.append(a);
      a.click();
      a.remove();
    }

    // ---------------------------------------------------------------- 上傳
    function uploadOne(file, r, dir, onProgress) {
      return new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open("PUT", `${base}/api/files/upload?${qs({ root: r, path: dir, name: file.name })}`);
        x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
        x.onload = () => (x.status < 300 ? resolve(JSON.parse(x.responseText)) : reject(new Error(x.responseText || x.statusText)));
        x.onerror = () => reject(new Error("連線中斷"));
        x.send(file);
      });
    }
    // 傳到哪裡在開始時就決定了: 上傳中換到別的資料夾也會繼續
    // items: File 陣列、上傳項目陣列, 或之後才會有的(拖資料夾進來要先讀完裡面)
    const uploadFiles = (items, r = root, dir = path) => keepGoing(paintJobs, "讀取中…", async (job) => uploadFilesNow(await items, r, dir, job));
    async function uploadFilesNow(items, r, dir, job) {
      const all = items.map((x) => (x instanceof File ? { file: x, dir: "" } : x));
      const dirs = all.filter((x) => x.mkdir);
      const files = all.filter((x) => x.file);
      if (!files.length && !dirs.length) return;
      let ok = 0;
      const errors = [];
      // 先建資料夾(上層先), 已經有的就合併進去
      for (const d of dirs) {
        const parent = d.mkdir.includes("/") ? d.mkdir.slice(0, d.mkdir.lastIndexOf("/")) : "";
        const name = d.mkdir.slice(d.mkdir.lastIndexOf("/") + 1);
        job.set(`建立資料夾 ${d.mkdir}`);
        try {
          await post(`${base}/api/files/op`, { op: "mkdir", root: r, path: join(dir, parent), name });
        } catch (e) {
          if (!e.message.includes("已經存在")) errors.push(`${d.mkdir}: ${e.message}`);
        }
      }
      if (dirs.length) changed(null, base);
      for (let i = 0; i < files.length; i++) {
        const { file: f, dir: sub } = files[i];
        const shown = sub ? `${sub}/${f.name}` : f.name;
        const label = files.length > 1 ? `(${i + 1}/${files.length}) ` : "";
        try {
          job.set(`上傳中 ${label}${shown}`, 0);
          await uploadOne(f, r, join(dir, sub), (p) => job.set(`上傳中 ${label}${shown} ${Math.round(p * 100)}%`, p));
          ok++;
          // 每傳完一個就更新清單(這個視窗和其他看同一台的)
          changed(null, base);
        } catch (e) {
          errors.push(`${shown}: ${e.message}`);
        }
      }
      const what = `${ok} 個檔案${dirs.length ? `(${dirs.length} 個資料夾)` : ""}`;
      if (errors.length) toast(`上傳 ${what} 成功; 失敗: ${errors.join("; ")}`, false);
      else toast(`已上傳 ${what}`);
      if (!closed && r === root && dir === path && mode === "files") refresh(true);
      if (ok) changed(el, base);
    }
    dirInput.addEventListener("change", () => {
      const files = [...dirInput.files];
      dirInput.value = "";
      if (files.length) uploadFiles(folderItems(files));
    });
    fileInput.addEventListener("change", () => {
      const files = [...fileInput.files];
      fileInput.value = "";
      if (files.length) uploadFiles(files);
    });

    // ---------------------------------------------------------------- 開啟 / 預覽
    function open(e) {
      if (e.dir) return go(root, join(path, e.name));
      const kind = kindOf(e);
      if (kind === "image") return viewMedia(e, "image");
      if (kind === "video" || kind === "audio") return viewMedia(e, kind);
      if (kind === "pdf") return viewMedia(e, "pdf");
      if (kind === "word" || kind === "sheet" || kind === "slides") return viewOffice(e);
      if (kind === "text" || kind === "code") return editText(e);
      if (kind === "archive" && extOf(e.name) === "zip") {
        return menu(
          [
            { label: "解壓縮到這裡", run: () => unzip(e) },
            { label: "下載", run: () => download([e]) },
            { label: "內容", run: () => info(e) },
          ],
          innerWidth / 2,
          innerHeight / 3,
        );
      }
      // 不知道的類型: 小檔案試著當文字開, 否則顯示資訊
      if (e.size < 512 * 1024) return editText(e, true);
      info(e);
    }

    /** Word / Excel / PowerPoint: 伺服器轉成 PDF 再看(只能看) */
    async function viewOffice(e) {
      const loc = { root, path: join(path, e.name) };
      const s = sheet(e.name);
      const dl = h("a", "fm-btn small", "下載原檔");
      dl.href = rawUrl(e, true);
      dl.download = "";
      s.actions.append(dl);
      const msg = h("div", "fm-empty", "轉換中…(第一次開要幾秒, 很大的檔案會比較久)");
      s.body.append(msg);
      try {
        await post(`${base}/api/files/office?${qs(loc)}`, {});
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.add("fm-office-err");
        return;
      }
      if (!s.wrap.isConnected) return;
      const url = `${base}/files/office?${qs(loc)}`;
      msg.remove();
      if (!mobile && inlinePdf()) {
        const f = h("iframe", "fm-pdf");
        f.src = url;
        f.title = e.name;
        s.body.append(f);
        return;
      }
      pdfViewer(s, url);
    }

    /** 用 pdf.js 在網頁裡看 PDF: 每一頁捲到附近才畫, 可以放大縮小 */
    async function pdfViewer(s, url) {
      const box = h("div", "fm-office-pages");
      const status = h("div", "fm-empty", "載入中…");
      box.append(status);
      s.body.append(box);
      // 放大縮小(以「符合寬度」為 100%)
      const zoomOut = h("button", "fm-btn small fm-zoom", "−");
      const zoomLabel = h("button", "fm-btn small fm-zoom-label", "100%");
      const zoomIn = h("button", "fm-btn small fm-zoom", "+");
      zoomOut.title = "縮小";
      zoomIn.title = "放大";
      zoomLabel.title = "符合寬度";
      s.actions.prepend(zoomOut, zoomLabel, zoomIn);
      let doc;
      try {
        if (!pdfjsLib) {
          pdfjsLib = import("/pdfjs/pdf.min.mjs").then((lib) => {
            lib.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
            return lib;
          });
          pdfjsLib.catch(() => (pdfjsLib = null));
        }
        const lib = await pdfjsLib;
        const task = lib.getDocument({
          url,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
          wasmUrl: "/pdfjs/wasm/",
          isEvalSupported: false,
        });
        task.onPassword = () => task.destroy();
        doc = await task.promise;
      } catch (err) {
        status.textContent = err?.name === "PasswordException" || /password/i.test(err?.message || "") ? "這個 PDF 有密碼, 請下載後開啟" : `無法顯示: ${err?.message || err}`;
        return;
      }
      if (!s.wrap.isConnected) return doc.destroy();
      status.remove();
      const total = Math.min(doc.numPages, 2000);
      const pages = [];
      let zoom = 1;
      let fit = 0;
      const near = new Set();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      // 捲到附近的頁才畫
      const io = new IntersectionObserver(
        (ents) => {
          for (const en of ents) {
            const p = pages[en.target.dataset.i];
            if (en.isIntersecting) {
              near.add(p);
              draw(p);
            } else near.delete(p);
          }
        },
        { root: box, rootMargin: "600px 0px" },
      );
      for (let i = 1; i <= total; i++) {
        const page = await doc.getPage(i);
        if (!s.wrap.isConnected) {
          io.disconnect();
          return doc.destroy();
        }
        const vp1 = page.getViewport({ scale: 1 });
        const d = h("div", "fm-office-page");
        d.dataset.i = pages.length;
        box.append(d);
        pages.push({ page, vp1, d, drawn: 0, task: null });
        if (i === 1) layout();
        else size(pages[pages.length - 1]);
        io.observe(d);
      }
      if (doc.numPages > total) box.append(h("div", "fm-empty", `只顯示前 ${total} 頁, 完整內容請下載`));
      function size(p) {
        p.w = Math.round(fit * zoom);
        p.d.style.width = `${p.w}px`;
        p.d.style.height = `${Math.round((p.w * p.vp1.height) / p.vp1.width)}px`;
      }
      // measure: 重新量「符合寬度」(第一次、視窗大小變了); 放大縮小只改倍率
      function layout(measure = true) {
        if (measure || !fit) fit = Math.max(200, box.clientWidth - 16);
        pages.forEach(size);
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        near.forEach(draw);
      }
      async function draw(p) {
        if (p.drawn === p.w || !s.wrap.isConnected) return;
        p.task?.cancel();
        const w = p.w;
        p.drawn = w;
        const vp = p.page.getViewport({ scale: (w / p.vp1.width) * dpr });
        const c = document.createElement("canvas");
        c.width = vp.width;
        c.height = vp.height;
        p.task = p.page.render({ canvasContext: c.getContext("2d"), viewport: vp });
        try {
          await p.task.promise;
          p.d.replaceChildren(c);
        } catch {
          if (p.drawn === w) p.drawn = 0; // 被取消(又放大縮小了)
        }
      }
      const setZoom = (z) => {
        // 放大縮小時保持看著同一個地方
        const ratio = box.scrollTop / Math.max(1, box.scrollHeight);
        zoom = Math.min(4, Math.max(0.5, z));
        layout(false);
        box.scrollTop = ratio * box.scrollHeight;
      };
      zoomIn.addEventListener("click", () => setZoom(zoom * 1.25));
      zoomOut.addEventListener("click", () => setZoom(zoom / 1.25));
      zoomLabel.addEventListener("click", () => setZoom(1));
      // Ctrl + 滾輪放大縮小
      box.addEventListener(
        "wheel",
        (ev) => {
          if (!ev.ctrlKey) return;
          ev.preventDefault();
          setZoom(zoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
        },
        { passive: false },
      );
      // 視窗大小變了: 重新配合寬度
      const ro = new ResizeObserver(() => {
        if (Math.abs(box.clientWidth - 16 - fit) > 20) layout();
      });
      ro.observe(box);
      // 關掉時釋放
      const stop = new MutationObserver(() => {
        if (s.wrap.isConnected) return;
        io.disconnect();
        ro.disconnect();
        stop.disconnect();
        doc.destroy();
      });
      stop.observe(el, { childList: true });
    }

    /** 全畫面的覆蓋層(預覽、編輯器) */
    function sheet(title, onClose) {
      const wrap = h("div", "fm-viewer");
      const bar = h("header", "fm-viewer-bar");
      const closeBtn = h("button", "fm-ib", null);
      closeBtn.innerHTML = ICON.close;
      closeBtn.title = "關閉 (Esc)";
      // 上一頁(滑鼠側鍵、手機邊緣滑動): 先關掉預覽
      closeBtn.dataset.edgeBack = "";
      const t = h("div", "fm-viewer-title", title);
      const actions = h("div", "fm-viewer-actions");
      bar.append(closeBtn, t, actions);
      const body = h("div", "fm-viewer-body");
      wrap.append(bar, body);
      el.append(wrap);
      const close = async () => {
        if (onClose && (await onClose()) === false) return;
        wrap.remove();
        overlay = null;
        el.focus();
      };
      closeBtn.addEventListener("click", close);
      overlay = close;
      return { wrap, body, actions, t, close };
    }

    function viewMedia(e, kind) {
      // 圖片可以在同一個資料夾裡左右切換
      const siblings = kind === "image" ? visible().filter((x) => kindOf(x) === "image") : [e];
      let idx = Math.max(
        0,
        siblings.findIndex((x) => x.name === e.name),
      );
      const s = sheet(e.name);
      s.wrap.classList.add(`fm-v-${kind}`);
      const dl = h("button", "fm-btn small", "下載");
      dl.addEventListener("click", () => download([siblings[idx]]));
      s.actions.append(dl);
      let media;
      const show = () => {
        const cur = siblings[idx];
        s.t.textContent = siblings.length > 1 ? `${cur.name}  (${idx + 1}/${siblings.length})` : cur.name;
        s.body.replaceChildren();
        if (kind === "image") {
          media = h("img", "fm-media");
          media.alt = cur.name;
          media.src = rawUrl(cur);
          media.addEventListener("error", () => s.body.replaceChildren(h("div", "fm-empty", "這張圖片無法在瀏覽器顯示")));
        } else if (kind === "video") {
          media = h("video", "fm-media");
          media.controls = true;
          media.autoplay = true;
          media.playsInline = true;
          media.src = rawUrl(cur);
          media.addEventListener("error", () => s.body.append(h("div", "fm-empty", "瀏覽器不支援這個影片格式, 請下載後播放")));
        } else if (kind === "audio") {
          const box = h("div", "fm-audio");
          box.innerHTML = typeIcon("audio");
          box.append(h("div", "fm-audio-name", cur.name));
          media = h("audio");
          media.controls = true;
          media.autoplay = true;
          media.src = rawUrl(cur);
          box.append(media);
          s.body.append(box);
          return;
        } else if (!mobile && inlinePdf()) {
          media = h("iframe", "fm-pdf");
          media.src = rawUrl(cur);
          media.title = cur.name;
        } else {
          // 瀏覽器不能在頁面裡顯示 PDF(手機、平板…): 用 pdf.js 畫, 不會離開網站
          return pdfViewer(s, rawUrl(cur));
        }
        s.body.append(media);
        if (siblings.length > 1) {
          const prev = h("button", "fm-nav-btn prev");
          prev.innerHTML = ICON.back;
          const next = h("button", "fm-nav-btn next");
          next.innerHTML = ICON.fwd;
          prev.addEventListener("click", () => step(-1));
          next.addEventListener("click", () => step(1));
          s.body.append(prev, next);
          // 預先載入下一張
          new Image().src = rawUrl(siblings[(idx + 1) % siblings.length]);
        }
      };
      const step = (d) => {
        idx = (idx + d + siblings.length) % siblings.length;
        show();
      };
      s.wrap.addEventListener("keydown", (ev) => {
        if (siblings.length > 1 && ev.key === "ArrowRight") step(1);
        else if (siblings.length > 1 && ev.key === "ArrowLeft") step(-1);
      });
      // 手機: 左右滑動
      let sx = 0;
      s.body.addEventListener("touchstart", (ev) => (sx = ev.touches[0].clientX), { passive: true });
      s.body.addEventListener("touchend", (ev) => {
        const dx = ev.changedTouches[0].clientX - sx;
        if (siblings.length > 1 && Math.abs(dx) > 60) step(dx < 0 ? 1 : -1);
      });
      s.wrap.tabIndex = -1;
      show();
      s.wrap.focus();
    }

    async function editText(e, guess = false) {
      const p = join(path, e.name);
      let file;
      try {
        file = await req(`${base}/api/files/text?${qs({ root, path: p })}`);
      } catch (err) {
        if (guess) return info(e);
        return toast(err.message, false);
      }
      let mtime = file.mtime;
      let saved = file.text;
      const s = sheet(e.name, async () => {
        if (ta.value === saved) return true;
        return !!(await dialog({ title: "還沒存檔", text: `「${e.name}」有修改還沒存檔, 要放棄修改嗎?`, okText: "放棄修改", danger: true }));
      });
      s.wrap.classList.add("fm-v-text");
      const note = h("span", "fm-viewer-note", file.encoding !== "UTF-8" ? `${file.encoding}(存檔會轉成 UTF-8)` : "");
      const saveBtn = h("button", "fm-btn small primary", "存檔");
      saveBtn.disabled = true;
      s.actions.append(note, saveBtn);
      const ta = h("textarea", "fm-editor");
      ta.value = file.text;
      ta.spellcheck = false;
      ta.setAttribute("autocapitalize", "off");
      ta.setAttribute("autocomplete", "off");
      s.body.append(ta);
      const dirty = () => {
        const d = ta.value !== saved;
        saveBtn.disabled = !d;
        s.t.textContent = d ? `● ${e.name}` : e.name;
      };
      ta.addEventListener("input", dirty);
      async function save(force = false) {
        saveBtn.disabled = true;
        try {
          const r = await post(`${base}/api/files/text?${qs({ root, path: p })}`, { text: ta.value, mtime, force }, "PUT");
          mtime = r.mtime;
          saved = ta.value;
          toast("已存檔");
          refresh(true);
        } catch (err) {
          if (err.status === 409) {
            const ok = await dialog({ title: "檔案被修改過", text: "這個檔案在別的地方被修改過, 要用目前的內容覆蓋嗎?", okText: "覆蓋", danger: true });
            if (ok) return save(true);
          } else toast(err.message, false);
        }
        dirty();
      }
      saveBtn.addEventListener("click", () => save());
      ta.addEventListener("keydown", (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
          ev.preventDefault();
          if (ta.value !== saved) save();
        } else if (ev.key === "Tab" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
          // Tab 插入 tab(保留復原紀錄)
          ev.preventDefault();
          document.execCommand("insertText", false, "\t");
        }
      });
      setTimeout(() => !mobile && ta.focus(), 30);
    }

    // ---------------------------------------------------------------- 回收桶
    async function showTrash() {
      if (mode !== "trash") {
        history.push({ root, path, mode, host: hostId });
        future = [];
      }
      mode = "trash";
      selected.clear();
      renderSide();
      await loadTrash();
    }

    async function loadTrash(keepScroll = false) {
      const top = list.scrollTop;
      try {
        trashItems = await req(`${base}/api/files/trash`);
      } catch (e) {
        trashItems = [];
        toast(e.message, false);
      }
      for (const k of [...selected]) if (!trashItems.some((t) => tkey(t) === k)) selected.delete(k);
      render();
      if (keepScroll) list.scrollTop = top;
    }
    const tkey = (t) => `${t.trash}:${t.id}`;
    /** 原本的位置: 用根目錄名稱表示, 例如「家目錄:/文件」 */
    function where(abs) {
      const r = roots.filter((x) => abs === x.path || abs.startsWith(`${x.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
      return r ? `${r.name}:/${abs.slice(r.path.length + 1)}` : abs;
    }

    function renderTrash() {
      list.replaceChildren();
      list.classList.toggle("selecting", selected.size > 0);
      const head = h("div", "fm-trash-head");
      head.append(h("span", null, "刪除的項目會留在這裡, 可以還原到原本的位置"));
      const empty = h("button", "fm-btn small danger", "清空回收桶");
      empty.disabled = !trashItems.length;
      empty.addEventListener("click", async () => {
        const ok = await dialog({
          title: "清空資源回收桶",
          text: `要永久刪除回收桶裡的 ${trashItems.length} 個項目嗎? 這個動作無法復原。`,
          okText: "清空",
          danger: true,
        });
        if (ok && (await op({ op: "empty" }))) loadTrash();
      });
      head.append(empty);
      list.append(head);
      if (!trashItems.length) list.append(h("div", "fm-empty", "回收桶是空的"));
      for (const t of trashItems) {
        const r = h("div", `fm-row fm-trash-row ${selected.has(tkey(t)) ? "sel" : ""}`);
        r.dataset.name = tkey(t);
        const name = h("div", "fm-col fm-c-name");
        const check = h("span", "fm-check");
        check.innerHTML = ICON.check;
        name.innerHTML = typeIcon(kindOf({ name: t.name, dir: t.dir }));
        name.prepend(check);
        const txt = h("span", "fm-name", t.name);
        name.append(
          txt,
          h(
            "span",
            "fm-sub",
            `${where(t.path.slice(0, t.path.length - t.name.length - 1))} · 刪除於 ${t.deleted.replace("T", " ").slice(0, 16)}${t.dir ? "" : ` · ${size(t.size)}`}`,
          ),
        );
        name.title = t.path;
        r.append(name);
        r.addEventListener("click", () => {
          toggle(tkey(t));
          updateSelection();
        });
        r.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          if (!selected.has(tkey(t))) {
            selected.clear();
            selected.add(tkey(t));
            updateSelection();
          }
          trashMenu(ev.clientX, ev.clientY);
        });
        list.append(r);
      }
      status.textContent = `${trashItems.length} 個項目`;
      renderTrashSelbar();
    }

    function trashRefs() {
      return trashItems.filter((t) => selected.has(tkey(t))).map((t) => ({ trash: t.trash, id: t.id }));
    }
    async function restore() {
      const items = trashRefs();
      if (items.length && (await op({ op: "restore", items }))) {
        selected.clear();
        loadTrash(true);
      }
    }
    async function purge() {
      const items = trashRefs();
      if (!items.length) return;
      const ok = await dialog({ title: "永久刪除", text: `要永久刪除這 ${items.length} 個項目嗎? 這個動作無法復原。`, okText: "永久刪除", danger: true });
      if (ok && (await op({ op: "purge", items }))) {
        selected.clear();
        loadTrash(true);
      }
    }
    function trashMenu(x, y) {
      menu([{ label: "還原", run: restore }, "-", { label: "永久刪除", run: purge, danger: true }], x, y);
    }
    function renderTrashSelbar() {
      selbar.hidden = !selected.size;
      if (selbar.hidden) return;
      selbar.replaceChildren(h("span", "fm-selcount", `已選 ${selected.size} 項`));
      const add = (label, fn, cls = "") => {
        const b = h("button", `fm-btn small ${cls}`, label);
        b.addEventListener("click", fn);
        selbar.append(b);
      };
      add("還原", restore);
      add("永久刪除", purge, "danger");
      add("取消", () => {
        selected.clear();
        render();
      });
    }

    // ---------------------------------------------------------------- 按鈕與快速鍵
    el.querySelector('[data-act="back"]').addEventListener("click", back);
    el.querySelector('[data-act="fwd"]').addEventListener("click", forward);
    el.querySelector('[data-act="up"]').addEventListener("click", () => mode === "files" && path && go(root, parentOf(path)));
    el.querySelector('[data-act="mkdir"]').addEventListener("click", mkdir);
    el.querySelector('[data-act="newfile"]').addEventListener("click", newFile);
    el.querySelector('[data-act="del"]').addEventListener("click", () => trashSelected());
    pasteBtn.addEventListener("click", paste);
    el.querySelector('[data-act="dual"]')?.addEventListener("click", () => ctl.toggleDual());
    if (ctl) {
      ctl.api = {
        loc: () => ({ base, root, path, mode }),
        refresh: () => !closed && refresh(true),
        focus: () => el.focus(),
      };
    }
    el.querySelector('[data-act="more"]').addEventListener("click", (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      if (mode === "trash") return trashMenu(r.left, r.bottom);
      if (mode === "host") {
        const c = hosts.find((x) => x.id === hostId);
        return c && hostMenu(c, r.right - 200, r.bottom + 4);
      }
      folderMenu(r.right - 200, r.bottom + 4);
    });
    filterEl.addEventListener("input", () => {
      filter = filterEl.value;
      render();
    });
    filterEl.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        filterEl.value = "";
        filter = "";
        render();
        el.focus();
      }
    });
    // 空白處: 取消選取 / 右鍵資料夾選單
    list.addEventListener("click", (e) => {
      if (e.target === list || e.target.classList.contains("fm-empty")) {
        selected.clear();
        selecting = false;
        updateSelection();
      }
    });
    list.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".fm-row[data-name]")) return;
      e.preventDefault();
      if (mode === "files") folderMenu(e.clientX, e.clientY);
    });

    async function back() {
      const prev = history.pop();
      if (!prev) return;
      future.push({ root, path, mode, host: hostId });
      if (prev.mode === "host") return showHost(prev.host, { push: false });
      if (prev.mode === "trash") {
        mode = "trash";
        renderSide();
        return loadTrash();
      }
      go(prev.root, prev.path, { push: false });
    }
    async function forward() {
      const next = future.pop();
      if (!next) return;
      history.push({ root, path, mode, host: hostId });
      if (next.mode === "host") return showHost(next.host, { push: false });
      if (next.mode === "trash") {
        mode = "trash";
        renderSide();
        return loadTrash();
      }
      mode = "files";
      root = next.root;
      path = next.path;
      selected.clear();
      remember();
      renderSide();
      refresh();
    }

    el.addEventListener("keydown", (e) => {
      if (closed || e.target.closest("input, textarea")) return;
      if (overlay) {
        if (e.key === "Escape") overlay();
        return;
      }
      if (el.querySelector(".fm-menu-wrap, .fm-modal")) {
        if (e.key === "Escape") closeMenu();
        return;
      }
      if (mode === "host") {
        if (e.key === "Backspace" || (e.altKey && e.key === "ArrowLeft")) back();
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const items = mode === "files" ? visible() : [];
      const sel = selectedEntries();
      if (mode === "trash") {
        if (e.key === "Delete") purge();
        else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowLeft")) back();
        return;
      }
      let handled = true;
      if (e.key === "Enter" && sel.length === 1) open(sel[0]);
      else if (e.key === "Delete" && sel.length) trashSelected();
      else if (e.key === "F2" && sel.length === 1) rename(sel[0]);
      else if ((e.key === "F5" || e.key === "F6") && ctl?.other()) toOther(e.key === "F5" ? "copy" : "move");
      else if (e.key === "Tab" && ctl?.other()) ctl.other().focus();
      else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) path && go(root, parentOf(path));
      else if (e.altKey && e.key === "ArrowLeft") back();
      else if (e.altKey && e.key === "ArrowRight") forward();
      else if (ctrl && k === "a") selectAll();
      else if (ctrl && k === "c") setClipboard("copy");
      else if (ctrl && k === "x") setClipboard("cut");
      else if (ctrl && k === "m" && sel.length) moveTo("move");
      else if (ctrl && k === "v") paste();
      else if (ctrl && k === "h") toggleHidden();
      else if (e.key === "Escape") {
        selected.clear();
        updateSelection();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
        const names = items.map((x) => x.name);
        const cur = anchor != null ? names.indexOf(anchor) : -1;
        const nextI = Math.max(0, Math.min(names.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
        if (!e.shiftKey) selected.clear();
        selected.add(names[nextI]);
        anchor = names[nextI];
        updateSelection();
        list.querySelector(`.fm-row[data-name="${CSS.escape(anchor)}"]`)?.scrollIntoView({ block: "nearest" });
      } else if (e.key.length === 1 && !ctrl && !e.altKey && items.length) {
        // 打字跳到開頭相同的項目
        const i = items.findIndex((x) => x.name.toLowerCase().startsWith(k));
        if (i >= 0) selectOnly(items[i].name);
        else handled = false;
      } else handled = false;
      if (handled) e.preventDefault();
    });

    // 視窗回到前景時更新(可能在別的地方改過)
    const onVisible = () => !document.hidden && !overlay && refresh(true);
    document.addEventListener("visibilitychange", onVisible);

    // 外面要求打開的(只有本機的視窗處理, 操作別台的不算)
    async function takeOpen() {
      const p = pendingOpen;
      if (!p) return;
      pendingOpen = null;
      // 開著的預覽 / 編輯器先關掉(有沒存的修改時使用者可以取消)
      if (overlay) {
        await overlay();
        if (overlay) return;
      }
      if (p.trash) return showTrash();
      await go(p.root, p.path);
      const e = p.name && entries.find((x) => x.name === p.name);
      if (e) {
        selectOnly(e.name);
        open(e);
      }
    }
    if (!base) openers.add(takeOpen);
    let changedTimer = null;
    const onChanged = (e) => {
      const d = e.detail || {};
      if (d.src === el || closed || overlay || (d.base || "") !== base) return;
      // 一次傳很多檔案時合併成一次
      clearTimeout(changedTimer);
      changedTimer = setTimeout(() => !closed && refresh(true, true), 250);
    };
    // 別處改了資料夾(手機上傳、其他 App、NAS 上直接改)也看得到: 定時檢查, 有變才重畫
    const poll = setInterval(
      () => {
        if (document.hidden || closed || overlay || dragging || mode !== "files") return;
        if (el.querySelector(".fm-menu-wrap, .fm-modal")) return;
        refresh(true, true);
      },
      base ? 15000 : 4000,
    );
    window.addEventListener("cng6-files-changed", onChanged);

    (async () => {
      loadMachines();
      await loadRoots();
      if (!base && pendingOpen) await takeOpen();
      else if (roots.length) await go(root, path, { push: false });
      if (!mobile) el.focus();
    })();

    return () => {
      closed = true;
      clearInterval(poll);
      clearTimeout(changedTimer);
      jobViews.delete(paintJobs);
      jobsChanged(); // 這個面板的工作換到別的面板顯示
      openers.delete(takeOpen);
      window.removeEventListener("cng6-files-changed", onChanged);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }

  // ======================================================================
  // 檔案 App 的視窗: 一個或兩個面板(雙欄), 每個面板可以切到 cluster 裡的另一台
  const LAYOUT_KEY = "cng6.files.layout";
  function mount(el, opts = {}) {
    const { device = "pc", base = "", node = null } = opts;
    // cluster 裡看別台: 一個面板, 固定那台
    if (base || node) return mountPane(el, opts);
    const mobile = device === "mobile";
    const lay = { dual: false, nodes: [null, null], side: 180, ...loadPref(LAYOUT_KEY) };
    const save = () => savePref(lay, LAYOUT_KEY);
    el.classList.add("fm-duo");
    const panes = [null, null];
    let active = 0;
    // 電腦: 共用的位置欄(放目前那一邊的側邊欄)+ 可以拉的分隔線
    let slot = null;
    let slotHead = null;
    let handle = null;
    if (!mobile) {
      slot = h("div", "fm-root fm-pc fm-sideslot");
      slotHead = h("div", "fm-slot-head");
      handle = h("div", "fm-resize");
      handle.title = "拖曳調整寬度(點兩下恢復)";
      el.append(slot, handle);
      const setW = (w) => {
        lay.side = Math.round(Math.max(120, Math.min(420, w)));
        slot.style.width = `${lay.side}px`;
      };
      setW(lay.side);
      handle.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const x0 = e.clientX;
        const w0 = lay.side;
        handle.classList.add("on");
        const move = (ev) => setW(w0 + ev.clientX - x0);
        const up = () => {
          handle.classList.remove("on");
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", up);
          handle.removeEventListener("pointercancel", up);
          save();
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
        handle.addEventListener("pointercancel", up);
      });
      handle.addEventListener("dblclick", () => {
        setW(180);
        save();
      });
      // 點了位置欄之後, 鍵盤操作回到那一邊
      slot.addEventListener("click", (e) => {
        if (e.target.closest("button")) setTimeout(() => !el.querySelector(".fm-modal, .fm-menu-wrap") && panes[active]?.host.focus(), 0);
      });
    }
    const paint = () => {
      const dual = lay.dual && !mobile;
      el.classList.toggle("dual", dual);
      panes.forEach((p, i) => p && p.host.classList.toggle("fm-active", dual && i === active));
      if (slot) {
        const p = panes[active] || panes[0];
        slotHead.textContent = active ? "右邊" : "左邊";
        const kids = dual ? [slotHead, p.side] : [p.side];
        if (slot.children.length !== kids.length || [...slot.children].some((c, k) => c !== kids[k])) slot.replaceChildren(...kids);
      }
    };
    function mountAt(i) {
      if (panes[i]) {
        panes[i].cleanup();
        panes[i].host.remove();
      }
      const n = lay.nodes[i] || null;
      const host = h("div", "fm-pane");
      if (i === 1) el.append(host);
      else if (handle) handle.after(host);
      else el.prepend(host);
      const ctl = {
        api: null,
        dual: () => lay.dual && !mobile,
        toggleDual,
        other: () => (lay.dual && !mobile ? panes[1 - i]?.ctl.api || null : null),
        setNode: (name) => {
          lay.nodes[i] = name || null;
          save();
          mountAt(i);
          panes[i].host.focus();
        },
      };
      const key = `${PREF_KEY}${i ? ":right" : ""}${n ? `:${n}` : ""}`;
      const cleanup = mountPane(host, { device, base: n ? nodeBase(n) : "", node: n, prefKey: key, ctl });
      host.addEventListener("focusin", () => {
        active = i;
        paint();
      });
      // 側邊欄搬到共用的位置欄(事件都還是這一邊的)
      const side = host.querySelector(".fm-side");
      if (slot) side.remove();
      panes[i] = { host, cleanup, ctl, side };
      paint();
    }
    function toggleDual() {
      lay.dual = !lay.dual;
      save();
      if (lay.dual) {
        mountAt(1);
        panes[1].host.focus();
      } else if (panes[1]) {
        panes[1].cleanup();
        panes[1].host.remove();
        panes[1] = null;
        active = 0;
        panes[0].host.focus();
      }
      el.querySelectorAll(".fm-dual-btn").forEach((b) => b.classList.toggle("on", lay.dual));
      paint();
    }
    mountAt(0);
    if (lay.dual && !mobile) mountAt(1);
    return () => panes.forEach((p) => p && p.cleanup());
  }

  return { mount, openAt, openTrash, changed };
})();

if (typeof Apps !== "undefined") Apps.registerView("files", FilesApp);
