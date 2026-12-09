// 資產 App 共用的小工具(assets.js 和拆出去的 assets-*.js 都用)
// h() 是資產專用的版本: 粗體的金額會把幣別排成小字
"use strict";

const AssetsUtil = (() => {
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    // 粗體的金額(餘額、總計): 幣別用小字靠上
    if (text != null && (tag === "b" || cls === "at-acc-bal")) fillMoney(el, String(text));
    else if (text != null) el.textContent = text;
    return el;
  }
  // 金額裡的幣別: NT 或 USD、JPY 這種大寫代號後面接數字
  const CUR_RE = /\b(NT|[A-Z]{3})(?= [-\d])( ?)/g;
  function fillMoney(el, text) {
    el.replaceChildren();
    let last = 0;
    for (const m of text.matchAll(CUR_RE)) {
      if (m.index > last) el.append(text.slice(last, m.index));
      const c = document.createElement("small");
      c.className = "at-cur";
      c.textContent = m[1];
      el.append(c);
      last = m.index + m[0].length;
    }
    el.append(text.slice(last));
    return el;
  }
  const CURS = ["TWD", "USD", "JPY", "EUR", "CNY", "HKD", "AUD", "GBP", "CAD", "SGD", "CHF", "NZD", "ZAR", "SEK", "THB", "KRW"];
  const KIND_NAME = { in: "收入", out: "支出", move: "不算收支" };

  function money(x, cur, opts = {}) {
    if (x == null || !isFinite(x)) return "—";
    const n = new Intl.NumberFormat("zh-TW", { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(Math.abs(x));
    const sign = x < 0 ? "-" : opts.plus && x > 0 ? "+" : "";
    // 台幣寫 NT(不加 $), 和 USD、JPY 一樣只寫代號
    return cur ? `${sign}${cur === "TWD" ? "NT" : cur} ${n}` : `${sign}${n}`;
  }
  // 台股習慣: 漲紅跌綠
  const upDown = (x) => (x > 0.004 ? "at-rise" : x < -0.004 ? "at-fall" : "at-flat");
  const int = (x) => (x == null ? x : Math.round(x));
  const pct = (x) => `${x > 0 ? "+" : ""}${(x || 0).toFixed(2)}%`;
  const shares = (n) => `${new Intl.NumberFormat("zh-TW").format(n)} 股`;
  const SIDE_NAME = { buy: "買進", sell: "賣出", init: "初始持股", stock_div: "配股", cash_div: "現金股利", rebate: "手續費退款" };
  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const md = (d) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "");
  /** 信用卡欠款(正數, 不加「欠」字); 繳太多時標溢繳 */
  const owedText = (owed, cur) => (owed < -0.004 ? `溢繳 ${money(-owed, cur)}` : money(owed, cur));

  async function api(method, url, body, raw, headers) {
    const opt = { method, cache: "no-store", headers: { ...headers } };
    if (raw) {
      opt.body = raw;
      opt.headers["content-type"] = raw.type || "image/png";
    } else if (body !== undefined) {
      opt.body = JSON.stringify(body);
      opt.headers["content-type"] = "application/json";
    }
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `錯誤 ${r.status}`), { data: j });
    return j;
  }

  // 帳戶圖示: 認得的銀行用簡稱和代表色, 其他用名稱第一個字和固定的顏色
  const BANKS = [
    [/臺灣銀行|台灣銀行|台銀|臺銀/, "台銀", "#00704a"],
    [/土地銀行|土銀/, "土銀", "#3a7d2c"],
    [/合作金庫|合庫/, "合庫", "#0b6e4f"],
    [/第一銀行|第一商業|一銀/, "一銀", "#0071bc"],
    [/華南/, "華南", "#c8102e"],
    [/彰化銀行|彰銀/, "彰銀", "#d71920"],
    [/兆豐/, "兆豐", "#9e1b32"],
    [/國泰|cathay/i, "國泰", "#00a651"],
    [/中國信託|中信|ctbc/i, "中信", "#00845a"],
    [/台新|taishin/i, "台新", "#d6001c"],
    [/玉山|e\.?sun/i, "玉山", "#00837a"],
    [/富邦|fubon/i, "富邦", "#0067b1"],
    [/永豐|sinopac/i, "永豐", "#cf2e2e"],
    [/聯邦/, "聯邦", "#003f87"],
    [/星展|dbs/i, "星展", "#e3141c"],
    [/渣打/, "渣打", "#0072aa"],
    [/滙豐|匯豐|hsbc/i, "匯豐", "#db0011"],
    [/遠東|遠銀/, "遠銀", "#b2002d"],
    [/元大/, "元大", "#004a98"],
    [/凱基|kgi/i, "凱基", "#003b6f"],
    [/新光/, "新光", "#e60012"],
    [/上海商/, "上海", "#9c1c25"],
    [/臺灣企銀|台灣企銀|台企|臺企/, "台企", "#004ea2"],
    [/郵局|郵政/, "郵局", "#0d7a3e"],
    [/將來/, "將來", "#4b2bc2"],
    [/line\s*bank/i, "LINE", "#06a94d"],
    [/樂天/, "樂天", "#bf0000"],
    [/王道/, "王道", "#a2161a"],
    [/安泰/, "安泰", "#004f9f"],
    [/陽信/, "陽信", "#e17000"],
    [/京城/, "京城", "#1c5aa6"],
    [/統一證券|統一綜合|統一/, "統一", "#e5004f"],
    [/群益/, "群益", "#c8102e"],
    [/兆豐證/, "兆豐", "#9e1b32"],
  ];
  const ICON_COLORS = ["#5b6ee1", "#2f9e8f", "#c2577a", "#b7791f", "#6b7f2a", "#7a5bc7", "#3b82a6", "#a0522d"];
  function bankIcon(a) {
    const text = `${a.bank || ""} ${a.name || ""}`;
    const hit = BANKS.find(([re]) => re.test(text));
    const el = document.createElement("span");
    el.className = "at-acc-ico" + (a.kind === "card" ? " card" : "");
    el.setAttribute("aria-hidden", "true");
    if (a.iconUrl || a.icon) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = a.iconUrl || `/api/assets/icons/${a.id}?v=${a.icon}`;
      el.append(img);
      el.classList.add("img");
      return el;
    }
    if (hit) {
      el.textContent = hit[1];
      el.style.background = hit[2];
    } else {
      const key = (a.bank || a.name || "?").trim();
      let n = 0;
      for (const ch of key) n = (n * 31 + ch.codePointAt(0)) >>> 0;
      el.textContent = [...key][0] || "?";
      el.style.background = ICON_COLORS[n % ICON_COLORS.length];
    }
    if ([...el.textContent].length > 1) el.classList.add("two");
    return el;
  }

  return { h, fillMoney, CURS, KIND_NAME, money, upDown, int, pct, shares, SIDE_NAME, todayStr, md, owedText, api, bankIcon };
})();
