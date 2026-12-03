// cng6 音樂: 網頁播放器(PC 視窗與手機共用), 下載與播放清單
//
// - 播放器只有一個(MusicPlayer), 關掉視窗或離開頁面也會繼續播
//   PC: 選單列顯示正在播放; 手機: 分頁列上方浮出迷你播放列
// - 歌詞: <名稱>.<語言>.srt|lrc|vtt, 依播放時間同步捲動; 沒有歌詞的歌播放時自動從網路(LRCLIB)找
// - 依歌手、專輯瀏覽(歌手沒有標籤時從歌名「歌手 - 歌名」判斷); 依資料夾瀏覽(music 裡的子資料夾)
// - 下載、刪除、播放清單都執行 music 指令(和 CLI 相同, TUI 的 Message 會留紀錄)
"use strict";

const MusicPlayer = (() => {
  const audio = new Audio();
  audio.preload = "metadata";
  const STORE = "cng6.music";
  const listeners = new Set();
  const emit = () => listeners.forEach((f) => f());

  let lib = { tracks: [], playlists: [], downloads: [], plays: {}, version: 0 };
  const byFile = new Map();
  let queue = []; // 檔名
  let index = -1;
  let shuffle = false;
  let repeat = "all"; // off | all | one
  let source = "所有歌曲"; // 目前播放的來源(顯示用)

  try {
    const s = JSON.parse(localStorage.getItem(STORE)) || {};
    audio.volume = s.volume ?? 1;
    shuffle = !!s.shuffle;
    repeat = s.repeat || "all";
  } catch {
    /* 預設值 */
  }
  const save = () => {
    try {
      localStorage.setItem(STORE, JSON.stringify({ volume: audio.volume, shuffle, repeat }));
    } catch {
      /* 略過 */
    }
  };

  const enc = encodeURIComponent;
  const fileUrl = (f) => `/music/file/${enc(f)}`;
  const coverUrl = (t) => (t && t.cover ? `/music/cover/${enc(t.file)}` : null);

  function current() {
    return byFile.get(queue[index]) || null;
  }

  function setLibrary(data) {
    lib = data;
    byFile.clear();
    for (const t of data.tracks) byFile.set(t.file, t);
    // 刪掉的歌從佇列移除
    const cur = queue[index];
    queue = queue.filter((f) => byFile.has(f));
    index = cur && byFile.has(cur) ? queue.indexOf(cur) : Math.min(index, queue.length - 1);
    emit();
  }

  async function load() {
    const r = await fetch("/api/music", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setLibrary(await r.json());
    return lib;
  }

  function playAt(i) {
    if (i < 0 || i >= queue.length) return;
    index = i;
    counted = false;
    const t = current();
    audio.src = fileUrl(t.file);
    audio.play().catch(() => {});
    updateSession();
    emit();
    if (lib.lyrics_auto && !t.lyrics.length) fetchLyrics(t.file, true);
  }

  // ---- 從網路找歌詞 ----
  const lyricsState = new Map(); // 檔名 → searching | none | error
  async function fetchLyrics(file, auto = false) {
    if (lyricsState.get(file) === "searching") return;
    lyricsState.set(file, "searching");
    emit();
    try {
      const r = await fetch("/api/music/lyrics/fetch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file, auto }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      if (d.state === "found") {
        lyricsState.delete(file);
        await load().catch(() => {});
      } else lyricsState.set(file, d.state === "none" ? "none" : auto ? "skip" : "none");
    } catch (e) {
      lyricsState.set(file, "error");
      lyricsError = e.message;
    }
    emit();
  }
  let lyricsError = "";

  /** 播放一個清單, 從 file 開始 */
  function playList(files, file, name) {
    // 點的是正在播放的那首: 不重新播放, 只把佇列換成這個清單(之後的上一首/下一首依這個清單)
    if (file && queue[index] === file && audio.src) {
      queue = files.slice();
      source = name || "所有歌曲";
      index = queue.indexOf(file);
      if (audio.paused) audio.play().catch(() => {});
      emit();
      return;
    }
    queue = files.slice();
    source = name || "所有歌曲";
    let i = file ? queue.indexOf(file) : 0;
    if (shuffle && !file) i = Math.floor(Math.random() * queue.length);
    playAt(Math.max(0, i));
  }

  function next(auto = false) {
    if (!queue.length) return;
    if (auto && repeat === "one") return playAt(index);
    if (shuffle && queue.length > 1) {
      let i;
      do i = Math.floor(Math.random() * queue.length);
      while (i === index);
      return playAt(i);
    }
    if (index + 1 < queue.length) return playAt(index + 1);
    if (repeat === "all" || !auto) return playAt(0);
    audio.pause();
    emit();
  }

  function prev() {
    if (!queue.length) return;
    // 播超過 3 秒: 回到開頭
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    playAt(index > 0 ? index - 1 : queue.length - 1);
  }

  function toggle() {
    if (!current()) {
      if (lib.tracks.length) playList(lib.tracks.map((t) => t.file), null, "所有歌曲");
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }

  // ---- 播放紀錄: 聽超過 30 秒(或短歌的一半)才算一次 ----
  let counted = false;
  audio.addEventListener("timeupdate", () => {
    const t = current();
    if (counted || !t || !audio.duration) return;
    if (audio.currentTime < Math.min(30, audio.duration / 2)) return;
    counted = true;
    const p = (lib.plays[t.file] ||= { count: 0, last: 0 });
    p.count += 1;
    p.last = Math.floor(Date.now() / 1000);
    emit();
    fetch("/api/music/played", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: t.file }),
    }).catch(() => {});
  });

  // ---- 睡眠定時: 時間到(或這首播完)時慢慢調小聲再暫停 ----
  let sleep = null; // null | { until: ms } | { track: true }
  let sleepTimer = null;
  let fading = false;
  function setSleep(v) {
    clearTimeout(sleepTimer);
    sleep = null;
    if (typeof v === "number") {
      sleep = { until: Date.now() + v * 60000 };
      sleepTimer = setTimeout(sleepNow, v * 60000);
    } else if (v === "track") sleep = { track: true };
    emit();
  }
  function sleepNow() {
    sleep = null;
    if (audio.paused || fading) return emit();
    fading = true;
    const vol = audio.volume;
    let n = 0;
    const step = setInterval(() => {
      n += 1;
      audio.volume = Math.max(0, vol * (1 - n / 20));
      if (n >= 20) {
        clearInterval(step);
        audio.pause();
        audio.volume = vol;
        fading = false;
        emit();
      }
    }, 400);
    emit();
  }

  audio.addEventListener("ended", () => {
    if (sleep && sleep.track) {
      sleep = null;
      emit();
      return;
    }
    next(true);
  });
  ["play", "pause", "loadedmetadata", "volumechange"].forEach((e) => audio.addEventListener(e, emit));
  // 鎖定畫面: 播放狀態與進度
  ["play", "pause"].forEach((e) =>
    audio.addEventListener(e, () => {
      if ("mediaSession" in navigator) navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
    }),
  );
  audio.addEventListener("loadedmetadata", () => {
    try {
      if (isFinite(audio.duration)) {
        navigator.mediaSession.setPositionState({ duration: audio.duration, playbackRate: 1, position: audio.currentTime });
      }
    } catch {
      /* 不支援 */
    }
  });
  audio.addEventListener("error", () => {
    // 檔案被刪除或格式不支援: 跳下一首
    if (current()) setTimeout(() => next(true), 800);
  });

  // ---- 鎖定畫面 / 耳機按鍵 ----
  function updateSession() {
    if (!("mediaSession" in navigator)) return;
    const t = current();
    if (!t) return;
    const art = coverUrl(t);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artist || "",
      album: t.album || source,
      artwork: art ? [{ src: art, sizes: "512x512" }] : [],
    });
    setHandlers();
  }
  // 鎖定畫面的按鈕: 上一首 / 下一首
  // iOS 預設會顯示 -10 秒 / +10 秒並擋掉上一首/下一首; 把快退/快轉設成 null 才會換成上一首/下一首。
  // iOS 換歌後有時會忘記, 所以每次換歌都重新設定一次。
  function setHandlers() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* 這個瀏覽器不支援這個動作 */
      }
    };
    set("play", () => audio.play());
    set("pause", () => audio.pause());
    set("previoustrack", prev);
    set("nexttrack", () => next());
    set("seekbackward", null);
    set("seekforward", null);
    set("seekto", (d) => (audio.currentTime = d.seekTime));
  }
  setHandlers();

  // ---- 指令 ----
  function quoteArg(a) {
    if (a !== "" && !/[\s"'\\]/.test(a)) return a;
    return `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  async function command(line) {
    const r = await Apps.exec(line);
    await load().catch(() => {});
    return r;
  }

  /** 刪除歌曲; 正在播放的那首會先跳到下一首 */
  async function deleteTrack(file) {
    if (queue[index] === file) {
      if (queue.length > 1) next();
      else {
        audio.pause();
        audio.removeAttribute("src");
      }
    }
    return command(`/music delete ${quoteArg(file)}`);
  }

  /** 改了檔名: 佇列裡的也換掉, 正在播的那首從原本的位置繼續 */
  function renamed(from, to) {
    queue = queue.map((f) => (f === from ? to : f));
    if (queue[index] === to && audio.src) {
      const pos = audio.currentTime;
      const playing = !audio.paused;
      audio.src = fileUrl(to);
      audio.addEventListener("loadedmetadata", () => (audio.currentTime = pos), { once: true });
      if (playing) audio.play().catch(() => {});
    }
    if (lib.plays[from]) {
      lib.plays[to] = lib.plays[from];
      delete lib.plays[from];
    }
  }

  return {
    audio,
    renamed,
    fetchLyrics,
    lyricsState: (f) => lyricsState.get(f) || "",
    get lyricsError() {
      return lyricsError;
    },
    setSleep,
    get sleep() {
      return sleep;
    },
    on: (f) => (listeners.add(f), () => listeners.delete(f)),
    get lib() {
      return lib;
    },
    track: (f) => byFile.get(f),
    current,
    get queue() {
      return queue;
    },
    get source() {
      return source;
    },
    get shuffle() {
      return shuffle;
    },
    get repeat() {
      return repeat;
    },
    setShuffle(v) {
      shuffle = v;
      save();
      emit();
    },
    cycleRepeat() {
      repeat = { off: "all", all: "one", one: "off" }[repeat];
      save();
      emit();
    },
    setVolume(v) {
      audio.volume = v;
      save();
    },
    load,
    playList,
    playAt,
    next,
    prev,
    toggle,
    command,
    deleteTrack,
    quoteArg,
    coverUrl,
  };
})();

// ==========================================================================
// 歌詞: srt / vtt / lrc → [{ t, text }]
// ==========================================================================
const Lyrics = (() => {
  const LANG_ORDER = ["zh-TW", "zh-Hant", "zh-HK", "zh", "zh-Hans", "zh-CN", "ja", "en", ""];

  function pickLang(list) {
    const pref = (() => {
      try {
        return localStorage.getItem("cng6.music.lang");
      } catch {
        return null;
      }
    })();
    const langs = list.map((l) => l.lang);
    if (pref && langs.includes(pref)) return pref;
    for (const l of LANG_ORDER) if (langs.includes(l)) return l;
    return langs[0];
  }

  const toSec = (h, m, s, ms) => +h * 3600 + +m * 60 + +s + +(ms || 0) / 10 ** String(ms || "").length;

  function parse(text) {
    const out = [];
    text = text.replace(/\r/g, "");
    if (/^\s*\[\d+:\d+/m.test(text) && !/-->/.test(text)) {
      // LRC: [mm:ss.xx] 文字
      for (const line of text.split("\n")) {
        const tags = [...line.matchAll(/\[(\d+):(\d+)(?:[.:](\d+))?\]/g)];
        const body = line.replace(/\[[^\]]*\]/g, "").trim();
        for (const m of tags) out.push({ t: toSec(0, m[1], m[2], m[3]), text: body });
      }
    } else {
      // SRT / VTT: 時間 --> 時間 + 文字
      for (const block of text.split(/\n\s*\n/)) {
        const m = block.match(/(?:(\d+):)?(\d+):(\d+)[,.](\d+)\s*-->/);
        if (!m) continue;
        const lines = block.split("\n");
        const i = lines.findIndex((l) => l.includes("-->"));
        const body = lines
          .slice(i + 1)
          .join("\n")
          .replace(/<[^>]+>/g, "")
          .replace(/\{[^}]+\}/g, "")
          .trim();
        if (body) out.push({ t: toSec(m[1] || 0, m[2], m[3], m[4]), text: body });
      }
    }
    // 相同文字連續出現(自動字幕常見)只留一次
    out.sort((a, b) => a.t - b.t);
    return out.filter((l, i) => l.text && (i === 0 || l.text !== out[i - 1].text));
  }

  const cache = new Map();
  async function load(file) {
    if (cache.has(file)) return cache.get(file);
    const r = await fetch(`/music/lyrics/${encodeURIComponent(file)}`);
    const lines = r.ok ? parse(await r.text()) : [];
    cache.set(file, lines);
    return lines;
  }

  /** 把歌詞畫進 el, 跟著播放進度捲動; 回傳停止函式 */
  function mount(el, { onLang } = {}) {
    let lines = [];
    let rows = [];
    let active = -1;
    let file = null;
    let userScroll = 0;
    el.classList.add("mu-lyrics");
    el.addEventListener("wheel", () => (userScroll = Date.now()), { passive: true });
    el.addEventListener("touchmove", () => (userScroll = Date.now()), { passive: true });

    async function setTrack() {
      const t = MusicPlayer.current();
      const key = t ? `${t.file}|${t.lyrics.map((l) => l.file).join()}|${MusicPlayer.lyricsState(t.file)}` : null;
      if (key === file) return;
      file = key;
      el.replaceChildren();
      rows = [];
      active = -1;
      if (!t || !t.lyrics.length) {
        const e = document.createElement("div");
        e.className = "mu-lyrics-empty";
        const st = t ? MusicPlayer.lyricsState(t.file) : "";
        e.textContent = !t
          ? "還沒有播放"
          : st === "searching"
            ? "正在從網路找歌詞…"
            : st === "none"
              ? "網路上找不到這首歌的歌詞"
              : st === "error"
                ? `找歌詞失敗: ${MusicPlayer.lyricsError}`
                : "這首歌沒有歌詞";
        el.appendChild(e);
        // 手動再找一次(自動找不到的, 改了歌名或歌手之後可以再試)
        if (t && st !== "searching") {
          const b = document.createElement("button");
          b.className = "mu-btn mu-lyrics-find";
          b.textContent = st === "none" || st === "error" ? "再找一次" : "從網路找歌詞";
          b.addEventListener("click", () => MusicPlayer.fetchLyrics(t.file, false));
          el.appendChild(b);
          const note = document.createElement("div");
          note.className = "mu-lyrics-note";
          note.textContent = "用歌名和歌手在 LRCLIB 搜尋有時間軸的歌詞; 找不到時可以先改好歌名、歌手再試";
          el.appendChild(note);
        }
        onLang && onLang(t, null);
        return;
      }
      const lang = pickLang(t.lyrics);
      onLang && onLang(t, lang);
      const lf = t.lyrics.find((l) => l.lang === lang) || t.lyrics[0];
      lines = await load(lf.file);
      if (file !== key) return;
      rows = lines.map((l) => {
        const d = document.createElement("div");
        d.className = "mu-ly";
        d.textContent = l.text;
        d.addEventListener("click", () => (MusicPlayer.audio.currentTime = l.t));
        el.appendChild(d);
        return d;
      });
      if (!rows.length) {
        const e = document.createElement("div");
        e.className = "mu-lyrics-empty";
        e.textContent = "歌詞是空的";
        el.appendChild(e);
      }
      sync();
    }

    function sync() {
      const now = MusicPlayer.audio.currentTime + 0.25;
      let i = -1;
      for (let k = 0; k < lines.length && lines[k].t <= now; k++) i = k;
      if (i === active) return;
      rows[active]?.classList.remove("on");
      active = i;
      const row = rows[i];
      if (!row) return;
      row.classList.add("on");
      // 使用者手動捲動後 4 秒內不自動捲
      if (Date.now() - userScroll > 4000) {
        el.scrollTo({ top: row.offsetTop - el.clientHeight / 2 + row.offsetHeight / 2, behavior: "smooth" });
      }
    }

    const off = MusicPlayer.on(setTrack);
    const tick = () => sync();
    MusicPlayer.audio.addEventListener("timeupdate", tick);
    setTrack();
    return {
      refresh() {
        file = null;
        setTrack();
      },
      stop() {
        off();
        MusicPlayer.audio.removeEventListener("timeupdate", tick);
      },
    };
  }

  return { mount, pickLang, LANG_ORDER };
})();

// ==========================================================================
// 畫面
// ==========================================================================
const MusicApp = (() => {
  const ICON = {
    play: `<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`,
    pause: `<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>`,
    prev: `<svg viewBox="0 0 24 24"><path d="M6 5h2v14H6zM20 5.5v13L9.5 12z" fill="currentColor"/></svg>`,
    next: `<svg viewBox="0 0 24 24"><path d="M16 5h2v14h-2zM4 5.5v13L14.5 12z" fill="currentColor"/></svg>`,
    shuffle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>`,
    repeat: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/></svg>`,
    lyrics: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.4A8 8 0 1 1 21 12z"/><path d="M8 10h8M8 14h5"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>`,
    more: `<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/></svg>`,
    note: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
    mute: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/></svg>`,
    volume: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg>`,
    down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg>`,
    mic: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>`,
    disc: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>`,
    back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>`,
    folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
    edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`,
    clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
    star: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1.1 6.2L12 17.4l-5.6 2.9 1.1-6.2L3 9.7l6.2-.9z"/></svg>`,
    moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>`,
    listAdd: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h12M3 12h12M3 18h7M18 14v7M14.5 17.5h7"/></svg>`,
  };

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function btn(icon, title, cls = "mu-ib") {
    const b = h("button", cls);
    b.innerHTML = ICON[icon];
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  }
  const fmt = (s) => {
    if (!isFinite(s) || s < 0) return "0:00";
    s = Math.floor(s);
    const h_ = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, "0");
    return h_ ? `${h_}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  };

  /** 多久以前(最近播放) */
  function ago(ts) {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))} 分鐘前`;
    if (s < 86400) return `${Math.round(s / 3600)} 小時前`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} 天前`;
    return new Date(ts * 1000).toLocaleDateString();
  }

  function coverEl(t, cls) {
    const c = h("span", cls);
    const url = MusicPlayer.coverUrl(t);
    if (url) {
      const img = h("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = "";
      img.src = url;
      img.onerror = () => img.remove();
      c.appendChild(img);
    }
    c.insertAdjacentHTML("afterbegin", ICON.note);
    return c;
  }

  // ---- 提示 ----
  function toast(root, text, ok = true) {
    let t = root.querySelector(".mu-toast");
    if (!t) {
      t = h("div", "mu-toast");
      root.appendChild(t);
    }
    t.textContent = text;
    t.dataset.ok = ok;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), 2600);
  }

  // ---- 選單(PC: 浮動; 手機: 底部選單) ----
  function popMenu(root, anchor, items, mobile) {
    root.querySelector(".mu-menu-wrap")?.remove();
    const wrap = h("div", `mu-menu-wrap ${mobile ? "sheet" : ""}`);
    const menu = h("div", "mu-menu");
    for (const it of items) {
      if (it === "-") {
        menu.appendChild(h("div", "mu-menu-sep"));
        continue;
      }
      if (it.header) {
        menu.appendChild(h("div", "mu-menu-head", it.header));
        continue;
      }
      const b = h("button", `mu-menu-item ${it.danger ? "danger" : ""}`, it.label);
      b.disabled = !!it.disabled;
      b.addEventListener("click", () => {
        wrap.remove();
        it.action();
      });
      menu.appendChild(b);
    }
    if (mobile) menu.appendChild(Object.assign(h("button", "mu-menu-item cancel", "取消"), { onclick: () => wrap.remove() }));
    wrap.appendChild(menu);
    wrap.addEventListener("pointerdown", (e) => e.target === wrap && wrap.remove());
    root.appendChild(wrap);
    if (!mobile) {
      const r = anchor.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      const mw = menu.offsetWidth;
      const mh = menu.offsetHeight;
      let x = r.right - rr.left - mw;
      let y = r.bottom - rr.top + 4;
      if (y + mh > rr.height - 8) y = r.top - rr.top - mh - 4;
      menu.style.left = `${Math.max(8, x)}px`;
      menu.style.top = `${Math.max(8, y)}px`;
    }
  }

  // ======================================================================
  function mount(el, { device = "pc" } = {}) {
    const mobile = device === "mobile";
    el.classList.add("mu-root", mobile ? "mu-mobile" : "mu-pc");
    el.innerHTML = `
      <aside class="mu-side">
        <div class="mu-search"><input type="search" placeholder="搜尋歌曲、歌手" spellcheck="false" enterkeyhint="search"></div>
        <nav class="mu-nav"></nav>
      </aside>
      <section class="mu-main">
        <header class="mu-head"></header>
        <div class="mu-body"></div>
      </section>
      <aside class="mu-lyrics-panel" hidden>
        <div class="mu-lyrics-head"><b>歌詞</b><select class="mu-lang" aria-label="歌詞語言"></select></div>
        <div class="mu-lyrics-box"></div>
      </aside>
      <footer class="mu-bar"></footer>`;
    const nav = el.querySelector(".mu-nav");
    const head = el.querySelector(".mu-head");
    const body = el.querySelector(".mu-body");
    const bar = el.querySelector(".mu-bar");
    const search = el.querySelector(".mu-search input");
    const lyPanel = el.querySelector(".mu-lyrics-panel");
    const langSel = el.querySelector(".mu-lang");
    let view = { kind: "all" }; // all | playlist(name) | downloads | playlists(手機)
    let closed = false;

    // ---------------------------------------------------------- 側欄
    function renderNav() {
      const lib = MusicPlayer.lib;
      nav.replaceChildren();
      const item = (label, count, v, icon) => {
        const b = h("button", `mu-nav-item ${sameView(v) ? "on" : ""}`);
        if (icon) b.insertAdjacentHTML("beforeend", ICON[icon]);
        b.append(h("span", "mu-nav-label", label));
        if (count != null) b.append(h("span", "mu-nav-count", String(count)));
        b.addEventListener("click", () => {
          view = v;
          search.value = "";
          render();
        });
        return b;
      };
      const running = lib.downloads.filter((d) => d.state === "running").length;
      nav.append(item("所有歌曲", lib.tracks.length, { kind: "all" }, "note"));
      nav.append(item("歌手", null, { kind: "artists" }, "mic"));
      nav.append(item("專輯", null, { kind: "albums" }, "disc"));
      if (hasFolders()) nav.append(item("資料夾", null, { kind: "folders", name: "" }, "folder"));
      nav.append(item("最近播放", null, { kind: "recent" }, "clock"));
      nav.append(item("最常聽", null, { kind: "top" }, "star"));
      nav.append(item("下載", running || null, { kind: "downloads" }, "download"));
      const ph = h("div", "mu-nav-head");
      ph.append(h("span", null, "播放清單"));
      const add = h("button", "mu-nav-add", "+");
      add.title = "新增播放清單";
      add.addEventListener("click", createPlaylist);
      ph.append(add);
      nav.append(ph);
      for (const p of lib.playlists) nav.append(item(p.name, p.files.length, { kind: "playlist", name: p.name }));
      if (!lib.playlists.length) nav.append(h("div", "mu-nav-empty", "按 + 建立播放清單"));
    }
    // 歌手、專輯的清單與單一歌手/專輯都算同一個側欄項目
    const parentKind = (k) => ({ artist: "artists", album: "albums" })[k] || k;
    const sameView = (v) =>
      (v.kind === view.kind && (v.name === view.name || v.kind === "folders")) || (v.kind !== view.kind && v.kind === parentKind(view.kind));

    async function createPlaylist({ stay = false } = {}) {
      const name = prompt("播放清單名稱");
      if (!name || !name.trim()) return null;
      const r = await MusicPlayer.command(`/music playlist create ${MusicPlayer.quoteArg(name.trim())}`);
      toast(el, r.text || "已建立", r.ok);
      if (!r.ok) return null;
      if (!stay) {
        view = { kind: "playlist", name: name.trim() };
        render();
      }
      return name.trim();
    }

    // ---------------------------------------------------------- 列表
    /** 有播放紀錄的歌: 最近播放(依時間)或最常聽(依次數), 各 50 首 */
    function playedFiles(kind) {
      const plays = MusicPlayer.lib.plays || {};
      const key = kind === "top" ? (f) => [plays[f].count, plays[f].last] : (f) => [plays[f].last, 0];
      return Object.keys(plays)
        .filter((f) => MusicPlayer.track(f) && plays[f].count > 0)
        .sort((a, b) => {
          const [x1, x2] = key(a);
          const [y1, y2] = key(b);
          return y1 - x1 || y2 - x2;
        })
        .slice(0, 50);
    }

    function filesOfView() {
      const lib = MusicPlayer.lib;
      if (view.kind === "recent" || view.kind === "top") return playedFiles(view.kind);
      if (view.kind === "playlist") {
        const p = lib.playlists.find((p) => p.name === view.name);
        return p ? p.files.filter((f) => MusicPlayer.track(f)) : [];
      }
      if (view.kind === "artist") return lib.tracks.filter((t) => artistOf(t) === view.name).map((t) => t.file);
      if (view.kind === "folders") return lib.tracks.filter((t) => folderOf(t.file) === view.name).map((t) => t.file);
      if (view.kind === "album") return lib.tracks.filter((t) => t.album === view.name).map((t) => t.file);
      return lib.tracks.map((t) => t.file);
    }

    // ---------------------------------------------------------- 資料夾
    /** 歌曲所在的資料夾(相對於 music 資料夾; 最上層是 "") */
    const folderOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
    const hasFolders = () => MusicPlayer.lib.tracks.some((t) => t.file.includes("/"));
    /** dir 底下(含子資料夾)的歌 */
    const filesUnder = (dir) => MusicPlayer.lib.tracks.map((t) => t.file).filter((f) => !dir || f.startsWith(`${dir}/`));
    /** dir 裡的子資料夾: [{name, path, count}] */
    function subFolders(dir) {
      const m = new Map();
      for (const t of MusicPlayer.lib.tracks) {
        const rest = dir ? (t.file.startsWith(`${dir}/`) ? t.file.slice(dir.length + 1) : null) : t.file;
        if (rest == null || !rest.includes("/")) continue;
        const name = rest.slice(0, rest.indexOf("/"));
        m.set(name, (m.get(name) || 0) + 1);
      }
      return [...m.entries()].map(([name, count]) => ({ name, path: dir ? `${dir}/${name}` : name, count })).sort((a, b) => a.name.localeCompare(b.name, "zh-Hant", { numeric: true }));
    }
    function folderRows(list) {
      const match = ZhFold.matcher(search.value.trim());
      for (const d of subFolders(view.name)) {
        if (match && !match(d.name)) continue;
        const row = h("button", "mu-row mu-pl-row mu-folder");
        const ic = h("span", "mu-cover mu-folder-ic");
        ic.innerHTML = ICON.folder;
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", d.name), h("div", "mu-row-sub", `${d.count} 首`));
        row.append(ic, txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: "folders", name: d.path };
          search.value = "";
          render();
        });
        list.append(row);
      }
    }

    // ---------------------------------------------------------- 歌手、專輯
    const UNKNOWN = "(不明的歌手)";
    /** 歌手: 標籤; 沒有時從歌名或檔名「歌手 - 歌名」取前面 */
    function artistOf(t) {
      if (t.artist) return t.artist.trim();
      const name = t.title.includes(" - ") ? t.title : t.file.replace(/\.[^.]+$/, "");
      const i = name.indexOf(" - ");
      return i > 0 ? name.slice(0, i).trim() : UNKNOWN;
    }
    /** 歌手或專輯的清單: [{name, tracks}], 歌曲多的在前 */
    function groups(kind) {
      const m = new Map();
      for (const t of MusicPlayer.lib.tracks) {
        const k = kind === "artists" ? artistOf(t) : t.album;
        if (!k) continue;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(t);
      }
      return [...m.entries()]
        .map(([name, tracks]) => ({ name, tracks }))
        .sort((a, b) => (a.name === UNKNOWN) - (b.name === UNKNOWN) || b.tracks.length - a.tracks.length || a.name.localeCompare(b.name, "zh-Hant"));
    }
    function renderGroups(kind) {
      const label = kind === "artists" ? "歌手" : "專輯";
      const all = groups(kind);
      const match = ZhFold.matcher(search.value.trim());
      const shown = match ? all.filter((g) => match(g.name, ...g.tracks.map((t) => t.title))) : all;
      const ht = h("div", "mu-head-text");
      ht.append(h("h2", null, label), h("span", "mu-head-sub", `${all.length} 個${match ? ` · 找到 ${shown.length} 個` : ""}`));
      head.append(ht);
      const list = h("div", "mu-list");
      for (const g of shown) {
        const row = h("button", `mu-row mu-pl-row mu-group ${kind === "artists" ? "artist" : ""}`);
        row.append(coverEl(g.tracks.find((t) => t.cover) || g.tracks[0], "mu-cover"));
        const txt = h("div", "mu-row-text");
        const sub = kind === "artists" ? (() => {
          const albums = new Set(g.tracks.map((t) => t.album).filter(Boolean)).size;
          return `${g.tracks.length} 首${albums ? ` · ${albums} 張專輯` : ""}`;
        })() : `${artistOf(g.tracks[0])} · ${g.tracks.length} 首`;
        txt.append(h("div", "mu-row-title", g.name), h("div", "mu-row-sub", sub));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: kind === "artists" ? "artist" : "album", name: g.name };
          search.value = "";
          render();
        });
        list.append(row);
      }
      if (!shown.length) {
        list.append(h("div", "mu-empty", match ? `找不到「${search.value}」` : kind === "artists" ? "還沒有歌曲" : "歌曲都沒有專輯資訊(可以在歌曲的 ⋯ → 編輯資訊 填寫)"));
      }
      body.append(list);
    }

    let renderedView = null; // 上一次畫的是哪個畫面(用來決定要不要保留捲動位置)
    function render() {
      if (closed) return;
      const viewKey = JSON.stringify([view, search.value]);
      const sameView = viewKey === renderedView;
      const keepScroll = body.scrollTop;
      renderedView = viewKey;
      renderNav();
      head.replaceChildren();
      body.replaceChildren();
      if (mobile) renderMobileTabs();
      if (view.kind === "downloads") return renderDownloads();
      if (view.kind === "playlists") return renderPlaylistIndex();
      if (view.kind === "artists" || view.kind === "albums") {
        renderGroups(view.kind);
        body.scrollTop = sameView ? keepScroll : 0;
        return;
      }
      const lib = MusicPlayer.lib;
      if (view.kind === "playlist" && !lib.playlists.some((p) => p.name === view.name)) view = { kind: "all" };

      const files = filesOfView();
      // 繁簡不分、大小寫不分(ZhFold 把繁體字轉成簡體再比對, 顯示不變);
      // 空白分開的每個詞都要出現(在歌名、歌手或檔名裡), 例如「周杰倫 晴天」
      const q = search.value.trim();
      const match = ZhFold.matcher(q);
      const shown = files.filter((f) => {
        if (!match) return true;
        const t = MusicPlayer.track(f);
        return match(t.title, t.artist, f);
      });
      const folderTitle = view.kind === "folders" ? (view.name ? view.name.split("/").pop() : "資料夾") : null;
      const title = folderTitle || { playlist: view.name, artist: view.name, album: view.name, recent: "最近播放", top: "最常聽" }[view.kind] || "所有歌曲";

      // 標題列(單一歌手、專輯、子資料夾: 有回上一層的按鈕)
      if (view.kind === "artist" || view.kind === "album" || (view.kind === "folders" && view.name)) {
        const back = h("button", "mu-back");
        const up = view.kind === "folders" ? folderOf(view.name) : null;
        back.innerHTML = `${ICON.back}<span>${view.kind === "artist" ? "歌手" : view.kind === "album" ? "專輯" : up ? up.split("/").pop() : "資料夾"}</span>`;
        back.setAttribute("data-edge-back", "");
        back.addEventListener("click", () => {
          view = view.kind === "folders" ? { kind: "folders", name: up } : { kind: parentKind(view.kind) };
          render();
        });
        head.append(back);
      }
      const ht = h("div", "mu-head-text");
      // 資料夾: 播放這個資料夾裡(含子資料夾)的歌
      const under = view.kind === "folders" ? filesUnder(view.name) : null;
      ht.append(h("h2", null, title), h("span", "mu-head-sub", `${under ? under.length : files.length} 首${q ? ` · 找到 ${shown.length} 首` : ""}`));
      head.append(ht);
      const actions = h("div", "mu-head-actions");
      // 搜尋時只播找到的歌(點單首歌則是整個清單)
      const toPlay = under && !q ? under : shown;
      const playAll = h("button", "mu-btn primary", q ? `播放找到的 ${shown.length} 首` : "播放");
      playAll.disabled = !toPlay.length;
      playAll.addEventListener("click", () => MusicPlayer.playList(toPlay, null, q ? `${title} · 搜尋「${q}」` : title));
      actions.append(playAll);
      if (view.kind === "playlist") {
        const more = btn("more", "播放清單選項");
        more.addEventListener("click", () =>
          popMenu(
            el,
            more,
            [
              { label: "重新命名…", action: renamePlaylist },
              { label: "刪除播放清單", danger: true, action: deletePlaylist },
            ],
            mobile,
          ),
        );
        actions.append(more);
      }
      head.append(actions);

      // 歌曲(資料夾: 先列子資料夾)
      const list = h("div", "mu-list");
      if (view.kind === "folders") folderRows(list);
      const cur = MusicPlayer.current();
      shown.forEach((f, i) => {
        const t = MusicPlayer.track(f);
        const row = h("div", `mu-row ${cur && cur.file === f ? "playing" : ""}`);
        row.dataset.file = f;
        row.tabIndex = 0;
        row.append(coverEl(t, "mu-cover"));
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", t.title));
        const sub = h("div", "mu-row-sub");
        if (t.artist) sub.append(document.createTextNode(t.artist));
        // 子資料夾裡的歌: 標上資料夾(資料夾畫面裡不用)
        if (view.kind !== "folders" && f.includes("/")) sub.append(h("span", "mu-tag mu-tag-folder", folderOf(f)));
        if (t.lyrics.length) sub.append(h("span", "mu-tag", "歌詞"));
        const pl = (MusicPlayer.lib.plays || {})[f];
        if (pl && (view.kind === "recent" || view.kind === "top")) {
          sub.append(h("span", "mu-tag", view.kind === "top" ? `${pl.count} 次` : ago(pl.last)));
        }
        txt.append(sub);
        row.append(txt, h("span", "mu-row-dur", fmt(t.duration)));
        const more = btn("more", "更多");
        more.addEventListener("click", (e) => {
          e.stopPropagation();
          trackMenu(t, more, i);
        });
        row.append(more);
        const play = () => {
          // 佇列是整個清單(所有歌曲或這個播放清單), 從點的這首開始;
          // 搜尋只是用來找歌, 不限制接下來播什麼(要只播找到的歌用上面的「播放」)
          MusicPlayer.playList(files, f, title);
          // 手機: 直接進入單曲播放頁
          if (mobile) el.classList.add("mu-full");
        };
        row.addEventListener("click", play);
        row.addEventListener("keydown", (e) => {
          if (e.key === "Enter") play();
        });
        list.appendChild(row);
      });
      if (!shown.length && !(view.kind === "folders" && list.children.length)) {
        list.appendChild(
          h(
            "div",
            "mu-empty",
            q
              ? `找不到「${search.value}」`
              : view.kind === "recent" || view.kind === "top"
                ? "還沒有播放紀錄(一首歌聽超過 30 秒才會記錄)"
                : view.kind === "playlist" ? "這個播放清單是空的, 在歌曲的 ⋯ 選單選「加入播放清單」" : "music 資料夾裡還沒有歌曲",
          ),
        );
      }
      body.appendChild(list);
      // 同一個畫面重畫(下載進度、清單變動): 留在原本捲到的地方; 換了畫面: 捲到正在播放的歌
      if (sameView) body.scrollTop = keepScroll;
      else revealPlaying();
    }

    /** 加入播放清單的選單項目; skip: 不列出的清單(例如目前正在看的) */
    function playlistItems(t, skip) {
      const items = [{ header: `加入播放清單 · ${t.title}` }];
      for (const p of MusicPlayer.lib.playlists) {
        if (p.name === skip) continue;
        const has = p.files.includes(t.file);
        items.push({
          label: has ? `已在「${p.name}」` : `加入「${p.name}」`,
          disabled: has,
          action: () => addTo(p.name, t.file),
        });
      }
      items.push({
        label: "加入新的播放清單…",
        action: async () => {
          const name = await createPlaylist({ stay: true });
          if (name) addTo(name, t.file);
        },
      });
      return items;
    }

    function trackMenu(t, anchor) {
      const items = playlistItems(t, view.kind === "playlist" ? view.name : null);
      items.push("-");
      if (view.kind === "playlist") {
        items.push({ label: `從「${view.name}」移除`, action: () => removeFrom(view.name, t.file) });
      }
      items.push({ label: "編輯資訊…", action: () => editTrack(t) });
      items.push({ label: "刪除歌曲…", danger: true, action: () => confirmDelete(t) });
      popMenu(el, anchor, items, mobile);
    }

    async function addTo(name, file) {
      const r = await MusicPlayer.command(`/music playlist add ${MusicPlayer.quoteArg(name)} ${MusicPlayer.quoteArg(file)}`);
      toast(el, r.ok ? `已加入「${name}」` : r.text, r.ok);
    }
    async function removeFrom(name, file) {
      const r = await MusicPlayer.command(`/music playlist remove ${MusicPlayer.quoteArg(name)} ${MusicPlayer.quoteArg(file)}`);
      toast(el, r.ok ? `已從「${name}」移除` : r.text, r.ok);
    }
    async function renamePlaylist() {
      const name = prompt("新的名稱", view.name);
      if (!name || !name.trim() || name.trim() === view.name) return;
      const r = await MusicPlayer.command(`/music playlist rename ${MusicPlayer.quoteArg(view.name)} ${MusicPlayer.quoteArg(name.trim())}`);
      toast(el, r.text, r.ok);
      if (r.ok) {
        view = { kind: "playlist", name: name.trim() };
        render();
      }
    }
    async function deletePlaylist() {
      if (!confirm(`刪除播放清單「${view.name}」?\n歌曲不會被刪除。`)) return;
      const r = await MusicPlayer.command(`/music playlist delete ${MusicPlayer.quoteArg(view.name)}`);
      toast(el, r.text, r.ok);
      view = mobile ? { kind: "playlists" } : { kind: "all" };
      render();
    }
    /** 編輯歌名 / 歌手 / 專輯(寫入音樂檔的標籤) */
    function editTrack(t) {
      el.querySelector(".mu-edit-wrap")?.remove();
      const wrap = h("div", "mu-edit-wrap");
      const form = h("form", "mu-edit");
      const head = h("div", "mu-edit-head");
      const txt = h("div", "mu-edit-file");
      txt.append(h("b", null, "編輯資訊"), h("div", null, t.file));
      head.append(coverEl(t, "mu-cover"), txt);
      form.append(head);
      const fields = [
        // 一律填入目前顯示的歌名(檔案沒有歌名標籤時是檔名), 沒有修改就不會寫入
        ["title", "歌名", t.title],
        ["artist", "歌手", t.artist],
        ["album", "專輯", t.album],
      ];
      const ext = t.file.includes(".") ? t.file.slice(t.file.lastIndexOf(".")) : "";
      // 子資料夾裡的歌: 只改檔名, 留在原本的資料夾
      const dirPrefix = t.file.includes("/") ? t.file.slice(0, t.file.lastIndexOf("/") + 1) : "";
      fields.push(["file", "檔名", t.file.slice(dirPrefix.length, t.file.length - ext.length)]);
      const inputs = {};
      for (const [key, label, value] of fields) {
        const row = h("label", "mu-edit-row");
        const inp = h("input", "mu-edit-input");
        inp.value = value || "";
        inp.placeholder = key === "title" ? "" : "(沒有)";
        inp.dataset.orig = inp.value;
        inp.spellcheck = false;
        row.append(h("span", null, label), inp);
        if (key === "file") {
          inp.required = true;
          row.append(h("span", "mu-edit-ext", ext));
          form.append(h("div", "mu-edit-note", "歌名、歌手、專輯會寫入音樂檔本身, 其他播放器也看得到; 留空表示清除"));
        }
        form.append(row);
        inputs[key] = inp;
      }
      form.append(h("div", "mu-edit-note", "改檔名時封面、歌詞檔一起改, 播放清單也會跟著更新"));
      const btns = h("div", "mu-edit-btns");
      const cancel = h("button", "mu-btn", "取消");
      cancel.type = "button";
      cancel.addEventListener("click", () => wrap.remove());
      const save = h("button", "mu-btn primary", "儲存");
      save.type = "submit";
      btns.append(cancel, save);
      form.append(btns);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const changed = Object.entries(inputs).filter(([, inp]) => inp.value.trim() !== inp.dataset.orig.trim());
        if (!changed.length) return wrap.remove();
        save.disabled = true;
        const q = MusicPlayer.quoteArg;
        let err = null;
        // 先改標籤(用原本的檔名), 最後才改檔名
        for (const [key, inp] of changed.filter(([k]) => k !== "file")) {
          const v = inp.value.trim();
          const r = await MusicPlayer.command(`/music tag ${q(t.file)} ${key}${v ? ` ${q(v)}` : ""}`);
          if (!r.ok) err = r.text;
        }
        const fileInp = inputs.file;
        if (!err && fileInp.value.trim() !== fileInp.dataset.orig.trim()) {
          const to = fileInp.value.trim() + ext;
          const r = await Apps.exec(`/music rename ${q(t.file)} ${q(to)}`);
          if (r.ok) MusicPlayer.renamed(t.file, dirPrefix + to);
          else err = r.text;
          await MusicPlayer.load().catch(() => {});
        }
        save.disabled = false;
        if (err) return toast(el, err, false);
        wrap.remove();
        toast(el, "已更新歌曲資訊");
      });
      form.addEventListener("keydown", (e) => e.key === "Escape" && wrap.remove());
      wrap.addEventListener("pointerdown", (e) => e.target === wrap && wrap.remove());
      wrap.append(form);
      el.append(wrap);
      setTimeout(() => inputs.artist.focus(), 50);
    }

    async function confirmDelete(t) {
      const playing = MusicPlayer.current()?.file === t.file;
      const msg = `刪除「${t.title}」?\n\n檔案(含封面與歌詞)會從 music 資料夾刪除, 也會從所有播放清單移除。${playing ? "\n正在播放, 會先跳到下一首。" : ""}`;
      if (!confirm(msg)) return;
      const r = await MusicPlayer.deleteTrack(t.file);
      toast(el, r.ok ? `已刪除 ${t.title}` : r.text, r.ok);
    }

    // ---------------------------------------------------------- 下載
    function renderDownloads() {
      head.append(h("h2", null, "下載"));
      const form = h("form", "mu-dl-form");
      const inp = h("input", "mu-dl-input");
      inp.type = "url";
      inp.placeholder = "貼上 YouTube 網址";
      inp.enterKeyHint = "go";
      inp.required = true;
      const go = h("button", "mu-btn primary", "下載");
      go.type = "submit";
      form.append(inp, go);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const url = inp.value.trim();
        if (!url) return;
        go.disabled = true;
        const r = await MusicPlayer.command(`/music download ${MusicPlayer.quoteArg(url)}`);
        go.disabled = false;
        if (r.ok) inp.value = "";
        toast(el, r.ok ? "開始下載" : r.text, r.ok);
      });
      body.append(form, h("div", "mu-note", "下載最高音質的音訊(保留原始格式), 封面存成 .jpg, 字幕存成歌詞 .srt"));
      const list = h("div", "mu-list");
      const jobs = [...MusicPlayer.lib.downloads].reverse();
      for (const j of jobs) {
        const row = h("div", `mu-dl mu-dl-${j.state}`);
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", j.title));
        const sub = h("div", "mu-row-sub");
        if (j.state === "running") {
          sub.textContent = `${j.phase} ${Math.round(j.percent)}%${j.eta ? ` · 剩 ${j.eta}` : ""}`;
          const bar_ = h("div", "mu-progress");
          const fill = h("div", "mu-progress-fill");
          fill.style.width = `${j.percent}%`;
          bar_.appendChild(fill);
          txt.append(sub, bar_);
        } else {
          sub.textContent = { done: `完成 · ${j.file}`, failed: `失敗 · ${j.error}`, canceled: "已取消" }[j.state];
          txt.append(sub);
        }
        row.append(txt);
        if (j.state === "running") {
          const c = h("button", "mu-btn", "取消");
          c.addEventListener("click", async () => {
            const r = await MusicPlayer.command(`/music cancel ${j.id}`);
            toast(el, r.text, r.ok);
          });
          row.append(c);
        } else if (j.state === "done" && MusicPlayer.track(j.file)) {
          const p = h("button", "mu-btn", "播放");
          p.addEventListener("click", () => MusicPlayer.playList(MusicPlayer.lib.tracks.map((t) => t.file), j.file, "所有歌曲"));
          row.append(p);
        }
        list.append(row);
      }
      if (!jobs.length) list.append(h("div", "mu-empty", "還沒有下載紀錄"));
      body.append(list);
    }

    // ---------------------------------------------------------- 手機
    function renderMobileTabs() {
      let tabs = el.querySelector(".mu-mtabs");
      if (!tabs) {
        tabs = h("div", "mu-mtabs");
        el.querySelector(".mu-main").prepend(tabs);
      }
      tabs.replaceChildren();
      const kinds = [
        ["all", "歌曲"],
        ["artists", "歌手"],
        ["albums", "專輯"],
        ...(hasFolders() ? [["folders", "資料夾"]] : []),
        ["playlists", "清單"],
        ["downloads", "下載"],
      ];
      for (const [k, label] of kinds) {
        const on = view.kind === k || parentKind(view.kind) === k || (k === "playlists" && ["playlist", "recent", "top"].includes(view.kind));
        const b = h("button", on ? "on" : "", label);
        b.addEventListener("click", () => {
          view = k === "folders" ? { kind: k, name: "" } : { kind: k };
          render();
        });
        tabs.appendChild(b);
      }
    }

    function renderPlaylistIndex() {
      head.append(h("h2", null, "播放清單"));
      const add = h("button", "mu-btn", "新增");
      add.addEventListener("click", createPlaylist);
      head.append(add);
      const list = h("div", "mu-list");
      for (const [kind, label] of [["recent", "最近播放"], ["top", "最常聽"]]) {
        const row = h("button", "mu-row mu-pl-row");
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", label), h("div", "mu-row-sub", "依播放紀錄"));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind };
          render();
        });
        list.append(row);
      }
      for (const p of MusicPlayer.lib.playlists) {
        const row = h("button", "mu-row mu-pl-row");
        const txt = h("div", "mu-row-text");
        txt.append(h("div", "mu-row-title", p.name), h("div", "mu-row-sub", `${p.files.length} 首`));
        row.append(txt, h("span", "mu-chev", "›"));
        row.addEventListener("click", () => {
          view = { kind: "playlist", name: p.name };
          render();
        });
        list.append(row);
      }
      if (!MusicPlayer.lib.playlists.length) list.append(h("div", "mu-empty", "還沒有播放清單"));
      body.append(list);
    }

    // ---------------------------------------------------------- 播放列
    bar.innerHTML = `
      <div class="mu-now"><span class="mu-now-cover"></span><div class="mu-now-text"><div class="mu-now-title">還沒有播放</div><div class="mu-now-sub"></div></div></div>
      <div class="mu-ctl">
        <div class="mu-buttons"></div>
        <div class="mu-seek"><span class="mu-time cur">0:00</span><input type="range" class="mu-range" min="0" max="1000" value="0" aria-label="進度"><span class="mu-time dur">0:00</span></div>
      </div>
      <div class="mu-extra"></div>`;
    const btns = bar.querySelector(".mu-buttons");
    const bShuffle = btn("shuffle", "隨機播放", "mu-ib toggle");
    const bPrev = btn("prev", "上一首");
    const bPlay = btn("play", "播放", "mu-ib play");
    const bNext = btn("next", "下一首");
    const bRepeat = btn("repeat", "重複", "mu-ib toggle");
    btns.append(bShuffle, bPrev, bPlay, bNext, bRepeat);
    bShuffle.addEventListener("click", () => MusicPlayer.setShuffle(!MusicPlayer.shuffle));
    bPrev.addEventListener("click", MusicPlayer.prev);
    bPlay.addEventListener("click", MusicPlayer.toggle);
    bNext.addEventListener("click", () => MusicPlayer.next());
    bRepeat.addEventListener("click", MusicPlayer.cycleRepeat);
    const extra = bar.querySelector(".mu-extra");
    const bLyrics = btn("lyrics", "歌詞", "mu-ib toggle");
    const bEdit = btn("edit", "編輯歌曲資訊");
    const bAdd = btn("listAdd", "加入播放清單");
    const bDelete = btn("trash", "刪除正在播放的歌", "mu-ib danger");
    const bSleep = btn("moon", "睡眠定時", "mu-ib toggle mu-sleep");
    const sleepLeft = h("span", "mu-sleep-left");
    bSleep.append(sleepLeft);
    extra.append(bLyrics, bSleep, bEdit, bAdd, bDelete);
    bSleep.addEventListener("click", () => {
      const items = [{ header: "睡眠定時: 時間到慢慢調小聲後暫停" }];
      for (const m of [15, 30, 45, 60, 90]) items.push({ label: `${m} 分鐘`, action: () => MusicPlayer.setSleep(m) });
      items.push({ label: "這首播完", action: () => MusicPlayer.setSleep("track") });
      if (MusicPlayer.sleep) items.push("-", { label: "取消定時", action: () => MusicPlayer.setSleep(null) });
      popMenu(el, bSleep, items, mobile);
    });
    function paintSleep() {
      const sl = MusicPlayer.sleep;
      bSleep.classList.toggle("on", !!sl);
      let txt = "";
      if (sl && sl.track) txt = "本首";
      else if (sl) txt = fmt(Math.max(0, Math.round((sl.until - Date.now()) / 1000)));
      sleepLeft.textContent = txt;
      bSleep.title = sl ? `睡眠定時: ${sl.track ? "這首播完後暫停" : `剩 ${txt}`}` : "睡眠定時";
    }
    const sleepTick = setInterval(paintSleep, 1000);
    bEdit.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) editTrack(t);
    });
    bAdd.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) popMenu(el, bAdd, playlistItems(t), mobile);
    });
    let volCleanup = null;
    if (!mobile) {
      // 音量: 平常只有一個喇叭按鈕, 按一下才在上面跳出垂直的調整條
      const vb = btn("volume", "音量", "mu-ib mu-vol-btn");
      const pop = h("div", "mu-volpop");
      pop.hidden = true;
      const pct = h("span", "mu-vol-pct");
      const track = h("div", "mu-vtrack");
      track.tabIndex = 0;
      track.setAttribute("role", "slider");
      track.setAttribute("aria-label", "音量");
      track.setAttribute("aria-orientation", "vertical");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.append(h("i", "mu-vfill"), h("b", "mu-vknob"));
      pop.append(pct, track);
      const wrap = h("div", "mu-volwrap");
      wrap.append(pop, vb);
      extra.append(wrap);
      const paintVol = () => {
        const v = MusicPlayer.audio.volume;
        const p = Math.round(v * 100);
        track.style.setProperty("--p", `${p}%`);
        track.setAttribute("aria-valuenow", String(p));
        pct.textContent = String(p);
        vb.innerHTML = p === 0 ? ICON.mute : ICON.volume;
        vb.title = `音量 ${p}%`;
      };
      const setVol = (v) => {
        MusicPlayer.setVolume(Math.min(1, Math.max(0, Math.round(v * 100) / 100)));
        paintVol();
      };
      // 從滑鼠的高度算音量: 最下面 0, 最上面 100
      const fromY = (y) => {
        const r = track.getBoundingClientRect();
        return 1 - (y - r.top) / r.height;
      };
      track.addEventListener("pointerdown", (e) => {
        track.setPointerCapture(e.pointerId);
        setVol(fromY(e.clientY));
        e.preventDefault();
      });
      track.addEventListener("pointermove", (e) => track.hasPointerCapture(e.pointerId) && setVol(fromY(e.clientY)));
      track.addEventListener("keydown", (e) => {
        const d = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05, PageUp: 0.2, PageDown: -0.2 }[e.key];
        if (e.key === "Escape") close();
        else if (d) setVol(MusicPlayer.audio.volume + d);
        else return;
        e.preventDefault();
      });
      // 滾輪也可以調(按鈕上或調整條上)
      const wheel = (e) => {
        e.preventDefault();
        setVol(MusicPlayer.audio.volume + (e.deltaY < 0 ? 0.05 : -0.05));
      };
      wrap.addEventListener("wheel", wheel, { passive: false });
      const onOutside = (e) => !wrap.contains(e.target) && close();
      function open() {
        paintVol();
        pop.hidden = false;
        vb.classList.add("on");
        document.addEventListener("pointerdown", onOutside, true);
        track.focus();
      }
      function close() {
        pop.hidden = true;
        vb.classList.remove("on");
        document.removeEventListener("pointerdown", onOutside, true);
      }
      vb.addEventListener("click", () => (pop.hidden ? open() : close()));
      // 別的地方改了音量(例如淡出)也跟著更新
      MusicPlayer.audio.addEventListener("volumechange", paintVol);
      volCleanup = () => {
        close();
        MusicPlayer.audio.removeEventListener("volumechange", paintVol);
      };
      paintVol();
    }
    bDelete.addEventListener("click", () => {
      const t = MusicPlayer.current();
      if (t) confirmDelete(t);
    });
    // 手機: 點播放列展開全螢幕播放器
    if (mobile) {
      bar.querySelector(".mu-now").addEventListener("click", () => el.classList.toggle("mu-full"));
      const collapse = btn("down", "收起", "mu-ib mu-collapse");
      collapse.addEventListener("click", () => el.classList.remove("mu-full"));
      bar.prepend(collapse);
    }

    const range = bar.querySelector(".mu-range");
    const tCur = bar.querySelector(".mu-time.cur");
    const tDur = bar.querySelector(".mu-time.dur");
    let seeking = false;
    range.addEventListener("input", () => {
      seeking = true;
      const a = MusicPlayer.audio;
      tCur.textContent = fmt((range.value / 1000) * (a.duration || 0));
    });
    range.addEventListener("change", () => {
      const a = MusicPlayer.audio;
      if (a.duration) a.currentTime = (range.value / 1000) * a.duration;
      seeking = false;
    });
    function onTime() {
      const a = MusicPlayer.audio;
      if (!seeking) {
        range.value = a.duration ? Math.round((a.currentTime / a.duration) * 1000) : 0;
        tCur.textContent = fmt(a.currentTime);
      }
      tDur.textContent = fmt(a.duration || MusicPlayer.current()?.duration || 0);
      range.style.setProperty("--p", `${range.value / 10}%`);
    }
    MusicPlayer.audio.addEventListener("timeupdate", onTime);

    function renderBar() {
      const t = MusicPlayer.current();
      const a = MusicPlayer.audio;
      const now = bar.querySelector(".mu-now");
      // 只有換歌(或封面改變)時才換圖片, 否則每次更新都會重新載入, 畫面會跳一下
      const coverKey = t ? `${t.file}|${t.cover}` : "";
      if (now.dataset.cover !== coverKey) {
        now.dataset.cover = coverKey;
        now.querySelector(".mu-now-cover").replaceWith(coverEl(t, "mu-now-cover"));
      }
      now.querySelector(".mu-now-title").textContent = t ? t.title : "還沒有播放";
      now.querySelector(".mu-now-sub").textContent = t ? [t.artist, MusicPlayer.source].filter(Boolean).join(" · ") : "點一首歌開始播放";
      bPlay.innerHTML = a.paused ? ICON.play : ICON.pause;
      bPlay.title = a.paused ? "播放" : "暫停";
      bShuffle.classList.toggle("on", MusicPlayer.shuffle);
      bRepeat.classList.toggle("on", MusicPlayer.repeat !== "off");
      bRepeat.dataset.one = MusicPlayer.repeat === "one";
      bRepeat.title = { off: "不重複", all: "重複全部", one: "重複一首" }[MusicPlayer.repeat];
      bDelete.disabled = !t;
      bAdd.disabled = !t;
      bEdit.disabled = !t;
      bLyrics.classList.toggle("has", !!(t && t.lyrics.length));
      paintSleep();
      el.classList.toggle("mu-has-track", !!t);
      onTime();
    }

    // ---------------------------------------------------------- 歌詞
    const ly = Lyrics.mount(el.querySelector(".mu-lyrics-box"), {
      onLang(t, lang) {
        langSel.replaceChildren();
        langSel.hidden = !t || t.lyrics.length < 2;
        if (!t) return;
        for (const l of t.lyrics) {
          const o = h("option", null, l.lang || "預設");
          o.value = l.lang;
          o.selected = l.lang === lang;
          langSel.appendChild(o);
        }
      },
    });
    langSel.addEventListener("change", () => {
      try {
        localStorage.setItem("cng6.music.lang", langSel.value);
      } catch {
        /* 略過 */
      }
      ly.refresh();
    });
    let showLyrics = false;
    try {
      showLyrics = localStorage.getItem("cng6.music.showLyrics") === "1";
    } catch {
      /* 略過 */
    }
    function applyLyrics() {
      lyPanel.hidden = !showLyrics;
      bLyrics.classList.toggle("on", showLyrics);
      el.classList.toggle("mu-show-lyrics", showLyrics);
    }
    bLyrics.addEventListener("click", () => {
      showLyrics = !showLyrics;
      try {
        localStorage.setItem("cng6.music.showLyrics", showLyrics ? "1" : "0");
      } catch {
        /* 略過 */
      }
      applyLyrics();
    });
    applyLyrics();

    // ---------------------------------------------------------- 資料
    let lastKey = "";
    let lastFile = MusicPlayer.current()?.file || null;
    const off = MusicPlayer.on(() => {
      // 曲目或清單有變才重畫列表, 播放狀態只更新播放列與標示
      const lib = MusicPlayer.lib;
      const plays = view.kind === "recent" || view.kind === "top" ? lib.plays : null;
      const key = JSON.stringify([lib.version, lib.playlists, lib.downloads.map((d) => [d.id, d.state, Math.round(d.percent || 0)]), plays]);
      if (key !== lastKey) {
        lastKey = key;
        render();
      } else {
        const cur = MusicPlayer.current();
        body.querySelectorAll(".mu-row[data-file]").forEach((r) => r.classList.toggle("playing", !!cur && r.dataset.file === cur.file));
      }
      // 換歌時把列表捲到正在播放的那首(只在換歌時, 不會在使用者自己捲動時拉回來)
      const curFile = MusicPlayer.current()?.file || null;
      if (curFile !== lastFile) {
        lastFile = curFile;
        revealPlaying();
      }
      renderBar();
    });

    /** 正在播放的那首不在畫面上時, 平滑捲到列表中間 */
    function revealPlaying() {
      const row = body.querySelector(".mu-row.playing");
      if (!row) return;
      const b = body.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      if (r.top >= b.top && r.bottom <= b.bottom) return;
      row.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    search.addEventListener("input", render);

    let timer = null;
    async function poll() {
      try {
        await MusicPlayer.load();
      } catch {
        /* 下次再試 */
      }
      const running = MusicPlayer.lib.downloads.some((d) => d.state === "running");
      clearTimeout(timer);
      if (!closed) timer = setTimeout(poll, document.hidden ? 15000 : running ? 1500 : 8000);
    }
    poll();
    renderBar();

    return () => {
      if (volCleanup) volCleanup();
      closed = true;
      clearTimeout(timer);
      clearInterval(sleepTick);
      off();
      ly.stop();
      MusicPlayer.audio.removeEventListener("timeupdate", onTime);
    };
  }

  return { mount, ICON, coverEl, fmt };
})();

if (typeof Apps !== "undefined") Apps.registerView("music", MusicApp);

// ==========================================================================
// 關掉視窗後也看得到正在播放: PC 在選單列, 手機在分頁列上方
// ==========================================================================
(() => {
  const menubar = document.querySelector("#menubar");
  const mobileApp = document.querySelector("#app .m-tabs");
  if (!menubar && !mobileApp) return;
  const el = document.createElement("div");
  el.className = menubar ? "mu-mini-pc" : "mu-mini-m";
  el.hidden = true;
  el.innerHTML = `<button class="mu-mini-open"><span class="mu-mini-cover"></span><span class="mu-mini-title"></span></button><button class="mu-mini-play" aria-label="播放/暫停"></button><button class="mu-mini-next" aria-label="下一首">${MusicApp.ICON.next}</button>`;
  if (menubar) menubar.insertBefore(el, menubar.querySelector(".theme-wrap"));
  else mobileApp.parentElement.insertBefore(el, mobileApp);
  el.querySelector(".mu-mini-play").addEventListener("click", MusicPlayer.toggle);
  el.querySelector(".mu-mini-next").addEventListener("click", () => MusicPlayer.next());
  el.querySelector(".mu-mini-open").addEventListener("click", () => {
    if (window.Desktop) Desktop.open("music");
    else if (window.MobileNav) MobileNav.openApp("music");
  });
  function update() {
    const t = MusicPlayer.current();
    // 音樂畫面開著時不重複顯示(手機)
    const inView = !menubar && document.querySelector(".mu-root:not([hidden])")?.offsetParent;
    el.hidden = !t || !!inView;
    if (!t) return;
    const coverKey = `${t.file}|${t.cover}`;
    if (el.dataset.cover !== coverKey) {
      el.dataset.cover = coverKey;
      el.querySelector(".mu-mini-cover").replaceWith(MusicApp.coverEl(t, "mu-mini-cover"));
    }
    el.querySelector(".mu-mini-title").textContent = t.title;
    el.querySelector(".mu-mini-play").innerHTML = MusicPlayer.audio.paused ? MusicApp.ICON.play : MusicApp.ICON.pause;
    document.body.classList.toggle("mu-mini-on", !el.hidden);
  }
  MusicPlayer.on(update);
  // 手機切換頁面時重新判斷
  setInterval(update, 1000);
})();
