// cng6 訂閱與固定支出(PC 視窗與手機共用)
//
// - 上面: 每月、每年總額(台幣), 接下來 30 天要扣的
// - 訂閱清單: 點一下編輯; 金額變了(漲價)會標出來
// - 建議: 從資產的交易(固定間隔、金額差不多)和郵件(AI 讀信)找到的, 按「加入」或「忽略」
// - 「從郵件找」在背景跑, 這裡顯示進度
"use strict";

const SubsApp = (() => {
  const CYCLES = [
    ["weekly", "每週"],
    ["monthly", "每月"],
    ["quarterly", "每季"],
    ["halfyear", "每半年"],
    ["yearly", "每年"],
  ];
  const cycleLabel = (c) => (CYCLES.find((x) => x[0] === c) || CYCLES[1])[1];
  const money = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const amt = (cur, n) => (cur === "TWD" ? `NT$${money(n)}` : `${cur} ${money(n)}`);
  const when = (days) => (days == null ? "" : days === 0 ? "今天" : days === 1 ? "明天" : days < 0 ? `${-days} 天前` : `${days} 天後`);

  /** 打開來源: 資產的那筆交易, 或那封信 */
  function openLink(l) {
    if (!l) return;
    if (l.kind === "mail") return openMail(l.account, l.id);
    window.AssetsOpenRequest = { account: l.account, txn: l.id };
    window.dispatchEvent(new CustomEvent("cng6-assets-open", { detail: window.AssetsOpenRequest }));
    openAppByName("assets");
  }
  function linkButton(l, cls = "sb-btn small") {
    const b = h("button", `${cls} sb-open`, l.kind === "mail" ? "✉ 看信" : "看交易");
    b.type = "button";
    b.title = l.kind === "mail" ? "打開最近的那封信" : "在資產打開最近的那筆交易";
    b.onclick = (e) => {
      e.stopPropagation();
      openLink(l);
    };
    return b;
  }

  function mount(el, { device = "pc" } = {}) {
    let data = null;
    let closed = false;
    let editing = null;

    const root = h("div", "sb-root");
    root.dataset.device = device;
    root.innerHTML = `
      <div class="sb-top">
        <div class="sb-total"><span>每月</span><b class="sb-month">–</b></div>
        <div class="sb-total"><span>每年</span><b class="sb-year">–</b></div>
        <div class="sb-actions">
          <button class="sb-btn sb-mail" title="AI 讀訂閱、續約、收據類的信, 找出固定支出">✉ 從郵件找</button>
          <button class="sb-btn primary sb-add">＋ 新增</button>
        </div>
      </div>
      <div class="sb-scan" hidden></div>
      <div class="sb-body"></div>
      <div class="sb-overlay" hidden></div>
      <div class="sb-toast" role="status"></div>`;
    el.replaceChildren(root);
    const $ = (s) => root.querySelector(s);
    const body = $(".sb-body");
    const overlay = $(".sb-overlay");

    async function req(method, url, payload) {
      const r = await fetch(url, payload !== undefined ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : { method });
      let d = null;
      try {
        d = await r.json();
      } catch {}
      if (!r.ok) throw new Error((d && d.error) || `${r.status} ${r.statusText}`);
      return d;
    }
    const toast = (t, ok = true) => flash($(".sb-toast"), t, ok);

    function section(title, extra) {
      const s = h("section", "sb-sec");
      const head = h("div", "sb-sec-head");
      head.append(h("h3", "", title));
      if (extra) head.append(extra);
      s.append(head);
      return s;
    }

    function subRow(v) {
      const row = h("div", "sb-row click");
      row.tabIndex = 0;
      row.onkeydown = (e) => e.key === "Enter" && e.target === row && openEditor(v);
      if (v.cancelled) row.classList.add("cancelled");
      const main = h("div", "sb-main");
      const name = h("div", "sb-name", v.name);
      if (v.changed) name.append(h("span", "sb-changed", `金額變了 ${v.changed}`));
      if (v.cancelled) name.append(h("span", "sb-tag", "已取消"));
      const meta = [cycleLabel(v.cycle), v.category, v.account].filter(Boolean).join(" · ");
      main.append(name, h("div", "sb-meta", meta));
      const right = h("div", "sb-right");
      right.append(h("div", "sb-amt", amt(v.cur, v.amount)));
      const sub = [];
      if (v.cur !== "TWD" && v.monthly_twd != null && v.cycle === "monthly") sub.push(`≈ NT$${money(Math.round(v.monthly_twd))}`);
      else if (v.cycle !== "monthly" && v.monthly_twd != null) sub.push(`每月 ≈ NT$${money(Math.round(v.monthly_twd))}`);
      if (v.next && !v.cancelled) sub.push(`${v.next.slice(5).replace("-", "/")} ${when(v.days)}`);
      right.append(h("div", "sb-meta", sub.join(" · ")));
      if (v.link) right.append(linkButton(v.link, "sb-link"));
      row.append(main, right);
      row.onclick = () => openEditor(v);
      return row;
    }

    function candRow(c) {
      const row = h("div", "sb-row sb-cand");
      const main = h("div", "sb-main");
      const name = h("div", "sb-name", c.name);
      name.append(h("span", `sb-src ${c.source}`, c.source === "mail" ? "郵件" : "資產"));
      main.append(name, h("div", "sb-meta", [cycleLabel(c.cycle), c.account, c.source === "assets" ? `${c.count} 次` : ""].filter(Boolean).join(" · ")));
      if (c.evidence) main.append(h("div", "sb-evi", c.evidence));
      const right = h("div", "sb-right");
      right.append(h("div", "sb-amt", amt(c.cur, c.amount)));
      const btns = h("div", "sb-cand-btns");
      const add = h("button", "sb-btn primary small", "加入");
      add.onclick = async () => {
        try {
          await req("POST", "/api/subs", {
            name: c.name,
            amount: c.amount,
            cur: c.cur,
            cycle: c.cycle,
            next: c.next,
            category: c.category,
            account: c.account,
            source: c.source,
            matcher: c.source === "assets" ? c.key : undefined,
            link: c.link || undefined,
          });
          toast(`加入了 ${c.name}`);
          load();
        } catch (e) {
          toast(e.message, false);
        }
      };
      const no = h("button", "sb-btn small", "忽略");
      no.onclick = async () => {
        try {
          await req("POST", "/api/subs/dismiss", { key: c.key });
          load();
        } catch (e) {
          toast(e.message, false);
        }
      };
      if (c.link) btns.append(linkButton(c.link));
      btns.append(add, no);
      right.append(btns);
      row.append(main, right);
      return row;
    }

    function render() {
      if (!data) return;
      $(".sb-month").textContent = `NT$${money(data.monthly_twd)}`;
      $(".sb-year").textContent = `NT$${money(data.yearly_twd)}`;
      $(".sb-mail").hidden = !data.has_mail;
      const scan = $(".sb-scan");
      const p = data.scan;
      scan.hidden = !p.running && !p.error;
      if (p.running) {
        scan.replaceChildren(h("span", "", p.searching ? "從郵件找: 搜尋中…" : `從郵件找: ${p.done} / ${p.total} 封, 找到 ${p.found} 個`));
        const stop = h("button", "sb-btn small", p.stopping ? "停止中…" : "停止");
        stop.onclick = () => req("POST", "/api/subs/mail-scan/stop").then(load);
        scan.append(stop);
      } else if (p.error) {
        scan.replaceChildren(h("span", "sb-err", `從郵件找: ${p.error}`));
      }
      $(".sb-mail").disabled = p.running;

      const parts = [];
      const active = data.subs.filter((s) => !s.cancelled);
      const soon = active.filter((s) => s.days != null && s.days >= 0 && s.days <= 30).sort((a, b) => a.days - b.days);
      if (soon.length) {
        const s = section("接下來 30 天");
        const strip = h("div", "sb-soon");
        for (const v of soon) {
          const chip = h("button", "sb-chip");
          chip.type = "button";
          chip.append(h("b", "", when(v.days)), h("span", "", v.name), h("span", "sb-chip-amt", amt(v.cur, v.amount)));
          chip.onclick = () => openEditor(v);
          strip.append(chip);
        }
        s.append(strip);
        parts.push(s);
      }

      const list = section(`訂閱 ${active.length}`);
      if (!data.subs.length) {
        list.append(h("div", "sb-empty", data.candidates.length ? "下面有找到的建議, 按「加入」就會出現在這裡" : "還沒有訂閱。按「＋ 新增」手動加入, 或「從郵件找」"));
      }
      for (const v of data.subs) list.append(subRow(v));
      parts.push(list);

      if (data.candidates.length) {
        const s = section(`建議 ${data.candidates.length}`, h("span", "sb-hint", "從資產的交易和郵件找到的固定支出"));
        for (const c of data.candidates) s.append(candRow(c));
        parts.push(s);
      }
      if (data.missing_rate) parts.push(h("div", "sb-hint sb-pad", "有外幣還沒有匯率, 總額沒算進去"));
      body.replaceChildren(...parts);
    }

    function field(label, input) {
      const f = h("label", "sb-field");
      f.append(h("span", "", label), input);
      return f;
    }
    function input(value, type = "text", ph = "") {
      const i = document.createElement("input");
      i.type = type;
      i.value = value ?? "";
      i.placeholder = ph;
      return i;
    }

    function openEditor(v) {
      editing = v || null;
      const isNew = !v;
      v = v || { name: "", amount: "", cur: "TWD", cycle: "monthly", next: "", category: "", account: "", note: "" };
      const box = h("div", "sb-dialog");
      box.append(h("h3", "", isNew ? "新增訂閱" : v.name));
      if (v.changed) {
        const c = h("div", "sb-changed-box", `金額變了: ${v.changed}`);
        const ok = h("button", "sb-btn small", "知道了");
        ok.onclick = async () => {
          await req("PUT", `/api/subs/${v.id}`, { seen_change: true });
          close();
          load();
        };
        c.append(ok);
        box.append(c);
      }
      const name = input(v.name, "text", "例如 Netflix");
      const amount = input(v.amount, "number");
      amount.step = "0.01";
      amount.min = "0";
      const cur = input(v.cur, "text");
      cur.maxLength = 3;
      cur.className = "sb-cur";
      const cycle = document.createElement("select");
      for (const [k, l] of CYCLES) cycle.append(new Option(l, k, false, k === v.cycle));
      const next = input(v.next, "date");
      const cat = input(v.category, "text", "影音、軟體、電信…");
      const acct = input(v.account, "text", "從哪個帳戶或卡扣");
      const note = document.createElement("textarea");
      note.value = v.note || "";
      note.rows = 2;
      const amtRow = h("div", "sb-inline");
      amtRow.append(amount, cur);
      box.append(field("名稱", name), field("金額", amtRow), field("週期", cycle), field("下次扣款", next), field("類別", cat), field("帳戶", acct), field("備註", note));
      if (v.history?.length) {
        const hist = h("div", "sb-hist");
        hist.append(h("div", "sb-meta", `資產裡的扣款 ${v.history.length} 筆`));
        for (const p of [...v.history].reverse().slice(0, 12)) hist.append(h("div", "sb-hist-row", `${p.date}  ${amt(v.cur, p.amount)}`));
        box.append(hist);
      }
      if (v.link) {
        const r = h("div", "sb-dialog-src");
        r.append(h("span", "sb-meta", v.link.kind === "mail" ? "來源: 郵件" : "來源: 資產的交易"), linkButton(v.link));
        box.append(r);
      }
      const btns = h("div", "sb-dialog-btns");
      if (!isNew) {
        const del = h("button", "sb-btn danger", "刪除");
        del.onclick = async () => {
          if (!confirm(`刪除「${v.name}」?`)) return;
          await req("DELETE", `/api/subs/${v.id}`).catch((e) => toast(e.message, false));
          close();
          load();
        };
        const cancel = h("button", "sb-btn", v.cancelled ? "恢復" : "已取消訂閱");
        cancel.title = "保留紀錄, 但不算進總額";
        cancel.onclick = async () => {
          await req("PUT", `/api/subs/${v.id}`, { cancelled: !v.cancelled }).catch((e) => toast(e.message, false));
          close();
          load();
        };
        btns.append(del, cancel);
      }
      btns.append(h("span", "sb-grow"));
      const no = h("button", "sb-btn", "取消");
      no.onclick = close;
      const ok = h("button", "sb-btn primary", "儲存");
      ok.onclick = async () => {
        const payload = {
          name: name.value,
          amount: Number(amount.value),
          cur: cur.value || "TWD",
          cycle: cycle.value,
          next: next.value,
          category: cat.value,
          account: acct.value,
          note: note.value,
        };
        try {
          if (isNew) await req("POST", "/api/subs", payload);
          else await req("PUT", `/api/subs/${v.id}`, payload);
          close();
          load();
        } catch (e) {
          toast(e.message, false);
        }
      };
      btns.append(no, ok);
      box.append(btns);
      overlay.replaceChildren(box);
      overlay.hidden = false;
      overlay.onclick = (e) => {
        if (e.target === overlay) close();
      };
      (isNew ? name : amount).focus();
    }
    function close() {
      overlay.hidden = true;
      overlay.replaceChildren();
      editing = null;
    }

    $(".sb-add").onclick = () => openEditor(null);
    $(".sb-mail").onclick = async () => {
      if (!confirm("從郵件找訂閱?\n\nAI 會在背景讀近兩年訂閱、續約、收據、帳單類的信(讀過的下次不再讀), 找到的放在「建議」。")) return;
      try {
        await req("POST", "/api/subs/mail-scan", {});
        toast("開始從郵件找…");
        load();
      } catch (e) {
        toast(e.message, false);
      }
    };

    let lastVer = null;
    async function load() {
      try {
        const d = await req("GET", "/api/subs");
        if (closed) return;
        data = d;
        if (d.ver !== lastVer || d.scan.running) {
          lastVer = d.ver;
          render();
        }
      } catch (e) {
        body.replaceChildren(h("div", "sb-empty", `讀取失敗: ${e.message}`));
      }
    }

    let timer = null;
    function tick() {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (!document.hidden && overlay.hidden && !editing) await load();
        if (!closed) tick();
      }, data?.scan.running ? 2000 : 60000);
    }
    load().then(tick);
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }

  return { mount };
})();

if (typeof Apps !== "undefined") Apps.registerView("subs", SubsApp);
