// cng6 桌面圖示: 像一般作業系統的桌面, 顯示 `library/Desktop` 裡的檔案
//
// - 從電腦把檔案拖到桌面空白處 → 上傳到桌面資料夾, 出現圖示
// - 點一下選取(Ctrl/⌘ 加選), 點兩下用檔案 App 打開; 右鍵: 開啟、下載、改名、移到回收桶
// - 資源回收桶圖示(設定 → 外觀可以關掉): 點兩下打開檔案 App 的回收桶, 把圖示拖上去就是刪除
// - 和檔案 App 互相拖放: 桌面圖示拖到檔案 App 的資料夾 = 搬過去; 檔案 App 的檔案拖到桌面 = 搬到桌面
//   (按著 Ctrl / Alt 是複製)
// - 桌面資料夾由伺服器建立, `/api/files/desktop` 告訴這裡它在檔案 App 的哪個根目錄、哪個路徑,
//   之後都用一般的檔案 API(所以要在 files.roots 的範圍裡, 預設的家目錄就包含)
// - 拖到沒有處理拖放的地方(視窗、選單列)時擋下來, 不讓瀏覽器把整頁換成那個檔案
"use strict";

(() => {
  const desktop = document.querySelector("#desktop");
  if (!desktop) return;
  let ROOT = 0;
  let DIR = null; // 還不知道桌面資料夾在哪裡(或不能用)

  const layer = h("div", "dk-icons");
  desktop.prepend(layer);
  const dropHint = h("div", "dk-drop", "放開以放到桌面");
  dropHint.hidden = true;
  desktop.append(dropHint);
  const toastEl = h("div", "dk-toast");
  desktop.append(toastEl);

  let entries = [];
  const selected = new Set();
  let trashCount = 0;
  const TRASH_KEY = "cng6.desktop.trash";
  const showTrash = () => {
    try {
      return localStorage.getItem(TRASH_KEY) !== "0";
    } catch {
      return true;
    }
  };
  // 檔案 App 內部拖放用的格式: { root, dir, names }
  const INTERNAL = "application/x-cng6-files";
  const isInternal = (e) => e.dataTransfer && [...e.dataTransfer.types].includes(INTERNAL);
  function dragData(e) {
    try {
      return JSON.parse(e.dataTransfer.getData(INTERNAL));
    } catch {
      return null;
    }
  }

  // ---- API ----
  const qs = (o) => new URLSearchParams(o).toString();
  const join = (name) => `${DIR}/${name}`;
  const rawUrl = (name, dl = false) => `/files/raw?${qs({ root: ROOT, path: join(name), ...(dl ? { dl: 1 } : {}) })}`;
  async function req(url, opts = {}) {
    const r = await fetch(url, { cache: "no-store", ...opts });
    const text = await r.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}
    if (!r.ok) {
      const e = new Error(data?.error || text || `${r.status} ${r.statusText}`);
      e.status = r.status;
      throw e;
    }
    return data;
  }
  const op = (body) => req("/api/files/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const toast = (text, ok = true) => flash(toastEl, text, ok, 3000);
  /** 桌面改了檔案: 通知開著的檔案 App 視窗 */
  // (FilesApp 是 const 宣告的, 不在 window 上: 直接送事件)
  const notify = () => window.dispatchEvent(new CustomEvent("cng6-files-changed", { detail: { src: "desktop" } }));
  /** 搬移 / 複製到某個資料夾(檔案 App 的格式) */
  async function transfer(kind, src, toPath) {
    if (src.root === ROOT && src.dir === toPath && kind === "move") return;
    try {
      const res = await op({ op: kind, root: src.root, paths: src.names.map((n) => (src.dir ? `${src.dir}/${n}` : n)), to_root: ROOT, to: toPath });
      if (res?.errors?.length) toast(`${res.message}; 失敗: ${res.errors.join("; ")}`, false);
      else if (res?.message) toast(res.message);
    } catch (err) {
      toast(err.message, false);
    }
    load();
    notify();
  }

  // ---- 圖示 ----
  const IMG = /\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i;
  const KINDS = [
    [/\.pdf$/i, "#e5534b"],
    [/\.(mp3|m4a|flac|wav|ogg|opus|aac)$/i, "#e0569b"],
    [/\.(mp4|mkv|mov|webm|avi)$/i, "#8b5cf6"],
    [/\.(zip|7z|rar|tar|gz|xz|bz2)$/i, "#a0743c"],
    [/\.(txt|md|log|csv|json|ya?ml|toml|ini|conf)$/i, "#7d8590"],
    [/\.(rs|js|ts|py|sh|c|h|cpp|go|java|html|css)$/i, "#2f9e6f"],
    [/\.(docx?|odt|rtf)$/i, "#2f6fdb"],
    [/\.(xlsx?|ods)$/i, "#1f8f4e"],
    [/\.(pptx?|odp)$/i, "#d9692b"],
  ];
  const FOLDER = `<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M4 12a4 4 0 0 1 4-4h10l4 4h18a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#4a90e2"/><path d="M4 18h40v18a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#6aa9f0"/></svg>`;
  function docIcon(name) {
    const m = /\.([^.]{1,5})$/.exec(name);
    const ext = m ? m[1].toUpperCase() : "";
    const color = (KINDS.find(([re]) => re.test(name)) || [null, "#4f7fc9"])[1];
    return `<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M11 4h18l10 10v28a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" fill="#f4f5f7" stroke="#c9ccd2"/><path d="M29 4v8a2 2 0 0 0 2 2h8" fill="#dfe2e7" stroke="#c9ccd2"/>${
      ext
        ? `<rect x="6" y="27" width="${Math.min(36, 8 + ext.length * 6)}" height="11" rx="2" fill="${color}"/><text x="${6 + Math.min(36, 8 + ext.length * 6) / 2}" y="35.5" text-anchor="middle" font-size="8" font-weight="700" font-family="system-ui, sans-serif" fill="#fff">${ext}</text>`
        : ""
    }</svg>`;
  }

  // 立體的金屬垃圾桶: 圓柱形桶身(左右明暗)、直紋、看得到裡面的橢圓桶口、底下的影子; 有東西時冒出紙團
  const TRASH_EMPTY = `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="dkt-body" x1="0" x2="1"><stop offset="0" stop-color="#7c8594"/><stop offset=".22" stop-color="#d9dee6"/><stop offset=".36" stop-color="#ffffff"/><stop offset=".55" stop-color="#d3d8e0"/><stop offset=".82" stop-color="#9aa2b0"/><stop offset="1" stop-color="#6b7381"/></linearGradient><linearGradient id="dkt-rim" x1="0" x2="1"><stop offset="0" stop-color="#8b93a1"/><stop offset=".35" stop-color="#ffffff"/><stop offset=".7" stop-color="#c4cad3"/><stop offset="1" stop-color="#7a8290"/></linearGradient><radialGradient id="dkt-in" cx=".5" cy=".2" r=".9"><stop offset="0" stop-color="#5b6372"/><stop offset="1" stop-color="#262b33"/></radialGradient><radialGradient id="dkt-sh" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#000" stop-opacity=".35"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient><linearGradient id="dkt-paper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#d9dde3"/></linearGradient></defs><ellipse cx="24" cy="43.6" rx="14" ry="2.6" fill="url(#dkt-sh)"/><path d="M10 12 L13.2 40.6 A10.8 2.8 0 0 0 34.8 40.6 L38 12 Z" fill="url(#dkt-body)" stroke="#6f7785" stroke-width=".6"/><path d="M14.6 15.2 L16.8 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M15.5 15.4 L17.55 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M19.2 15.2 L20.4 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M20.099999999999998 15.4 L21.15 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M24 15.2 L24 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M24.9 15.4 L24.75 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M28.8 15.2 L27.6 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M29.7 15.4 L28.35 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M33.4 15.2 L31.2 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M34.3 15.4 L31.95 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M13.2 40.6 A10.8 2.8 0 0 0 34.8 40.6" fill="none" stroke="#5b6371" stroke-width="1"/><ellipse cx="24" cy="12" rx="13.2" ry="3.4" fill="url(#dkt-in)"/><path d="M10 12 A14 4 0 0 1 38 12" fill="none" stroke="url(#dkt-rim)" stroke-width="1.6"/><path d="M10 12 A14 4 0 0 0 38 12" fill="none" stroke="url(#dkt-rim)" stroke-width="2"/><path d="M11.5 13.3 A13 3.4 0 0 0 36.5 13.3" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width=".6"/></svg>`;
  const TRASH_FULL = `<svg viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="dkt-body" x1="0" x2="1"><stop offset="0" stop-color="#7c8594"/><stop offset=".22" stop-color="#d9dee6"/><stop offset=".36" stop-color="#ffffff"/><stop offset=".55" stop-color="#d3d8e0"/><stop offset=".82" stop-color="#9aa2b0"/><stop offset="1" stop-color="#6b7381"/></linearGradient><linearGradient id="dkt-rim" x1="0" x2="1"><stop offset="0" stop-color="#8b93a1"/><stop offset=".35" stop-color="#ffffff"/><stop offset=".7" stop-color="#c4cad3"/><stop offset="1" stop-color="#7a8290"/></linearGradient><radialGradient id="dkt-in" cx=".5" cy=".2" r=".9"><stop offset="0" stop-color="#5b6372"/><stop offset="1" stop-color="#262b33"/></radialGradient><radialGradient id="dkt-sh" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#000" stop-opacity=".35"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient><linearGradient id="dkt-paper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#d9dde3"/></linearGradient></defs><ellipse cx="24" cy="43.6" rx="14" ry="2.6" fill="url(#dkt-sh)"/><path d="M10 12 L13.2 40.6 A10.8 2.8 0 0 0 34.8 40.6 L38 12 Z" fill="url(#dkt-body)" stroke="#6f7785" stroke-width=".6"/><path d="M14.6 15.2 L16.8 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M15.5 15.4 L17.55 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M19.2 15.2 L20.4 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M20.099999999999998 15.4 L21.15 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M24 15.2 L24 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M24.9 15.4 L24.75 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M28.8 15.2 L27.6 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M29.7 15.4 L28.35 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M33.4 15.2 L31.2 42.4" stroke="#5f6775" stroke-opacity=".28" stroke-width="1.1"/><path d="M34.3 15.4 L31.95 42.6" stroke="#fff" stroke-opacity=".55" stroke-width=".7"/><path d="M13.2 40.6 A10.8 2.8 0 0 0 34.8 40.6" fill="none" stroke="#5b6371" stroke-width="1"/><ellipse cx="24" cy="12" rx="13.2" ry="3.4" fill="url(#dkt-in)"/><path d="M10 12 A14 4 0 0 1 38 12" fill="none" stroke="url(#dkt-rim)" stroke-width="1.6"/><path d="M17.5 13 L15.5 3.5 L24 2.2 L25.5 12 Z" fill="#fdfdfd" stroke="#a9b0bb" stroke-width=".6" transform="rotate(-8 20 8)"/><path d="M16.6 5.6 l6.6-1 M16.9 7.4 l6.6-1 M17.2 9.2 l5-0.8" stroke="#9cc3f0" stroke-width=".5" transform="rotate(-8 20 8)"/><circle cx="28.5" cy="9.2" r="5" fill="url(#dkt-paper)" stroke="#a9b0bb" stroke-width=".6"/><path d="M25 8 l3 1.6 l2.6-2.4 M27.6 12.6 l1-3 l3.4.4 M29 5 l-.4 4.6" fill="none" stroke="#aeb5bf" stroke-width=".55" stroke-linejoin="round"/><circle cx="20.5" cy="10.8" r="3.6" fill="#f4e6bd" stroke="#c4ae74" stroke-width=".6"/><path d="M18 10.2 l2.4 1 l1.8-2 M20.4 11.2 l.4 2.6" fill="none" stroke="#c9b37c" stroke-width=".5" stroke-linejoin="round"/><path d="M10 12 A14 4 0 0 0 38 12" fill="none" stroke="url(#dkt-rim)" stroke-width="2"/><path d="M11.5 13.3 A13 3.4 0 0 0 36.5 13.3" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width=".6"/></svg>`;

  /** 資源回收桶圖示: 點兩下打開, 把檔案拖上去 = 移到回收桶 */
  function trashIcon() {
    const b = h("button", "dk-icon dk-trash");
    b.title = trashCount ? `資源回收桶(${trashCount} 個項目)` : "資源回收桶(空的)";
    const img = h("div", "dk-img");
    img.innerHTML = trashCount ? TRASH_FULL : TRASH_EMPTY;
    b.append(img, h("span", "dk-name", "資源回收桶"));
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeMenu();
      selected.clear();
      updateSel();
      b.focus();
    });
    b.addEventListener("dblclick", () => FilesApp.openTrash());
    b.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      showMenu([{ label: "打開資源回收桶", run: () => FilesApp.openTrash() }], ev.clientX, ev.clientY);
    });
    b.addEventListener("dragover", (ev) => {
      if (!isInternal(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.dataTransfer.dropEffect = "move";
      b.classList.add("drop");
    });
    b.addEventListener("dragleave", () => b.classList.remove("drop"));
    b.addEventListener("drop", async (ev) => {
      b.classList.remove("drop");
      const d = dragData(ev);
      if (!d) return;
      ev.preventDefault();
      ev.stopPropagation();
      // 回收桶可以還原, 拖進來就不再問
      try {
        const res = await op({ op: "trash", root: d.root, paths: d.names.map((n) => (d.dir ? `${d.dir}/${n}` : n)) });
        if (res?.errors?.length) toast(`${res.message}; 失敗: ${res.errors.join("; ")}`, false);
        else if (res?.message) toast(res.message);
      } catch (err) {
        toast(err.message, false);
      }
      selected.clear();
      load();
      notify();
    });
    return b;
  }

  function render() {
    layer.replaceChildren();
    if (showTrash()) layer.append(trashIcon());
    for (const e of entries) {
      const b = h("button", "dk-icon");
      b.draggable = true;
      b.dataset.name = e.name;
      b.title = e.name;
      b.classList.toggle("on", selected.has(e.name));
      const img = h("div", "dk-img");
      if (!e.dir && IMG.test(e.name)) {
        const pic = h("img");
        pic.src = rawUrl(e.name);
        pic.loading = "lazy";
        pic.alt = "";
        pic.draggable = false;
        // 讀不到(格式不支援)時改用一般檔案圖示
        pic.onerror = () => (img.innerHTML = docIcon(e.name));
        img.append(pic);
      } else img.innerHTML = e.dir ? FOLDER : docIcon(e.name);
      b.append(img, h("span", "dk-name", e.name));
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        closeMenu();
        if (ev.ctrlKey || ev.metaKey) {
          if (selected.has(e.name)) selected.delete(e.name);
          else selected.add(e.name);
        } else {
          selected.clear();
          selected.add(e.name);
        }
        updateSel();
      });
      b.addEventListener("dblclick", () => open(e));
      // 拖到回收桶、桌面上的資料夾或檔案 App 的資料夾(用檔案 App 的格式)
      b.addEventListener("dragstart", (ev) => {
        closeMenu();
        if (!selected.has(e.name)) {
          selected.clear();
          selected.add(e.name);
          updateSel();
        }
        ev.dataTransfer.effectAllowed = "copyMove";
        ev.dataTransfer.setData(INTERNAL, JSON.stringify({ root: ROOT, dir: DIR, names: [...selected] }));
      });
      if (e.dir) {
        b.addEventListener("dragover", (ev) => {
          if (!isInternal(ev) && !hasFiles(ev)) return;
          // 不能拖到自己身上
          if (isInternal(ev) && selected.has(e.name)) return;
          ev.preventDefault();
          ev.stopPropagation();
          ev.dataTransfer.dropEffect = isInternal(ev) && !(ev.ctrlKey || ev.altKey) ? "move" : "copy";
          b.classList.add("drop");
        });
        b.addEventListener("dragleave", () => b.classList.remove("drop"));
        b.addEventListener("drop", (ev) => {
          b.classList.remove("drop");
          const into = join(e.name);
          if (!isInternal(ev) && hasFiles(ev)) {
            ev.preventDefault();
            ev.stopPropagation();
            dropHint.hidden = true;
            return upload([...ev.dataTransfer.files], into);
          }
          const d = dragData(ev);
          if (!d) return;
          ev.preventDefault();
          ev.stopPropagation();
          transfer(ev.ctrlKey || ev.altKey ? "copy" : "move", d, into);
        });
      }
      b.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!selected.has(e.name)) {
          selected.clear();
          selected.add(e.name);
          updateSel();
        }
        iconMenu(e, ev.clientX, ev.clientY);
      });
      layer.append(b);
    }
  }
  function updateSel() {
    for (const b of layer.children) b.classList.toggle("on", selected.has(b.dataset.name));
  }

  /** 問伺服器桌面資料夾在哪裡(第一次時建立) */
  async function locate() {
    if (DIR != null) return true;
    try {
      const loc = await req("/api/files/desktop");
      ROOT = loc.root;
      DIR = loc.path;
      return true;
    } catch (e) {
      locateError = e.message;
      return false;
    }
  }
  let locateError = "";

  async function load() {
    if (!(await locate())) return;
    try {
      const res = await req(`/api/files/list?${qs({ root: ROOT, path: DIR })}`);
      entries = (res.entries || [])
        .filter((e) => !e.name.startsWith("."))
        .sort((a, b) => (b.dir === a.dir ? a.name.localeCompare(b.name, "zh-Hant", { numeric: true }) : b.dir - a.dir));
    } catch {
      entries = [];
    }
    for (const n of [...selected]) if (!entries.some((e) => e.name === n)) selected.delete(n);
    if (showTrash()) {
      try {
        trashCount = (await req("/api/files/trash")).length;
      } catch {}
    }
    render();
  }

  // ---- 動作 ----
  function open(e) {
    if (e.dir) FilesApp.openAt(ROOT, join(e.name));
    else FilesApp.openAt(ROOT, DIR, e.name);
  }
  function download(names) {
    for (const n of names) {
      const a = h("a");
      a.href = rawUrl(n, true);
      a.download = n;
      a.click();
    }
  }
  async function rename(e) {
    const name = prompt("新的名稱", e.name);
    if (!name || name === e.name) return;
    try {
      await op({ op: "rename", root: ROOT, path: join(e.name), name });
      selected.clear();
      selected.add(name);
    } catch (err) {
      toast(err.message, false);
    }
    load();
    notify();
  }
  async function trash(names) {
    if (!names.length) return;
    const what = names.length === 1 ? `「${names[0]}」` : `${names.length} 個項目`;
    if (!confirm(`要把${what}移到資源回收桶嗎?\n之後可以在檔案 App 的回收桶還原。`)) return;
    try {
      const res = await op({ op: "trash", root: ROOT, paths: names.map(join) });
      if (res?.errors?.length) toast(`${res.message}; 失敗: ${res.errors.join("; ")}`, false);
      selected.clear();
    } catch (err) {
      toast(err.message, false);
    }
    load();
    notify();
  }

  async function upload(files, dir = null) {
    if (!files.length) return;
    if (!(await locate())) return toast(locateError, false);
    dir = dir || DIR;
    let ok = 0;
    const errors = [];
    const added = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      toast(`放到桌面 ${files.length > 1 ? `(${i + 1}/${files.length}) ` : ""}${f.name}…`);
      try {
        // 同名時伺服器自動改名, 回傳實際的檔名
        const res = await req(`/api/files/upload?${qs({ root: ROOT, path: dir, name: f.name })}`, { method: "PUT", body: f });
        added.push(res?.name || f.name);
        ok++;
      } catch (e) {
        errors.push(`${f.name}: ${e.message}`);
      }
    }
    if (errors.length) toast(`放到桌面 ${ok} 個; 失敗: ${errors.join("; ")}`, false);
    else toast(ok === 1 ? `已放到桌面: ${added[0]}` : `已放到桌面: ${ok} 個檔案`);
    selected.clear();
    if (dir === DIR) for (const n of added) selected.add(n);
    load();
    notify();
  }

  // ---- 右鍵選單 ----
  let menuEl = null;
  function closeMenu() {
    menuEl?.remove();
    menuEl = null;
  }
  function showMenu(items, x, y) {
    closeMenu();
    menuEl = h("div", "dk-menu");
    menuEl.setAttribute("role", "menu");
    for (const it of items) {
      if (it === "-") {
        menuEl.append(h("div", "dk-menu-sep"));
        continue;
      }
      const b = h("button", it.danger ? "danger" : "", it.label);
      b.setAttribute("role", "menuitem");
      b.addEventListener("click", () => {
        closeMenu();
        it.run();
      });
      menuEl.append(b);
    }
    desktop.append(menuEl);
    const r = desktop.getBoundingClientRect();
    const mw = menuEl.offsetWidth;
    const mh = menuEl.offsetHeight;
    menuEl.style.left = `${Math.min(x - r.left, r.width - mw - 6)}px`;
    menuEl.style.top = `${Math.min(y - r.top, r.height - mh - 6)}px`;
  }
  function iconMenu(e, x, y) {
    const names = [...selected];
    const many = names.length > 1;
    showMenu(
      [
        ...(many ? [] : [{ label: "開啟", run: () => open(e) }]),
        ...(names.some((n) => entries.find((x) => x.name === n)?.dir)
          ? []
          : [{ label: many ? `下載 ${names.length} 個檔案` : "下載", run: () => download(names) }]),
        ...(many ? [] : [{ label: "改名", run: () => rename(e) }]),
        "-",
        { label: many ? `把 ${names.length} 個項目移到回收桶` : "移到回收桶", danger: true, run: () => trash(names) },
      ],
      x,
      y,
    );
  }
  // 桌面空白處按右鍵
  desktop.addEventListener("contextmenu", (ev) => {
    if (ev.target !== desktop && ev.target !== layer) return;
    ev.preventDefault();
    selected.clear();
    updateSel();
    showMenu(
      [
        { label: "在檔案 App 打開桌面資料夾", run: async () => ((await locate()) ? FilesApp.openAt(ROOT, DIR) : toast(locateError, false)) },
        { label: "重新整理", run: load },
      ],
      ev.clientX,
      ev.clientY,
    );
  });
  document.addEventListener("pointerdown", (ev) => {
    if (menuEl && !menuEl.contains(ev.target)) closeMenu();
  });
  // 點桌面空白處: 取消選取
  desktop.addEventListener("click", (ev) => {
    if (ev.target !== desktop && ev.target !== layer) return;
    selected.clear();
    updateSel();
  });

  // ---- 鍵盤(選了桌面圖示時) ----
  document.addEventListener("keydown", (ev) => {
    if (!document.activeElement?.classList?.contains("dk-icon")) return;
    const names = [...selected];
    const one = names.length === 1 && entries.find((x) => x.name === names[0]);
    if (ev.key === "Escape" && menuEl) closeMenu();
    else if (ev.key === "Enter" && one) open(one);
    else if (ev.key === "Delete" && names.length) trash(names);
    else if (ev.key === "F2" && one) rename(one);
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
      for (const e of entries) selected.add(e.name);
      updateSel();
    } else return;
    ev.preventDefault();
  });

  // ---- 從電腦拖檔案進來 ----
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  // 視窗裡的拖放交給 app 處理; 只有桌面空白處(或桌面圖示上)才放到桌面
  const onBare = (e) => !e.target.closest?.(".window, .dk-menu");
  let depth = 0;
  desktop.addEventListener("dragenter", (e) => {
    if (!hasFiles(e) || !onBare(e)) return;
    depth++;
    dropHint.hidden = false;
  });
  desktop.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--depth <= 0 || !onBare(e)) {
      depth = 0;
      dropHint.hidden = true;
    }
  });
  desktop.addEventListener("dragover", (e) => {
    if (e.defaultPrevented || !onBare(e)) {
      dropHint.hidden = true;
      return;
    }
    if (isInternal(e)) {
      // 從檔案 App 拖過來: 搬到桌面(桌面自己的圖示拖到空白處不用做什麼)
      e.preventDefault();
      e.dataTransfer.dropEffect = e.ctrlKey || e.altKey ? "copy" : "move";
      return;
    }
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    dropHint.hidden = false;
  });
  desktop.addEventListener("drop", (e) => {
    depth = 0;
    dropHint.hidden = true;
    if (e.defaultPrevented || !onBare(e)) return;
    if (isInternal(e)) {
      const d = dragData(e);
      if (!d) return;
      e.preventDefault();
      if (!(d.root === ROOT && d.dir === DIR)) locate().then((ok) => ok && transfer(e.ctrlKey || e.altKey ? "copy" : "move", d, DIR));
      return;
    }
    if (!hasFiles(e)) return;
    e.preventDefault();
    upload([...e.dataTransfer.files]);
  });
  // 其他地方(沒有 app 處理拖放的視窗、選單列): 擋下來, 不然瀏覽器會把整頁換成那個檔案
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e) || e.defaultPrevented) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  });
  window.addEventListener("drop", (e) => {
    depth = 0;
    dropHint.hidden = true;
    if (hasFiles(e) && !e.defaultPrevented) e.preventDefault();
  });

  load();
  // 在別的地方(檔案 App、別台)改過: 回到這頁時、每分鐘更新
  document.addEventListener("visibilitychange", () => !document.hidden && load());
  setInterval(() => !document.hidden && load(), 60000);
  // 檔案 App 改了檔案(搬到桌面、從桌面搬走、刪除…)
  window.addEventListener("cng6-files-changed", (e) => e.detail?.src !== "desktop" && load());
  // 設定 → 外觀: 要不要顯示資源回收桶
  window.addEventListener("cng6-desktop-prefs", load);
  window.DesktopIcons = { refresh: load, TRASH_KEY };
})();
