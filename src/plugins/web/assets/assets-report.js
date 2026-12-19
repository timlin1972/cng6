// 收支統計: 總資產走勢(每月底或每年底一個點)、每月或每年收支、分類排行
// (從 assets.js 的 mount() 拆出來; ctx 是 mount 裡的常數與函式, S 是 mount 裡會變的狀態)
"use strict";

const AssetsReport = (ctx, S) => {
  const { api, fillMoney, h, md, money } = AssetsUtil;
  const { $, SCOPE_NAME, editTxn, mobile, paintDetail, paintSide, root, select, toast } = ctx;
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

  /**
   * 圖表、表格、分類用的期間: 每月就是伺服器給的; 每年把同一年的月份加起來
   * (key 是 "YYYY-MM" 或 "YYYY", 查某期間的交易時當 month 送出; first/last 是有算到的月份, 頭尾不滿一年時提示)
   */
  function periods() {
    const ms = S.rep.months;
    if (S.repScale !== "year") return ms;
    const by = new Map();
    for (const m of ms) {
      const y = m.month.slice(0, 4);
      let p = by.get(y);
      if (!p) by.set(y, (p = { month: y, income: 0, expense: 0, inc: {}, exp: {}, first: m.month, last: m.month }));
      p.income += m.income;
      p.expense += m.expense;
      for (const [k, v] of Object.entries(m.inc)) p.inc[k] = (p.inc[k] || 0) + v;
      for (const [k, v] of Object.entries(m.exp)) p.exp[k] = (p.exp[k] || 0) + v;
      p.last = m.month;
    }
    return [...by.values()];
  }
  /** 期間的名稱: 2026 年 3 月 / 2026 年(不滿一年時加上算到的月份) */
  function periodName(p) {
    const y = Number(p.month.slice(0, 4));
    if (p.month.length > 4) return `${y} 年 ${Number(p.month.slice(5, 7))} 月`;
    const a = Number(p.first.slice(5, 7));
    const b = Number(p.last.slice(5, 7));
    return a === 1 && b === 12 ? `${y} 年` : `${y} 年 (${a}–${b} 月)`;
  }

  function openReport() {
    S.view = "report";
    S.sel = mobile ? "" : S.sel;
    paintSide();
    paintDetail();
    loadReport().catch((e) => toast(e.message, false));
    if (mobile) root.scrollTop = 0;
  }

  let repTimer = 0;
  async function loadReport() {
    const ra = $(".at-racc");
    const q = new URLSearchParams({ scope: S.repScope, months: $(".at-rrange").value, account: ra.value });
    S.rep = await api("GET", `/api/assets/report?${q}`);
    if (S.closed) return;
    // 帳戶選單只列這個範圍的帳戶(選了單一帳戶時保留原本的選單)
    if (!ra.value) {
      ra.replaceChildren(new Option("全部帳戶", ""), ...S.rep.accounts.map((a) => new Option(a.name, a.id)));
      ra.value = "";
    }
    $(".at-trend-title").textContent = SCOPE_NAME[S.repScope];
    if (S.repMonth && !periods().some((m) => m.month === S.repMonth)) S.repMonth = "";
    $(".at-bars-title").textContent = S.repScale === "year" ? "每年收支" : "每月收支";
    S.repCat = "";
    paintTrend();
    paintBars();
    paintTable();
    paintCats();
    const notes = [];
    if (S.rep.missing.length) notes.push(`${S.rep.missing.join("、")} 沒有匯率, 沒算進去。`);
    if (S.rep.accounts.some((x) => S.data && S.data.accounts.some((a) => a.id === x.id && a.kind === "stock"))) {
      notes.push(S.rep.stock_pending ? "正在抓歷史股價, 股票暫時用成本算, 等一下會自動更新。" : "股票用每天的收盤價算市值。");
    }
    if (S.rep.stock_pending) {
      clearTimeout(repTimer);
      repTimer = setTimeout(() => !S.closed && S.view === "report" && loadReport().catch(() => {}), 5000);
    }
    notes.push("外幣用交易當天的匯率換成台幣(開始記錄匯率之前的日子用最早的匯率)。轉帳、換匯不算收支。");
    $(".at-note").textContent = notes.join(" ");
  }

  /** 走勢圖的點: 每個月(或每年)取最後一天(月底、年底; 還沒過完的就是今天) */
  function trendPoints() {
    const n = S.repScale === "year" ? 4 : 7;
    const by = new Map();
    for (const p of S.rep.trend) by.set(p.d.slice(0, n), p);
    return [...by.values()];
  }

  function paintTrend() {
    const box = $(".at-trend");
    box.replaceChildren();
    const all = S.rep.trend;
    if (!all.length) return;
    const yearly = S.repScale === "year";
    const pts = trendPoints();
    // 上面的總額、漲跌用真正的頭尾(起始日到今天)
    const last = all[all.length - 1];
    const first = all[0];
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
    // 點少: 左右留半格, 第一個和最後一個點不要貼邊
    const slot = (W - pad.l - pad.r) / pts.length;
    const x = (i) => pad.l + slot * (i + 0.5);
    const y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
    const svg = sv("svg", {
      viewBox: `0 0 ${W} ${H}`,
      width: W,
      height: H,
      class: "at-svg",
      role: "img",
      "aria-label": `${SCOPE_NAME[S.repScope]}走勢, 最新 ${money(last.v, "TWD")}`,
    });
    for (const v of tk) {
      sv("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid" }, svg);
      sv("text", { x: pad.l - 6, y: y(v) + 4, class: "ytick" }, svg).textContent = compact(v);
    }
    // X 軸: 每個點(太擠時跳著標)
    const every = Math.ceil(pts.length / Math.max(1, Math.floor((W - pad.l) / 42)));
    pts.forEach((p, i) => {
      if (i % every) return;
      const m = Number(p.d.slice(5, 7));
      sv("text", { x: x(i), y: H - 6, class: "xtick" }, svg).textContent = yearly ? p.d.slice(0, 4) : m === 1 || i === 0 ? `${p.d.slice(2, 4)}/${m}` : `${m}月`;
    });
    const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
    const base = y(Math.max(lo, Math.min(0, hi)));
    sv("path", { d: `${line}L${x(pts.length - 1).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`, class: "area" }, svg);
    sv("path", { d: line, class: "line" }, svg);
    // 每個月(年)一個點
    pts.forEach((p, i) => sv("circle", { cx: x(i), cy: y(p.v), r: pts.length > 40 ? 2 : 3, class: "dot" }, svg).setAttribute("aria-hidden", "true"));
    // 十字線
    const cross = sv("line", { y1: pad.t, y2: H - pad.b, class: "cross", visibility: "hidden" }, svg);
    const hot = sv("circle", { r: 4.5, class: "dot", visibility: "hidden" }, svg);
    const hit = sv("rect", { x: pad.l, y: 0, width: W - pad.l - pad.r, height: H, fill: "transparent" }, svg);
    const move = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / r.width) * W;
      const i = Math.max(0, Math.min(pts.length - 1, Math.floor((px - pad.l) / slot)));
      const p = pts[i];
      cross.setAttribute("x1", x(i));
      cross.setAttribute("x2", x(i));
      cross.setAttribute("visibility", "visible");
      hot.setAttribute("cx", x(i));
      hot.setAttribute("cy", y(p.v));
      hot.setAttribute("visibility", "visible");
      // 還沒過完的月(年)是今天的值
      const done = p !== last;
      const when = yearly ? `${p.d.slice(0, 4)} 年${done ? "底" : ` (到 ${md(p.d)})`}` : `${Number(p.d.slice(0, 4))} 年 ${Number(p.d.slice(5, 7))} 月${done ? "底" : ` (到 ${md(p.d)})`}`;
      const rows = [[`${SCOPE_NAME[S.repScope]} · ${when}`, money(p.v, "TWD")]];
      if (S.rep.accounts.length > 1) S.rep.accounts.forEach((a, k) => rows.push([a.name, money(p.acc[k], "TWD")]));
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
    const ms = periods();
    const yearly = S.repScale === "year";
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
    const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "at-svg", role: "img", "aria-label": yearly ? "每年收入與支出" : "每月收入與支出" });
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
      sv(
        "path",
        { d: `M${x0},${bot}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${bot}Z`, class: `bar kc-${k}` },
        parent,
      );
    };
    ms.forEach((m, i) => {
      const cx = pad.l + slot * i + slot / 2;
      const g = sv("g", { class: "mgrp" + (m.month === S.repMonth ? " on" : "") }, svg);
      sv("rect", { x: pad.l + slot * i + 1, y: pad.t, width: slot - 2, height: H - pad.t - pad.b, class: "mhit" }, g);
      // 收入在左、支出在右, 中間留 2px
      bar(g, cx - bw - 1, m.income, "in");
      bar(g, cx + 1, m.expense, "out");
      if (i % every === 0 || m.month === S.repMonth) {
        const mm = Number(m.month.slice(5, 7));
        sv("text", { x: cx, y: H - 6, class: "xtick" + (m.month === S.repMonth ? " on" : "") }, svg).textContent = yearly
          ? m.month
          : mm === 1 || i === 0
            ? `${m.month.slice(2, 4)}/${mm}`
            : `${mm}月`;
      }
      const show = (ev) =>
        showTip(ev.clientX, ev.clientY, [
          [`收入 · ${periodName(m)}`, money(m.income, "TWD"), "in"],
          ["支出", money(m.expense, "TWD"), "out"],
          ["結餘", money(m.income - m.expense, "TWD", { plus: true })],
        ]);
      g.addEventListener("pointermove", show);
      g.addEventListener("pointerleave", hideTip);
      g.addEventListener("click", (ev) => {
        S.repMonth = S.repMonth === m.month ? "" : m.month;
        S.repCat = "";
        paintBars();
        paintCats();
        show(ev);
      });
    });
    box.append(svg);
    box.append(h("div", "at-hint", yearly ? "點一年看那一年的分類; 再點一次看整段期間。" : "點一個月份看那個月的分類; 再點一次看整段期間。"));
  }

  function paintTable() {
    const t = $(".at-rtable");
    t.replaceChildren();
    const table = h("table");
    const head = h("tr");
    const yearly = S.repScale === "year";
    for (const c of [yearly ? "年" : "月份", "收入", "支出", "結餘"]) head.append(h("th", null, c));
    table.append(head);
    let ti = 0;
    let te = 0;
    for (const m of [...periods()].reverse()) {
      ti += m.income;
      te += m.expense;
      const r = h("tr");
      r.append(
        h("td", null, yearly ? periodName(m).replace(" 年", "") : m.month),
        h("td", null, money(m.income, "")),
        h("td", null, money(m.expense, "")),
        h("td", m.income - m.expense < 0 ? "neg" : "", money(m.income - m.expense, "", { plus: true })),
      );
      table.append(r);
    }
    const f = h("tr", "sum");
    f.append(
      h("td", null, "合計"),
      h("td", null, money(ti, "")),
      h("td", null, money(te, "")),
      h("td", ti - te < 0 ? "neg" : "", money(ti - te, "", { plus: true })),
    );
    table.append(f);
    t.append(table);
  }

  function paintCats() {
    const box = $(".at-cats");
    box.replaceChildren();
    $(".at-crows-list").replaceChildren();
    const all = periods();
    const ms = S.repMonth ? all.filter((m) => m.month === S.repMonth) : all;
    const sum = {};
    for (const m of ms) for (const [k, v] of Object.entries(S.repKind === "in" ? m.inc : m.exp)) sum[k] = (sum[k] || 0) + v;
    const list = Object.entries(sum)
      .filter(([, v]) => Math.abs(v) >= 0.005)
      .sort((a, b) => b[1] - a[1]);
    const total = list.reduce((s, [, v]) => s + v, 0);
    const when = S.repMonth && ms.length ? periodName(ms[0]) : "整段期間";
    $(".at-cat-title").textContent = `分類 · ${when}`;
    if (!list.length) {
      box.append(h("div", "at-none", S.repKind === "in" ? "這段期間沒有收入" : "這段期間沒有支出"));
      return;
    }
    box.append(h("div", "at-cat-total", `合計 ${money(total, "TWD")}`));
    const max = Math.max(...list.map(([, v]) => v), 1);
    for (const [name, v] of list) {
      const row = h("button", "at-crow2" + (name === S.repCat ? " on" : ""));
      row.type = "button";
      const label = h("div", "at-crow2-top");
      label.append(h("span", null, name), h("b", null, money(v, "TWD")), h("small", null, total ? `${Math.round((v / total) * 100)}%` : ""));
      const track = h("div", "at-track");
      const fill = h("i", `kc-${S.repKind}`);
      fill.style.width = `${Math.max(0.5, (Math.max(0, v) / max) * 100)}%`;
      track.append(fill);
      row.append(label, track);
      row.onclick = () => {
        S.repCat = S.repCat === name ? "" : name;
        paintCats();
        if (S.repCat) loadCatRows();
      };
      box.append(row);
    }
    if (S.repCat) loadCatRows();
  }

  async function loadCatRows() {
    const out = $(".at-crows-list");
    out.replaceChildren(h("div", "at-hint", "載入中…"));
    const q = new URLSearchParams({ scope: S.repScope, account: $(".at-racc").value, month: S.repMonth, from: S.rep.from, cat: S.repCat, kind: S.repKind });
    let list;
    try {
      list = await api("GET", `/api/assets/report/rows?${q}`);
    } catch (e) {
      out.replaceChildren(h("div", "at-err", e.message));
      return;
    }
    out.replaceChildren(h("div", "at-crows-head", `${S.repCat} · ${list.length} 筆(金額大的在前)`));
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
        const t = S.txns.find((x) => x.id === r.id);
        if (t) editTxn(t);
      };
      out.append(row);
    }
  }

  return { loadReport, openReport, paintBars, paintCats, paintTrend };
};
