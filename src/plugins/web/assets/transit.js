// cng6 台北交通(PC 視窗與手機共用): 台北捷運、新北捷運(環狀線、輕軌、三鶯線)、桃園機場捷運的路線圖和路線規劃
//
// - 路線圖: 車站保持真實的相對位置(以台北車站為中心, 市區放大、郊區縮小), 可以縮放、拖動
//   (滾輪 / 兩指、拖曳、點兩下放大, 右上角 + − 和全圖); 站名太擠時先藏起來, 放大就會出現
// - 點車站可以設成起站或終站, 也可以在上面的欄位打站名、英文或站號(BL12)
// - 「最近的站」用目前位置找最近的車站當起站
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
  const WALK = {
    台北車站: { A: 8, R_BL: 4 },
    板橋: 5,
    頭前庄: 4,
    新北產業園區: 4,
    三重: 4,
    紅樹林: 5,
    大坪林: 4,
    忠孝復興: 5,
    南京復興: 5,
    中山: 4,
    古亭: 1,
    中正紀念堂: 1,
    西門: 1,
    東門: 2,
    松江南京: 2,
    忠孝新生: 2,
    民權西路: 2,
    頂埔: 4,
  };
  const SYS_NAME = { TRTC: "台北捷運", NTMC: "新北捷運", TYMC: "機場捷運" };
  // 新北捷運每條線最多多少錢(公告)
  const NTMC_CAP = { K: 25, LB: 35 };

  let dataP = null;
  function loadData() {
    if (!dataP) {
      dataP = fetch("/transit/data.json")
        .then((r) => {
          if (!r.ok) throw new Error(`無法讀取車站資料 (${r.status})`);
          return r.json();
        })
        .then(prepare);
      dataP.catch(() => (dataP = null));
    }
    return dataP;
  }

  /** 整理資料: 站號 → 車站, 每個車站經過哪些線 */
  function prepare(d) {
    const byCode = new Map();
    const byName = new Map();
    for (const s of d.stations) {
      s.lines = [];
      byName.set(s.name, s);
      for (const c of s.codes) byCode.set(c, s);
    }
    const lines = new Map();
    for (const l of d.lines) {
      l.st = l.stops.map((c) => byCode.get(c));
      lines.set(l.id, l);
      for (const s of l.st) if (!s.lines.includes(l)) s.lines.push(l);
    }
    const fareIdx = new Map(d.trtc.st.map((n, i) => [n, i]));
    return { ...d, byCode, byName, lines, fareIdx };
  }

  function walkMin(st, a, b) {
    if (a.fam === b.fam) return 0;
    const w = WALK[st.name];
    if (w == null) return WALK_DEFAULT;
    if (typeof w === "number") return w;
    if (a.fam === "A" || b.fam === "A") return w.A;
    return w.R_BL ?? WALK_DEFAULT;
  }

  /**
   * 找路線: 最短時間(含等車、轉乘), 每次轉乘再加 penalty 分鐘(用來找轉乘少的走法)
   * 回傳 {legs: [{line, from, to, i0, i1, min, stops}], ride, wait, walk, total, transfers} 或 null
   */
  function route(data, from, to, penalty = 0) {
    if (from === to) return null;
    // 節點: 「在某站、在某條線上」; key = 站名|線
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
    // 起點: 上車要等半個班距
    for (const l of from.lines) relax(`${from.name}|${l.id}`, l.hw / 2, null);
    let best = null;
    while (heap.length) {
      const [d, k] = pop();
      if (d > (dist.get(k) ?? Infinity)) continue;
      const [name, lid] = k.split("|");
      if (name === to.name) {
        best = k;
        break;
      }
      const st = data.byName.get(name);
      const l = data.lines.get(lid);
      // 坐到前一站 / 下一站(同一個站在一條線上只會出現一次)
      const i = l.st.indexOf(st);
      if (i > 0) relax(`${l.st[i - 1].name}|${lid}`, d + l.min[i - 1], { k, ride: true });
      if (i < l.st.length - 1) relax(`${l.st[i + 1].name}|${lid}`, d + l.min[i], { k, ride: true });
      // 換車: 走路 + 等半個班距
      for (const o of st.lines) {
        if (o === l) continue;
        relax(`${name}|${o.id}`, d + walkMin(st, l, o) + o.hw / 2 + penalty, { k, ride: false });
      }
    }
    if (!best) return null;
    // 走回去, 把連續坐同一條線的併成一段
    const path = [];
    for (let k = best; k; k = prev.get(k)?.k) path.unshift(k);
    const legs = [];
    let cur = null;
    for (let n = 0; n < path.length; n++) {
      const [name, lid] = path[n].split("|");
      const st = data.byName.get(name);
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
    const ride = real.reduce((a, g) => a + g.min, 0);
    let wait = real.length ? real[0].line.hw / 2 : 0;
    let walk = 0;
    for (let n = 1; n < real.length; n++) {
      walk += walkMin(real[n].from, real[n - 1].line, real[n].line);
      wait += real[n].line.hw / 2;
    }
    return { legs: real, ride, wait, walk, total: ride + wait + walk, transfers: real.length - 1 };
  }

  /** 幾種走法: 最快的, 再找轉乘少的(不同的才列) */
  function plans(data, from, to) {
    const out = [];
    const sig = (p) => p.legs.map((g) => `${g.line.id}:${g.from.name}>${g.to.name}`).join(",");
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

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const root = h("div", `tr-root ${mobile ? "tr-mobile" : "tr-pc"}`);
    root.innerHTML = `
      <div class="tr-mapwrap">
        <svg class="tr-map" xmlns="http://www.w3.org/2000/svg"><g class="tr-base"></g><g class="tr-hi"></g><g class="tr-st"></g><g class="tr-lb"></g></svg>
        <div class="tr-zoom">
          <button class="tr-ib tr-zin" type="button" title="放大">+</button>
          <button class="tr-ib tr-zout" type="button" title="縮小">−</button>
          <button class="tr-ib tr-zfit" type="button" title="全圖">⤢</button>
        </div>
        <div class="tr-pop" hidden></div>
      </div>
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
        <p class="tr-help">也可以在路線圖上點車站, 設成起站或終站; 圖可以縮放、拖動。<br>時間是估計值(含平均等車和轉乘走路)。票價是單程全票: 台北捷運是官方票價, 新北捷運(輕軌、三鶯線)是依費率估的; 不同系統分開算, 沒有算轉乘優惠。實際以車站公告為準。</p>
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
    let closed = false;
    // 路線圖
    const svg = $(".tr-map");
    const NS = "http://www.w3.org/2000/svg";
    const sv = (tag, attrs = {}) => {
      const e = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      return e;
    };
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
      const part = data.stations.filter((s) => s.name.includes(t) || s.en.toLowerCase().includes(lower));
      return part.length === 1 ? part[0] : null;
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
      if (from && to && from === to) {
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
        head.append(
          h("span", "tr-plan-tag", tag),
          h("b", "tr-plan-time", `約 ${fmtMin(p.total)}`),
          h("span", "tr-plan-sum", `${p.transfers ? `轉乘 ${p.transfers} 次` : "不用轉乘"} · ${stops} 站`),
          h("span", "tr-plan-fare", fareText(fareOf(data, p))),
        );
        const chips = h("span", "tr-plan-chips");
        for (const g of p.legs) chips.append(chip(g.line));
        head.append(chips);
        head.addEventListener("click", () => {
          chosen = n;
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

    function steps(p) {
      const ol = h("ol", "tr-steps");
      const stop = (st, cls) => {
        const li = h("li", `tr-stop ${cls}`);
        li.append(h("b", null, st.name), h("span", "tr-codes", st.codes.join(" ")));
        return li;
      };
      p.legs.forEach((g, n) => {
        if (n === 0) ol.append(stop(g.from, "first"));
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
        ol.append(ride);
        ol.append(stop(g.to, n === p.legs.length - 1 ? "last" : "mid"));
      });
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
      ol.append(fl);
      return ol;
    }

    // ---- 路線圖 ----
    const isXfer = (st) => new Set(st.lines.map((l) => l.fam)).size > 1;
    const isEnd = (st) => st.lines.some((l) => !l.express && (l.st[0] === st || l.st.at(-1) === st));
    const DIRS = [
      [1, 0],
      [-1, 0],
      [0, -1],
      [0, 1],
      [1, -1],
      [1, 1],
      [-1, -1],
      [-1, 1],
    ];

    function drawBase() {
      const drawn = new Set();
      for (const l of data.lines.values()) {
        if (l.express) continue;
        // 跟前面的線共用的區段只畫一次
        let run = [];
        const flush = () => {
          if (run.length > 1) {
            gBase.append(sv("polyline", { points: run.join(" "), stroke: l.color, class: "tr-line" }));
          }
          run = [];
        };
        for (let i = 0; i < l.st.length - 1; i++) {
          const a = l.st[i];
          const b = l.st[i + 1];
          const k = [a.name, b.name].sort().join("|");
          if (drawn.has(k)) {
            flush();
            continue;
          }
          drawn.add(k);
          if (!run.length) run.push(`${a.x},${a.y}`);
          run.push(`${b.x},${b.y}`);
        }
        flush();
      }
      for (const st of data.stations) {
        const c = sv("circle", { cx: st.x, cy: st.y, class: isXfer(st) ? "tr-sdot xfer" : "tr-sdot", stroke: isXfer(st) ? "#333" : st.lines[0].color });
        gSt.append(c);
        dots.set(st.name, c);
        const t = sv("text", { class: "tr-label" });
        t.textContent = st.name;
        gLb.append(t);
        labels.set(st.name, t);
      }
      const xs = data.stations.map((s) => s.x);
      const ys = data.stations.map((s) => s.y);
      full = { x: Math.min(...xs) - 30, y: Math.min(...ys) - 20, w: Math.max(...xs) - Math.min(...xs) + 60, h: Math.max(...ys) - Math.min(...ys) + 40 };
    }

    /** 每一個螢幕像素是多少路線圖單位 */
    const unit = () => view.w / Math.max(1, svg.clientWidth);

    /** 把 box(路線圖單位)放進畫面, 保持比例 */
    function fit(box, pad = 0.06) {
      const W = Math.max(1, svg.clientWidth);
      const H = Math.max(1, svg.clientHeight);
      let w = box.w * (1 + 2 * pad);
      let h = box.h * (1 + 2 * pad);
      if (w / h > W / H) h = (w * H) / W;
      else w = (h * W) / H;
      setView({ x: box.x + box.w / 2 - w / 2, y: box.y + box.h / 2 - h / 2, w, h });
    }

    function setView(v) {
      // 最多放大到一個站距佔半個畫面, 最小到全圖的 1.5 倍
      const W = Math.max(1, svg.clientWidth);
      const minW = 120;
      const maxW = full.w * 1.5;
      if (v.w < minW || v.w > maxW) {
        const nw = Math.min(maxW, Math.max(minW, v.w));
        const cx = v.x + v.w / 2;
        const cy = v.y + v.h / 2;
        v = { w: nw, h: (v.h * nw) / v.w, x: cx - nw / 2, y: cy - (v.h * nw) / v.w / 2 };
      }
      view = v;
      svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`);
      if (W > 1) paintSizes();
    }

    /** 站點和站名維持一樣的螢幕大小; 站名疊到的先藏起來(重要的站先放) */
    let sizeRaf = 0;
    function paintSizes() {
      if (sizeRaf) return;
      sizeRaf = requestAnimationFrame(() => {
        sizeRaf = 0;
        const u = unit();
        for (const [name, c] of dots) {
          const st = data.byName.get(name);
          const end = st === from || st === to;
          c.setAttribute("r", (end ? 7 : isXfer(st) ? 4.5 : 3.2) * u);
          c.setAttribute("stroke-width", (end ? 2.5 : isXfer(st) ? 2 : 1.5) * u);
        }
        const fs = (mobile ? 12 : 12) * u;
        const placed = [];
        const order = [...data.stations].sort((a, b) => rank(a) - rank(b));
        const vx0 = view.x;
        const vy0 = view.y;
        const vx1 = view.x + view.w;
        const vy1 = view.y + view.h;
        for (const st of order) {
          const t = labels.get(st.name);
          const [dx, dy] = DIRS[st.lp ?? 0];
          const w = st.name.length * fs * 1.02;
          const gap = 6 * u;
          const x = st.x + dx * gap;
          const y = st.y + dy * (gap + fs / 2) + fs * 0.36;
          const x0 = dx > 0 ? x : dx < 0 ? x - w : x - w / 2;
          const box = [x0, y - fs * 0.9, x0 + w, y + fs * 0.15];
          const must = st === from || st === to;
          const inView = box[2] > vx0 && box[0] < vx1 && box[3] > vy0 && box[1] < vy1;
          const clash = placed.some((b) => box[0] < b[2] && b[0] < box[2] && box[1] < b[3] && b[1] < box[3]);
          const show = inView && (must || !clash);
          t.style.display = show ? "" : "none";
          if (!show) continue;
          placed.push(box);
          t.setAttribute("x", x);
          t.setAttribute("y", y);
          t.setAttribute("font-size", fs);
          t.setAttribute("stroke-width", 3 * u);
          t.setAttribute("text-anchor", dx > 0 ? "start" : dx < 0 ? "end" : "middle");
          t.classList.toggle("end", must);
        }
        // 選的路線線寬跟著縮放
        for (const pl of gHi.querySelectorAll("polyline")) pl.setAttribute("stroke-width", Number(pl.dataset.w) * u);
      });
    }
    const rank = (st) => (st === from || st === to ? 0 : routeSt.has(st) ? 1 : isXfer(st) ? 2 : isEnd(st) ? 3 : 4);
    let routeSt = new Set();

    function paintMarks() {
      if (!view) return;
      for (const [name, c] of dots) {
        const st = data.byName.get(name);
        c.classList.toggle("from", st === from);
        c.classList.toggle("to", st === to);
      }
      paintSizes();
    }

    function drawRoute() {
      if (!view) return;
      gHi.replaceChildren();
      const p = found[chosen];
      gBase.classList.toggle("dim", !!p);
      gSt.classList.toggle("dim", !!p);
      routeSt = new Set();
      if (!p) return paintSizes();
      const pts = [];
      for (const g of p.legs) {
        const a = Math.min(g.i0, g.i1);
        const b = Math.max(g.i0, g.i1);
        // 直達車沒有每一站: 用普通車的站畫線
        const line = g.line.express ? data.lines.get("A") : g.line;
        const i0 = line.st.indexOf(g.line.st[a]);
        const i1 = line.st.indexOf(g.line.st[b]);
        const sts = line.st.slice(i0, i1 + 1);
        sts.forEach((s) => routeSt.add(s));
        const pt = sts.map((s) => `${s.x},${s.y}`).join(" ");
        const casing = sv("polyline", { points: pt, stroke: "#fff", class: "tr-hiline" });
        casing.dataset.w = 11;
        const line2 = sv("polyline", { points: pt, stroke: g.line.color, class: "tr-hiline" });
        line2.dataset.w = 7;
        gHi.append(casing, line2);
        pts.push(...sts);
      }
      for (const s of routeSt) dots.get(s.name)?.classList.add("on");
      for (const [name, c] of dots) if (!routeSt.has(data.byName.get(name))) c.classList.remove("on");
      const xs = pts.map((s) => s.x);
      const ys = pts.map((s) => s.y);
      const bx = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
      // 太小的路線不要放太大
      if (bx.w < 160 && bx.h < 120) {
        const cx = bx.x + bx.w / 2;
        const cy = bx.y + bx.h / 2;
        Object.assign(bx, { x: cx - 80, y: cy - 60, w: 160, h: 120 });
      }
      fit(bx, 0.12);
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
      pop.dataset.st = st.name;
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
      pop.style.top = `${py - ph - 14 > 6 ? py - ph - 14 : Math.min(H - ph - 6, py + 14)}px`;
    }

    // 縮放、拖動(滑鼠、觸控)
    function zoomAt(f, sx, sy) {
      const u = unit();
      const mx = view.x + sx * u;
      const my = view.y + sy * u;
      setView({ x: mx - (mx - view.x) / f, y: my - (my - view.y) / f, w: view.w / f, h: view.h / f });
      if (!pop.hidden) placePop(data.byName.get(pop.dataset.st));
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
      if (!pop.hidden) placePop(data.byName.get(pop.dataset.st));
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
      let bd = (18 * u) ** 2;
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

    function legend() {
      const box = $(".tr-legend-list");
      for (const l of data.lines.values()) {
        if (l.express || l.id === "OL") continue;
        const row = h("div", "tr-legend-row");
        row.append(chip(l), h("span", null, `${l.st[0].name} — ${l.st.at(-1).name}`));
        box.append(row);
      }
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
      if (view) fit(full, 0);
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
        for (const s of d.stations) {
          const o = h("option");
          o.value = s.name;
          o.label = `${s.codes.join(" ")} ${s.en}`;
          dl.append(o);
        }
        legend();
        drawBase();
        fit(full, 0);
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

    return () => {
      closed = true;
      ro.disconnect();
    };
  }

  return { mount, _route: route, _plans: plans, _prepare: prepare, _dirOf: dirOf, _fareOf: fareOf };
})();

if (typeof Apps !== "undefined") Apps.registerView("transit", TransitApp);
