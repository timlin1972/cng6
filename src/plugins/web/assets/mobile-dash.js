// cng6 手機版: 總覽的「桌面面板」(在總覽再點一下底部的「總覽」切換)
//
// 深藍底的資訊面板, 適合放在桌上一直開著:
// - 左上: 大時鐘與日期, 下面一個世界時間的城市(兩列: 城市; 時間與日期; 點一下換下一個, 記住選哪個)
// - 右上: 這個月的月曆; 放假的日子(週末、國定假日, 補班的週六除外)換顏色, 有行程的日子有小點
// - cluster 一台設備的 CPU、記憶體與溫度(點一下換下一台, 記住選哪台); 下面是最近的時序圖, 點圖換 CPU / 記憶體 / 溫度、主要城市的天氣(右邊上下是明天、後天)
// - 音樂與收音機: 左邊是播放佇列(或電台我的最愛), 右邊是動態效果、播放鍵與音量(iPhone 不能調音量, 不顯示)
//   動態效果一次一種, 點一下換下一種(記住選哪個): 黑膠唱片(預設) / 歌詞卡拉 OK 填色
// - 左下角的按鈕: 點一下、點兩下、長按各做什麼可以在「設定 → 總覽面板的左下角」選(這台瀏覽器);
//   預設點一下回到一般畫面, 長按叫出手機條碼(底部分頁列藏起來了, 改在這裡長按), 點兩下不動作
// - 月曆可以點別天、左右滑換月份: 右上角出現「今天」回到今天, 下面的清單換成那天的待辦與行程
// - 今天: 今天要做(含過期)的待辦, 接著今天接下來的行程
// - 最下面: 新郵件數量(有的話)與 Claude Code 額度
"use strict";

const MobileDash = (() => {
  const NODE_KEY = "cng6.dash.node";
  const ZONE_KEY = "cng6.dash.zone";
  // 換過預設值(改成黑膠)時換一個 key, 之前存的選擇不算數
  const FX_KEY = "cng6.dash.fx2";
  const METRIC_KEY = "cng6.dash.metric";
  const METRICS = [
    ["cpu", "CPU"],
    ["mem", "記憶體"],
    ["temp", "溫度"],
  ];
  /** 時序圖保留多久(毫秒) */
  const SPAN_MS = 5 * 60000;
  const FX = [
    ["vinyl", "黑膠"],
    ["lyrics", "歌詞"],
  ];
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const WEEK = "日一二三四五六";
  // iPhone / iPad 不能用程式改音量(只有實體按鍵), 不顯示音量
  // (新版 iOS 改 volume 讀回來會是改過的值, 但聲音不會變, 所以要直接認裝置; iPad 會假裝是 Mac, 用觸控點數分辨)
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const volumeWorks = (() => {
    if (isIOS) return false;
    try {
      const a = new Audio();
      a.volume = 0.5;
      return a.volume === 0.5;
    } catch {
      return false;
    }
  })();
  const SVG = {
    prev: `<svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5.5v13L9.5 12z" fill="currentColor"/></svg>`,
    next: `<svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM4 5.5v13L14.5 12z" fill="currentColor"/></svg>`,
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    note: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
    radio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12" rx="2"/><path d="M7 8l10-5"/><circle cx="15.5" cy="14" r="2.5"/><path d="M6.5 12.5h4M6.5 15.5h4"/></svg>`,
    clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
    chip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>`,
    mail: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>`,
    grid: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>`,
    spark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8"/></svg>`,
  };

  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  /**
   * openApp(name): 打開某個 App 的畫面
   * onGesture(kind): 左下角被 點一下(tap) / 點兩下(double) / 長按(hold)
   * hasDouble(): 有沒有設定點兩下(沒有的話點一下不用等)
   * hint(): 左下角上方的提示文字
   */
  function create({ openApp, onGesture, hasDouble = () => false, hint = () => "" }) {
    const el = h("div", "dash");
    el.innerHTML = `
      <section class="dash-card dash-clock">
        <div class="dash-time"><span class="dash-hm"></span><span class="dash-s"></span></div>
        <div class="dash-date"></div>
        <div class="dash-week"></div>
        <button class="dash-zone" type="button" aria-label="換下一個城市" hidden></button>
      </section>
      <section class="dash-card dash-cal"></section>
      <button class="dash-card dash-node" type="button" aria-label="換下一台設備"></button>
      <button class="dash-card dash-wx" type="button" aria-label="天氣"></button>
      <section class="dash-card dash-music">
        <div class="dash-mlist"></div>
        <div class="dash-mside">
          <div class="dash-mhead"><span class="dash-mtitle"></span><button class="dash-msrc" type="button"></button></div>
          <div class="dash-now"></div>
          <button class="dash-fx" type="button" aria-label="換下一種效果">
            <div class="dash-lyrics"></div>
            <div class="dash-fx-vinyl"><div class="dash-disc"><span class="dash-disc-label"></span></div><div class="dash-fx-vinfo"></div></div>
            <span class="dash-fx-tag"></span>
          </button>
          <div class="dash-mbtns"></div>
          <label class="dash-vol"><span></span><input type="range" min="0" max="100" step="1" aria-label="音量"></label>
        </div>
      </section>
      <section class="dash-card dash-today"></section>
      <div class="dash-foot">
        <button class="dash-card dash-home" type="button" aria-label="總覽"></button>
        <div class="dash-foot-more"></div>
        <div class="dash-hint"></div>
      </div>`;
    const $ = (s) => el.querySelector(s);
    let running = false;
    const timers = [];
    let offMusic = null;

    // ------------------------------------------------------------ 時鐘
    function paintClock() {
      const d = new Date();
      $(".dash-hm").textContent = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      $(".dash-s").textContent = `:${pad(d.getSeconds())}`;
      $(".dash-date").textContent = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
      $(".dash-week").textContent = `星期${WEEK[d.getDay()]}`;
      paintZone(d);
      // 過了午夜: 月曆、今天的清單換一天
      const today = ymd(d);
      if (today !== shownDay) {
        shownDay = today;
        selDay = null;
        monthOff = 0;
        paintCal();
        loadToday();
      }
    }
    let shownDay = "";

    // 左下角: 點一下 / 點兩下(0.3 秒內) / 長按 0.5 秒, 各做什麼由外面決定
    {
      const home = $(".dash-home");
      home.innerHTML = `${SVG.grid}<span>總覽</span>`;
      let timer = 0;
      let start = null;
      let held = false;
      const cancel = () => {
        clearTimeout(timer);
        timer = 0;
      };
      home.addEventListener("pointerdown", (e) => {
        held = false;
        start = [e.clientX, e.clientY];
        cancel();
        timer = setTimeout(() => {
          held = true;
          navigator.vibrate?.(20);
          onHold && onHold();
        }, 500);
      });
      home.addEventListener("pointermove", (e) => start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) > 10 && cancel());
      home.addEventListener("pointerup", cancel);
      home.addEventListener("pointercancel", cancel);
      home.addEventListener("contextmenu", (e) => e.preventDefault());
      // 有設定點兩下時, 點一下要等 0.3 秒確定沒有第二下
      let tapTimer = 0;
      home.addEventListener("click", () => {
        if (held) {
          held = false;
          return;
        }
        if (!hasDouble()) return onGesture("tap");
        if (tapTimer) {
          clearTimeout(tapTimer);
          tapTimer = 0;
          return onGesture("double");
        }
        tapTimer = setTimeout(() => {
          tapTimer = 0;
          onGesture("tap");
        }, 300);
      });
      // 點兩下不要放大畫面
      home.style.touchAction = "manipulation";
    }

    // ------------------------------------------------------------ 世界時間(一個城市, 點一下換下一個)
    let zones = [];
    let zoneName = localStorage.getItem(ZONE_KEY) || "";
    async function loadZones() {
      try {
        const d = await getJSON("/api/worldclock");
        // 和這裡同一個時區的不必列
        const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
        zones = (d.zones || []).filter((z) => z.tz && z.tz !== here && z.tz !== d.local);
      } catch {
        /* 保留上次的 */
      }
      paintZone(new Date());
    }
    /** 某個時區現在的 年-月-日 與 時:分 */
    function zoneParts(tz, d) {
      const p = Object.fromEntries(
        new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
          .formatToParts(d)
          .map((x) => [x.type, x.value]),
      );
      return { day: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, mins: Number(p.hour) * 60 + Number(p.minute) };
    }
    function paintZone(d) {
      const box = $(".dash-zone");
      if (!zones.length) {
        box.hidden = true;
        return;
      }
      let z = zones.find((x) => x.name === zoneName) || zones[0];
      let p;
      try {
        p = zoneParts(z.tz, d);
      } catch {
        box.hidden = true;
        return;
      }
      // 兩列: 城市; 時間與那裡的日期
      const [, mm, dd] = p.day.split("-").map(Number);
      const wd = WEEK[new Date(`${p.day}T12:00`).getDay()];
      const key = `${z.name}|${p.hm}|${p.day}|${zones.length}`;
      box.hidden = false;
      if (box.dataset.key === key) return;
      box.dataset.key = key;
      const line = h("span", "dash-zone-line");
      line.append(h("span", "dash-zone-time", p.hm), h("span", "dash-zone-date", `${mm}/${dd} (${wd})`));
      box.replaceChildren(h("span", "dash-zone-name", z.name), line);
    }
    $(".dash-zone").addEventListener("click", () => {
      if (zones.length < 2) return;
      const i = zones.findIndex((x) => x.name === zoneName);
      zoneName = zones[(Math.max(0, i) + 1) % zones.length].name;
      try {
        localStorage.setItem(ZONE_KEY, zoneName);
      } catch {}
      paintZone(new Date());
    });

    // ------------------------------------------------------------ 月曆
    let eventDays = new Set();
    // 國定假日、補班日(週末要上班)
    let holidayDays = new Set();
    let workDays = new Set();
    // 點選的日期(YYYY-MM-DD); null 是今天
    let selDay = null;
    // 看的是哪個月: 和這個月差幾個月(左右滑換)
    let monthOff = 0;
    function pickDay(day) {
      selDay = day === ymd(new Date()) ? null : day;
      paintCal();
      paintToday();
    }
    function backToday() {
      const moved = monthOff !== 0;
      monthOff = 0;
      pickDay(ymd(new Date()));
      if (moved) loadToday();
    }
    /** 某個月(和這個月差 off 個月)月曆上 6 週的第一天 */
    function gridStart(off) {
      const now = new Date();
      const first = new Date(now.getFullYear(), now.getMonth() + off, 1);
      const start = new Date(first);
      start.setDate(1 - first.getDay());
      return start;
    }
    // 左右滑換月份: 往左是下個月, 往右是上個月
    {
      const cal = $(".dash-cal");
      let sx = 0;
      let sy = 0;
      let swiped = false;
      cal.addEventListener(
        "touchstart",
        (e) => {
          sx = e.touches[0].clientX;
          sy = e.touches[0].clientY;
          swiped = false;
        },
        { passive: true },
      );
      cal.addEventListener("touchend", (e) => {
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        swiped = true;
        setTimeout(() => (swiped = false), 400);
        shiftMonth(dx < 0 ? 1 : -1);
      });
      // 滑完手指放開時不要當成點日期
      cal.addEventListener(
        "click",
        (e) => {
          if (swiped) {
            e.stopPropagation();
            e.preventDefault();
            swiped = false;
          }
        },
        true,
      );
    }
    function shiftMonth(step) {
      monthOff += step;
      paintCal(step);
      loadToday();
    }
    function paintCal(slide = 0) {
      const box = $(".dash-cal");
      const now = new Date();
      const view = new Date(now.getFullYear(), now.getMonth() + monthOff, 1);
      const first = view;
      const start = new Date(first);
      start.setDate(1 - first.getDay());
      const grid = h("div", "dash-cal-grid");
      for (const w of WEEK) grid.append(h("span", "dash-cal-wd", w));
      // 固定 6 週, 高度不會跳
      for (let i = 0; i < 42; i++) {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        const day = ymd(d);
        const c = h("button", "dash-cal-d", String(d.getDate()));
        c.type = "button";
        if (d.getMonth() !== view.getMonth()) c.classList.add("out");
        const weekend = d.getDay() === 0 || d.getDay() === 6;
        if ((weekend && !workDays.has(day)) || holidayDays.has(day)) c.classList.add("off");
        if (day === ymd(now)) c.classList.add("today");
        if (day === selDay) c.classList.add("sel");
        if (eventDays.has(day)) c.classList.add("ev");
        c.addEventListener("click", () => pickDay(day));
        grid.append(c);
      }
      const title = h("div", "dash-cal-title");
      title.append(h("span", "", `${view.getFullYear()} 年 ${view.getMonth() + 1} 月`));
      if (selDay || monthOff) {
        const back = h("button", "dash-cal-today", "今天");
        back.type = "button";
        back.addEventListener("click", backToday);
        title.append(back);
      }
      box.replaceChildren(title, grid);
      if (slide) {
        grid.classList.add(slide > 0 ? "from-right" : "from-left");
      }
    }

    // ------------------------------------------------------------ 今天: 待辦 + 行程
    let todayData = { todos: [], events: [] };
    async function loadToday() {
      // 這個月(今天的清單要用)和正在看的那個月都要
      const a = gridStart(0);
      const b = gridStart(monthOff);
      const from = a < b ? a : b;
      const to = new Date(a > b ? a : b);
      to.setDate(to.getDate() + 41);
      const off = monthOff;
      try {
        const [cal, todo] = await Promise.all([getJSON(`/api/calendar?from=${ymd(from)}&to=${ymd(to)}`), getJSON("/api/todo")]);
        // 等資料的時候又滑到別的月: 用新的那次
        if (off !== monthOff) return;
        const days = new Set();
        const hol = new Set();
        const work = new Set();
        for (const it of cal.items || []) {
          // 多天的行程: 每一天都標
          const s = it.start.slice(0, 10);
          const e = (it.end || it.start).slice(0, 10);
          for (let d = new Date(`${s}T00:00`), n = 0; ymd(d) <= e && n < 60; d.setDate(d.getDate() + 1), n++) {
            days.add(ymd(d));
            if (it.holiday) hol.add(ymd(d));
            if (it.all_day && /補(行上)?班/.test(it.title)) work.add(ymd(d));
          }
        }
        eventDays = days;
        holidayDays = hol;
        workDays = work;
        todayData = { todos: todo.items || [], events: cal.items || [] };
        paintCal();
        paintToday();
      } catch {
        /* 下次再試 */
      }
    }

    function paintToday() {
      const box = $(".dash-today");
      const now = new Date();
      const today = ymd(now);
      // 月曆點了別天: 那天的待辦與所有行程(不算過期、不濾掉結束的)
      const day = selDay || today;
      const isToday = day === today;
      const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const rows = [];
      // 待辦: 今天到期或已經過期、還沒完成的(重要的在前); 別天: 那天到期的
      const todos = todayData.todos
        .filter((t) => !t.done && t.due && (isToday ? t.due.slice(0, 10) <= today : t.due.slice(0, 10) === day))
        // 過期的在前(比較急), 再依重要性
        .sort((a, b) => (b.due.slice(0, 10) < today) - (a.due.slice(0, 10) < today) || a.priority - b.priority || a.due.localeCompare(b.due));
      for (const t of todos) {
        const late = t.due.slice(0, 10) < today;
        const when = late ? "過期" : t.due.length > 10 ? t.due.slice(11, 16) : isToday ? "今天" : "當天";
        rows.push({ kind: "todo", when, title: t.title, late, hi: t.priority === 1 });
      }
      // 行程: 今天的, 已經結束的不列(整天的整天都列)
      const evs = todayData.events
        .filter((e) => {
          const s = e.start.slice(0, 10);
          const end = e.end || e.start;
          if (s > day || end.slice(0, 10) < day) return false;
          if (e.all_day || !isToday) return true;
          // 有結束時間: 結束前都列; 沒有: 開始後一小時內還列
          const endHm = end.slice(0, 10) > today ? "24:00" : end.length > 10 ? end.slice(11, 16) : e.start.slice(11, 16);
          return endHm > hm || (!e.end && e.start.slice(11, 16) >= addHm(hm, -60));
        })
        .sort((a, b) => b.all_day - a.all_day || a.start.localeCompare(b.start));
      for (const e of evs) {
        const startsToday = e.start.slice(0, 10) === day;
        const when = e.all_day ? "整天" : startsToday ? e.start.slice(11, 16) : "持續";
        rows.push({ kind: "event", when, title: e.title, sub: e.location, holiday: e.holiday, now: isToday && !e.all_day && e.start.slice(11, 16) <= hm && startsToday });
      }
      const head = h("div", "dash-today-head");
      const dd = new Date(`${day}T00:00`);
      const label = isToday ? "今天" : `${dd.getMonth() + 1}/${dd.getDate()} (${WEEK[dd.getDay()]})`;
      head.append(h("b", isToday ? "" : "other", label), h("span", "", rows.length ? `待辦 ${todos.length} · 行程 ${evs.length}` : ""));
      const table = h("div", "dash-today-rows");
      for (const r of rows) {
        const w = h("span", `dash-when ${r.kind} ${r.late ? "late" : ""} ${r.now ? "now" : ""}`, r.when);
        const t = h("span", `dash-what ${r.kind} ${r.hi ? "hi" : ""} ${r.holiday ? "holiday" : ""}`);
        t.append(h("span", "dash-tag", r.kind === "todo" ? "待辦" : "行程"), document.createTextNode(r.title));
        if (r.sub) t.append(h("small", "", ` · ${r.sub}`));
        table.append(w, t);
      }
      if (!rows.length) table.append(h("span", "dash-none", isToday ? "今天沒有待辦和行程 ☕" : "這天沒有待辦和行程"));
      // 每分鐘重畫時保留捲動位置(手動往下捲看更多時不會跳回最上面)
      const old = box.querySelector(".dash-today-rows");
      const keep = old && box.dataset.day === day ? old.scrollTop : 0;
      box.dataset.day = day;
      box.replaceChildren(head, table);
      table.scrollTop = keep;
      box.onclick = () => openApp(todos.length || !evs.length ? "todo" : "calendar");
    }
    function addHm(hm, mins) {
      const [hh, mm] = hm.split(":").map(Number);
      const t = Math.max(0, hh * 60 + mm + mins);
      return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
    }

    // ------------------------------------------------------------ cluster 設備
    let nodes = [];
    let nodeName = localStorage.getItem(NODE_KEY) || "";
    let metric = localStorage.getItem(METRIC_KEY);
    if (!METRICS.some(([k]) => k === metric)) metric = "cpu";
    // 每台設備的歷史: [{t, cpu, mem, temp}]; 第一次看到某台時先用它 /api/system 的最近 5 分鐘補上
    const hist = new Map();
    const seeded = new Set();
    function pushHist(name, s) {
      let a = hist.get(name);
      if (!a) hist.set(name, (a = []));
      if (a.length && s.t - a[a.length - 1].t < 1000) return;
      a.push(s);
      while (a.length && a[0].t < s.t - SPAN_MS) a.shift();
    }
    async function seedHist(n) {
      if (seeded.has(n.name)) return;
      seeded.add(n.name);
      try {
        const d = await getJSON(n.me ? "/api/system" : `/api/cluster/node/${encodeURIComponent(n.name)}/api/system`);
        const old = (d.history || []).filter((_, i, a) => (a.length - 1 - i) % 5 === 0);
        const pts = old.map((x) => ({
          t: x.t,
          cpu: x.cpu,
          mem: x.mem_total ? (x.mem_used / x.mem_total) * 100 : null,
          temp: (x.temps || []).reduce((m, t) => (isFinite(t.c) && (m == null || t.c > m) ? t.c : m), null),
        }));
        const a = hist.get(n.name) || [];
        // 補在已經有的資料前面
        const first = a.length ? a[0].t : Infinity;
        hist.set(n.name, [...pts.filter((p) => p.t < first - 1000), ...a]);
      } catch {
        /* 舊版或連不上: 從現在開始累積 */
      }
      paintNode();
    }
    async function loadNodes() {
      try {
        const d = await getJSON("/api/cluster");
        // 這台在前, 其他依名稱; 離線或沒有資料的放後面
        nodes = (d.nodes || [])
          .filter((n) => n.info)
          .sort((a, b) => b.online - a.online || b.me - a.me || a.name.localeCompare(b.name));
        const now = Date.now();
        for (const n of nodes) {
          if (!n.online || n.stale) continue;
          const inf = n.info;
          pushHist(n.name, { t: now, cpu: inf.cpu_usage, mem: inf.mem_total ? (inf.mem_used / inf.mem_total) * 100 : null, temp: inf.temp ?? null });
        }
      } catch {
        /* 保留上次的 */
      }
      paintNode();
    }
    /** 時序圖: 最近 5 分鐘(和伺服器保留的歷史一樣長) */
    function drawSpark(cv, name, off) {
      const w = cv.clientWidth;
      const hh = cv.clientHeight;
      if (!w || !hh) return;
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hh * dpr);
      const g = cv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const pts = (hist.get(name) || []).filter((p) => p[metric] != null);
      // 範圍: 百分比固定 0–100; 溫度依資料上下留一點
      let lo = 0;
      let hi = 100;
      if (metric === "temp" && pts.length) {
        const vs = pts.map((p) => p.temp);
        lo = Math.max(0, Math.floor(Math.min(...vs) / 5) * 5 - 5);
        hi = Math.max(lo + 15, Math.ceil(Math.max(...vs) / 5) * 5 + 5);
      }
      // 格線
      g.strokeStyle = "rgba(142,168,204,.15)";
      g.lineWidth = 1;
      for (const f of [0.5]) {
        g.beginPath();
        g.moveTo(0, Math.round(hh * f) + 0.5);
        g.lineTo(w, Math.round(hh * f) + 0.5);
        g.stroke();
      }
      if (pts.length < 2 || off) return;
      const now = Date.now();
      const x = (t) => w - ((now - t) / SPAN_MS) * w;
      const y = (v) => hh - 1 - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (hh - 2);
      const color = metric === "cpu" ? "#ffd43b" : metric === "mem" ? "#6fe7ff" : "#ff8a65";
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(x(p.t), y(p[metric])) : g.moveTo(x(p.t), y(p[metric]))));
      g.strokeStyle = color;
      g.lineWidth = 1.5;
      g.lineJoin = "round";
      g.stroke();
      // 線下面淡淡的填色
      g.lineTo(x(pts[pts.length - 1].t), hh);
      g.lineTo(x(pts[0].t), hh);
      g.closePath();
      const grad = g.createLinearGradient(0, 0, 0, hh);
      grad.addColorStop(0, `${color}55`);
      grad.addColorStop(1, `${color}00`);
      g.fillStyle = grad;
      g.fill();
    }
    function paintNode() {
      const box = $(".dash-node");
      if (!nodes.length) {
        box.replaceChildren(h("div", "dash-label", "Cluster"), h("div", "dash-muted", "沒有設備資料"));
        return;
      }
      let i = nodes.findIndex((n) => n.name === nodeName);
      if (i < 0) i = 0;
      const n = nodes[i];
      const inf = n.info;
      const head = h("div", "dash-label");
      head.innerHTML = SVG.chip;
      // 名稱前面反白的 S / C: Server / Client
      const server = n.role === "server";
      const role = h("span", `dash-role ${server ? "s" : "c"}`, server ? "S" : "C");
      role.title = server ? "Server" : "Client";
      head.append(role, h("span", "dash-node-name", n.name), h("span", "dash-node-idx", `${i + 1}/${nodes.length}`));
      const off = !n.online || n.stale;
      const cpu = h("div", "dash-kv");
      cpu.append(h("span", "dash-k", "CPU"), h("span", "dash-v", off ? "—" : `${Math.round(inf.cpu_usage)}%`));
      const temp = h("div", "dash-kv");
      const tv = inf.temp != null && !off ? `${inf.temp.toFixed(0)}°C` : "—";
      const tEl = h("span", "dash-v", tv);
      if (!off && inf.temp >= 75) tEl.classList.add("hot");
      else if (!off && inf.temp >= 65) tEl.classList.add("warm");
      temp.append(h("span", "dash-k", "溫度"), tEl);
      const mem = h("div", "dash-kv");
      const memPct = inf.mem_total ? (inf.mem_used / inf.mem_total) * 100 : null;
      const mEl = h("span", "dash-v", off || memPct == null ? "—" : `${Math.round(memPct)}%`);
      if (!off && memPct >= 90) mEl.classList.add("hot");
      else if (!off && memPct >= 80) mEl.classList.add("warm");
      mem.append(h("span", "dash-k", "記憶體"), mEl);
      const row = h("div", "dash-kvs");
      row.append(cpu, mem, temp);
      // 正在畫哪一項: 那一格的標籤加底線
      [cpu, mem, temp][METRICS.findIndex(([k]) => k === metric)].classList.add("sel");
      // 時序圖(點圖換 CPU / 記憶體 / 溫度)
      const chart = h("div", "dash-spark");
      const cv = h("canvas");
      chart.append(cv, h("span", "dash-spark-tag", `${METRICS.find(([k]) => k === metric)[1]} · 5 分鐘`));
      chart.addEventListener("click", (e) => {
        e.stopPropagation();
        const k = METRICS.findIndex(([m]) => m === metric);
        metric = METRICS[(k + 1) % METRICS.length][0];
        try {
          localStorage.setItem(METRIC_KEY, metric);
        } catch {}
        paintNode();
      });
      box.replaceChildren(head, row, chart);
      if (off) chart.append(h("span", "dash-spark-off", "離線"));
      box.classList.toggle("off", off);
      drawSpark(cv, n.name, off);
      if (!off) seedHist(n);
    }
    $(".dash-node").addEventListener("click", () => {
      if (nodes.length < 2) return;
      let i = nodes.findIndex((n) => n.name === nodeName);
      nodeName = nodes[(Math.max(0, i) + 1) % nodes.length].name;
      try {
        localStorage.setItem(NODE_KEY, nodeName);
      } catch {}
      paintNode();
    });

    // ------------------------------------------------------------ 天氣(第一個城市)
    async function loadWeather() {
      const box = $(".dash-wx");
      try {
        const d = await getJSON("/api/weather");
        const c = (d.cities || [])[0];
        if (!c || !c.forecast) {
          box.replaceChildren(h("div", "dash-label", "天氣"), h("div", "dash-muted", c?.error || "還沒有天氣資料"));
          return;
        }
        const cur = c.forecast.current;
        const day = c.forecast.daily[0];
        const top = h("div", "dash-wx-top");
        const ic = typeof WeatherApp !== "undefined" ? WeatherApp.icon(cur.code, cur.is_day, "dash-wx-icon") : h("span");
        top.append(ic, h("span", "dash-wx-temp", `${Math.round(cur.temp)}°`));
        const desc = typeof WeatherApp !== "undefined" ? WeatherApp.desc(cur.code) : "";
        const lines = h("div", "dash-wx-lines");
        // 四行: 天氣、城市、今天的高低溫、降雨機率(放在同一行太長, 窄的手機會被切掉)
        lines.append(
          h("div", "dash-wx-desc", desc),
          h("div", "dash-wx-sub", c.name),
          h("div", "dash-wx-sub dash-wx-range", day ? `${Math.round(day.min)}–${Math.round(day.max)}°` : ""),
        );
        if (day && day.prob != null) lines.append(h("div", "dash-wx-sub dash-wx-range", `☂ 降雨 ${Math.round(day.prob)}%`));
        const now = h("div", "dash-wx-now");
        now.append(top, lines);
        // 右邊: 明天、後天
        const next = h("div", "dash-wx-next");
        [
          ["明天", c.forecast.daily[1]],
          ["後天", c.forecast.daily[2]],
        ].forEach(([label, dd]) => {
          if (!dd) return;
          const row = h("div", "dash-wx-day");
          const ic2 = typeof WeatherApp !== "undefined" ? WeatherApp.icon(dd.code, true, "dash-wx-dicon") : h("span");
          const t = h("span", "dash-wx-dtext");
          t.append(h("b", "", `${label}${dd.prob >= 30 ? ` ☂${Math.round(dd.prob)}%` : ""}`), h("span", "", `${Math.round(dd.min)}–${Math.round(dd.max)}°`));
          row.append(ic2, t);
          next.append(row);
        });
        box.replaceChildren(now, next);
        box.onclick = () => openApp("weather");
      } catch {
        /* 保留上次的 */
      }
    }

    // ------------------------------------------------------------ 音樂與收音機
    const P = typeof MusicPlayer !== "undefined" ? MusicPlayer : null;
    let listMode = "queue"; // queue | radio
    let favorites = null;
    // 歌詞: 跟著播放時間, 唱到的那句放在中間
    const lyBox = $(".dash-lyrics");
    let lyKey = null;
    let lyLines = [];
    let lyRows = [];
    let lyActive = -1;
    function lyNote(text) {
      lyLines = [];
      lyRows = [];
      lyActive = -1;
      lyBox.replaceChildren(h("div", "dash-ly-none", text));
    }
    async function paintLyrics() {
      if (!P) return;
      const t = P.current();
      const key = P.station ? `radio|${P.station.url}` : t ? `${t.file}|${t.lyrics.map((l) => l.file).join()}` : "";
      if (key === lyKey) return;
      lyKey = key;
      if (P.station) return lyNote("收音機沒有歌詞");
      if (!t) return lyNote("還沒有播放");
      if (!t.lyrics.length) return lyNote("這首歌沒有歌詞");
      if (typeof Lyrics === "undefined") return lyNote("這首歌沒有歌詞");
      const lang = Lyrics.pickLang(t.lyrics);
      const lf = t.lyrics.find((l) => l.lang === lang) || t.lyrics[0];
      let lines = [];
      try {
        lines = await Lyrics.load(lf.file);
      } catch {
        /* 當作沒有 */
      }
      if (key !== lyKey) return;
      if (!lines.length) return lyNote("這首歌沒有歌詞");
      lyLines = lines;
      lyActive = -1;
      // 文字包在 inline 的 span 裡: 一句太長折成兩行時, 填色會先填完第一行再填第二行
      lyRows = lines.map((l) => {
        const d = h("div", "dash-ly");
        d.append(h("span", "dash-ly-t", l.text));
        return d;
      });
      lyBox.replaceChildren(...lyRows);
      lyBox.scrollTop = 0;
      syncLyrics();
    }
    function syncLyrics() {
      if (!lyLines.length) return;
      const now = P.audio.currentTime + 0.25;
      let i = -1;
      for (let k = 0; k < lyLines.length && lyLines[k].t <= now; k++) i = k;
      if (i === lyActive) return;
      if (lyRows[lyActive]) {
        lyRows[lyActive].classList.remove("on");
        lyRows[lyActive].style.removeProperty("--k");
      }
      lyActive = i;
      const row = lyRows[i];
      if (!row) return;
      row.classList.add("on");
      const br = lyBox.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      lyBox.scrollTo({ top: Math.max(0, lyBox.scrollTop + (rr.top - br.top) - (br.height - rr.height) / 2), behavior: "smooth" });
    }

    // ---------------------------------------------------------- 動態效果: 歌詞 / 黑膠, 點一下換下一種
    const fxBox = $(".dash-fx");
    let fx = localStorage.getItem(FX_KEY);
    if (!FX.some(([k]) => k === fx)) fx = "vinyl";
    let fxTagTimer = 0;
    function setFx(next, flash) {
      fx = next;
      fxBox.dataset.fx = fx;
      const tag = $(".dash-fx-tag");
      tag.textContent = `${FX.find(([k]) => k === fx)[1]} · 點一下換效果`;
      if (flash) {
        tag.classList.add("show");
        clearTimeout(fxTagTimer);
        fxTagTimer = setTimeout(() => tag.classList.remove("show"), 1500);
      }
      // 剛顯示出來的要重畫一次(藏起來時量不到大小)
      if (fx === "lyrics") {
        lyActive = -1;
        syncLyrics();
      }
      paintFx();
      kickFx();
    }
    fxBox.addEventListener("click", () => {
      const i = FX.findIndex(([k]) => k === fx);
      const next = FX[(i + 1) % FX.length][0];
      try {
        localStorage.setItem(FX_KEY, next);
      } catch {}
      setFx(next, true);
    });
    const fmt = (s) => {
      if (!isFinite(s) || s < 0) return "0:00";
      s = Math.floor(s);
      return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
    };
    function timeText() {
      if (!P || !P.current()) return "";
      const a = P.audio;
      if (P.station) return `直播中 · 已聽 ${fmt(a.currentTime)}`;
      const dur = isFinite(a.duration) && a.duration > 0 ? a.duration : P.current().duration || 0;
      return `${fmt(a.currentTime)} / ${fmt(dur)}`;
    }

    // 歌詞卡拉 OK: 正在唱的那句從左到右依時間填色(到下一句的時間, 最多 8 秒)
    function fillLyric() {
      const row = lyRows[lyActive];
      if (!row) return;
      const t0 = lyLines[lyActive].t;
      const t1 = lyLines[lyActive + 1] ? lyLines[lyActive + 1].t : t0 + 5;
      const span = Math.max(0.5, Math.min(8, t1 - t0) - 0.2);
      const k = Math.max(0, Math.min(1, (P.audio.currentTime + 0.25 - t0) / span));
      row.style.setProperty("--k", `${(k * 100).toFixed(1)}%`);
    }

    // 黑膠: 封面(電台用台標)當唱片中間的貼紙, 播放時轉
    let discKey = null;
    function paintDisc() {
      const t = P && P.current();
      const art = !t ? null : P.station ? P.station.favicon || null : P.coverUrl(t);
      const key = `${t?.file || ""}|${art || ""}`;
      if (key !== discKey) {
        discKey = key;
        const label = $(".dash-disc-label");
        label.style.backgroundImage = art ? `url("${art.replace(/"/g, "%22")}")` : "";
        label.innerHTML = art ? "" : P && P.station ? SVG.radio : SVG.note;
      }
      $(".dash-disc").classList.toggle("spin", !!(P && t && !P.audio.paused));
    }

    function paintFx() {
      if (!P) return;
      if (fx === "lyrics") fillLyric();
      else {
        paintDisc();
        const info = $(".dash-fx-vinfo");
        const txt = timeText();
        if (info.textContent !== txt) info.textContent = txt;
      }
    }
    // 播放中才跑動畫迴圈(約 15 張/秒就夠順)
    let fxFrame = 0;
    let fxLast = 0;
    function fxTick(t) {
      fxFrame = 0;
      if (!running || !P) return;
      if (t - fxLast > 66) {
        fxLast = t;
        paintFx();
      }
      if (!P.audio.paused) fxFrame = requestAnimationFrame(fxTick);
    }
    const kickFx = () => {
      if (!fxFrame && running) fxFrame = requestAnimationFrame(fxTick);
    };
    function onPlayerChange() {
      paintFx();
      kickFx();
    }

    const btns = $(".dash-mbtns");
    const mk = (icon, label, fn) => {
      const b = h("button", "dash-mbtn");
      b.type = "button";
      b.innerHTML = SVG[icon];
      b.setAttribute("aria-label", label);
      b.addEventListener("click", fn);
      btns.append(b);
      return b;
    };
    mk("prev", "上一首", () => P && P.prev());
    const playBtn = mk("play", "播放", () => P && P.toggle());
    mk("next", "下一首", () => P && P.next());

    const vol = $(".dash-vol input");
    if (!volumeWorks || !P) $(".dash-vol").hidden = true;
    vol.addEventListener("input", () => {
      if (!P) return;
      P.setVolume(Number(vol.value) / 100);
      $(".dash-vol span").textContent = `音量 ${vol.value}%`;
    });

    $(".dash-msrc").addEventListener("click", async () => {
      listMode = listMode === "queue" ? "radio" : "queue";
      if (listMode === "radio" && !favorites) {
        try {
          favorites = await getJSON("/api/music/radio/favorites");
        } catch {
          favorites = [];
        }
      }
      paintMusic(true);
    });

    let lastListKey = "";
    function paintMusic(force = false) {
      if (!P) {
        $(".dash-music").replaceChildren(h("div", "dash-muted", "沒有音樂 App"));
        return;
      }
      const cur = P.current();
      const playing = !P.audio.paused && !!cur;
      playBtn.innerHTML = playing ? SVG.pause : SVG.play;
      playBtn.setAttribute("aria-label", playing ? "暫停" : "播放");
      const radio = !!P.station;
      $(".dash-mtitle").innerHTML = `${radio ? SVG.radio : SVG.note}<span>${radio ? "收音機" : "音樂"}</span>`;
      $(".dash-msrc").textContent = listMode === "queue" ? "電台 ›" : "歌曲 ›";
      const now = $(".dash-now");
      now.replaceChildren(h("b", "", cur ? cur.title || cur.name || "" : "沒有在播放"), h("span", "", cur ? (radio ? P.station.name : cur.artist || P.source || "") : "點 ▶ 播放所有歌曲"));
      if (volumeWorks) {
        vol.value = String(Math.round(P.audio.volume * 100));
        $(".dash-vol span").textContent = `音量 ${vol.value}%`;
      }
      // 清單: 內容有變才重畫(不然捲動位置會跳)
      const list = $(".dash-mlist");
      const items = listMode === "queue" ? P.queue.map((f) => P.track(f)).filter(Boolean) : favorites || [];
      const curKey = radio ? P.station.url : cur?.file;
      const key = JSON.stringify([listMode, items.length, items.slice(0, 3).map((t) => t.file || t.url), curKey]);
      if (!force && key === lastListKey) return;
      lastListKey = key;
      list.replaceChildren();
      list.append(h("div", "dash-mlist-head", listMode === "queue" ? (P.queue.length ? P.source : "播放佇列") : "電台 · 我的最愛"));
      if (!items.length) list.append(h("div", "dash-muted", listMode === "queue" ? "還沒有播放清單, 點 ▶ 播放所有歌曲" : "還沒有我的最愛電台"));
      let onRow = null;
      items.forEach((t, i) => {
        const on = listMode === "queue" ? !radio && t.file === cur?.file : radio && t.url === P.station.url;
        const r = h("button", `dash-mrow ${on ? "on" : ""}`);
        r.type = "button";
        r.append(h("b", "", t.title || t.name), h("span", "", listMode === "queue" ? t.artist || "" : [t.country, t.tags].filter(Boolean).join(" · ").slice(0, 40)));
        r.addEventListener("click", () => {
          if (listMode === "queue") P.playAt(i);
          else P.playStation(t, favorites);
        });
        list.append(r);
        if (on) onRow = r;
      });
      // 正在播的那首捲到清單中間(用畫面上的位置算: offsetTop 是相對整個面板, 不是清單)
      if (onRow) {
        const lr = list.getBoundingClientRect();
        const rr = onRow.getBoundingClientRect();
        const top = list.scrollTop + (rr.top - lr.top) - (lr.height - rr.height) / 2;
        list.scrollTo({ top: Math.max(0, top), behavior: force ? "auto" : "smooth" });
      }
    }

    // ------------------------------------------------------------ 最下面: 郵件、Claude 額度
    let mailUnread = 0;
    let claude = null;
    async function loadFoot() {
      await Promise.all([
        getJSON("/api/mail")
          .then((d) => (mailUnread = (d.accounts || []).reduce((s, a) => s + (a.unread || 0), 0)))
          .catch(() => {}),
        getJSON("/api/claude/usage")
          .then((d) => (claude = d))
          .catch(() => {}),
      ]);
      paintFoot();
    }
    function paintFoot() {
      const foot = $(".dash-foot-more");
      foot.replaceChildren();
      if (mailUnread > 0) {
        const m = h("button", "dash-card dash-mail");
        m.type = "button";
        m.innerHTML = SVG.mail;
        m.append(h("b", "", String(mailUnread > 999 ? "999+" : mailUnread)), h("span", "", "新郵件"));
        m.addEventListener("click", () => openApp("mail"));
        foot.append(m);
      }
      const c = h("div", "dash-card dash-claude");
      const head = h("div", "dash-cl-head");
      head.innerHTML = SVG.spark;
      head.append(h("span", "", "Claude"));
      c.append(head);
      const rows = h("div", "dash-cl-rows");
      c.append(rows);
      const win = (label, w) => {
        const row = h("div", "dash-cl-row");
        const used = w ? Math.round(w.used) : null;
        row.append(h("span", "dash-k", label));
        const bar = h("span", "dash-bar");
        const fill = h("i");
        if (used != null) fill.style.width = `${Math.min(100, used)}%`;
        if (used >= 90) fill.className = "hot";
        else if (used >= 70) fill.className = "warm";
        bar.append(fill);
        let reset = "";
        if (w && w.resets_at && claude.now) {
          const s = Math.max(0, w.resets_at - claude.now);
          reset = s >= 86400 ? `${Math.floor(s / 86400)}天${Math.floor((s % 86400) / 3600)}時` : `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}`;
        }
        row.append(bar, h("span", "dash-cl-v", used != null ? `${used}%` : "—"), h("small", "", reset ? `重置 ${reset}` : ""));
        return row;
      };
      if (claude && claude.updated_at) {
        rows.append(win("5 小時", claude.five_hour), win("7 天", claude.seven_day));
      } else rows.append(h("div", "dash-muted", "還沒有額度資料"));
      foot.append(c);
    }

    // ------------------------------------------------------------ 開始 / 停止
    function every(ms, fn) {
      fn();
      timers.push(setInterval(() => !document.hidden && fn(), ms));
    }
    function start() {
      if (running) return;
      running = true;
      shownDay = "";
      // 剛進來時提示左下角怎麼用, 3 秒後收起來
      const lbl = hint();
      $(".dash-hint").textContent = lbl;
      $(".dash-home").setAttribute("aria-label", lbl ? `總覽(${lbl})` : "總覽");
      el.classList.add("hinting");
      timers.push(setTimeout(() => el.classList.remove("hinting"), 3000));
      every(1000, paintClock);
      every(5000, loadNodes);
      every(30 * 60000, loadZones);
      every(10 * 60000, loadWeather);
      every(60000, loadToday);
      every(60000, loadFoot);
      if (P) {
        offMusic = P.on(() => {
          paintMusic();
          paintLyrics();
          onPlayerChange();
        });
        P.audio.addEventListener("timeupdate", syncLyrics);
        P.audio.addEventListener("play", onPlayerChange);
        P.audio.addEventListener("pause", onPlayerChange);
        if (!P.lib.tracks.length) P.load().catch(() => {});
      }
      paintMusic(true);
      lyKey = null;
      paintLyrics();
      setFx(fx, false);
      onPlayerChange();
    }
    function stop() {
      running = false;
      // setInterval 和 setTimeout 的編號是同一套, clearInterval 兩種都能清
      timers.splice(0).forEach(clearInterval);
      el.classList.remove("hinting");
      if (offMusic) offMusic();
      offMusic = null;
      if (P) {
        P.audio.removeEventListener("timeupdate", syncLyrics);
        P.audio.removeEventListener("play", onPlayerChange);
        P.audio.removeEventListener("pause", onPlayerChange);
      }
      cancelAnimationFrame(fxFrame);
      fxFrame = 0;
    }
    return { el, start, stop };
  }

  return { create };
})();
