// cng6 自選股與到價提醒(PC 視窗與手機共用)
//
// - 自己加的代號 + 證券帳戶持有中的(標「持有」); 台股習慣: 漲紅、跌綠
// - 點一檔展開: 備註、到價提醒(漲到 / 跌到某個價格、單日漲 / 跌幾 %, 一次或每天)、群組、排序、移除
// - 分頁: 全部、持有、自己建的群組(一檔可以在好幾個群組); 在群組分頁加入的股票也放進那個群組
// - 加入: 輸入代號或名稱(「台積電」), 下面列出建議; 大盤輸入「加權」「櫃買」
// - 拖拉左邊的把手改順序: 「全部」是自選股的順序, 群組分頁是那個群組自己的順序
// - 盤中每 20 秒更新, 收盤後每 5 分鐘
"use strict";

const StocksApp = (() => {
  const KIND = {
    above: ["漲到", "元"],
    below: ["跌到", "元"],
    up: ["單日漲", "%"],
    down: ["單日跌", "%"],
  };
  const price = (v) => (v == null ? "–" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));
  const signed = (v, d = 2) => (v == null ? "" : `${v > 0 ? "+" : ""}${Number(v).toFixed(d)}`);
  const label = (a) => `${KIND[a.kind][0]} ${price(a.value)}${a.kind === "up" || a.kind === "down" ? "%" : ""}`;

  function mount(el, { device = "pc" } = {}) {
    let data = null;
    let open = null; // 展開的代號
    let closed = false;
    let managing = false; // 管理群組的畫面
    const TAB_KEY = "cng6.stocks.tab";
    let tab = "all";
    try {
      tab = localStorage.getItem(TAB_KEY) || "all";
    } catch {}

    const root = h("div", "sk-root");
    root.dataset.device = device;
    root.innerHTML = `
      <div class="sk-top">
        <form class="sk-add">
          <div class="sk-input-wrap">
            <input class="sk-code" placeholder="代號或名稱, 例如 台積電" autocomplete="off" maxlength="20" role="combobox" aria-autocomplete="list">
            <div class="sk-suggest" role="listbox" hidden></div>
          </div>
          <button class="sk-btn primary" type="submit">加入</button>
        </form>
        <span class="sk-status"></span>
      </div>
      <div class="sk-tabs" role="tablist"></div>
      <div class="sk-list"></div>
      <div class="sk-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const list = $(".sk-list");

    async function req(method, url, body) {
      const r = await fetch(url, body !== undefined ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { method });
      let d = null;
      try {
        d = await r.json();
      } catch {}
      if (!r.ok) throw new Error((d && d.error) || `${r.status} ${r.statusText}`);
      return d;
    }
    const toast = (t, ok = true) => flash($(".sk-toast"), t, ok);
    const enc = encodeURIComponent;

    // ---- 輸入時的建議(代號或名稱) ----
    const input = $(".sk-code");
    const sug = $(".sk-suggest");
    let sugItems = [];
    let sugAt = -1;
    let sugTimer = 0;
    let sugSeq = 0;
    const MARKET = { tse: "上市", otc: "上櫃", idx: "指數", fut: "期貨" };
    function hideSuggest() {
      sug.hidden = true;
      sugItems = [];
      sugAt = -1;
    }
    function paintSuggest() {
      sug.replaceChildren(
        ...sugItems.map((n, i) => {
          const b = h("button", `sk-sug ${i === sugAt ? "on" : ""}`);
          b.type = "button";
          b.setAttribute("role", "option");
          b.append(h("b", "", n.market === "idx" ? "指數" : n.market === "fut" ? "期貨" : n.code), h("span", "", n.name), h("small", "", MARKET[n.market] || ""));
          // pointerdown: 在輸入框失去焦點之前選
          b.onpointerdown = (e) => {
            e.preventDefault();
            addCode(n.code);
          };
          return b;
        }),
      );
      sug.hidden = !sugItems.length;
    }
    input.addEventListener("input", () => {
      clearTimeout(sugTimer);
      const q = input.value.trim();
      if (!q) return hideSuggest();
      sugTimer = setTimeout(async () => {
        const my = ++sugSeq;
        try {
          const d = await req("GET", `/api/assets/stock-search?q=${enc(q)}`);
          if (my !== sugSeq || input.value.trim() !== q) return;
          sugItems = d.results || [];
          sugAt = sugItems.length ? 0 : -1;
          paintSuggest();
          if (!sugItems.length && d.loading) {
            sug.replaceChildren(h("div", "sk-sug-none", "股票清單下載中…"));
            sug.hidden = false;
          }
        } catch {}
      }, 180);
    });
    input.addEventListener("keydown", (e) => {
      if (sug.hidden || !sugItems.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        sugAt = (sugAt + (e.key === "ArrowDown" ? 1 : -1) + sugItems.length) % sugItems.length;
        paintSuggest();
      } else if (e.key === "Escape") {
        hideSuggest();
      }
    });
    input.addEventListener("blur", () => setTimeout(hideSuggest, 150));

    $(".sk-add").onsubmit = (e) => {
      e.preventDefault();
      // 有建議時 Enter 選目前那個; 否則照打的送出(伺服器會用名稱找)
      const pick = !sug.hidden && sugItems[sugAt];
      addCode(pick ? pick.code : input.value.trim());
    };
    async function addCode(code) {
      hideSuggest();
      if (!code) return;
      const btn = $(".sk-add button");
      btn.disabled = true;
      try {
        const group = groupOf(tab) ? tab : undefined;
        const w = await req("POST", "/api/assets/watch", { code, group });
        input.value = "";
        toast(`加入 ${w.code} ${w.name}${group ? ` 到「${groupOf(tab).name}」` : ""}`);
        open = w.code;
        await load();
      } catch (err) {
        toast(err.message, false);
      } finally {
        btn.disabled = false;
      }
    }

    function dir(v) {
      return v > 0 ? "up" : v < 0 ? "down" : "flat";
    }

    const groupOf = (id) => (data?.groups || []).find((g) => g.id === id);
    function visible(r) {
      if (tab === "held") return r.held;
      if (groupOf(tab)) return r.groups.includes(tab);
      return true;
    }
    function setTab(t) {
      tab = t;
      managing = false;
      try {
        localStorage.setItem(TAB_KEY, t);
      } catch {}
      // 桌面的自選股小工具跟著換
      window.dispatchEvent(new CustomEvent("cng6-stocks-tab", { detail: t }));
      render();
    }
    function paintTabs() {
      const bar = $(".sk-tabs");
      const tabs = [
        ["all", "全部", data.rows.length],
        ["held", "持有", data.rows.filter((r) => r.held).length],
        ...data.groups.map((g) => [g.id, g.name, data.rows.filter((r) => r.groups.includes(g.id)).length]),
      ];
      // 持有的分頁: 沒有持股就不顯示
      const shown = tabs.filter(([id, , n]) => id !== "held" || n > 0);
      if (!shown.some(([id]) => id === tab)) tab = "all";
      bar.replaceChildren(
        ...shown.map(([id, name, n]) => {
          const b = h("button", `sk-tab ${id === tab && !managing ? "on" : ""}`);
          b.type = "button";
          b.setAttribute("role", "tab");
          b.append(h("span", "", name), h("small", "", String(n)));
          b.onclick = () => setTab(id);
          return b;
        }),
      );
      const m = h("button", `sk-tab sk-manage ${managing ? "on" : ""}`, data.groups.length ? "⋯" : "＋ 群組");
      m.type = "button";
      m.title = "新增、改名、排序、刪除群組";
      m.onclick = () => {
        managing = !managing;
        render();
      };
      bar.append(m);
    }

    function manage() {
      const box = h("div", "sk-groups");
      box.append(h("div", "sk-label", "群組"));
      if (!data.groups.length) box.append(h("div", "sk-meta", "還沒有群組。可以照產業、策略分, 例如「半導體」「ETF」「觀察中」; 一檔股票可以放在好幾個群組。"));
      data.groups.forEach((g, i) => {
        const r = h("div", "sk-group-row");
        const name = document.createElement("input");
        name.value = g.name;
        name.maxLength = 20;
        name.onchange = () => req("PUT", `/api/assets/watch-groups/${g.id}`, { name: name.value }).then(load, (e) => (toast(e.message, false), (name.value = g.name)));
        const n = data.rows.filter((x) => x.groups.includes(g.id)).length;
        const mv = (to, text, dis) => {
          const b = h("button", "sk-btn small", text);
          b.type = "button";
          b.disabled = dis;
          b.onclick = () => req("PUT", `/api/assets/watch-groups/${g.id}`, { index: to }).then(load, (e) => toast(e.message, false));
          return b;
        };
        const del = h("button", "sk-btn small danger", "刪除");
        del.type = "button";
        del.onclick = async () => {
          if (!confirm(`刪除群組「${g.name}」?(裡面的 ${n} 檔股票會留在自選股)`)) return;
          try {
            await req("DELETE", `/api/assets/watch-groups/${g.id}`);
            if (tab === g.id) tab = "all";
            load();
          } catch (e) {
            toast(e.message, false);
          }
        };
        r.append(name, h("span", "sk-meta", `${n} 檔`), mv(i - 1, "↑", i === 0), mv(i + 1, "↓", i === data.groups.length - 1), del);
        box.append(r);
      });
      const f = h("form", "sk-group-row");
      const nn = document.createElement("input");
      nn.placeholder = "新群組名稱";
      nn.maxLength = 20;
      const add = h("button", "sk-btn primary small", "新增");
      add.type = "submit";
      f.append(nn, add);
      f.onsubmit = async (e) => {
        e.preventDefault();
        if (!nn.value.trim()) return;
        try {
          const g = await req("POST", "/api/assets/watch-groups", { name: nn.value });
          toast(`新增了「${g.name}」`);
          await load();
          $(".sk-groups form input")?.focus();
        } catch (err) {
          toast(err.message, false);
        }
      };
      box.append(f);
      const done = h("button", "sk-btn small", "完成");
      done.type = "button";
      done.onclick = () => {
        managing = false;
        render();
      };
      box.append(done);
      return box;
    }

    /** 群組分頁: 照群組自己的順序(沒排過的照自選股的順序接在後面) */
    function ordered(rows) {
      const g = groupOf(tab);
      if (!g || !g.order || !g.order.length) return rows;
      const pos = (r) => {
        const i = g.order.indexOf(r.code);
        return i < 0 ? 1e6 + rows.indexOf(r) : i;
      };
      return [...rows].sort((a, b) => pos(a) - pos(b));
    }

    // ---- 拖拉改順序(滑鼠、觸控都可以; 按住左邊的把手) ----
    let dragging = false;
    function startDrag(e, box) {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const items = [...list.querySelectorAll(".sk-item")].filter((x) => x.querySelector(".sk-grip:not(.none)"));
      const start = items.indexOf(box);
      if (start < 0) return;
      dragging = true;
      const rects = items.map((x) => x.getBoundingClientRect());
      const y0 = e.clientY;
      let target = start;
      box.classList.add("dragging");
      const grip = e.currentTarget;
      grip.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dy = ev.clientY - y0;
        box.style.transform = `translateY(${dy}px)`;
        const mid = rects[start].top + rects[start].height / 2 + dy;
        target = start;
        for (let i = 0; i < rects.length; i++) {
          const m = rects[i].top + rects[i].height / 2;
          if (i < start && mid < m) {
            target = i;
            break;
          }
          if (i > start && mid > m) target = i;
        }
        // 其他的讓出位置
        items.forEach((x, i) => {
          if (x === box) return;
          const h0 = rects[start].height;
          const shift = start < target && i > start && i <= target ? -h0 : start > target && i < start && i >= target ? h0 : 0;
          x.style.transform = shift ? `translateY(${shift}px)` : "";
        });
        // 拖到邊緣: 清單跟著捲
        const lr = list.getBoundingClientRect();
        if (ev.clientY < lr.top + 30) list.scrollTop -= 8;
        else if (ev.clientY > lr.bottom - 30) list.scrollTop += 8;
      };
      const up = async () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
        grip.removeEventListener("pointercancel", up);
        items.forEach((x) => (x.style.transform = ""));
        box.classList.remove("dragging");
        dragging = false;
        if (target === start) return;
        const codes = items.map((x) => x.dataset.code);
        const [c] = codes.splice(start, 1);
        codes.splice(target, 0, c);
        // 先在畫面上排好, 再存
        const g = groupOf(tab);
        if (g) g.order = codes;
        else data.rows.sort((a, b) => (codes.indexOf(a.code) + 1 || 1e6) - (codes.indexOf(b.code) + 1 || 1e6));
        render();
        try {
          if (g) await req("PUT", `/api/assets/watch-groups/${g.id}`, { order: codes });
          else await req("PUT", "/api/assets/watch-order", codes);
          window.dispatchEvent(new CustomEvent("cng6-stocks-tab", { detail: tab }));
        } catch (err) {
          toast(err.message, false);
        }
        load();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
      grip.addEventListener("pointercancel", up);
    }

    function row(r, i, watchedCount, sortable) {
      const box = h("div", `sk-item ${open === r.code ? "open" : ""}`);
      box.dataset.code = r.code;
      const head = h("button", "sk-row");
      head.type = "button";
      if (sortable) {
        const grip = h("span", "sk-grip", "⠿");
        grip.title = "拖拉改順序";
        grip.setAttribute("aria-hidden", "true");
        grip.addEventListener("pointerdown", (e) => startDrag(e, box));
        grip.addEventListener("click", (e) => e.stopPropagation());
        head.append(grip);
      } else if (tab !== "held") {
        head.append(h("span", "sk-grip none"));
      }
      const name = h("div", "sk-name");
      const t = h("div", "sk-title");
      const isIndex = r.code === "t00" || r.code === "o00";
      const isFuture = ["TXF", "MXF", "TMF"].includes(r.code);
      // 名稱一行, 代號在下面一行(小字)
      t.append(h("b", "", r.name || r.code));
      if (r.held) t.append(h("span", "sk-held", "持有"));
      name.append(t, h("div", "sk-code-tag", isIndex ? "指數" : isFuture ? `期貨 ${r.code}` : r.code));
      const active = r.alerts.filter((a) => a.active);
      if (active.length || r.note) {
        const sub = h("div", "sk-sub");
        for (const a of active) sub.append(h("span", "sk-alert-chip", `⏰ ${label(a)}${a.repeat ? " · 每天" : ""}`));
        if (r.note) sub.append(h("span", "sk-note", r.note));
        name.append(sub);
      }
      // 成交 / 漲跌 / 幅度: 三欄一樣大、都靠右(欄寬固定, 上下對齊)
      const p = h("div", `sk-price ${dir(r.change)}`);
      p.append(
        h("span", "sk-num", price(r.price)),
        h("span", "sk-num", r.change == null ? "" : signed(r.change)),
        h("span", "sk-num", r.pct == null ? "" : `${signed(r.pct)}%`),
      );
      head.append(name, p);
      head.onclick = () => {
        open = open === r.code ? null : r.code;
        render();
      };
      box.append(head);
      if (open === r.code) box.append(detail(r, i, watchedCount));
      return box;
    }

    function detail(r, i, watchedCount) {
      const d = h("div", "sk-detail");
      if (r.time) d.append(h("div", "sk-meta", `報價時間 ${r.time}${r.prev ? ` · 昨收 ${price(r.prev)}` : ""}`));

      // 到價提醒
      d.append(h("div", "sk-label", "到價提醒"));
      if (!r.alerts.length) d.append(h("div", "sk-meta", "還沒有提醒。響了會推播到這個瀏覽器(要在設定裡允許通知)"));
      for (const a of r.alerts) {
        const ar = h("div", `sk-alert ${a.active ? "" : "off"}`);
        const txt = h("span", "sk-alert-text", `${label(a)}${a.repeat ? " · 每天" : " · 一次"}`);
        ar.append(txt);
        if (a.fired) ar.append(h("span", "sk-meta", `${a.fired.slice(5).replace("-", "/")} 響過(${price(a.fired_price)})`));
        const sw = h("label", "sk-switch");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = a.active;
        box.onchange = async () => {
          try {
            await req("PUT", `/api/assets/watch/${enc(r.code)}/alerts/${a.id}`, { active: box.checked });
            load();
          } catch (e) {
            toast(e.message, false);
          }
        };
        sw.append(box, h("span", "track"));
        const del = h("button", "sk-x", "×");
        del.type = "button";
        del.title = "刪除這個提醒";
        del.onclick = async () => {
          try {
            await req("DELETE", `/api/assets/watch/${enc(r.code)}/alerts/${a.id}`);
            load();
          } catch (e) {
            toast(e.message, false);
          }
        };
        ar.append(sw, del);
        d.append(ar);
      }
      // 新增提醒
      const f = h("form", "sk-newalert");
      const kind = document.createElement("select");
      for (const [k, [l]] of Object.entries(KIND)) kind.append(new Option(l, k));
      const val = document.createElement("input");
      val.type = "number";
      val.step = "0.01";
      val.min = "0";
      val.inputMode = "decimal";
      const unit = h("span", "sk-unit", "元");
      const suggest = () => {
        const pct = kind.value === "up" || kind.value === "down";
        unit.textContent = pct ? "%" : "元";
        if (pct) val.value = "3";
        else if (r.price) val.value = String(Math.round(r.price * (kind.value === "above" ? 1.05 : 0.95) * 100) / 100);
      };
      kind.onchange = suggest;
      suggest();
      const rep = h("label", "sk-rep");
      const repBox = document.createElement("input");
      repBox.type = "checkbox";
      rep.append(repBox, h("span", "", "每天"));
      rep.title = "勾了: 每個交易日都可以響一次; 沒勾: 響一次就關掉";
      const add = h("button", "sk-btn primary small", "新增提醒");
      add.type = "submit";
      f.append(kind, val, unit, rep, add);
      f.onsubmit = async (e) => {
        e.preventDefault();
        try {
          await req("POST", `/api/assets/watch/${enc(r.code)}/alerts`, { kind: kind.value, value: Number(val.value), repeat: repBox.checked });
          toast("新增了提醒");
          load();
        } catch (err) {
          toast(err.message, false);
        }
      };
      d.append(f);

      // 群組: 點了加入 / 移出
      if (data.groups.length) {
        d.append(h("div", "sk-label", "群組"));
        const chips = h("div", "sk-chips");
        for (const g of data.groups) {
          const on = r.groups.includes(g.id);
          const c = h("button", `sk-chip ${on ? "on" : ""}`, g.name);
          c.type = "button";
          c.setAttribute("aria-pressed", String(on));
          c.onclick = async () => {
            const groups = on ? r.groups.filter((x) => x !== g.id) : [...r.groups, g.id];
            try {
              await req("PUT", `/api/assets/watch/${enc(r.code)}`, { groups });
              load();
            } catch (e) {
              toast(e.message, false);
            }
          };
          chips.append(c);
        }
        d.append(chips);
      }

      // 備註、排序、移除(只有自己加的)
      if (r.watched) {
        const note = document.createElement("input");
        note.className = "sk-note-input";
        note.placeholder = "備註(例如 想在 2,000 以下買)";
        note.value = r.note || "";
        note.maxLength = 200;
        note.onchange = () => req("PUT", `/api/assets/watch/${enc(r.code)}`, { note: note.value }).then(load, (e) => toast(e.message, false));
        d.append(note);
        const acts = h("div", "sk-acts");
        acts.append(h("span", "sk-grow"));
        const rm = h("button", "sk-btn small danger", "從自選股移除");
        rm.type = "button";
        rm.onclick = async () => {
          if (!confirm(`把 ${r.code} ${r.name} 從自選股移除?(提醒也會刪掉)`)) return;
          try {
            await req("DELETE", `/api/assets/watch/${enc(r.code)}`);
            open = null;
            load();
          } catch (e) {
            toast(e.message, false);
          }
        };
        acts.append(rm);
        d.append(acts);
      } else {
        d.append(h("div", "sk-meta", "證券帳戶持有中, 自動列出; 新增提醒時會一起加進自選股"));
      }
      return d;
    }

    function render() {
      if (!data) return;
      const st = $(".sk-status");
      const last = data.rows.map((r) => r.time).sort().pop() || "";
      // 證交所偶爾很慢: 有價格時只輕輕提示(顯示的是上次抓到的), 完全沒有價格才當錯誤
      const hasPrice = data.rows.some((r) => r.price != null);
      const when = `${data.market_open ? "盤中" : "已收盤"}${last ? ` · ${last.slice(5)}` : ""}`;
      st.textContent = data.error && !hasPrice ? `報價: ${data.error}` : data.error ? `${when} · 剛才更新失敗, 稍後再試` : `${when}${data.pending ? " · 更新中…" : ""}`;
      st.title = data.error || "";
      st.classList.toggle("bad", !!data.error && !hasPrice);
      // 打字中、展開的提醒表單有輸入時不要整個重畫
      if (dragging) return;
      const a = document.activeElement;
      if (a && root.contains(a) && a.matches(".sk-detail input, .sk-detail select, .sk-groups input")) return;
      paintTabs();
      $(".sk-code").placeholder = groupOf(tab) ? `加到「${groupOf(tab).name}」, 代號或名稱` : "代號或名稱, 例如 台積電";
      if (managing) {
        list.replaceChildren(manage());
        return;
      }
      if (!data.rows.length) {
        list.replaceChildren(h("div", "sk-empty", "還沒有自選股。在上面輸入代號加入(大盤輸入「加權」或「櫃買」; 證券帳戶持有的會自動列出)。"));
        return;
      }
      const rows = ordered(data.rows.filter(visible));
      if (!rows.length) {
        list.replaceChildren(h("div", "sk-empty", groupOf(tab) ? `「${groupOf(tab).name}」還沒有股票。在上面輸入代號加入, 或在股票展開後點群組。` : "沒有股票"));
        return;
      }
      const watchedCount = data.rows.filter((r) => r.watched).length;
      // 「持有」分頁不能排; 「全部」只有自己加的可以排(只有持有的接在最後)
      const cols = h("div", "sk-cols");
      if (tab !== "held") cols.append(h("span", "sk-grip none"));
      const nums = h("div", "sk-price");
      nums.append(h("span", "sk-num", "成交"), h("span", "sk-num", "漲跌"), h("span", "sk-num", "幅度"));
      cols.append(h("span", "sk-name", "名稱"), nums);
      list.replaceChildren(cols, ...rows.map((r, i) => row(r, i, watchedCount, tab !== "held" && r.watched && rows.length > 1)));
    }

    async function load() {
      try {
        const d = await req("GET", "/api/assets/watch");
        if (closed) return;
        data = d;
        render();
      } catch (e) {
        list.replaceChildren(h("div", "sk-empty", `讀取失敗: ${e.message}`));
      }
    }

    let timer = 0;
    function tick() {
      clearTimeout(timer);
      const ms = data?.pending ? 3000 : data?.market_open ? 20000 : 300000;
      timer = setTimeout(async () => {
        if (!document.hidden) await load();
        if (!closed) tick();
      }, ms);
    }
    load().then(tick);
    if (device !== "mobile") setTimeout(() => $(".sk-code")?.focus(), 50);
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("stocks", StocksApp);
