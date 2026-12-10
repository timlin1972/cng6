// cng6 計算機(PC 視窗與手機共用): 四則運算(先乘除後加減)、百分比、正負號
//
// 按鍵: 倒退 AC % ÷ / 7 8 9 × / 4 5 6 − / 1 2 3 + / ± 0 . =
// 鍵盤: 數字、. + - * / % Enter(=) Backspace(刪一位) Esc(清除)
"use strict";

const CalcApp = (() => {
  const OPS = { "+": "+", "-": "−", "*": "×", "/": "÷" };
  const MAX_DIGITS = 15;
  const BACK_ICON = `<svg viewBox="0 0 24 24"><path d="M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M12 9l6 6M18 9l-6 6"/></svg>`;

  // 去掉浮點誤差(0.1 + 0.2), 太大太小用科學記號
  const clean = (x) => (Number.isFinite(x) ? Number.parseFloat(x.toPrecision(12)) : x);

  function show(x) {
    if (typeof x === "string") return x;
    if (!Number.isFinite(x)) return "錯誤";
    const a = Math.abs(x);
    if (a !== 0 && (a >= 1e15 || a < 1e-9)) return x.toExponential(8).replace(/\.?0+e/, "e");
    return x.toLocaleString("en-US", { maximumFractionDigits: 10 });
  }

  // 正在輸入的數字: 保留使用者打的小數點和結尾的 0
  function showEntry(s) {
    const neg = s.startsWith("-");
    const [i, f] = (neg ? s.slice(1) : s).split(".");
    const int = Number(i).toLocaleString("en-US");
    return (neg ? "-" : "") + int + (f !== undefined ? "." + f : "");
  }

  // [數字, 運算, 數字, ...] 先乘除後加減
  function evaluate(list) {
    const sum = [list[0]];
    const signs = [];
    for (let i = 1; i < list.length; i += 2) {
      const op = list[i];
      const b = list[i + 1];
      if (op === "*") sum[sum.length - 1] *= b;
      else if (op === "/") sum[sum.length - 1] /= b;
      else {
        signs.push(op);
        sum.push(b);
      }
    }
    return clean(sum.reduce((acc, v, i) => (i === 0 ? v : signs[i - 1] === "+" ? acc + v : acc - v), 0));
  }

  function mount(el, { device = "pc" } = {}) {
    const root = h("div", `calc-root ${device === "mobile" ? "calc-mobile" : ""}`);
    root.tabIndex = 0;
    root.innerHTML = `
      <div class="calc-display">
        <div class="calc-expr"></div>
        <div class="calc-value" title="點一下複製"></div>
      </div>
      <div class="calc-keys"></div>`;
    el.replaceChildren(root);
    const exprEl = root.querySelector(".calc-expr");
    const valueEl = root.querySelector(".calc-value");
    const keysEl = root.querySelector(".calc-keys");

    let list = []; // 已經輸入的 [數字, 運算, ...]
    let entry = "0"; // 正在輸入的數字(字串)
    let fresh = true; // 下一個數字鍵要重新開始
    let result = null; // 剛按完 = 的結果
    let lastOp = null; // 最後按的運算(高亮)
    let error = false;

    const KEYS = [
      ["back", "", "fn"],
      ["clear", "AC", "fn"],
      ["pct", "%", "fn"],
      ["/", "÷", "op"],
      ["7", "7"],
      ["8", "8"],
      ["9", "9"],
      ["*", "×", "op"],
      ["4", "4"],
      ["5", "5"],
      ["6", "6"],
      ["-", "−", "op"],
      ["1", "1"],
      ["2", "2"],
      ["3", "3"],
      ["+", "+", "op"],
      ["neg", "±"],
      ["0", "0"],
      [".", "."],
      ["=", "=", "op eq"],
    ];
    const buttons = {};
    for (const [k, label, cls] of KEYS) {
      const b = h("button", `calc-key ${cls || "num"}`, label);
      b.type = "button";
      b.dataset.k = k;
      if (k === "back") {
        b.innerHTML = BACK_ICON;
        b.title = "倒退";
      }
      buttons[k] = b;
      keysEl.append(b);
    }

    function render() {
      const parts = [];
      for (let i = 0; i < list.length; i++) parts.push(i % 2 ? OPS[list[i]] : show(list[i]));
      exprEl.textContent = result !== null ? exprEl.textContent : parts.join(" ");
      const text = error ? "錯誤" : result !== null ? show(result) : fresh ? show(Number(entry)) : showEntry(entry);
      valueEl.textContent = text;
      fit();
      for (const op of Object.keys(OPS)) buttons[op].classList.toggle("on", fresh && lastOp === op && result === null);
    }

    // 數字太長時依寬度等比例縮小, 剛好放得下
    function fit() {
      valueEl.style.fontSize = "";
      const room = valueEl.parentElement.clientWidth - 12;
      const need = valueEl.scrollWidth;
      if (need > room && room > 0) {
        const base = parseFloat(getComputedStyle(valueEl).fontSize);
        valueEl.style.fontSize = `${Math.floor((base * room) / need)}px`;
      }
    }
    const ro = new ResizeObserver(() => fit());
    ro.observe(root);

    function press(k) {
      if (error && k !== "clear") reset();
      if (/^[0-9]$/.test(k)) {
        if (result !== null) reset();
        if (fresh) {
          entry = k;
          fresh = false;
        } else if (entry.replace(/[-.]/g, "").length < MAX_DIGITS) {
          entry = entry === "0" ? k : entry === "-0" ? "-" + k : entry + k;
        }
      } else if (k === ".") {
        if (result !== null) reset();
        if (fresh) {
          entry = "0.";
          fresh = false;
        } else if (!entry.includes(".")) entry += ".";
      } else if (k in OPS) {
        if (result !== null) {
          list = [result];
          result = null;
        } else if (fresh && list.length) {
          list[list.length - 1] = k; // 換運算
          lastOp = k;
          render();
          return;
        } else {
          list.push(Number(entry));
        }
        list.push(k);
        lastOp = k;
        fresh = true;
        const partial = evaluate(list.slice(0, -1));
        if (!Number.isFinite(partial)) error = true;
        // 2 + 3 × 顯示 3, 2 × 3 + 顯示 6
        entry = String(k === "+" || k === "-" ? partial : list.at(-2));
      } else if (k === "=") {
        if (result !== null || !list.length) return;
        const full = [...list, Number(entry)];
        const parts = [];
        for (let i = 0; i < full.length; i++) parts.push(i % 2 ? OPS[full[i]] : show(full[i]));
        exprEl.textContent = parts.join(" ") + " =";
        result = evaluate(full);
        if (!Number.isFinite(result)) error = true;
        list = [];
        fresh = true;
        lastOp = null;
      } else if (k === "clear") {
        reset();
      } else if (k === "neg") {
        if (result !== null) result = -result;
        else if (fresh && !list.length) entry = entry.startsWith("-") ? entry.slice(1) : "-" + entry;
        else {
          if (fresh) {
            entry = "0";
            fresh = false;
          }
          entry = entry.startsWith("-") ? entry.slice(1) : "-" + entry;
        }
      } else if (k === "pct") {
        // 50 + 10% = 55 (加減時是前一個數的百分比), 其他時候除以 100
        if (result !== null) result = clean(result / 100);
        else {
          const v = Number(entry);
          const op = list.at(-1);
          const base = list.length ? evaluate(list.slice(0, -1)) : 0;
          entry = String(clean(op === "+" || op === "-" ? (base * v) / 100 : v / 100));
          fresh = false;
        }
      } else if (k === "back") {
        if (result !== null) return;
        if (fresh) {
          // 剛按完運算: 拿掉運算, 回到前一個數字繼續編輯
          if (!list.length) return;
          list.pop();
          const prev = list.pop();
          entry = String(prev);
          fresh = false;
          lastOp = null;
          render();
          return;
        }
        entry = entry.length > 1 && entry !== "-0" ? entry.slice(0, -1) : "0";
        if (entry === "-") entry = "0";
      }
      render();
    }

    function reset() {
      list = [];
      entry = "0";
      fresh = true;
      result = null;
      lastOp = null;
      error = false;
      exprEl.textContent = "";
    }

    keysEl.addEventListener("click", (e) => {
      const b = e.target.closest(".calc-key");
      if (b) press(b.dataset.k);
      root.focus({ preventScroll: true });
    });
    root.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) {
        if ((e.ctrlKey || e.metaKey) && e.key === "c") copy();
        return;
      }
      const map = { Enter: "=", "=": "=", Escape: "clear", Delete: "clear", Backspace: "back", "%": "pct", x: "*", X: "*", ",": "." };
      const k = map[e.key] || e.key;
      if (/^[0-9.]$/.test(k) || k in OPS || ["=", "clear", "back", "pct"].includes(k)) {
        e.preventDefault();
        press(k);
        const b = buttons[k];
        if (b) {
          b.classList.add("press");
          setTimeout(() => b.classList.remove("press"), 120);
        }
      }
    });

    function copy() {
      const text = valueEl.textContent.replace(/,/g, "");
      if (text === "錯誤") return;
      navigator.clipboard?.writeText(text).then(
        () => {
          valueEl.classList.add("copied");
          setTimeout(() => valueEl.classList.remove("copied"), 500);
        },
        () => {},
      );
    }
    valueEl.addEventListener("click", copy);

    render();
    if (device !== "mobile") setTimeout(() => root.focus({ preventScroll: true }), 50);
    return () => ro.disconnect();
  }

  return { mount, _evaluate: evaluate };
})();

if (typeof Apps !== "undefined") Apps.registerView("calc", CalcApp);
