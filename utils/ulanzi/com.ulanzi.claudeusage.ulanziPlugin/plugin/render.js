// 把用量畫成按鍵圖片: 先組 SVG, 再用 resvg(wasm)轉成 PNG(字有反鋸齒)。
// 字型用 Windows 內建的 Segoe UI(執行時從 C:\Windows\Fonts 讀, 不隨 plugin 散布)。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

export const SIZE = 196;

// 因為看按鍵的角度, 上左右留一點空白, 下面留多一點
const PAD = { top: 16, side: 18, bottom: 44 };

const COLORS = {
  bg: '#141416',
  label: '#ffffff',
  badge: '#d32f2f',
  dim: '#9a9aa2',
  sub: '#d6d6dc',
  track: '#3a3a40',
  ok: '#4cc38a',
  warn: '#f2b83c',
  crit: '#ef5350',
};

const FONT_DIRS = [process.env.WINDIR && path.join(process.env.WINDIR, 'Fonts'), '/mnt/c/Windows/Fonts'].filter(Boolean);
const FONT_FILES = ['segoeuib.ttf', 'segoeui.ttf'];

let fonts = null;

/** 載入 wasm 與字型(啟動時呼叫一次) */
export async function initRender() {
  const require = createRequire(import.meta.url);
  await initWasm(fs.readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
  fonts = [];
  for (const f of FONT_FILES) {
    for (const dir of FONT_DIRS) {
      try {
        fonts.push(new Uint8Array(fs.readFileSync(path.join(dir, f))));
        break;
      } catch {}
    }
  }
}

function color(used) {
  if (used == null) return COLORS.dim;
  if (used >= 90) return COLORS.crit;
  if (used >= 70) return COLORS.warn;
  return COLORS.ok;
}

/** 剩下的時間: 45m / 2h10m / 3d04h */
export function fmtLeft(secs) {
  const m = Math.ceil(Math.max(0, secs) / 60);
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(m / 1440)}d${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}h`;
}

function section(y, h, label, w, now) {
  const L = PAD.side;
  const R = SIZE - PAD.side;
  const used = w ? Math.round(w.used) : null;
  const c = color(used);
  const left = w && w.resets_at > now ? fmtLeft(w.resets_at - now) : '--';
  const bw = R - L;
  const fill = used == null ? 0 : (bw * Math.min(100, used)) / 100;
  // 一段: 左邊 標籤 / 重置倒數, 右邊 大的百分比, 下面 進度條
  const labelY = y + 21;
  const leftY = y + 47;
  const barY = h - 14 + y;
  // 100% 是三位數, 縮小一點才不會碰到左邊的倒數
  const big = used != null && used >= 100 ? 38 : 46;
  return `
    <rect x="${L}" y="${y + 1}" width="38" height="26" rx="5" fill="${COLORS.badge}"/>
    <text x="${L + 19}" y="${labelY}" font-size="20" font-weight="700" fill="${COLORS.label}" text-anchor="middle">${label}</text>
    <text x="${L}" y="${leftY}" font-size="23" font-weight="700" fill="${COLORS.sub}">${left}</text>
    <text x="${R}" y="${leftY}" font-size="${big}" font-weight="700" fill="${c}" text-anchor="end">${used == null ? '--' : used}<tspan font-size="${Math.round(big / 2)}">%</tspan></text>
    <rect x="${L}" y="${barY}" width="${bw}" height="9" rx="4.5" fill="${COLORS.track}"/>
    ${fill > 0 ? `<rect x="${L}" y="${barY}" width="${Math.max(9, fill)}" height="9" rx="4.5" fill="${c}"/>` : ''}`;
}

export function usageSvg(usage, now = Math.floor(Date.now() / 1000)) {
  const h = (SIZE - PAD.top - PAD.bottom) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}" font-family="Segoe UI">
    <rect width="${SIZE}" height="${SIZE}" fill="${COLORS.bg}"/>
    ${section(PAD.top, h, '5H', usage?.five_hour, now)}
    ${section(PAD.top + h, h, '7D', usage?.seven_day, now)}
  </svg>`;
}

/**
 * usage: GET /api/claude/usage 的結果, 或 null(連不到 cng6)
 * 回傳 data URI(data:image/png;base64,...)
 */
export function renderUsage(usage, now = Math.floor(Date.now() / 1000)) {
  if (!fonts) throw new Error('initRender() 還沒呼叫');
  const r = new Resvg(usageSvg(usage, now), {
    font: { fontBuffers: fonts, defaultFontFamily: 'Segoe UI', loadSystemFonts: false },
  });
  return `data:image/png;base64,${Buffer.from(r.render().asPng()).toString('base64')}`;
}
