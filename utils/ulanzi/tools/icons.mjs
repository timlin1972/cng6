// 產生 plugin 與各 action 的圖示(resources/*.png): node utils/ulanzi/tools/icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../com.ulanzi.cng6.ulanziPlugin');
const { initRender, toDataUri, frame, COLORS } = await import(`${dir}/plugin/render.js`);
const { claudeSvg } = await import(`${dir}/plugin/actions/claude.js`);
const { icon } = await import(`${dir}/plugin/actions/weather.js`);
await initRender();
const save = (name, svg) =>
  fs.writeFileSync(`${dir}/resources/${name}.png`, Buffer.from(toDataUri(svg).split(',')[1], 'base64'));
save('claude', claudeSvg({ five_hour: { used: 35, resets_at: 2 * 3600 }, seven_day: { used: 60, resets_at: 3 * 86400 } }, 0));
save('weather', frame(`<g transform="translate(98 98) scale(2.4) translate(-28 -28)">${icon('partly', true, 0, 0)}</g>`));
save('worldclock', frame(`<circle cx="98" cy="98" r="58" fill="none" stroke="${COLORS.label}" stroke-width="10"/>
  <line x1="98" y1="98" x2="98" y2="62" stroke="${COLORS.label}" stroke-width="10" stroke-linecap="round"/>
  <line x1="98" y1="98" x2="124" y2="112" stroke="${COLORS.rain}" stroke-width="10" stroke-linecap="round"/>`));
save('plugin', frame(`<rect x="28" y="58" width="140" height="80" rx="14" fill="${COLORS.badge}"/>
  <text x="98" y="114" font-size="44" font-weight="700" fill="#fff" text-anchor="middle">CNG6</text>`));
