// cng6 PC 版:「關於 cng6」視窗(按選單列左上角的 cng6 開啟)
//
// 上面是 logo 的 3D 動畫: 有厚度的「6」緩慢擺動, 下面的圈像控制旋鈕一樣轉,
// 外圍刻度跟著亮起來, 6 的尾巴週期性收回再重畫(一輪 8 秒)。
// 立體感用 CSS 3D: 同一個形狀的 SVG 疊很多層, 每層往後推一點點, 不用 3D 函式庫。
// 下面列出版本、設備與系統資訊。
"use strict";

const AboutApp = (() => {
  // logo 的幾何(viewBox 0 0 64 64, 和 icon.svg 一樣)
  const TAIL = "M41 10.5C28 11 19.5 22 19.5 38";
  const KX = 32; // 旋鈕中心
  const KY = 39;
  const LOOP = 8000; // 一輪的毫秒
  const SIX_LAYERS = 14; // 「6」的厚度層數
  const TILE_LAYERS = 8; // 底板的厚度層數
  const GAP = 1.15; // 每層間距(px)
  const TICKS = 25; // 刻度數(-135° ~ +135°)
  const TICK_R = 22.5;

  const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const clamp01 = (x) => Math.max(0, Math.min(1, x));

  /** 刻度(畫在底板正面) */
  function ticksSvg() {
    let s = "";
    for (let i = 0; i < TICKS; i++) {
      const a = ((-135 + (270 * i) / (TICKS - 1)) * Math.PI) / 180;
      const long = i % 6 === 0;
      const r1 = TICK_R - (long ? 3 : 1.8);
      const x1 = KX + Math.sin(a) * r1;
      const y1 = KY - Math.cos(a) * r1;
      const x2 = KX + Math.sin(a) * TICK_R;
      const y2 = KY - Math.cos(a) * TICK_R;
      s += `<line class="ab-tick" x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}"/>`;
    }
    return s;
  }

  /** 「6」的一層; front: 最前面那層(有中心點和旋鈕指示點) */
  function sixSvg(color, front) {
    return `<svg viewBox="0 0 64 64">
      <path class="ab-tail" d="${TAIL}" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round"/>
      <circle cx="${KX}" cy="${KY}" r="12.5" fill="none" stroke="${color}" stroke-width="7"/>
      ${
        front
          ? `<circle cx="${KX}" cy="${KY}" r="3.2" class="ab-dot"/>
             <g class="ab-knob"><circle cx="${KX}" cy="${KY - 12.5}" r="2" class="ab-pointer"/></g>`
          : ""
      }
    </svg>`;
  }

  function buildStage() {
    const stage = h("div", "ab-stage");
    const shadow = h("div", "ab-shadow");
    const obj = h("div", "ab-obj");
    // 底板: 後面幾層是深紫色的側面, 最前面是漸層正面 + 刻度
    for (let i = TILE_LAYERS; i >= 1; i--) {
      const l = h("div", "ab-layer ab-tile-side");
      l.style.transform = `translateZ(${-i * GAP}px)`;
      obj.appendChild(l);
    }
    const face = h("div", "ab-layer ab-tile");
    face.innerHTML = `<svg viewBox="0 0 64 64"><g class="ab-ticks">${ticksSvg()}</g></svg><div class="ab-sheen"></div>`;
    obj.appendChild(face);
    // 「6」: 從底板往前長出來, 越前面越亮, 最前面是白色
    for (let i = 1; i <= SIX_LAYERS; i++) {
      const front = i === SIX_LAYERS;
      const k = i / SIX_LAYERS;
      const c = front ? "#ffffff" : `hsl(232 30% ${Math.round(62 + 22 * k)}%)`;
      const l = h("div", "ab-layer ab-six" + (front ? " front" : ""));
      l.innerHTML = sixSvg(c, front);
      l.style.transform = `translateZ(${i * GAP}px)`;
      obj.appendChild(l);
    }
    stage.append(shadow, obj);
    return { stage, shadow, obj };
  }

  const fmtDur = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const hh = Math.floor((sec % 86400) / 3600);
    const mm = Math.floor((sec % 3600) / 60);
    if (d) return `${d} 天 ${hh} 小時`;
    if (hh) return `${hh} 小時 ${mm} 分`;
    return `${mm} 分`;
  };

  function mount(el) {
    el.classList.add("ab-root");
    const { stage, shadow, obj } = buildStage();
    const title = h("div", "ab-title", "cng6");
    const sub = h("div", "ab-sub", "Controller Next Generation Six");
    const ver = document.querySelector('meta[name="cng6-version"]')?.content || "";
    const verEl = h("div", "ab-ver", ver ? `版本 ${ver}` : "");
    const info = h("dl", "ab-info");
    el.append(stage, title, sub, verEl, info);

    // ---- 資訊 ----
    const rows = {};
    const row = (k, label) => {
      const dt = h("dt", "", label);
      const dd = h("dd", "", "…");
      info.append(dt, dd);
      rows[k] = dd;
    };
    row("device", "設備");
    row("host", "主機");
    row("os", "系統");
    row("cpu", "處理器");
    row("uptime", "已開機");
    row("run", "cng6 已執行");
    row("commit", "Commit");
    rows.device.textContent = document.querySelector("#menubar .device")?.textContent.trim() || "-";

    let base = null; // { uptime, run, at }
    const tickInfo = () => {
      if (!base) return;
      const dt = (Date.now() - base.at) / 1000;
      rows.uptime.textContent = fmtDur(base.uptime + dt);
      rows.run.textContent = fmtDur(base.run + dt);
    };
    fetch("/api/system")
      .then((r) => r.json())
      .then((j) => {
        const i = j.info || {};
        rows.host.textContent = i.host || "-";
        rows.os.textContent = [i.os, i.kernel, i.arch].filter(Boolean).join(" · ") || "-";
        rows.cpu.textContent = i.cpu ? `${i.cpu}${i.cores ? ` × ${i.cores}` : ""}` : "-";
        const last = (j.history || []).at(-1);
        if (last) {
          base = { uptime: last.uptime || 0, run: last.run || 0, at: Date.now() };
          tickInfo();
        } else {
          rows.uptime.textContent = rows.run.textContent = "-";
        }
      })
      .catch(() => {
        for (const k of ["host", "os", "cpu", "uptime", "run"]) rows[k].textContent = "-";
      });
    fetch("/api/update")
      .then((r) => r.json())
      .then((j) => {
        const c = j.running;
        rows.commit.textContent = c ? `${c.short}${j.running_dirty ? " (有未提交的修改)" : ""}` : "-";
        if (c) rows.commit.title = c.title;
      })
      .catch(() => (rows.commit.textContent = "-"));
    const infoTimer = setInterval(tickInfo, 30000);

    // ---- 動畫 ----
    const knob = obj.querySelector(".ab-knob");
    const dot = obj.querySelector(".ab-dot");
    const sheen = obj.querySelector(".ab-sheen");
    const ticks = [...obj.querySelectorAll(".ab-tick")];
    const tails = [...obj.querySelectorAll(".ab-tail")];
    const tailLen = tails[0].getTotalLength();
    for (const t of tails) t.style.strokeDasharray = `${tailLen} ${tailLen}`;

    const win = el.closest(".window");
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    // 電子紙風格沒有動畫
    const still = () => reduce.matches || document.documentElement.dataset.skin === "eink";

    let litCount = -1;
    function render(ms) {
      const t = (ms % LOOP) / LOOP; // 0..1
      // 擺動: 左右轉、上下微傾; 影子跟著移動
      const ry = 26 * Math.sin(2 * Math.PI * t);
      const rx = 12 + 5 * Math.sin(4 * Math.PI * t + 0.6);
      const bob = 5 * Math.sin(4 * Math.PI * t);
      obj.style.transform = `translateY(${bob}px) rotateX(${rx}deg) rotateY(${ry}deg)`;
      shadow.style.transform = `translateX(${ry * 0.8}px) scale(${1 - bob / 60}, 1)`;
      shadow.style.opacity = String(0.55 - bob / 40);
      // 反光: 跟著轉的角度滑過正面
      sheen.style.backgroundPosition = `${50 - ry * 2.2}% 0`;
      // 旋鈕: 前 4.5 秒慢慢轉到底, 接著 2.5 秒轉回來, 最後停一下
      const level = t < 0.56 ? ease(t / 0.56) : t < 0.875 ? 1 - ease((t - 0.56) / 0.315) : 0;
      knob.style.transform = `rotate(${-135 + 270 * level}deg)`;
      const lit = Math.round(level * (TICKS - 1));
      if (lit !== litCount) {
        litCount = lit;
        ticks.forEach((tk, i) => tk.classList.toggle("on", i <= lit));
      }
      // 尾巴: 旋鈕回到底時收回, 再一筆畫出來
      const tail = t < 0.875 ? 0 : t < 0.93 ? ease((t - 0.875) / 0.055) : 1 - ease(clamp01((t - 0.93) / 0.07));
      const off = String(tailLen * tail);
      for (const p of tails) p.style.strokeDashoffset = off;
      // 中心點呼吸
      dot.style.opacity = String(0.65 + 0.35 * Math.sin(2 * Math.PI * t * 4) ** 2);
    }

    let raf = 0;
    let t0 = performance.now();
    let paused = 0; // 暫停時累計的時間, 恢復後接著動
    let pauseAt = 0;
    const frame = (now) => {
      raf = requestAnimationFrame(frame);
      // 視窗縮小時不畫
      if (win?.classList.contains("minimized")) {
        if (!pauseAt) pauseAt = now;
        return;
      }
      if (pauseAt) {
        paused += now - pauseAt;
        pauseAt = 0;
      }
      if (still()) {
        render(LOOP * 0.42); // 靜止畫面: 稍微側一點、刻度亮到一半多
        return;
      }
      render(now - t0 - paused);
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      clearInterval(infoTimer);
    };
  }

  return { mount };
})();
