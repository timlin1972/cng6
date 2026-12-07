// 按鍵圖片共用的部分: 各 action 組 SVG, 這裡用 resvg(wasm)轉成 PNG(字有反鋸齒)。
// 字型用 Windows 內建的 Segoe UI 與微軟正黑體(執行時從 C:\Windows\Fonts 讀, 不隨 plugin 散布)。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

export const SIZE = 196;

// 因為看按鍵的角度, 上左右留一點空白, 下面留多一點
export const PAD = { top: 16, side: 18, bottom: 44 };

export const COLORS = {
  bg: '#141416',
  label: '#ffffff',
  badge: '#d32f2f',
  dim: '#9a9aa2',
  sub: '#d6d6dc',
  track: '#3a3a40',
  ok: '#4cc38a',
  warn: '#f2b83c',
  crit: '#ef5350',
  rain: '#5aa9f0',
};

// 英數字用 Segoe UI, 中文退到微軟正黑體
export const FONT_FAMILY = "Segoe UI, Microsoft JhengHei";

const FONT_DIRS = [process.env.WINDIR && path.join(process.env.WINDIR, 'Fonts'), '/mnt/c/Windows/Fonts'].filter(Boolean);
const FONT_FILES = ['segoeuib.ttf', 'segoeui.ttf', 'msjhbd.ttc'];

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

/** XML 跳脫(城市名稱等外來文字) */
export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

/** 一個字大約幾個 em 寬(Segoe UI / 微軟正黑體粗體, 估算) */
function charEm(ch) {
  if (ch.charCodeAt(0) > 0x2e80) return 1; // 中日韓
  if (ch === ' ') return 0.28;
  if (/[iljtfr.,'|!]/.test(ch)) return 0.36;
  if (/[mwMW]/.test(ch)) return 0.86;
  if (/[A-Z0-9]/.test(ch)) return 0.64;
  return 0.56;
}

/** 字放得進 width 的最大字級(不超過 max) */
export function fitSize(text, max, width) {
  const em = [...String(text)].reduce((n, ch) => n + charEm(ch), 0);
  return em ? Math.min(max, Math.floor(width / em)) : max;
}

/** 紅底白字的小標籤, 例如 5H、7D */
export function badge(x, y, text, w = 38) {
  return `<rect x="${x}" y="${y}" width="${w}" height="26" rx="5" fill="${COLORS.badge}"/>
    <text x="${x + w / 2}" y="${y + 20}" font-size="20" font-weight="700" fill="${COLORS.label}" text-anchor="middle">${esc(text)}</text>`;
}

/** 196x196 的 SVG(深色底), inner 是內容 */
export function frame(inner) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}" font-family="${FONT_FAMILY}">
    <rect width="${SIZE}" height="${SIZE}" fill="${COLORS.bg}"/>
    ${inner}
  </svg>`;
}

/** SVG → data:image/png;base64,... */
export function toDataUri(svg) {
  if (!fonts) throw new Error('initRender() 還沒呼叫');
  const r = new Resvg(svg, {
    font: { fontBuffers: fonts, defaultFontFamily: 'Segoe UI', loadSystemFonts: false },
  });
  return `data:image/png;base64,${Buffer.from(r.render().asPng()).toString('base64')}`;
}
