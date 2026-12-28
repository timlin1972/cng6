// cng6 待辦清單(PC 視窗與手機共用; 整個 cluster 共用一份)
//
// - 上面輸入新的待辦: 內容、優先順序(高 / 中 / 低)、到期日與時間(選填)
// - 到期時推播提醒(有開推播通知的裝置): 有時間就在那個時間, 只有日期是當天早上 9 點
// - 未完成依優先順序排, 點圓圈完成; 點內容展開編輯(內容、優先順序、到期日、備註、刪除)
// - 已完成的收在最下面, 可以一次清掉
// - 別台改的會同步過來: 定時重新讀取(編輯中不打斷)
// - 重複: 每天、平日、每週幾、每月幾號、每年(依到期日決定星期幾、幾號); 完成時移到下一次, 可以復原
// - 標籤: 每一項可以有好幾個(例如 個人 + 攝影)。輸入時跳出符合的標籤(打「Ca」出現「Camera」), 沒有的就新增;
//   Enter / 逗號確定, 空的時候按 Backspace 拿掉最後一個。上面一排切換「全部」或某個標籤(記住選哪個, 這台瀏覽器);
//   「⋯」管理標籤(改名、顏色、順序、刪除; 刪除標籤不會刪待辦)
"use strict";

const TodoApp = (() => {
  const PRI = { 1: "高", 2: "中", 3: "低" };
  const TAB_KEY = "cng6.todo.tag";
  /** 標籤的顏色(和伺服器的 COLORS 同名) */
  const COLOR = {
    blue: "#0a84ff",
    orange: "#f5a524",
    green: "#30b158",
    red: "#e5484d",
    purple: "#a35bd6",
    pink: "#e8559a",
    teal: "#17a2b8",
    yellow: "#d4b106",
    gray: "#8e8e93",
  };

  function today(offset = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // 到期日: "YYYY-MM-DD" 或 "YYYY-MM-DD HH:MM"
  const splitDue = (due) => [(due || "").slice(0, 10), (due || "").slice(11, 16)];
  /** 日期 + 時間(選填); 只填時間表示今天 */
  function joinDue(date, time) {
    if (!date && time) date = today();
    return date ? (time ? `${date} ${time}` : date) : "";
  }
  function nowText() {
    const d = new Date();
    return `${today()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  const isOverdue = (due) => (due.length > 10 ? due < nowText() : due < today());

  function dueText(due) {
    if (!due) return "";
    const [date, time] = splitDue(due);
    let s;
    if (date === today()) s = "今天";
    else if (date === today(1)) s = "明天";
    else if (date === today(-1)) s = "昨天";
    else {
      const [y, m, d] = date.split("-").map(Number);
      s = y === new Date().getFullYear() ? `${m}/${d}` : `${y}/${m}/${d}`;
    }
    return time ? `${s} ${time}` : s;
  }

  // ---- 重複 ----
  const WEEK = ["一", "二", "三", "四", "五", "六", "日"];
  function repeatLabel(rule) {
    if (!rule) return "";
    const [kind, v = ""] = rule.split(":");
    if (kind === "daily") return "每天";
    if (kind === "weekdays") return "平日";
    if (kind === "weekly")
      return `每週${v
        .split(",")
        .map((d) => WEEK[+d - 1] || "")
        .join("")}`;
    if (kind === "monthly") return v === "31" ? "每月最後一天" : `每月 ${v} 號`;
    if (kind === "yearly") {
      const [m, d] = v.split("-").map(Number);
      return `每年 ${m}/${d}`;
    }
    return rule;
  }
  /** 依日期產生可以選的規則(每週幾、每月幾號、每年幾月幾號跟著日期) */
  function repeatOptions(date) {
    const d = date ? new Date(`${date}T00:00:00`) : new Date();
    const dow = ((d.getDay() + 6) % 7) + 1;
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return ["", "daily", "weekdays", `weekly:${dow}`, `monthly:${d.getDate()}`, `yearly:${mm}-${dd}`];
  }
  const kindOf = (rule) => (rule || "").split(":")[0];
  /** 換了日期: 每週、每月、每年的規則跟著新日期 */
  function followDate(rule, date) {
    const k = kindOf(rule);
    return ["weekly", "monthly", "yearly"].includes(k) && !(k === "weekly" && rule.includes(",")) ? repeatOptions(date).find((r) => kindOf(r) === k) : rule;
  }
  /** 重複的下拉選單 */
  function repeatSelect(rule, date, onChange) {
    const sel = h("select", "td-repeat");
    sel.title = "重複";
    const fill = (rule, date) => {
      const opts = repeatOptions(date);
      if (rule && !opts.includes(rule)) opts.push(rule);
      sel.replaceChildren(
        ...opts.map((r) => {
          const o = h("option", null, r ? `↻ ${repeatLabel(r)}` : "不重複");
          o.value = r;
          return o;
        }),
      );
      sel.value = rule || "";
      sel.classList.toggle("on", !!rule);
    };
    fill(rule, date);
    sel.onchange = () => {
      sel.classList.toggle("on", !!sel.value);
      if (onChange) onChange(sel.value);
    };
    return { el: sel, value: () => sel.value, fill };
  }

  /** 日期 + 時間兩個輸入框 */
  function dueInputs(due, onChange) {
    const [date, time] = splitDue(due);
    const d = h("input", "td-due");
    d.type = "date";
    d.title = "到期日(選填)";
    d.value = date;
    const t = h("input", "td-due td-time");
    t.type = "time";
    t.title = "時間(選填, 到時推播提醒; 沒填時是當天早上 9 點)";
    t.value = time;
    const value = () => joinDue(d.value, t.value);
    if (onChange) {
      d.onchange = () => onChange(value());
      t.onchange = () => onChange(value());
    }
    return { els: [d, t], value, clear: () => ((d.value = ""), (t.value = "")) };
  }

  function mount(el, { device = "pc" } = {}) {
    let items = [];
    let allTags = [];
    let colors = Object.keys(COLOR);
    // 目前看哪個標籤("" 是全部)
    let current = localStorage.getItem(TAB_KEY) || "";
    let editing = null; // 展開編輯中的 id
    let showDone = false;
    let newPri = 2;
    let closed = false;

    const root = h("div", "td-root");
    root.dataset.device = device;
    root.innerHTML = `
      <div class="td-lists" role="tablist" aria-label="標籤"></div>
      <form class="td-add">
        <input class="td-title" placeholder="新增待辦…" maxlength="500" enterkeyhint="done">
        <span class="td-tags-slot"></span>
        <div class="td-add-row">
          <div class="td-pri" role="radiogroup" aria-label="優先順序"></div>
          <span class="td-due-slot"></span>
          <button class="td-add-btn" type="submit">新增</button>
        </div>
      </form>
      <div class="td-list"></div>
      <div class="td-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const form = $(".td-add");
    const titleIn = $(".td-title");
    const repIn = repeatSelect("", "");
    const dueIn = dueInputs("");
    // 換日期時, 重複的選項跟著變(每週幾、每月幾號)
    dueIn.els[0].addEventListener("change", () => repIn.fill(followDate(repIn.value(), dueIn.els[0].value), dueIn.els[0].value));
    $(".td-due-slot").replaceWith(...dueIn.els, repIn.el);
    const listEl = $(".td-list");
    const tabsEl = $(".td-lists");
    const tagOf = (id) => allTags.find((t) => t.id === id);
    const dot = (color) => {
      const d = h("i", "td-dot");
      d.style.background = COLOR[color] || COLOR.gray;
      return d;
    };
    /** 標籤的小方塊(有顏色) */
    function chip(t, onRemove) {
      const c = h("span", "td-chip");
      c.style.setProperty("--c", COLOR[t?.color] || COLOR.gray);
      c.append(h("span", "td-chip-name", t?.name || "?"));
      if (onRemove) {
        const x = h("button", "td-chip-x", "×");
        x.type = "button";
        x.tabIndex = -1;
        x.title = `拿掉「${t?.name}」`;
        x.onclick = (e) => {
          e.stopPropagation();
          onRemove();
        };
        c.append(x);
      }
      return c;
    }

    /**
     * 標籤輸入框(像 Jira 的 label): 已選的顯示成小方塊, 打字跳出符合的標籤, 沒有的可以新增。
     * 值是標籤名稱的陣列(伺服器把名稱換成 id, 沒有的會新增); onChange(names) 在選了或拿掉時呼叫
     */
    function tagInput(names, onChange) {
      let value = [...names];
      const box = h("div", "td-tags");
      const inp = h("input", "td-tags-input");
      inp.placeholder = "標籤";
      inp.maxLength = 30;
      inp.setAttribute("aria-label", "標籤");
      inp.autocomplete = "off";
      inp.enterKeyHint = "done";
      const menu = h("div", "td-tags-menu");
      menu.hidden = true;
      let opts = [];
      let sel = 0;
      const byName = (n) => allTags.find((t) => t.name.toLowerCase() === n.toLowerCase());
      function paint() {
        box.querySelectorAll(".td-chip").forEach((c) => c.remove());
        for (const n of value) {
          const t = byName(n) || { name: n, color: "gray" };
          inp.before(
            chip(t, () => {
              value = value.filter((x) => x !== n);
              paint();
              onChange && onChange(value);
            }),
          );
        }
        inp.placeholder = value.length ? "" : "標籤";
      }
      function add(n) {
        n = n.trim().replace(/^[@#]/, "").replace(/,/g, "").trim();
        if (!n) return;
        const t = byName(n);
        const name = t ? t.name : n;
        if (!value.some((x) => x.toLowerCase() === name.toLowerCase())) {
          value.push(name);
          paint();
          onChange && onChange(value);
        }
        inp.value = "";
        suggest();
      }
      function suggest() {
        const q = inp.value.trim().replace(/^[@#]/, "").toLowerCase();
        const taken = new Set(value.map((x) => x.toLowerCase()));
        const free = allTags.filter((t) => !taken.has(t.name.toLowerCase()));
        // 開頭符合的在前, 其次是中間有的
        const starts = free.filter((t) => t.name.toLowerCase().startsWith(q));
        const has = q ? free.filter((t) => !t.name.toLowerCase().startsWith(q) && t.name.toLowerCase().includes(q)) : [];
        opts = [...starts, ...has].slice(0, 8).map((t) => ({ tag: t, name: t.name }));
        if (q && !byName(q) && !taken.has(q)) opts.push({ create: true, name: inp.value.trim().replace(/^[@#]/, "") });
        sel = 0;
        menu.replaceChildren();
        opts.forEach((o, i) => {
          const r = h("div", "td-tags-opt");
          r.classList.toggle("on", i === sel);
          if (o.create) r.append(h("span", "td-tags-new", "新增標籤"), chip({ name: o.name, color: "gray" }));
          else r.append(chip(o.tag));
          // pointerdown: 不要讓輸入框先失去焦點
          r.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            add(o.name);
          });
          menu.append(r);
        });
        menu.hidden = document.activeElement !== inp || !opts.length;
      }
      const move = (d) => {
        if (!opts.length) return;
        sel = (sel + d + opts.length) % opts.length;
        menu.querySelectorAll(".td-tags-opt").forEach((r, i) => r.classList.toggle("on", i === sel));
      };
      inp.addEventListener("input", () => {
        // 打逗號: 確定
        if (/[,，]/.test(inp.value)) return inp.value.split(/[,，]/).forEach(add);
        suggest();
      });
      inp.addEventListener("focus", suggest);
      inp.addEventListener("blur", () => {
        // 打了字沒按 Enter 就離開: 也算
        if (inp.value.trim()) add(inp.value);
        menu.hidden = true;
      });
      inp.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (e.key === "ArrowDown") (e.preventDefault(), move(1));
        else if (e.key === "ArrowUp") (e.preventDefault(), move(-1));
        else if (e.key === "Enter") {
          if (!inp.value.trim()) return; // 空的: 讓表單送出
          e.preventDefault();
          add(opts[sel] && !menu.hidden ? opts[sel].name : inp.value);
        } else if (e.key === "Escape" && !menu.hidden) {
          e.stopPropagation();
          menu.hidden = true;
        } else if (e.key === "Backspace" && !inp.value && value.length) {
          value.pop();
          paint();
          onChange && onChange(value);
        }
      });
      box.addEventListener("pointerdown", (e) => {
        if (e.target === box) (e.preventDefault(), inp.focus());
      });
      box.append(inp, menu);
      paint();
      return {
        el: box,
        value: () => (inp.value.trim() ? [...value, inp.value.trim()] : [...value]),
        set(v) {
          value = [...v];
          inp.value = "";
          opts = [];
          menu.replaceChildren();
          menu.hidden = true;
          paint();
        },
        repaint: paint,
      };
    }
    // 新增: 預設是目前看的那個標籤
    const newTags = tagInput([]);
    $(".td-tags-slot").replaceWith(newTags.el);
    const resetNewTags = () => newTags.set(tagOf(current) ? [tagOf(current).name] : []);

    async function req(url, opts) {
      const r = await fetch(url, opts);
      let d = null;
      try {
        d = await r.json();
      } catch {}
      if (!r.ok) throw new Error((d && d.error) || `${r.status} ${r.statusText}`);
      return d;
    }
    const send = (method, url, body) => req(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

    let toastTimer = null;
    /** 提示; action: {text, run} 時多一個按鈕(例如復原) */
    function toast(text, ok = true, action = null) {
      const t = $(".td-toast");
      t.replaceChildren(h("span", null, text));
      if (action) {
        const b = h("button", "td-toast-btn", action.text);
        b.onclick = () => {
          t.classList.remove("show");
          action.run();
        };
        t.append(b);
      }
      t.dataset.ok = ok;
      t.classList.toggle("has-action", !!action);
      t.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove("show"), action ? 6000 : 2200);
    }

    // ---- 新增 ----
    function priButtons(container, value, onPick) {
      container.replaceChildren();
      for (const p of [1, 2, 3]) {
        const b = h("button", `td-pri-btn p${p}`, PRI[p]);
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(p === value));
        b.onclick = () => onPick(p);
        container.append(b);
      }
    }
    const renderNewPri = () =>
      priButtons($(".td-add .td-pri"), newPri, (p) => {
        newPri = p;
        renderNewPri();
      });
    renderNewPri();

    form.onsubmit = async (e) => {
      e.preventDefault();
      const title = titleIn.value.trim();
      if (!title) return titleIn.focus();
      try {
        const tags = newTags.value();
        const known = tags.every((n) => allTags.some((t) => t.name.toLowerCase() === n.toLowerCase()));
        const it = await send("POST", "/api/todo", { title, priority: newPri, due: dueIn.value() || null, repeat: repIn.value() || null, tags });
        items.push(it);
        titleIn.value = "";
        dueIn.clear();
        repIn.fill("", "");
        // 有新的標籤: 重新讀(拿到新標籤的顏色)
        if (!known) await load();
        resetNewTags();
        render();
        titleIn.focus();
      } catch (err) {
        toast(err.message, false);
      }
    };

    // ---- 清單 ----
    function sortItems() {
      items.sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1;
        if (a.done) return (b.done_at || b.updated) - (a.done_at || a.updated);
        if (a.priority !== b.priority) return a.priority - b.priority;
        if (a.due !== b.due) return !a.due ? 1 : !b.due ? -1 : a.due < b.due ? -1 : 1;
        return a.created - b.created;
      });
    }

    /** 上面一排: 全部 + 每個標籤(未完成幾項) + 管理 */
    function renderTabs() {
      tabsEl.replaceChildren();
      const count = (id) => items.filter((i) => !i.done && (!id || (i.tags || []).includes(id))).length;
      const tab = (id, label, color) => {
        const b = h("button", "td-tab");
        b.type = "button";
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(current === id));
        if (color) b.append(dot(color));
        b.append(h("span", "td-tab-name", label));
        const n = count(id);
        if (n) b.append(h("span", "td-tab-n", String(n)));
        b.onclick = () => {
          current = id;
          localStorage.setItem(TAB_KEY, id);
          editing = null;
          resetNewTags();
          render();
        };
        tabsEl.append(b);
      };
      tab("", "全部");
      for (const t of allTags) tab(t.id, t.name, t.color);
      const more = h("button", "td-tab td-tab-more", "⋯");
      more.type = "button";
      more.title = "管理標籤";
      more.setAttribute("aria-label", "管理標籤");
      more.onclick = manageTags;
      tabsEl.append(more);
      const cur = tagOf(current);
      titleIn.placeholder = cur ? `新增到「${cur.name}」…` : "新增待辦…";
    }

    function render() {
      // 選的標籤被刪掉了(例如別台刪的): 回到全部
      if (current && !tagOf(current)) current = "";
      renderTabs();
      sortItems();
      const shown = items.filter((i) => !current || (i.tags || []).includes(current));
      const open = shown.filter((i) => !i.done);
      const done = shown.filter((i) => i.done);
      listEl.replaceChildren();
      if (!shown.length) {
        listEl.append(h("div", "td-empty", "沒有待辦事項 🎉"));
        return;
      }
      for (const it of open) listEl.append(row(it));
      if (!open.length) listEl.append(h("div", "td-empty small", "全部完成了"));
      if (done.length) {
        const head = h("div", "td-done-head");
        const tog = h("button", "td-link", `${showDone ? "▾" : "▸"} 已完成 (${done.length})`);
        tog.onclick = () => {
          showDone = !showDone;
          render();
        };
        const clear = h("button", "td-link danger", "清除已完成");
        clear.onclick = async () => {
          const where = current ? `「${tagOf(current)?.name}」裡 ` : "";
          if (!confirm(`清掉${where} ${done.length} 項已完成的待辦?(所有機器都會清掉)`)) return;
          try {
            await send("POST", "/api/todo/clear", current ? { tag: current } : {});
            items = items.filter((i) => !i.done || (current && !(i.tags || []).includes(current)));
            render();
          } catch (err) {
            toast(err.message, false);
          }
        };
        head.append(tog, clear);
        listEl.append(head);
        if (showDone) for (const it of done) listEl.append(row(it));
      }
    }

    /** 重複的待辦完成: 伺服器把到期日移到下一次; 可以復原 */
    async function doneRepeat(it) {
      const old = { due: it.due, done_at: it.done_at };
      try {
        const n = await send("PUT", `/api/todo/${it.id}`, { done: true });
        Object.assign(it, n);
        render();
        toast(`完成「${it.title}」, 下次 ${dueText(it.due)}`, true, {
          text: "復原",
          run: () => patch(it, { due: old.due || "" }),
        });
      } catch (err) {
        toast(err.message, false);
      }
    }

    async function patch(it, p) {
      const old = { ...it };
      Object.assign(it, p);
      render();
      try {
        const n = await send("PUT", `/api/todo/${it.id}`, p);
        Object.assign(it, n);
        render();
      } catch (err) {
        Object.assign(it, old);
        render();
        toast(err.message, false);
      }
    }

    function row(it) {
      const r = h("div", `td-item p${it.priority}`);
      r.classList.toggle("done", it.done);
      r.classList.toggle("open", editing === it.id);
      const check = h("button", "td-check");
      check.title = it.done ? "標成未完成" : "完成";
      check.setAttribute("aria-label", check.title);
      check.onclick = () => (it.repeat && !it.done ? doneRepeat(it) : patch(it, { done: !it.done }));
      const main = h("div", "td-main");
      const title = h("div", "td-item-title", it.title);
      const meta = h("div", "td-meta");
      meta.append(h("span", `td-badge p${it.priority}`, PRI[it.priority]));
      // 標籤(看某個標籤時, 那個標籤不必再標)
      for (const id of it.tags || []) {
        const t = tagOf(id);
        if (t && id !== current) meta.append(chip(t));
      }
      if (it.due) {
        const overdue = !it.done && isOverdue(it.due);
        const d = h(
          "span",
          `td-due-text${overdue ? " overdue" : splitDue(it.due)[0] === today() ? " soon" : ""}`,
          `${overdue ? "已過期 · " : ""}${dueText(it.due)}`,
        );
        meta.append(d);
      }
      if (it.repeat) meta.append(h("span", "td-repeat-text", `↻ ${repeatLabel(it.repeat)}`));
      if (it.notes) {
        const n = h("span", "td-note-mark");
        n.title = "有備註";
        n.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg>`;
        meta.append(n);
      }
      main.append(title, meta);
      main.onclick = () => {
        editing = editing === it.id ? null : it.id;
        render();
      };
      r.append(check, main);
      if (editing === it.id) r.append(editor(it));
      return r;
    }

    function editor(it) {
      const box = h("div", "td-edit");
      const t = h("textarea", "td-edit-title");
      t.value = it.title;
      t.rows = 2;
      t.maxLength = 500;
      t.onchange = () => t.value.trim() && t.value.trim() !== it.title && patch(it, { title: t.value.trim() });
      const row1 = h("div", "td-edit-row");
      const pri = h("div", "td-pri");
      priButtons(pri, it.priority, (p) => patch(it, { priority: p }));
      const rep = repeatSelect(it.repeat, splitDue(it.due)[0], (r) => patch(it, { repeat: r }));
      const due = dueInputs(it.due, (v) => {
        if (v === (it.due || "")) return;
        // 每週幾、每月幾號跟著新的日期
        const r = it.repeat && followDate(it.repeat, v.slice(0, 10));
        patch(it, r && r !== it.repeat ? { due: v, repeat: r } : { due: v });
      });
      row1.append(pri, ...due.els, rep.el);
      // 標籤: 改了就存; 有新的標籤時重新讀(拿到顏色)
      const tagsIn = tagInput(tagNames(it), async (names) => {
        const known = names.every((n) => allTags.some((t) => t.name.toLowerCase() === n.toLowerCase()));
        try {
          Object.assign(it, await send("PUT", `/api/todo/${it.id}`, { tags: names }));
          if (!known) await load();
          // 看某個標籤時拿掉了那個標籤: 這一項不再列出, 收起來
          if (current && !(it.tags || []).includes(current)) {
            editing = null;
            render();
            toast("已經不在這個標籤裡");
          } else render();
        } catch (err) {
          toast(err.message, false);
        }
      });
      const notes = h("textarea", "td-edit-notes");
      notes.placeholder = "備註";
      notes.rows = 3;
      notes.value = it.notes || "";
      notes.onchange = () => notes.value !== (it.notes || "") && patch(it, { notes: notes.value });
      const row2 = h("div", "td-edit-row");
      const last = it.repeat && it.done_at ? ` · 上次完成 ${new Date(it.done_at * 1000).toLocaleDateString()}` : "";
      const info = h("span", "td-edit-info", `${it.by ? `最後修改: ${it.by}` : ""}${last}`);
      const del = h("button", "td-link danger", "刪除");
      del.onclick = async () => {
        try {
          await send("DELETE", `/api/todo/${it.id}`);
          items = items.filter((x) => x.id !== it.id);
          editing = null;
          render();
          toast(`已刪除: ${it.title}`);
        } catch (err) {
          toast(err.message, false);
        }
      };
      const doneBtn = h("button", "td-link", "收起");
      doneBtn.onclick = () => {
        editing = null;
        render();
      };
      row2.append(info, del, doneBtn);
      box.append(t, row1, tagsIn.el, notes, row2);
      box.onclick = (e) => e.stopPropagation();
      return box;
    }

    const tagNames = (it) => (it.tags || []).map((id) => tagOf(id)?.name).filter(Boolean);

    // ---- 管理標籤 ----
    function manageTags() {
      const wrap = h("div", "td-modal");
      const box = h("div", "td-modal-box");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "管理標籤");
      wrap.append(box);
      const close = () => {
        wrap.remove();
        render();
      };
      wrap.addEventListener("pointerdown", (e) => e.target === wrap && close());
      const paint = () => {
        box.replaceChildren();
        const head = h("div", "td-modal-head");
        const x = h("button", "td-link", "完成");
        x.type = "button";
        x.onclick = close;
        head.append(h("b", null, "管理標籤"), x);
        box.append(head);
        if (!allTags.length) box.append(h("div", "td-modal-note", "還沒有標籤"));
        allTags.forEach((l, i) => {
          const r = h("div", "td-ml-row");
          // 顏色: 點一下換下一個
          const c = h("button", "td-ml-color");
          c.type = "button";
          c.title = "換顏色";
          c.append(dot(l.color));
          c.onclick = () => saveList(l, { color: colors[(colors.indexOf(l.color) + 1) % colors.length] });
          const name = h("input", "td-ml-name");
          name.value = l.name;
          name.maxLength = 30;
          name.onchange = () => {
            const v = name.value.trim();
            if (v && v !== l.name) saveList(l, { name: v });
            else name.value = l.name;
          };
          const n = items.filter((x) => (x.tags || []).includes(l.id)).length;
          const cnt = h("span", "td-ml-n", `${n} 項`);
          const up = h("button", "td-ml-btn", "↑");
          up.type = "button";
          up.title = "往上移";
          up.disabled = i === 0;
          up.onclick = () => swap(i, i - 1);
          const down = h("button", "td-ml-btn", "↓");
          down.type = "button";
          down.title = "往下移";
          down.disabled = i === allTags.length - 1;
          down.onclick = () => swap(i, i + 1);
          const del = h("button", "td-ml-btn danger", "刪除");
          del.type = "button";
          del.title = "刪除標籤";
          del.onclick = async () => {
            const msg = n ? `刪除標籤「${l.name}」?\n${n} 項待辦會拿掉這個標籤(待辦不會刪除)` : `刪除標籤「${l.name}」?`;
            if (!confirm(msg)) return;
            try {
              await send("DELETE", `/api/todo/tags/${l.id}`);
              await load();
              paint();
            } catch (err) {
              toast(err.message, false);
            }
          };
          r.append(c, name, cnt, up, down, del);
          box.append(r);
        });
        const add = h("form", "td-ml-add");
        const inp = h("input", "td-ml-name");
        inp.placeholder = "新的標籤(例如 攝影、家裡)";
        inp.maxLength = 30;
        const go = h("button", "td-add-btn", "新增");
        go.type = "submit";
        add.append(inp, go);
        add.onsubmit = async (e) => {
          e.preventDefault();
          const v = inp.value.trim();
          if (!v) return inp.focus();
          try {
            const l = await send("POST", "/api/todo/tags", { name: v });
            allTags.push(l);
            paint();
            box.querySelector(".td-ml-add input").focus();
          } catch (err) {
            toast(err.message, false);
          }
        };
        box.append(add, h("div", "td-modal-note", "一項待辦可以有好幾個標籤; 標籤在所有機器共用。點左邊的圓點換顏色"));
      };
      async function saveList(l, p) {
        try {
          Object.assign(l, await send("PUT", `/api/todo/tags/${l.id}`, p));
        } catch (err) {
          toast(err.message, false);
        }
        paint();
      }
      async function swap(a, b) {
        const [x, y] = [allTags[a], allTags[b]];
        // 重新編號, 換位置
        allTags.forEach((l, i) => (l.pos = i));
        [x.pos, y.pos] = [b, a];
        allTags.sort((p, q) => p.pos - q.pos);
        paint();
        try {
          for (const l of allTags) await send("PUT", `/api/todo/tags/${l.id}`, { pos: l.pos });
        } catch (err) {
          toast(err.message, false);
        }
      }
      paint();
      root.append(wrap);
    }

    async function load() {
      try {
        const d = await req("/api/todo");
        if (closed) return;
        items = d.items;
        const first = !allTags.length;
        allTags = d.tags || [];
        if (d.colors) colors = d.colors;
        // 標籤的顏色可能剛拿到: 新增框重畫(第一次時預設目前的標籤)
        if (first) resetNewTags();
        else newTags.repaint();
        render();
      } catch (err) {
        listEl.replaceChildren(h("div", "td-empty", `讀取失敗: ${err.message}`));
      }
    }

    // 別台改的會同步過來: 定時更新(編輯或輸入中不打斷)
    const timer = setInterval(() => {
      if (document.hidden || editing || root.querySelector(".td-modal") || (root.contains(document.activeElement) && document.activeElement.tagName !== "BUTTON")) return;
      load();
    }, 10000);
    const onVisible = () => !document.hidden && !editing && load();
    document.addEventListener("visibilitychange", onVisible);

    load();
    if (device !== "mobile") titleIn.focus();

    return () => {
      closed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("todo", TodoApp);
