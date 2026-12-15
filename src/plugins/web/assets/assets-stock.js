// 證券帳戶: 持股、買賣、券商截圖匯入
// (從 assets.js 的 mount() 拆出來; ctx 是 mount 裡的常數與函式, S 是 mount 裡會變的狀態)
"use strict";

const AssetsStock = (ctx, S) => {
  const { SIDE_NAME, api, h, int, md, money, pct, shares, todayStr, upDown } = AssetsUtil;
  const { $, acc, field, inp, load, modal, toast } = ctx;
  const estFee = (info, n, p) =>
    Math.max(Math.floor(n * p * 0.001425 * (info.discount || 1)), n < 1000 || n % 1000 ? (info.min_fee_odd ?? 1) : (info.min_fee ?? 20));
  const estTax = (code, n, p) => Math.floor(n * p * (String(code).startsWith("00") ? 0.001 : 0.003));
  const lotsText = (n) => (!n ? "" : n % 1000 === 0 ? `= ${n / 1000} 張` : n > 1000 ? `= ${Math.floor(n / 1000)} 張 ${n % 1000} 股` : "零股");
  function quoteNote(sv) {
    if (S.data.quote_error && sv.missing && sv.missing.length) return "抓不到報價";
    if (sv.missing && sv.missing.length) return S.data.quotes_pending ? "報價讀取中…" : `${sv.missing.join("、")} 沒有報價`;
    if (!sv.quote_time) return "";
    const [d, t] = sv.quote_time.split(" ");
    return S.data.market_open && d === todayStr() ? `盤中 ${t}` : `收盤 ${md(d)}`;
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
    item(
      "已實現損益",
      money(int(sv.realized), "", { plus: true }),
      sv.rebates > 0 ? `含手續費退款 ${money(int(sv.rebates), "")}` : "扣掉手續費、稅",
      upDown(sv.realized),
    );
    item("現金股利", money(int(sv.dividends), ""), "全部合計");
    box.append(sum);
    const act = h("div", "at-sactions");
    const imp = h("button", "at-btn", "匯入明細");
    imp.type = "button";
    imp.onclick = () => openStockImport(a);
    const add = h("button", "at-btn ghost", "新增交易");
    add.type = "button";
    add.onclick = () => editTrade(null, S.stockCode ? { code: S.stockCode } : {});
    act.append(imp, add);
    box.append(act);

    // 持股
    box.append(h("h3", "at-sec", "持股"));
    const hl = h("div", "at-hlist");
    for (const x of sv.holdings) {
      const r = h("button", "at-h" + (S.stockCode === x.code ? " on" : ""));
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
        S.stockCode = S.stockCode === x.code ? "" : x.code;
        paintStock(a);
      };
      hl.append(r);
    }
    if (!sv.holdings.length)
      hl.append(h("div", "at-none", S.trades.length ? "目前沒有持股" : "還沒有記錄。可以匯入券商 App 的「庫存」截圖當起點, 或匯入「成交回報、對帳單」截圖。"));
    box.append(hl);

    // 交易紀錄
    const head = h("div", "at-sec-row");
    head.append(h("h3", "at-sec", "交易紀錄"));
    if (S.stockCode) {
      const chip = h("button", "at-chip", `${S.stockCode} ×`);
      chip.type = "button";
      chip.title = "看全部";
      chip.onclick = () => {
        S.stockCode = "";
        paintStock(a);
      };
      head.append(chip);
    }
    box.append(head);
    const list = h("div", "at-slist");
    const shown = S.trades.filter((t) => !S.stockCode || t.code === S.stockCode);
    if (S.sortAsc) shown.reverse();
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
      const b = h(
        "button",
        k === side ? "on" : "",
        { buy: "買進", sell: "賣出", cash_div: "股利", stock_div: "配股", rebate: "手續費退款", init: "初始持股" }[k],
      );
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
    const amount = inp("number", t && (t.side === "cash_div" || t.side === "rebate") ? t.amount : "", {
      step: "any",
      min: "0",
      inputMode: "decimal",
      placeholder: "實際入帳金額",
    });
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
    const rebHint = h(
      "div",
      "at-hint",
      "月退: 下單時照原價收手續費, 之後每月退回。記在這裡會算進已實現損益(銀行帳戶那筆入帳照樣從銀行明細匯入)。備註可以寫是哪個月的。",
    );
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
      fDate.firstChild.textContent =
        side === "cash_div" ? "發放日" : reb ? "入帳日" : side === "init" ? "開始記錄的日期" : side === "stock_div" ? "配股日" : "成交日";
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
          if (initChk && initChk.checked)
            for (const x of holds)
              list.push({ date: initDate.value, code: x.code, name: x.name, side: "init", shares: x.shares, price: x.avg, cost: x.cost || undefined });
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
          items.push({
            k,
            t: {
              date: t.date,
              code: t.code,
              name: t.name,
              side: t.side,
              shares: t.shares,
              price: t.price,
              fee: t.fee,
              tax: t.tax,
              amount: t.amount,
              cost: t.cost,
              note: t.note,
            },
            dup: t.dup,
            early: t.before_start,
            est: t.estimated,
          });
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
        const row = h("label", "at-simp-row" + (x.dup || x.early ? " dup" : ""));
        x.chk = h("input");
        x.chk.type = "checkbox";
        x.chk.checked = !x.dup && !x.early;
        const mid = h("div", "at-tmid");
        mid.append(h("span", "at-tdesc", `${md(t.date)} ${SIDE_NAME[t.side]} ${t.name || t.code}`.trim()));
        const tags = h("div", "at-ttags");
        if (t.code) tags.append(h("span", "at-tag", t.code));
        if (t.note) tags.append(h("span", "at-tnote", t.note));
        if (t.side === "buy" || t.side === "sell")
          tags.append(
            h("span", "at-tnote", `${shares(t.shares)} @ ${money(t.price, "")} · 手續費 ${money(t.fee, "")}${t.tax ? ` · 稅 ${money(t.tax, "")}` : ""}`),
          );
        if (t.side === "stock_div") tags.append(h("span", "at-tnote", `+${shares(t.shares)}`));
        if (x.est) tags.append(h("span", "at-tag wait", "手續費、稅是估的"));
        if (x.dup) tags.append(h("span", "at-tag", "已經有了"));
        else if (x.early) tags.append(h("span", "at-tag", "開始記錄前, 已算在初始持股"));
        mid.append(tags);
        const amt =
          t.amount != null
            ? t.side === "buy"
              ? -t.amount
              : t.amount
            : t.side === "buy"
              ? -(Math.round(t.shares * t.price) + t.fee)
              : t.side === "sell"
                ? Math.round(t.shares * t.price) - t.fee - t.tax
                : null;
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
        mid.append(h("small", "at-tnote", `截圖 ${shares(x.shares)} · 均價 ${money(x.avg, "")}${S.trades.length ? ` · 記錄 ${shares(x.have)}` : ""}`));
        row.append(mid);
        if (S.trades.length) row.append(h("b", ok ? "at-ok" : "neg", ok ? "✓ 相符" : "不符"));
        box.append(row);
      }
      body.append(box);
      if (!S.trades.length) {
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

  return { paintStock };
};
