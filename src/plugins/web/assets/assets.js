// cng6 資產(PC 視窗與手機共用): 銀行帳戶的餘額與交易
//
// - 新增帳戶: 名稱、銀行、幣別(可以多個, 外幣綜合帳戶), 每個幣別給起始日與當天結束時的餘額
// - 「匯入截圖」: 選手機網銀的截圖(可以多張), AI 讀出交易; 確認、修改後匯入。截圖不保留
//   可能重複的、起始日之前的預設不匯入; 下面即時顯示匯入後的餘額與對帳結果
// - 對帳: 截圖上每筆的餘額、頁首的目前餘額都拿來比對, 對不上會標紅色
// - 點一筆交易可以修改分類、金額…; 改過的分類會記住, 下次同樣的摘要自動套用
// - 「轉帳」: 自己的帳戶之間(或同一帳戶換匯), 兩邊一起記; 點轉帳的任一邊可以修改、刪除整筆
//   兩邊各自從截圖匯入的, 可以在交易裡按「配對成轉帳」
// - 外幣用每天的匯率換成台幣, 算總資產
"use strict";

const AssetsApp = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const CURS = ["TWD", "USD", "JPY", "EUR", "CNY", "HKD", "AUD", "GBP", "CAD", "SGD", "CHF", "NZD", "ZAR", "SEK", "THB", "KRW"];
  const KIND_NAME = { in: "收入", out: "支出", move: "不算收支" };

  function money(x, cur, opts = {}) {
    if (x == null || !isFinite(x)) return "—";
    const n = new Intl.NumberFormat("zh-TW", { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Math.abs(x));
    const sign = x < 0 ? "-" : opts.plus && x > 0 ? "+" : "";
    return cur ? `${sign}${cur === "TWD" ? "NT$" : cur + " "}${n}` : `${sign}${n}`;
  }
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const md = (d) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "");

  async function api(method, url, body, raw) {
    const opt = { method, cache: "no-store", headers: {} };
    if (raw) {
      opt.body = raw;
      opt.headers["content-type"] = raw.type || "image/png";
    } else if (body !== undefined) {
      opt.body = JSON.stringify(body);
      opt.headers["content-type"] = "application/json";
    }
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `錯誤 ${r.status}`);
    return j;
  }

  function mount(el, { device: kind = "pc" } = {}) {
    const mobile = kind === "mobile";
    const root = h("div", `at-root ${mobile ? "at-mobile" : "at-pc"}`);
    root.innerHTML = `
      <aside class="at-side">
        <div class="at-total">
          <span>總資產</span>
          <b class="at-total-num">—</b>
          <small class="at-fx"></small>
        </div>
        <div class="at-accs"></div>
        <button class="at-btn ghost at-add-acc" type="button">+ 新增帳戶</button>
        <button class="at-link at-cats-btn" type="button">分類設定</button>
      </aside>
      <main class="at-main">
        <div class="at-empty">還沒有帳戶。按「新增帳戶」開始, 給一個某天的餘額當起點, 之後把網銀的截圖匯入就好。</div>
        <div class="at-detail" hidden>
          <header class="at-head">
            <button class="at-back at-link" type="button">‹ 帳戶</button>
            <div class="at-head-text"><h2></h2><span class="at-sub"></span></div>
            <button class="at-link at-edit-acc" type="button">設定</button>
          </header>
          <div class="at-wallets"></div>
          <div class="at-actions">
            <button class="at-btn at-import" type="button">匯入截圖</button>
            <button class="at-btn ghost at-xfer" type="button">轉帳</button>
            <button class="at-btn ghost at-add-txn" type="button">新增一筆</button>
            <button class="at-btn ghost at-add-cp" type="button">輸入目前餘額</button>
          </div>
          <div class="at-filter">
            <input class="at-search" type="search" placeholder="搜尋摘要、備註">
            <select class="at-fcat"><option value="">全部分類</option></select>
            <select class="at-fcur" hidden></select>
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
    let closed = false;
    let toastTimer = null;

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

    // ---- 帳戶設定 ----
    function editAccount(a) {
      const body = h("div", "at-form");
      const name = inp("text", a ? a.name : "", { placeholder: "例如 薪轉戶、外幣帳戶", maxLength: 40 });
      const bank = inp("text", a ? a.bank : "", { placeholder: "例如 國泰世華", maxLength: 40 });
      const last4 = inp("text", a ? a.last4 : "", { placeholder: "選填", maxLength: 8 });
      const note = inp("text", a ? a.note : "", { placeholder: "選填", maxLength: 200 });
      body.append(field("名稱", name), field("銀行", bank), field("帳號末幾碼", last4), field("備註", note));
      body.append(h("div", "at-form-title", "幣別"), h("div", "at-hint", "每個幣別給一個起始日, 和那天「結束時」的餘額。起始日當天與之前的交易不會算進去。"));
      const rows = h("div", "at-wrows");
      const addRow = (w) => {
        const r = h("div", "at-wrow");
        const cur = curSelect(w.cur);
        const date = inp("date", w.start_date);
        const bal = inp("number", w.start_balance, { step: "any", placeholder: "起始餘額" });
        const del = h("button", "at-x", "×");
        del.type = "button";
        del.title = "拿掉這個幣別";
        del.onclick = () => r.remove();
        r.append(cur, date, bal, del);
        r.read = () => ({ cur: cur.value, start_date: date.value, start_balance: Number(bal.value || 0) });
        rows.append(r);
      };
      (a ? a.wallets : [{ cur: "TWD", start_date: todayStr(), start_balance: "" }]).forEach(addRow);
      const more = h("button", "at-link", "+ 加一個幣別");
      more.type = "button";
      more.onclick = () => addRow({ cur: "USD", start_date: todayStr(), start_balance: "" });
      body.append(rows, more);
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
          const wallets = [...rows.children].map((r) => r.read());
          const body = { name: name.value, bank: bank.value, last4: last4.value, note: note.value, wallets };
          const r = a ? await api("PUT", `/api/assets/accounts/${a.id}`, body) : await api("POST", "/api/assets/accounts", body);
          sel = r.id;
          await load();
          toast(a ? "已儲存" : "已新增帳戶");
        },
      });
      modal(a ? "帳戶設定" : "新增帳戶", body, buttons);
      if (!a) setTimeout(() => name.focus(), 50);
    }

    // ---- 交易 ----
    function editTxn(t) {
      const a = acc();
      if (!a) return;
      const body = h("div", "at-form");
      const date = inp("date", t ? t.date : todayStr());
      const dir = h("select");
      dir.append(new Option("支出", "out"), new Option("存入", "in"));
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
    async function openTransfer(link) {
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
      const fromDef = old ? `${old.from.account}|${old.from.cur}` : a ? `${a.id}|${a.wallets[0].cur}` : all[0];
      const from = walletOptions(h("select"), fromDef);
      const to = walletOptions(h("select"), old ? `${old.to.account}|${old.to.cur}` : all.find((x) => x !== fromDef));
      const date = inp("date", old ? old.date : todayStr());
      const out = inp("number", old ? old.out_amount : "", { step: "any", min: "0", placeholder: "轉出金額" });
      const inn = inp("number", old ? old.in_amount : "", { step: "any", min: "0", placeholder: "轉入金額" });
      const fee = inp("number", old && old.fee ? old.fee : "", { step: "any", min: "0", placeholder: "選填" });
      const note = inp("text", old ? old.note : "", { maxLength: 200, placeholder: "選填" });
      const rateHint = h("div", "at-hint");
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
      };
      from.onchange = sync;
      to.onchange = sync;
      out.oninput = sync;
      inn.oninput = () => {
        inTouched = true;
        sync();
      };
      body.append(field("從", from), field("到", to), field("日期", date), outField, inField, rateHint, feeField, field("備註", note));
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
        text: old ? "儲存" : "轉帳",
        run: async () => {
          const [fa, fc] = from.value.split("|");
          const [ta, tc] = to.value.split("|");
          const o = Number(out.value);
          if (!(o > 0)) throw new Error("請輸入轉出金額");
          const i = fc === tc ? o : Number(inn.value);
          if (!(i > 0)) throw new Error("請輸入轉入金額");
          const b = { from: { account: fa, cur: fc }, to: { account: ta, cur: tc }, date: date.value, out_amount: o, in_amount: i, fee: Number(fee.value || 0), note: note.value };
          if (old) await api("PUT", `/api/assets/transfers/${link}`, b);
          else await api("POST", "/api/assets/transfers", b);
          await load();
          toast(old ? "已儲存" : fc === tc ? "已記錄轉帳" : "已記錄換匯");
        },
      });
      modal(old ? "修改轉帳" : "轉帳", body, buttons);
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
        r.append(radio, h("span", null, `${p.name} · ${md(p.date)}`), h("b", p.amount < 0 ? "neg" : "pos", money(p.amount, p.cur, { plus: true })));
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
      body.append(h("div", "at-hint", "輸入網銀上看到的目前餘額, 用來檢查交易有沒有漏掉或讀錯。"));
      const cur = curSelect(a.wallets[0].cur, a.wallets.map((w) => w.cur));
      const date = inp("date", todayStr());
      const bal = inp("number", "", { step: "any", placeholder: "餘額" });
      body.append(field("幣別", cur), field("日期(那天結束時)", date), field("餘額", bal));
      modal("輸入目前餘額", body, [
        { text: "取消", cls: "ghost" },
        {
          text: "新增",
          run: async () => {
            if (bal.value === "") throw new Error("請輸入餘額");
            await api("POST", `/api/assets/accounts/${a.id}/checkpoints`, { cur: cur.value, date: date.value, balance: Number(bal.value) });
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

    // ---- 匯入截圖 ----
    function openImport() {
      const a = acc();
      if (!a) return;
      const ov = h("div", "at-imp");
      ov.innerHTML = `
        <header class="at-imp-head">
          <button class="at-link at-imp-close" type="button">取消</button>
          <b>匯入截圖 · <span class="at-imp-acc"></span></b>
          ${mobile ? `<button class="at-btn at-imp-go" type="button" disabled>匯入</button>` : ""}
        </header>
        <div class="at-imp-body">
          <div class="at-imp-shots">
            <label class="at-pick">
              <input type="file" accept="image/*" multiple hidden>
              <span>選擇截圖</span>
              <small>${mobile ? "可以一次選多張" : "可以多選, 也可以拖進來或 Ctrl+V 貼上"}</small>
            </label>
            <div class="at-thumbs"></div>
          </div>
          <div class="at-imp-review">
            <div class="at-imp-msg">選擇網銀交易明細的截圖, AI 會讀出每一筆交易。截圖只用來讀取, 不會保留。</div>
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
        for (const f of files) {
          if (!/^image\//.test(f.type)) continue;
          const s = { file: f, url: URL.createObjectURL(f), status: "等待中", result: null };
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
          s.result = await api("PUT", `/api/assets/scan?account=${encodeURIComponent(a.id)}`, undefined, s.file);
          s.status = s.result.already ? "這張匯入過了" : s.result.note || `${s.result.items.length} 筆`;
          s.warn = !!(s.result.already || s.result.note);
        } catch (e) {
          s.status = e.message;
          s.warn = true;
        }
        if (done) return;
        paintThumbs();
        merge();
      }
      function paintThumbs() {
        const box = q(".at-thumbs");
        box.replaceChildren();
        for (const s of shots) {
          const t = h("button", "at-thumb" + (s.warn ? " warn" : ""));
          t.type = "button";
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
        const reading = shots.some((s) => s.status === "讀取中…" || s.status === "等待中");
        q(".at-imp-msg").textContent = reading ? "AI 讀取中, 每張大約 5~20 秒…" : shots.length ? "檢查一下讀到的交易, 可以直接修改; 打勾的才會匯入。" : q(".at-imp-msg").textContent;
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
          r.append(chk, h("span", null, `截圖頁首的餘額 ${money(c.cp.balance, c.cp.cur)}, 當作這天結束時的餘額來對帳:`), d);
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
            line.append(h("b", null, `匯入後 ${money(w.balance, w.cur)}`));
            if (w.issue) {
              const i = w.issue;
              line.append(h("span", null, `對帳不符: ${md(i.date)} 截圖顯示 ${money(i.shown, "")}, 算出來是 ${money(i.expected, "")}(差 ${money(i.shown - i.expected, "", { plus: true })})。可能讀錯數字, 或中間漏了交易。`));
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

    // ---- 畫面 ----
    function paintSide() {
      $(".at-total-num").textContent = data ? money(data.total_twd, "TWD") : "—";
      const fx = data ? data.fx : null;
      $(".at-fx").textContent = fx && fx.date ? `匯率 ${fx.date}${data.missing_rate ? " · 有幣別沒有匯率" : ""}` : data && data.accounts.some((a) => a.views.some((v) => v.cur !== "TWD")) ? "匯率更新中…" : "";
      const box = $(".at-accs");
      box.replaceChildren();
      for (const a of data ? data.accounts : []) {
        const b = h("button", "at-acc" + (a.id === sel ? " on" : ""));
        b.type = "button";
        const top = h("div", "at-acc-top");
        top.append(h("b", null, a.name));
        if (a.views.some((v) => v.issue)) top.append(h("span", "at-badge", "對帳不符"));
        b.append(top);
        const sub = [a.bank, a.last4 ? `末 ${a.last4}` : ""].filter(Boolean).join(" · ");
        if (sub) b.append(h("small", null, sub));
        for (const v of a.views) b.append(h("div", "at-acc-bal", money(v.balance, v.cur)));
        if (a.views.length > 1 || (a.views[0] && a.views[0].cur !== "TWD")) b.append(h("small", "at-acc-twd", `≈ ${money(a.twd, "TWD")}`));
        b.onclick = () => select(a.id);
        box.append(b);
      }
    }

    function paintDetail() {
      const a = acc();
      $(".at-empty").hidden = !!a || (mobile && data && data.accounts.length > 0);
      if (data && !data.accounts.length) $(".at-empty").hidden = false;
      $(".at-detail").hidden = !a;
      root.classList.toggle("at-has-sel", !!a);
      if (!a) return;
      $(".at-head h2").textContent = a.name;
      $(".at-sub").textContent = [a.bank, a.last4 ? `末 ${a.last4}` : ""].filter(Boolean).join(" · ");
      const ws = $(".at-wallets");
      ws.replaceChildren();
      for (const v of a.views) {
        const c = h("div", "at-wallet" + (v.issue ? " bad" : ""));
        c.append(h("span", "at-wcur", v.cur), h("b", null, money(v.balance, v.cur)));
        if (v.cur !== "TWD" && v.twd != null) c.append(h("small", null, `≈ ${money(v.twd, "TWD")}`));
        const st = v.issue
          ? `對帳不符: ${md(v.issue.date)} ${v.issue.txn ? "那筆" : "的餘額"}顯示 ${money(v.issue.shown, "")}, 算出來 ${money(v.issue.expected, "")}`
          : v.checked
            ? `已對帳 ${v.checked} 次`
            : `起始 ${md(v.start_date)} ${money(v.start_balance, "")}`;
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
      items.sort((x, y) => (x.d < y.d ? 1 : x.d > y.d ? -1 : y.o - x.o));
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
          r.append(h("span", "at-tdate", md(c.date)), h("span", null, `對帳點 ${money(c.balance, multi ? c.cur : "")}`));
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
        if (t.bad) tags.append(h("span", "at-tag bad", `截圖餘額 ${money(t.balance, "")}`));
        if (t.note) tags.append(h("span", "at-tnote", t.note));
        mid.append(tags);
        const right = h("div", "at-tright");
        right.append(h("b", t.amount < 0 ? "neg" : "pos", money(t.amount, multi ? t.cur : "", { plus: true })));
        if (t.running != null) right.append(h("small", null, money(t.running, "")));
        r.append(h("span", "at-tdate", md(t.date)), mid, right);
        r.onclick = () => (t.link ? openTransfer(t.link) : editTxn(t));
        box.append(r);
      }
      if (!shown) box.append(h("div", "at-none", txns.length || cps.length ? "沒有符合的交易" : "還沒有交易。按「匯入截圖」把網銀的交易明細截圖傳上來。"));
    }

    async function loadTxns() {
      if (!sel) {
        txns = [];
        cps = [];
        return;
      }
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
      // 匯率還在抓: 等一下再更新一次
      if (!data.fx.date && data.accounts.some((a) => a.views.some((v) => v.cur !== "TWD"))) setTimeout(() => !closed && load().catch(() => {}), 4000);
    }

    async function select(id) {
      sel = id;
      try {
        await loadTxns();
      } catch (e) {
        toast(e.message, false);
      }
      paintSide();
      paintDetail();
      if (mobile) root.scrollTop = 0;
    }

    $(".at-add-acc").onclick = () => editAccount(null);
    $(".at-edit-acc").onclick = () => acc() && editAccount(acc());
    $(".at-cats-btn").onclick = editCategories;
    $(".at-import").onclick = openImport;
    $(".at-add-txn").onclick = () => editTxn(null);
    $(".at-xfer").onclick = () => openTransfer(null);
    $(".at-add-cp").onclick = addCheckpoint;
    $(".at-back").onclick = () => {
      sel = "";
      paintSide();
      paintDetail();
    };
    $(".at-search").oninput = paintList;
    $(".at-fcat").onchange = paintList;
    $(".at-fcur").onchange = paintList;

    load().catch((e) => toast(e.message, false));
    return () => {
      closed = true;
      if (layer) layer.remove();
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("assets", AssetsApp);
