"use strict";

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

  return { mount, load, pickLang, LANG_ORDER };
})();
