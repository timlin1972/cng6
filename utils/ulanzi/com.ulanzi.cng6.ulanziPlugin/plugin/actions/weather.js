// 天氣: cng6 天氣裡的城市(/api/weather), 按一下換下一個城市。
// 上: 城市名稱 / 中: 天氣圖示 + 目前溫度 / 下: 今天最高最低溫 + 降雨機率
import { SIZE, PAD, COLORS, esc, frame } from '../render.js';
import { pickByName, nextName } from './util.js';

const SUN = '#f2b83c';
const CLOUD = '#c9ccd3';

/** WMO 天氣代碼 → 圖示種類 */
export function kind(code) {
  if (code === 0) return 'clear';
  if (code === 1 || code === 2) return 'partly';
  if (code === 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95) return 'thunder';
  if (code >= 51 && code <= 82) return 'rain';
  return 'cloudy';
}

function sun(cx, cy, r) {
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4;
    const p = (d) => `${(cx + Math.cos(a) * d).toFixed(1)},${(cy + Math.sin(a) * d).toFixed(1)}`;
    const [x1, y1] = p(r + 4).split(',');
    const [x2, y2] = p(r + 10).split(',');
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${SUN}" stroke-width="4" stroke-linecap="round"/>`;
  }).join('');
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${SUN}"/>${rays}`;
}

function moon(cx, cy, r) {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${SUN}"/><circle cx="${cx + r * 0.55}" cy="${cy - r * 0.45}" r="${r * 0.85}" fill="${COLORS.bg}"/>`;
}

function cloud(x, y, s = 1, fill = CLOUD) {
  // 以 (x, y) 為左上, 寬約 52*s、高約 30*s
  const c = (cx, cy, r) => `<circle cx="${x + cx * s}" cy="${y + cy * s}" r="${r * s}" fill="${fill}"/>`;
  return `${c(16, 18, 11)}${c(29, 13, 13)}${c(40, 19, 10)}<rect x="${x + 5 * s}" y="${y + 18 * s}" width="${42 * s}" height="${11 * s}" rx="${5.5 * s}" fill="${fill}"/>`;
}

/** 56x56 的天氣圖示, 左上角在 (x, y) */
export function icon(k, isDay, x, y) {
  const sky = (cx, cy, r) => (isDay ? sun(cx, cy, r) : moon(cx, cy, r));
  switch (k) {
    case 'clear':
      return sky(x + 28, y + 28, isDay ? 13 : 18);
    case 'partly':
      return `${sky(x + 36, y + 18, isDay ? 9 : 12)}${cloud(x + 2, y + 20, 0.95)}`;
    case 'cloudy':
      return cloud(x + 2, y + 12, 1.0);
    case 'fog':
      return [16, 28, 40]
        .map((dy, i) => `<line x1="${x + 6 + i * 3}" y1="${y + dy}" x2="${x + 50 - i * 3}" y2="${y + dy}" stroke="${CLOUD}" stroke-width="5" stroke-linecap="round"/>`)
        .join('');
    case 'rain':
      return `${cloud(x + 2, y + 2, 1.0)}${[14, 26, 38]
        .map((dx) => `<line x1="${x + dx + 4}" y1="${y + 38}" x2="${x + dx}" y2="${y + 50}" stroke="${COLORS.rain}" stroke-width="4" stroke-linecap="round"/>`)
        .join('')}`;
    case 'snow':
      return `${cloud(x + 2, y + 2, 1.0)}${[[14, 42], [28, 48], [42, 42]]
        .map(([dx, dy]) => `<circle cx="${x + dx}" cy="${y + dy}" r="3.5" fill="#ffffff"/>`)
        .join('')}`;
    case 'thunder':
      return `${cloud(x + 2, y + 2, 1.0)}<polygon points="${x + 30},${y + 32} ${x + 20},${y + 46} ${x + 28},${y + 46} ${x + 24},${y + 56} ${x + 37},${y + 41} ${x + 29},${y + 41} ${x + 34},${y + 32}" fill="${SUN}"/>`;
    default:
      return cloud(x + 2, y + 12, 1.0);
  }
}

/** 雨滴(降雨機率前面的小圖示) */
function drop(x, y) {
  return `<path d="M ${x + 7} ${y} C ${x + 7} ${y}, ${x} ${y + 9}, ${x} ${y + 13} A 7 7 0 0 0 ${x + 14} ${y + 13} C ${x + 14} ${y + 9}, ${x + 7} ${y}, ${x + 7} ${y} Z" fill="${COLORS.rain}"/>`;
}

const deg = (t) => (t == null ? '--' : `${Math.round(t)}°`);

export function weatherSvg(data, settings = {}) {
  const L = PAD.side;
  const R = SIZE - PAD.side;
  const { item: city, index, count } = pickByName(data?.cities, settings.city);
  if (!city) {
    return frame(`<text x="${SIZE / 2}" y="90" font-size="22" font-weight="700" fill="${COLORS.dim}" text-anchor="middle">${data ? '沒有城市' : '連不到 cng6'}</text>`);
  }
  const f = city.forecast || {};
  const cur = f.current || {};
  const today = (f.daily || [])[0] || {};
  const alert = (f.alerts || []).length > 0;
  const top = PAD.top;
  return frame(`
    <text x="${L}" y="${top + 22}" font-size="24" font-weight="700" fill="${alert ? COLORS.crit : COLORS.label}">${esc(city.name)}</text>
    ${count > 1 ? `<text x="${R}" y="${top + 20}" font-size="16" font-weight="400" fill="${COLORS.dim}" text-anchor="end">${index + 1}/${count}</text>` : ''}
    ${cur.code != null ? icon(kind(cur.code), cur.is_day !== false, L - 2, top + 34) : ''}
    <text x="${R}" y="${top + 82}" font-size="52" font-weight="700" fill="${COLORS.label}" text-anchor="end">${deg(cur.temp)}</text>
    <text x="${L}" y="${top + 120}" font-size="21" font-weight="700" fill="${COLORS.sub}">${deg(today.max)}<tspan fill="${COLORS.dim}"> / </tspan>${deg(today.min)}</text>
    ${drop(R - 62, top + 103)}
    <text x="${R}" y="${top + 120}" font-size="21" font-weight="700" fill="${COLORS.rain}" text-anchor="end">${today.prob == null ? '--' : Math.round(today.prob)}%</text>`);
}

export default {
  uuid: 'com.ulanzi.ulanzistudio.cng6.weather',
  source: '/api/weather',
  pollMs: 5 * 60_000,
  render: (data, settings) => weatherSvg(data, settings),
  // 按一下: 換下一個城市
  onRun: (data, settings) => {
    const next = nextName(data?.cities, settings);
    return next ? { settings: next } : { refetch: true };
  },
};
