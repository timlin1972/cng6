// 世界時間: cng6 世界時間裡的城市(/api/worldclock), 按一下換下一個城市。
// 上: 城市名稱 / 中: 現在時間 / 下: 日期(和本地不同天時改成黃色的昨天/明天)、星期、時差
import { SIZE, PAD, COLORS, esc, frame } from '../render.js';
import { pickByName, nextName } from './util.js';

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

/** 某時區現在的年月日時分與星期 */
export function partsIn(tz, date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: +p.year, mo: +p.month, d: +p.day, hh: p.hour, mm: p.minute, wd };
}

/** 時區與本地的時差(分鐘) */
function offsetMin(tz, local, date) {
  const asUtc = (q) => Date.UTC(q.y, q.mo - 1, q.d, +q.hh, +q.mm);
  return Math.round((asUtc(partsIn(tz, date)) - asUtc(partsIn(local, date))) / 60000);
}

export function fmtDiff(min) {
  if (min === 0) return '±0';
  const sign = min > 0 ? '+' : '-';
  const a = Math.abs(min);
  return a % 60 ? `${sign}${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}` : `${sign}${a / 60}h`;
}

export function worldclockSvg(data, settings = {}, date = new Date()) {
  const L = PAD.side;
  const R = SIZE - PAD.side;
  const { item: zone, index, count } = pickByName(data?.zones, settings.city);
  if (!zone) {
    return frame(`<text x="${SIZE / 2}" y="90" font-size="22" font-weight="700" fill="${COLORS.dim}" text-anchor="middle">${data ? '沒有城市' : '連不到 cng6'}</text>`);
  }
  const local = data.local || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const t = partsIn(zone.tz, date);
  const l = partsIn(local, date);
  const dayDiff = Math.round((Date.UTC(t.y, t.mo - 1, t.d) - Date.UTC(l.y, l.mo - 1, l.d)) / 86400000);
  const dayWord = dayDiff > 0 ? '明天' : dayDiff < 0 ? '昨天' : '';
  // 晚上(18~6 點)時間用藍色, 白天用白色
  const night = +t.hh >= 18 || +t.hh < 6;
  const top = PAD.top;
  return frame(`
    <text x="${L}" y="${top + 22}" font-size="24" font-weight="700" fill="${COLORS.label}">${esc(zone.name)}</text>
    <text x="${SIZE / 2}" y="${top + 86}" font-size="58" font-weight="700" fill="${night ? COLORS.rain : COLORS.label}" text-anchor="middle">${t.hh}:${t.mm}</text>
    <text x="${L}" y="${top + 122}" font-size="20" font-weight="700" fill="${COLORS.sub}">${dayWord ? `<tspan fill="${COLORS.warn}">${dayWord}</tspan>` : `${t.mo}/${t.d}`} 週${WEEK[t.wd]}</text>
    <text x="${R}" y="${top + 122}" font-size="20" font-weight="700" fill="${COLORS.dim}" text-anchor="end">${fmtDiff(offsetMin(zone.tz, local, date))}</text>
    ${count > 1 ? `<text x="${R}" y="${top + 20}" font-size="16" font-weight="400" fill="${COLORS.dim}" text-anchor="end">${index + 1}/${count}</text>` : ''}`);
}

export default {
  uuid: 'com.ulanzi.ulanzistudio.cng6.worldclock',
  source: '/api/worldclock',
  pollMs: 10 * 60_000,
  render: (data, settings) => worldclockSvg(data, settings),
  // 按一下: 換下一個城市
  onRun: (data, settings) => {
    const next = nextName(data?.zones, settings);
    return next ? { settings: next } : { refetch: true };
  },
};
