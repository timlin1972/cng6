// cng6 台北交通(PC 視窗與手機共用): 台北捷運、新北捷運(環狀線、輕軌、三鶯線)、桃園機場捷運的路線圖和路線規劃
//
// - 路線圖: 示意圖(像捷運公司的路網圖), 線只走水平、垂直、45 度, 車站是圓圈(轉乘站大一點), 站距盡量一樣,
//   每個站和站名都會顯示; 方位和大致位置跟真實的一樣; 可以縮放、拖動
//   (滾輪 / 兩指、拖曳、點兩下放大, 右上角 + − 和全圖); 一開始以台北車站為中心
// - 點車站可以設成起站或終站, 也可以在上面的欄位打站名、英文或站號(BL12)
// - 「最近的站」用目前位置找最近的車站當起站
// - 河(淡水河、基隆河、新店溪、大漢溪、景美溪)淡淡地畫在最底下: 過河的兩站之間通常比較久, 也常常換了行政區
// - PC: 左邊和路線圖中間的分隔線可以左右拉(點兩下回到原來的寬度)
// - 左邊「路線」點一條線: 圖上只亮那條線(再點一次取消)
// - 轉乘: 同一個車站(一個大圓圈)、連通道(虛線, 例如機捷台北車站 ↔ 台北車站 / 北門)、站外轉乘(點線, 例如板橋、
//   新埔 ↔ 新埔民生), 跟臺北捷運官方路網圖一樣; 起站 / 終站選站名時, 同名的車站都算
// - 路線: 找最快的走法(含平均等車和轉乘走路), 也列出轉乘比較少的走法; 點一個走法, 圖上只亮那條
// - 時間是估計值(每條線全程時間依站距分配 + 平均等車), 不是時刻表; 機捷有直達車和普通車
// - 票價(全票, 單程): 台北捷運用官方票價表; 新北捷運(輕軌、三鶯線)依公告費率用站距估;
//   機捷只有台北車站—機場航廈; 不同系統分開算, 沒算轉乘優惠
// - 車站資料: /transit/data.json(utils/transit-data.py 產生)
"use strict";

const TransitApp = (() => {
  const KEY = "cng6.transit";
  // 轉乘要走多久(分鐘): 預設 3; 同一個系統(例如機捷直達 / 普通車、蘆洲 / 新莊)在同一個月台不用走
  const WALK_DEFAULT = 3;
  // 這裡只有同一個車站裡換線; 不同車站之間(連通道、站外轉乘)的走路時間在資料的 xfers
  const WALK = {
    台北車站: 4,
    頭前庄: 4,
    大坪林: 4,
    忠孝復興: 5,
    南京復興: 5,
    中山: 4,
    大安: 4, // 淡水信義線(地下)轉文湖線(高架), 要上好幾層
    古亭: 1,
    中正紀念堂: 1,
    西門: 1,
    東門: 2,
    松江南京: 2,
    忠孝新生: 2,
    民權西路: 2,
  };
  const SYS_NAME = { TRTC: "台北捷運", NTMC: "新北捷運", TYMC: "機場捷運" };
  // 新北捷運每條線最多多少錢(公告)
  const NTMC_CAP = { K: 25, LB: 35 };

  let dataP = null;
  function loadData() {
    if (!dataP) {
      dataP = fetch("/transit/data.json?v=3") // 換網址: 2.32.1 以前瀏覽器會留一天的舊資料; v3 起車站有 id
        .then((r) => {
          if (!r.ok) throw new Error(`無法讀取車站資料 (${r.status})`);
          return r.json();
        })
        .then(prepare);
      dataP.catch(() => (dataP = null));
    }
    return dataP;
  }

  /**
   * 整理資料: 站號 → 車站, 每個車站經過哪些線、跟哪些車站有連通道 / 站外轉乘(links)
   * 站名一樣的不一定是同一個車站(例如機捷的台北車站): groups 是站名 → 這些車站, byName 是站名 → 主要的那個
   */
  function prepare(d) {
    const byCode = new Map();
    const byName = new Map();
    const byId = new Map();
    const groups = new Map();
    for (const s of d.stations) {
      s.lines = [];
      s.links = [];
      byId.set(s.id, s);
      if (!byName.has(s.name) || (byName.get(s.name).alt && !s.alt)) byName.set(s.name, s);
      if (!groups.has(s.name)) groups.set(s.name, []);
      groups.get(s.name).push(s);
      for (const c of s.codes) byCode.set(c, s);
    }
    for (const x of d.xfers || []) {
      const a = byId.get(x.a);
      const b = byId.get(x.b);
      const base = { kind: x.kind, min: x.min, note: x.note || "" };
      a.links.push({ ...base, from: a, to: b });
      b.links.push({ ...base, from: b, to: a });
    }
    const lines = new Map();
    for (const l of d.lines) {
      l.st = l.stops.map((c) => byCode.get(c));
      lines.set(l.id, l);
      for (const s of l.st) if (!s.lines.includes(l)) s.lines.push(l);
    }
    const fareIdx = new Map(d.trtc.st.map((n, i) => [n, i]));
    return { ...d, byCode, byName, byId, groups, lines, fareIdx };
  }

  function walkMin(st, a, b) {
    if (a.fam === b.fam) return 0;
    return WALK[st.name] ?? WALK_DEFAULT;
  }

  /**
   * 找路線: 最短時間(含等車、轉乘), 每次轉乘再加 penalty 分鐘(用來找轉乘少的走法)
   * 起站 / 終站是站名: 同名的每個車站都可以(例如台北車站含機捷的), 也可以先 / 最後走連通道到旁邊的站
   * 回傳 {legs: [{line, from, to, i0, i1, min, stops, via}], pre, post, walkOnly, ride, wait, walk, total, transfers} 或 null
   *   via / pre / post: 走連通道 / 站外轉乘 {from, to, kind, min, note}
   */
  function route(data, from, to, penalty = 0) {
    if (from.name === to.name) return null;
    const starts = data.groups.get(from.name) || [from];
    const ends = new Set(data.groups.get(to.name) || [to]);
    // 節點: 「在某站、在某條線上」; key = 站 id|線; 終點是 END
    const dist = new Map();
    const prev = new Map();
    const heap = [];
    const push = (k, d) => {
      heap.push([d, k]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      return top;
    };
    const relax = (k, d, p) => {
      if (d < (dist.get(k) ?? Infinity)) {
        dist.set(k, d);
        prev.set(k, p);
        push(k, d);
      }
    };
    // 起點: 上車要等半個班距; 也可以先走到有連通道的站再上車
    const startSet = new Set(starts);
    for (const s of starts) {
      for (const l of s.lines) relax(`${s.id}|${l.id}`, l.hw / 2, null);
      for (const x of s.links) {
        if (startSet.has(x.to)) continue;
        for (const o of x.to.lines) relax(`${x.to.id}|${o.id}`, x.min + o.hw / 2, { pre: x });
      }
    }
    let found = false;
    while (heap.length) {
      const [d, k] = pop();
      if (d > (dist.get(k) ?? Infinity)) continue;
      if (k === "END") {
        found = true;
        break;
      }
      const [id, lid] = k.split("|");
      const st = data.byId.get(id);
      const l = data.lines.get(lid);
      if (ends.has(st)) {
        relax("END", d, { k });
        continue;
      }
      // 下車後走連通道到終點
      for (const x of st.links) if (ends.has(x.to)) relax("END", d + x.min, { k, post: x });
      // 坐到前一站 / 下一站(同一個站在一條線上只會出現一次)
      const i = l.st.indexOf(st);
      if (i > 0) relax(`${l.st[i - 1].id}|${lid}`, d + l.min[i - 1], { k, ride: true });
      if (i < l.st.length - 1) relax(`${l.st[i + 1].id}|${lid}`, d + l.min[i], { k, ride: true });
      // 同一站換車: 走路 + 等半個班距
      for (const o of st.lines) {
        if (o === l) continue;
        relax(`${id}|${o.id}`, d + walkMin(st, l, o) + o.hw / 2 + penalty, { k, ride: false });
      }
      // 走連通道 / 站外轉乘到別的站換車
      for (const x of st.links) {
        for (const o of x.to.lines) relax(`${x.to.id}|${o.id}`, d + x.min + o.hw / 2 + penalty, { k, ride: false });
      }
    }
    if (!found) return null;
    const fin = prev.get("END");
    const post = fin.post || null;
    let pre = null;
    // 走回去, 把連續坐同一條線的併成一段
    const path = [];
    for (let k = fin.k; k; ) {
      path.unshift(k);
      const p = prev.get(k);
      if (p?.pre) pre = p.pre;
      k = p?.k;
    }
    const legs = [];
    let cur = null;
    for (let n = 0; n < path.length; n++) {
      const [id, lid] = path[n].split("|");
      const st = data.byId.get(id);
      const l = data.lines.get(lid);
      if (!cur || cur.line !== l) {
        if (cur && cur.from === cur.to) legs.pop(); // 只是在這站換線, 沒坐
        cur = { line: l, from: st, to: st, i0: l.st.indexOf(st), i1: l.st.indexOf(st), min: 0 };
        legs.push(cur);
      } else {
        const i = l.st.indexOf(st);
        cur.min += l.min[Math.min(i, cur.i1)];
        cur.to = st;
        cur.i1 = i;
      }
    }
    for (const g of legs) g.stops = Math.abs(g.i1 - g.i0);
    const real = legs.filter((g) => g.stops > 0);
    // 不用坐車: 走連通道就到(例如台北車站 → 北門)
    if (!real.length) {
      const w = pre || post;
      if (!w) return null;
      return { legs: [], walkOnly: w, pre: null, post: null, ride: 0, wait: 0, walk: w.min, total: w.min, transfers: 0 };
    }
    const ride = real.reduce((a, g) => a + g.min, 0);
    let wait = real[0].line.hw / 2;
    let walk = (pre?.min || 0) + (post?.min || 0);
    for (let n = 1; n < real.length; n++) {
      const a = real[n - 1].to;
      const b = real[n].from;
      real[n].via = a === b ? null : a.links.find((x) => x.to === b) || null;
      walk += real[n].via ? real[n].via.min : walkMin(b, real[n - 1].line, real[n].line);
      wait += real[n].line.hw / 2;
    }
    return { legs: real, pre, post, walkOnly: null, ride, wait, walk, total: ride + wait + walk, transfers: real.length - 1 };
  }

  /** 幾種走法: 最快的, 再找轉乘少的(不同的才列) */
  function plans(data, from, to) {
    const out = [];
    const sig = (p) =>
      p.walkOnly ? `walk:${p.walkOnly.from.id}>${p.walkOnly.to.id}` : p.legs.map((g) => `${g.line.id}:${g.from.id}>${g.to.id}`).join(",");
    for (const pen of [0, 6, 20, 60]) {
      const p = route(data, from, to, pen);
      if (!p || out.some((q) => sig(q) === sig(p))) continue;
      // 轉乘一樣多但比較慢的就不列
      if (out.some((q) => q.transfers <= p.transfers && q.total <= p.total)) continue;
      out.push(p);
    }
    return out;
  }

  /**
   * 票價(全票): 連續坐同一個系統的併成一段, 每段分開算
   * 回傳 {parts: [{sys, fare|null, est}], total, est, unknown}
   */
  function fareOf(data, p) {
    const parts = [];
    for (const g of p.legs) {
      const last = parts.at(-1);
      if (last && last.sys === g.line.sys) last.legs.push(g);
      else parts.push({ sys: g.line.sys, legs: [g] });
    }
    for (const part of parts) {
      const a = part.legs[0].from;
      const b = part.legs.at(-1).to;
      part.from = a;
      part.to = b;
      part.est = false;
      part.fare = null;
      if (part.sys === "TRTC") {
        const i = data.fareIdx.get(a.name);
        const j = data.fareIdx.get(b.name);
        if (i != null && j != null) part.fare = 20 + 5 * Number(data.trtc.fare[i * data.trtc.st.length + j]);
      } else if (part.sys === "NTMC") {
        // 公告費率: 5 公里內 20 元, 之後每 3 公里加 5 元
        let km = 0;
        let cap = Infinity;
        for (const g of part.legs) {
          const lo = Math.min(g.i0, g.i1);
          const hi = Math.max(g.i0, g.i1);
          for (let k = lo; k < hi; k++) km += g.line.km[k];
          cap = Math.min(cap, NTMC_CAP[g.line.id] ?? Infinity);
        }
        part.fare = Math.min(cap, 20 + 5 * Math.ceil(Math.max(0, km - 5) / 3));
        part.est = true;
      } else if (part.sys === "TYMC") {
        const names = [a.name, b.name].sort().join("|");
        if (["台北車站|機場第一航廈", "台北車站|機場第二航廈"].includes(names)) part.fare = 160;
      }
    }
    const known = parts.filter((x) => x.fare != null);
    return {
      parts,
      total: known.reduce((s, x) => s + x.fare, 0),
      est: parts.some((x) => x.est),
      unknown: parts.some((x) => x.fare == null),
    };
  }

  function fareText(f) {
    if (!f.parts.length) return "";
    if (f.unknown && !f.total) return "票價請看現場";
    return `${f.est ? "約 " : ""}${f.total} 元${f.unknown ? " + 機捷另計" : ""}`;
  }

  /** 往哪個方向: 終點站名; 共用區段(例如中和新蘆線古亭到大橋頭)兩種車都可以坐, 列出每種車的終點 */
  function dirOf(data, g) {
    const ends = new Set();
    for (const l of data.lines.values()) {
      if (l.fam !== g.line.fam || !!l.express !== !!g.line.express) continue;
      const a = l.st.indexOf(g.from);
      const b = l.st.indexOf(g.to);
      if (a < 0 || b < 0) continue;
      ends.add((b > a ? l.st.at(-1) : l.st[0]).name);
    }
    return [...ends].join(" 或 ");
  }
  const fmtMin = (m) => `${Math.round(m)} 分`;

  // ---- 機捷班次少: 從機捷的站出發時, 用官方時刻表(伺服器去桃園捷運官網查)列下一班、下下班 ----
  const ttCache = new Map(); // "A9>A1" → {day, p}
  const aCode = (st) => st.codes.find((c) => /^A\d/.test(c));
  function timetable(a, b) {
    const k = `${a}>${b}`;
    const day = new Date().toDateString();
    let c = ttCache.get(k);
    if (!c || c.day !== day) {
      const p = fetch(`/api/transit/tymc?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}`).then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || `查不到機捷時刻表 (${r.status})`);
        return j.trains || [];
      });
      c = { day, p };
      p.catch(() => ttCache.get(k) === c && ttCache.delete(k));
      ttCache.set(k, c);
    }
    return c.p;
  }
  // 凌晨(4 點以前)算前一天的末班車
  const clockMin = (h, m) => (h < 4 ? h + 24 : h) * 60 + m;
  /** 下一班、下下班(現在以後出發的) → 顯示的文字 */
  function nextTrains(trains) {
    if (!trains.length) return ["官網沒有今天的時刻表"];
    const d = new Date();
    const now = clockMin(d.getHours(), d.getMinutes());
    const left = trains.filter((t) => clockMin(+t.dep.slice(0, 2), +t.dep.slice(3, 5)) >= now).slice(0, 2);
    if (!left.length) return ["今天的車都開走了"];
    return left.map((t, i) => {
      const wait = clockMin(+t.dep.slice(0, 2), +t.dep.slice(3, 5)) - now;
      return `${i ? "下下班" : "下一班"} ${t.dep} ${t.kind}(${wait ? `${wait} 分後` : "現在"}), ${t.arr} 到`;
    });
  }

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const root = h("div", `tr-root ${mobile ? "tr-mobile" : "tr-pc"}`);
    root.innerHTML = `
      <div class="tr-mapwrap">
        <svg class="tr-map" xmlns="http://www.w3.org/2000/svg"><defs><clipPath class="tr-clip"><rect></rect></clipPath></defs><g class="tr-river"></g><g class="tr-base"></g><g class="tr-hi"></g><g class="tr-st"></g><g class="tr-lb"></g></svg>
        <div class="tr-zoom">
          <button class="tr-ib tr-zin" type="button" title="放大">+</button>
          <button class="tr-ib tr-zout" type="button" title="縮小">−</button>
          <button class="tr-ib tr-zfit" type="button" title="全圖">⤢</button>
        </div>
        <div class="tr-pop" hidden></div>
      </div>
      <div class="tr-split" title="拖曳調整寬度; 點兩下回到原來的寬度"></div>
      <aside class="tr-side">
        <form class="tr-form" autocomplete="off">
          <div class="tr-fields">
            <label class="tr-field"><span class="tr-dot tr-dot-from"></span>
              <input class="tr-from" type="search" placeholder="起站(站名、英文或站號)" list="" enterkeyhint="next"></label>
            <label class="tr-field"><span class="tr-dot tr-dot-to"></span>
              <input class="tr-to" type="search" placeholder="終站" list="" enterkeyhint="go"></label>
          </div>
          <div class="tr-form-btns">
            <button class="tr-ib tr-swap" type="button" title="起站、終站對調">⇅</button>
          </div>
        </form>
        <div class="tr-tools">
          <button class="tr-link tr-near" type="button">📍 最近的站當起站</button>
          <button class="tr-link tr-clear" type="button">清除</button>
        </div>
        <div class="tr-msg" hidden></div>
        <section class="tr-plans"></section>
        <p class="tr-help">也可以在路線圖上點車站, 設成起站或終站; 圖可以縮放、拖動。<br>時間是估計值(含平均等車和轉乘走路); 從機捷的站出發時, 下一班、下下班是桃園捷運官網的時刻表。票價是單程全票: 台北捷運是官方票價, 新北捷運(輕軌、三鶯線)是依費率估的; 不同系統分開算, 沒有算轉乘優惠。實際以車站公告為準。</p>
        <details class="tr-legend"><summary>路線</summary><div class="tr-legend-list"></div></details>
      </aside>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const fromIn = $(".tr-from");
    const toIn = $(".tr-to");
    const listId = `tr-list-${Math.random().toString(36).slice(2)}`;
    const dl = h("datalist");
    dl.id = listId;
    root.append(dl);
    fromIn.setAttribute("list", listId);
    toIn.setAttribute("list", listId);

    let data = null;
    let from = null;
    let to = null;
    let found = [];
    let chosen = 0;
    let showLine = null; // 「路線」裡點的那條線(id); 有的話圖上只亮它
    let closed = false;
    // 路線圖
    const svg = $(".tr-map");
    const NS = "http://www.w3.org/2000/svg";
    const sv = (tag, attrs = {}) => {
      const e = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      return e;
    };
    const gRiver = $(".tr-river");
    const gBase = $(".tr-base");
    const gHi = $(".tr-hi");
    const gSt = $(".tr-st");
    const gLb = $(".tr-lb");
    const dots = new Map(); // 站名 → circle
    const labels = new Map(); // 站名 → text
    let view = null; // {x, y, w, h}(路線圖單位)
    let full = null; // 全圖的範圍

    const msg = (t, bad = false) => {
      const m = $(".tr-msg");
      m.textContent = t || "";
      m.hidden = !t;
      m.classList.toggle("bad", bad);
    };

    function save() {
      try {
        localStorage.setItem(KEY, JSON.stringify({ from: from?.name || null, to: to?.name || null }));
      } catch {}
    }

    /** 打的字 → 車站: 站名、站號、英文(不分大小寫), 也接受「台北車站 (R10 BL12)」這種清單上的寫法 */
    function lookup(text) {
      const t = text.trim().replace(/[臺]/g, "台").replace(/\s*\(.*$/, "").replace(/站$/, "");
      if (!t || !data) return null;
      const lower = t.toLowerCase();
      const exact =
        data.byName.get(t) ||
        data.byName.get(`${t}站`) ||
        data.byCode.get(t.toUpperCase()) ||
        data.stations.find((s) => s.en.toLowerCase() === lower);
      if (exact) return exact;
      const part = new Set(data.stations.filter((s) => s.name.includes(t) || s.en.toLowerCase().includes(lower)).map((s) => s.name));
      return part.size === 1 ? data.byName.get([...part][0]) : null;
    }

    function setEnd(which, st, { fromInput = false } = {}) {
      if (which === "from") from = st;
      else to = st;
      const input = which === "from" ? fromIn : toIn;
      if (!fromInput) input.value = st ? st.name : "";
      input.classList.remove("bad");
      save();
      paintMarks();
      plan();
    }

    function plan() {
      found = [];
      chosen = 0;
      pickLine(null, false);
      if (from && to && from.name === to.name) {
        msg("起站和終站是同一站");
      } else if (from && to) {
        found = plans(data, from, to);
        msg(found.length ? "" : "找不到路線", !found.length);
      } else {
        msg("");
      }
      renderPlans();
      drawRoute();
    }

    function renderPlans() {
      const box = $(".tr-plans");
      box.replaceChildren();
      found.forEach((p, n) => {
        const card = h("div", `tr-plan${n === chosen ? " on" : ""}`);
        const head = h("button", "tr-plan-head");
        head.type = "button";
        const tag = n === 0 ? "最快" : p.transfers < found[0].transfers ? "轉乘少" : "其他";
        const stops = p.legs.reduce((a, g) => a + g.stops, 0);
        const sum = p.walkOnly ? `走${p.walkOnly.kind === "passage" ? "連通道" : "路"}就到` : `${p.transfers ? `轉乘 ${p.transfers} 次` : "不用轉乘"} · ${stops} 站`;
        head.append(
          h("span", "tr-plan-tag", tag),
          h("b", "tr-plan-time", `約 ${fmtMin(p.total)}`),
          h("span", "tr-plan-sum", sum),
          h("span", "tr-plan-fare", fareText(fareOf(data, p))),
        );
        const chips = h("span", "tr-plan-chips");
        for (const g of p.legs) chips.append(chip(g.line));
        head.append(chips);
        head.addEventListener("click", () => {
          chosen = n;
          pickLine(null, false);
          renderPlans();
          drawRoute();
        });
        card.append(head);
        if (n === chosen) card.append(steps(p));
        box.append(card);
      });
    }

    function chip(l) {
      const c = h("span", "tr-chip", l.express ? "機捷直達" : l.name.replace(/\(.*\)/, ""));
      c.style.setProperty("--c", l.color);
      return c;
    }

    /** 走連通道 / 站外轉乘的那一步 */
    function walkStep(w) {
      const to = `「${w.to.name}」${w.to.codes.join(" ")}`;
      const t =
        w.kind === "passage" ? `走連通道到${to}, 約 ${w.min} 分` : `出站, 走路到${to}, 約 ${w.min} 分(站外轉乘)`;
      return h("li", `tr-xfer tr-walk ${w.kind}`, w.note ? `${t}; ${w.note}` : t);
    }

    /** 從機捷的站出發: 下一班、下下班(坐到離開機捷的那一站; 中間換直達 / 普通車也算同一段) */
    function nextBox(p) {
      let k = 0;
      while (k + 1 < p.legs.length && p.legs[k + 1].line.fam === "A" && !p.legs[k + 1].via) k++;
      const a = aCode(p.legs[0].from);
      const b = aCode(p.legs[k].to);
      const li = h("div", "tr-next", "查詢機捷時刻表…");
      if (!a || !b) {
        li.hidden = true;
        return li;
      }
      timetable(a, b).then(
        (trains) => {
          li._trains = trains;
          paintNext(li);
        },
        (e) => {
          li.textContent = e.message;
          li.classList.add("bad");
        },
      );
      return li;
    }

    function paintNext(li) {
      li.replaceChildren(...nextTrains(li._trains).map((t) => h("div", null, t)));
    }

    function steps(p) {
      const ol = h("ol", "tr-steps");
      const stop = (st, cls) => {
        const li = h("li", `tr-stop ${cls}`);
        li.append(h("b", null, st.name), h("span", "tr-codes", st.codes.join(" ")));
        return li;
      };
      if (p.walkOnly) {
        ol.append(stop(p.walkOnly.from, "first"), walkStep(p.walkOnly), stop(p.walkOnly.to, "last"));
        return ol;
      }
      if (p.pre) ol.append(stop(p.pre.from, "first"), walkStep(p.pre));
      p.legs.forEach((g, n) => {
        if (n === 0) ol.append(stop(g.from, p.pre ? "mid" : "first"));
        else if (g.via) ol.append(walkStep(g.via), stop(g.from, "mid"));
        else {
          const w = walkMin(g.from, p.legs[n - 1].line, g.line);
          const t = h("li", "tr-xfer", `在「${g.from.name}」轉乘${w ? `, 走路約 ${w} 分` : "(同月台或同一條線)"}`);
          ol.append(t);
        }
        const ride = h("li", "tr-ride");
        ride.style.setProperty("--c", g.line.color);
        const what = g.line.express ? "機場捷運直達車" : g.line.name;
        ride.append(
          chip(g.line),
          h("span", null, ` 往 ${dirOf(data, g)} · ${g.stops} 站 · 約 ${fmtMin(g.min)}`),
        );
        ride.title = what;
        if (g.stops > 1) {
          const mid = h("details", "tr-mid");
          const a = Math.min(g.i0, g.i1);
          const b = Math.max(g.i0, g.i1);
          let names = g.line.st.slice(a + 1, b).map((s) => s.name);
          if (g.i1 < g.i0) names = names.reverse();
          mid.append(h("summary", null, `經過 ${names.length} 站`), h("div", null, names.join("、")));
          ride.append(mid);
        }
        if (n === 0 && !p.pre && g.line.fam === "A") ride.append(nextBox(p));
        ol.append(ride);
        ol.append(stop(g.to, n === p.legs.length - 1 && !p.post ? "last" : "mid"));
      });
      if (p.post) ol.append(walkStep(p.post), stop(p.post.to, "last"));
      const sum = h(
        "li",
        "tr-total",
        `坐車約 ${fmtMin(p.ride)}, 等車約 ${fmtMin(p.wait)}${p.walk ? `, 轉乘走路約 ${fmtMin(p.walk)}` : ""}`,
      );
      ol.append(sum);
      // 票價明細
      const f = fareOf(data, p);
      const fl = h("li", "tr-total tr-fares");
      fl.textContent = `票價(全票): ${f.parts
        .map((x) => {
          const amt = x.fare == null ? "請看現場" : `${x.est ? "約 " : ""}${x.fare} 元`;
          return f.parts.length > 1 ? `${SYS_NAME[x.sys]} ${x.from.name}→${x.to.name} ${amt}` : amt;
        })
        .join("; ")}`;
      if ([p.pre, p.post, ...p.legs.map((g) => g.via)].some((w) => w?.kind === "outside")) fl.textContent += "; 站外轉乘的票價以現場為準";
      ol.append(fl);
      return ol;
    }

    // ---- 路線圖(示意圖: 位置在資料裡排好, 線只走水平、垂直、45 度) ----
    const DOT_R = 6; // 車站圓圈的半徑(路線圖單位); 轉乘站大一點
    const XFER_R = 8;
    const FONT = 14;
    const ALT_FONT = 11;

    /** 折線 → 轉角是圓角的 path */
    function roundPath(pts, r = 16) {
      let d = `M${pts[0][0]},${pts[0][1]}`;
      for (let i = 1; i < pts.length - 1; i++) {
        const [x0, y0] = pts[i - 1];
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[i + 1];
        const l1 = Math.hypot(x1 - x0, y1 - y0);
        const l2 = Math.hypot(x2 - x1, y2 - y1);
        const rr = Math.min(r, l1 / 2, l2 / 2);
        if (!l1 || !l2) continue;
        const ax = x1 - ((x1 - x0) / l1) * rr;
        const ay = y1 - ((y1 - y0) / l1) * rr;
        const bx = x1 + ((x2 - x1) / l2) * rr;
        const by = y1 + ((y2 - y1) / l2) * rr;
        d += ` L${ax},${ay} Q${x1},${y1} ${bx},${by}`;
      }
      const [xe, ye] = pts.at(-1);
      return `${d} L${xe},${ye}`;
    }

    /** 一條線從第 a 站到第 b 站(a < b)經過的點(含轉角) */
    function linePts(l, a, b) {
      const pts = [[l.st[a].x, l.st[a].y]];
      for (let k = a; k < b; k++) {
        for (const v of l.via?.[k] || []) pts.push(v);
        pts.push([l.st[k + 1].x, l.st[k + 1].y]);
      }
      return pts;
    }

    function drawBase() {
      // 河: 在最底下, 一樣寬; 超出全圖的部分切掉
      const clipId = `tr-clip-${Math.random().toString(36).slice(2)}`;
      $(".tr-clip").id = clipId;
      gRiver.setAttribute("clip-path", `url(#${clipId})`);
      for (const r of data.rivers || []) {
        gRiver.append(sv("path", { d: roundPath(r.pts, 30), class: "tr-river-line" }));
        const t = sv("text", { x: r.at[0], y: r.at[1], class: "tr-river-name" });
        t.textContent = r.name;
        gRiver.append(t);
      }
      const colorOf = new Map(); // 站號 → 線的顏色
      for (const l of data.lines.values()) for (const c of l.stops) if (!colorOf.has(c)) colorOf.set(c, l.color);
      const drawn = new Set();
      for (const l of data.lines.values()) {
        if (l.express) continue;
        // 跟前面的線共用的區段只畫一次; 連續的區段接成一條 path(轉角才會順)
        let run = null;
        const flush = () => {
          if (run && run.length > 1) gBase.append(sv("path", { d: roundPath(run), stroke: l.color, class: "tr-line" }));
          run = null;
        };
        for (let k = 0; k < l.st.length - 1; k++) {
          const key = [l.st[k].name, l.st[k + 1].name].sort().join("|");
          if (drawn.has(key)) {
            flush();
            continue;
          }
          drawn.add(key);
          const seg = linePts(l, k, k + 1);
          run = run ? run.concat(seg.slice(1)) : seg;
        }
        flush();
      }
      // 連通道(虛線)、站外轉乘(點線)
      for (const x of data.xfers || []) {
        const a = data.byId.get(x.a);
        const b = data.byId.get(x.b);
        gBase.append(sv("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: `tr-xlink ${x.kind}` }));
      }
      for (const st of data.stations) {
        const xfer = st.codes.length > 1;
        const r = xfer ? XFER_R : DOT_R;
        const g = sv("g", { class: "tr-mk" });
        g.append(
          sv("circle", { class: "tr-ring", cx: st.x, cy: st.y, r: r + 5 }),
          sv("circle", { class: `tr-dot2${xfer ? " xfer" : ""}`, cx: st.x, cy: st.y, r, stroke: xfer ? "#333" : colorOf.get(st.codes[0]) }),
        );
        gSt.append(g);
        dots.set(st.id, g);
        // 站名
        const side = st.lp || "r";
        // 跟同名的站不是同一個車站的(例如機捷的台北車站): 字小一點、灰色(跟官方路網圖一樣)
        const f = st.alt ? ALT_FONT : FONT;
        const t = sv("text", { class: `tr-label${st.alt ? " alt" : ""}` });
        t.textContent = st.name;
        let x = st.x;
        let y = st.y + f * 0.36;
        let anchor = "middle";
        if (side === "l" || side === "r") {
          x = side === "l" ? st.x - r - 5 : st.x + r + 5;
          anchor = side === "l" ? "end" : "start";
        } else {
          y = side[0] === "t" ? st.y - r - 5 : st.y + r + f + 1;
          if (side.length > 1) {
            x = side[1] === "l" ? st.x - r * 0.4 : st.x + r * 0.4;
            anchor = side[1] === "l" ? "end" : "start";
          }
        }
        Object.entries({ x, y, "text-anchor": anchor, "font-size": f }).forEach(([k, v]) => t.setAttribute(k, v));
        gLb.append(t);
        labels.set(st.id, t);
      }
      const xs = data.stations.map((s) => s.x);
      const ys = data.stations.map((s) => s.y);
      full = { x: Math.min(...xs) - 70, y: Math.min(...ys) - 40, w: Math.max(...xs) - Math.min(...xs) + 160, h: Math.max(...ys) - Math.min(...ys) + 80 };
      const m = 60; // 河多畫一點, 全圖時看起來是流出去的
      Object.entries({ x: full.x - m, y: full.y - m, width: full.w + 2 * m, height: full.h + 2 * m }).forEach(([k, v]) => $(".tr-clip rect").setAttribute(k, v));
    }

    /** 每一個螢幕像素是多少路線圖單位 */
    const unit = () => view.w / Math.max(1, svg.clientWidth);

    /** 把 box(路線圖單位)放進畫面, 保持比例; 最多放大到 maxScale(螢幕像素 / 路線圖單位) */
    function fit(box, pad = 0.04, maxScale = 1.3) {
      const W = Math.max(1, svg.clientWidth);
      const H = Math.max(1, svg.clientHeight);
      let w = Math.max(box.w * (1 + 2 * pad), W / maxScale);
      let h = Math.max(box.h * (1 + 2 * pad), H / maxScale);
      if (w / h > W / H) h = (w * H) / W;
      else w = (h * W) / H;
      setView({ x: box.x + box.w / 2 - w / 2, y: box.y + box.h / 2 - h / 2, w, h });
    }

    /** 一開始: 以台北車站為中心, 字大約 11 像素 */
    function home() {
      const c = data.byName.get("台北車站");
      const sc = 0.8;
      const w = Math.max(1, svg.clientWidth) / sc;
      const h2 = Math.max(1, svg.clientHeight) / sc;
      setView({ x: c.x - w / 2, y: c.y - h2 / 2, w, h: h2 });
    }

    function setView(v) {
      // 最多放大到 3 倍, 最小到全圖再小一點
      const W = Math.max(1, svg.clientWidth);
      const minW = W / 3;
      const maxW = Math.max(full.w, (full.h * W) / Math.max(1, svg.clientHeight)) * 1.3;
      if (v.w < minW || v.w > maxW) {
        const nw = Math.min(maxW, Math.max(minW, v.w));
        const cx = v.x + v.w / 2;
        const cy = v.y + v.h / 2;
        const nh = (v.h * nw) / v.w;
        v = { w: nw, h: nh, x: cx - nw / 2, y: cy - nh / 2 };
      }
      view = v;
      svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`);
    }

    let routeSt = new Set();

    function paintMarks() {
      if (!view) return;
      // 同名的車站一起標(起站 / 終站選的是站名)
      for (const [id, g] of dots) {
        const st = data.byId.get(id);
        const isFrom = !!from && st.name === from.name;
        const isTo = !!to && st.name === to.name;
        g.classList.toggle("from", isFrom);
        g.classList.toggle("to", isTo);
        labels.get(id).classList.toggle("end", isFrom || isTo);
      }
    }

    function drawRoute() {
      if (!view) return;
      gHi.replaceChildren();
      const p = showLine ? null : found[chosen];
      // 「路線」裡點的線(中和新蘆線兩個方向一起)
      const shown = showLine ? [...data.lines.values()].filter((l) => !l.express && (l.id === showLine || (showLine === "O" && l.id === "OL"))) : [];
      const on = !!p || shown.length > 0;
      gBase.classList.toggle("dim", on);
      gSt.classList.toggle("dim", on);
      gLb.classList.toggle("dim", on);
      routeSt = new Set();
      if (!on) {
        for (const g of dots.values()) g.classList.remove("on");
        for (const t of labels.values()) t.classList.remove("on");
        return;
      }
      const all = [];
      for (const l of shown) {
        l.st.forEach((s) => routeSt.add(s));
        const pts = linePts(l, 0, l.st.length - 1);
        all.push(...pts);
        const d = roundPath(pts);
        gHi.append(sv("path", { d, stroke: "#fff", class: "tr-hiline casing" }), sv("path", { d, stroke: l.color, class: "tr-hiline" }));
      }
      // 走連通道 / 站外轉乘的地方
      for (const w of p ? [p.walkOnly, p.pre, p.post, ...p.legs.map((g) => g.via)] : []) {
        if (!w) continue;
        routeSt.add(w.from);
        routeSt.add(w.to);
        all.push([w.from.x, w.from.y], [w.to.x, w.to.y]);
        gHi.append(sv("line", { x1: w.from.x, y1: w.from.y, x2: w.to.x, y2: w.to.y, class: `tr-hilink ${w.kind}` }));
      }
      for (const g of p?.legs || []) {
        const a = Math.min(g.i0, g.i1);
        const b = Math.max(g.i0, g.i1);
        // 直達車沒有每一站: 用普通車的站畫線
        const line = g.line.express ? data.lines.get("A") : g.line;
        const i0 = line.st.indexOf(g.line.st[a]);
        const i1 = line.st.indexOf(g.line.st[b]);
        line.st.slice(i0, i1 + 1).forEach((s) => routeSt.add(s));
        const pts = linePts(line, i0, i1);
        all.push(...pts);
        const d = roundPath(pts);
        gHi.append(sv("path", { d, stroke: "#fff", class: "tr-hiline casing" }), sv("path", { d, stroke: g.line.color, class: "tr-hiline" }));
      }
      for (const [id, g] of dots) {
        const on = routeSt.has(data.byId.get(id));
        g.classList.toggle("on", on);
        labels.get(id).classList.toggle("on", on);
      }
      const xs = all.map((q) => q[0]);
      const ys = all.map((q) => q[1]);
      fit({ x: Math.min(...xs) - 60, y: Math.min(...ys) - 30, w: Math.max(...xs) - Math.min(...xs) + 120, h: Math.max(...ys) - Math.min(...ys) + 60 }, 0.04, 1.2);
    }

    // 點車站: 跳出「設為起站 / 終站」
    const pop = $(".tr-pop");
    function showPop(st) {
      pop.replaceChildren();
      pop.append(h("b", null, st.name), h("div", "tr-pop-en", `${st.en} · ${st.codes.join(" ")}`));
      const chips = h("div", "tr-pop-lines");
      const seen = new Set();
      for (const l of st.lines) {
        if (l.express || seen.has(l.name.replace(/\(.*\)/, ""))) continue;
        seen.add(l.name.replace(/\(.*\)/, ""));
        chips.append(chip(l));
      }
      pop.append(chips);
      for (const x of st.links) {
        const kind = x.kind === "passage" ? "連通道" : "站外轉乘";
        pop.append(h("div", "tr-pop-link", `${kind}到 ${x.to.name} ${x.to.codes.join(" ")} · 走路約 ${x.min} 分`));
      }
      const btns = h("div", "tr-pop-btns");
      const a = h("button", "tr-btn from", "設為起站");
      const b = h("button", "tr-btn to", "設為終站");
      a.type = b.type = "button";
      a.addEventListener("click", () => {
        pop.hidden = true;
        setEnd("from", st);
      });
      b.addEventListener("click", () => {
        pop.hidden = true;
        setEnd("to", st);
      });
      btns.append(a, b);
      pop.append(btns);
      pop.hidden = false;
      placePop(st);
      pop.dataset.st = st.id;
    }
    function placePop(st) {
      const u = unit();
      const W = svg.clientWidth;
      const H = svg.clientHeight;
      const px = (st.x - view.x) / u;
      const py = (st.y - view.y) / u;
      const pw = pop.offsetWidth;
      const ph = pop.offsetHeight;
      pop.style.left = `${Math.max(6, Math.min(W - pw - 6, px - pw / 2))}px`;
      const off = (XFER_R + 6) / u;
      pop.style.top = `${py - ph - off > 6 ? py - ph - off : Math.min(H - ph - 6, py + off)}px`;
    }

    // 縮放、拖動(滑鼠、觸控)
    function zoomAt(f, sx, sy) {
      const u = unit();
      const mx = view.x + sx * u;
      const my = view.y + sy * u;
      setView({ x: mx - (mx - view.x) / f, y: my - (my - view.y) / f, w: view.w / f, h: view.h / f });
      if (!pop.hidden) placePop(data.byId.get(pop.dataset.st));
    }
    const ptrs = new Map();
    let drag = null;
    let moved = false;
    svg.addEventListener(
      "wheel",
      (e) => {
        if (!view) return;
        e.preventDefault();
        const r = svg.getBoundingClientRect();
        zoomAt(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false },
    );
    svg.addEventListener("pointerdown", (e) => {
      if (!view) return;
      try {
        svg.setPointerCapture(e.pointerId);
      } catch {}
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = false;
      drag = { x: e.clientX, y: e.clientY, view: { ...view }, dist: null };
      if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        drag.dist = Math.hypot(a.x - b.x, a.y - b.y);
        drag.mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      }
    });
    svg.addEventListener("pointermove", (e) => {
      if (!drag || !ptrs.has(e.pointerId)) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const r = svg.getBoundingClientRect();
      if (ptrs.size >= 2 && drag.dist) {
        // 兩指縮放
        const [a, b] = [...ptrs.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const f = d / drag.dist;
        drag.dist = d;
        moved = true;
        zoomAt(f, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
        return;
      }
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      const u = drag.view.w / Math.max(1, svg.clientWidth);
      setView({ ...drag.view, x: drag.view.x - dx * u, y: drag.view.y - dy * u });
      if (!pop.hidden) placePop(data.byId.get(pop.dataset.st));
    });
    const up = (e) => {
      ptrs.delete(e.pointerId);
      if (ptrs.size === 1) {
        // 兩指放開一指: 從剩下那指接著拖
        const [p] = [...ptrs.values()];
        drag = { x: p.x, y: p.y, view: { ...view }, dist: null };
        return;
      }
      if (ptrs.size) return;
      if (drag && !moved && e.type === "pointerup") tap(e);
      drag = null;
    };
    svg.addEventListener("pointerup", up);
    svg.addEventListener("pointercancel", up);
    svg.addEventListener("dblclick", (e) => {
      if (!view) return;
      const r = svg.getBoundingClientRect();
      zoomAt(2, e.clientX - r.left, e.clientY - r.top);
    });
    /** 點一下: 找最近的車站(螢幕上 18 像素內) */
    function tap(e) {
      const r = svg.getBoundingClientRect();
      const u = unit();
      const mx = view.x + (e.clientX - r.left) * u;
      const my = view.y + (e.clientY - r.top) * u;
      let best = null;
      let bd = Math.max(18 * u, 16) ** 2;
      for (const st of data.stations) {
        const d = (st.x - mx) ** 2 + (st.y - my) ** 2;
        if (d < bd) {
          bd = d;
          best = st;
        }
      }
      if (best) showPop(best);
      else pop.hidden = true;
    }
    const zoomBtn = (f) => () => {
      pop.hidden = true;
      zoomAt(f, svg.clientWidth / 2, svg.clientHeight / 2);
    };
    $(".tr-zin").addEventListener("click", zoomBtn(1.6));
    $(".tr-zout").addEventListener("click", zoomBtn(1 / 1.6));
    $(".tr-zfit").addEventListener("click", () => {
      pop.hidden = true;
      fit(full, 0);
    });
    // 視窗大小變了: 維持看著同一個中心
    const ro = new ResizeObserver(() => {
      if (!view || !svg.clientWidth) return;
      const cx = view.x + view.w / 2;
      const cy = view.y + view.h / 2;
      const w = view.w;
      const h2 = (w * svg.clientHeight) / svg.clientWidth;
      setView({ x: cx - w / 2, y: cy - h2 / 2, w, h: h2 });
    });
    ro.observe(svg);

    // PC: 中間的分隔線拉左右(記住寬度; 點兩下回到原來的)
    const side = $(".tr-side");
    const split = $(".tr-split");
    const SIDE_KEY = `${KEY}.side`;
    const setSide = (w) => {
      const max = Math.max(260, root.clientWidth - 320);
      side.style.width = `${Math.round(Math.min(max, Math.max(260, w)))}px`;
    };
    if (!mobile) {
      try {
        const w = Number(localStorage.getItem(SIDE_KEY));
        if (w) setSide(w);
      } catch {}
      split.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        try {
          split.setPointerCapture(e.pointerId);
        } catch {}
        root.classList.add("tr-resizing");
        const left = root.getBoundingClientRect().left;
        const move = (ev) => setSide(ev.clientX - left);
        const up = () => {
          split.removeEventListener("pointermove", move);
          split.removeEventListener("pointerup", up);
          split.removeEventListener("pointercancel", up);
          root.classList.remove("tr-resizing");
          try {
            localStorage.setItem(SIDE_KEY, String(side.offsetWidth));
          } catch {}
        };
        split.addEventListener("pointermove", move);
        split.addEventListener("pointerup", up);
        split.addEventListener("pointercancel", up);
      });
      split.addEventListener("dblclick", () => {
        side.style.width = "";
        try {
          localStorage.removeItem(SIDE_KEY);
        } catch {}
      });
    }

    function legend() {
      const box = $(".tr-legend-list");
      for (const l of data.lines.values()) {
        if (l.express || l.id === "OL") continue;
        const row = h("button", "tr-legend-row");
        row.type = "button";
        row.dataset.id = l.id;
        row.title = "在圖上只看這條線(再點一次取消)";
        const ends = l.id === "O" ? `${l.st[0].name} — ${l.st.at(-1).name} / 蘆洲` : `${l.st[0].name} — ${l.st.at(-1).name}`;
        row.append(chip(l), h("span", null, ends));
        row.addEventListener("click", () => {
          pop.hidden = true;
          pickLine(showLine === l.id ? null : l.id);
        });
        box.append(row);
      }
    }

    /** 只看某一條線(null: 取消); draw = false 時只改狀態, 由呼叫的人重畫 */
    function pickLine(id, draw = true) {
      showLine = id;
      for (const r of root.querySelectorAll(".tr-legend-row")) r.classList.toggle("on", r.dataset.id === id);
      if (draw) drawRoute();
    }

    // ---- 欄位 ----
    function bindInput(input, which) {
      const apply = () => {
        const st = lookup(input.value);
        if (st) {
          input.value = st.name;
          input.classList.remove("bad");
          if ((which === "from" ? from : to) !== st) setEnd(which, st);
        } else if (input.value.trim()) {
          input.classList.add("bad");
        } else if ((which === "from" ? from : to) !== null) {
          input.classList.remove("bad");
          setEnd(which, null, { fromInput: true });
        }
      };
      input.addEventListener("change", apply);
      input.addEventListener("input", () => {
        input.classList.remove("bad");
        // 從清單選的: 馬上套用
        if (data && lookup(input.value) && [...dl.options].some((o) => o.value === input.value)) apply();
      });
      input.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        apply();
        if (which === "from" && !to) toIn.focus();
        else input.blur();
      });
    }
    bindInput(fromIn, "from");
    bindInput(toIn, "to");
    $(".tr-form").addEventListener("submit", (e) => e.preventDefault());
    $(".tr-swap").addEventListener("click", () => {
      [from, to] = [to, from];
      fromIn.value = from?.name || "";
      toIn.value = to?.name || "";
      fromIn.classList.remove("bad");
      toIn.classList.remove("bad");
      save();
      paintMarks();
      plan();
    });
    $(".tr-clear").addEventListener("click", () => {
      from = to = null;
      fromIn.value = toIn.value = "";
      fromIn.classList.remove("bad");
      toIn.classList.remove("bad");
      save();
      paintMarks();
      plan();
      pop.hidden = true;
      if (view) home();
    });
    $(".tr-near").addEventListener("click", () => {
      if (!navigator.geolocation) return msg("這個瀏覽器不能取得位置", true);
      msg("取得目前位置…");
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (closed || !data) return;
          const { latitude: la, longitude: lo } = pos.coords;
          const d2 = (s) => (s.lat - la) ** 2 + ((s.lng - lo) * Math.cos((la * Math.PI) / 180)) ** 2;
          const near = data.stations.reduce((a, s) => (d2(s) < d2(a) ? s : a));
          const km = Math.sqrt(d2(near)) * 111;
          if (km > 30) return msg(`離最近的車站(${near.name})有 ${Math.round(km)} 公里, 不在捷運範圍內`, true);
          setEnd("from", near);
          if (!to) msg(`最近的站: ${near.name}(約 ${km < 1 ? `${Math.round(km * 1000)} 公尺` : `${km.toFixed(1)} 公里`})`);
        },
        (err) => msg(err.code === 1 ? "沒有位置權限" : "取得位置失敗", true),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
      );
    });

    // ---- 開始 ----
    loadData().then(
      (d) => {
        if (closed) return;
        data = d;
        for (const [name, g] of d.groups) {
          const o = h("option");
          o.value = name;
          o.label = `${g.flatMap((s) => s.codes).join(" ")} ${g[0].en}`;
          dl.append(o);
        }
        legend();
        drawBase();
        home();
        let saved = {};
        try {
          saved = JSON.parse(localStorage.getItem(KEY) || "{}");
        } catch {}
        from = d.byName.get(saved.from) || null;
        to = d.byName.get(saved.to) || null;
        fromIn.value = from?.name || "";
        toIn.value = to?.name || "";
        paintMarks();
        plan();
      },
      (e) => msg(e.message, true),
    );

    // 下一班的「幾分後」跟著時間走
    const tick = setInterval(() => {
      for (const li of root.querySelectorAll(".tr-next")) if (li._trains) paintNext(li);
    }, 30000);

    return () => {
      clearInterval(tick);
      closed = true;
      ro.disconnect();
    };
  }

  return { mount, _route: route, _plans: plans, _prepare: prepare, _dirOf: dirOf, _fareOf: fareOf };
})();

if (typeof Apps !== "undefined") Apps.registerView("transit", TransitApp);
