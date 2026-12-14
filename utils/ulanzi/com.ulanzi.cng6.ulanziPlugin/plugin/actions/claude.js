// Claude 5H / 7D: Claude Code 訂閱額度還剩多少(cng6 的 /api/claude/usage, 資料來自 statusLine)。
// 7D 用得比時間快(超過從上次重置到現在等比例的量)時, 百分比和橫線變橘色(跟 cng6 網站狀態列一樣的算法)。
// 按一下立即更新。
import { SIZE, PAD, COLORS, badge, frame } from '../render.js';

/** 每週用得比時間快時的顏色(橘) */
const OVER = '#ff8a1f';
const WEEK = 7 * 86400;

/** 每週額度照時間等比例: 到現在「應該」用掉幾 %(重置時間是 Claude Code 給的, 每週四 22:00) */
export function pace(w, now) {
  return Math.min(100, Math.max(0, ((now - (w.resets_at - WEEK)) / WEEK) * 100));
}

/** 依剩下的額度上色: 剩 10% 以下紅; 每週的用得比時間快(超過等比例的量)橘; 30% 以下黃 */
function color(left, over) {
  if (left == null) return COLORS.dim;
  if (left <= 10) return COLORS.crit;
  if (over) return OVER;
  if (left <= 30) return COLORS.warn;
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
  // 顯示剩下的額度(沒有資料的時段 view() 已歸零, 等於剩 100%)
  const rest = w ? Math.max(0, 100 - Math.round(w.used)) : null;
  // 只有每週的看等比例(已經重置的視窗 used 是 0, 不會超過)
  const over = label === '7D' && w != null && w.resets_at > now && w.used > pace(w, now);
  const c = color(rest, over);
  const left = w && w.resets_at > now ? fmtLeft(w.resets_at - now) : '--';
  const bw = R - L;
  const fill = rest == null ? 0 : (bw * Math.min(100, rest)) / 100;
  // 一段: 左邊 標籤 / 重置倒數, 右邊 大的百分比(剩下), 下面 剩下的長度
  const leftY = y + 47;
  const barY = h - 14 + y;
  // 100% 是三位數, 縮小一點才不會碰到左邊的倒數
  const big = rest != null && rest >= 100 ? 38 : 46;
  return `
    ${badge(L, y + 1, label)}
    <text x="${L}" y="${leftY}" font-size="23" font-weight="700" fill="${COLORS.sub}">${left}</text>
    <text x="${R}" y="${leftY}" font-size="${big}" font-weight="700" fill="${c}" text-anchor="end">${rest == null ? '--' : rest}<tspan font-size="${Math.round(big / 2)}">%</tspan></text>
    <rect x="${L}" y="${barY}" width="${bw}" height="9" rx="4.5" fill="${COLORS.track}"/>
    ${fill > 0 ? `<rect x="${L}" y="${barY}" width="${Math.max(9, fill)}" height="9" rx="4.5" fill="${c}"/>` : ''}`;
}

/** usage: /api/claude/usage 的結果, 或 null(連不到 cng6) */
export function claudeSvg(usage, now = Math.floor(Date.now() / 1000)) {
  const h = (SIZE - PAD.top - PAD.bottom) / 2;
  return frame(`
    ${section(PAD.top, h, '5H', usage?.five_hour, now)}
    ${section(PAD.top + h, h, '7D', usage?.seven_day, now)}`);
}

export default {
  uuid: 'com.ulanzi.ulanzistudio.cng6.claude',
  source: '/api/claude/usage',
  // 倒數要跟著走, 資料也可能隨時更新
  pollMs: 30_000,
  render: (data) => claudeSvg(data),
  // 按一下: 立即重新讀取
  onRun: () => ({ refetch: true }),
};
