// cng6 行事曆(PC 視窗與手機共用; 整個 cluster 共用一份)
//
// - 月曆: 每天顯示行程(電腦是標題, 手機是小圓點), 點一天在旁邊(手機在下面)列出那天的行程
// - 自己的行程: 整天或有時間、地點、備註、重複(和待辦一樣的規則)、提醒(到時推播)
// - 有到期日的待辦也顯示(橘色), 點了打開待辦
// - 訂閱: Google 日曆等的 .ics 網址(唯讀, 每 30 分鐘更新), 一鍵加入台灣國定假日(紅字)
// - 寫回 Google 日曆(在「訂閱」裡設定): 新增的行程直接寫到 Google 日曆, 不存在本機;
//   Google 日曆的行程也可以在這裡修改、刪除; 訂閱更新之前先標「同步中」
"use strict";

const CalendarApp = (() => {
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseYmd = (s) => {
    const [y, m, d] = s.slice(0, 10).split("-").map(Number);
    return new Date(y, m - 1, d);
  };
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const WD = ["日", "一", "二", "三", "四", "五", "六"];
  const SUB_COLORS = ["#30b158", "#8e44ad", "#14a3b8", "#c27c0e", "#5856d6", "#a2845e"];
  const REMINDS = [
    [-1, "不提醒"],
    [0, "準時"],
    [5, "5 分鐘前"],
    [10, "10 分鐘前"],
    [15, "15 分鐘前"],
    [30, "30 分鐘前"],
    [60, "1 小時前"],
    [120, "2 小時前"],
    [1440, "1 天前"],
  ];

  // 重複規則(和待辦一樣)
  const WEEK = ["一", "二", "三", "四", "五", "六", "日"];
  function repeatLabel(rule) {
    if (!rule) return "";
    const [kind, v = ""] = rule.split(":");
    if (kind === "daily") return "每天";
    if (kind === "weekdays") return "平日";
    if (kind === "weekly")
      return `每週${v
        .split(",")
        .map((d) => WEEK[+d - 1] || "")
        .join("")}`;
    if (kind === "monthly") return v === "31" ? "每月最後一天" : `每月 ${v} 號`;
    if (kind === "yearly") {
      const [m, d] = v.split("-").map(Number);
      return `每年 ${m}/${d}`;
    }
    return rule;
  }
  function repeatOptions(date) {
    const d = date ? parseYmd(date) : new Date();
    const dow = ((d.getDay() + 6) % 7) + 1;
    return ["", "daily", "weekdays", `weekly:${dow}`, `monthly:${d.getDate()}`, `yearly:${pad(d.getMonth() + 1)}-${pad(d.getDate())}`];
  }

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const root = h("div", `ev-root ${mobile ? "ev-mobile" : "ev-pc"}`);
    root.innerHTML = `
      <header class="ev-head">
        <div class="ev-navs">
          <button class="ev-ib ev-prev" aria-label="上個月">‹</button>
          <button class="ev-ib ev-next" aria-label="下個月">›</button>
          <button class="ev-btn ghost ev-today">今天</button>
        </div>
        <h2 class="ev-title"></h2>
        <div class="ev-acts">
          <button class="ev-btn ghost ev-subs">訂閱</button>
          <button class="ev-btn ev-add">＋ 新增</button>
        </div>
      </header>
      <div class="ev-body">
        <div class="ev-month">
          <div class="ev-wd">${WD.map((w, i) => `<span class="${i === 0 || i === 6 ? "we" : ""}">${w}</span>`).join("")}</div>
          <div class="ev-grid"></div>
        </div>
        <aside class="ev-day">
          <div class="ev-day-head"><b class="ev-day-title"></b><button class="ev-btn ghost small ev-day-add">＋ 新增</button></div>
          <div class="ev-day-list"></div>
        </aside>
      </div>
      <div class="ev-modal" hidden><div class="ev-dialog" role="dialog" aria-modal="true"></div></div>
      <div class="ev-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const grid = $(".ev-grid");
    const modal = $(".ev-modal");
    const dlg = $(".ev-dialog");

    const today = () => ymd(new Date());
    let month = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    let selected = today();
    let data = { items: [], todos: [], subs: [] };
    let byDay = new Map();
    let closed = false;
    let seq = 0;

    function toast(msg, ok = true) {
      flash($(".ev-toast"), msg, ok, 2600);
    }

    async function req(url, opts) {
      const r = await fetch(url, { cache: "no-store", ...opts });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    }
    const send = (method, url, body) => req(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

    // ---- 資料 ----
    const firstCell = () => addDays(month, -month.getDay());
    const subColor = (name) => {
      const i = data.subs.findIndex((s) => s.name === name);
      return SUB_COLORS[(i < 0 ? 0 : i) % SUB_COLORS.length];
    };
    function colorOf(e) {
      if (e.kind === "todo") return "var(--ev-todo)";
      if (e.holiday) return "var(--ev-holiday)";
      if (e.source === "local") return "var(--ev-accent)";
      return subColor(e.source);
    }

    async function load() {
      const my = ++seq;
      const from = firstCell();
      const to = addDays(from, 41);
      try {
        const d = await req(`/api/calendar?from=${ymd(from)}&to=${ymd(to)}`);
        if (closed || my !== seq) return;
        data = d;
        index(from, to);
        render();
      } catch (e) {
        if (my === seq) toast(`讀取失敗: ${e.message}`, false);
      }
    }

    /** 每天有哪些(跨天的行程每一天都放) */
    function index(from, to) {
      byDay = new Map();
      const add = (day, e) => {
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day).push(e);
      };
      for (const o of data.items) {
        const s = parseYmd(o.start);
        const e = o.end ? parseYmd(o.end) : s;
        for (let d = s < from ? from : s; d <= e && d <= to; d = addDays(d, 1)) add(ymd(d), { ...o, kind: "event", first: ymd(d) === o.start.slice(0, 10) });
      }
      for (const t of data.todos)
        add(t.due.slice(0, 10), { kind: "todo", id: t.id, title: t.title, start: t.due, all_day: t.due.length <= 10, source: "todo" });
    }

    // ---- 月曆 ----
    function render() {
      $(".ev-title").textContent = `${month.getFullYear()} 年 ${month.getMonth() + 1} 月`;
      grid.replaceChildren();
      const start = firstCell();
      const t = today();
      for (let i = 0; i < 42; i++) {
        const d = addDays(start, i);
        const key = ymd(d);
        const list = byDay.get(key) || [];
        const holiday = list.some((e) => e.holiday);
        const c = h("button", "ev-cell");
        c.classList.toggle("other", d.getMonth() !== month.getMonth());
        c.classList.toggle("today", key === t);
        c.classList.toggle("sel", key === selected);
        c.classList.toggle("we", d.getDay() === 0 || d.getDay() === 6);
        c.classList.toggle("holiday", holiday);
        c.append(h("span", "ev-num", String(d.getDate())));
        // 格子明確放在第幾列第幾欄: 行程長條也放進同一個 grid, 疊在格子上面
        c.style.gridRow = String(Math.floor(i / 7) + 1);
        c.style.gridColumn = String((i % 7) + 1);
        if (list.length) c.title = list.map((e) => e.title).join("\n");
        c.onclick = () => {
          selected = key;
          if (d.getMonth() !== month.getMonth()) {
            month = new Date(d.getFullYear(), d.getMonth(), 1);
            load();
          } else render();
        };
        c.ondblclick = () => !mobile && editEvent(null, key);
        grid.append(c);
      }
      for (let w = 0; w < 6; w++) grid.append(...weekBars(addDays(start, w * 7), w));
      renderDay();
    }

    /** 一週最多幾列行程(最後一列在放不下的那天改成「+N」) */
    const LANES = 3;
    /**
     * 一週的行程長條(像 Google 日曆): 跨天的行程是一條橫跨那幾天的長條, 每個行程佔一列;
     * 長的、全天的排在上面。長條只是畫面, 點下去是點到底下那一天的格子。
     */
    function weekBars(ws, w) {
      const segs = new Map();
      for (let c = 0; c < 7; c++) {
        for (const e of byDay.get(ymd(addDays(ws, c))) || []) {
          const k = `${e.kind}:${e.id}:${e.start}`;
          const s = segs.get(k);
          if (s) s.c1 = c;
          else segs.set(k, { e, c0: c, c1: c });
        }
      }
      const list = [...segs.values()].sort(
        (a, b) =>
          b.c1 - b.c0 - (a.c1 - a.c0) ||
          a.c0 - b.c0 ||
          Number(!!b.e.all_day) - Number(!!a.e.all_day) ||
          String(a.e.start).localeCompare(String(b.e.start)) ||
          a.e.title.localeCompare(b.e.title),
      );
      // 每個行程放進最上面一列空著的
      const used = [];
      for (const s of list) {
        let lane = 0;
        while ((used[lane] ||= Array(7).fill(false)).slice(s.c0, s.c1 + 1).some(Boolean)) lane++;
        for (let c = s.c0; c <= s.c1; c++) used[lane][c] = true;
        s.lane = lane;
      }
      // 有行程排到 LANES 列以後(畫不出來)的那天, 最後一列改成「+N」(N = 最後一列起的項數)
      const over = Array(7).fill(false);
      const hidden = Array(7).fill(0);
      for (const s of list) {
        for (let c = s.c0; c <= s.c1; c++) {
          if (s.lane >= LANES) over[c] = true;
          if (s.lane >= LANES - 1) hidden[c]++;
        }
      }
      const out = [];
      const bar = (s, c0, c1) => {
        const e = s.e;
        const b = h("span", `ev-bar ${e.all_day || c1 > c0 ? "allday" : ""} ${e.kind === "todo" ? "todo" : ""}`);
        b.classList.toggle("cont-l", ymd(addDays(ws, c0)) !== String(e.start).slice(0, 10));
        b.classList.toggle("cont-r", c1 === 6 && e.end && ymd(addDays(ws, 6)) < String(e.end).slice(0, 10));
        b.style.setProperty("--c", colorOf(e));
        b.style.setProperty("--lane", s.lane);
        b.style.gridRow = String(w + 1);
        b.style.gridColumn = `${c0 + 1} / span ${c1 - c0 + 1}`;
        const time = !mobile && !e.all_day && e.first !== false ? `${e.start.slice(11, 16)} ` : "";
        b.textContent = `${time}${e.title}`;
        out.push(b);
      };
      for (const s of list) {
        if (s.lane < LANES - 1) {
          bar(s, s.c0, s.c1);
          continue;
        }
        // 畫不出來的列: 算進那幾天的 +N
        if (s.lane >= LANES) continue;
        // 最後一列: 遇到放不下的日子就斷開, 那幾天改成 +N
        let c = s.c0;
        while (c <= s.c1) {
          if (over[c]) {
            c++;
            continue;
          }
          let c1 = c;
          while (c1 + 1 <= s.c1 && !over[c1 + 1]) c1++;
          bar(s, c, c1);
          c = c1 + 1;
        }
      }
      over.forEach((o, c) => {
        if (!o) return;
        const m = h("span", "ev-bar ev-more", mobile ? `+${hidden[c]}` : `還有 ${hidden[c]} 項`);
        m.style.setProperty("--lane", LANES - 1);
        m.style.gridRow = String(w + 1);
        m.style.gridColumn = String(c + 1);
        out.push(m);
      });
      return out;
    }

    function renderDay() {
      const d = parseYmd(selected);
      const list = byDay.get(selected) || [];
      const isToday = selected === today();
      $(".ev-day-title").textContent = `${d.getMonth() + 1} 月 ${d.getDate()} 日 星期${WD[d.getDay()]}${isToday ? " · 今天" : ""}`;
      const box = $(".ev-day-list");
      box.replaceChildren();
      if (!list.length) box.append(h("div", "ev-empty", "沒有行程"));
      for (const e of list) {
        const row = h("button", "ev-item");
        row.style.setProperty("--c", colorOf(e));
        const time = h("div", "ev-item-time");
        if (e.all_day) time.textContent = e.kind === "todo" ? "待辦" : "整天";
        else if (e.first === false) time.textContent = "(續)";
        else {
          time.append(h("b", null, e.start.slice(11, 16)));
          if (e.end && e.end.slice(0, 10) === e.start.slice(0, 10)) time.append(h("span", null, e.end.slice(11, 16)));
        }
        const txt = h("div", "ev-item-text");
        txt.append(h("div", "ev-item-title", e.title));
        const sub = [];
        if (e.kind === "todo") sub.push(e.all_day ? "待辦到期" : `待辦 ${e.start.slice(11, 16)} 到期`);
        if (e.location) sub.push(e.location);
        if (e.repeat) sub.push(`↻ ${repeatLabel(e.repeat)}`);
        if (e.remind != null) sub.push(`提醒: ${(REMINDS.find((r) => r[0] === e.remind) || [0, `${e.remind} 分鐘前`])[1]}`);
        if (e.kind === "event" && e.source !== "local") sub.push(e.pending ? `${e.source} · 同步中` : e.source);
        if (e.end && e.all_day && e.end !== e.start) sub.push(`到 ${parseYmd(e.end).getMonth() + 1}/${parseYmd(e.end).getDate()}`);
        if (sub.length) txt.append(h("div", "ev-item-sub", sub.join(" · ")));
        row.append(time, txt);
        row.onclick = () => {
          if (e.kind === "todo") return openApp("todo");
          if (e.source === "local" || e.google) return editEvent(data.items.find((x) => x.id === e.id && x.start === e.start) || e);
          showDetail(e);
        };
        box.append(row);
      }
    }

    function openApp(name) {
      if (window.DeskNav) DeskNav.openApp(name);
      else if (window.MobileNav) MobileNav.openApp(name);
      else if (typeof openAppByName === "function") openAppByName(name);
    }

    // ---- 對話框 ----
    function showModal(onClose) {
      modal.hidden = false;
      // 只在點到遮罩時關閉; 不能寫成 e.target === modal && …: onclick 回傳 false 會取消點擊(表單送不出去、勾選框勾不起來)
      modal.onclick = (e) => {
        if (e.target === modal) onClose();
      };
      dlg.onkeydown = (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      };
    }
    const closeModal = () => {
      modal.hidden = true;
      dlg.replaceChildren();
    };

    /** 訂閱的行程: 唯讀 */
    function showDetail(e) {
      dlg.replaceChildren();
      dlg.append(h("h3", null, e.title));
      const when = e.all_day
        ? `${e.start}${e.end && e.end !== e.start ? ` – ${e.end}` : ""} 整天`
        : `${e.start}${e.end ? ` – ${e.end.slice(0, 10) === e.start.slice(0, 10) ? e.end.slice(11) : e.end}` : ""}`;
      dlg.append(h("p", "ev-detail", when));
      if (e.location) dlg.append(h("p", "ev-detail", `地點: ${e.location}`));
      if (e.notes) dlg.append(h("p", "ev-detail notes", e.notes));
      dlg.append(
        h(
          "p",
          "ev-detail muted",
          e.pending
            ? `已寫到 Google 日曆, 等「${e.source}」的訂閱更新`
            : `來自訂閱「${e.source}」(唯讀; 要改請到原本的行事曆)`,
        ),
      );
      const btns = h("div", "ev-dlg-btns");
      const ok = h("button", "ev-btn", "關閉");
      ok.onclick = closeModal;
      btns.append(ok);
      dlg.append(btns);
      showModal(closeModal);
      ok.focus();
    }

    /** 新增或編輯自己的行程; ev 是 null 時新增在 day 那天 */
    function editEvent(ev, day = selected) {
      const isNew = !ev;
      // Google 日曆的行程: 改到 Google(提醒看不到 Google 上的設定, 預設不變)
      const inGoogle = !!(ev && ev.google);
      // 重複的行程: 編輯的是整個系列(用系列原本的開始/結束)
      const series = !!(ev && ev.origin);
      if (series) ev = { ...ev, start: ev.origin[0], end: ev.origin[1] };
      const now = new Date();
      const nextHour = `${pad(Math.min(23, now.getHours() + 1))}:00`;
      const startDate = ev ? ev.start.slice(0, 10) : day;
      const allDay0 = ev ? ev.all_day : false;
      const startTime = ev && !ev.all_day ? ev.start.slice(11, 16) : nextHour;
      const endDate = ev && ev.end ? ev.end.slice(0, 10) : startDate;
      const endTime = ev && ev.end && !ev.all_day ? ev.end.slice(11, 16) : `${pad(Math.min(23, +startTime.slice(0, 2) + 1))}:${startTime.slice(3)}`;

      dlg.replaceChildren();
      const f = h("form", "ev-form");
      f.innerHTML = `
        <h3>${isNew ? "新增行程" : "編輯行程"}</h3>
        <input class="ev-in ev-f-title" placeholder="標題" maxlength="300" required>
        <label class="ev-check"><input type="checkbox" class="ev-f-allday"> 整天</label>
        <div class="ev-row"><span>開始</span><input type="date" class="ev-in ev-f-sd" required><input type="time" class="ev-in ev-f-st"></div>
        <div class="ev-row"><span>結束</span><input type="date" class="ev-in ev-f-ed"><input type="time" class="ev-in ev-f-et"></div>
        <div class="ev-row"><span>重複</span><select class="ev-in ev-f-rep"></select></div>
        <div class="ev-row"><span>提醒</span><select class="ev-in ev-f-rem"></select></div>
        <input class="ev-in ev-f-loc" placeholder="地點(選填)" maxlength="300">
        <textarea class="ev-in ev-f-notes" rows="3" placeholder="備註(選填)"></textarea>
        <div class="ev-f-note"></div>
        <div class="ev-dlg-btns">
          <button type="button" class="ev-btn ghost danger ev-f-del">刪除</button>
          <span class="ev-flex"></span>
          <button type="button" class="ev-btn ghost ev-f-cancel">取消</button>
          <button type="submit" class="ev-btn">儲存</button>
        </div>`;
      dlg.append(f);
      const q = (s) => f.querySelector(s);
      q(".ev-f-title").value = ev ? ev.title : "";
      q(".ev-f-allday").checked = allDay0;
      q(".ev-f-sd").value = startDate;
      q(".ev-f-st").value = startTime;
      q(".ev-f-ed").value = ev && ev.end ? endDate : "";
      q(".ev-f-et").value = ev && ev.end ? endTime : isNew ? endTime : "";
      q(".ev-f-loc").value = ev ? ev.location || "" : "";
      q(".ev-f-notes").value = ev ? ev.notes || "" : "";
      q(".ev-f-del").hidden = isNew;
      const rem = q(".ev-f-rem");
      for (const [v, label] of REMINDS) {
        const o = h("option", null, label);
        o.value = v;
        rem.append(o);
      }
      rem.value = ev ? (ev.remind == null ? -1 : ev.remind) : 10;
      if (inGoogle) {
        const o = h("option", null, "不變(照 Google 的設定)");
        o.value = "keep";
        rem.prepend(o);
        rem.value = "keep";
      } else if (rem.value === "" && ev) {
        const o = h("option", null, `${ev.remind} 分鐘前`);
        o.value = ev.remind;
        rem.append(o);
        rem.value = ev.remind;
      }
      const rep = q(".ev-f-rep");
      const fillRepeat = (rule) => {
        const opts = repeatOptions(q(".ev-f-sd").value);
        if (rule && !opts.includes(rule)) opts.push(rule);
        rep.replaceChildren(
          ...opts.map((r) => {
            const o = h("option", null, r ? `↻ ${repeatLabel(r)}` : "不重複");
            o.value = r;
            return o;
          }),
        );
        rep.value = rule || "";
      };
      fillRepeat(ev ? ev.repeat : "");
      // Google 上的重複規則這裡表示不了(每兩週…): 只能留著
      if (inGoogle && ev.custom_repeat) {
        const o = h("option", null, "↻ Google 上的規則(不變)");
        o.value = "keep";
        rep.prepend(o);
        rep.value = "keep";
      }
      if (series) q(".ev-f-note").textContent = `這是重複的行程(從 ${startDate} 開始), 修改會套用到每一次`;
      // 寫回 Google 日曆: 新增的不存在本機
      const toGoogle = isNew && data.google && data.google.configured;
      if (inGoogle)
        q(".ev-f-note").textContent = `Google 日曆的行程: 儲存、刪除會改到 Google 日曆${series ? "(重複的改整個系列)" : ""}${ev.custom_repeat ? "。重複規則比較特別, 時間和重複請到 Google 日曆改" : ""}`;
      if (toGoogle) q(".ev-f-note").textContent = `會新增到 Google 日曆${data.google.calendar ? `「${data.google.calendar}」` : ""}`;
      const paintAllDay = () => {
        const a = q(".ev-f-allday").checked;
        q(".ev-f-st").hidden = a;
        q(".ev-f-et").hidden = a;
      };
      paintAllDay();
      q(".ev-f-allday").onchange = paintAllDay;
      // 換開始日期: 結束日期跟著移; 每週幾、每月幾號跟著變
      let prevSd = q(".ev-f-sd").value;
      q(".ev-f-sd").onchange = () => {
        const sd = q(".ev-f-sd").value;
        const ed = q(".ev-f-ed").value;
        if (ed && prevSd && sd) q(".ev-f-ed").value = ymd(addDays(parseYmd(ed), Math.round((parseYmd(sd) - parseYmd(prevSd)) / 86400000)));
        prevSd = sd;
        const k = rep.value.split(":")[0];
        const follow = ["weekly", "monthly", "yearly"].includes(k) && !rep.value.includes(",");
        fillRepeat(follow ? repeatOptions(sd).find((r) => r.startsWith(k)) : rep.value);
      };
      // 換開始時間: 結束時間跟著移(保持原本的長度; 還沒有結束時間就先設一個小時), 跨過半夜結束日期也跟著改
      const at = (d, t) => {
        const x = parseYmd(d);
        x.setHours(+t.slice(0, 2), +t.slice(3, 5));
        return x;
      };
      let prevSt = q(".ev-f-st").value;
      q(".ev-f-st").onchange = () => {
        const sd = q(".ev-f-sd").value;
        const st = q(".ev-f-st").value;
        const et = q(".ev-f-et").value;
        if (!sd || !st) return;
        let len = 60 * 60000;
        if (et && prevSt) {
          const old = at(q(".ev-f-ed").value || sd, et) - at(sd, prevSt);
          if (old > 0) len = old;
        }
        prevSt = st;
        const end = new Date(at(sd, st).getTime() + len);
        q(".ev-f-et").value = `${pad(end.getHours())}:${pad(end.getMinutes())}`;
        const ed = ymd(end);
        q(".ev-f-ed").value = ed !== sd || q(".ev-f-ed").value ? ed : "";
      };
      q(".ev-f-cancel").onclick = closeModal;
      q(".ev-f-del").onclick = async () => {
        if (!confirm(`${inGoogle ? "從 Google 日曆" : ""}刪除「${ev.title}」?${ev.repeat || ev.custom_repeat ? "\n這是重複的行程, 每一次都會刪除。" : ""}`)) return;
        try {
          await send("DELETE", `/api/calendar/${encodeURIComponent(ev.id)}`);
          closeModal();
          toast(inGoogle ? "已從 Google 日曆刪除" : "已刪除");
          load();
        } catch (e) {
          toast(e.message, false);
        }
      };
      f.onsubmit = async (e) => {
        e.preventDefault();
        const allDay = q(".ev-f-allday").checked;
        const sd = q(".ev-f-sd").value;
        const ed = q(".ev-f-ed").value;
        const st = q(".ev-f-st").value;
        const et = q(".ev-f-et").value;
        let start = allDay || !st ? sd : `${sd} ${st}`;
        let end = "";
        if (allDay || !st) end = ed && ed !== sd ? ed : "";
        else if (et) end = `${ed || sd} ${et}`;
        const body = {
          title: q(".ev-f-title").value.trim(),
          start,
          end,
          location: q(".ev-f-loc").value.trim(),
          notes: q(".ev-f-notes").value,
          remind: Number(rem.value),
          repeat: rep.value,
        };
        // 「不變」的不送
        if (rem.value === "keep") delete body.remind;
        if (rep.value === "keep") delete body.repeat;
        const submit = f.querySelector('button[type="submit"]');
        submit.disabled = true;
        if (toGoogle) submit.textContent = "寫到 Google…";
        try {
          if (isNew) await send("POST", "/api/calendar", body);
          else await send("PUT", `/api/calendar/${encodeURIComponent(ev.id)}`, body);
          closeModal();
          toast(toGoogle ? "已新增到 Google 日曆" : inGoogle ? "已改到 Google 日曆" : isNew ? "已新增" : "已儲存");
          // 新的或改了日期的: 跳到那一天(重複的留在原地)
          if (!series) {
            selected = sd;
            month = new Date(parseYmd(sd).getFullYear(), parseYmd(sd).getMonth(), 1);
          }
          load();
        } catch (err) {
          q(".ev-f-note").textContent = err.message;
          submit.disabled = false;
          submit.textContent = "儲存";
        }
      };
      showModal(closeModal);
      setTimeout(() => q(".ev-f-title").focus(), 30);
    }

    // ---- 訂閱 ----
    function showSubs() {
      dlg.replaceChildren();
      // 標題列: 立即更新(不必等 30 分鐘)
      const head = h("div", "ev-subs-head");
      const refresh = h("button", "ev-btn ghost small ev-s-refresh", "立即更新");
      refresh.type = "button";
      refresh.title = "馬上重新下載所有訂閱的行事曆(平常每 30 分鐘自動更新)";
      head.append(h("h3", null, "訂閱的行事曆"), refresh);
      dlg.append(head);
      const list = h("div", "ev-subs");
      refresh.onclick = async () => {
        refresh.disabled = true;
        refresh.textContent = "更新中…";
        try {
          const d = await send("POST", "/api/calendar/refresh");
          data.subs = d.subs;
          paint();
          await load();
          const bad = d.subs.filter((x) => x.error);
          if (bad.length) toast(`${bad.map((x) => x.name).join("、")} 更新失敗`, false);
          else toast("已更新(Google 那邊改的行程有時要過一陣子才會出現)");
        } catch (e) {
          toast(`更新失敗: ${e.message}`, false);
        } finally {
          refresh.disabled = false;
          refresh.textContent = "立即更新";
        }
      };
      const paint = () => {
        refresh.hidden = !data.subs.length;
        const tw = dlg.querySelector(".ev-s-tw");
        if (tw) tw.hidden = data.subs.some((x) => x.name === "台灣國定假日");
        list.replaceChildren();
        if (!data.subs.length) list.append(h("div", "ev-empty", "還沒有訂閱"));
        for (const s of data.subs) {
          const row = h("div", "ev-sub");
          const dot = h("i", "ev-sub-dot");
          dot.style.background = s.name === "台灣國定假日" ? "var(--ev-holiday)" : subColor(s.name);
          const txt = h("div", "ev-sub-text");
          txt.append(h("b", null, s.name));
          const info = s.error
            ? `錯誤: ${s.error}`
            : s.updated
              ? `${s.events} 個行程 · 更新於 ${new Date(s.updated * 1000).toLocaleString("zh-TW", { hour12: false })}`
              : "還沒下載";
          txt.append(h("span", s.error ? "err" : "", info));
          const del = h("button", "ev-btn ghost small danger", "移除");
          del.onclick = async () => {
            if (!confirm(`移除訂閱「${s.name}」?`)) return;
            try {
              await send("DELETE", `/api/calendar/subs/${encodeURIComponent(s.name)}`);
              data.subs = data.subs.filter((x) => x.name !== s.name);
              paint();
              load();
            } catch (e) {
              toast(e.message, false);
            }
          };
          row.append(dot, txt, del);
          list.append(row);
        }
      };
      paint();
      const f = h("form", "ev-form");
      f.innerHTML = `
        <input class="ev-in ev-s-url" placeholder="iCal(.ics)網址" required>
        <input class="ev-in ev-s-name" placeholder="名稱(選填, 沒填時用行事曆本身的名稱)" maxlength="40">
        <div class="ev-f-note ev-s-msg"></div>
        <div class="ev-f-note">Google 日曆: 電腦版的設定 → 點左邊要同步的行事曆 → 「整合日曆」裡的「iCal 格式的私人網址」複製貼上(「公開網址」要行事曆設成公開才能用)。只會讀取, 每 30 分鐘更新。</div>
        <div class="ev-dlg-btns">
          <button type="button" class="ev-btn ghost ev-s-tw">加入台灣國定假日</button>
          <span class="ev-flex"></span>
          <button type="button" class="ev-btn ghost ev-s-close">關閉</button>
          <button type="submit" class="ev-btn">訂閱</button>
        </div>`;
      const note = f.querySelector(".ev-s-msg");
      const submit = f.querySelector('button[type="submit"]');
      const add = async (name, url) => {
        note.textContent = "下載中…";
        note.classList.remove("err");
        submit.disabled = true;
        submit.textContent = "下載中…";
        try {
          const d = await send("POST", "/api/calendar/subs", { name, url });
          toast(`已訂閱「${d.name}」, ${d.events} 個行程`);
          f.reset();
          note.textContent = "";
          await load();
          paint();
        } catch (e) {
          note.textContent = e.message;
          note.classList.add("err");
          toast("沒有訂閱成功", false);
        } finally {
          submit.disabled = false;
          submit.textContent = "訂閱";
        }
      };
      f.onsubmit = (e) => {
        e.preventDefault();
        add(f.querySelector(".ev-s-name").value.trim(), f.querySelector(".ev-s-url").value.trim());
      };
      const tw = f.querySelector(".ev-s-tw");
      tw.hidden = data.subs.some((s) => s.name === "台灣國定假日");
      tw.onclick = () => add("台灣國定假日", data.holidays_url);
      f.querySelector(".ev-s-close").onclick = closeModal;
      dlg.append(list, f, googleSection());
      showModal(closeModal);
    }

    // ---- 寫回 Google 日曆 ----
    /** 訂閱視窗下面的一段: 狀態, 設定/停用 */
    function googleSection() {
      const box = h("div", "ev-google");
      const paint = () => {
        const g = data.google || { configured: false };
        box.replaceChildren(h("h3", null, "寫回 Google 日曆"));
        const txt = h(
          "div",
          "ev-f-note",
          g.configured
            ? `已開啟: 新增的行程會寫到 Google 日曆${g.calendar ? `「${g.calendar}」` : ""}(Apps Script ${g.url_hint || ""}), 不存在這台。之後從上面 Google 日曆的訂閱看到。`
            : "還沒開啟: 新增的行程存在這台(cluster 的機器共用)。開啟後會直接寫到你的 Google 日曆。",
        );
        const btns = h("div", "ev-dlg-btns");
        const setup = h("button", "ev-btn ghost", g.configured ? "重新設定" : "設定");
        setup.type = "button";
        setup.onclick = googleForm;
        btns.append(setup);
        if (g.configured) {
          const off = h("button", "ev-btn ghost danger", "停用");
          off.type = "button";
          off.onclick = async () => {
            if (!confirm("停用寫回 Google 日曆?\n之後新增的行程會存在這台; 已經寫到 Google 的不受影響。")) return;
            try {
              await send("DELETE", "/api/calendar/google");
              data.google = { configured: false };
              paint();
              toast("已停用寫回 Google 日曆");
            } catch (e) {
              toast(e.message, false);
            }
          };
          btns.append(off);
        }
        box.append(txt, btns);
      };
      paint();
      return box;
    }

    /** 設定步驟: 複製 Apps Script → 部署 → 貼網址與密語 */
    function googleForm() {
      dlg.replaceChildren();
      const f = h("form", "ev-form");
      f.innerHTML = `
        <h3>寫回 Google 日曆</h3>
        <ol class="ev-g-steps">
          <li>用電腦打開 <a href="https://script.google.com/home/projects/create" target="_blank" rel="noopener">script.google.com</a> 新增專案, 把程式碼整個貼上去 <button type="button" class="ev-btn ghost small ev-g-copy">複製程式碼</button></li>
          <li>把程式碼裡的 <code>SECRET</code> 改成你自己想的密語(至少 8 個字, 越長越好), 下面要填一樣的</li>
          <li>存檔 →「部署」→「新增部署作業」→ 類型「網頁應用程式」, 執行身分「我」、誰可以存取「所有人」→ 授權存取日曆(出現「尚未驗證」時按「進階」→「前往」)</li>
          <li>複製「網頁應用程式網址」貼到下面</li>
        </ol>
        <input class="ev-in ev-g-url" placeholder="https://script.google.com/macros/s/…/exec" required>
        <input class="ev-in ev-g-secret" type="password" placeholder="密語(和 Apps Script 的 SECRET 一樣)" autocomplete="off" required>
        <div class="ev-f-note">開啟後, 你 Google 日曆(預設那本)的行程也可以在這裡修改、刪除。新增、修改後要等 Google 日曆的訂閱更新才會換成 Google 那份(通常幾分鐘, 有時比較久), 在那之前標「同步中」。重複的「每月 29–31 號」在 Google 會跳過沒有那天的月份。</div>
        <div class="ev-f-note ev-g-msg"></div>
        <div class="ev-dlg-btns">
          <span class="ev-flex"></span>
          <button type="button" class="ev-btn ghost ev-g-back">返回</button>
          <button type="submit" class="ev-btn">測試並儲存</button>
        </div>`;
      const msg = f.querySelector(".ev-g-msg");
      const submit = f.querySelector('button[type="submit"]');
      f.querySelector(".ev-g-copy").onclick = async (e) => {
        try {
          const r = await fetch("/api/calendar/google/script", { cache: "no-store" });
          await navigator.clipboard.writeText(await r.text());
          e.target.textContent = "已複製";
        } catch {
          // 不是 HTTPS 或瀏覽器不讓複製: 直接打開讓人自己複製
          window.open("/api/calendar/google/script", "_blank");
        }
      };
      f.querySelector(".ev-g-back").onclick = showSubs;
      f.onsubmit = async (e) => {
        e.preventDefault();
        msg.classList.remove("err");
        msg.textContent = "連到 Google 測試中…";
        submit.disabled = true;
        try {
          const d = await send("POST", "/api/calendar/google", {
            url: f.querySelector(".ev-g-url").value.trim(),
            secret: f.querySelector(".ev-g-secret").value,
          });
          data.google = await req("/api/calendar/google");
          toast(`已開啟: 新增的行程會寫到 Google 日曆${d.calendar ? `「${d.calendar}」` : ""}`);
          showSubs();
        } catch (err) {
          msg.textContent = err.message;
          msg.classList.add("err");
        } finally {
          submit.disabled = false;
        }
      };
      dlg.append(f);
      showModal(closeModal);
      setTimeout(() => f.querySelector(".ev-g-url").focus(), 30);
    }

    // ---- 按鈕 ----
    const go = (n) => {
      month = new Date(month.getFullYear(), month.getMonth() + n, 1);
      const sel = parseYmd(selected);
      // 選的那天跟著到新的月份(同一個日期, 沒有就是最後一天)
      const last = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
      selected = ymd(new Date(month.getFullYear(), month.getMonth(), Math.min(sel.getDate(), last)));
      load();
    };
    $(".ev-prev").onclick = () => go(-1);
    $(".ev-next").onclick = () => go(1);
    $(".ev-today").onclick = () => {
      month = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
      selected = today();
      load();
    };
    $(".ev-add").onclick = () => editEvent(null, selected);
    $(".ev-day-add").onclick = () => editEvent(null, selected);
    $(".ev-subs").onclick = showSubs;
    // 手機: 月曆左右滑動換月份
    if (mobile) {
      let sx = null;
      let sy = 0;
      grid.addEventListener(
        "touchstart",
        (e) => {
          sx = e.touches[0].clientX;
          sy = e.touches[0].clientY;
        },
        { passive: true },
      );
      grid.addEventListener(
        "touchend",
        (e) => {
          if (sx == null) return;
          const dx = e.changedTouches[0].clientX - sx;
          const dy = e.changedTouches[0].clientY - sy;
          sx = null;
          if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
        },
        { passive: true },
      );
    }

    const timer = setInterval(() => !document.hidden && modal.hidden && load(), 60000);
    load();

    return () => {
      closed = true;
      clearInterval(timer);
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("calendar", CalendarApp);
