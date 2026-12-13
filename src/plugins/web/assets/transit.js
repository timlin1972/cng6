// cng6 台北交通(PC 視窗與手機共用): 台北捷運、新北捷運(環狀線、輕軌)、桃園機場捷運的地圖和路線規劃
//
// - 地圖上畫出每條線和車站; 點車站可以設成起站或終站, 也可以在上面的欄位打站名、英文或站號(BL12)
// - 「最近的站」用目前位置找最近的車站當起站
// - 路線: 找最快的走法(含平均等車和轉乘走路), 也列出轉乘比較少的走法; 點一個走法, 地圖只亮那條
// - 時間是估計值(每條線全程時間依站距分配 + 平均等車), 不是時刻表; 機捷有直達車和普通車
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
  };

  let leafletP = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletP) {
      leafletP = new Promise((ok, fail) => {
        const css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = "/photos/leaflet/leaflet.css";
        document.head.append(css);
        const s = document.createElement("script");
        s.src = "/photos/leaflet/leaflet.js";
        s.onload = () => ok(window.L);
        s.onerror = () => {
          leafletP = null;
          fail(new Error("無法載入地圖"));
        };
        document.head.append(s);
      });
    }
    return leafletP;
  }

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
    return { ...d, byCode, byName, lines };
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
      <div class="tr-mapwrap"><div class="tr-map"></div><div class="tr-note" hidden></div></div>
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
        <p class="tr-help">也可以在地圖上點車站, 設成起站或終站。<br>時間是估計值(含平均等車和轉乘走路), 實際以車站公告為準。</p>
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
    let map = null;
    let L = null;
    let base = null; // 所有線和車站
    let hi = null; // 選的路線
    const baseLines = [];
    const marks = new Map(); // 站名 → circleMarker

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
      return ol;
    }

    // ---- 地圖 ----
    function drawBase() {
      base = L.layerGroup().addTo(map);
      const drawn = new Set();
      for (const l of data.lines.values()) {
        if (l.express) continue;
        // 跟前面的線共用的區段只畫一次
        let run = [];
        const flush = () => {
          if (run.length > 1) baseLines.push(L.polyline(run, { color: l.color, weight: 5, opacity: 0.9, interactive: false }).addTo(base));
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
          if (!run.length) run.push([a.lat, a.lng]);
          run.push([b.lat, b.lng]);
        }
        flush();
      }
      for (const s of data.stations) {
        const xfer = new Set(s.lines.map((l) => l.fam)).size > 1;
        const m = L.circleMarker([s.lat, s.lng], {
          radius: xfer ? 6 : 4.5,
          color: xfer ? "#333" : s.lines[0].color,
          weight: xfer ? 2.5 : 2,
          fillColor: "#fff",
          fillOpacity: 1,
        }).addTo(base);
        m.bindTooltip(`${s.name} ${s.codes.join(" ")}`, { direction: "top", offset: [0, -4] });
        m.on("click", () => stationPopup(s, m));
        marks.set(s.name, m);
      }
    }

    function stationPopup(s, m) {
      const box = h("div", "tr-pop");
      box.append(h("b", null, s.name), h("div", "tr-pop-en", `${s.en} · ${s.codes.join(" ")}`));
      const chips = h("div", "tr-pop-lines");
      for (const l of s.lines) if (!l.express) chips.append(chip(l));
      box.append(chips);
      const btns = h("div", "tr-pop-btns");
      const a = h("button", "tr-btn from", "設為起站");
      const b = h("button", "tr-btn to", "設為終站");
      a.type = b.type = "button";
      a.addEventListener("click", () => {
        map.closePopup();
        setEnd("from", s);
      });
      b.addEventListener("click", () => {
        map.closePopup();
        setEnd("to", s);
      });
      btns.append(a, b);
      box.append(btns);
      m.unbindPopup();
      m.bindPopup(box, { closeButton: false, offset: [0, -2] }).openPopup();
    }

    function paintMarks() {
      if (!map) return;
      for (const [name, m] of marks) {
        const s = data.byName.get(name);
        const end = s === from ? "#1f9e5a" : s === to ? "#d03b3b" : null;
        const xfer = new Set(s.lines.map((l) => l.fam)).size > 1;
        m.setStyle(
          end
            ? { radius: 9, color: "#fff", weight: 3, fillColor: end, fillOpacity: 1 }
            : { radius: xfer ? 6 : 4.5, color: xfer ? "#333" : s.lines[0].color, weight: xfer ? 2.5 : 2, fillColor: "#fff", fillOpacity: 1 },
        );
        if (end) m.bringToFront();
        if (end) {
          m.unbindTooltip();
          m.bindTooltip(`${s === from ? "起" : "終"} ${s.name}`, { permanent: true, direction: "auto", offset: [0, 0], className: "tr-endtip" });
        } else if (m.getTooltip()?.options.permanent) {
          m.unbindTooltip();
          m.bindTooltip(`${s.name} ${s.codes.join(" ")}`, { direction: "top", offset: [0, -4] });
        }
      }
    }

    function drawRoute() {
      if (!map) return;
      hi?.remove();
      hi = null;
      const p = found[chosen];
      // 有路線時其他線淡一點
      for (const pl of baseLines) pl.setStyle({ opacity: p ? 0.3 : 0.9 });
      if (!p) return;
      hi = L.layerGroup().addTo(map);
      const pts = [];
      for (const g of p.legs) {
        const a = Math.min(g.i0, g.i1);
        const b = Math.max(g.i0, g.i1);
        // 直達車沒有每一站: 用普通車的站畫線
        let line = g.line;
        if (line.express) line = data.lines.get("A");
        const i0 = line.st.indexOf(g.line.st[a]);
        const i1 = line.st.indexOf(g.line.st[b]);
        const ll = line.st.slice(i0, i1 + 1).map((s) => [s.lat, s.lng]);
        L.polyline(ll, { color: "#fff", weight: 11, opacity: 0.95, interactive: false }).addTo(hi);
        L.polyline(ll, { color: g.line.color, weight: 7, opacity: 1, interactive: false }).addTo(hi);
        pts.push(...ll);
      }
      // 車站點要在路線上面
      for (const m of marks.values()) m.bringToFront();
      for (const s of [from, to]) marks.get(s.name)?.bringToFront();
      map.fitBounds(L.latLngBounds(pts), { padding: mobile ? [40, 40] : [60, 60], maxZoom: 15 });
    }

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
      if (map) map.fitBounds(L.latLngBounds(data.stations.map((s) => [s.lat, s.lng])), { padding: [20, 20] });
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
    Promise.all([loadData(), loadLeaflet().catch((e) => e)]).then(
      ([d, Lx]) => {
        if (closed) return;
        data = d;
        for (const s of d.stations) {
          const o = h("option");
          o.value = s.name;
          o.label = `${s.codes.join(" ")} ${s.en}`;
          dl.append(o);
        }
        legend();
        if (Lx instanceof Error) {
          const n = $(".tr-note");
          n.textContent = Lx.message;
          n.hidden = false;
        } else {
          L = Lx;
          map = L.map($(".tr-map"), { zoomControl: !mobile, minZoom: 9 });
          L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
            maxZoom: 18,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · 車站: Wikidata',
          }).addTo(map);
          map.fitBounds(L.latLngBounds(d.stations.map((s) => [s.lat, s.lng])), { padding: [20, 20] });
          drawBase();
          new ResizeObserver(() => map && map.invalidateSize()).observe($(".tr-map"));
        }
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
      map?.remove();
    };
  }

  return { mount, _route: route, _plans: plans, _prepare: prepare, _dirOf: dirOf };
})();

if (typeof Apps !== "undefined") Apps.registerView("transit", TransitApp);
