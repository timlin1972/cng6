// cng6 文件掃描: 用手機相機拍文件或證件, 自動找出四邊, 拉正成完整的文件照片(像 Microsoft Lens)
//
// - 拍攝: 相機畫面上即時標出偵測到的四邊(每 0.2 秒偵測一次縮小的畫面)
// - 調整: 拍下後可以拖四個角微調(拖的時候有放大鏡)
// - 拉正: 依四個角做透視轉換; 比例可以選自動 / A4 / 證件; 濾鏡: 原色、增強(去陰影、紙變白)、灰階、黑白
// - 多頁: 每拍一張加一頁; 分享、下載(一頁 JPEG, 多頁 PDF), 或傳到「互傳」
// - 全部在瀏覽器裡處理, 照片不會上傳(除非按「傳到互傳」或「存到文件歸檔」)
//
// 偵測四邊(detectQuad): 模糊 → R、G、B 各自的 Sobel 邊緣取最強的(藍色證件放在咖啡色桌上, 灰階幾乎一樣亮) → 依邊緣方向投票的霍夫轉換找直線 →
// 兩組大致平行的線圍成的四邊形中, 四條邊上邊緣最完整(最弱的那條邊最要緊)、面積夠大,
// 而且邊到角落就停了的那個(延長線上還有邊緣的, 多半是桌緣、墊子這些背景的長線湊出來的角)
"use strict";

const DocScan = (() => {
  // ================================================================ 影像處理(純函式, 測試也用)

  /** RGBA → 灰階 */
  function toGray(rgba, w, h) {
    const g = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    return g;
  }

  /** 方框模糊(半徑 r), 做兩次接近高斯 */
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    const n = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0;
      const row = y * w;
      for (let x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = s / n;
        s += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / n;
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  /** RGBA 的一個通道 */
  function channel(rgba, w, h, c) {
    const out = new Uint8ClampedArray(w * h);
    for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + c];
    return out;
  }

  /**
   * 邊緣: 每個通道各算 Sobel, 取最強的通道的強度與方向; 只留沿著梯度方向的最大值(細線), 強度取前面的一部分
   * planes: 灰階或 R、G、B 各一個平面
   * 回傳 {edge: Uint8Array(0/1), angle: Float32Array(梯度方向, 弧度)}
   */
  function edges(planes, w, h) {
    const mag = new Float32Array(w * h);
    const ang = new Float32Array(w * h);
    for (const plane of planes) {
      const b = boxBlur(boxBlur(plane, w, h, 1), w, h, 1);
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const gx = b[i - w + 1] + 2 * b[i + 1] + b[i + w + 1] - b[i - w - 1] - 2 * b[i - 1] - b[i + w - 1];
          const gy = b[i + w - 1] + 2 * b[i + w] + b[i + w + 1] - b[i - w - 1] - 2 * b[i - w] - b[i - w + 1];
          const m = Math.hypot(gx, gy);
          if (m > mag[i]) {
            mag[i] = m;
            ang[i] = Math.atan2(gy, gx);
          }
        }
      }
    }
    // 門檻: 強度的第 85 百分位, 至少 20(太平的畫面不要硬找)
    const sample = [];
    for (let i = 0; i < mag.length; i += 7) sample.push(mag[i]);
    sample.sort((a, c) => a - c);
    const thr = Math.max(20, sample[Math.floor(sample.length * 0.85)] || 0);
    const edge = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const m = mag[i];
        if (m < thr) continue;
        // 沿梯度方向的兩個鄰居
        const a = ang[i];
        const dx = Math.round(Math.cos(a));
        const dy = Math.round(Math.sin(a));
        if (m >= mag[i + dy * w + dx] && m >= mag[i - dy * w - dx]) edge[i] = 1;
      }
    }
    return { edge, angle: ang };
  }

  /** 邊緣加粗 r 像素(算「邊上有多少邊緣」時容許一點偏差) */
  function dilate(edge, w, h, r) {
    const tmp = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!edge[y * w + x]) continue;
        for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) tmp[y * w + k] = 1;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        if (!tmp[y * w + x]) continue;
        for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) out[k * w + x] = 1;
      }
    }
    return out;
  }

  const TH = 180; // 霍夫的角度格數(1 度一格)

  /** 霍夫轉換: 每個邊緣點只投給自己梯度方向附近的角度; 回傳前幾強的線 [{rho, theta, votes}] */
  function houghLines(edge, angle, w, h, max = 16) {
    const diag = Math.ceil(Math.hypot(w, h));
    const R = 2 * diag + 1;
    const acc = new Uint16Array(TH * R);
    const cos = new Float32Array(TH);
    const sin = new Float32Array(TH);
    for (let t = 0; t < TH; t++) {
      cos[t] = Math.cos((t * Math.PI) / TH);
      sin[t] = Math.sin((t * Math.PI) / TH);
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!edge[i]) continue;
        // 直線的法線方向就是梯度方向(0~180 度)
        let t0 = Math.round((((angle[i] % Math.PI) + Math.PI) % Math.PI) * (TH / Math.PI));
        for (let d = -4; d <= 4; d++) {
          const t = (t0 + d + TH) % TH;
          const r = Math.round(x * cos[t] + y * sin[t]) + diag;
          acc[t * R + r]++;
        }
      }
    }
    // 區域最大值(角度 ±6 度、距離 ±8 像素)
    const minVotes = Math.max(12, Math.min(w, h) * 0.18);
    const peaks = [];
    for (let t = 0; t < TH; t++) {
      for (let r = 0; r < R; r++) {
        const v = acc[t * R + r];
        if (v < minVotes) continue;
        let best = true;
        for (let dt = -6; dt <= 6 && best; dt++) {
          // 角度繞一圈時 rho 變號
          let tt = t + dt;
          let rr0 = r;
          if (tt < 0) {
            tt += TH;
            rr0 = 2 * diag - r;
          } else if (tt >= TH) {
            tt -= TH;
            rr0 = 2 * diag - r;
          }
          for (let dr = -8; dr <= 8; dr++) {
            const rr = rr0 + dr;
            if (rr < 0 || rr >= R || (dt === 0 && dr === 0)) continue;
            const u = acc[tt * R + rr];
            if (u > v || (u === v && (dt < 0 || (dt === 0 && dr < 0)))) {
              best = false;
              break;
            }
          }
        }
        if (best) peaks.push({ rho: r - diag, theta: (t * Math.PI) / TH, votes: v });
      }
    }
    peaks.sort((a, b) => b.votes - a.votes);
    return peaks.slice(0, max);
  }

  /** 兩條線(rho, theta)的交點 */
  function intersect(a, b) {
    const ca = Math.cos(a.theta);
    const sa = Math.sin(a.theta);
    const cb = Math.cos(b.theta);
    const sb = Math.sin(b.theta);
    const det = ca * sb - sa * cb;
    if (Math.abs(det) < 1e-6) return null;
    return [(a.rho * sb - b.rho * sa) / det, (ca * b.rho - cb * a.rho) / det];
  }

  /** 兩條線的夾角(0~90 度) */
  function angleBetween(a, b) {
    let d = Math.abs(a.theta - b.theta) % Math.PI;
    if (d > Math.PI / 2) d = Math.PI - d;
    return (d * 180) / Math.PI;
  }

  function polyArea(p) {
    let s = 0;
    for (let i = 0; i < p.length; i++) {
      const [x1, y1] = p[i];
      const [x2, y2] = p[(i + 1) % p.length];
      s += x1 * y2 - x2 * y1;
    }
    return Math.abs(s) / 2;
  }

  /** 四個點排成 左上、右上、右下、左下(順時針) */
  function orderQuad(pts) {
    const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
    const cy = pts.reduce((s, p) => s + p[1], 0) / 4;
    const byAngle = [...pts].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    // 從 x+y 最小的開始(左上)
    let k = 0;
    for (let i = 1; i < 4; i++) if (byAngle[i][0] + byAngle[i][1] < byAngle[k][0] + byAngle[k][1]) k = i;
    return [0, 1, 2, 3].map((i) => byAngle[(k + i) % 4]);
  }

  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = q[i];
      const [x2, y2] = q[(i + 1) % 4];
      const [x3, y3] = q[(i + 2) % 4];
      const c = (x2 - x1) * (y3 - y2) - (y2 - y1) * (x3 - x2);
      if (Math.abs(c) < 1e-9) return false;
      const s = Math.sign(c);
      if (sign && s !== sign) return false;
      sign = s;
    }
    return true;
  }

  /** 一條邊上有邊緣的比例(在加粗的邊緣圖上取樣); 一半以上在畫面外時: 回傳 outside(預設 0) */
  function support(thick, w, h, a, b, outside = 0) {
    const n = Math.max(8, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 3));
    let hit = 0;
    let all = 0;
    for (let i = 1; i < n; i++) {
      const x = Math.round(a[0] + ((b[0] - a[0]) * i) / n);
      const y = Math.round(a[1] + ((b[1] - a[1]) * i) / n);
      // 畫面外的部分不算(文件超出畫面時)
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      all++;
      hit += thick[y * w + x];
    }
    return all >= n * 0.5 ? hit / all : outside;
  }

  /**
   * 找文件的四邊: RGBA(建議長邊 300 左右) → {quad: [[x,y] 左上, 右上, 右下, 左下], score} 或 null
   */
  function detectQuad(rgba, w, h) {
    const { edge, angle } = edges([0, 1, 2].map((c) => channel(rgba, w, h, c)), w, h);
    const lines = houghLines(edge, angle, w, h, 20);
    if (lines.length < 4) return null;
    const thick = dilate(edge, w, h, 1);
    const minSide = Math.min(w, h);
    const margin = minSide * 0.08;
    let best = null;
    // 兩組「大致平行」的線(透視下可以差到 30 度), 兩組之間大致垂直
    const pairs = [];
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        if (angleBetween(lines[i], lines[j]) > 30) continue;
        pairs.push([lines[i], lines[j]]);
      }
    }
    for (let p = 0; p < pairs.length; p++) {
      for (let q = p + 1; q < pairs.length; q++) {
        const [a1, a2] = pairs[p];
        const [b1, b2] = pairs[q];
        const cross = angleBetween(a1, b1);
        if (cross < 50) continue;
        const pts = [intersect(a1, b1), intersect(b1, a2), intersect(a2, b2), intersect(b2, a1)];
        if (pts.some((pt) => !pt || pt[0] < -margin || pt[1] < -margin || pt[0] > w + margin || pt[1] > h + margin)) continue;
        const quad = orderQuad(pts);
        if (!isConvex(quad)) continue;
        const area = polyArea(quad) / (w * h);
        if (area < 0.12) continue;
        // 每條邊至少要有一定長度
        let ok = true;
        for (let k = 0; k < 4; k++) {
          const [x1, y1] = quad[k];
          const [x2, y2] = quad[(k + 1) % 4];
          if (Math.hypot(x2 - x1, y2 - y1) < minSide * 0.2) ok = false;
        }
        if (!ok) continue;
        const s = [0, 1, 2, 3].map((k) => support(thick, w, h, quad[k], quad[(k + 1) % 4]));
        const minS = Math.min(...s);
        // 有一條邊只有一半左右是邊緣的, 多半是背景的線(桌緣、墊子)湊出來的
        if (minS < 0.55) continue;
        // 延長線: 每條邊兩端各往外 20%, 上面的邊緣; 在畫面外的看不到, 不算(不能當成乾淨的)
        const exts = [];
        for (let k = 0; k < 4; k++) {
          const a = quad[k];
          const b = quad[(k + 1) % 4];
          const dx = (b[0] - a[0]) * 0.2;
          const dy = (b[1] - a[1]) * 0.2;
          exts.push(support(thick, w, h, [b[0] + dx * 0.15, b[1] + dy * 0.15], [b[0] + dx, b[1] + dy], -1));
          exts.push(support(thick, w, h, [a[0] - dx * 0.15, a[1] - dy * 0.15], [a[0] - dx, a[1] - dy], -1));
        }
        const seen = exts.filter((v) => v >= 0);
        const ext = seen.length ? seen.reduce((x, y) => x + y, 0) / seen.length : 0;
        // 邊緣越完整越好, 最弱的那條邊直接乘上去(一條邊很弱就大扣分); 延長線上有邊緣的扣分;
        // 大一點的比較可能是整張文件(而不是文件裡的表格)
        // 角落在畫面外的打折: 拍文件時通常整張都在畫面裡, 畫面外的角多半是背景的長線交出來的
        const out = quad.some(([x, y]) => x < 0 || y < 0 || x > w || y > h) ? 0.8 : 1;
        const score = (s.reduce((x, y) => x + y, 0) / 4) * minS * (1 - 0.6 * ext) * out * (0.55 + 0.45 * Math.sqrt(area));
        if (!best || score > best.score) best = { quad, score };
      }
    }
    return best;
  }

  /** 解 8 元一次方程(高斯消去) */
  function solve(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let c = 0; c < n; c++) {
      let piv = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      [M[c], M[piv]] = [M[piv], M[c]];
      if (Math.abs(M[c][c]) < 1e-12) return null;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((row, i) => row[n] / row[i]);
  }

  /** 透視轉換: 把 src 的四個點對到 dst 的四個點; 回傳 (x, y) → [x', y'] 的 3x3 矩陣(9 個數) */
  function homography(src, dst) {
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i];
      const [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
      b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
      b.push(v);
    }
    const s = solve(A, b);
    return s ? [...s, 1] : null;
  }

  /** 輸出的大小: 比例 auto 用四邊的長度, 不然照指定的比例(寬 / 高, 會配合文件的方向) */
  function outputSize(quad, ratio = "auto", maxSide = 2400) {
    const d = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
    const wq = Math.max(d(quad[0], quad[1]), d(quad[3], quad[2]));
    const hq = Math.max(d(quad[0], quad[3]), d(quad[1], quad[2]));
    let w = wq;
    let hh = hq;
    const r = { a4: Math.SQRT2, id: 85.6 / 54 }[ratio];
    if (r) {
      const long = Math.max(wq, hq);
      if (wq >= hq) {
        w = long;
        hh = long / r;
      } else {
        hh = long;
        w = long / r;
      }
    }
    const k = Math.min(1, maxSide / Math.max(w, hh));
    return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(hh * k))];
  }

  /** 拉正: 原圖 RGBA 的四邊形 → 輸出 w × h 的 RGBA(雙線性取樣) */
  function warp(src, sw, sh, quad, w, h) {
    // 從輸出座標對回原圖
    const H = homography(
      [
        [0, 0],
        [w, 0],
        [w, h],
        [0, h],
      ],
      quad,
    );
    const out = new Uint8ClampedArray(w * h * 4);
    if (!H) return out;
    const [a, b, c, d, e, f, g, hh] = H;
    for (let y = 0; y < h; y++) {
      const yy = y + 0.5;
      for (let x = 0; x < w; x++) {
        const xx = x + 0.5;
        const z = g * xx + hh * yy + 1;
        const u = (a * xx + b * yy + c) / z - 0.5;
        const v = (d * xx + e * yy + f) / z - 0.5;
        const o = (y * w + x) * 4;
        const x0 = Math.floor(u);
        const y0 = Math.floor(v);
        const fx = u - x0;
        const fy = v - y0;
        const x1 = Math.min(sw - 1, Math.max(0, x0 + 1));
        const y1 = Math.min(sh - 1, Math.max(0, y0 + 1));
        const xa = Math.min(sw - 1, Math.max(0, x0));
        const ya = Math.min(sh - 1, Math.max(0, y0));
        const i00 = (ya * sw + xa) * 4;
        const i10 = (ya * sw + x1) * 4;
        const i01 = (y1 * sw + xa) * 4;
        const i11 = (y1 * sw + x1) * 4;
        for (let k = 0; k < 3; k++) {
          const top = src[i00 + k] + (src[i10 + k] - src[i00 + k]) * fx;
          const bot = src[i01 + k] + (src[i11 + k] - src[i01 + k]) * fx;
          out[o + k] = top + (bot - top) * fy;
        }
        out[o + 3] = 255;
      }
    }
    return out;
  }

  /**
   * 濾鏡(原地修改 RGBA):
   * - color: 原色
   * - enhance: 依估計的紙張底色(亮的地方)把每一點除掉, 去掉陰影, 紙變白, 字變清楚
   * - gray: 同 enhance 再轉灰階
   * - bw: 灰階再二值化(黑白)
   */
  function applyFilter(px, w, h, kind) {
    if (kind === "color") return px;
    // 紙張底色: 縮小 16 倍, 取區域最亮(字的部分會被周圍的紙蓋過), 再模糊, 放大
    const S = 16;
    const sw = Math.max(1, Math.ceil(w / S));
    const sh = Math.max(1, Math.ceil(h / S));
    const bg = [new Float32Array(sw * sh), new Float32Array(sw * sh), new Float32Array(sw * sh)];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const j = ((y / S) | 0) * sw + ((x / S) | 0);
        for (let k = 0; k < 3; k++) if (px[i + k] > bg[k][j]) bg[k][j] = px[i + k];
      }
    }
    const smooth = bg.map((c) => {
      // 區域最大(3x3)再模糊, 文字比較大時也蓋得過去
      const m = new Float32Array(sw * sh);
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          let v = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const xx = Math.min(sw - 1, Math.max(0, x + dx));
              const yy = Math.min(sh - 1, Math.max(0, y + dy));
              v = Math.max(v, c[yy * sw + xx]);
            }
          }
          m[y * sw + x] = v;
        }
      }
      return boxBlur(m, sw, sh, 2);
    });
    const gray = kind !== "enhance";
    for (let y = 0; y < h; y++) {
      // 雙線性放大底色
      const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) / S - 0.5));
      const y0 = Math.floor(fy);
      const y1 = Math.min(sh - 1, y0 + 1);
      const ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) / S - 0.5));
        const x0 = Math.floor(fx);
        const x1 = Math.min(sw - 1, x0 + 1);
        const tx = fx - x0;
        const i = (y * w + x) * 4;
        const v = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          const c = smooth[k];
          const b0 = c[y0 * sw + x0] + (c[y0 * sw + x1] - c[y0 * sw + x0]) * tx;
          const b1 = c[y1 * sw + x0] + (c[y1 * sw + x1] - c[y1 * sw + x0]) * tx;
          const b = Math.max(40, b0 + (b1 - b0) * ty);
          // 除以底色, 再拉一點對比(深的更深)
          const n = Math.min(1, px[i + k] / b);
          v[k] = 255 * Math.pow(n, 1.6);
        }
        if (gray) {
          const l = v[0] * 0.3 + v[1] * 0.59 + v[2] * 0.11;
          const o = kind === "bw" ? (l > 165 ? 255 : 0) : l;
          px[i] = px[i + 1] = px[i + 2] = o;
        } else {
          px[i] = v[0];
          px[i + 1] = v[1];
          px[i + 2] = v[2];
        }
      }
    }
    return px;
  }

  /** 旋轉 90 度(順時針) */
  function rotate90(px, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + x) * 4;
        const d = (x * h + (h - 1 - y)) * 4;
        out[d] = px[s];
        out[d + 1] = px[s + 1];
        out[d + 2] = px[s + 2];
        out[d + 3] = 255;
      }
    }
    return out;
  }

  /**
   * 多頁 PDF: 每頁一張 JPEG(DCTDecode), 頁面大小照圖片比例;
   * pages: [{jpeg: Uint8Array, w, h, mm?: [寬, 高](證件用實際尺寸)}]
   */
  function makePdf(pages) {
    const enc = new TextEncoder();
    const chunks = [];
    let len = 0;
    const offsets = [];
    const add = (x) => {
      const b = typeof x === "string" ? enc.encode(x) : x;
      chunks.push(b);
      len += b.length;
    };
    const obj = (n, body) => {
      offsets[n] = len;
      add(`${n} 0 obj\n`);
      for (const part of body) add(part);
      add("\nendobj\n");
    };
    add("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    const n = pages.length;
    // 1 catalog, 2 pages, 每頁 3 個物件: page, image, content
    const kids = pages.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
    obj(1, ["<< /Type /Catalog /Pages 2 0 R >>"]);
    obj(2, [`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`]);
    pages.forEach((p, i) => {
      const pn = 3 + i * 3;
      // A4 寬 595pt; 證件照實際尺寸(1mm = 72/25.4 pt)
      let pw = 595;
      let ph = (595 * p.h) / p.w;
      if (p.w > p.h) {
        ph = 595;
        pw = (595 * p.w) / p.h;
      }
      if (p.mm) {
        pw = (p.mm[0] * 72) / 25.4;
        ph = (p.mm[1] * 72) / 25.4;
      }
      const content = `q ${pw.toFixed(2)} 0 0 ${ph.toFixed(2)} 0 0 cm /Im0 Do Q`;
      obj(pn, [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] /Resources << /XObject << /Im0 ${pn + 1} 0 R >> >> /Contents ${pn + 2} 0 R >>`,
      ]);
      obj(pn + 1, [
        `<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`,
        p.jpeg,
        "\nendstream",
      ]);
      obj(pn + 2, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
    });
    const xref = len;
    const total = 3 + n * 3;
    let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
    for (let i = 1; i < total; i++) x += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    add(x);
    add(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(len);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  // ================================================================ 畫面

  const FILTERS = [
    ["color", "原色"],
    ["enhance", "增強"],
    ["gray", "灰階"],
    ["bw", "黑白"],
  ];
  const RATIOS = [
    ["auto", "自動"],
    ["a4", "A4"],
    ["id", "證件"],
  ];
  /** 偵測用的畫面大小(長邊) */
  const DETECT = 320;

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    let closed = false;
    /** 頁面: {src: canvas(原圖), quad, ratio, filter, rot, out: canvas(結果)} */
    const pages = [];
    let stream = null;
    let timer = null;

    const root = h("div", `ds-root ${mobile ? "ds-mobile" : "ds-pc"}`);
    el.replaceChildren(root);

    function toast(text, ok = true) {
      let t = root.querySelector(".ds-toast");
      if (!t) {
        t = h("div", "ds-toast");
        root.append(t);
      }
      flash(t, text, ok, 2600);
    }

    function stopCamera() {
      clearTimeout(timer);
      timer = null;
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    /** 畫面上的四邊形(偵測或拖曳後): canvas 上畫半透明填色 + 邊框 */
    function drawQuad(ctx, quad, k, color = "#30d158") {
      ctx.save();
      ctx.beginPath();
      quad.forEach(([x, y], i) => (i ? ctx.lineTo(x * k, y * k) : ctx.moveTo(x * k, y * k)));
      ctx.closePath();
      ctx.fillStyle = color === "#30d158" ? "rgba(48, 209, 88, 0.18)" : "rgba(10, 132, 255, 0.15)";
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = color;
      ctx.lineJoin = "round";
      ctx.stroke();
      ctx.restore();
    }

    /** canvas(任何大小)上偵測四邊: 縮小成 DETECT 再找, 座標換回原本的大小 */
    function detectOn(source, sw, sh) {
      const k = Math.min(1, DETECT / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * k));
      const hh = Math.max(1, Math.round(sh * k));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = hh;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(source, 0, 0, w, hh);
      const r = detectQuad(ctx.getImageData(0, 0, w, hh).data, w, hh);
      return r ? { quad: r.quad.map(([x, y]) => [x / k, y / k]), score: r.score } : null;
    }

    const fullQuad = (w, hh) => [
      [0, 0],
      [w, 0],
      [w, hh],
      [0, hh],
    ];

    // ------------------------------------------------------------ 拍攝
    function showCamera() {
      stopCamera();
      root.innerHTML = `
        <div class="ds-cam">
          <video playsinline muted></video>
          <canvas class="ds-overlay"></canvas>
          <div class="ds-hint">把文件或證件放在對比明顯的背景上</div>
        </div>
        <div class="ds-bar">
          <label class="ds-side ds-pick" title="從照片選">
            <input type="file" accept="image/*" multiple hidden>
            <span>選照片</span>
          </label>
          <button class="ds-shutter" type="button" title="拍照" disabled></button>
          <button class="ds-side ds-pages" type="button" ${pages.length ? "" : "hidden"}>
            <span class="ds-count">${pages.length}</span><span>完成</span>
          </button>
        </div>`;
      const video = root.querySelector("video");
      const overlay = root.querySelector(".ds-overlay");
      const hint = root.querySelector(".ds-hint");
      const shutter = root.querySelector(".ds-shutter");
      root.querySelector(".ds-pages").onclick = () => showPages();
      root.querySelector(".ds-pick input").onchange = async (e) => {
        const files = [...e.target.files];
        e.target.value = "";
        if (!files.length) return;
        stopCamera();
        for (const [i, f] of files.entries()) {
          try {
            const img = new Image();
            const url = URL.createObjectURL(f);
            img.src = url;
            try {
              await img.decode();
            } finally {
              URL.revokeObjectURL(url);
            }
            const src = toCanvas(img, img.naturalWidth, img.naturalHeight);
            // 多張: 自動偵測後直接加入; 一張: 進入調整
            if (files.length > 1) addPage(src, detectOn(src, src.width, src.height)?.quad || fullQuad(src.width, src.height));
            else return showAdjust(src);
          } catch {
            toast(`第 ${i + 1} 張讀不出來`, false);
          }
        }
        showPages();
      };
      let smooth = null;
      let lastHit = 0;
      // 最近偵測到的(拍照時用); 座標是影片原本的大小
      let current = null;
      shutter.onclick = () => {
        if (!video.videoWidth) return;
        const src = toCanvas(video, video.videoWidth, video.videoHeight);
        stopCamera();
        navigator.vibrate?.(30);
        // 拍下的那張再偵測一次(比較準); 沒找到就用拍照前畫面上的
        const r = detectOn(src, src.width, src.height);
        showAdjust(src, r?.quad || current);
      };
      (async () => {
        try {
          if (!navigator.mediaDevices?.getUserMedia) throw new Error("這個瀏覽器不能用相機");
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "environment", width: { ideal: 3840 }, height: { ideal: 2160 } },
            audio: false,
          });
          if (closed || !root.contains(video)) return stopCamera();
          video.srcObject = stream;
          await video.play();
          shutter.disabled = false;
        } catch (ex) {
          if (closed) return;
          hint.textContent =
            ex.name === "NotAllowedError" ? "沒有相機權限, 可以用「選照片」" : `相機不能用(${ex.message}), 可以用「選照片」`;
          hint.classList.add("bad");
          return;
        }
        // 偵測: 影片畫面 → 四邊形(平滑一點, 不要一直跳); 畫在 overlay 上(對齊 object-fit: cover 的畫面)
        const tick = () => {
          if (closed || !stream) return;
          const vw = video.videoWidth;
          const vh = video.videoHeight;
          if (vw) {
            const r = detectOn(video, vw, vh);
            const now = Date.now();
            if (r) {
              lastHit = now;
              // 和上一個差不多才平均(框不要一直跳); 差很多(換成別的東西)就直接換, 不然會平均出不存在的角
              const near = smooth && smooth.every((p, i) => Math.hypot(p[0] - r.quad[i][0], p[1] - r.quad[i][1]) < Math.min(vw, vh) * 0.08);
              smooth = near ? smooth.map((p, i) => [p[0] * 0.5 + r.quad[i][0] * 0.5, p[1] * 0.5 + r.quad[i][1] * 0.5]) : r.quad;
            } else if (now - lastHit > 800) smooth = null;
            current = smooth;
            const cw = overlay.clientWidth;
            const ch = overlay.clientHeight;
            overlay.width = cw * devicePixelRatio;
            overlay.height = ch * devicePixelRatio;
            const ctx = overlay.getContext("2d");
            ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
            ctx.clearRect(0, 0, cw, ch);
            if (smooth) {
              const k = Math.max(cw / vw, ch / vh);
              const ox = (cw - vw * k) / 2;
              const oy = (ch - vh * k) / 2;
              ctx.translate(ox, oy);
              drawQuad(ctx, smooth, k);
            }
            hint.textContent = smooth ? "找到了, 按下快門" : "把文件或證件放在對比明顯的背景上";
            hint.classList.toggle("ok", !!smooth);
          }
          timer = setTimeout(tick, 200);
        };
        tick();
      })();
    }

    /** 影像(video / img / canvas) → 一張新的 canvas */
    function toCanvas(source, w, hh) {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = hh;
      c.getContext("2d").drawImage(source, 0, 0, w, hh);
      return c;
    }

    // ------------------------------------------------------------ 調整四個角
    /** src: 拍下的 canvas; quad: 偵測到的(沒有就整張); page: 改既有那頁時 */
    function showAdjust(src, quad = null, page = null) {
      const W = src.width;
      const H = src.height;
      let q = (quad || fullQuad(W, H)).map((p) => [Math.min(W, Math.max(0, p[0])), Math.min(H, Math.max(0, p[1]))]);
      root.innerHTML = `
        <div class="ds-adjust">
          <canvas class="ds-photo"></canvas>
          <canvas class="ds-loupe" hidden></canvas>
        </div>
        <div class="ds-tools">
          <button class="ds-btn ds-auto" type="button">自動偵測</button>
          <button class="ds-btn ds-full" type="button">整張</button>
        </div>
        <div class="ds-bar">
          <button class="ds-btn ds-retake" type="button">${page ? "取消" : "重拍"}</button>
          <span class="ds-tip">拖曳四個角對準邊緣</span>
          <button class="ds-btn primary ds-ok" type="button">完成</button>
        </div>`;
      const cv = root.querySelector(".ds-photo");
      const loupe = root.querySelector(".ds-loupe");
      const wrap = root.querySelector(".ds-adjust");
      let k = 1;
      let ox = 0;
      let oy = 0;
      function layout() {
        const cw = wrap.clientWidth;
        const ch = wrap.clientHeight;
        k = Math.min((cw - 32) / W, (ch - 32) / H);
        ox = (cw - W * k) / 2;
        oy = (ch - H * k) / 2;
        cv.width = cw * devicePixelRatio;
        cv.height = ch * devicePixelRatio;
        draw();
      }
      function draw() {
        const ctx = cv.getContext("2d");
        ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.drawImage(src, ox, oy, W * k, H * k);
        ctx.save();
        ctx.translate(ox, oy);
        drawQuad(ctx, q, k, "#0a84ff");
        for (const [x, y] of q) {
          ctx.beginPath();
          ctx.arc(x * k, y * k, 11, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(255,255,255,0.9)";
          ctx.fill();
          ctx.lineWidth = 3;
          ctx.strokeStyle = "#0a84ff";
          ctx.stroke();
        }
        ctx.restore();
      }
      // 拖曳角落: 手指附近最近的那個角
      let drag = -1;
      let grab = [0, 0];
      const pos = (e) => {
        const r = cv.getBoundingClientRect();
        return [(e.clientX - r.left - ox) / k, (e.clientY - r.top - oy) / k];
      };
      cv.addEventListener("pointerdown", (e) => {
        const [x, y] = pos(e);
        let best = -1;
        let bd = (36 / k) ** 2;
        q.forEach(([qx, qy], i) => {
          const d = (qx - x) ** 2 + (qy - y) ** 2;
          if (d < bd) {
            bd = d;
            best = i;
          }
        });
        if (best < 0) return;
        drag = best;
        grab = [q[best][0] - x, q[best][1] - y];
        cv.setPointerCapture(e.pointerId);
        moveLoupe(e);
      });
      cv.addEventListener("pointermove", (e) => {
        if (drag < 0) return;
        const [x, y] = pos(e);
        q[drag] = [Math.min(W, Math.max(0, x + grab[0])), Math.min(H, Math.max(0, y + grab[1]))];
        draw();
        moveLoupe(e);
      });
      const end = () => {
        drag = -1;
        loupe.hidden = true;
      };
      cv.addEventListener("pointerup", end);
      cv.addEventListener("pointercancel", end);
      // 放大鏡: 角落附近放大 3 倍, 放在手指上方(太靠上時放下方)
      function moveLoupe(e) {
        if (drag < 0) return;
        const S = 120;
        const Z = 3;
        loupe.hidden = false;
        loupe.width = loupe.height = S * devicePixelRatio;
        const ctx = loupe.getContext("2d");
        ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
        const [qx, qy] = q[drag];
        const span = S / (k * Z);
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, S, S);
        ctx.drawImage(src, qx - span / 2, qy - span / 2, span, span, 0, 0, S, S);
        ctx.strokeStyle = "#0a84ff";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(S / 2, 0);
        ctx.lineTo(S / 2, S);
        ctx.moveTo(0, S / 2);
        ctx.lineTo(S, S / 2);
        ctx.stroke();
        const r = wrap.getBoundingClientRect();
        const px = qx * k + ox;
        const py = qy * k + oy;
        loupe.style.left = `${Math.min(r.width - S - 8, Math.max(8, px - S / 2))}px`;
        loupe.style.top = `${py - S - 40 > 8 ? py - S - 40 : py + 40}px`;
      }
      root.querySelector(".ds-auto").onclick = () => {
        const r = detectOn(src, W, H);
        if (!r) return toast("找不到文件的邊緣, 請手動拖曳四個角", false);
        q = r.quad.map((p) => [Math.min(W, Math.max(0, p[0])), Math.min(H, Math.max(0, p[1]))]);
        draw();
      };
      root.querySelector(".ds-full").onclick = () => {
        q = fullQuad(W, H);
        draw();
      };
      root.querySelector(".ds-retake").onclick = () => (page ? showPages() : showCamera());
      root.querySelector(".ds-ok").onclick = () => {
        if (page) {
          page.quad = q;
          render(page);
          showPage(pages.indexOf(page));
        } else {
          addPage(src, q);
          showPage(pages.length - 1);
        }
      };
      const ro = new ResizeObserver(layout);
      ro.observe(wrap);
      layout();
    }

    // ------------------------------------------------------------ 頁面
    function addPage(src, quad) {
      const p = { src, quad, ratio: "auto", filter: "enhance", rot: 0, out: null };
      render(p);
      pages.push(p);
      return p;
    }

    /** 依四個角、比例、濾鏡、旋轉算出結果 */
    function render(p) {
      const W = p.src.width;
      const H = p.src.height;
      const px = p.src.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      let [w, hh] = outputSize(p.quad, p.ratio);
      let out = warp(px, W, H, p.quad, w, hh);
      applyFilter(out, w, hh, p.filter);
      for (let i = 0; i < p.rot; i++) {
        out = rotate90(out, w, hh);
        [w, hh] = [hh, w];
      }
      const c = document.createElement("canvas");
      c.width = w;
      c.height = hh;
      c.getContext("2d").putImageData(new ImageData(out, w, hh), 0, 0);
      p.out = c;
    }

    /** 一頁的結果: 濾鏡、比例、旋轉、調整四邊、刪除 */
    function showPage(i) {
      const p = pages[i];
      if (!p) return showPages();
      root.innerHTML = `
        <div class="ds-result"><img alt=""></div>
        <div class="ds-chips ds-filters"></div>
        <div class="ds-chips ds-ratios"></div>
        <div class="ds-bar">
          <button class="ds-btn ds-edit" type="button">調整四邊</button>
          <button class="ds-btn ds-rot" type="button" title="旋轉">↻</button>
          <button class="ds-btn ds-del" type="button">刪除</button>
          <button class="ds-btn ds-more" type="button">再拍一頁</button>
          <button class="ds-btn primary ds-done" type="button">完成(${pages.length} 頁)</button>
        </div>`;
      const img = root.querySelector(".ds-result img");
      const paint = () => (img.src = p.out.toDataURL("image/jpeg", 0.85));
      paint();
      const chips = (box, list, key) => {
        for (const [v, label] of list) {
          const b = h("button", `ds-chip${p[key] === v ? " on" : ""}`, label);
          b.type = "button";
          b.onclick = () => {
            p[key] = v;
            box.querySelectorAll(".ds-chip").forEach((c) => c.classList.toggle("on", c === b));
            render(p);
            paint();
          };
          box.append(b);
        }
      };
      chips(root.querySelector(".ds-filters"), FILTERS, "filter");
      chips(root.querySelector(".ds-ratios"), RATIOS, "ratio");
      root.querySelector(".ds-edit").onclick = () => showAdjust(p.src, p.quad, p);
      root.querySelector(".ds-rot").onclick = () => {
        p.rot = (p.rot + 1) % 4;
        render(p);
        paint();
      };
      root.querySelector(".ds-del").onclick = () => {
        pages.splice(i, 1);
        if (pages.length) showPages();
        else showCamera();
      };
      root.querySelector(".ds-more").onclick = () => showCamera();
      root.querySelector(".ds-done").onclick = () => showPages();
    }

    /** 全部的頁面與輸出 */
    function showPages() {
      stopCamera();
      if (!pages.length) return showCamera();
      root.innerHTML = `
        <div class="ds-head"><b>${pages.length} 頁</b><span>點一頁可以調整; 多頁會合成一個 PDF</span></div>
        <div class="ds-grid"></div>
        <div class="ds-bar ds-export">
          <button class="ds-btn ds-add" type="button">＋ 再拍</button>
          <button class="ds-btn ds-share" type="button">分享</button>
          <button class="ds-btn ds-save" type="button">下載</button>
          <button class="ds-btn ds-drop" type="button">傳到互傳</button>
          <button class="ds-btn ds-archive" type="button">存到文件歸檔</button>
          <button class="ds-btn ds-clear" type="button">清除</button>
        </div>`;
      const grid = root.querySelector(".ds-grid");
      pages.forEach((p, i) => {
        const b = h("button", "ds-thumb");
        b.type = "button";
        const im = h("img");
        im.src = p.out.toDataURL("image/jpeg", 0.6);
        b.append(im, h("span", null, String(i + 1)));
        b.onclick = () => showPage(i);
        grid.append(b);
      });
      if (!navigator.canShare) root.querySelector(".ds-share").hidden = true;
      root.querySelector(".ds-add").onclick = () => showCamera();
      root.querySelector(".ds-clear").onclick = () => {
        if (!confirm(`清除這 ${pages.length} 頁?`)) return;
        pages.length = 0;
        showCamera();
      };
      root.querySelector(".ds-save").onclick = async () => {
        const f = await exportFile();
        const a = h("a");
        a.href = URL.createObjectURL(f);
        a.download = f.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      };
      root.querySelector(".ds-share").onclick = async () => {
        const f = await exportFile();
        try {
          if (!navigator.canShare({ files: [f] })) throw new Error("這個瀏覽器不能分享檔案");
          await navigator.share({ files: [f], title: f.name });
        } catch (ex) {
          if (ex.name !== "AbortError") toast(ex.message, false);
        }
      };
      root.querySelector(".ds-archive").onclick = async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const f = await exportFile();
          await DocsApp.save(f, f.name, "文件掃描");
          toast("已存到文件歸檔, 正在讀取文字");
        } catch (ex) {
          toast(`存檔失敗: ${ex.message}`, false);
        } finally {
          btn.disabled = false;
        }
      };
      root.querySelector(".ds-drop").onclick = async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const f = await exportFile();
          const q = new URLSearchParams({ name: f.name, from: mobile ? "手機" : "電腦", dev: mobile ? "mobile" : "pc" });
          const r = await fetch(`/api/drop/file?${q}`, { method: "PUT", body: f });
          if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
          toast("已傳到互傳");
        } catch (ex) {
          toast(`傳送失敗: ${ex.message}`, false);
        } finally {
          btn.disabled = false;
        }
      };
    }

    /** 檔名: 掃描-2026-12-19-0930 */
    function baseName() {
      const d = new Date();
      const z = (n) => String(n).padStart(2, "0");
      return `掃描-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
    }
    const jpegOf = (c, q = 0.9) => new Promise((ok) => c.toBlob(ok, "image/jpeg", q));

    /** 一頁: JPEG; 多頁: PDF */
    async function exportFile() {
      if (pages.length === 1) return new File([await jpegOf(pages[0].out)], `${baseName()}.jpg`, { type: "image/jpeg" });
      const list = [];
      for (const p of pages) {
        const blob = await jpegOf(p.out, 0.85);
        const id = p.ratio === "id";
        const land = p.out.width >= p.out.height;
        list.push({
          jpeg: new Uint8Array(await blob.arrayBuffer()),
          w: p.out.width,
          h: p.out.height,
          mm: id ? (land ? [85.6, 54] : [54, 85.6]) : null,
        });
      }
      return new File([makePdf(list)], `${baseName()}.pdf`, { type: "application/pdf" });
    }

    showCamera();
    return () => {
      closed = true;
      stopCamera();
    };
  }

  return { mount, detectQuad, toGray, homography, warp, outputSize, applyFilter, rotate90, makePdf, orderQuad };
})();

if (typeof Apps !== "undefined") Apps.registerView("docscan", DocScan);
