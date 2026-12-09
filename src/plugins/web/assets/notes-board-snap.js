// 畫完停住: 拉直成直線, 畫一圈停住變成方框或圓
// (從 notes-board.js 的 create() 拆出來; ctx 是 create 裡的常數與函式, S 是 create 裡會變的狀態)
"use strict";

const BoardSnap = (ctx, S) => {
  const { isShape, segDist } = NotesBoardModel;
  const { local, redraw, view } = ctx;
  let snapT = 0;
  let snapAt = null; // 最後一次有動的位置(螢幕)
  function armSnap(e) {
    const [sx, sy] = local(e);
    if (snapAt && Math.hypot(sx - snapAt[0], sy - snapAt[1]) < 5) return;
    snapAt = [sx, sy];
    clearTimeout(snapT);
    snapT = setTimeout(trySnap, 550);
  }
  function stopSnap() {
    clearTimeout(snapT);
    snapAt = null;
  }
  function trySnap() {
    if (!S.live || S.live.snap || isShape(S.live)) return;
    const q = S.live.p;
    const n = q.length / 3;
    if (n < 4) return;
    const sx = q[0];
    const sy = q[1];
    const ex = q[(n - 1) * 3];
    const ey = q[(n - 1) * 3 + 1];
    let len = 0;
    let dev = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = q[i * 3];
      const y = q[i * 3 + 1];
      if (i) len += Math.hypot(x - q[i * 3 - 3], y - q[i * 3 - 2]);
      dev = Math.max(dev, segDist(x, y, sx, sy, ex, ey));
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
    if (len * view.s < 30) return;
    const d = Math.hypot(ex - sx, ey - sy);
    if (dev <= Math.max(8 / view.s, d * 0.08)) {
      // 直線: 只留頭尾兩點(舊版也看得懂)
      let pr = 0;
      for (let i = 0; i < n; i++) pr += q[i * 3 + 2];
      pr = Math.round(pr / n);
      S.live.p = [sx, sy, pr, ex, ey, pr];
      S.live.snap = "line";
    } else if (S.live.t === "pen" && d < len * 0.25) {
      // 一圈: 方框或圓, 看哪個比較像
      const w = x1 - x0;
      const hh = y1 - y0;
      const m = Math.min(w, hh);
      if (m * view.s < 16) return;
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      let ell = 0;
      let box = 0;
      for (let i = 0; i < n; i++) {
        const x = q[i * 3];
        const y = q[i * 3 + 1];
        ell += Math.abs(Math.hypot((x - cx) / (w / 2), (y - cy) / (hh / 2)) - 1) * ((w + hh) / 4);
        box += Math.min(Math.abs(x - x0), Math.abs(x - x1), Math.abs(y - y0), Math.abs(y - y1));
      }
      ell /= n;
      box /= n;
      if (Math.min(ell, box) > m * 0.12) return;
      S.live = {
        id: S.live.id,
        t: "shape",
        k: ell < box ? "ellipse" : "rect",
        l: S.live.l,
        g: S.live.g,
        c: S.live.c,
        w: S.live.w,
        a: [x0, y0, x1, y1],
        snap: "closed",
      };
    } else return;
    navigator.vibrate?.(8);
    redraw();
  }

  return { armSnap, stopSnap };
};
