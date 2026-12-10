// cng6 網頁共用的小工具(放在所有 App 的程式前面, 每個 App 都可以直接用)
"use strict";

// 從外部連線時登入過期: API 回 401 並帶 x-cng6-login, 重新載入就會看到登入頁
(() => {
  const orig = window.fetch.bind(window);
  let reloading = false;
  window.fetch = async (...args) => {
    const res = await orig(...args);
    if (res.status === 401 && res.headers.get("x-cng6-login") && !reloading) {
      reloading = true;
      location.reload();
    }
    return res;
  };
})();

/** 這個瀏覽器是不是用密碼登入的(外部連線); Tailnet 或本機免登入時是 false */
async function authLogin() {
  try {
    const r = await fetch("/api/auth/me", { cache: "no-store" });
    return r.ok && (await r.json()).login === true;
  } catch {
    return false;
  }
}

/** 建立元素: h("div", "class", "文字") */
function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

/** 顯示提示(toast)一段時間: 加上 show class, 時間到拿掉; ok=false 時 data-ok="false" 讓 CSS 換成紅色 */
function flash(el, text, ok = true, ms = 2600) {
  el.textContent = text;
  el.dataset.ok = ok;
  el.classList.add("show");
  clearTimeout(el._flashTimer);
  el._flashTimer = setTimeout(() => el.classList.remove("show"), ms);
}
