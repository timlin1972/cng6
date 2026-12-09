// 圖示裁切: 拖動移位, 兩指/滾輪/拉桿縮放, 框外變暗, 下面有實際大小的預覽
// (從 assets.js 的 mount() 拆出來; ctx 是 mount 裡的常數與函式)
"use strict";

const AssetsCrop = (ctx) => {
  const { h } = AssetsUtil;
  const { inp, modal, toast } = ctx;
  const ICON_OUT = 256;
  function cropIcon(file, card) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onerror = () => {
        URL.revokeObjectURL(url);
        toast("讀不到這張圖片", false);
        resolve(null);
      };
      img.onload = () => open();
      img.src = url;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        resolve(v);
      };
      function open() {
        const iw = img.naturalWidth,
          ih = img.naturalHeight;
        const body = h("div", "at-crop");
        const stage = h("div", "at-crop-stage");
        const pic = img;
        pic.className = "at-crop-img";
        pic.draggable = false;
        const frame = h("div", "at-crop-frame" + (card ? " card" : ""));
        stage.append(pic, frame);
        const zoom = inp("range", "", { min: "0", max: "1000", step: "1" });
        const zrow = h("div", "at-crop-zoom");
        zrow.append(h("span", null, "−"), zoom, h("span", null, "+"));
        // 背景: 圖片沒蓋到的地方(透明的 PNG 或縮小時)
        let bg = "#ffffff";
        const bgs = h("div", "at-crop-bgs");
        bgs.append(h("span", null, "背景"));
        for (const [c, label] of [
          ["#ffffff", "白"],
          ["#000000", "黑"],
          ["", "透明"],
        ]) {
          const b = h("button", "at-crop-bg" + (c === bg ? " on" : ""), label);
          b.type = "button";
          b.onclick = () => {
            bg = c;
            bgs.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
            draw();
          };
          bgs.append(b);
        }
        const prev = h("div", "at-crop-prev");
        const big = h("canvas", "at-crop-big" + (card ? " card" : ""));
        const row = h("div", "at-crop-row");
        const small = h("canvas", "at-acc-ico img" + (card ? " card" : ""));
        const rowText = h("div", "at-crop-rowtext");
        rowText.append(h("b", null, "實際大小"), h("small", null, "帳戶清單裡看起來的樣子"));
        row.append(small, rowText);
        prev.append(big, row);
        body.append(stage, zrow, bgs, prev);
        const m = modal("調整圖示", body, [
          { text: "取消", cls: "ghost", run: () => finish(null) },
          { text: "重設", cls: "ghost", run: () => (reset(), false) },
          {
            text: "使用",
            run: async () => {
              const c = document.createElement("canvas");
              c.width = c.height = ICON_OUT;
              paint(c);
              const blob = await new Promise((r) => c.toBlob(r, "image/png"));
              if (!blob) throw new Error("無法產生圖示");
              finish(blob);
            },
          },
        ]);
        m.bg.classList.add("at-crop-modal");
        // 點到外面關掉也算取消
        const obs = new MutationObserver(() => !m.bg.isConnected && (obs.disconnect(), finish(null)));
        obs.observe(m.bg.parentNode, { childList: true });

        // 狀態: s = 圖片 1px 在畫面上幾 px; x, y = 圖片左上角相對裁切框左上角(畫面 px)
        let F = 0,
          P = 0,
          s = 1,
          x = 0,
          y = 0,
          sMin = 0.1,
          sMax = 10;
        function layout() {
          const W = stage.clientWidth;
          P = Math.round(W * 0.1);
          F = W - 2 * P;
        }
        function reset() {
          layout();
          // 一開始整張圖放得進框裡
          s = Math.min(F / iw, F / ih);
          const cover = Math.max(F / iw, F / ih);
          sMin = s * 0.5;
          sMax = Math.max(cover * 8, s * 8);
          x = (F - iw * s) / 2;
          y = (F - ih * s) / 2;
          apply();
        }
        // 拉桿用對數刻度, 放大縮小的手感比較平均
        const toSlider = (v) => Math.round((Math.log(v / sMin) / Math.log(sMax / sMin)) * 1000);
        const fromSlider = (t) => sMin * Math.pow(sMax / sMin, t / 1000);
        function zoomAt(ns, px, py) {
          ns = Math.min(sMax, Math.max(sMin, ns));
          x = px - ((px - x) * ns) / s;
          y = py - ((py - y) * ns) / s;
          s = ns;
        }
        // 圖片至少要有一部分留在框裡
        function clamp() {
          const w = iw * s,
            hh = ih * s,
            keep = Math.min(F * 0.25, w, hh);
          x = Math.min(F - keep, Math.max(keep - w, x));
          y = Math.min(F - keep, Math.max(keep - hh, y));
        }
        let raf = 0;
        function apply() {
          clamp();
          pic.style.transform = `translate(${P + x}px, ${P + y}px) scale(${s})`;
          zoom.value = toSlider(s);
          if (!raf) raf = requestAnimationFrame(() => ((raf = 0), draw()));
        }
        function paint(c) {
          const ctx = c.getContext("2d");
          const k = c.width / F;
          ctx.clearRect(0, 0, c.width, c.height);
          if (bg) {
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, c.width, c.height);
          }
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, x * k, y * k, iw * s * k, ih * s * k);
        }
        function draw() {
          const dpr = window.devicePixelRatio || 1;
          for (const [c, size] of [
            [big, 88],
            [small, 38],
          ]) {
            c.width = c.height = Math.round(size * dpr);
            paint(c);
          }
        }
        zoom.oninput = () => {
          zoomAt(fromSlider(Number(zoom.value)), F / 2, F / 2);
          apply();
        };
        // 拖動與兩指縮放
        const pts = new Map();
        let last = null;
        const local = (e) => {
          const r = stage.getBoundingClientRect();
          return { x: e.clientX - r.left - P, y: e.clientY - r.top - P };
        };
        const gesture = () => {
          const v = [...pts.values()];
          if (v.length === 1) return { x: v[0].x, y: v[0].y, d: 0 };
          return { x: (v[0].x + v[1].x) / 2, y: (v[0].y + v[1].y) / 2, d: Math.hypot(v[0].x - v[1].x, v[0].y - v[1].y) };
        };
        stage.addEventListener("pointerdown", (e) => {
          stage.setPointerCapture(e.pointerId);
          pts.set(e.pointerId, local(e));
          last = gesture();
        });
        stage.addEventListener("pointermove", (e) => {
          if (!pts.has(e.pointerId)) return;
          pts.set(e.pointerId, local(e));
          const g = gesture();
          if (last && pts.size <= 2) {
            if (g.d && last.d) zoomAt((s * g.d) / last.d, g.x, g.y);
            x += g.x - last.x;
            y += g.y - last.y;
            apply();
          }
          last = g;
        });
        const up = (e) => {
          pts.delete(e.pointerId);
          last = pts.size ? gesture() : null;
        };
        stage.addEventListener("pointerup", up);
        stage.addEventListener("pointercancel", up);
        stage.addEventListener(
          "wheel",
          (e) => {
            e.preventDefault();
            const p = local(e);
            zoomAt(s * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
            apply();
          },
          { passive: false },
        );
        requestAnimationFrame(reset);
      }
    });
  }
  function pickImage() {
    return new Promise((resolve) => {
      const f = h("input");
      f.type = "file";
      f.accept = "image/*";
      f.onchange = () => resolve(f.files[0] || null);
      f.click();
    });
  }

  return { cropIcon, pickImage };
};
