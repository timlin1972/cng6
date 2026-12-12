// cng6 → Google 日曆: 在 cng6 新增、修改、刪除你的 Google 日曆(預設的那一本)的行程。
//
// 設定(約 5 分鐘, 用電腦):
//  1. 打開 https://script.google.com → 「新專案」, 把這整個檔案貼上去(取代原本的內容)
//  2. 把下面的 SECRET 改成你自己想的一組密語(長一點, 例如 20 個字以上), cng6 那邊要填一樣的
//  3. 存檔 → 右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」
//       執行身分: 我    誰可以存取: 所有人
//     第一次會要你授權存取日曆(會出現「Google 尚未驗證這個應用程式」: 按「進階」→「前往…」)
//  4. 複製「網頁應用程式網址」(https://script.google.com/macros/s/…/exec)
//  5. cng6 的行事曆 →「訂閱」→「寫回 Google 日曆」, 貼上網址和密語
//
// 改了這個程式碼之後要「部署」→「管理部署作業」→ 編輯 → 版本選「新版本」, 網址不變。
// 網址是公開的, 沒有密語就不能用; 密語外洩的話在這裡改掉、重新部署, cng6 也改成新的。

const SECRET = "改成你自己的密語";

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (SECRET === "改成你自己的密語" || SECRET.length < 8) return out({ ok: false, error: "Apps Script 裡的 SECRET 還沒改(至少 8 個字)" });
    if (req.secret !== SECRET) return out({ ok: false, error: "密語不對" });
    const cal = CalendarApp.getDefaultCalendar();
    if (req.op === "ping") return out({ ok: true, calendar: cal.getName() });
    if (req.op === "create") return out({ ok: true, id: create(cal, req.event) });
    if (req.op === "update") {
      update(cal, req.id, req.event);
      return out({ ok: true });
    }
    if (req.op === "delete") {
      remove(cal, req.id);
      return out({ ok: true });
    }
    return out({ ok: false, error: "不支援的動作 " + req.op });
  } catch (err) {
    return out({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

// 用瀏覽器打開網址時: 確認部署成功
function doGet() {
  return out({ ok: true, app: "cng6 → Google 日曆" });
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// "YYYY-MM-DD" → 這個專案時區的那天 0 點
function day(s) {
  const p = s.split("-").map(Number);
  return new Date(p[0], p[1] - 1, p[2]);
}

// cng6 的重複規則: daily、weekdays、weekly:1,3(1 = 週一 … 7 = 週日)、monthly:5、yearly:03-05
function recurrence(rule) {
  const W = CalendarApp.Weekday;
  const week = [null, W.MONDAY, W.TUESDAY, W.WEDNESDAY, W.THURSDAY, W.FRIDAY, W.SATURDAY, W.SUNDAY];
  const r = CalendarApp.newRecurrence();
  if (rule === "daily") r.addDailyRule();
  else if (rule === "weekdays") r.addWeeklyRule().onlyOnWeekdays(week.slice(1, 6));
  else if (rule.indexOf("weekly:") === 0) r.addWeeklyRule().onlyOnWeekdays(rule.slice(7).split(",").map((n) => week[Number(n)]));
  else if (rule.indexOf("monthly:") === 0) r.addMonthlyRule().onlyOnMonthDay(Number(rule.slice(8)));
  else if (rule.indexOf("yearly:") === 0) r.addYearlyRule();
  else throw new Error("看不懂重複規則 " + rule);
  return r;
}

// ev: {title, location, notes, allDay, start, end, remind, repeat}
//   整天: start/end 是 "YYYY-MM-DD"(end 不含); 有時間: 毫秒(Unix)
//   remind: 開始前幾分鐘(null 用日曆的預設提醒)
function create(cal, ev) {
  const opt = { location: ev.location || "", description: ev.notes || "" };
  let x;
  if (ev.repeat) {
    const rec = recurrence(ev.repeat);
    x = ev.allDay
      ? cal.createAllDayEventSeries(ev.title, day(ev.start), rec, opt)
      : cal.createEventSeries(ev.title, new Date(ev.start), new Date(ev.end), rec, opt);
  } else {
    x = ev.allDay
      ? cal.createAllDayEvent(ev.title, day(ev.start), day(ev.end), opt)
      : cal.createEvent(ev.title, new Date(ev.start), new Date(ev.end), opt);
  }
  if (ev.remind !== null && ev.remind !== undefined) {
    x.removeAllReminders();
    x.addPopupReminder(ev.remind);
  }
  // iCalUID: 和 .ics 訂閱裡的 UID 一樣, cng6 用它知道訂閱已經有這個行程了
  return x.getId();
}

function find(cal, id) {
  const one = cal.getEventById(id);
  if (!one) throw new Error("Google 日曆裡找不到這個行程(可能已經刪除, 或不在預設的那本日曆)");
  return one;
}

// 修改: 標題、地點、備註一定改; setTime 時改時間與重複; keepRemind 時提醒不變
// 重複的行程改的是整個系列
function update(cal, id, ev) {
  const one = find(cal, id);
  const recurring = one.isRecurringEvent();
  const x = recurring || (ev.setTime && ev.repeat) ? cal.getEventSeriesById(id) : one;
  x.setTitle(ev.title);
  x.setLocation(ev.location || "");
  x.setDescription(ev.notes || "");
  if (ev.setTime) {
    if (ev.repeat) {
      const rec = recurrence(ev.repeat);
      if (ev.allDay) x.setRecurrence(rec, day(ev.start));
      else x.setRecurrence(rec, new Date(ev.start), new Date(ev.end));
    } else if (recurring) {
      throw new Error("要把重複的行程改成不重複, 請到 Google 日曆改");
    } else if (ev.allDay) {
      one.setAllDayDates(day(ev.start), day(ev.end));
    } else {
      one.setTime(new Date(ev.start), new Date(ev.end));
    }
  }
  if (!ev.keepRemind) {
    x.removeAllReminders();
    if (ev.remind !== null && ev.remind !== undefined) x.addPopupReminder(ev.remind);
  }
}

// 刪除(重複的整個系列都刪)
function remove(cal, id) {
  const one = find(cal, id);
  if (one.isRecurringEvent()) cal.getEventSeriesById(id).deleteEventSeries();
  else one.deleteEvent();
}
