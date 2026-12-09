// cng6 互傳(PC 視窗與手機共用): 手機和電腦之間傳文字與檔案
//
// - 下面輸入文字或網址按「傳送」; 迴紋針選檔案; 電腦可以 Ctrl+V 貼上圖片、檔案, 或把檔案拖進來
// - 手機: 在其他 App 按「分享」選這個網站(要先安裝成 App), 文字和檔案會傳到這裡
//   (只有照片、影片時可以選存到相簿)
// - 每幾秒更新一次; 其他裝置送來的會推播通知(有開推播的話)
// - 文字按「複製」, 檔案按「下載」; 圖片直接顯示
// - 自己送的在右邊, 其他裝置的在左邊; 7 天後自動刪除(設定 drop keep_days)
"use strict";

const DropApp = (() => {
  const DEV_KEY = "cng6.drop.dev";
  const NAME_KEY = "cng6.drop.name";
  const ICON = {
    clip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l8-8"/></svg>`,
    send: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l14-7-5 15-3-6z"/></svg>`,
    file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></svg>`,
    x: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  };

  function size(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${Math.round(n / 1024)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }
  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return "剛剛";
    if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
    const d = new Date(ts * 1000);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const isMedia = (type) => /^(image|video)\//.test(type || "");

  /** 這台裝置: 代號(亂數, 分辨自己送的)與名稱 */
  function device() {
    let dev = "";
    let name = "";
    try {
      dev = localStorage.getItem(DEV_KEY) || "";
      name = localStorage.getItem(NAME_KEY) || "";
      if (!dev) {
        dev = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
        localStorage.setItem(DEV_KEY, dev);
      }
    } catch {}
    if (!name) name = window.CNG6Push && CNG6Push.label ? CNG6Push.label() : "這台裝置";
    return { dev, name };
  }

  /** 文字裡的網址變成連結(其他照原樣, 不解析 HTML) */
  function linkify(el, text) {
    const re = /https?:\/\/[^\s<>"']+/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      el.append(document.createTextNode(text.slice(last, m.index)));
      const a = h("a", null, m[0]);
      a.href = m[0];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      el.append(a);
      last = m.index + m[0].length;
    }
    el.append(document.createTextNode(text.slice(last)));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 沒有 clipboard API(例如不是 HTTPS): 用舊方法
      const ta = h("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  function mount(el, { device: kind = "pc" } = {}) {
    const mobile = kind === "mobile";
    const me = device();
    const root = h("div", `dp-root ${mobile ? "dp-mobile" : "dp-pc"}`);
    root.innerHTML = `
      <header class="dp-head">
        <div class="dp-head-text"><h2>互傳</h2><button class="dp-me" title="改這台裝置的名稱"></button></div>
        <button class="dp-btn ghost small dp-clear">清除全部</button>
      </header>
      <div class="dp-share" hidden></div>
      <div class="dp-list"></div>
      <div class="dp-up" hidden><span class="dp-up-text"></span><div class="dp-up-track"><i></i></div><button class="dp-btn ghost small dp-up-cancel">取消</button></div>
      <form class="dp-compose">
        <button type="button" class="dp-ib dp-attach" title="傳送檔案" aria-label="傳送檔案">${ICON.clip}</button>
        <textarea class="dp-text" rows="1" placeholder="${mobile ? "輸入文字或網址" : "輸入文字或網址, Enter 傳送(Shift+Enter 換行); 可以貼上圖片、拖檔案進來"}"></textarea>
        <button type="submit" class="dp-ib dp-send" title="傳送" aria-label="傳送">${ICON.send}</button>
      </form>
      <input type="file" class="dp-file" multiple hidden>
      <div class="dp-drop" hidden><div>放開就傳送</div></div>
      <div class="dp-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const list = $(".dp-list");
    const text = $(".dp-text");
    let items = [];
    let version = 0;
    /** 清單捲在最底下(新的內容進來時跟著捲) */
    let stick = true;
    let closed = false;
    let endpoint = "";
    if (window.CNG6Push && CNG6Push.endpoint) CNG6Push.endpoint().then((e) => (endpoint = e));

    function toast(msg, ok = true) {
      flash($(".dp-toast"), msg, ok, 2400);
    }
    const paintMe = () => ($(".dp-me").textContent = `這台: ${me.name} ✎`);
    paintMe();
    $(".dp-me").onclick = () => {
      const n = prompt("這台裝置的名稱(其他裝置看到的)", me.name);
      if (!n || !n.trim()) return;
      me.name = n.trim().slice(0, 40);
      try {
        localStorage.setItem(NAME_KEY, me.name);
      } catch {}
      paintMe();
    };

    // ---- 清單 ----
    async function load() {
      try {
        const r = await fetch(`/api/drop?v=${version}`, { cache: "no-store" });
        const d = await r.json();
        if (closed || !d.items) return;
        stick = !render.done || list.scrollHeight - list.scrollTop - list.clientHeight < 60;
        version = d.version;
        items = d.items;
        render();
        if (stick) list.scrollTop = list.scrollHeight;
        render.done = true;
      } catch {}
    }

    function render() {
      list.replaceChildren();
      if (!items.length) {
        list.append(
          h(
            "div",
            "dp-empty",
            mobile
              ? "還沒有內容。輸入文字, 或按左下的迴紋針傳檔案; 在其他 App 按「分享」也可以傳到這裡"
              : "還沒有內容。輸入文字、貼上圖片(Ctrl+V)或把檔案拖進來, 其他裝置打開「互傳」就收得到",
          ),
        );
        return;
      }
      let lastDay = "";
      for (const it of items) {
        const d = new Date(it.ts * 1000);
        const day = d.toDateString();
        if (day !== lastDay) {
          lastDay = day;
          const today = new Date().toDateString() === day;
          list.append(h("div", "dp-day", today ? "今天" : `${d.getMonth() + 1} 月 ${d.getDate()} 日`));
        }
        const mine = me.dev && it.dev === me.dev;
        const row = h("div", `dp-item ${mine ? "mine" : ""}`);
        const bubble = h("div", "dp-bubble");
        const meta = h("div", "dp-meta", `${mine ? "這台" : it.from || "其他裝置"} · ${ago(it.ts)}`);
        if (it.kind === "text") {
          const t = h("div", "dp-textbody");
          linkify(t, it.text);
          bubble.append(t);
        } else {
          const url = `/drop/file/${it.id}`;
          if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(it.mime)) {
            const a = h("a", "dp-img");
            a.href = url;
            a.target = "_blank";
            const img = h("img");
            img.loading = "lazy";
            img.alt = it.name;
            img.src = url;
            // 圖片載入後變高: 原本在最底下就留在最底下
            img.onload = () => {
              if (stick) list.scrollTop = list.scrollHeight;
            };
            a.append(img);
            bubble.append(a);
          } else if (/^video\/(mp4|webm|quicktime)$/.test(it.mime)) {
            const v = h("video", "dp-video");
            v.src = url;
            v.controls = true;
            v.preload = "metadata";
            v.playsInline = true;
            bubble.append(v);
          }
          const f = h("div", "dp-file-row");
          f.innerHTML = ICON.file;
          const ft = h("div", "dp-file-text");
          ft.append(h("b", null, it.name), h("span", null, size(it.size)));
          f.append(ft);
          bubble.append(f);
        }
        const acts = h("div", "dp-acts");
        if (it.kind === "text") {
          const c = h("button", "dp-btn small", "複製");
          c.onclick = async () => toast((await copyText(it.text)) ? "已複製" : "無法複製", true);
          acts.append(c);
        } else {
          const a = h("a", "dp-btn small", "下載");
          a.href = `/drop/file/${it.id}?dl=1`;
          a.download = it.name;
          acts.append(a);
        }
        const del = h("button", "dp-ib small dp-del");
        del.innerHTML = ICON.x;
        del.title = "刪除";
        del.onclick = async () => {
          try {
            const r = await fetch(`/api/drop/${it.id}`, { method: "DELETE" });
            if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
            items = items.filter((x) => x.id !== it.id);
            render();
          } catch (e) {
            toast(e.message, false);
          }
        };
        acts.append(del);
        bubble.append(acts);
        row.append(meta, bubble);
        list.append(row);
      }
    }

    // ---- 送出文字 ----
    async function sendText(t) {
      if (!t.trim()) return;
      try {
        const r = await fetch("/api/drop/text", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: t, from: me.name, dev: me.dev, endpoint }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        await load();
        list.scrollTop = list.scrollHeight;
        return true;
      } catch (e) {
        toast(`沒有送出: ${e.message}`, false);
        return false;
      }
    }
    $(".dp-compose").onsubmit = async (e) => {
      e.preventDefault();
      const t = text.value;
      if (!t.trim()) return;
      if (await sendText(t)) {
        text.value = "";
        autosize();
      }
    };
    const autosize = () => {
      text.style.height = "auto";
      text.style.height = `${Math.min(text.scrollHeight, 160)}px`;
    };
    text.addEventListener("input", autosize);
    text.addEventListener("keydown", (e) => {
      if (!mobile && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        $(".dp-compose").requestSubmit();
      }
    });

    // ---- 送出檔案(一次一個, 有進度) ----
    let up = null;
    function putFile(f, onProgress) {
      return new Promise((ok, fail) => {
        const x = new XMLHttpRequest();
        up.xhr = x;
        const q = new URLSearchParams({ name: f.name || "檔案", from: me.name, dev: me.dev, endpoint });
        x.open("PUT", `/api/drop/file?${q}`);
        if (f.type) x.setRequestHeader("content-type", f.type);
        x.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded);
        };
        x.onload = () =>
          x.status >= 200 && x.status < 300
            ? ok()
            : fail(
                new Error(
                  (() => {
                    try {
                      return JSON.parse(x.responseText).error;
                    } catch {
                      return x.responseText || `HTTP ${x.status}`;
                    }
                  })(),
                ),
              );
        x.onerror = () => fail(new Error("連線中斷"));
        x.onabort = () => fail(new Error("已取消"));
        x.send(f);
      });
    }
    async function sendFiles(files) {
      files = files.filter(Boolean);
      if (!files.length) return;
      if (up) {
        up.queue.push(...files);
        up.total += files.length;
        return;
      }
      up = { queue: [...files], total: files.length, done: 0, ok: 0, bad: [], xhr: null, cancel: false };
      const bar = $(".dp-up");
      bar.hidden = false;
      const fill = $(".dp-up-track i");
      while (up.queue.length && !up.cancel) {
        const f = up.queue.shift();
        const paint = (n) => {
          $(".dp-up-text").textContent = `傳送中 ${up.done + 1}/${up.total} · ${f.name}`;
          fill.style.width = `${(((up.done + (f.size ? n / f.size : 0)) / up.total) * 100).toFixed(1)}%`;
        };
        paint(0);
        try {
          await putFile(f, paint);
          up.ok++;
        } catch (e) {
          if (!up.cancel) up.bad.push(`${f.name}: ${e.message}`);
        }
        up.done++;
      }
      const u = up;
      up = null;
      bar.hidden = true;
      fill.style.width = "0";
      await load();
      list.scrollTop = list.scrollHeight;
      if (u.bad.length) toast(`${u.bad.length} 個沒有送出(${u.bad[0]})`, false);
      else if (u.cancel) toast("已取消");
      else toast(`已傳送 ${u.ok} 個檔案`);
    }
    $(".dp-up-cancel").onclick = () => {
      if (!up) return;
      up.cancel = true;
      up.queue = [];
      if (up.xhr) up.xhr.abort();
    };
    const fileIn = $(".dp-file");
    $(".dp-attach").onclick = () => fileIn.click();
    fileIn.onchange = () => {
      const files = [...fileIn.files];
      fileIn.value = "";
      sendFiles(files);
    };
    // 貼上: 有檔案(例如截圖)就傳檔案, 文字照常貼到輸入框
    root.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData ? e.clipboardData.files : [])];
      if (!files.length) return;
      e.preventDefault();
      sendFiles(
        files.map((f) =>
          f.name && f.name !== "image.png"
            ? f
            : new File(
                [f],
                `貼上的圖片 ${new Date().toLocaleString("zh-TW", { hour12: false }).replace(/[/:]/g, "-")}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
                { type: f.type },
              ),
        ),
      );
    });
    // 拖檔案進來
    let depth = 0;
    const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    root.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      $(".dp-drop").hidden = false;
    });
    root.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
    root.addEventListener("dragleave", () => {
      if (--depth <= 0) {
        depth = 0;
        $(".dp-drop").hidden = true;
      }
    });
    root.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      $(".dp-drop").hidden = true;
      sendFiles([...e.dataTransfer.files]);
    });

    $(".dp-clear").onclick = async () => {
      if (!items.length || !confirm(`清除全部 ${items.length} 項?(所有裝置都看不到了)`)) return;
      try {
        await fetch("/api/drop/clear", { method: "POST" });
        version = 0;
        await load();
        toast("已清除");
      } catch (e) {
        toast(e.message, false);
      }
    };

    // ---- 從其他 App 分享進來的(service worker 存在 cache) ----
    async function takeShared() {
      if (!window.CNG6Share || !window.caches) return;
      window.CNG6Share = false;
      let cache;
      const files = [];
      let shared = "";
      try {
        cache = await caches.open("cng6-share");
        for (const req of await cache.keys()) {
          const r = await cache.match(req);
          if (!r) continue;
          if (req.url.endsWith("/share/text")) shared = await r.json().catch(() => "");
          else {
            const blob = await r.blob();
            const name = decodeURIComponent(r.headers.get("x-name") || "") || `分享的檔案`;
            files.push(new File([blob], name, { type: blob.type, lastModified: Number(r.headers.get("x-mtime")) || Date.now() }));
          }
        }
      } catch (e) {
        return toast(`無法讀取分享的內容: ${e.message}`, false);
      }
      if (!files.length && !shared) return;
      const clearCache = async () => {
        for (const req of await cache.keys()) await cache.delete(req);
      };
      const send = async () => {
        box.hidden = true;
        await clearCache();
        if (shared) await sendText(shared);
        if (files.length) await sendFiles(files);
      };
      // 只有照片、影片: 問要傳到互傳還是存到相簿
      const box = $(".dp-share");
      if (files.length && !shared && files.every((f) => isMedia(f.type))) {
        box.replaceChildren(h("span", null, `分享了 ${files.length} 個照片或影片`));
        const a = h("button", "dp-btn small", "傳到互傳");
        a.onclick = send;
        const b = h("button", "dp-btn small ghost", "存到相簿");
        b.onclick = () => {
          box.hidden = true;
          // 相簿會從同一個 cache 讀出來上傳
          window.CNG6Share = true;
          if (window.MobileNav) MobileNav.openApp("photos");
          else if (window.DeskNav) DeskNav.openApp("photos");
        };
        const c = h("button", "dp-btn small ghost", "取消");
        c.onclick = async () => {
          box.hidden = true;
          await clearCache();
        };
        box.append(a, b, c);
        box.hidden = false;
      } else send();
    }

    const timer = setInterval(() => !document.hidden && load(), 3000);
    const onVis = () => !document.hidden && load();
    document.addEventListener("visibilitychange", onVis);
    load().then(takeShared);
    if (!mobile) text.focus();

    return () => {
      closed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      if (up) $(".dp-up-cancel").click();
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("drop", DropApp);
