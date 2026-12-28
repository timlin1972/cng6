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
// - 「收支統計」: 總資產走勢(每月底或每年底一個點)、每月或每年的收入與支出、分類排行(點分類看是哪些交易)
"use strict";

const AssetsApp = (() => {
  const { h, fillMoney, CURS, KIND_NAME, money, upDown, int, pct, todayStr, md, owedText, api, bankIcon } = AssetsUtil;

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
            <div class="at-card-head">
              <h3 class="at-trend-title">總資產</h3><span class="at-hero"></span><span class="at-delta"></span>
              <div class="at-seg at-scale"><button type="button" data-s="month" class="on">月</button><button type="button" data-s="year">年</button></div>
            </div>
            <div class="at-chart at-trend"></div>
          </section>
          <section class="at-card">
            <div class="at-card-head">
              <h3 class="at-bars-title">每月收支</h3>
              <div class="at-seg at-scale"><button type="button" data-s="month" class="on">月</button><button type="button" data-s="year">年</button></div>
              <span class="at-legend"><span><i class="kc-in"></i>收入</span><span><i class="kc-out"></i>支出</span></span>
              <button class="at-link at-rtable-btn" type="button">表格</button>
            </div>
            <div class="at-chart at-bars"></div>
            <div class="at-rtable" hidden></div>
          </section>
          <section class="at-card">
            <div class="at-card-head">
              <h3 class="at-cat-title">分類</h3>
              <div class="at-seg at-kseg"><button type="button" data-k="out" class="on">支出</button><button type="button" data-k="in">收入</button></div>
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
    /** 走勢和收支圖表的單位: "month"(預設) 或 "year" */
    let repScale = "month";
    /** 統計範圍: ""(總資產)、"life"(生活資產: 證券以外)、"stock"(證券資產: 證券帳戶與對應的銀行帳戶) */
    let repScope = "";
    const SCOPE_NAME = { "": "總資產", life: "生活資產", stock: "證券資產" };
    let repCat = "";
    /** 拆出去的檔案(assets-*.js)讀寫上面這些狀態用 */
    function state() {
      return (state.s ??= {
        get data() {
          return data;
        },
        get txns() {
          return txns;
        },
        get trades() {
          return trades;
        },
        get closed() {
          return closed;
        },
        get sortAsc() {
          return sortAsc;
        },
        get repKind() {
          return repKind;
        },
        get repScale() {
          return repScale;
        },
        get repScope() {
          return repScope;
        },
        get sel() {
          return sel;
        },
        set sel(v) {
          sel = v;
        },
        get stockCode() {
          return stockCode;
        },
        set stockCode(v) {
          stockCode = v;
        },
        get view() {
          return view;
        },
        set view(v) {
          view = v;
        },
        get rep() {
          return rep;
        },
        set rep(v) {
          rep = v;
        },
        get repMonth() {
          return repMonth;
        },
        set repMonth(v) {
          repMonth = v;
        },
        get repCat() {
          return repCat;
        },
        set repCat(v) {
          repCat = v;
        },
      });
    }

    function toast(msg, ok = true) {
      flash($(".at-toast"), msg, ok, 2600);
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
      // 按鈕失敗的原因留在對話框裡(toast 一下就不見, 對話框又沒關, 看起來像按了沒反應)
      const errBox = h("div", "at-dialog-err");
      errBox.hidden = true;
      const close = () => bg.remove();
      for (const b of buttons) {
        const btn = h("button", `at-btn ${b.cls || ""}`, b.text);
        btn.type = "button";
        btn.onclick = async () => {
          if (!b.run) return close();
          btn.disabled = true;
          errBox.hidden = true;
          try {
            if ((await b.run()) !== false) close();
          } catch (e) {
            errBox.textContent = e.message;
            errBox.hidden = false;
            errBox.scrollIntoView({ block: "nearest" });
            toast(e.message, false);
          } finally {
            btn.disabled = false;
          }
        };
        foot.append(btn);
      }
      box.append(errBox, foot);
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

    // ---- 圖示裁切: 拖動移位, 兩指/滾輪/拉桿縮放, 框外變暗, 下面有實際大小的預覽(assets-crop.js) ----
    function assetsCrop() {
      return (assetsCrop.m ??= AssetsCrop({ inp, modal, toast }));
    }
    function cropIcon(...a) {
      return assetsCrop().cropIcon(...a);
    }
    function pickImage(...a) {
      return assetsCrop().pickImage(...a);
    }

    // ---- 帳戶設定 ----
    function editAccount(a, kind0) {
      const body = h("div", "at-form");
      let kind = a ? a.kind : kind0 || "bank";
      const seg = h("div", "at-seg at-kind");
      for (const [k, label] of [
        ["bank", "銀行帳戶"],
        ["card", "信用卡"],
        ["stock", "證券"],
      ]) {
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
      for (const x of data ? data.accounts : [])
        if (x.kind === "bank" && x.wallets.some((w) => w.cur === "TWD")) settle.append(new Option(x.bank ? `${x.name}(${x.bank})` : x.name, x.id));
      settle.value = [...settle.options].some((o) => o.value === si.settle) ? si.settle : "";
      const disc = inp("number", +(si.discount * 10).toFixed(2), { step: "any", min: "0.1", max: "10", placeholder: "10 = 不打折" });
      const minFee = inp("number", si.min_fee, { step: "any", min: "0" });
      const minOdd = inp("number", si.min_fee_odd, { step: "any", min: "0" });
      const stockBox = h("div", "at-form");
      const fees = h("div", "at-inline");
      fees.append(field("手續費折數", disc), field("整股最低", minFee), field("零股最低", minOdd));
      stockBox.append(
        field("對應的銀行帳戶", settle),
        h("div", "at-hint", "只用來在收支統計把它算進「證券資產」。證券帳戶只管股票, 買賣、股利不會記到這個銀行帳戶; 銀行帳戶的進出照樣匯入銀行的明細。"),
        fees,
        h(
          "div",
          "at-hint",
          "手續費 = 成交金額 × 0.1425% × 折數 / 10(例如 2.8 折填 2.8), 新增交易時用來預填; 截圖上有就用截圖的。月退(下單時收原價、之後每月退)的券商填 10, 每月的退款用「手續費退款」記。",
        ),
      );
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
      const cur = curSelect(
        t ? t.cur : a.wallets[0].cur,
        a.wallets.map((w) => w.cur),
      );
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
          const b = {
            date: date.value,
            cur: cur.value,
            amount: dir.value === "in" ? n : -n,
            desc: desc.value,
            category: cat.value,
            note: note.value,
            balance: t ? t.balance : null,
          };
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
        for (const x of data.accounts)
          for (const w of x.wallets) if (!(x.id === me.account && w.cur === me.cur)) sel.append(new Option(`另一邊: ${x.name} · ${w.cur}`, `${x.id}|${w.cur}`));
        sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "";
        const oc = sel.value.split("|")[1];
        amt.hidden = !oc || oc === me.cur;
        amt.placeholder = oc ? `${oc} 金額` : "";
        if (!amt.hidden && !touched && me.amount) {
          const rf = rateOf(me.cur);
          const rt = rateOf(oc);
          if (rf && rt) amt.value = String(Math.round(((Math.abs(me.amount) * rf) / rt) * 100) / 100);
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
          if (!inTouched && out.value) inn.value = String(Math.round(((Number(out.value) * rf) / rt) * 100) / 100);
          rateHint.textContent = `參考匯率 1 ${tc} ≈ ${Math.round((rt / rf) * 10000) / 10000} ${fc}; 轉入金額請以銀行實際的為準`;
        } else rateHint.textContent = "";
        if (!same && out.value && inn.value && Number(inn.value) > 0)
          rateHint.textContent += `(這筆是 1 ${tc} = ${Math.round((Number(out.value) / Number(inn.value)) * 10000) / 10000} ${fc})`;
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
        return {
          from: { account: fa, cur: fc },
          to: { account: ta, cur: tc },
          date: date.value,
          out_amount: o,
          in_amount: i,
          fee: Number(fee.value || 0),
          note: note.value,
        };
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
        for (const [k, label] of [
          ["out", "轉出"],
          ["in", "轉入"],
        ]) {
          const p = m[k];
          if (!p) continue;
          found[k] = { id: p.id, use: prev[k] && prev[k].id === p.id ? prev[k].use : true };
          const row = h("label", "at-match");
          const chk = inp("checkbox");
          chk.checked = found[k].use;
          chk.onchange = () => (found[k].use = chk.checked);
          const txt = h("span");
          txt.append(
            h("b", null, `${p.name} 已經有 ${md(p.date)} 的 ${money(p.amount, p.cur, { plus: true })}`),
            document.createTextNode(`, ${label}那邊直接用這筆(不另外新增)`),
          );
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
      body.append(
        h(
          "div",
          "at-hint",
          `${md(t.date)} ${t.desc} ${money(t.amount, t.cur, { plus: true })}。選另一邊(其他帳戶、日期前後 5 天內、一進一出; 同幣別金額要一樣):`,
        ),
      );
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
      body.append(
        h(
          "div",
          "at-hint",
          card
            ? "輸入信用卡 App 上的目前總欠款(已使用額度, 不是本期應繳), 用來檢查消費有沒有漏掉或讀錯。"
            : "輸入網銀上看到的目前餘額, 用來檢查交易有沒有漏掉或讀錯。",
        ),
      );
      const cur = curSelect(
        a.wallets[0].cur,
        a.wallets.map((w) => w.cur),
      );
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
            await api(
              "PUT",
              "/api/assets/categories",
              [...rows.children].map((r) => r.read()).filter((c) => c.name),
            );
            await load();
            toast("已儲存分類");
          },
        },
      ]);
    }

    // ---- 匯入明細: 截圖或對帳單 PDF 給 AI 讀, 確認後匯入(assets-import.js) ----
    function assetsImport() {
      return (assetsImport.m ??= AssetsImport({ acc, catKind, catSelect, host, inp, load, mobile, peerPicker, toast }));
    }
    function openImport(...a) {
      return assetsImport().openImport(...a);
    }

    // ---- 證券帳戶: 持股、買賣、券商截圖匯入(assets-stock.js) ----
    function assetsStock() {
      return (assetsStock.m ??= AssetsStock({ $, acc, field, inp, load, modal, toast }, state()));
    }
    function paintStock(...a) {
      return assetsStock().paintStock(...a);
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
      $(".at-fx").textContent =
        fx && fx.date
          ? `匯率 ${fx.date}${data.missing_rate ? " · 有幣別沒有匯率" : ""}`
          : data && data.accounts.some((a) => a.views.some((v) => v.cur !== "TWD"))
            ? "匯率更新中…"
            : "";
      const debt = $(".at-debt");
      debt.hidden = !(data && data.debt_twd > 0);
      if (data) debt.textContent = `負債 ${money(data.debt_twd, "TWD")}(已扣掉)`;
      const box = $(".at-accs");
      box.replaceChildren();
      const list = data ? data.accounts : [];
      const groupOf = (a) => (a.kind === "card" || a.kind === "stock" ? a.kind : "bank");
      const groups = new Set(list.map(groupOf));
      for (const [kind, title] of [
        ["bank", "銀行帳戶"],
        ["card", "信用卡"],
        ["stock", "證券"],
      ]) {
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
            right.append(
              h("small", null, cv.remaining > 0 ? `${md(cv.due_date)} 前繳 ${money(cv.remaining, "")}` : cv.statement_owed > 0 ? "上期已繳清" : "沒有待繳"),
            );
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
        const due =
          cv.remaining > 0
            ? cv.days_left < 0
              ? `已經逾期 ${-cv.days_left} 天`
              : cv.days_left === 0
                ? "今天到期"
                : `還有 ${cv.days_left} 天`
            : cv.statement_owed > 0
              ? "已繳清"
              : "沒有待繳";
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
          r.append(
            h("span", "at-tdate", md(c.date)),
            h("span", null, a.kind === "card" ? `對帳點 ${money(-c.balance, multi ? c.cur : "")}` : `對帳點 ${money(c.balance, multi ? c.cur : "")}`),
          );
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
        if (t.peer)
          tags.append(
            h(
              "span",
              "at-tag xfer",
              t.xfer === "in" ? `← ${t.peer.account === t.account ? t.peer.cur : t.peer.name}` : `→ ${t.peer.account === t.account ? t.peer.cur : t.peer.name}`,
            ),
          );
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
      if (!shown)
        box.append(h("div", "at-none", txns.length || cps.length ? "沒有符合的交易" : "還沒有交易。按「匯入明細」把網銀的交易明細截圖或對帳單 PDF 傳上來。"));
    }

    // ---- 收支統計: 總資產走勢、每月收支、分類排行(assets-report.js) ----
    function assetsReport() {
      return (assetsReport.m ??= AssetsReport({ $, SCOPE_NAME, editTxn, mobile, paintDetail, paintSide, root, select, toast }, state()));
    }
    function loadReport(...a) {
      return assetsReport().loadReport(...a);
    }
    function openReport(...a) {
      return assetsReport().openReport(...a);
    }
    function paintBars(...a) {
      return assetsReport().paintBars(...a);
    }
    function paintCats(...a) {
      return assetsReport().paintCats(...a);
    }
    function paintTrend(...a) {
      return assetsReport().paintTrend(...a);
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
    root.querySelectorAll(".at-kseg button").forEach(
      (b) =>
        (b.onclick = () => {
          repKind = b.dataset.k;
          repCat = "";
          root.querySelectorAll(".at-kseg button").forEach((x) => x.classList.toggle("on", x === b));
          paintCats();
        }),
    );
    // 月 / 年: 換成年時, 範圍是「近 N 個月」的改成全部(不然只有一兩年, 頭尾還不完整); 換回月時回到近 12 個月
    root.querySelectorAll(".at-scale button").forEach(
      (b) =>
        (b.onclick = () => {
          if (repScale === b.dataset.s) return;
          repScale = b.dataset.s;
          // 走勢和收支兩張圖的切換是同一個設定
          root.querySelectorAll(".at-scale button").forEach((x) => x.classList.toggle("on", x.dataset.s === repScale));
          repMonth = "";
          repCat = "";
          $(".at-rrange").value = repScale === "year" ? "0" : "12";
          loadReport().catch((e) => toast(e.message, false));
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

    // 別的 App(例如訂閱)要打開某一筆交易: 切到那個帳戶, 清掉篩選, 捲到那筆並閃一下
    async function openRequested(req) {
      if (!req || closed) return;
      window.AssetsOpenRequest = null;
      if (!data) return;
      if (!data.accounts.some((a) => a.id === req.account)) return toast("找不到這個帳戶(可能已經刪除)", false);
      for (const s of [".at-search", ".at-fcat", ".at-fcur"]) {
        const el = $(s);
        if (el) el.value = "";
      }
      await select(req.account);
      const row = req.txn && root.querySelector(`.at-t[data-id="${CSS.escape(req.txn)}"]`);
      if (!row) return req.txn && toast("找不到這筆交易(可能已經刪除)", false);
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.add("flash");
      setTimeout(() => row.classList.remove("flash"), 1500);
    }
    const onOpen = (e) => openRequested(e.detail);
    window.addEventListener("cng6-assets-open", onOpen);

    load()
      .then(() => openRequested(window.AssetsOpenRequest))
      .catch((e) => toast(e.message, false));
    return () => {
      closed = true;
      window.removeEventListener("cng6-assets-open", onOpen);
      if (layer) layer.remove();
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("assets", AssetsApp);
