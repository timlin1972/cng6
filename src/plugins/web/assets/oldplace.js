// cng6 古地名(PC 視窗與手機共用): 查舊時代的地名在今天的哪裡, 標在地圖上
//
// - 輸入地名(例如 涼州), 可以補充朝代或書名(例如 三國志), 按「查詢」; AI 查完再從 OpenStreetMap 抓邊界和河道
// - 區域(州、郡)畫出大約涵蓋的今天的行政區; 河川畫出河道; 城、關畫一個點
//   虛線是 AI 估的大約範圍或古河道
// - 同一個地名在不同朝代位置不同時, 每個時期一種顏色; 點左邊的時期, 地圖移過去
// - 下面是查過的紀錄; 「全部標在地圖上」把查過的都標出來(讀一本書時很好用)
"use strict";

const OldplaceApp = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const COLORS = ["#e0571f", "#2f7de1", "#1f9e5a", "#9b4dca", "#d4a10a", "#d6336c", "#138496", "#6c6f7a"];
  const RIVER = "#1d6fe0";
  const KIND = { region: "區域", river: "河川", point: "地點" };
  const ALL_KEY = "cng6.oldplace.all";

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

  async function api(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `錯誤 ${r.status}`);
    return j;
  }

  function mount(el, { device: kind = "pc" } = {}) {
    const mobile = kind === "mobile";
    const root = h("div", `gp-root ${mobile ? "gp-mobile" : "gp-pc"}`);
    root.innerHTML = `
      <div class="gp-mapwrap"><div class="gp-map"></div><div class="gp-map-note" hidden></div></div>
      <aside class="gp-side">
        <form class="gp-form">
          <div class="gp-row">
            <input class="gp-q" type="search" placeholder="古地名, 例如 涼州" maxlength="40" autocomplete="off" enterkeyhint="search">
            <button class="gp-btn gp-go" type="submit">查詢</button>
          </div>
          <input class="gp-hint" type="text" placeholder="補充(選填): 朝代、書名或上下文, 例如 三國志" maxlength="200" autocomplete="off">
        </form>
        <div class="gp-busy" hidden><span class="gp-spin"></span><span class="gp-busy-text"></span></div>
        <div class="gp-err" hidden></div>
        <section class="gp-result" hidden></section>
        <section class="gp-hist">
          <div class="gp-hist-head">
            <b>查過的</b>
            <label class="gp-all-wrap"><input type="checkbox" class="gp-all"> 全部標在地圖上</label>
            <button class="gp-link gp-clear" type="button">清除</button>
          </div>
          <div class="gp-hist-list"></div>
        </section>
      </aside>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    let entries = [];
    let current = null;
    let showAll = false;
    try {
      showAll = localStorage.getItem(ALL_KEY) === "1";
    } catch {}
    $(".gp-all").checked = showAll;
    let closed = false;
    let busy = false;

    // ---- 地圖 ----
    let map = null;
    let layer = null;
    /** 每個時期的圖層(點左邊的時期時移過去) */
    let spotLayers = [];
    const mapReady = loadLeaflet()
      .then((L) => {
        if (closed) return;
        map = L.map($(".gp-map"), { zoomControl: !mobile, worldCopyJump: true });
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 18,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        }).addTo(map);
        layer = L.layerGroup().addTo(map);
        map.setView([34.5, 108.9], 5);
        new ResizeObserver(() => map && map.invalidateSize()).observe($(".gp-map"));
      })
      .catch((e) => {
        const n = $(".gp-map-note");
        n.textContent = e.message;
        n.hidden = false;
      });

    function pin(L, color) {
      return L.divIcon({
        className: "gp-pin",
        html: `<span class="gp-dot" style="background:${color}"></span><span class="gp-tag"></span>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });
    }

    /** 畫一個時期: 形狀 + 位置點; 回傳圖層 */
    function drawSpot(L, s, color, label) {
      const g = L.featureGroup();
      for (const sh of s.shapes || []) {
        const dashed = sh.kind === "outline" || sh.kind === "course";
        const river = sh.kind === "river" || sh.kind === "course";
        const style = river
          ? { color: sh.kind === "river" ? RIVER : color, weight: 4, opacity: 0.85, dashArray: dashed ? "8 6" : null, fill: false }
          : { color, weight: dashed ? 2 : 1.5, opacity: 0.9, dashArray: dashed ? "6 5" : null, fillColor: color, fillOpacity: dashed ? 0.08 : 0.16 };
        const gj = L.geoJSON(sh.geo, { style, interactive: true });
        gj.bindTooltip(`${label}: ${sh.name}${dashed ? "(大約)" : ""}`, { sticky: true });
        g.addLayer(gj);
      }
      // 沒有形狀的區域: 用半徑畫大約範圍
      if (s.kind === "region" && !(s.shapes || []).length && s.radius_km > 0) {
        g.addLayer(L.circle([s.lat, s.lng], { radius: s.radius_km * 1000, color, weight: 1.5, dashArray: "6 5", fillColor: color, fillOpacity: 0.08 }));
      }
      const m = L.marker([s.lat, s.lng], { icon: pin(L, color), zIndexOffset: 1000 });
      m.on("add", () => {
        const t = m.getElement()?.querySelector(".gp-tag");
        if (t) t.textContent = label;
      });
      m.bindPopup(() => {
        const box = h("div", "gp-pop");
        box.append(h("b", null, `${s.name}${s.era ? ` · ${s.era}` : ""}`));
        if (s.seat) box.append(h("div", null, `治所: ${s.seat}`));
        if (s.modern) box.append(h("div", null, `今: ${s.modern}`));
        return box;
      });
      g.addLayer(m);
      return g;
    }

    async function paintMap(fit = true) {
      await mapReady;
      if (!map || closed) return;
      const L = window.L;
      layer.clearLayers();
      spotLayers = [];
      const all = L.featureGroup();
      if (showAll) {
        // 其他查過的: 只標第一個時期的點(灰色), 點了切過去
        for (const e of entries) {
          if (current && e.id === current.id) continue;
          const s = e.spots[0];
          if (!s) continue;
          const m = L.marker([s.lat, s.lng], { icon: pin(L, "#8e8e93"), opacity: 0.85 });
          m.on("add", () => {
            const t = m.getElement()?.querySelector(".gp-tag");
            if (t) t.textContent = e.q;
          });
          m.on("click", () => select(e));
          layer.addLayer(m);
          all.addLayer(L.marker([s.lat, s.lng]));
        }
      }
      if (current) {
        current.spots.forEach((s, i) => {
          const color = COLORS[i % COLORS.length];
          const label = current.spots.length > 1 ? `${s.name}(${s.era || i + 1})` : s.name;
          const g = drawSpot(L, s, color, label);
          spotLayers.push(g);
          layer.addLayer(g);
          all.addLayer(L.featureGroup(g.getLayers()));
        });
      }
      if (!fit) return;
      const target = current && spotLayers.length ? L.featureGroup(spotLayers.flatMap((g) => g.getLayers())) : all;
      const b = target.getLayers().length ? target.getBounds() : null;
      if (b && b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 9 });
    }

    function focusSpot(i) {
      const g = spotLayers[i];
      if (!g || !map) return;
      const b = g.getBounds();
      if (b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 10 });
      g.eachLayer((l) => l.openPopup && l.getPopup && l.getPopup() && l.openPopup());
      if (mobile) $(".gp-mapwrap").scrollIntoView({ behavior: "smooth", block: "start" });
    }

    // ---- 結果 ----
    function renderResult() {
      const box = $(".gp-result");
      box.hidden = !current;
      if (!current) return;
      const e = current;
      box.replaceChildren();
      const head = h("div", "gp-res-head");
      const title = h("h2", null, e.q);
      if (e.hint) title.append(h("small", null, e.hint));
      const acts = h("div", "gp-res-acts");
      const again = h("button", "gp-link", "重新查詢");
      again.type = "button";
      again.onclick = () => lookup(e.q, e.hint, true);
      const del = h("button", "gp-link danger", "刪除");
      del.type = "button";
      del.onclick = async () => {
        try {
          await api("DELETE", `/api/oldplace/${e.id}`);
          current = null;
          await refresh();
        } catch (err) {
          showErr(err.message);
        }
      };
      acts.append(again, del);
      head.append(title, acts);
      box.append(head);
      if (e.summary) box.append(h("p", "gp-summary", e.summary));
      if (!e.spots.length) box.append(h("p", "gp-none", "沒有找到可以標在地圖上的位置。"));
      e.spots.forEach((s, i) => {
        const card = h("button", "gp-spot");
        card.type = "button";
        card.style.setProperty("--c", COLORS[i % COLORS.length]);
        const top = h("div", "gp-spot-top");
        top.append(h("span", "gp-sw"), h("b", null, s.name));
        if (s.era) top.append(h("span", "gp-era", s.era));
        top.append(h("span", "gp-kind", KIND[s.kind] || "地點"));
        card.append(top);
        if (s.modern) card.append(h("div", "gp-modern", `今 ${s.modern}`));
        if (s.seat) card.append(h("div", "gp-line", `治所: ${s.seat}`));
        if (s.areas && s.areas.length) card.append(h("div", "gp-line", `大約涵蓋: ${s.areas.map((a) => a.split(",")[0]).join("、")}`));
        if (s.river) card.append(h("div", "gp-line", `今天的河: ${s.river}`));
        if (s.note) card.append(h("div", "gp-note", s.note));
        const approx = [];
        if (!s.snapped) approx.push("位置是 AI 估的");
        if ((s.shapes || []).some((x) => x.kind === "outline")) approx.push("範圍是大約輪廓");
        if ((s.shapes || []).some((x) => x.kind === "course")) approx.push("虛線是古河道");
        if (s.kind === "region" && !(s.shapes || []).length) approx.push("範圍是大約半徑");
        if (approx.length) card.append(h("div", "gp-approx", approx.join(" · ")));
        card.onclick = () => focusSpot(i);
        box.append(card);
      });
      if (e.related && e.related.length) {
        const rel = h("div", "gp-related");
        rel.append(h("span", null, "相關: "));
        for (const r of e.related) {
          const c = h("button", "gp-chip", r);
          c.type = "button";
          c.onclick = () => lookup(r, e.hint, false);
          rel.append(c);
        }
        box.append(rel);
      }
      if (e.warn) box.append(h("div", "gp-approx", e.warn));
    }

    function renderHist() {
      const list = $(".gp-hist-list");
      list.replaceChildren();
      $(".gp-clear").hidden = !entries.length;
      if (!entries.length) {
        list.append(h("div", "gp-empty", "還沒有查過。讀到不認得的古地名, 在上面輸入就會標在地圖上。"));
        return;
      }
      for (const e of entries) {
        const row = h("button", "gp-hrow" + (current && current.id === e.id ? " on" : ""));
        row.type = "button";
        row.append(h("b", null, e.q));
        const s = e.spots[0];
        row.append(h("span", null, s ? [s.era, s.modern].filter(Boolean).join(" · ") : "查不到"));
        row.onclick = () => select(e);
        list.append(row);
      }
    }

    function select(e) {
      current = e;
      renderResult();
      renderHist();
      paintMap();
      if (mobile) $(".gp-result").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function showErr(msg) {
      const x = $(".gp-err");
      x.textContent = msg || "";
      x.hidden = !msg;
    }

    async function refresh() {
      const j = await api("GET", "/api/oldplace");
      if (closed) return;
      entries = j.entries || [];
      if (current) current = entries.find((e) => e.id === current.id) || null;
      renderResult();
      renderHist();
      paintMap();
    }

    async function lookup(q, hint, force) {
      q = (q || "").trim();
      if (!q || busy) return;
      busy = true;
      $(".gp-q").value = q;
      $(".gp-hint").value = hint || "";
      showErr("");
      $(".gp-go").disabled = true;
      $(".gp-busy").hidden = false;
      $(".gp-busy-text").textContent = `查詢「${q}」… AI 查完還要抓邊界和河道, 大約 10~30 秒`;
      try {
        const e = await api("POST", "/api/oldplace", { q, hint: hint || "", force: !!force });
        if (closed) return;
        entries = [e, ...entries.filter((x) => x.id !== e.id && !(x.q === e.q && x.hint === e.hint))];
        select(e);
      } catch (err) {
        showErr(err.message);
      } finally {
        busy = false;
        $(".gp-go").disabled = false;
        $(".gp-busy").hidden = true;
      }
    }

    $(".gp-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      lookup($(".gp-q").value, $(".gp-hint").value.trim(), false);
      if (mobile) $(".gp-q").blur();
    });
    $(".gp-all").addEventListener("change", () => {
      showAll = $(".gp-all").checked;
      try {
        localStorage.setItem(ALL_KEY, showAll ? "1" : "0");
      } catch {}
      paintMap();
    });
    $(".gp-clear").addEventListener("click", async () => {
      if (!confirm("清除全部查過的古地名?")) return;
      try {
        await api("POST", "/api/oldplace/clear");
        current = null;
        await refresh();
      } catch (err) {
        showErr(err.message);
      }
    });

    refresh()
      .then(() => {
        if (!current && entries.length && !showAll) select(entries[0]);
      })
      .catch((e) => showErr(e.message));

    return () => {
      closed = true;
      if (map) map.remove();
      map = null;
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("oldplace", OldplaceApp);
