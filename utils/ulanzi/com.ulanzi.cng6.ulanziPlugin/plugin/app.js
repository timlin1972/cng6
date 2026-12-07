// CNG6 的 Ulanzi Studio plugin 主程式: 各 action 從 cng6 讀資料、畫在按鍵上。
//
// Ulanzi Studio 以 `node app.js <address> <port> <language>` 啟動, 透過 WebSocket 溝通
// (協定同 UlanziDeckPlugin-SDK 的 plugin-common-node)。
//
// 新增 action: 在 actions/ 寫一個模組(uuid、source、pollMs、render、onRun),
// 加到下面的 ACTIONS, 再在 manifest.json 加上同樣 UUID 的 action。
import https from 'node:https';
import WebSocket from 'ws';
import { initRender, toDataUri } from './render.js';
import claude from './actions/claude.js';
import weather from './actions/weather.js';
import worldclock from './actions/worldclock.js';

const UUID = 'com.ulanzi.ulanzistudio.cng6';
// cng6 跑在 WSL, Windows 這邊用 localhost 就連得到; 自簽憑證
const CNG6 = 'https://localhost:9760';
// 多久檢查一次: 資料過期就重新讀, 畫面有變(例如時間、倒數)就重畫
const TICK_MS = 5_000;

const ACTIONS = Object.fromEntries([claude, weather, worldclock].map((a) => [a.uuid, a]));

const [address = '127.0.0.1', port = '3906'] = process.argv.slice(2);

/** context → {uuid, key, actionid, action, settings, svg} */
const keys = new Map();
/** source → {data, at, loading} */
const cache = new Map();
let ws = null;

const ctxOf = (m) => `${m.uuid}___${m.key}___${m.actionid}`;

function send(cmd, params) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cmd, uuid: UUID, ...params }));
}

/** 畫一個按鍵; 內容沒變就不送(省得一直傳圖片) */
function paint(ctx, force = false) {
  const k = keys.get(ctx);
  if (!k) return;
  const svg = k.action.render(cache.get(k.action.source)?.data ?? null, k.settings);
  if (!force && svg === k.svg) return;
  k.svg = svg;
  send('state', {
    key: k.key,
    actionid: k.actionid,
    param: {
      statelist: [{ uuid: k.uuid, key: k.key, actionid: k.actionid, type: 1, data: toDataUri(svg), textData: '', showtext: false }],
    },
  });
}

function get(pathname) {
  return new Promise((resolve) => {
    const req = https.get(CNG6 + pathname, { rejectUnauthorized: false, timeout: 5000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(body) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

/** 讀取某個資料來源(過期或 force 時), 讀完重畫用到它的按鍵 */
async function load(source, pollMs, force = false) {
  const c = cache.get(source) || { data: null, at: 0, loading: false };
  cache.set(source, c);
  if (c.loading || (!force && Date.now() - c.at < pollMs)) return;
  c.loading = true;
  const data = await get(source);
  c.loading = false;
  c.at = Date.now();
  // 暫時連不到時保留舊資料, 除非還沒有任何資料
  if (data || !c.data) c.data = data;
  keys.forEach((k, ctx) => k.action.source === source && paint(ctx));
}

function tick() {
  const used = new Set([...keys.values()].map((k) => k.action));
  // 還沒有資料(例如 cng6 沒開)時 15 秒就再試
  for (const a of used) load(a.source, cache.get(a.source)?.data ? a.pollMs : 15_000);
  keys.forEach((_, ctx) => paint(ctx));
}

/** 儲存按鍵的設定(例如天氣目前的城市), 下次啟動 Studio 會在 add 時帶回來 */
function saveSettings(k) {
  send('paramfromplugin', { uuid: k.uuid, key: k.key, actionid: k.actionid, param: k.settings });
}

function remember(m) {
  const action = ACTIONS[m.uuid];
  if (!action) return null;
  const ctx = ctxOf(m);
  if (!keys.has(ctx)) {
    const settings = m.param && typeof m.param === 'object' && !Array.isArray(m.param) ? { ...m.param } : {};
    keys.set(ctx, { uuid: m.uuid, key: m.key, actionid: m.actionid, action, settings, svg: null });
  }
  return ctx;
}

function onMessage(raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  // 回應(不是 Studio 發來的請求)不處理
  if (!m || (m.code !== undefined && m.cmdType !== 'REQUEST')) return;
  // 主服務要回覆收到
  send(m.cmd, { code: 0, ...m });
  switch (m.cmd) {
    case 'add':
    case 'setactive': {
      const ctx = remember(m);
      if (!ctx) break;
      const a = keys.get(ctx).action;
      paint(ctx, true);
      load(a.source, a.pollMs);
      break;
    }
    case 'paramfromapp': {
      const ctx = remember(m);
      if (ctx && m.param && typeof m.param === 'object') {
        Object.assign(keys.get(ctx).settings, m.param);
        paint(ctx);
      }
      break;
    }
    case 'run': {
      const ctx = remember(m);
      if (!ctx) break;
      const k = keys.get(ctx);
      const r = k.action.onRun?.(cache.get(k.action.source)?.data ?? null, k.settings) || {};
      if (r.settings) {
        k.settings = r.settings;
        saveSettings(k);
        paint(ctx);
      }
      if (r.refetch) load(k.action.source, k.action.pollMs, true);
      break;
    }
    case 'clear':
      for (const p of m.param || []) keys.delete(ctxOf(p));
      break;
  }
}

function connect() {
  ws = new WebSocket(`ws://${address}:${port}`);
  ws.on('open', () => {
    ws.send(JSON.stringify({ code: 0, cmd: 'connected', uuid: UUID }));
    keys.forEach((_, ctx) => paint(ctx, true));
  });
  ws.on('message', (d) => onMessage(d.toString()));
  ws.on('error', () => {});
  ws.on('close', () => setTimeout(connect, 3000));
}

await initRender();
connect();
setInterval(tick, TICK_MS);
