// cng6 每日早報(PC 視窗與手機共用)
//
// - 台指近放最上面: 最新一盤(通常是夜盤)的價格、漲跌, 夜盤和日盤的開高低收、成交量, 和加權收盤的價差
// - 美股: 四大指數、重要個股、VIX / 美債殖利率 / 美元台幣; 台積電 ADR 換算台幣的溢價
// - 自選股前一天漲跌最多的、天氣、今天的行程、到期的待辦、近期扣款
// - 每天定時推播(設定 brief.time), 這裡可以馬上重新整理
"use strict";

const BriefApp = (() => {
  const fmt = (v, d = 2) => (v == null ? "–" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
  const px = (v) => (v == null ? "–" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
  const signed = (v, d = 2) => (v == null ? "" : `${v > 0 ? "+" : ""}${fmt(v, d)}`);
  const dir = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
  const md = (s) => (s ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : "");

  function mount(el, { device = "pc" } = {}) {
    let data = null;
    let closed = false;
    const root = h("div", "br-root");
    root.dataset.device = device;
    root.innerHTML = `
      <div class="br-top">
        <div class="br-head"><b class="br-title">早報</b><span class="br-sub"></span></div>
        <button class="br-btn br-set-btn" type="button" title="推播時間">⚙</button>
        <button class="br-btn primary br-refresh" type="button">重新整理</button>
      </div>
      <div class="br-settings" hidden></div>
      <div class="br-body"></div>
      <div class="br-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const body = $(".br-body");
    const toast = (t, ok = true) => flash($(".br-toast"), t, ok);

    async function req(method, url, b) {
      const r = await fetch(url, b !== undefined ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : { method });
      let d = null;
      try {
        d = await r.json();
      } catch {}
      if (!r.ok) throw new Error((d && d.error) || `${r.status} ${r.statusText}`);
      return d;
    }

    // ---- 推播時間(存在設定 brief.time、brief.weekdays_only) ----
    async function cli(line) {
      const r = await req("POST", "/api/cli", { session: "brief", op: "exec", line });
      const e = (r.output || []).find((o) => o.level === "error" || o.level === "warn");
      if (e) throw new Error(e.text.replace(/^settings:\s*/, ""));
    }
    $(".br-set-btn").onclick = async () => {
      const box = $(".br-settings");
      if (!box.hidden) return (box.hidden = true);
      let weekdays = false;
      try {
        const r = await req("POST", "/api/cli", { session: "brief", op: "settings", line: "" });
        weekdays = (r.settings || r.rows || []).some((x) => x.key === "brief.weekdays_only" && x.value === "true");
      } catch {}
      box.innerHTML = `
        <label>每天 <input type="time" class="br-time"> 推播早報</label>
        <label class="br-check"><input type="checkbox" class="br-wd"> 只在週一到週五</label>
        <button class="br-btn small br-off" type="button">不推播</button>
        <button class="br-btn small primary br-save" type="button">儲存</button>`;
      box.querySelector(".br-time").value = data?.time || "";
      box.querySelector(".br-wd").checked = weekdays;
      const save = async (time) => {
        try {
          await cli(`/settings set brief.time "${time}"`);
          await cli(`/settings set brief.weekdays_only ${box.querySelector(".br-wd").checked}`);
          toast(time ? `每天 ${time} 推播` : "不推播早報");
          box.hidden = true;
          load();
        } catch (e) {
          toast(e.message, false);
        }
      };
      box.querySelector(".br-save").onclick = () => save(box.querySelector(".br-time").value);
      box.querySelector(".br-off").onclick = () => save("");
      box.hidden = false;
    };

    $(".br-refresh").onclick = async () => {
      const b = $(".br-refresh");
      b.disabled = true;
      b.textContent = "整理中…";
      try {
        data = await req("POST", "/api/brief/refresh");
        render();
        toast("已經更新");
      } catch (e) {
        toast(e.message, false);
      } finally {
        b.disabled = false;
        b.textContent = "重新整理";
      }
    };

    function section(title, extra) {
      const s = h("section", "br-sec");
      const t = h("div", "br-sec-title");
      t.append(h("span", "", title));
      if (extra) t.append(h("small", "", extra));
      s.append(t);
      body.append(s);
      return s;
    }

    /** 一列: 名稱 | 數值 | 漲跌 | 幅度(都靠右, 一樣大) */
    function quoteRow(name, price, change, pct, opts = {}) {
      const r = h("div", "br-row");
      const n = h("span", "br-name", name);
      if (opts.sub) n.append(h("small", "", opts.sub));
      const d = dir(change);
      r.append(n, h("span", `br-num ${opts.plain ? "" : d}`, price), h("span", `br-num ${d}`, change), h("span", `br-num ${d}`, pct));
      return r;
    }

    function renderTxf(b) {
      const t = b.txf;
      const latest = t.night && t.day ? (t.night.date >= t.day.date ? t.night : t.day) : t.night || t.day;
      const s = section("台指近", latest?.contract ? `近月 ${latest.contract}` : "");
      if (!latest) {
        s.append(h("div", "br-empty", t.error || "沒有台指近的資料"));
        return;
      }
      // 最新的一盤: 大字
      const hero = h("div", `br-hero ${dir(latest.change)}`);
      const kind = latest.kind === "night" ? "夜盤" : "日盤";
      const when = latest.kind === "night" ? `${md(latest.date)} 15:00 – 隔天 05:00` : `${md(latest.date)} 08:45 – 13:45`;
      hero.append(h("div", "br-hero-label", `${kind} · ${when}`));
      const line = h("div", "br-hero-line");
      line.append(h("b", "br-hero-price", fmt(latest.price, 0)), h("span", "br-hero-chg", `${signed(latest.change, 0)}  (${signed(latest.pct)}%)`));
      hero.append(line);
      if (latest.kind === "night") hero.append(h("div", "br-hero-note", `和日盤結算價 ${fmt(latest.prev, 0)} 比`));
      s.append(hero);

      // 夜盤、日盤對照
      const grid = h("div", "br-grid");
      const sessions = [t.night, t.day].filter(Boolean);
      grid.style.setProperty("--cols", sessions.length);
      grid.append(h("span", "br-g-label", ""));
      for (const x of sessions) grid.append(h("span", "br-g-head", `${x.kind === "night" ? "夜盤" : "日盤"} ${md(x.date)}`));
      const rows = [
        ["收盤", (x) => fmt(x.price, 0), () => ""],
        ["漲跌", (x) => signed(x.change, 0), (x) => dir(x.change)],
        ["幅度", (x) => `${signed(x.pct)}%`, (x) => dir(x.change)],
        ["開盤", (x) => fmt(x.open, 0), () => ""],
        ["最高", (x) => fmt(x.high, 0), () => ""],
        ["最低", (x) => fmt(x.low, 0), () => ""],
        ["成交量", (x) => (x.volume == null ? "–" : `${fmt(x.volume, 0)} 口`), () => ""],
      ];
      for (const [label, v, c] of rows) {
        grid.append(h("span", "br-g-label", label));
        for (const x of sessions) grid.append(h("span", `br-g-num ${c(x)}`, v(x)));
      }
      s.append(grid);

      if (t.taiex) {
        const i = t.taiex;
        s.append(quoteRow("加權指數", fmt(i.price), signed(i.change), `${signed(i.pct)}%`, { sub: `${md(i.date)} 收盤` }));
      }
      if (t.basis != null) {
        const r = h("div", "br-note");
        r.append(`台指近 − 加權 = `, h("b", dir(t.basis), signed(t.basis, 0)), ` 點(${t.basis >= 0 ? "正價差" : "逆價差"})`);
        s.append(r);
      }
      if (t.error) s.append(h("div", "br-warn", t.error));
    }

    function renderUs(b) {
      if (!b.us.length && !b.us_error) return;
      const date = b.us.find((i) => i.group === "index")?.date;
      const s = section("美股", date ? `${md(date)} 收盤(美東)` : "");
      const groups = [
        ["index", "指數"],
        ["stock", "重要個股"],
        ["macro", "其他指標"],
      ];
      for (const [g, label] of groups) {
        const list = b.us.filter((i) => i.group === g);
        if (!list.length) continue;
        s.append(h("div", "br-sub-title", label));
        for (const i of list) {
          const yieldLike = i.name.includes("殖利率");
          const d = i.name.includes("台幣") ? 3 : 2;
          s.append(quoteRow(i.name, `${fmt(i.price, d)}${yieldLike ? "%" : ""}`, signed(i.change, d), `${signed(i.pct)}%`, { plain: g === "macro" }));
        }
        if (g === "stock" && b.adr) {
          const a = b.adr;
          const r = h("div", "br-note");
          r.append(`台積電 ADR 折合 NT$ ${fmt(a.twd, 0)} / 股, 台股收盤 ${fmt(a.tw, 0)}, 溢價 `, h("b", dir(a.premium), `${signed(a.premium)}%`));
          s.append(r);
        }
      }
      if (b.us_error) s.append(h("div", "br-warn", b.us_error));
    }

    function renderMovers(b) {
      if (!b.movers.length) return;
      const s = section("自選股", "前一個交易日漲跌最多的");
      for (const m of b.movers) s.append(quoteRow(m.name, px(m.price), signed(m.change), `${signed(m.pct)}%`, { sub: `${m.code}${m.held ? " · 持有" : ""}` }));
    }

    function renderDay(b) {
      const s = section("今天");
      if (b.weather) {
        const w = b.weather;
        const r = h("div", "br-line");
        if (typeof WeatherApp !== "undefined") r.append(WeatherApp.icon(w.code, true, "wx-icon br-ico"));
        r.append(`${w.city} ${w.desc} ${Math.round(w.min)}–${Math.round(w.max)}°`);
        if (w.prob >= 30) r.append(h("span", "br-dim", ` · 降雨 ${Math.round(w.prob)}%`));
        s.append(r);
        for (const a of w.alerts) s.append(h("div", "br-warn", `⚠ ${a}`));
      }
      const link = (text, app) => {
        const a = h("button", "br-link", text);
        a.type = "button";
        a.onclick = () => (window.DeskNav || window.MobileNav)?.openApp(app);
        return a;
      };
      s.append(h("div", "br-sub-title", "行程"));
      if (!b.events.length) s.append(h("div", "br-dim", "今天沒有行程"));
      for (const e of b.events) {
        const r = h("div", "br-line");
        r.append(h("span", "br-when", e.when), e.title);
        if (e.location) r.append(h("span", "br-dim", ` · ${e.location}`));
        s.append(r);
      }
      if (b.todos.length) {
        s.append(h("div", "br-sub-title", "待辦"));
        for (const t of b.todos) {
          const r = h("div", "br-line");
          r.append(h("span", `br-dot p${t.priority}`), t.title, h("span", t.overdue ? "br-overdue" : "br-dim", t.overdue ? ` · 過期 ${md(t.due)}` : " · 今天"));
          s.append(r);
        }
      }
      if (b.payments.length) {
        s.append(h("div", "br-sub-title", "扣款"));
        for (const p of b.payments) {
          const r = h("div", "br-line");
          r.append(h("span", "br-when", p.days === 0 ? "今天" : `${p.days} 天後`), `${p.name} ${p.cur} ${fmt(p.amount, p.amount % 1 ? 2 : 0)}`);
          s.append(r);
        }
      }
      const links = h("div", "br-links");
      links.append(link("行事曆", "calendar"), link("待辦", "todo"), link("自選股", "stocks"));
      s.append(links);
    }

    function render() {
      const b = data?.brief;
      const sub = $(".br-sub");
      const push = data?.time ? `每天 ${data.time} 推播` : "不推播";
      if (!b) {
        $(".br-title").textContent = "早報";
        sub.textContent = push;
        body.replaceChildren(h("div", "br-empty", "還沒有早報。按「重新整理」現在整理一份(要十幾秒)。"));
        return;
      }
      const d = new Date(`${b.date}T00:00`);
      $(".br-title").textContent = `早報 ${d.getMonth() + 1}/${d.getDate()}(${WEEK[d.getDay()]})`;
      const made = new Date(b.made * 1000);
      sub.textContent = `${String(made.getHours()).padStart(2, "0")}:${String(made.getMinutes()).padStart(2, "0")} 整理 · ${push}`;
      body.replaceChildren();
      renderTxf(b);
      renderUs(b);
      renderMovers(b);
      renderDay(b);
    }

    async function load() {
      try {
        data = await req("GET", "/api/brief");
        if (!closed) render();
      } catch (e) {
        body.replaceChildren(h("div", "br-empty", `讀取失敗: ${e.message}`));
      }
    }
    load();
    return () => {
      closed = true;
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("brief", BriefApp);
