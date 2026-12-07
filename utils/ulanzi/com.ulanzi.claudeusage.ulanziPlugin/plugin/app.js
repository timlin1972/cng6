// Ulanzi Studio plugin 主程式: 定時讀 cng6 的 /api/claude/usage, 畫在按鍵上。
// 按一下按鍵立即更新。
//
// Ulanzi Studio 以 `node app.js <address> <port> <language>` 啟動, 透過 WebSocket 溝通
// (協定同 UlanziDeckPlugin-SDK 的 plugin-common-node)。
import https from 'node:https';
import WebSocket from 'ws';
import { initRender, renderUsage } from './render.js';

const UUID = 'com.ulanzi.ulanzistudio.claudeusage';
// cng6 跑在 WSL, Windows 這邊用 localhost 就連得到; 自簽憑證
const USAGE_URL = 'https://localhost:9760/api/claude/usage';
const POLL_MS = 30_000;

const [address = '127.0.0.1', port = '3906'] = process.argv.slice(2);

/** context → {uuid, key, actionid} */
const keys = new Map();
let usage = null;
let ws = null;

const ctxOf = (m) => `${m.uuid}___${m.key}___${m.actionid}`;

function send(cmd, params) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cmd, uuid: UUID, ...params }));
}

function paint(ctx) {
  const k = keys.get(ctx);
  if (!k) return;
  send('state', {
    key: k.key,
    actionid: k.actionid,
    param: {
      statelist: [
        { uuid: k.uuid, key: k.key, actionid: k.actionid, type: 1, data: renderUsage(usage), textData: '', showtext: false },
      ],
    },
  });
}

const paintAll = () => keys.forEach((_, ctx) => paint(ctx));

function fetchUsage() {
  return new Promise((resolve) => {
    const req = https.get(USAGE_URL, { rejectUnauthorized: false, timeout: 3000 }, (res) => {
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

async function refresh() {
  usage = await fetchUsage();
  paintAll();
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
      const ctx = ctxOf(m);
      keys.set(ctx, { uuid: m.uuid, key: m.key, actionid: m.actionid });
      paint(ctx);
      break;
    }
    case 'run':
      if (!keys.has(ctxOf(m))) keys.set(ctxOf(m), { uuid: m.uuid, key: m.key, actionid: m.actionid });
      refresh();
      break;
    case 'clear':
      for (const p of m.param || []) keys.delete(ctxOf(p));
      break;
  }
}

function connect() {
  ws = new WebSocket(`ws://${address}:${port}`);
  ws.on('open', () => {
    ws.send(JSON.stringify({ code: 0, cmd: 'connected', uuid: UUID }));
    refresh();
  });
  ws.on('message', (d) => onMessage(d.toString()));
  ws.on('error', () => {});
  ws.on('close', () => setTimeout(connect, 3000));
}

await initRender();
connect();
// 倒數也要更新, 所以就算資料沒變也定時重畫
setInterval(refresh, POLL_MS);
