// 音樂: 播放器(全站只有一個, 關掉視窗或離開頁面也會繼續播)、歌詞搜尋、播放紀錄、睡眠定時、鎖定畫面按鍵
// 網路收音機也用這個播放器: 聽電台時 current() 是一個像歌曲的物件({ radio: true, station, ... }),
// 播放列、選單列與鎖定畫面不用另外處理; 上一首/下一首換成上一台/下一台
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
    if (station) return stationTrack;
    return byFile.get(queue[index]) || null;
  }

  // ---- 網路收音機 ----
  let station = null; // 正在聽的電台
  let stations = []; // 上一台 / 下一台用的清單
  let stationTrack = null; // current() 回傳的物件
  let radioError = "";
  let viaProxy = false; // 這次是不是經過伺服器中轉
  const proxyUrl = (u) => `/api/music/radio/stream?url=${enc(u)}`;
  // http 的電台(https 網頁不能直接播)、HLS: 由伺服器轉成 MP3
  const needsProxy = (st) => st.hls || /\.m3u8(\?|$)/i.test(st.url) || st.url.startsWith("http:");
  function startStream() {
    radioError = "";
    viaProxy = needsProxy(station);
    audio.src = viaProxy ? proxyUrl(station.url) : station.url;
    audio.play().catch(() => {});
  }
  /** 停止接收(直播暫停後再播要從現在的地方開始, 而且不要一直佔著連線) */
  function dropStream() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  /** 播放電台; list: 上一台 / 下一台在這個清單裡換 */
  function playStation(st, list) {
    station = st;
    stations = list && list.length ? list.slice() : [st];
    stationTrack = { file: `radio:${st.id}`, title: st.name, artist: "", album: "", radio: true, station: st, cover: false, lyrics: [], duration: 0 };
    nowMisses = 0;
    startStream();
    // 告訴電台目錄有人聽這台(熱門排序用)
    fetch(`/api/music/radio/click?id=${enc(st.id)}`, { method: "POST" }).catch(() => {});
    updateSession();
    emit();
    pollNow(true);
  }
  function stopRadio() {
    station = null;
    stationTrack = null;
    radioError = "";
    clearTimeout(nowTimer);
  }
  function stepStation(d) {
    if (stations.length < 2) return;
    const i = stations.findIndex((s) => s.id === station.id);
    playStation(stations[(i + d + stations.length) % stations.length], stations);
  }

  // 正在播的歌名(電台有送 ICY 資訊時), 播放中每 30 秒問一次; HLS 沒有這個資訊
  let nowTimer = null;
  let nowMisses = 0;
  async function pollNow(first = false) {
    clearTimeout(nowTimer);
    const st = station;
    if (!st || st.hls || /\.m3u8(\?|$)/i.test(st.url)) return;
    if (!first && (audio.paused || document.hidden)) {
      nowTimer = setTimeout(pollNow, 30000);
      return;
    }
    let title = null;
    try {
      title = (await (await fetch(`/api/music/radio/now?url=${enc(st.url)}`)).json()).title;
    } catch {
      /* 下次再試 */
    }
    if (station !== st) return;
    // 連兩次都沒有: 這台不提供歌名, 不再問
    nowMisses = title ? 0 : nowMisses + 1;
    if (title !== null || nowMisses >= 2) {
      if ((title || "") !== stationTrack.artist) {
        stationTrack.artist = title || "";
        updateSession();
        emit();
      }
    }
    if (nowMisses < 2) nowTimer = setTimeout(pollNow, 30000);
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
    stopRadio();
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
    if (file && !station && queue[index] === file && audio.src) {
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
    if (station) return auto ? undefined : stepStation(1);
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
    if (station) return stepStation(-1);
    if (!queue.length) return;
    // 播超過 3 秒: 回到開頭
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    playAt(index > 0 ? index - 1 : queue.length - 1);
  }

  function toggle() {
    if (station) {
      if (audio.paused) startStream();
      else dropStream();
      emit();
      return;
    }
    if (!current()) {
      if (lib.tracks.length)
        playList(
          lib.tracks.map((t) => t.file),
          null,
          "所有歌曲",
        );
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  }

  // ---- 播放紀錄: 聽超過 30 秒(或短歌的一半)才算一次 ----
  let counted = false;
  audio.addEventListener("timeupdate", () => {
    const t = current();
    if (counted || !t || t.radio || !audio.duration) return;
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
        if (station) dropStream();
        else audio.pause();
        audio.volume = vol;
        fading = false;
        emit();
      }
    }, 400);
    emit();
  }

  audio.addEventListener("ended", () => {
    // 電台斷線: 過一下重新連
    if (station) {
      setTimeout(() => station && audio.getAttribute("src") && startStream(), 2000);
      return;
    }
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
    if (station) {
      if (!audio.getAttribute("src")) return; // 自己停掉的
      // 直接播放失敗(格式、跨網域): 改由伺服器中轉再試一次
      if (!viaProxy) {
        viaProxy = true;
        audio.src = proxyUrl(station.url);
        audio.play().catch(() => {});
        return;
      }
      radioError = "這個電台現在無法播放";
      dropStream();
      emit();
      return;
    }
    // 檔案被刪除或格式不支援: 跳下一首
    if (current()) setTimeout(() => next(true), 800);
  });

  // ---- 鎖定畫面 / 耳機按鍵 ----
  function updateSession() {
    if (!("mediaSession" in navigator)) return;
    const t = current();
    if (!t) return;
    if (t.radio) {
      const fav = t.station.favicon;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.station.name,
        artist: t.artist || "網路收音機",
        album: t.station.country || "",
        artwork: fav && fav.startsWith("https:") ? [{ src: fav }] : [],
      });
      setHandlers();
      return;
    }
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
    set("play", () => (station ? toggle() : audio.play()));
    set("pause", () => (station ? toggle() : audio.pause()));
    set("previoustrack", prev);
    set("nexttrack", () => next());
    set("seekbackward", null);
    set("seekforward", null);
    set("seekto", (d) => !station && (audio.currentTime = d.seekTime));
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
    playStation,
    get station() {
      return station;
    },
    get radioError() {
      return radioError;
    },
  };
})();
