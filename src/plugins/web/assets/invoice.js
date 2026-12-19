// cng6 電子發票(PC 視窗與手機共用)
//
// - 依期別分組, 每張發票顯示: 未開獎 / 中獎 / 沒中獎 / 已過期
// - 點寄件者或主旨打開那封信(郵件 App); 沒中獎、已過期的可以把信刪掉(移到 Gmail 垃圾桶)
// - 每期可以一次刪掉全部沒中獎的
// - 找不到號碼的信另外列出: 打開來看, 手動加入號碼, 或標成「不是發票」
// - 掃描加入: 用相機掃紙本電子發票左邊的 QR code, 讀出號碼、日期、金額、賣方統編, 確認後加入
//   (解碼用內嵌的 zxing-wasm: 熱感紙印得糊、QR code 又密, 瀏覽器內建的和 jsQR 常常解不出來;
//   相機不能用時可以拍照 / 選照片)
// - 手機條碼(載具): 設定 invoice.carrier 後, 最上面直接顯示條碼(Code 39), 結帳時給店員掃
"use strict";

const InvoiceApp = (() => {
  // Code 39: 每個字 9 條(黑白交錯, 黑開頭), 1 是寬的; 字和字中間一條窄的白
  const C39 = {
    0: "000110100", 1: "100100001", 2: "001100001", 3: "101100000", 4: "000110001",
    5: "100110000", 6: "001110000", 7: "000100101", 8: "100100100", 9: "001100100",
    A: "100001001", B: "001001001", C: "101001000", D: "000011001", E: "100011000",
    F: "001011000", G: "000001101", H: "100001100", I: "001001100", J: "000011100",
    K: "100000011", L: "001000011", M: "101000010", N: "000010011", O: "100010010",
    P: "001010010", Q: "000000111", R: "100000110", S: "001000110", T: "000010110",
    U: "110000001", V: "011000001", W: "111000000", X: "010010001", Y: "110010000",
    Z: "011010000", "-": "010000101", ".": "110000100", " ": "011000100", "*": "010010100",
    $: "010101000", "/": "010100010", "+": "010001010", "%": "000101010",
  };
  /** Code 39 條碼的 SVG(前後加 * 起訖; 寬條 3 倍, 左右留 10 倍的空白) */
  function code39Svg(text) {
    const WIDE = 3;
    const QUIET = 10;
    let x = QUIET;
    let bars = "";
    for (const ch of `*${text}*`) {
      const pat = C39[ch];
      if (!pat) throw new Error(`條碼不能有 '${ch}'`);
      for (let i = 0; i < 9; i++) {
        const w = pat[i] === "1" ? WIDE : 1;
        if (i % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="40"/>`;
        x += w;
      }
      x += 1;
    }
    const W = x - 1 + QUIET;
    return `<svg viewBox="0 0 ${W} 40" preserveAspectRatio="none" role="img" aria-label="手機條碼 ${text}"><rect width="${W}" height="40" fill="#fff"/><g fill="#000">${bars}</g></svg>`;
  }

  const money = (n) => Number(n || 0).toLocaleString("en-US");
  const fmtNo = (n) => `${n.slice(0, 2)}-${n.slice(2)}`;
  const md = (s) => {
    if (!s) return "";
    const [y, m, d] = s.split("-").map(Number);
    return y === new Date().getFullYear() ? `${m}/${d}` : `${y}/${m}/${d}`;
  };
  function periodLabel(key) {
    const roc = key.slice(0, -2);
    const m = Number(key.slice(-2));
    return `${roc}年 ${String(m).padStart(2, "0")}-${String(m + 1).padStart(2, "0")}月`;
  }
  const STATUS = {
    won: "中獎",
    lost: "沒中獎",
    pending: "未開獎",
    waiting: "等號碼",
    expired: "已過期",
  };
  const FILTERS = [
    ["all", "全部"],
    ["won", "中獎"],
    ["pending", "未開獎"],
    ["lost", "沒中獎"],
    ["expired", "已過期"],
    ["unknown", "找不到號碼"],
  ];

  /**
   * 電子發票左邊的 QR code(財政部格式, 前 77 碼固定):
   * 發票號碼 10 · 民國年月日 7 · 隨機碼 4 · 銷售額(未稅) 8 碼 16 進位 · 總計(含稅) 8 碼 16 進位
   * · 買方統編 8 · 賣方統編 8 · 加密驗證 24, 後面是 ":" 分開的品項
   * 右邊那個(** 開頭)只有品項, 回傳 null
   */
  function parseInvoiceQR(text) {
    const m = /^([A-Z]{2}\d{8})(\d{3})(\d{2})(\d{2})(\d{4})([0-9A-Fa-f]{8})([0-9A-Fa-f]{8})(\d{8})(\d{8})/.exec(String(text || "").trim());
    if (!m) return null;
    const [, number, ry, mm, dd, random, , total, buyer, seller] = m;
    const y = Number(ry) + 1911;
    const d = new Date(y, Number(mm) - 1, Number(dd));
    if (d.getMonth() !== Number(mm) - 1 || d.getDate() !== Number(dd)) return null;
    return {
      number,
      date: `${y}-${mm}-${dd}`,
      random,
      amount: parseInt(total, 16),
      buyer: buyer === "00000000" ? "" : buyer,
      seller,
    };
  }

  // zxing-wasm(zxing-cpp)用到才載入(JS 44 KB + wasm 960 KB, 瀏覽器會快取)
  let zxingLoading = null;
  function loadZXing() {
    zxingLoading ||= new Promise((ok, fail) => {
      if (window.ZXingWASM) return ok();
      const s = document.createElement("script");
      s.src = "/invoice/zxing/zxing-reader.js";
      s.onload = ok;
      s.onerror = () => fail(new Error("無法載入 QR code 解碼程式"));
      document.head.append(s);
    })
      .then(() => {
        // wasm 從這台抓(預設是 jsDelivr CDN)
        ZXingWASM.prepareZXingModule({
          overrides: { locateFile: (path, prefix) => (path.endsWith(".wasm") ? `/invoice/zxing/${path}` : prefix + path) },
          fireImmediately: true,
        });
      })
      .catch((e) => {
        zxingLoading = null;
        throw e;
      });
    return zxingLoading;
  }
  /** 解碼器: (畫面 canvas) → 讀到的所有 QR code 文字 */
  async function qrDecoder() {
    await loadZXing();
    const opts = { formats: ["QRCode"], tryHarder: true, tryRotate: true, tryInvert: false, maxNumberOfSymbols: 4 };
    return async (cv) => {
      const img = cv.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, cv.width, cv.height);
      return (await ZXingWASM.readBarcodes(img, opts)).filter((r) => r.isValid).map((r) => r.text);
    };
  }

  function openMail(account, msg) {
    if (!msg) return;
    window.MailOpenRequest = { account, id: msg };
    window.dispatchEvent(new CustomEvent("cng6-mail-open", { detail: window.MailOpenRequest }));
    if (window.DeskNav) window.DeskNav.openApp("mail");
    else if (window.MobileNav) window.MobileNav.openApp("mail");
  }

  function mount(el, { device = "pc" } = {}) {
    let data = null;
    let filter = "all";
    let closed = false;
    let busy = false;
    // 手動開始的掃描: 掃完要提示(記下開始前的狀態, 比較差多少)
    let watching = null;

    const root = h("div", "iv-root");
    root.dataset.device = device;
    root.innerHTML = `
      <div class="iv-carrier" hidden></div>
      <div class="iv-top">
        <div class="iv-sum"></div>
        <div class="iv-actions">
          <button class="iv-btn iv-scan" title="檢查新的信">檢查新信</button>
          <button class="iv-btn iv-full" title="全部重新掃描(找到的發票會保留)">全部重新掃描</button>
          <button class="iv-btn iv-add">＋ 手動加入</button>
          <button class="iv-btn primary iv-qr" title="用相機掃發票左邊的 QR code">📷 掃描加入</button>
        </div>
      </div>
      <div class="iv-filters"></div>
      <div class="iv-list"></div>
      <div class="iv-overlay" hidden></div>
      <div class="iv-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const listEl = $(".iv-list");
    const overlay = $(".iv-overlay");

    async function req(url, body) {
      const r = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
      let d = null;
      try {
        d = await r.json();
      } catch {}
      if (!r.ok) throw new Error((d && d.error) || `${r.status} ${r.statusText}`);
      return d;
    }

    function toast(text, ok = true, ms = 2600) {
      flash($(".iv-toast"), text, ok, ms);
    }

    async function startScan(full) {
      try {
        await req("/api/invoice/scan", { full });
      } catch (e) {
        return toast(e.message, false);
      }
      watching = {
        full,
        last: data?.progress.last ?? null,
        items: data?.items.length ?? 0,
        unknown: data?.unknown.length ?? 0,
        since: Date.now(),
      };
      toast(full ? "開始重新掃描…" : "檢查新的信…");
      tick(1500);
    }
    $(".iv-scan").onclick = () => startScan(false);
    $(".iv-full").onclick = () => {
      if (!confirm("全部重新掃描?(找到的發票會保留; 信已經刪除的會從清單移除)")) return;
      startScan(true);
    };

    // 手動開始的掃描結束了: 提示結果
    function checkDone() {
      if (!watching || !data) return;
      const p = data.progress;
      const finished = !p.running && p.last !== watching.last;
      // 等太久(例如 Gmail 沒有回應)也不要一直等
      const tooLong = Date.now() - watching.since > 10 * 60 * 1000;
      if (!finished && !tooLong) return;
      const w = watching;
      watching = null;
      if (p.error) return toast(`掃描失敗: ${p.error}`, false, 6000);
      if (!finished) return;
      const diff = data.items.length - w.items;
      const parts = [`${w.full ? "重新掃描" : "檢查"}完成`];
      if (diff > 0) parts.push(`新增 ${diff} 張發票`);
      else if (diff < 0) parts.push(`移除 ${-diff} 張(信已刪除)`);
      else parts.push("沒有新的發票");
      const du = data.unknown.length - w.unknown;
      if (du > 0) parts.push(`${du} 封找不到號碼`);
      toast(parts.join(", "), true, 5000);
    }
    $(".iv-add").onclick = () => manualDialog();
    $(".iv-qr").onclick = () => scanDialog();

    // ---- 摘要與篩選 ----
    function renderTop() {
      const sum = $(".iv-sum");
      const p = data.progress;
      const won = data.items.filter((i) => i.status === "won" && !i.claimed);
      const parts = [];
      if (p.running) parts.push(`掃描中 ${p.done}/${p.total}…`);
      if (won.length) parts.push(`🎉 中獎 ${won.length} 張, 共 ${money(won.reduce((s, i) => s + (i.prize_amount || 0), 0))} 元還沒領`);
      parts.push(`共 ${data.items.length} 張發票`);
      if (data.unknown.length) parts.push(`${data.unknown.length} 封找不到號碼`);
      if (!p.running && p.last)
        parts.push(
          `上次檢查 ${new Date(p.last * 1000).toLocaleString("zh-TW", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`,
        );
      sum.textContent = parts.join(" · ");
      sum.classList.toggle("bad", !!p.error);
      if (p.error) sum.textContent += ` · 錯誤: ${p.error}`;
      const f = $(".iv-filters");
      f.replaceChildren(
        ...FILTERS.map(([k, label]) => {
          const n =
            k === "all"
              ? data.items.length
              : k === "unknown"
                ? data.unknown.length
                : data.items.filter((i) => i.status === k || (k === "pending" && i.status === "waiting")).length;
          const b = h("button", "iv-chip", `${label}${n ? ` ${n}` : ""}`);
          b.classList.toggle("on", filter === k);
          b.onclick = () => {
            filter = k;
            render();
          };
          return b;
        }),
      );
    }

    // ---- 清單 ----
    /** 手機條碼: 有設定就直接顯示條碼; 沒有就一行提示 */
    let carrierShown = null;
    function renderCarrier() {
      const c = data.carrier || "";
      if (c === carrierShown) return;
      carrierShown = c;
      const box = $(".iv-carrier");
      box.hidden = false;
      box.classList.toggle("none", !c);
      if (!c) {
        box.textContent = "手機條碼: 在「設定」的 invoice.carrier 填入(例如 /ABC1234), 這裡就會顯示條碼";
        return;
      }
      box.innerHTML = `<div class="iv-bar">${code39Svg(c)}</div><div class="iv-code"></div>`;
      box.querySelector(".iv-code").textContent = c;
    }

    function render() {
      if (!data) return;
      renderCarrier();
      renderTop();
      listEl.replaceChildren();
      if (filter === "unknown") return renderUnknown();
      const items = data.items.filter((i) => filter === "all" || i.status === filter || (filter === "pending" && i.status === "waiting"));
      if (!items.length) {
        listEl.append(h("div", "iv-empty", data.progress.running ? "掃描中, 找到的發票會陸續出現…" : "沒有符合的發票"));
      }
      // 依期別分組
      const groups = new Map();
      for (const it of items) {
        if (!groups.has(it.period)) groups.set(it.period, []);
        groups.get(it.period).push(it);
      }
      for (const [period, list] of groups) {
        const g = h("section", "iv-group");
        const head = h("div", "iv-ghead");
        const first = list[0];
        const title = h("div", "iv-gtitle");
        title.append(h("b", "", periodLabel(period)));
        let info = "";
        if (first.status === "pending") info = `${md(first.draw)} 開獎`;
        else if (first.status === "expired") info = "領獎期限已過";
        else info = `領獎 ${md(first.claim_from)} ~ ${md(first.claim_to)}`;
        title.append(h("span", "iv-ginfo", info));
        head.append(title);
        // 這期全部可以刪的信(沒中獎、已過期)
        const del = [...new Map(list.filter((i) => i.deletable).map((i) => [`${i.account}:${i.msg}`, [i.account, i.msg]])).values()];
        if (del.length) {
          const b = h("button", "iv-link danger", `刪除沒中獎的信 (${del.length})`);
          b.onclick = () => deleteMails(del, `刪除 ${periodLabel(period)} 沒中獎(或已過期)的 ${del.length} 封信?\n會移到 Gmail 的垃圾桶, 30 天內可以救回。`);
          head.append(b);
        }
        g.append(head);
        for (const it of list) g.append(row(it));
        listEl.append(g);
      }
    }

    function row(it) {
      const r = h("div", `iv-item s-${it.status}`);
      const st = h("div", "iv-status");
      if (it.status === "won") {
        st.append(h("b", "", `${it.prize}`), h("span", "", `${money(it.prize_amount)} 元`));
      } else if (it.status === "expired" && it.prize) {
        st.append(h("b", "", "已過期"), h("span", "", `曾中 ${money(it.prize_amount)} 元`));
      } else {
        st.append(h("b", "", STATUS[it.status] || it.status));
        if (it.status === "pending") st.append(h("span", "", `${md(it.draw)} 開獎`));
      }
      const main = h("div", "iv-main");
      const no = h("div", "iv-no", fmtNo(it.number));
      const who = h(it.msg && !it.mail_gone ? "button" : "div", "iv-who", it.seller || it.subject || (it.manual ? "手動加入" : ""));
      if (it.msg && !it.mail_gone) {
        who.title = "打開這封信";
        who.onclick = () => openMail(it.account, it.msg);
      }
      const meta = h("div", "iv-meta");
      const bits = [];
      if (it.date) bits.push(md(it.date));
      if (it.amount) bits.push(`$${money(it.amount)}`);
      if (it.seller && it.subject) bits.push(it.subject);
      if (it.manual) bits.push("手動加入");
      if (it.mail_gone) bits.push("信已刪除");
      meta.textContent = bits.join(" · ");
      main.append(no, who, meta);
      const acts = h("div", "iv-acts");
      if (it.status === "won") {
        const c = h("label", "iv-claim");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = it.claimed;
        box.onchange = async () => {
          try {
            await req("/api/invoice/claimed", { key: it.key, claimed: box.checked });
            it.claimed = box.checked;
            renderTop();
          } catch (e) {
            box.checked = !box.checked;
            toast(e.message, false);
          }
        };
        c.append(box, h("span", "", "已領取"));
        acts.append(c);
        if (it.claim_to) acts.append(h("span", "iv-deadline", `${md(it.claim_to)} 截止`));
      }
      if (it.deletable) {
        const d = h("button", "iv-link danger", "刪除信件");
        d.onclick = () => deleteMails([[it.account, it.msg]], `把這封信移到 Gmail 的垃圾桶?\n${it.seller || ""} ${it.subject || ""}`);
        acts.append(d);
      }
      if (it.manual) {
        const d = h("button", "iv-link", "移除");
        d.title = "從清單移除(不會動到信件)";
        d.onclick = async () => {
          if (!confirm(`從清單移除 ${fmtNo(it.number)}?`)) return;
          try {
            await req("/api/invoice/remove", { key: it.key });
            load();
          } catch (e) {
            toast(e.message, false);
          }
        };
        acts.append(d);
      }
      r.append(st, main, acts);
      return r;
    }

    function renderUnknown() {
      if (!data.unknown.length) {
        listEl.append(h("div", "iv-empty", "沒有找不到號碼的信"));
        return;
      }
      listEl.append(h("div", "iv-hint", "這些信看起來和發票有關, 但找不到發票號碼。打開來看, 是發票就手動加入號碼, 不是的話按「不是發票」。"));
      for (const u of data.unknown) {
        const r = h("div", "iv-item s-unknown");
        const main = h("div", "iv-main");
        const who = h("button", "iv-who", u.from || "(沒有寄件者)");
        who.title = "打開這封信";
        who.onclick = () => openMail(u.account, u.msg);
        main.append(who, h("div", "iv-meta", `${new Date(u.received * 1000).toLocaleDateString("zh-TW")} · ${u.subject || "(沒有主旨)"}`));
        if (u.locked_pdf) main.append(h("div", "iv-locked", "🔒 附件 PDF 有密碼, 輸入密碼後會自動再找一次"));
        const acts = h("div", "iv-acts");
        if (u.locked_pdf && u.from_addr) {
          const pw = h("button", "iv-link", "輸入 PDF 密碼");
          pw.onclick = () => pdfPassword(u);
          acts.append(pw);
        }
        const open = h("button", "iv-link", "打開");
        open.onclick = () => openMail(u.account, u.msg);
        const add = h("button", "iv-link", "加入號碼");
        add.onclick = () => manualDialog(u);
        const no = h("button", "iv-link", "不是發票");
        no.onclick = async () => {
          try {
            await req("/api/invoice/dismiss", { account: u.account, msg: u.msg });
            data.unknown = data.unknown.filter((x) => x !== u);
            render();
          } catch (e) {
            toast(e.message, false);
          }
        };
        const del = h("button", "iv-link danger", "刪除信件");
        del.onclick = () => deleteMails([[u.account, u.msg]], `把這封信移到 Gmail 的垃圾桶?\n${u.from} ${u.subject}`);
        acts.append(open, add, no, del);
        r.append(main, acts);
        listEl.append(r);
      }
    }

    // 記住這個寄件者的 PDF 密碼(存在這台, 權限 600), 發票會自動再找一次
    function pdfPassword(u) {
      overlay.hidden = false;
      const box = h("form", "iv-dialog");
      box.innerHTML = `
        <h3>PDF 密碼</h3>
        <div class="iv-from"></div>
        <label>密碼<input name="pw" type="password" required autocomplete="off"></label>
        <div class="iv-hint2">記住後, 這個寄件者以後的 PDF 都會用這個密碼打開(郵件的附件預覽也是)。常見的是身分證字號。</div>
        <div class="iv-err" hidden></div>
        <div class="iv-dbtns"><button type="button" class="iv-btn iv-cancel">取消</button><button type="submit" class="iv-btn primary">記住並重新找</button></div>`;
      box.querySelector(".iv-from").textContent = `${u.from} <${u.from_addr}>`;
      box.querySelector(".iv-cancel").onclick = () => (overlay.hidden = true);
      box.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await req("/api/mail/pdfpw", { addr: u.from_addr, password: String(new FormData(box).get("pw")) });
          overlay.hidden = true;
          toast("已記住, 重新找發票中…");
          setTimeout(load, 4000);
          setTimeout(load, 12000);
        } catch (ex) {
          const err = box.querySelector(".iv-err");
          err.textContent = ex.message;
          err.hidden = false;
        }
      };
      overlay.replaceChildren(box);
      box.querySelector("input").focus();
    }

    async function deleteMails(mails, question) {
      if (busy || !confirm(question)) return;
      busy = true;
      try {
        const r = await req("/api/invoice/delete", { mails });
        toast(`已刪除 ${r.deleted} 封信`);
        await load();
      } catch (e) {
        toast(e.message, false);
      } finally {
        busy = false;
      }
    }

    // ---- 手動加入 ----
    /** from: 從「找不到號碼」的信加入; scanned: 掃描讀到的(先填好, 確認後加入) */
    function manualDialog(from = null, scanned = null) {
      overlay.hidden = false;
      const box = h("form", "iv-dialog");
      const d0 = from ? new Date(from.received * 1000) : new Date();
      const date = scanned ? scanned.date : `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, "0")}-${String(d0.getDate()).padStart(2, "0")}`;
      box.innerHTML = `
        <h3>${scanned ? "掃描到的發票" : "手動加入發票"}</h3>
        <div class="iv-from"></div>
        <label>發票號碼<input name="number" required placeholder="AB-12345678" autocapitalize="characters" autocomplete="off"></label>
        <label>發票日期<input name="date" type="date" required value="${date}"></label>
        <label>金額(選填)<input name="amount" type="number" min="0" inputmode="numeric"></label>
        <label>備註(選填)<input name="note" maxlength="200" placeholder="例如 商店名稱"></label>
        <div class="iv-err" hidden></div>
        <div class="iv-dbtns"><button type="button" class="iv-btn iv-cancel">取消</button>${scanned ? `<button type="submit" class="iv-btn iv-more" value="more">加入, 再掃一張</button>` : ""}<button type="submit" class="iv-btn primary">加入</button></div>`;
      if (from) box.querySelector(".iv-from").textContent = `${from.from} · ${from.subject}`;
      if (scanned) {
        box.querySelector('[name="number"]').value = fmtNo(scanned.number);
        if (scanned.amount) box.querySelector('[name="amount"]').value = scanned.amount;
        box.querySelector('[name="note"]').value = `統編 ${scanned.seller}`;
        box.querySelector(".iv-from").textContent = `隨機碼 ${scanned.random}${scanned.buyer ? ` · 買方統編 ${scanned.buyer}` : ""}`;
      }
      box.querySelector(".iv-cancel").onclick = () => (overlay.hidden = true);
      box.onsubmit = async (e) => {
        e.preventDefault();
        const again = e.submitter?.value === "more";
        const f = new FormData(box);
        const err = box.querySelector(".iv-err");
        try {
          await req("/api/invoice/manual", {
            number: String(f.get("number")),
            date: String(f.get("date")),
            amount: f.get("amount") ? Number(f.get("amount")) : null,
            note: String(f.get("note") || ""),
            account: from?.account || null,
            msg: from?.msg || null,
          });
          overlay.hidden = true;
          toast("已加入");
          load();
          if (again) scanDialog();
        } catch (ex) {
          err.textContent = ex.message;
          err.hidden = false;
        }
      };
      overlay.replaceChildren(box);
      // 注意: onclick 回傳 false 會取消預設動作(「加入」送不出去), 所以要用大括號
      overlay.onclick = (e) => {
        if (e.target === overlay) overlay.hidden = true;
      };
      if (!scanned) box.querySelector('[name="number"]').focus();
    }

    /** 掃描加入: 相機畫面, 讀到發票左邊的 QR code 就打開確認的對話框 */
    function scanDialog() {
      overlay.hidden = false;
      const box = h("div", "iv-dialog iv-scanbox");
      box.innerHTML = `
        <h3>掃描發票</h3>
        <div class="iv-cam"><video playsinline muted></video><span class="iv-aim"></span></div>
        <div class="iv-scanmsg">對準發票左邊的 QR code</div>
        <div class="iv-dbtns">
          <label class="iv-btn iv-photo">拍照 / 選照片<input type="file" accept="image/*" capture="environment" hidden></label>
          <button type="button" class="iv-btn iv-cancel">取消</button>
        </div>`;
      overlay.replaceChildren(box);
      const video = box.querySelector("video");
      const msg = box.querySelector(".iv-scanmsg");
      const cv = document.createElement("canvas");
      let stream = null;
      let stopped = false;
      let decode = null;
      let busy = false;
      let lastRight = 0;
      const stop = () => {
        stopped = true;
        stream?.getTracks().forEach((t) => t.stop());
        stream = null;
      };
      const close = () => {
        stop();
        overlay.hidden = true;
      };
      box.querySelector(".iv-cancel").onclick = close;
      overlay.onclick = (e) => {
        if (e.target === overlay) close();
      };
      /** 讀到的文字: 是發票左邊的 QR code 就結束掃描; 回傳是否找到 */
      const found = (texts) => {
        for (const t of texts) {
          const inv = parseInvoiceQR(t);
          if (inv) {
            stop();
            navigator.vibrate?.(80);
            manualDialog(null, inv);
            return true;
          }
          if (/^\*\*/.test(t)) lastRight = Date.now();
        }
        if (Date.now() - lastRight < 1500) msg.textContent = "這是右邊的 QR code(只有品項), 請對準左邊那個";
        return false;
      };
      // 照片: 縮小再解(比較快); 解不出來換個大小再試(解碼器對縮放比例有點敏感)
      box.querySelector(".iv-photo input").onchange = async (e) => {
        const file = e.target.files[0];
        e.target.value = "";
        if (!file) return;
        msg.textContent = "讀取照片中…";
        try {
          decode ||= await qrDecoder();
          // 用 <img> 載入(各家瀏覽器都可以, 也會照 EXIF 轉正)
          const img = new Image();
          const url = URL.createObjectURL(file);
          img.src = url;
          try {
            await img.decode();
          } finally {
            URL.revokeObjectURL(url);
          }
          let hit = false;
          for (const max of [800, 1600, 1200, 2400]) {
            const k = Math.min(1, max / Math.max(img.width, img.height));
            cv.width = Math.round(img.width * k);
            cv.height = Math.round(img.height * k);
            cv.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0, cv.width, cv.height);
            if ((hit = found(await decode(cv)))) break;
          }
          if (!hit && !stopped) msg.textContent = "照片裡找不到發票的 QR code, 請拍近一點、清楚一點";
        } catch (ex) {
          msg.textContent = `讀取失敗: ${ex.message}`;
        }
      };
      (async () => {
        try {
          decode = await qrDecoder();
          if (!navigator.mediaDevices?.getUserMedia) throw new Error("這個瀏覽器不能用相機");
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: false,
          });
          if (stopped) return stop();
          video.srcObject = stream;
          await video.play();
        } catch (ex) {
          if (stopped) return;
          box.querySelector(".iv-cam").hidden = true;
          msg.textContent = ex.name === "NotAllowedError" ? "沒有相機權限, 可以改用「拍照 / 選照片」" : `相機不能用(${ex.message}), 可以改用「拍照 / 選照片」`;
          return;
        }
        // 每 0.2 秒解一次中間那塊; 每次換一個大小(解碼器對縮放比例有點敏感)
        const SIZES = [800, 1000, 1200];
        let frame = 0;
        const loop = async () => {
          if (stopped || closed) return stop();
          if (!busy && video.videoWidth) {
            busy = true;
            const s = Math.min(video.videoWidth, video.videoHeight) * 0.8;
            cv.width = cv.height = Math.min(SIZES[frame++ % SIZES.length], Math.round(s));
            cv.getContext("2d", { willReadFrequently: true }).drawImage(
              video,
              (video.videoWidth - s) / 2,
              (video.videoHeight - s) / 2,
              s,
              s,
              0,
              0,
              cv.width,
              cv.height,
            );
            try {
              found(await decode(cv));
            } catch {}
            busy = false;
          }
          setTimeout(loop, 200);
        };
        loop();
      })();
    }

    async function load() {
      try {
        data = await req("/api/invoice");
        if (!closed) {
          render();
          checkDone();
        }
      } catch (e) {
        listEl.replaceChildren(h("div", "iv-empty", `讀取失敗: ${e.message}`));
      }
    }

    // 掃描中(或等手動開始的掃描)常常更新, 平常每分鐘
    let timer = null;
    function tick(ms) {
      clearTimeout(timer);
      const wait = ms ?? (watching || data?.progress.running ? 1500 : 60000);
      timer = setTimeout(async () => {
        if (!document.hidden && overlay.hidden) await load();
        if (!closed) tick();
      }, wait);
    }
    load().then(() => tick());

    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }

  return { mount, parseInvoiceQR, code39Svg };
})();

if (typeof Apps !== "undefined") Apps.registerView("invoice", InvoiceApp);
