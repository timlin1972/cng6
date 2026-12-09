// cng6 英文(PC 視窗與手機共用): AI 情境對話、生字本與複習、每日閱讀
//
// - 對話: 選一個情境(日常、工作、旅遊), 讓 AI 出題, 或自己輸入主題; AI 扮演對方
//   每說一句, AI 給「更自然的說法」並用中文說明; 結束時給總結
//   手機上可以用講的(瀏覽器的語音辨識), AI 的回答會念出來
// - 英文的字都可以點: 查意思(AI), 加入生字本
// - 生字本: 間隔重複法安排複習(看字想意思、例句填空、聽音選意思、造句給 AI 看)
// - 閱讀: AI 每天準備兩篇, 也可以指定主題; 每段可以看中文、念出來、請 AI 解釋其中一句; 最後有理解測驗
"use strict";

const EnglishApp = (() => {
  const PREF_KEY = "cng6.english.prefs";

  // ---- 情境 ----
  const SCENES = [
    {
      group: "日常",
      list: [
        ["咖啡店點餐", "Ordering at a busy coffee shop. You are the barista; the learner is a customer."],
        ["看醫生", "A visit to a family doctor. You are the doctor; the learner describes their symptoms."],
        ["跟鄰居閒聊", "Small talk with a friendly neighbor in the elevator and hallway."],
        ["打電話訂位", "Calling a restaurant to book a table for a birthday dinner. You are the restaurant staff."],
        ["退換貨", "Returning a jacket that doesn't fit at a clothing store. You are the store clerk."],
        ["健身房報名", "Asking about membership plans at a gym. You are the front desk staff."],
      ],
    },
    {
      group: "工作",
      list: [
        ["認識新同事", "First day: introducing yourself to a new coworker from another country over coffee."],
        ["開會報告進度", "A weekly team meeting. You are the manager asking the learner for a project status update."],
        ["表達不同意見", "A meeting where you propose a plan and the learner politely disagrees and suggests another idea."],
        ["跟客戶談交期", "A call with an overseas customer (you) who wants an earlier delivery date than the learner can promise."],
        ["電話會議", "An online conference call with team members in different time zones; you lead the call."],
        ["工作面試", "A job interview for an engineering role at an international company. You are the interviewer."],
        ["請同事幫忙", "Asking a busy coworker (you) for help with a task before a deadline."],
        ["跟主管請假", "Asking your manager (you) for a few days off next month."],
      ],
    },
    {
      group: "旅遊",
      list: [
        ["機場報到", "Checking in at the airline counter with luggage. You are the check-in agent."],
        ["入境審查", "Passing through immigration at the airport. You are the immigration officer."],
        ["飯店入住", "Checking in at a hotel; there is a problem with the booked room. You are the receptionist."],
        ["問路", "Asking a local (you) for directions to a museum in a city the learner is visiting."],
        ["餐廳點餐", "Ordering dinner at a local restaurant abroad, asking about dishes and allergies. You are the server."],
        ["買車票", "Buying train tickets at a station ticket office. You are the ticket clerk."],
        ["行李遺失", "Reporting lost luggage at the airport baggage service desk. You are the staff member."],
        ["搭計程車", "Taking a taxi from the airport to the hotel. You are the driver making conversation."],
      ],
    },
  ];

  // ---- 圖示 ----
  const svg = (p) =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const ICON = {
    chat: svg(`<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.4A8 8 0 1 1 21 12z"/>`),
    book: svg(`<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>`),
    words: svg(`<path d="M4 4h16v16H4z"/><path d="M8 9h8M8 13h5"/>`),
    review: svg(`<path d="M20 11a8 8 0 0 0-14.9-3.9"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3.9"/><path d="M20 20v-4h-4"/>`),
    speak: svg(`<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>`),
    mic: svg(`<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/>`),
    send: svg(`<path d="M22 2L11 13M22 2l-7 20-4-9-9-4z"/>`),
    back: svg(`<path d="M15 18l-6-6 6-6"/>`),
    plus: svg(`<path d="M12 5v14M5 12h14"/>`),
    trash: svg(`<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>`),
    gear: svg(`<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>`),
    spark: svg(`<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/>`),
    check: svg(`<path d="M5 12l5 5 9-10"/>`),
  };

  async function api(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `錯誤 ${r.status}`);
    return j;
  }

  // ---- 偏好(存在瀏覽器) ----
  function loadPrefs(mobile) {
    let p = {};
    try {
      p = JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
    } catch {}
    return { accent: "en-US", rate: 0.95, autoSpeak: mobile, showZh: false, ...p };
  }

  // ---- 念出來(瀏覽器內建語音合成) ----
  const synth = window.speechSynthesis;
  function pickVoice(accent) {
    if (!synth) return null;
    const voices = synth.getVoices().filter((v) => v.lang.replace("_", "-").startsWith(accent));
    if (!voices.length) return null;
    // 好聽的優先(各平台的高品質語音)
    const good = /natural|neural|google|samantha|ava|allison|aria|jenny|daniel|serena|premium|enhanced/i;
    return voices.find((v) => good.test(v.name)) || voices.find((v) => v.localService) || voices[0];
  }
  let speakSeq = 0;
  function speak(text, prefs, { onend } = {}) {
    if (!synth || !text) return;
    synth.cancel();
    const seq = ++speakSeq;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = prefs.accent;
    const v = pickVoice(prefs.accent);
    if (v) u.voice = v;
    u.rate = prefs.rate;
    u.onend = u.onerror = () => {
      if (seq === speakSeq && onend) onend();
    };
    synth.speak(u);
  }
  function stopSpeaking() {
    speakSeq++;
    if (synth) synth.cancel();
  }
  if (synth) synth.getVoices(); // Chrome 要先叫一次才會載入語音

  // ---- 聽寫(瀏覽器內建語音辨識) ----
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

  // 把英文的字包成可以點的 span
  function wordify(text) {
    const frag = document.createDocumentFragment();
    for (const part of text.split(/([A-Za-z][A-Za-z'’-]*[A-Za-z]|[A-Za-z])/)) {
      if (!part) continue;
      if (/^[A-Za-z]/.test(part)) frag.append(h("span", "en-w", part));
      else frag.append(document.createTextNode(part));
    }
    return frag;
  }

  // 切成句子(解釋用)
  function sentences(text) {
    return (text.match(/[^.!?]+[.!?]+["”’)]*|[^.!?]+$/g) || [text]).map((s) => s.trim()).filter(Boolean);
  }

  const fmtDate = (ts) => {
    const d = new Date(ts * 1000);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };
  const shuffle = (a) => {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    const prefs = loadPrefs(mobile);
    const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    const root = h("div", `en-root ${mobile ? "en-mobile" : "en-pc"}`);
    root.innerHTML = `
      <nav class="en-nav"></nav>
      <main class="en-main"></main>
      <div class="en-toast"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const main = $(".en-main");
    let closed = false;
    let view = "talk";
    let stats = null;
    let words = null; // 生字本(載入後)
    const lookups = new Map(); // 查過的字(這次開著的期間)
    let recog = null;
    let pollTimer = 0;

    const toast = (msg, ok = true) => flash($(".en-toast"), msg, ok, 2600);
    const btn = (cls, html, title, onclick) => {
      const b = h("button", cls);
      b.type = "button";
      b.innerHTML = html;
      if (title) b.title = title;
      if (onclick) b.onclick = onclick;
      return b;
    };
    const speakBtn = (text) =>
      btn("en-ib en-speak", ICON.speak, "念出來", (e) => {
        e.stopPropagation();
        speak(text, prefs);
      });
    const spinner = (text) => {
      const d = h("div", "en-busy");
      d.append(h("span", "en-spin"), h("span", null, text));
      return d;
    };

    // ---- 導覽 ----
    const NAV = [
      ["talk", "對話", ICON.chat],
      ["read", "閱讀", ICON.book],
      ["words", "生字本", ICON.words],
      ["review", "複習", ICON.review],
    ];
    function renderNav() {
      const nav = $(".en-nav");
      nav.replaceChildren();
      if (!mobile) {
        const head = h("div", "en-brand");
        head.append(h("b", null, "英文"));
        if (stats && stats.streak) head.append(h("span", "en-streak", `連續 ${stats.streak} 天`));
        nav.append(head);
      }
      for (const [k, label, icon] of NAV) {
        const b = btn(`en-nav-item${view === k ? " on" : ""}`, `${mobile ? "" : icon}<span>${label}</span>`, null, () => go(k));
        if (k === "review" && stats && stats.due) b.append(h("span", "en-badge", String(stats.due)));
        nav.append(b);
      }
      if (!mobile) {
        const s = h("div", "en-nav-foot");
        if (stats) {
          const t = stats.today;
          s.append(h("div", null, `今天: 說了 ${t.said} 句`), h("div", null, `複習 ${t.reviewed} 次 · 讀 ${t.read} 篇`));
        }
        s.append(btn("en-link", `${ICON.gear}<span>語音設定</span>`, null, openSettings));
        nav.append(s);
      }
    }
    async function refreshStats() {
      try {
        stats = await api("GET", "/api/english/stats");
        if (!closed) renderNav();
      } catch {}
    }
    async function loadWords(force) {
      if (words && !force) return words;
      words = (await api("GET", "/api/english/words")).words;
      return words;
    }
    const inBook = (w) => words && words.some((x) => x.word.toLowerCase() === String(w).toLowerCase());

    function go(v, arg) {
      stopSpeaking();
      stopListening();
      clearTimeout(pollTimer);
      view = v;
      renderNav();
      main.scrollTop = 0;
      main.replaceChildren();
      if (v === "talk") renderTalkHome();
      else if (v === "chat") renderChat(arg);
      else if (v === "read") renderReadHome();
      else if (v === "article") renderArticle(arg);
      else if (v === "words") renderWords();
      else if (v === "review") renderReview();
    }

    function header(title, sub, { back, tools } = {}) {
      const hd = h("header", "en-head");
      if (back) hd.append(btn("en-ib en-back", ICON.back, "返回", back));
      const t = h("div", "en-head-t");
      t.append(h("h2", null, title));
      if (sub) t.append(h("div", "en-head-sub", sub));
      hd.append(t);
      if (tools) hd.append(...tools);
      return hd;
    }

    // ---- 設定 ----
    function openSettings() {
      const box = h("div", "en-sheet");
      box.append(h("h3", null, "語音設定"));
      const row = (label, opts, key) => {
        const r = h("div", "en-set-row");
        r.append(h("span", null, label));
        const seg = h("div", "en-seg");
        for (const [v, t] of opts) {
          const b = btn(prefs[key] === v ? "on" : "", t, null, () => {
            prefs[key] = v;
            savePrefs();
            seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
            if (key !== "autoSpeak") speak("This is how I sound.", prefs);
          });
          seg.append(b);
        }
        r.append(seg);
        box.append(r);
      };
      row(
        "口音",
        [
          ["en-US", "美式"],
          ["en-GB", "英式"],
        ],
        "accent",
      );
      row(
        "語速",
        [
          [0.8, "慢"],
          [0.95, "正常"],
          [1.1, "快"],
        ],
        "rate",
      );
      row(
        "AI 回答自動念出來",
        [
          [true, "開"],
          [false, "關"],
        ],
        "autoSpeak",
      );
      if (!synth || !synth.getVoices().length) box.append(h("p", "en-dim", "這個瀏覽器沒有英文語音, 可能念不出來。"));
      modal(box);
    }

    function modal(box) {
      const bg = h("div", "en-modal");
      bg.append(box);
      const close = () => bg.remove();
      bg.addEventListener("click", (e) => {
        if (e.target === bg) close();
      });
      const x = btn("en-ib en-x", "✕", "關閉", close);
      box.prepend(x);
      root.append(bg);
      return close;
    }

    // ---- 查單字(點英文的字) ----
    root.addEventListener("click", (e) => {
      const w = e.target.closest(".en-w");
      if (!w || !root.contains(w)) return;
      // 選了好幾個字: 查選的片語
      const sel = String(window.getSelection() || "").trim();
      const phrase = sel && sel.split(/\s+/).length > 1 && sel.length < 60 ? sel : w.textContent;
      const ctx = w.closest("[data-ctx]");
      openWord(phrase, ctx ? ctx.dataset.ctx : "");
    });

    async function openWord(word, context) {
      word = word.replace(/[’]/g, "'").trim();
      const box = h("div", "en-sheet en-word-sheet");
      const body = h("div");
      box.append(body);
      body.append(h("h3", null, word), spinner("查詢中…"));
      const close = modal(box);
      try {
        const k = `${word.toLowerCase()}|${context}`;
        if (!lookups.has(k)) lookups.set(k, await api("POST", "/api/english/lookup", { word, context }));
        await loadWords().catch(() => {});
        if (!box.isConnected) return;
        body.replaceChildren(wordCard(lookups.get(k), { onAdded: close }));
      } catch (e) {
        lookups.delete(`${word.toLowerCase()}|${context}`);
        body.replaceChildren(h("h3", null, word), h("p", "en-err", e.message));
      }
    }

    // 單字的詳細資料(查詢結果、生字本展開)
    function wordCard(w, { onAdded, saved } = {}) {
      const c = h("div", "en-wcard");
      const top = h("div", "en-wcard-top");
      top.append(h("b", "en-wcard-word", w.word));
      if (w.ipa) top.append(h("span", "en-ipa", w.ipa));
      if (w.pos) top.append(h("span", "en-pos", w.pos));
      top.append(speakBtn(w.word));
      c.append(top, h("div", "en-wcard-mean", w.meaning));
      if (w.example) {
        const ex = h("div", "en-wcard-ex");
        const line = h("div", "en-ex-en");
        line.append(w.example, speakBtn(w.example));
        ex.append(line);
        if (w.example_zh) ex.append(h("div", "en-ex-zh", w.example_zh));
        c.append(ex);
      }
      if (w.note) c.append(h("div", "en-wcard-note", w.note));
      if (!saved) {
        const has = inBook(w.word);
        const add = btn("en-btn primary", has ? "已在生字本" : "加入生字本", null, async () => {
          add.disabled = true;
          try {
            const r = await api("POST", "/api/english/words", w);
            if (words && !words.some((x) => x.id === r.id)) words.unshift(r);
            toast(`已加入生字本: ${r.word}`);
            refreshStats();
            if (onAdded) onAdded();
          } catch (e) {
            toast(e.message, false);
            add.disabled = false;
          }
        });
        add.disabled = has;
        c.append(add);
      }
      return c;
    }

    // 只有中文意思的(AI 標的難字、總結的說法): 加入時再請 AI 補完整
    function hintChip(hnt, context) {
      const b = btn("en-chip", "", `查詢「${hnt.en}」`, () => openWord(hnt.en, context || ""));
      b.append(h("b", null, hnt.en), h("span", null, hnt.zh));
      return b;
    }

    // ================================================================ 對話
    async function renderTalkHome() {
      main.append(header("情境對話", "AI 扮演對方, 每說一句就給你更自然的說法"));
      // AI 出題 / 自己出題
      const pick = h("section", "en-card en-pick");
      pick.append(h("h3", null, "讓 AI 出題"));
      const ai = h("div", "en-row");
      for (const g of ["日常", "工作", "旅遊"]) {
        ai.append(btn("en-btn", `${ICON.spark}<span>${g}</span>`, `AI 想一個${g}的情境`, () => startChat({ group: g, title: "", setting: "", invent: true })));
      }
      pick.append(ai, h("h3", null, "自己出題"));
      const form = h("form", "en-row");
      const input = h("input", "en-input");
      input.placeholder = "例如: 跟國外客戶討論交期、在日本藥妝店買東西";
      input.maxLength = 200;
      form.append(input, btn("en-btn primary", "開始", null));
      form.querySelector("button").type = "submit";
      form.onsubmit = (e) => {
        e.preventDefault();
        const t = input.value.trim();
        if (t) startChat({ group: "自訂", title: t.slice(0, 40), setting: t });
      };
      pick.append(form);
      main.append(pick);

      for (const g of SCENES) {
        const sec = h("section", "en-scenes");
        sec.append(h("h3", "en-sec-title", g.group));
        const grid = h("div", "en-grid");
        for (const [title, setting] of g.list) {
          grid.append(btn("en-scene", `<b>${title}</b>`, setting, () => startChat({ group: g.group, title, setting })));
        }
        sec.append(grid);
        main.append(sec);
      }

      const hist = h("section", "en-scenes");
      hist.append(h("h3", "en-sec-title", "練習過的"));
      const list = h("div", "en-list");
      hist.append(list);
      main.append(hist);
      try {
        const { chats } = await api("GET", "/api/english/chats");
        if (!chats.length) list.append(h("div", "en-empty", "還沒有練習過, 挑一個情境開始吧"));
        for (const c of chats) {
          const row = h("div", "en-item");
          row.onclick = () => go("chat", c.id);
          const t = h("div", "en-item-t");
          t.append(h("b", null, c.scene.title), h("span", "en-dim", `${c.scene.group} · ${fmtDate(c.updated || c.created)} · 說了 ${c.turns} 句`));
          row.append(t);
          if (c.ended) row.append(h("span", "en-tag", "已總結"));
          row.append(
            btn("en-ib", ICON.trash, "刪除", async (e) => {
              e.stopPropagation();
              if (!confirm(`刪除「${c.scene.title}」的對話?`)) return;
              try {
                await api("DELETE", `/api/english/chats/${c.id}`);
                row.remove();
              } catch (err) {
                toast(err.message, false);
              }
            }),
          );
          list.append(row);
        }
      } catch (e) {
        list.append(h("div", "en-err", e.message));
      }
    }

    async function startChat(scene) {
      main.replaceChildren(header(scene.invent ? `AI 出題: ${scene.group}` : scene.title, null, { back: () => go("talk") }));
      main.append(spinner(scene.invent ? "AI 正在想情境…" : "AI 正在準備…"));
      unlockSpeech();
      try {
        const c = await api("POST", "/api/english/chats", scene);
        if (view === "talk" && !closed) {
          view = "chat";
          renderNav();
          main.replaceChildren();
          renderChat(c.id, c, true);
        }
      } catch (e) {
        main.lastChild.replaceWith(h("div", "en-err", e.message));
      }
    }

    // iOS: 第一次要在使用者按下時念, 之後才能自動念
    let unlocked = false;
    function unlockSpeech() {
      if (unlocked || !synth) return;
      unlocked = true;
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      synth.speak(u);
    }

    async function renderChat(id, data, fresh) {
      let chat = data;
      const wrap = h("div", "en-chat");
      const zhBtn = btn(`en-tool${prefs.showZh ? " on" : ""}`, "中", "AI 的話顯示中文", () => {
        prefs.showZh = !prefs.showZh;
        savePrefs();
        zhBtn.classList.toggle("on", prefs.showZh);
        wrap.classList.toggle("en-show-zh", prefs.showZh);
      });
      const endBtn = btn("en-btn", "結束並總結", null, async () => {
        endBtn.disabled = true;
        stopListening();
        list.append(spinner("AI 正在整理這次的重點…"));
        scrollDown();
        try {
          chat = await api("POST", `/api/english/chats/${id}/end`);
          draw();
          refreshStats();
        } catch (e) {
          toast(e.message, false);
          list.lastChild.remove();
          endBtn.disabled = false;
        }
      });
      const hd = header("…", null, { back: () => go("talk"), tools: [zhBtn, btn("en-ib", ICON.gear, "語音設定", openSettings), endBtn] });
      wrap.classList.toggle("en-show-zh", prefs.showZh);
      const list = h("div", "en-msgs");
      const bar = h("form", "en-say");
      const input = h("textarea", "en-input");
      input.rows = 1;
      input.placeholder = mobile ? "按麥克風用講的, 或打字" : "用英文回答(卡住時可以寫中文), Enter 送出";
      input.maxLength = 600;
      const mic = btn("en-ib en-mic", ICON.mic, "用講的", () => toggleListening());
      const send = btn("en-ib en-send", ICON.send, "送出");
      send.type = "submit";
      if (!Recognition) mic.hidden = true;
      bar.append(input, mic, send);
      wrap.append(list, bar);
      main.append(hd, wrap);

      const scrollDown = () => requestAnimationFrame(() => (list.scrollTop = list.scrollHeight));
      input.addEventListener("input", () => {
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight, 140) + "px";
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !mobile) {
          e.preventDefault();
          bar.requestSubmit();
        }
      });

      function aiBubble(t) {
        const m = h("div", "en-msg ai");
        const b = h("div", "en-bubble");
        b.dataset.ctx = t.text;
        b.append(wordify(t.text));
        const zh = h("div", "en-zh", t.zh || "");
        b.append(zh);
        const tools = h("div", "en-msg-tools");
        tools.append(speakBtn(t.text));
        if (t.zh)
          tools.append(
            btn("en-mini", "中文", "顯示中文", () => {
              m.classList.toggle("zh-on");
            }),
          );
        for (const w of t.words || []) tools.append(hintChip(w, t.text));
        m.append(b, tools);
        return m;
      }
      function meBubble(t) {
        const m = h("div", "en-msg me");
        m.append(h("div", "en-bubble", t.text));
        const f = t.fix;
        if (f && (!f.ok || f.note)) {
          const card = h("div", `en-fix ${f.ok ? "ok" : ""}`);
          if (f.ok) {
            card.append(h("div", "en-fix-h", "✓ 說得很好"));
          } else {
            card.append(h("div", "en-fix-h", "更自然的說法"));
            const line = h("div", "en-fix-better");
            line.dataset.ctx = f.better;
            const txt = h("span");
            txt.append(wordify(f.better));
            line.append(txt, speakBtn(f.better));
            card.append(line);
          }
          if (f.note) card.append(h("div", "en-fix-note", f.note));
          m.append(card);
        } else if (f && f.ok) {
          m.append(h("div", "en-fix-okmark", "✓"));
        }
        return m;
      }
      function summaryCard(s) {
        const c = h("div", "en-summary");
        c.append(h("h3", null, "這次的總結"));
        if (s.comment) c.append(h("p", null, s.comment));
        if (s.mistakes.length) {
          c.append(h("h4", null, "值得注意的地方"));
          for (const m of s.mistakes) {
            const r = h("div", "en-sum-mistake");
            r.append(h("div", "en-said", m.said));
            const b = h("div", "en-better");
            b.append("→ ", m.better, speakBtn(m.better));
            r.append(b);
            if (m.note) r.append(h("div", "en-dim", m.note));
            c.append(r);
          }
        }
        if (s.phrases.length) {
          c.append(h("h4", null, "好用的說法(點一下查詢, 可以加入生字本)"));
          const chips = h("div", "en-chips");
          for (const p of s.phrases) chips.append(hintChip(p));
          c.append(chips);
        }
        const again = btn("en-btn primary", "同一個情境再練一次", null, () =>
          startChat({ group: chat.scene.group, title: chat.scene.title, setting: chat.scene.setting }),
        );
        c.append(again);
        return c;
      }
      function draw() {
        hd.querySelector("h2").textContent = chat.scene.title;
        let sub = hd.querySelector(".en-head-sub");
        if (!sub) {
          sub = h("div", "en-head-sub");
          hd.querySelector(".en-head-t").append(sub);
        }
        sub.textContent = chat.scene.setting;
        sub.title = chat.scene.setting;
        list.replaceChildren();
        for (const t of chat.turns) list.append(t.role === "ai" ? aiBubble(t) : meBubble(t));
        const ended = !!chat.summary;
        bar.hidden = ended;
        endBtn.hidden = ended;
        if (ended) list.append(summaryCard(chat.summary));
        scrollDown();
      }

      bar.onsubmit = async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text || bar.classList.contains("busy")) return;
        unlockSpeech();
        stopListening();
        stopSpeaking();
        bar.classList.add("busy");
        input.value = "";
        input.style.height = "auto";
        const mine = meBubble({ text });
        mine.classList.add("pending");
        list.append(mine, spinner("…"));
        scrollDown();
        try {
          chat = await api("POST", `/api/english/chats/${id}/say`, { text });
          if (closed || view !== "chat") return;
          draw();
          const last = chat.turns[chat.turns.length - 1];
          if (prefs.autoSpeak && last && last.role === "ai") speak(last.text, prefs);
          refreshStats();
        } catch (err) {
          mine.remove();
          list.lastChild.remove();
          input.value = text;
          toast(err.message, false);
        } finally {
          bar.classList.remove("busy");
          if (!mobile) input.focus();
        }
      };

      // ---- 用講的 ----
      function toggleListening() {
        if (recog) return stopListening();
        unlockSpeech();
        stopSpeaking();
        const r = new Recognition();
        r.lang = prefs.accent;
        r.interimResults = true;
        r.continuous = false;
        r.maxAlternatives = 1;
        const before = input.value ? input.value.trim() + " " : "";
        let final = "";
        r.onresult = (e) => {
          let interim = "";
          for (let i = e.resultIndex; i < e.results.length; i++) {
            if (e.results[i].isFinal) final += e.results[i][0].transcript;
            else interim += e.results[i][0].transcript;
          }
          input.value = before + final + interim;
        };
        r.onerror = (e) => {
          if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("沒有麥克風權限", false);
          else if (e.error !== "no-speech" && e.error !== "aborted") toast(`語音辨識失敗: ${e.error}`, false);
        };
        r.onend = () => {
          const wasMe = recog === r;
          if (wasMe) recog = null;
          mic.classList.remove("on");
          input.value = (before + final).trim() || input.value.trim();
          // 手機: 講完直接送出
          if (wasMe && mobile && final.trim()) bar.requestSubmit();
        };
        try {
          r.start();
          recog = r;
          mic.classList.add("on");
        } catch (e) {
          toast(`無法開始語音辨識: ${e.message}`, false);
        }
      }

      if (!chat) {
        list.append(spinner("載入中…"));
        try {
          chat = await api("GET", `/api/english/chats/${id}`);
        } catch (e) {
          list.replaceChildren(h("div", "en-err", e.message));
          return;
        }
      }
      if (closed) return;
      draw();
      if (fresh && prefs.autoSpeak && chat.turns[0]) speak(chat.turns[0].text, prefs);
      if (!mobile && !chat.summary) input.focus();
    }

    function stopListening() {
      if (!recog) return;
      const r = recog;
      recog = null;
      try {
        r.stop();
      } catch {}
    }

    // ================================================================ 閱讀
    async function renderReadHome() {
      main.append(header("閱讀", "AI 每天準備兩篇中等程度的短文, 也可以指定主題"));
      const form = h("form", "en-row en-card");
      const input = h("input", "en-input");
      input.placeholder = "指定主題, 例如: 半導體、遠端工作、日本自助旅行";
      input.maxLength = 100;
      const go2 = btn("en-btn primary", "寫一篇", null);
      go2.type = "submit";
      form.append(input, go2);
      main.append(form);
      const box = h("div");
      main.append(box);
      form.onsubmit = async (e) => {
        e.preventDefault();
        const topic = input.value.trim();
        if (!topic) return;
        go2.disabled = true;
        const sp = spinner("AI 正在寫文章(大約 20 秒)…");
        form.after(sp);
        try {
          const a = await api("POST", "/api/english/articles", { topic });
          if (view === "read") go("article", a.id);
        } catch (err) {
          toast(err.message, false);
        } finally {
          sp.remove();
          go2.disabled = false;
        }
      };

      const load = async () => {
        let d;
        try {
          d = await api("GET", "/api/english/articles");
        } catch (e) {
          box.replaceChildren(h("div", "en-err", e.message));
          return;
        }
        if (closed || view !== "read") return;
        box.replaceChildren();
        if (d.preparing) box.append(spinner("AI 正在準備今天的文章(大約 30 秒)…"));
        else if (d.error) box.append(h("div", "en-err", `今天的文章準備失敗: ${d.error}`));
        const byDate = new Map();
        for (const a of d.articles) {
          if (!byDate.has(a.date)) byDate.set(a.date, []);
          byDate.get(a.date).push(a);
        }
        const today = new Date().toLocaleDateString("sv");
        for (const [date, list] of byDate) {
          const sec = h("section", "en-scenes");
          sec.append(h("h3", "en-sec-title", date === today ? "今天" : date));
          const l = h("div", "en-list");
          for (const a of list) {
            const row = h("div", `en-item en-art${a.read ? " read" : ""}`);
            row.onclick = () => go("article", a.id);
            const t = h("div", "en-item-t");
            const ttl = h("b", null, a.title);
            t.append(ttl, h("span", "en-dim", `${a.title_zh}`));
            row.append(h("span", "en-tag", a.topic || (a.kind === "topic" ? "指定" : "每日")), t);
            row.append(h("span", "en-dim en-nowrap", a.read ? "讀過" : `${a.words} 字`));
            l.append(row);
          }
          sec.append(l);
          box.append(sec);
        }
        if (!d.articles.length && !d.preparing && !d.error) box.append(h("div", "en-empty", "還沒有文章"));
        if (d.preparing) pollTimer = setTimeout(load, 4000);
      };
      load();
    }

    async function renderArticle(id) {
      main.append(spinner("載入中…"));
      let a;
      try {
        a = await api("GET", `/api/english/articles/${id}`);
      } catch (e) {
        main.replaceChildren(h("div", "en-err", e.message));
        return;
      }
      if (closed || view !== "article") return;
      await loadWords().catch(() => {});
      main.replaceChildren();
      const art = h("article", `en-article${prefs.showZh ? " en-show-zh" : ""}`);
      let reading = -1;
      const playBtn = btn("en-btn", `${ICON.speak}<span>朗讀全文</span>`, null, () => {
        if (reading >= 0) return stopReading();
        readFrom(0);
      });
      const zhBtn = btn(`en-tool${prefs.showZh ? " on" : ""}`, "中", "全部顯示中文", () => {
        prefs.showZh = !prefs.showZh;
        savePrefs();
        zhBtn.classList.toggle("on", prefs.showZh);
        art.classList.toggle("en-show-zh", prefs.showZh);
      });
      main.append(header(a.title, [a.topic, a.title_zh].filter(Boolean).join(" · "), { back: () => go("read"), tools: [zhBtn, playBtn] }));

      const paras = a.paras.map((p, i) => {
        const el = h("div", "en-para");
        const en = h("p", "en-para-en");
        en.dataset.ctx = p.en;
        en.append(wordify(p.en));
        const zh = h("p", "en-zh", p.zh);
        const tools = h("div", "en-para-tools");
        tools.append(
          btn("en-ib en-speak", ICON.speak, "念這段", () => readFrom(i, true)),
          btn("en-mini", "中文", "這段的中文", () => el.classList.toggle("zh-on")),
          btn("en-mini", "解釋句子", "請 AI 解釋這段的一句", () => explainPara(el, p.en)),
        );
        el.append(en, zh, tools);
        art.append(el);
        return el;
      });

      function stopReading() {
        reading = -1;
        stopSpeaking();
        paras.forEach((p) => p.classList.remove("reading"));
        playBtn.querySelector("span").textContent = "朗讀全文";
      }
      function readFrom(i, one) {
        stopSpeaking();
        paras.forEach((p) => p.classList.remove("reading"));
        if (i >= paras.length) return stopReading();
        reading = i;
        playBtn.querySelector("span").textContent = "停止";
        paras[i].classList.add("reading");
        speak(a.paras[i].en, prefs, { onend: () => (one ? stopReading() : readFrom(i + 1)) });
      }

      async function explainPara(el, text) {
        let panel = el.querySelector(".en-explain");
        if (panel) return panel.remove();
        panel = h("div", "en-explain");
        panel.append(h("div", "en-dim", "要解釋哪一句?"));
        for (const s of sentences(text)) {
          const b = btn("en-sent", "", null, async () => {
            panel.replaceChildren(h("div", "en-explain-s", s), spinner("AI 解釋中…"));
            try {
              const r = await api("POST", "/api/english/explain", { text: s, context: text });
              panel.lastChild.remove();
              panel.append(h("div", "en-explain-zh", r.zh));
              for (const p of r.points) {
                const row = h("div", "en-point");
                row.append(h("b", null, p.en), h("span", null, p.zh));
                panel.append(row);
              }
            } catch (e) {
              panel.lastChild.replaceWith(h("div", "en-err", e.message));
            }
          });
          b.textContent = s;
          panel.append(b);
        }
        el.append(panel);
      }

      if (a.vocab.length) {
        const v = h("section", "en-card");
        v.append(h("h3", null, "重點單字(點一下查詢, 可以加入生字本)"));
        const chips = h("div", "en-chips");
        const whole = a.paras.map((p) => p.en).join(" ");
        for (const w of a.vocab) {
          const ctx = sentences(whole).find((s) => s.toLowerCase().includes(w.en.toLowerCase())) || "";
          chips.append(hintChip(w, ctx));
        }
        v.append(chips);
        art.append(v);
      }

      if (a.questions.length) {
        const q = h("section", "en-card en-quiz");
        q.append(h("h3", null, "理解測驗"));
        let answered = 0;
        a.questions.forEach((qq, qi) => {
          const box = h("div", "en-q");
          box.append(h("div", "en-q-t", `${qi + 1}. ${qq.q}`));
          const opts = h("div", "en-opts");
          qq.options.forEach((o, oi) => {
            const b = btn("en-opt", "", null, () => {
              if (box.classList.contains("done")) return;
              box.classList.add("done");
              b.classList.add(oi === qq.answer ? "right" : "wrong");
              opts.children[qq.answer].classList.add("right");
              if (qq.explain) box.append(h("div", "en-q-ex", qq.explain));
              if (++answered === a.questions.length) markRead();
            });
            b.textContent = o;
            opts.append(b);
          });
          box.append(opts);
          q.append(box);
        });
        art.append(q);
      }
      const done = btn("en-btn primary en-done", a.read ? "已讀完" : "讀完了", null, markRead);
      done.disabled = a.read;
      art.append(done);
      main.append(art);

      async function markRead() {
        if (a.read) return;
        a.read = true;
        done.disabled = true;
        done.textContent = "已讀完";
        try {
          await api("POST", `/api/english/articles/${a.id}/read`);
          refreshStats();
        } catch {}
      }
    }

    // ================================================================ 生字本
    async function renderWords() {
      main.append(header("生字本", stats ? `${stats.words} 個 · 今天要複習 ${stats.due} 個` : null));
      const form = h("form", "en-row en-card");
      const input = h("input", "en-input");
      input.placeholder = "查單字或片語, 例如: postpone、look forward to";
      input.maxLength = 60;
      input.autocapitalize = "off";
      const b = btn("en-btn primary", "查詢", null);
      b.type = "submit";
      form.append(input, b);
      form.onsubmit = (e) => {
        e.preventDefault();
        const w = input.value.trim();
        if (w) openWord(w, "");
        input.value = "";
      };
      const filter = h("input", "en-input en-filter");
      filter.type = "search";
      filter.placeholder = "在生字本裡找";
      const list = h("div", "en-list");
      main.append(form, filter, list);
      const draw = () => {
        const q = filter.value.trim().toLowerCase();
        list.replaceChildren();
        const shown = words.filter((w) => !q || w.word.toLowerCase().includes(q) || w.meaning.includes(q));
        if (!words.length) list.append(h("div", "en-empty", "還沒有生字。對話和閱讀時點英文的字, 就可以加進來"));
        const now = Date.now() / 1000;
        for (const w of shown) {
          const row = h("div", "en-item en-wrow");
          const t = h("div", "en-item-t");
          const top = h("div", "en-wrow-top");
          top.append(h("b", null, w.word));
          if (w.pos) top.append(h("span", "en-pos", w.pos));
          t.append(top, h("span", "en-dim", w.meaning));
          row.append(t);
          row.append(h("span", `en-dim en-nowrap${w.srs.due <= now ? " en-due" : ""}`, w.srs.due <= now ? "要複習" : `${fmtDate(w.srs.due)} 複習`));
          row.onclick = (e) => {
            if (e.target.closest("button")) return;
            const open = row.nextElementSibling && row.nextElementSibling.classList.contains("en-wdetail");
            list.querySelectorAll(".en-wdetail").forEach((x) => x.remove());
            if (open) return;
            const d = h("div", "en-wdetail");
            d.append(wordCard(w, { saved: true }));
            d.append(
              btn("en-btn danger", `${ICON.trash}<span>刪除</span>`, null, async () => {
                if (!confirm(`從生字本刪除「${w.word}」?`)) return;
                try {
                  await api("DELETE", `/api/english/words/${w.id}`);
                  words = words.filter((x) => x.id !== w.id);
                  draw();
                  refreshStats();
                } catch (err) {
                  toast(err.message, false);
                }
              }),
            );
            row.after(d);
          };
          list.append(row);
        }
      };
      filter.oninput = draw;
      list.append(spinner("載入中…"));
      try {
        await loadWords(true);
        if (view === "words") draw();
      } catch (e) {
        list.replaceChildren(h("div", "en-err", e.message));
      }
    }

    // ================================================================ 複習
    async function renderReview() {
      main.append(header("複習", "間隔重複: 快忘記的時候才出現"));
      const box = h("div", "en-review");
      main.append(box);
      box.append(spinner("載入中…"));
      try {
        await loadWords(true);
      } catch (e) {
        box.replaceChildren(h("div", "en-err", e.message));
        return;
      }
      const now = Date.now() / 1000;
      const due = shuffle(words.filter((w) => w.srs.due <= now)).slice(0, 30);
      box.replaceChildren();
      if (!due.length) {
        const next = words.map((w) => w.srs.due).sort((a, b) => a - b)[0];
        const c = h("div", "en-card en-center");
        c.append(h("div", "en-big", words.length ? "🎉" : "📖"));
        c.append(h("h3", null, words.length ? "今天的都複習完了" : "生字本是空的"));
        c.append(
          h(
            "p",
            "en-dim",
            words.length
              ? `下一個要複習的在 ${new Date(next * 1000).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
              : "對話和閱讀時點英文的字, 就可以加進來",
          ),
        );
        box.append(c);
        return;
      }
      const queue = due.map((w) => ({ w, again: false }));
      const total = queue.length;
      let doneCount = 0;
      let remembered = 0;
      const prog = h("div", "en-prog");
      const bar = h("div", "en-prog-bar");
      prog.append(bar);
      const label = h("div", "en-dim en-prog-label");
      const card = h("div", "en-card en-qcard");
      box.append(prog, label, card);

      const others = (w, n, key) => shuffle(words.filter((x) => x.id !== w.id && x[key] && x[key] !== w[key])).slice(0, n);
      function clozeOf(w) {
        if (!w.example) return null;
        const esc = w.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // 也接受字尾變化(go → goes, postpone → postponed)
        const stem = w.word.length > 4 && w.word.endsWith("e") ? esc.slice(0, -1) : esc;
        const re = new RegExp(`\\b${stem}[a-z]{0,3}\\b`, "i");
        const m = w.example.match(re);
        return m ? { before: w.example.slice(0, m.index), answer: m[0], after: w.example.slice(m.index + m[0].length) } : null;
      }
      function pickType(w) {
        if (w.srs.reps === 0 && !w.srs.lapses) return "card";
        const types = [["card", 2]];
        if (words.length >= 4 && clozeOf(w)) types.push(["cloze", 3]);
        if (words.length >= 4 && synth) types.push(["listen", 2]);
        types.push(["write", 1]);
        let r = Math.random() * types.reduce((s, t) => s + t[1], 0);
        for (const [t, wt] of types) if ((r -= wt) < 0) return t;
        return "card";
      }

      async function grade(item, g) {
        try {
          const r = await api("POST", `/api/english/words/${item.w.id}/review`, { grade: g });
          const i = words.findIndex((x) => x.id === r.id);
          if (i >= 0) words[i] = r;
        } catch (e) {
          toast(e.message, false);
        }
        if (g === 2) remembered++;
        // 忘了的這次最後再來一次
        if (g === 0 && !item.again) queue.push({ w: item.w, again: true });
        else doneCount++;
        next();
      }
      function gradeButtons(item, suggest) {
        const row = h("div", "en-grades");
        for (const [g, t] of [
          [0, "忘了"],
          [1, "模糊"],
          [2, "記得"],
        ]) {
          const b = btn(`en-btn grade g${g}${suggest === g ? " primary" : ""}`, t, null, () => grade(item, g));
          row.append(b);
        }
        return row;
      }
      function reveal(item, extra, suggest) {
        const info = h("div", "en-reveal");
        if (extra) info.append(extra);
        info.append(wordCard(item.w, { saved: true }));
        card.append(info);
        if (suggest === undefined) card.append(gradeButtons(item));
        else {
          // 選擇題: 對錯自動評分, 按下一個
          const nx = btn("en-btn primary en-next", "下一個", null, () => grade(item, suggest));
          card.append(nx);
          nx.focus();
        }
      }

      function next() {
        if (closed || view !== "review") return;
        stopSpeaking();
        const item = queue.shift();
        bar.style.width = `${(doneCount / total) * 100}%`;
        if (!item) {
          label.textContent = "";
          card.replaceChildren();
          card.classList.add("en-center");
          card.append(h("div", "en-big", "👏"), h("h3", null, `複習完了 ${total} 個`), h("p", "en-dim", `第一次就記得 ${remembered} 個`));
          card.append(btn("en-btn primary", "回到生字本", null, () => go("words")));
          refreshStats();
          return;
        }
        label.textContent = `${Math.min(doneCount + 1, total)} / ${total}${item.again ? " · 再一次" : ""}`;
        card.replaceChildren();
        card.classList.remove("en-center");
        const w = item.w;
        const type = item.again ? "card" : pickType(w);
        if (type === "card") {
          card.append(h("div", "en-q-kind", "這是什麼意思?"));
          const big = h("div", "en-q-word", w.word);
          card.append(big);
          if (w.ipa) card.append(h("div", "en-ipa en-center-t", w.ipa));
          const s = speakBtn(w.word);
          card.append(s);
          speak(w.word, prefs);
          const show = btn("en-btn primary en-next", "顯示答案", null, () => {
            show.remove();
            reveal(item);
          });
          card.append(show);
        } else if (type === "cloze") {
          const c = clozeOf(w);
          card.append(h("div", "en-q-kind", "填入適合的字"));
          const sent = h("div", "en-q-sent");
          const blank = h("span", "en-blank", "_____");
          sent.append(c.before, blank, c.after);
          card.append(sent);
          if (w.example_zh) card.append(h("div", "en-dim en-center-t", w.example_zh));
          const opts = h("div", "en-opts");
          const choices = shuffle([w, ...others(w, 3, "word")]);
          for (const o of choices) {
            const b = btn("en-opt", "", null, () => {
              if (opts.classList.contains("done")) return;
              opts.classList.add("done");
              const ok = o.id === w.id;
              b.classList.add(ok ? "right" : "wrong");
              [...opts.children][choices.indexOf(w)].classList.add("right");
              blank.textContent = c.answer;
              reveal(item, null, ok ? 2 : 0);
            });
            b.textContent = o.word;
            opts.append(b);
          }
          card.append(opts);
        } else if (type === "listen") {
          card.append(h("div", "en-q-kind", "聽聽看, 選出意思"));
          const s = btn("en-btn en-listen", `${ICON.speak}<span>再聽一次</span>`, null, () => speak(w.word, prefs));
          card.append(s);
          speak(w.word, prefs);
          const opts = h("div", "en-opts");
          const choices = shuffle([w, ...others(w, 3, "meaning")]);
          for (const o of choices) {
            const b = btn("en-opt", "", null, () => {
              if (opts.classList.contains("done")) return;
              opts.classList.add("done");
              const ok = o.id === w.id;
              b.classList.add(ok ? "right" : "wrong");
              [...opts.children][choices.indexOf(w)].classList.add("right");
              reveal(item, null, ok ? 2 : 0);
            });
            b.textContent = o.meaning;
            opts.append(b);
          }
          card.append(opts);
        } else {
          card.append(h("div", "en-q-kind", "用這個字造一個句子"));
          card.append(h("div", "en-q-word", w.word));
          card.append(h("div", "en-dim en-center-t", w.meaning));
          const form = h("form", "en-write");
          const ta = h("textarea", "en-input");
          ta.rows = 2;
          ta.placeholder = "寫一句英文, AI 幫你看用得對不對";
          const go3 = btn("en-btn primary", "請 AI 看看", null);
          go3.type = "submit";
          const skip = btn("en-btn", "跳過", null, () => {
            form.remove();
            reveal(item);
          });
          form.append(ta, h("div", "en-row", ""));
          form.lastChild.append(skip, go3);
          form.onsubmit = async (e) => {
            e.preventDefault();
            const sentence = ta.value.trim();
            if (!sentence) return;
            go3.disabled = true;
            const sp = spinner("AI 看看…");
            form.append(sp);
            try {
              const r = await api("POST", `/api/english/words/${w.id}/check`, { sentence });
              form.remove();
              const f = h("div", `en-fix ${r.ok ? "ok" : ""}`);
              f.append(h("div", "en-fix-h", r.ok ? "✓ 用得很好" : "可以改成"));
              if (!r.ok && r.better) f.append(h("div", "en-fix-better", r.better));
              if (r.note) f.append(h("div", "en-fix-note", r.note));
              reveal(item, f, r.ok ? 2 : 1);
            } catch (err) {
              sp.remove();
              go3.disabled = false;
              toast(err.message, false);
            }
          };
          card.append(form);
          if (!mobile) ta.focus();
        }
      }
      next();
    }

    renderNav();
    refreshStats();
    go("talk");

    return () => {
      closed = true;
      clearTimeout(pollTimer);
      stopSpeaking();
      stopListening();
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("english", EnglishApp);
