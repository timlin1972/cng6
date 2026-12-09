// 匯入明細: 截圖或對帳單 PDF 給 AI 讀, 確認後匯入
// (從 assets.js 的 mount() 拆出來; ctx 是 mount 裡的常數與函式)
"use strict";

const AssetsImport = (ctx) => {
  const { api, h, md, money, owedText } = AssetsUtil;
  const { acc, catKind, catSelect, host, inp, load, mobile, peerPicker, toast } = ctx;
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
      const typing =
        document.activeElement && document.activeElement.closest && document.activeElement.closest(".at-pw")
          ? [...box.children].indexOf(document.activeElement.closest(".at-thumb"))
          : -1;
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
      q(".at-imp-msg").textContent = reading
        ? "AI 讀取中, 每張大約 5~20 秒, PDF 會久一點…"
        : shots.length
          ? "檢查一下讀到的交易, 可以直接修改; 打勾的才會匯入。"
          : q(".at-imp-msg").textContent;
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
          next.push(
            prev || {
              key,
              item: { ...it },
              shot: si,
              keep: !it.dup && !it.before_start,
              why: it.dup ? it.dup_note || "可能重複" : it.before_start ? "起始日前" : "",
            },
          );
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
        r.append(
          chk,
          h(
            "span",
            null,
            a.kind === "card"
              ? `截圖上的目前欠款 ${money(-c.cp.balance, c.cp.cur)}, 用來對帳(日期):`
              : `截圖頁首的餘額 ${money(c.cp.balance, c.cp.cur)}, 當作這天結束時的餘額來對帳:`,
          ),
          d,
        );
        cpBox.append(r);
      }
      const hasBal = rows.some((r) => r.item.balance != null) || cpRows.length;
      if (rows.length && !hasBal) cpBox.append(h("div", "at-hint", "截圖上沒有餘額, 沒辦法自動對帳。匯入後可以按「輸入目前餘額」檢查。"));
      schedulePreview();
    }

    function request() {
      const have = new Set(a.wallets.map((w) => w.cur));
      const ok = (c) => have.has(c) || (newCur[c] && newCur[c].add);
      const txns = rows
        .filter((r) => r.keep && ok(r.item.cur))
        .map((r) => ({
          date: r.item.date,
          cur: r.item.cur,
          amount: r.item.amount,
          desc: r.item.desc,
          category: r.item.category,
          balance: r.item.balance,
          peer: r.item.peer || null,
          peer_amount: r.item.peer_amount || null,
        }));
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
            line.append(
              h(
                "span",
                null,
                `對帳不符: ${md(i.date)} 截圖顯示${card ? "欠" : ""} ${money(sg * i.shown, "")}, 算出來是 ${money(sg * i.expected, "")}(差 ${money(sg * (i.shown - i.expected), "", { plus: true })})。可能讀錯數字, 或中間漏了交易。`,
              ),
            );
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

  return { openImport };
};
